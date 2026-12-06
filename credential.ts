import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { BridgeInputError } from './errors.js';

/**
 * Marker core stores for "this machine's CLI login" (ADR-0006). The same
 * spelling qoder-cli-models uses, so one credential row means the same door
 * on every CLI plugin.
 */
export const MACHINE_LOGIN_VALUE = 'ocr:machine';

/** A browser sign-in whose tokens live in a private CODEX_HOME, not in the key text. */
export const HOME_PREFIX = 'ocr:codex:';

const HOME_ID_RE = /^[a-zA-Z0-9-]{8,80}$/;

export type CredentialDoor = 'machine' | 'key' | 'home';

export interface CodexCredential {
  readonly door: CredentialDoor;
  /** Cache key. Never the secret. */
  readonly id: string;
  /** API key, only when `door === 'key'`. */
  readonly secret?: string;
  /** Private home id, only when `door === 'home'`. */
  readonly homeId?: string;
}

/** Which door a stored value is, and the id the process cache may use. */
export function credentialFor(secret?: string): CodexCredential {
  const value = secret?.trim();
  if (!value || value === MACHINE_LOGIN_VALUE) return { door: 'machine', id: 'machine' };
  if (value.startsWith(HOME_PREFIX)) {
    const homeId = value.slice(HOME_PREFIX.length);
    if (!HOME_ID_RE.test(homeId)) throw new BridgeInputError('codex-cli home credential is not a login id this plugin issued');
    return { door: 'home', id: `home:${homeId}`, homeId };
  }
  const id = createHash('sha256').update(value).digest('hex').slice(0, 16);
  return { door: 'key', id: `key:${id}`, secret: value };
}

/** CODEX_HOME for this door. `undefined` means the machine default (do not override). */
export function codexHomeFor(ocrHome: string, credential: CodexCredential): string | undefined {
  if (credential.door === 'machine') return undefined;
  const leaf = credential.door === 'home' ? credential.homeId! : credential.id.replaceAll(':', '-');
  return join(ocrHome, 'plugins', 'codex-cli-homes', leaf);
}

/** Child environment: private home when this door has one, and only the OCR proxy. */
export function childEnv(home: string | undefined, proxy: string | undefined, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  if (home) env.CODEX_HOME = home;
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete env[key];
  if (proxy) {
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
    env.ALL_PROXY = proxy;
  }
  return env;
}
