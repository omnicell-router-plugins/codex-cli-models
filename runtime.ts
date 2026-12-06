import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { disabledUserMcpArgs, mountClientTools } from './client-mcp.js';
import { BridgeAuthError, ResumeError } from './errors.js';
import { authStamp, machineCodexHome, resolveCliSpawn, type CliSpawn } from './cli-path.js';
import type { CodexModel } from './catalog.js';
import { childEnv, codexHomeFor, credentialFor, type CodexCredential } from './credential.js';
import { attachLink, type CodexLink } from './link.js';
import { HTTPS_PROVIDER_ARGS, LiveThread, threadParams, type OpenSpec, type SessionOpener } from './session.js';

const SERVER_CAP = 8;

/** Codex's own skills, project docs, plugins, and built-in tools stay out of the client's turn. */
export const CLIENT_ISOLATION_ARGS = [
  '-c', 'skills.include_instructions=false',
  '-c', 'skills.bundled.enabled=false',
  '-c', 'project_doc_max_bytes=0',
  '-c', 'web_search="disabled"',
  '--disable', 'shell_tool',
  '--disable', 'view_image',
  '--disable', 'computer_use',
  '--disable', 'browser_use',
  '--disable', 'apps',
  '--disable', 'plugins',
  '--disable', 'hooks',
  '--disable', 'goals',
  '--disable', 'sleep_tool',
];

function userMcpOff(home: string | undefined): string[] {
  try {
    return disabledUserMcpArgs(readFileSync(join(home || machineCodexHome(), 'config.toml'), 'utf8'));
  } catch {
    return [];
  }
}
const CLIENT_INFO = { name: 'omnicell-router', title: 'OmniCellRouter', version: '0.1.0' };

interface Server {
  key: string;
  link: CodexLink;
  credential: CodexCredential;
  stamp?: string;
  account?: string;
  plan?: string;
  lastUsed: number;
  ready: Promise<void>;
}

const servers = new Map<string, Server>();
const inflight = new Map<string, Promise<Server>>();
let machineLoggedIn: boolean | undefined;

export function lastAuthVerdict(): boolean | undefined {
  return machineLoggedIn;
}

export interface AcquireOpts {
  ocrHome: string;
  cliPath?: string;
  proxy?: string;
  credential?: string;
  /** When true, a machine login whose auth.json moved is left running. */
  busy?: (credentialId: string) => boolean;
  timeoutMs?: number;
}

/** The account label for this credential, starting the app-server if needed. */
export async function accountFor(opts: AcquireOpts): Promise<string | undefined> {
  const server = await acquire(opts);
  return server.account;
}

export async function listModels(opts: AcquireOpts): Promise<CodexModel[]> {
  const server = await acquire(opts);
  const rows: CodexModel[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const result = await server.link.request('model/list', {
      limit: 100,
      includeHidden: false,
      ...(cursor ? { cursor } : {}),
    }, opts.timeoutMs) as { data?: CodexModel[]; nextCursor?: string | null };
    if (Array.isArray(result?.data)) rows.push(...result.data);
    if (!result?.nextCursor) break;
    cursor = result.nextCursor;
  }
  return rows;
}

export async function readRateLimits(opts: AcquireOpts): Promise<{ body: unknown; plan?: string; account?: string }> {
  const server = await acquire(opts);
  const body = await server.link.request('account/rateLimits/read', {}, opts.timeoutMs);
  return { body, ...(server.plan ? { plan: server.plan } : {}), ...(server.account ? { account: server.account } : {}) };
}

/** A process for the browser sign-in. Not cached until `adopt`. */
export async function spawnReady(home: string, cliPath: string | undefined, proxy: string | undefined, timeoutMs?: number): Promise<CodexLink> {
  mkdirSync(home, { recursive: true });
  const cli = resolveCliSpawn(cliPath);
  const { link, exited } = launch(cli, childEnv(home, proxy));
  try {
    await link.request('initialize', { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: true } }, timeoutMs);
    link.notify('initialized', {});
  } catch (err) {
    link.close();
    throw asStartupError(err, cli);
  }
  void exited;
  return link;
}

export function createOpener(busy: (credentialId: string) => boolean): SessionOpener {
  return {
    async open(spec) {
      const server = await acquire({
        ocrHome: spec.ocrHome,
        cliPath: spec.cliPath,
        proxy: spec.proxy,
        credential: spec.credential,
        timeoutMs: spec.timeoutMs,
        busy,
      });
      const cli = resolveCliSpawn(spec.cliPath);
      const mounted = await mountClientTools(spec.ocrHome, spec.tools, cli.prefix.length > 0 ? cli.file : 'node');
      const full: OpenSpec = { ...spec, clientMcp: mounted };
      const threadId = full.resume ? await resumeThread(server.link, full) : await startThread(server.link, full);
      spec.onThreadId?.(threadId);
      const session = new LiveThread(server.link, threadId, spec.model, spec.drainMs, mounted.names);
      return { session, first: session.pushUser(spec.firstUser, spec.turn) };
    },
  };
}

/** Keep a browser-login process. The next request on that home reuses it. */
export function adopt(opts: AcquireOpts, link: CodexLink, account?: string): void {
  const credential = credentialFor(opts.credential);
  const key = cacheKey(opts, credential);
  const existing = servers.get(key);
  if (existing && existing.link !== link) existing.link.close();
  const server: Server = {
    key,
    link,
    credential,
    account,
    lastUsed: Date.now(),
    ready: Promise.resolve(),
  };
  servers.set(key, server);
}

export function reapIdle(maxIdleMs: number, busy: (credentialId: string) => boolean): void {
  const now = Date.now();
  for (const server of [...servers.values()]) {
    if (busy(server.credential.id)) continue;
    if (now - server.lastUsed < maxIdleMs) continue;
    server.link.close();
    servers.delete(server.key);
  }
}

export async function stopAll(): Promise<void> {
  const live = [...servers.values()];
  servers.clear();
  inflight.clear();
  for (const server of live) server.link.close();
}

async function acquire(opts: AcquireOpts): Promise<Server> {
  const credential = credentialFor(opts.credential);
  const key = cacheKey(opts, credential);
  const stamp = credential.door === 'machine' ? authStamp(machineCodexHome()) : undefined;
  const current = servers.get(key);
  if (current && stamp !== undefined && current.stamp !== stamp && !opts.busy?.(credential.id)) {
    current.link.close();
    servers.delete(key);
  } else if (current) {
    current.lastUsed = Date.now();
    await current.ready;
    return current;
  }
  const pending = inflight.get(key);
  if (pending) return pending;
  const created = startServer(key, opts, credential, stamp).finally(() => {
    if (inflight.get(key) === created) inflight.delete(key);
  });
  inflight.set(key, created);
  return created;
}

async function startServer(key: string, opts: AcquireOpts, credential: CodexCredential, stamp: string | undefined): Promise<Server> {
  evict(opts.busy);
  const home = codexHomeFor(opts.ocrHome, credential);
  if (home) mkdirSync(home, { recursive: true });
  const cli = resolveCliSpawn(opts.cliPath);
  const { link } = launch(cli, childEnv(home, opts.proxy));
  const server: Server = { key, link, credential, stamp, lastUsed: Date.now(), ready: Promise.resolve() };
  server.ready = prepare(server, opts.timeoutMs).catch((err) => {
    link.close();
    servers.delete(key);
    throw asStartupError(err, cli);
  });
  servers.set(key, server);
  await server.ready;
  return server;
}

async function prepare(server: Server, timeoutMs?: number): Promise<void> {
  await server.link.request('initialize', {
    clientInfo: CLIENT_INFO,
    capabilities: { experimentalApi: true },
  }, timeoutMs);
  server.link.notify('initialized', {});
  if (server.credential.door === 'key' && server.credential.secret) {
    const current = await readAccount(server.link, timeoutMs);
    if (current.type !== 'apiKey') {
      await server.link.request('account/login/start', { type: 'apiKey', apiKey: server.credential.secret }, timeoutMs);
    }
  }
  const account = await readAccount(server.link, timeoutMs);
  if (!account.type) {
    if (server.credential.door === 'machine') machineLoggedIn = false;
    throw new BridgeAuthError(authMessage(server.credential.door));
  }
  if (server.credential.door === 'machine') machineLoggedIn = true;
  server.account = account.email || server.credential.id;
  if (account.plan) server.plan = account.plan;
}

async function readAccount(link: CodexLink, timeoutMs?: number): Promise<{ type?: string; email?: string; plan?: string }> {
  const result = await link.request('account/read', { refreshToken: false }, timeoutMs) as {
    account?: { type?: string; email?: string | null; planType?: string | null } | null;
  };
  const account = result?.account;
  if (!account?.type) return {};
  return {
    type: account.type,
    ...(typeof account.email === 'string' && account.email ? { email: account.email } : {}),
    ...(typeof account.planType === 'string' && account.planType ? { plan: account.planType } : {}),
  };
}

async function startThread(link: CodexLink, spec: OpenSpec): Promise<string> {
  const result = await link.request('thread/start', threadParams(spec), spec.timeoutMs) as { thread?: { id?: string } };
  const id = result?.thread?.id;
  if (!id) throw new Error('codex thread/start returned no thread id');
  return id;
}

async function resumeThread(link: CodexLink, spec: OpenSpec): Promise<string> {
  try {
    const result = await link.request('thread/resume', {
      threadId: spec.resume,
      excludeTurns: true,
      ...threadParams(spec),
    }, spec.timeoutMs) as { thread?: { id?: string } };
    return result?.thread?.id || spec.resume!;
  } catch (err) {
    throw new ResumeError(err instanceof Error ? err.message : String(err));
  }
}

function launch(cli: CliSpawn, env: NodeJS.ProcessEnv): { link: CodexLink; exited: Promise<number | null> } {
  let stderr = '';
  const child = spawn(cli.file, [...cli.prefix, 'app-server', ...HTTPS_PROVIDER_ARGS, ...CLIENT_ISOLATION_ARGS, ...userMcpOff(env.CODEX_HOME)], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    ...(cli.shell ? { shell: true } : {}),
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-800);
  });
  const exited = new Promise<number | null>((resolve) => {
    child.on('error', (err) => {
      stderr = err.message;
      resolve(null);
    });
    child.on('exit', (code) => resolve(code));
  });
  if (!child.stdout || !child.stdin) throw new Error('codex app-server stdio is missing');
  const link = attachLink(child.stdout, child.stdin, exited, () => stderr, () => {
    try { child.kill(); } catch { /* already exited */ }
  });
  return { link, exited };
}

function evict(busy?: (credentialId: string) => boolean): void {
  if (servers.size < SERVER_CAP) return;
  const idle = [...servers.values()]
    .filter((server) => !busy?.(server.credential.id))
    .sort((a, b) => a.lastUsed - b.lastUsed);
  const victim = idle[0];
  if (!victim) return;
  victim.link.close();
  servers.delete(victim.key);
}

function cacheKey(opts: AcquireOpts, credential: CodexCredential): string {
  const cli = resolveCliSpawn(opts.cliPath);
  return [credential.id, cli.file, ...cli.prefix, opts.proxy ?? ''].join('\u0000');
}

function authMessage(door: CodexCredential['door']): string {
  if (door === 'key') return 'codex rejected this API key.';
  if (door === 'home') return 'this Codex browser sign-in is no longer logged in. Connect it again.';
  return 'codex is not logged in on this machine. Run `codex login`, or connect an API key in the console.';
}

function asStartupError(err: unknown, cli: CliSpawn): Error {
  if (err instanceof BridgeAuthError || err instanceof ResumeError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const named = [cli.file, ...cli.prefix].join(' ');
  if (/ENOENT|not found/i.test(message)) {
    return new Error(`codex executable not found (${named}). Set the plugin cliPath, or install the Codex CLI.`);
  }
  return err instanceof Error ? err : new Error(message);
}

