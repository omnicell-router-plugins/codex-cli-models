import { createHash } from 'node:crypto';
import type { ChatMessage, Tool } from '../../backend/src/types/openai.js';
import { credentialFor } from './credential.js';
import { BridgeInputError, BridgeTimeoutError, ResumeError } from './errors.js';
import { bridgeTools, decideTurn, fingerprint, seedPrompt, systemText } from './messages.js';
import type { SessionMap } from './session-map.js';
import type { BridgeContent, BridgeStep, CodexSession, OpenSpec, SessionOpener, StepDelta, ToolResultInput, TurnHint } from './session.js';

const LIVE_IDLE_MS = 30 * 60_000;
const LIVE_SLOT_LIMIT = 256;
const STEP_IDLE_TIMEOUT_MS = 3 * 60_000;

interface Slot {
  fingerprint: string;
  account?: string;
  door: string;
  proxy?: string;
  session: CodexSession;
  lastUsed: number;
  idle?: ReturnType<typeof setTimeout>;
  lastRequest?: string;
  lastStep?: BridgeStep;
}

export interface HubOptions {
  cwd: string;
  ocrHome: string;
  cliPath?: string;
  proxy?: string;
  timeoutMs: number;
  sessionMap?: SessionMap;
  account?: (credential?: string) => Promise<string | undefined>;
  idleMs?: number;
  maxSlots?: number;
  stepIdleMs?: number;
}

/**
 * One OCR session → one Codex thread. Requests for the same key run one at a
 * time. The live thread is a cache over the stored id: closing it loses no
 * transcript, because the next request resumes that id and sends only the new
 * user message.
 */
export class SessionHub {
  private readonly slots = new Map<string, Slot>();
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly active = new Set<string>();

  constructor(private readonly opener: SessionOpener, private readonly options: () => HubOptions) {}

  handle(
    sessionId: string,
    messages: ChatMessage[],
    tools: Tool[] | undefined,
    model: string,
    credential?: string,
    onDelta?: (delta: StepDelta) => void,
    turn?: TurnHint,
  ): Promise<BridgeStep> {
    const id = sessionId.trim();
    if (!id) throw new BridgeInputError('codex-cli needs an OCR session id; this request has none');
    const door = doorOf(credential);
    const key = `${door}:${id}`;
    const upstream = model.trim();
    if (!upstream) throw new BridgeInputError('codex-cli needs model.upstreamModel');
    return this.exclusive(key, () => this.step(key, id, door, messages, tools, upstream, credential, onDelta, turn));
  }

  hasLiveCredential(credentialId: string): boolean {
    for (const slot of this.slots.values()) if (slot.door === credentialId) return true;
    return false;
  }

  async releaseAll(): Promise<void> {
    for (const [key, slot] of [...this.slots.entries()]) await this.dropSlot(key, slot);
  }

  private async step(
    key: string,
    mapKey: string,
    door: string,
    messages: ChatMessage[],
    tools: Tool[] | undefined,
    model: string,
    credential?: string,
    onDelta?: (delta: StepDelta) => void,
    turn?: TurnHint,
  ): Promise<BridgeStep> {
    const declared = bridgeTools(tools);
    const system = systemText(messages);
    const fp = fingerprint(model, system, declared);
    const account = await this.options().account?.(credential);
    const signature = requestSignature(fp, account, messages);
    let slot = this.slots.get(key);

    if (slot?.lastStep && slot.lastRequest === signature) {
      this.touch(key, slot);
      return slot.lastStep;
    }
    if (slot && slot.account !== account) {
      await this.dropSlot(key, slot);
      slot = undefined;
    }
    const proxy = this.options().proxy;
    if (slot && slot.proxy !== proxy) {
      await this.dropSlot(key, slot);
      slot = undefined;
    }
    if (slot && abandonedTurn(messages, slot.session.pendingIds())) {
      await this.discard(key, mapKey, slot);
      slot = undefined;
    }
    if (slot && slot.fingerprint !== fp && slot.session.pendingIds().length === 0) {
      await this.dropSlot(key, slot);
      slot = undefined;
    }

    const opts = this.options();
    const pending = slot?.session.pendingIds() ?? [];
    const action = decideTurn(messages, pending);
    if (action.type === 'error') throw new BridgeInputError(action.message);
    const userTurn = action.type === 'user' ? action : undefined;

    if (!slot) {
      const resumable = userTurn && userTurn.stale.length === 0 && !unansweredCalls(messages);
      const resume = resumable ? opts.sessionMap?.resumeId(mapKey, account) : undefined;
      if (!resume) opts.sessionMap?.forget(mapKey, account);
      const base: OpenSpec = {
        model,
        system,
        tools: declared,
        cwd: opts.cwd,
        ocrHome: opts.ocrHome,
        ...(opts.cliPath ? { cliPath: opts.cliPath } : {}),
        ...(credential ? { credential } : {}),
        ...(opts.proxy ? { proxy: opts.proxy } : {}),
        ...(turn ? { turn } : {}),
        timeoutMs: opts.timeoutMs,
        firstUser: resume && userTurn ? (userTurn.blocks ?? userTurn.text) : seedPrompt(messages),
        ...(resume ? { resume } : {}),
      };
      let acceptBind = true;
      if (opts.sessionMap) base.onThreadId = (id) => { if (acceptBind) opts.sessionMap?.bind(mapKey, id, fp, account); };
      try {
        const opened = await this.opener.open(base);
        slot = { fingerprint: fp, account, door, ...(proxy ? { proxy } : {}), session: opened.session, lastUsed: Date.now() };
        this.slots.set(key, slot);
        this.touch(key, slot);
        this.enforceLimit();
        return await this.record(key, slot, signature, opened.first, opts.timeoutMs, onDelta);
      } catch (err) {
        if (!(resume && err instanceof ResumeError)) throw err;
        acceptBind = false;
        opts.sessionMap?.forget(mapKey, account);
        if (slot) this.release(key, slot);
        const seeded = await this.opener.open({ ...base, firstUser: seedPrompt(messages), resume: undefined, onThreadId: (id) => opts.sessionMap?.bind(mapKey, id, fp, account) });
        slot = { fingerprint: fp, account, door, ...(proxy ? { proxy } : {}), session: seeded.session, lastUsed: Date.now() };
        this.slots.set(key, slot);
        this.touch(key, slot);
        this.enforceLimit();
        return this.record(key, slot, signature, seeded.first, opts.timeoutMs, onDelta);
      }
    }

    const live = slot;
    const pendingStep = action.type === 'tools'
      ? live.session.settleTools(action.results)
      : live.session.pushUser(
          action.type === 'user' ? withStale(action.stale, action.blocks ?? action.text) : staleText(action.results),
          turn,
        );
    const step = await this.awaitStep(pendingStep, opts.timeoutMs, live.session, onDelta);
    live.lastRequest = signature;
    live.lastStep = step;
    this.touch(key, live);
    return step;
  }

  private async record(
    key: string,
    slot: Slot,
    signature: string,
    step: Promise<BridgeStep>,
    timeoutMs: number,
    onDelta?: (delta: StepDelta) => void,
  ): Promise<BridgeStep> {
    const value = await this.awaitStep(step, timeoutMs, slot.session, onDelta);
    slot.lastRequest = signature;
    slot.lastStep = value;
    this.touch(key, slot);
    return value;
  }

  private async awaitStep(
    step: Promise<BridgeStep>,
    timeoutMs: number,
    session: CodexSession,
    onDelta?: (delta: StepDelta) => void,
  ): Promise<BridgeStep> {
    const idleMs = this.options().stepIdleMs ?? STEP_IDLE_TIMEOUT_MS;
    const watch = withStepTimeout(step, Math.min(timeoutMs, idleMs), timeoutMs, () => session.interrupt());
    session.setDeltaListener(onDelta ? (delta) => { watch.progress(); onDelta(delta); } : null);
    session.setProgressListener(watch.progress);
    try {
      return await watch.promise;
    } catch (err) {
      if (err instanceof BridgeInputError) throw err;
      this.drop(session);
      throw err;
    } finally {
      session.setDeltaListener(null);
      session.setProgressListener(null);
    }
  }

  private drop(session: CodexSession): void {
    for (const [key, slot] of this.slots) {
      if (slot.session === session) void this.dropSlot(key, slot);
    }
  }

  private async dropSlot(key: string, slot: Slot): Promise<void> {
    this.release(key, slot);
    await slot.session.close().catch(() => undefined);
  }

  private async discard(key: string, mapKey: string, slot: Slot): Promise<void> {
    this.release(key, slot);
    this.options().sessionMap?.forget(mapKey, slot.account);
    await slot.session.close().catch(() => undefined);
  }

  private release(key: string, slot: Slot): void {
    if (this.slots.get(key) !== slot) return;
    this.slots.delete(key);
    if (slot.idle) clearTimeout(slot.idle);
    slot.idle = undefined;
  }

  private touch(key: string, slot: Slot): void {
    slot.lastUsed = Date.now();
    if (slot.idle) clearTimeout(slot.idle);
    const idleMs = this.options().idleMs ?? LIVE_IDLE_MS;
    if (!(idleMs > 0)) return;
    const timer = setTimeout(() => {
      slot.idle = undefined;
      if (this.slots.get(key) !== slot) return;
      if (this.active.has(key) || slot.session.pendingIds().length > 0) {
        this.touch(key, slot);
        return;
      }
      void this.dropSlot(key, slot);
    }, idleMs);
    (timer as { unref?: () => void }).unref?.();
    slot.idle = timer;
  }

  private enforceLimit(): void {
    const limit = this.options().maxSlots ?? LIVE_SLOT_LIMIT;
    if (!(limit > 0) || this.slots.size <= limit) return;
    const evictable = [...this.slots.entries()].filter(([key]) => !this.active.has(key)).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    const ordered = [
      ...evictable.filter(([, slot]) => slot.session.pendingIds().length === 0),
      ...evictable.filter(([, slot]) => slot.session.pendingIds().length > 0),
    ];
    for (const [key, slot] of ordered) {
      if (this.slots.size <= limit) break;
      void this.dropSlot(key, slot);
    }
  }

  private exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const run = prev.then(() => this.runActive(key, fn), () => this.runActive(key, fn));
    const tail = run.then(() => undefined, () => undefined);
    this.tails.set(key, tail);
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    return run;
  }

  private async runActive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    this.active.add(key);
    try { return await fn(); } finally { this.active.delete(key); }
  }
}

function doorOf(credential?: string): string {
  return credentialFor(credential).id;
}

function abandonedTurn(messages: ChatMessage[], pending: readonly string[]): boolean {
  if (pending.length === 0) return false;
  const action = decideTurn(messages, pending);
  return action.type !== 'tools' || action.text !== undefined;
}

function unansweredCalls(messages: ChatMessage[]): boolean {
  const answered = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === 'tool') {
      if (message.tool_call_id) answered.add(message.tool_call_id);
      continue;
    }
    if (message.role === 'assistant') return (message.tool_calls ?? []).some((call) => !answered.has(call.id));
  }
  return false;
}

function requestSignature(fp: string, account: string | undefined, messages: ChatMessage[]): string {
  return createHash('sha256').update(fp).update('\n').update(account ?? '').update('\n').update(JSON.stringify(messages)).digest('hex');
}

function staleText(results: ToolResultInput[]): string {
  const lines = results.map((result) => `[${result.id}]${result.isError ? ' (error)' : ''} ${result.content}`);
  return `Tool results returned after that turn was interrupted:\n${lines.join('\n')}`;
}

function withStale(stale: ToolResultInput[], content: BridgeContent): BridgeContent {
  if (stale.length === 0) return content;
  const prefix = staleText(stale);
  return typeof content === 'string' ? `${prefix}\n\n${content}` : [{ type: 'text', text: prefix }, ...content];
}

function withStepTimeout<T>(
  p: Promise<T>,
  idleMs: number,
  hardMs: number,
  onTimeout: () => void,
): { promise: Promise<T>; progress: () => void } {
  let settled = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let renew = (): void => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    const clear = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      if (hardTimer) clearTimeout(hardTimer);
    };
    const expire = (ms: number, idle: boolean): void => {
      if (settled) return;
      settled = true;
      clear();
      try { onTimeout(); } catch { /* the timeout still wins */ }
      reject(new BridgeTimeoutError(idle ? `codex-cli sent nothing for ${ms}ms; the step was abandoned` : `codex-cli timed out after ${ms}ms`));
    };
    const armIdle = (): void => {
      if (settled || !(idleMs > 0)) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => expire(idleMs, true), idleMs);
      (idleTimer as { unref?: () => void }).unref?.();
    };
    renew = armIdle;
    armIdle();
    if (hardMs > 0) {
      hardTimer = setTimeout(() => expire(hardMs, false), hardMs);
      (hardTimer as { unref?: () => void }).unref?.();
    }
    p.then(
      (value) => { if (settled) return; settled = true; clear(); resolve(value); },
      (err) => { if (settled) return; settled = true; clear(); reject(err); },
    );
  });
  return { promise, progress: () => renew() };
}
