/** Operator-facing failures that are not a Codex transport error. */

export class BridgeInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeInputError';
  }
}

/** The machine has no `codex login`, or the stored credential was rejected. */
export class BridgeAuthError extends Error {
  constructor(message = 'codex is not logged in on this machine. Run `codex login`, or connect an API key in the console.') {
    super(message);
    this.name = 'BridgeAuthError';
  }
}

/** ChatGPT usage limit. Waiting or another account is the fix; the model itself is fine. */
export class BridgeQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeQuotaError';
  }
}

/** The plan does not cover this model. */
export class BridgeEntitlementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeEntitlementError';
  }
}

/** Forced proxy with no usable endpoint. */
export class BridgeEgressError extends Error {
  constructor(message = 'codex-cli was set to use the outbound proxy, but no proxy endpoint is available.') {
    super(message);
    this.name = 'BridgeEgressError';
  }
}

/** The model step exceeded the provider clock, or the turn went silent. */
export class BridgeTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeTimeoutError';
  }
}

/** `thread/resume` could not reopen that thread. The caller seeds a new one. */
export class ResumeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResumeError';
  }
}

/** A turn that ended `failed`, classified by `codexErrorInfo` when the server sent one. */
export function errorFromTurn(error: unknown): Error {
  const row = error && typeof error === 'object' ? (error as { message?: unknown; codexErrorInfo?: unknown }) : {};
  const info = row.codexErrorInfo;
  const kind = typeof info === 'string'
    ? info
    : info && typeof info === 'object'
      ? Object.keys(info as object)[0] ?? ''
      : '';
  const message = typeof row.message === 'string' && row.message ? row.message : kind || 'codex turn failed';
  if (kind === 'unauthorized') return new BridgeAuthError(message);
  if (kind === 'usageLimitExceeded') return new BridgeQuotaError(message);
  if (kind === 'contextWindowExceeded' || kind === 'badRequest') return new BridgeInputError(message);
  return new Error(message);
}
