import { existsSync, statSync } from 'node:fs';
import { delimiter } from 'node:path';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Codex binary this plugin should spawn.
 * Explicit config wins, then `CODEX_CLI_PATH`, then `codex` on PATH.
 */
export function resolveCliPath(explicit?: string): string {
  const fromArg = explicit?.trim();
  if (fromArg) return fromArg;
  const fromEnv = process.env.CODEX_CLI_PATH?.trim();
  if (fromEnv) return fromEnv;
  return 'codex';
}

export interface CliSpawn {
  file: string;
  /** Arguments that precede `app-server`, such as an npm shim's script path. */
  prefix: string[];
  shell: boolean;
}

/**
 * A command Bun can actually start.
 *
 * `uv_spawn` does not search `PATHEXT`, so the npm `codex.cmd` shim is invisible
 * to a bare `spawn('codex')`. A native exe is spawned directly. The npm layout
 * (`node.exe` plus `node_modules/@openai/codex/bin/codex.js` beside the shim)
 * is spawned as node, which keeps stdio on the CLI instead of on `cmd.exe`.
 * Any other Windows script falls back to `shell` only when its path has no
 * shell metacharacters.
 */
export function resolveCliSpawn(explicit?: string): CliSpawn {
  const requested = resolveCliPath(explicit);
  const found = locateCommand(requested);
  const shim = found ? npmCodexShim(found) : undefined;
  if (shim) return { file: shim.node, prefix: [shim.script], shell: false };
  const file = found ?? requested;
  const script = process.platform === 'win32' && /\.(cmd|bat)$/i.test(file);
  const shell = script && !/["&|<>^%\r\n!]/.test(file);
  return { file, prefix: [], shell };
}

function locateCommand(command: string): string | undefined {
  if (command.includes('/') || command.includes('\\') || command.includes('.')) {
    return existsSync(command) ? command : undefined;
  }
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];
  const ranked = [...exts].sort((a, b) => extRank(a) - extRank(b));
  for (const ext of ranked) {
    for (const dir of dirs) {
      const candidate = join(dir, command + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function extRank(ext: string): number {
  const value = ext.toLowerCase();
  if (value === '.exe' || value === '.com') return 0;
  if (value === '.cmd' || value === '.bat') return 1;
  return 2;
}

function npmCodexShim(command: string): { node: string; script: string } | undefined {
  if (!/\.(cmd|bat|ps1)$/i.test(command)) return undefined;
  const dir = dirname(command);
  const script = join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  if (!existsSync(script)) return undefined;
  const node = join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
  return { node: existsSync(node) ? node : 'node', script };
}

/** Directory the machine login lives in. A private credential home is not this path. */
export function machineCodexHome(): string {
  const fromEnv = process.env.CODEX_HOME?.trim();
  return fromEnv || join(homedir(), '.codex');
}

/** `auth.json` is present. A stat, never a read: the file holds the CLI's tokens. */
export function localLoginPresent(home: string = machineCodexHome()): boolean {
  try {
    return statSync(join(home, 'auth.json')).size > 1;
  } catch {
    return false;
  }
}

/** mtime+size of `auth.json`, so a `codex login` in another terminal recycles the machine process. */
export function authStamp(home: string): string {
  try {
    const st = statSync(join(home, 'auth.json'));
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return existsSync(home) ? 'missing' : 'missing';
  }
}
