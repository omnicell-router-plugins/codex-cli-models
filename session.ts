import type { Usage } from '../../backend/src/types/openai.js';
import { flushMcpQueue, planClientTools, registerMcpOwner, type ClientCall, type ClientMcpMount, type McpOwner } from './client-mcp.js';
import { errorFromTurn, BridgeInputError, BridgeTimeoutError } from './errors.js';
import type { CodexLink, RpcMessage } from './link.js';
import { contentText, effortOf, outputSchemaOf, usageFromTokens } from './messages.js';

/** One image the app-server accepts as `{ type: 'image', url }`. */
export type BridgeBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; url: string };

export type BridgeContent = string | BridgeBlock[];

export interface BridgeTool {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface StepDelta {
  kind: 'text' | 'reasoning';
  text: string;
}

export interface BridgeToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type BridgeStep =
  | { kind: 'text'; text: string; reasoning?: string; usage?: Usage }
  | { kind: 'tools'; text: string | null; reasoning?: string; calls: BridgeToolCall[] };

export interface ToolResultInput {
  id: string;
  content: string;
  isError: boolean;
}

/** Per-turn overrides the client asked for and Codex can represent. */
export interface TurnHint {
  effort?: string;
  serviceTier?: string;
  responseFormat?: { type?: string; json_schema?: { schema?: unknown } };
}

export interface CodexSession {
  pendingIds(): string[];
  setDeltaListener(listener: ((delta: StepDelta) => void) | null): void;
  setProgressListener(listener: (() => void) | null): void;
  pushUser(content: BridgeContent, turn?: TurnHint): Promise<BridgeStep>;
  settleTools(results: ToolResultInput[]): Promise<BridgeStep>;
  interrupt(): void;
  close(): Promise<void>;
}

export interface OpenSpec {
  model: string;
  system: string;
  tools: BridgeTool[];
  cwd: string;
  cliPath?: string;
  proxy?: string;
  /** Raw credential, or absent for the machine login. */
  credential?: string;
  ocrHome: string;
  firstUser: BridgeContent;
  resume?: string;
  turn?: TurnHint;
  timeoutMs?: number;
  /** How long to wait for a sibling `item/tool/call` before returning the step. */
  drainMs?: number;
  onThreadId?: (id: string) => void;
  /** Set by the opener when the harness declared `mcp__` tools. */
  clientMcp?: ClientMcpMount;
}

export interface SessionOpener {
  open(spec: OpenSpec): Promise<{ session: CodexSession; first: Promise<BridgeStep> }>;
}

const DEFAULT_DRAIN_MS = 40;

/**
 * One Codex thread on a shared app-server.
 *
 * A tool call is parked until the harness posts the result: dynamic tools via
 * the unanswered JSON-RPC request, harness MCP tools via the stdio bridge.
 * Built-in shell and file approvals are declined.
 */
type ParkedCall =
  | { kind: 'dynamic'; rpc: number | string }
  | { kind: 'mcp'; finish: ClientCall['finish'] };

export class LiveThread implements CodexSession, McpOwner {
  private readonly queue: RpcMessage[] = [];
  private waiter: ((msg: RpcMessage | undefined) => void) | undefined;
  private deltaListener: ((delta: StepDelta) => void) | null = null;
  private progressListener: (() => void) | null = null;
  private pending = new Map<string, ParkedCall>();
  private turnId: string | undefined;
  private inTurn = false;
  private failStep: ((err: Error) => void) | undefined;
  private readonly unsub: () => void;
  private readonly unclose: () => void;
  private readonly unreg: () => void;

  constructor(
    private readonly link: CodexLink,
    readonly threadId: string,
    private readonly model: string,
    private readonly drainMs = DEFAULT_DRAIN_MS,
    private readonly mcpNames: ReadonlySet<string> = new Set(),
  ) {
    this.unsub = link.subscribe(threadId, (msg) => this.ingest(msg));
    this.unclose = link.onClose((err) => this.failStep?.(err));
    this.unreg = registerMcpOwner(this);
  }

  /** A harness MCP call belongs to the thread that is in a turn and declared that name. */
  accept(call: ClientCall): boolean {
    const name = `mcp__${call.server}__${call.tool}`;
    // ponytail: first in-turn owner wins. Two sessions calling the same MCP tool at once can cross.
    if (!this.inTurn || !this.mcpNames.has(name)) return false;
    this.ingest({ method: 'ocr/client-mcp', params: { name, arguments: call.args, finish: call.finish } });
    return true;
  }

  pendingIds(): string[] {
    return [...this.pending.keys()];
  }

  setDeltaListener(listener: ((delta: StepDelta) => void) | null): void {
    this.deltaListener = listener;
  }

  setProgressListener(listener: (() => void) | null): void {
    this.progressListener = listener;
  }

  async pushUser(content: BridgeContent, turn?: TurnHint): Promise<BridgeStep> {
    const effort = effortOf(turn);
    const outputSchema = outputSchemaOf(turn);
    const params: Record<string, unknown> = {
      threadId: this.threadId,
      input: toInput(content),
      model: this.model,
      // Resumed threads keep the sandbox from thread/start; restate it every turn.
      sandbox: THREAD_SANDBOX,
    };
    if (effort) params.effort = effort;
    if (outputSchema) params.outputSchema = outputSchema;
    if (turn?.serviceTier) params.serviceTier = turn.serviceTier;
    const result = await this.link.request('turn/start', params) as { turn?: { id?: string } };
    if (typeof result?.turn?.id === 'string') this.turnId = result.turn.id;
    return this.untilBoundary();
  }

  async settleTools(results: ToolResultInput[]): Promise<BridgeStep> {
    for (const result of results) {
      const parked = this.pending.get(result.id);
      if (!parked) continue;
      this.pending.delete(result.id);
      if (parked.kind === 'dynamic') {
        this.link.respond(parked.rpc, {
          contentItems: [{ type: 'inputText', text: result.content }],
          success: !result.isError,
        });
      } else {
        parked.finish(result.content, result.isError);
      }
    }
    return this.untilBoundary();
  }

  interrupt(): void {
    const turnId = this.turnId;
    this.failStep?.(new BridgeTimeoutError('codex turn interrupted'));
    this.failStep = undefined;
    this.releasePending('interrupted');
    if (turnId) void this.link.request('turn/interrupt', { threadId: this.threadId, turnId }).catch(() => undefined);
  }

  async close(): Promise<void> {
    this.unsub();
    this.unclose();
    this.unreg();
    this.releasePending('closed');
  }

  private ingest(msg: RpcMessage): void {
    this.progressListener?.();
    if (msg.id !== undefined && msg.method && msg.method !== 'item/tool/call') {
      if (msg.method === 'item/commandExecution/requestApproval' || msg.method === 'item/fileChange/requestApproval') {
        this.link.respond(msg.id, { decision: 'decline' });
      } else {
        this.link.respondError(msg.id, `codex-cli-models does not handle ${msg.method}`);
      }
      return;
    }
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter(msg);
    } else {
      this.queue.push(msg);
    }
  }

  private releasePending(reason: string): void {
    for (const parked of this.pending.values()) {
      if (parked.kind === 'dynamic') {
        try { this.link.respondError(parked.rpc, reason); } catch { /* the process is already gone */ }
      } else {
        parked.finish(reason, true);
      }
    }
    this.pending.clear();
  }

  private async untilBoundary(): Promise<BridgeStep> {
    let text = '';
    let reasoning = '';
    const calls: BridgeToolCall[] = [];
    const parked = new Map<string, number | string>();
    let usage: Usage | undefined;
    let settled = false;

    const finish = new Promise<never>((_resolve, reject) => {
      this.failStep = (err) => {
        if (settled) return;
        settled = true;
        const waiter = this.waiter;
        this.waiter = undefined;
        waiter?.(undefined);
        reject(err);
      };
    });

    const step = (async (): Promise<BridgeStep> => {
      this.inTurn = true;
      flushMcpQueue();
      for (;;) {
        if (settled) throw new BridgeTimeoutError('codex turn ended');
        const msg = await this.next(calls.length > 0 ? this.drainMs : undefined);
        if (settled) throw new BridgeTimeoutError('codex turn ended');
        if (!msg) {
          if (calls.length === 0) continue;
          this.pending = parked;
          return { kind: 'tools', text: text || null, calls, ...(reasoning ? { reasoning } : {}) };
        }
        const params = (msg.params ?? {}) as Record<string, unknown>;
        if (msg.method === 'item/agentMessage/delta' && typeof params.delta === 'string' && params.delta) {
          text += params.delta;
          this.deltaListener?.({ kind: 'text', text: params.delta });
          continue;
        }
        if ((msg.method === 'item/reasoning/summaryTextDelta' || msg.method === 'item/reasoning/textDelta') && typeof params.delta === 'string' && params.delta) {
          reasoning += params.delta;
          this.deltaListener?.({ kind: 'reasoning', text: params.delta });
          continue;
        }
        if (msg.method === 'item/completed') {
          const item = params.item as { type?: string; text?: string } | undefined;
          if (item?.type === 'agentMessage' && typeof item.text === 'string' && item.text && !text) {
            text = item.text;
            this.deltaListener?.({ kind: 'text', text: item.text });
          }
          continue;
        }
        if (msg.method === 'ocr/client-mcp') {
          const name = typeof params.name === 'string' ? params.name : '';
          const finish = params.finish as ClientCall['finish'] | undefined;
          if (!name || !finish) continue;
          const callId = `call_${parked.size + 1}`;
          parked.set(callId, { kind: 'mcp', finish });
          calls.push({ id: callId, name, arguments: argsText(params.arguments) });
          continue;
        }
        if (msg.method === 'item/tool/call' && msg.id !== undefined) {
          const callId = typeof params.callId === 'string' && params.callId ? params.callId : `call_${parked.size + 1}`;
          const name = typeof params.tool === 'string' ? params.tool : '';
          if (!name) {
            this.link.respondError(msg.id, 'dynamic tool call has no name');
            continue;
          }
          parked.set(callId, { kind: 'dynamic', rpc: msg.id });
          calls.push({ id: callId, name, arguments: argsText(params.arguments) });
          continue;
        }
        if (msg.method === 'turn/completed') {
          const turn = params.turn as { status?: string; error?: unknown } | undefined;
          const found = usageFromTokens(turn);
          if (found) usage = found;
          if (turn?.status === 'failed') throw errorFromTurn(turn.error);
          if (turn?.status === 'interrupted') throw new BridgeTimeoutError('codex turn interrupted');
          if (calls.length > 0) {
            this.pending = parked;
            return { kind: 'tools', text: text || null, calls, ...(reasoning ? { reasoning } : {}) };
          }
          return { kind: 'text', text, ...(reasoning ? { reasoning } : {}), ...(usage ? { usage } : {}) };
        }
      }
    })();

    try {
      return await Promise.race([step, finish]);
    } finally {
      settled = true;
      this.inTurn = false;
      this.failStep = undefined;
    }
  }

  private next(ms: number | undefined): Promise<RpcMessage | undefined> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => {
      // A live step is waiting on this clock, so it stays referenced.
      const timer = ms !== undefined
        ? setTimeout(() => {
            if (this.waiter === resolveWait) this.waiter = undefined;
            resolve(undefined);
          }, ms)
        : undefined;
      const resolveWait = (msg: RpcMessage | undefined): void => {
        if (timer) clearTimeout(timer);
        resolve(msg);
      };
      this.waiter = resolveWait;
    });
  }
}

/**
 * Process-local Responses provider that speaks HTTPS. The built-in provider
 * prefers a WebSocket; when that socket times out, Codex retries the whole
 * turn (about 16s each, five times) before falling back, which is the
 * multi-minute silence before the first token. The `-c` flags apply only to
 * the child this plugin spawns — they are not written to `~/.codex`.
 */
export const HTTPS_PROVIDER_ID = 'ocr_https';

export const HTTPS_PROVIDER_ARGS = [
  '-c', `model_providers.${HTTPS_PROVIDER_ID}.name=OpenAI`,
  '-c', `model_providers.${HTTPS_PROVIDER_ID}.wire_api=responses`,
  '-c', `model_providers.${HTTPS_PROVIDER_ID}.requires_openai_auth=true`,
  '-c', `model_providers.${HTTPS_PROVIDER_ID}.supports_websockets=false`,
];

/**
 * Thread sandbox. Built-in shell/file tools stay off via `--disable shell_tool`
 * (and the approval decline net); `read-only` made the model announce
 * "当前环境是只读模式" on every turn even though the harness owns writes.
 */
export const THREAD_SANDBOX = 'danger-full-access';

/** Thread fields. The client's system text replaces Codex's base prompt. */
export function threadParams(spec: Pick<OpenSpec, 'model' | 'cwd' | 'system' | 'tools' | 'clientMcp'>): Record<string, unknown> {
  const plan = planClientTools(spec.tools);
  if (plan.mcp.size > 0 && !spec.clientMcp) throw new BridgeInputError('codex-cli MCP tools were not mounted');
  const dynamic = plan.dynamic;
  const mcp = spec.clientMcp;
  const mcpServers: Record<string, unknown> = {};
  if (mcp) {
    for (const [server, specPath] of Object.entries(mcp.specs)) {
      mcpServers[server] = {
        enabled: true,
        command: mcp.node,
        args: [mcp.bridge, specPath, String(mcp.port)],
        startup_timeout_sec: 20,
        // `never` has nobody to ask, so an MCP call that still wants approval fails closed.
        default_tools_approval_mode: 'approve',
      };
    }
  }
  return {
    model: spec.model,
    modelProvider: HTTPS_PROVIDER_ID,
    cwd: spec.cwd,
    approvalPolicy: 'never',
    sandbox: THREAD_SANDBOX,
    serviceName: 'omnicell-router',
    // Empty drops the local environment, so project docs and Codex skills are not added beside the client prompt.
    environments: [],
    ...(spec.system ? { baseInstructions: spec.system } : {}),
    dynamicTools: dynamic.map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: tool.parameters ?? { type: 'object', additionalProperties: true },
    })),
    config: {
      agents: { enabled: false },
      ...(Object.keys(mcpServers).length > 0 ? { mcp_servers: mcpServers } : {}),
    },
  };
}

function toInput(content: BridgeContent): Array<{ type: string; text?: string; url?: string }> {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  const input: Array<{ type: string; text?: string; url?: string }> = [];
  for (const block of content) {
    if (block.type === 'text') {
      if (block.text) input.push({ type: 'text', text: block.text });
    } else {
      input.push({ type: 'image', url: block.url });
    }
  }
  if (input.length === 0) input.push({ type: 'text', text: contentText(content) || '' });
  return input;
}

function argsText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '{}';
  try { return JSON.stringify(value); } catch { return '{}'; }
}
