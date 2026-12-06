import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BridgeInputError } from './errors.js';
import type { BridgeTool } from './session.js';

/** `mcp__<server>__<tool>` is the name Codex shows for an MCP tool. Dynamic tools reject this prefix. */
export function splitClientMcpName(name: string): { server: string; tool: string } | undefined {
  if (!name.startsWith('mcp__')) return undefined;
  const rest = name.slice('mcp__'.length);
  const cut = rest.indexOf('__');
  if (cut <= 0 || cut >= rest.length - 2) return undefined;
  const server = rest.slice(0, cut);
  const tool = rest.slice(cut + 2);
  if (!/^[A-Za-z0-9_-]+$/.test(server) || !/^[A-Za-z0-9_-]+$/.test(tool)) return undefined;
  return { server, tool };
}

export interface ClientToolPlan {
  dynamic: BridgeTool[];
  /** MCP tool name (no `mcp__server__` prefix), grouped by server. */
  mcp: Map<string, BridgeTool[]>;
}

/** Harness tools Codex can declare. An `mcp__` name that is not `<server>__<tool>` cannot be either. */
export function planClientTools(tools: BridgeTool[]): ClientToolPlan {
  const dynamic: BridgeTool[] = [];
  const mcp = new Map<string, BridgeTool[]>();
  for (const tool of tools) {
    const split = splitClientMcpName(tool.name);
    if (!split) {
      if (tool.name === 'mcp' || tool.name.startsWith('mcp__')) {
        throw new BridgeInputError(`codex-cli cannot declare tool ${tool.name}; MCP tools must be named mcp__<server>__<tool>`);
      }
      dynamic.push(tool);
      continue;
    }
    const list = mcp.get(split.server) ?? [];
    list.push({ ...tool, name: split.tool });
    mcp.set(split.server, list);
  }
  return { dynamic, mcp };
}

/** `-c mcp_servers.<name>.enabled=false` for every user server in config.toml. */
export function disabledUserMcpArgs(toml: string): string[] {
  const args: string[] = [];
  for (const match of toml.matchAll(/^\[mcp_servers\.([^\].\s]+)\]/gm)) {
    const name = match[1];
    if (!name || !/^[A-Za-z0-9_-]+$/.test(name)) continue;
    args.push('-c', `mcp_servers.${name}.enabled=false`);
  }
  return args;
}

export interface ClientCall {
  server: string;
  tool: string;
  args: unknown;
  finish(text: string, isError: boolean): void;
}

export interface McpOwner {
  accept(call: ClientCall): boolean;
}

export interface ClientMcpMount {
  node: string;
  bridge: string;
  port: number;
  specs: Record<string, string>;
  names: ReadonlySet<string>;
}

const BRIDGE = fileURLToPath(new URL('./mcp-bridge.mjs', import.meta.url));
const owners = new Set<McpOwner>();
const queued: ClientCall[] = [];
let listener: Server | undefined;
let port = 0;

export function flushMcpQueue(): void {
  for (let i = 0; i < queued.length;) {
    const call = queued[i];
    if (call && deliver(call)) queued.splice(i, 1);
    else i += 1;
  }
}

function deliver(call: ClientCall): boolean {
  for (const owner of owners) {
    if (owner.accept(call)) return true;
  }
  return false;
}

export function registerMcpOwner(owner: McpOwner): () => void {
  owners.add(owner);
  for (let i = queued.length - 1; i >= 0; i -= 1) {
    const call = queued[i];
    if (call && owner.accept(call)) queued.splice(i, 1);
  }
  return () => owners.delete(owner);
}

async function listen(): Promise<number> {
  if (listener) return port;
  const server = createServer((socket: Socket) => {
    let buf = '';
    socket.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let msg: { server?: string; tool?: string; arguments?: unknown };
      try {
        msg = JSON.parse(line) as { server?: string; tool?: string; arguments?: unknown };
      } catch {
        socket.end();
        return;
      }
      let settled = false;
      const call: ClientCall = {
        server: msg.server ?? '',
        tool: msg.tool ?? '',
        args: msg.arguments ?? {},
        finish: (text, isError) => {
          if (settled || socket.destroyed) return;
          settled = true;
          socket.end(`${JSON.stringify({ text, isError })}\n`);
        },
      };
      if (!deliver(call)) queued.push(call);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  listener = server;
  port = (server.address() as AddressInfo).port;
  return port;
}

/** Write one spec per harness MCP server and bind the loopback the bridge dials. */
export async function mountClientTools(ocrHome: string, tools: BridgeTool[], node: string): Promise<ClientMcpMount> {
  const plan = planClientTools(tools);
  const names = new Set<string>();
  const specs: Record<string, string> = {};
  if (plan.mcp.size > 0) {
    const dir = join(ocrHome, 'plugins', 'codex-cli-mcp');
    mkdirSync(dir, { recursive: true });
    for (const [server, list] of plan.mcp) {
      const path = join(dir, `${server}.json`);
      writeFileSync(path, JSON.stringify({
        server,
        tools: list.map((tool) => ({
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.parameters ?? { type: 'object', additionalProperties: true },
        })),
      }));
      specs[server] = path;
      for (const tool of list) names.add(`mcp__${server}__${tool.name}`);
    }
  }
  return { node, bridge: BRIDGE, port: plan.mcp.size > 0 ? await listen() : 0, specs, names };
}
