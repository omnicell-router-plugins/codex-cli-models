import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { HOME_PREFIX } from './credential.js';
import type { CodexLink } from './link.js';

export interface LoginIo {
  ocrHome(): string;
  /** Spawn an app-server already past `initialize`, with this CODEX_HOME. */
  spawn(home: string): Promise<CodexLink>;
}

interface Pending {
  id: string;
  home: string;
  link: CodexLink;
  done: boolean;
  error?: string;
  /** Set once the marker has been handed to the console. The home must stay. */
  finished: boolean;
}

const pending = new Map<string, Pending>();
const completed = new Map<string, { done: true; token?: string; error?: string }>();

export async function startWebLogin(io: LoginIo, provider: string): Promise<{ authUrl: string }> {
  await cancelWebLogin(provider);
  completed.delete(provider);
  const id = randomUUID();
  const home = join(io.ocrHome(), 'plugins', 'codex-cli-homes', id);
  mkdirSync(home, { recursive: true });
  let link: CodexLink;
  try {
    link = await io.spawn(home);
  } catch (err) {
    rmSync(home, { recursive: true, force: true });
    throw err;
  }
  const row: Pending = { id, home, link, done: false, finished: false };
  pending.set(provider, row);
  link.onGlobal((msg) => {
    if (msg.method !== 'account/login/completed') return;
    const params = (msg.params ?? {}) as { success?: boolean; error?: string | null };
    row.done = true;
    if (params.success === false) row.error = params.error || 'codex login failed';
  });
  try {
    const result = await link.request('account/login/start', {
      type: 'chatgpt',
      useHostedLoginSuccessPage: true,
      appBrand: 'codex',
    }) as { authUrl?: string };
    if (!result?.authUrl) throw new Error('codex login did not return an auth URL');
    return { authUrl: result.authUrl };
  } catch (err) {
    await cancelWebLogin(provider);
    throw err;
  }
}

export async function pollWebLogin(provider: string): Promise<{ done: boolean; error?: string; token?: string; link?: CodexLink; homeId?: string }> {
  const row = pending.get(provider);
  if (!row) return completed.get(provider) ?? { done: false, error: 'no web-login session in flight' };
  if (!row.done) return { done: false };
  if (row.error) {
    pending.delete(provider);
    row.link.close();
    rmSync(row.home, { recursive: true, force: true });
    const result = { done: true as const, error: row.error };
    completed.set(provider, result);
    return result;
  }
  row.finished = true;
  pending.delete(provider);
  const result = { done: true as const, token: `${HOME_PREFIX}${row.id}` };
  completed.set(provider, result);
  return { ...result, link: row.link, homeId: row.id };
}

export async function cancelWebLogin(provider?: string): Promise<void> {
  const rows: Pending[] = [];
  if (provider) {
    const row = pending.get(provider);
    if (!row) return;
    pending.delete(provider);
    rows.push(row);
  } else {
    rows.push(...pending.values());
    pending.clear();
  }
  for (const row of rows) {
    row.link.close();
    if (!row.finished) rmSync(row.home, { recursive: true, force: true });
  }
}

export function resetWebLogins(): void {
  pending.clear();
  completed.clear();
}
