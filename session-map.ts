import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Disk cap. Newest stays at the head. */
export const SESSION_MAP_LIMIT = 10_000;

const THREAD_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const SCHEMA_VERSION = 1;

interface Entry {
  key: string;
  threadId: string;
  fingerprint: string;
  account?: string;
}

function boundKey(key: string, account?: string): string {
  return account ? `${key}\u0000${account}` : key;
}

/**
 * OCR session → Codex thread id. A thread belongs to the account that created
 * it, so one session under two logins keeps two bindings.
 */
export class SessionMap {
  private entries: Entry[] = [];
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly file: string, private readonly limit = SESSION_MAP_LIMIT) {
    this.entries = load(file, limit);
  }

  resumeId(key: string, account?: string): string | undefined {
    const idx = this.indexOf(boundKey(key, account));
    if (idx >= 0) return this.promote(idx);
    if (!account) {
      const prefix = `${key}\u0000`;
      const any = this.entries.findIndex((entry) => entry.key === key || entry.key.startsWith(prefix));
      return any >= 0 ? this.promote(any) : undefined;
    }
    return undefined;
  }

  bind(key: string, threadId: string, fingerprint: string, account?: string): void {
    if (!THREAD_RE.test(threadId)) return;
    const hash = createHash('sha256').update(fingerprint).digest('hex');
    const storage = boundKey(key, account);
    const idx = this.indexOf(storage);
    if (idx === 0) {
      const head = this.entries[0]!;
      if (head.threadId === threadId && head.fingerprint === hash) return;
    }
    if (idx >= 0) this.entries.splice(idx, 1);
    this.entries.unshift({ key: storage, threadId, fingerprint: hash, ...(account ? { account } : {}) });
    if (this.entries.length > this.limit) this.entries.length = this.limit;
    this.persist();
  }

  forget(key: string, account?: string): void {
    let removed = false;
    for (const storage of account ? [boundKey(key, account)] : [key]) {
      const idx = this.indexOf(storage);
      if (idx >= 0) {
        this.entries.splice(idx, 1);
        removed = true;
      }
    }
    if (!account) {
      const prefix = `${key}\u0000`;
      const next = this.entries.filter((entry) => entry.key !== key && !entry.key.startsWith(prefix));
      if (next.length !== this.entries.length) {
        this.entries = next;
        removed = true;
      }
    }
    if (removed) this.persist();
  }

  flushed(): Promise<void> {
    return this.writeChain;
  }

  private indexOf(storage: string): number {
    return this.entries.findIndex((entry) => entry.key === storage);
  }

  private promote(idx: number): string {
    const entry = this.entries[idx]!;
    if (idx > 0) {
      this.entries.splice(idx, 1);
      this.entries.unshift(entry);
      this.persist();
    }
    return entry.threadId;
  }

  private persist(): void {
    const snapshot = JSON.stringify({ v: SCHEMA_VERSION, entries: this.entries });
    const file = this.file;
    this.writeChain = this.writeChain.then(() => writeAtomic(file, snapshot)).catch(() => undefined);
  }
}

export function sessionMapPath(ocrHome: string): string {
  return join(ocrHome, 'plugins', 'codex-cli-models-sessions.json');
}

function load(file: string, limit: number): Entry[] {
  let raw: string;
  try { raw = readFileSync(file, 'utf8'); } catch { return []; }
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; entries?: unknown };
    if (parsed.v !== SCHEMA_VERSION || !Array.isArray(parsed.entries)) return [];
    const entries: Entry[] = [];
    for (const row of parsed.entries) {
      if (!row || typeof row !== 'object') continue;
      const item = row as Partial<Entry>;
      if (typeof item.key !== 'string' || !item.key) continue;
      if (typeof item.threadId !== 'string' || !THREAD_RE.test(item.threadId)) continue;
      if (typeof item.fingerprint !== 'string' || !item.fingerprint) continue;
      const account = typeof item.account === 'string' && item.account ? item.account : undefined;
      entries.push({ key: item.key, threadId: item.threadId, fingerprint: item.fingerprint, ...(account ? { account } : {}) });
      if (entries.length >= limit) break;
    }
    return entries;
  } catch {
    return [];
  }
}

function writeAtomic(file: string, data: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  try {
    renameSync(tmp, file);
  } catch {
    rmSync(file, { force: true });
    renameSync(tmp, file);
  }
}
