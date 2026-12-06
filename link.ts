import { Readable, Writable } from 'node:stream';

/** One JSON-RPC message. The app-server omits the `"jsonrpc"` header. */
export interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export class RpcError extends Error {
  constructor(message: string, readonly code?: number, readonly data?: unknown) {
    super(message);
    this.name = 'RpcError';
  }
}

export interface CodexLink {
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  respond(id: number | string, result: unknown): void;
  respondError(id: number | string, message: string): void;
  /** Server requests and notifications for one thread. Events that arrived first are replayed. */
  subscribe(threadId: string, handler: (msg: RpcMessage) => void): () => void;
  /** Messages with no thread id (login, account). */
  onGlobal(handler: (msg: RpcMessage) => void): () => void;
  onClose(handler: (err: Error) => void): () => void;
  close(): void;
}

const BUFFER_CAP = 200;

/** Newline-delimited JSON-RPC over the app-server's stdio. */
export function attachLink(
  stdout: Readable,
  stdin: Writable,
  exited?: Promise<number | null>,
  stderr?: () => string,
  stop?: () => void,
): CodexLink {
  let nextId = 1;
  let buf = '';
  let closed = false;
  const pending = new Map<number | string, { resolve: (value: unknown) => void; reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> }>();
  const subs = new Map<string, (msg: RpcMessage) => void>();
  const early = new Map<string, RpcMessage[]>();
  const globals = new Set<(msg: RpcMessage) => void>();
  const closers = new Set<(err: Error) => void>();

  const failAll = (err: Error): void => {
    if (closed) return;
    closed = true;
    for (const slot of pending.values()) {
      if (slot.timer) clearTimeout(slot.timer);
      slot.reject(err);
    }
    pending.clear();
    for (const fn of closers) fn(err);
    try { stop?.(); } catch { /* already gone */ }
  };

  const send = (msg: RpcMessage): void => {
    if (closed) throw new RpcError('codex app-server is closed');
    stdin.write(`${JSON.stringify(msg)}\n`);
  };

  const dispatch = (msg: RpcMessage): void => {
    if (msg.id !== undefined && msg.method === undefined) {
      const slot = pending.get(msg.id);
      if (!slot) return;
      pending.delete(msg.id);
      if (slot.timer) clearTimeout(slot.timer);
      if (msg.error) slot.reject(new RpcError(msg.error.message || 'codex app-server request failed', msg.error.code, msg.error.data));
      else slot.resolve(msg.result);
      return;
    }
    const threadId = threadIdOf(msg);
    if (!threadId) {
      for (const fn of globals) fn(msg);
      return;
    }
    const sub = subs.get(threadId);
    if (sub) {
      sub(msg);
      return;
    }
    const queue = early.get(threadId) ?? [];
    queue.push(msg);
    if (queue.length > BUFFER_CAP) queue.shift();
    early.set(threadId, queue);
  };

  const onData = (chunk: Buffer | string): void => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
      if (!line) continue;
      let msg: RpcMessage;
      try {
        msg = JSON.parse(line) as RpcMessage;
      } catch {
        failAll(new RpcError('codex app-server sent a line that is not JSON'));
        return;
      }
      dispatch(msg);
    }
  };

  stdout.on('data', onData);
  stdout.on('error', (err) => failAll(err instanceof Error ? err : new Error(String(err))));
  stdout.on('end', () => failAll(new RpcError(exitMessage(stderr?.()))));
  void exited?.then((code) => {
    if (code === 0 || code === null) failAll(new RpcError(exitMessage(stderr?.())));
    else failAll(new RpcError(exitMessage(stderr?.(), code)));
  });

  return {
    request(method, params, timeoutMs) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = timeoutMs && timeoutMs > 0
          ? setTimeout(() => {
              pending.delete(id);
              reject(new RpcError(`codex app-server ${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;
        if (timer) (timer as { unref?: () => void }).unref?.();
        pending.set(id, { resolve, reject, timer });
        try {
          send({ id, method, params: params ?? {} });
        } catch (err) {
          pending.delete(id);
          if (timer) clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },
    notify(method, params) {
      send({ method, params: params ?? {} });
    },
    respond(id, result) {
      send({ id, result });
    },
    respondError(id, message) {
      send({ id, error: { code: -32000, message } });
    },
    subscribe(threadId, handler) {
      const queued = early.get(threadId) ?? [];
      early.delete(threadId);
      subs.set(threadId, handler);
      for (const msg of queued) handler(msg);
      return () => {
        if (subs.get(threadId) === handler) subs.delete(threadId);
      };
    },
    onGlobal(handler) {
      globals.add(handler);
      return () => globals.delete(handler);
    },
    onClose(handler) {
      closers.add(handler);
      return () => closers.delete(handler);
    },
    close() {
      failAll(new RpcError('codex app-server closed'));
    },
  };
}

export function threadIdOf(msg: RpcMessage): string | undefined {
  const params = msg.params;
  if (!params || typeof params !== 'object') return undefined;
  const row = params as { threadId?: unknown; thread?: { id?: unknown } };
  if (typeof row.threadId === 'string' && row.threadId) return row.threadId;
  if (typeof row.thread?.id === 'string' && row.thread.id) return row.thread.id;
  return undefined;
}

function exitMessage(stderr: string | undefined, code?: number): string {
  const tail = stderr?.trim();
  const head = code === undefined ? 'codex app-server exited' : `codex app-server exited (${code})`;
  return tail ? `${head}: ${tail}` : head;
}
