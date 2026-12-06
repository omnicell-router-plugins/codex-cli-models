import type { ModelServicePlugin, ModelServicePluginHost } from '../../backend/src/plugins/types.js';
import type { PluginEgressMode } from '../../backend/src/utils/proxy.js';
import { pullCodexModels } from './catalog.js';
import { resolveCliPath, localLoginPresent } from './cli-path.js';
import { BridgeAuthError, BridgeEgressError } from './errors.js';
import { SessionHub, type HubOptions } from './hub.js';
import { RpcError } from './link.js';
import { cancelWebLogin, pollWebLogin, startWebLogin } from './login.js';
import { createBridgeProvider } from './provider.js';
import { quotaFromRead } from './quota.js';
import { accountFor, adopt, lastAuthVerdict, listModels, readRateLimits, reapIdle, spawnReady, stopAll, createOpener } from './runtime.js';
import { SessionMap, sessionMapPath } from './session-map.js';

const IDLE_REAP_MS = 30 * 60_000;
const REAP_INTERVAL_MS = 60_000;
/** Target the egress split is matched against. The CLI dials; this URL is never fetched. */
const PROXY_TARGET = 'https://api.openai.com';

/**
 * Outbound model service. The calling harness owns the agent loop. This plugin
 * opens one Codex thread per OCR session and returns assistant text or the
 * tool calls that harness declared.
 */
export function createPlugin(host: ModelServicePluginHost): ModelServicePlugin {
  const hubs = new Map<string, SessionHub>();
  const sessions = new SessionMap(sessionMapPath(host.ocrHome()));
  let reaper: ReturnType<typeof setInterval> | undefined;
  const startReaper = (): void => {
    if (reaper) return;
    reaper = setInterval(() => {
      reapIdle(IDLE_REAP_MS, (id) => {
        for (const hub of hubs.values()) if (hub.hasLiveCredential(id)) return true;
        return false;
      });
    }, REAP_INTERVAL_MS);
    (reaper as { unref?: () => void }).unref?.();
  };
  const egressMode = (): PluginEgressMode => {
    const value = host.config().egress;
    return value === 'proxy' || value === 'direct' ? value : 'inherit';
  };
  const proxyFor = (provider: string): string | undefined => {
    const verdict = host.egressProxyFor(PROXY_TARGET, { provider }, egressMode());
    if (verdict.mode === 'direct' && verdict.wantsProxy) throw new BridgeEgressError();
    return verdict.mode === 'proxy' ? verdict.url : undefined;
  };
  const cliPath = (): string | undefined => {
    const raw = host.config().cliPath;
    return resolveCliPath(typeof raw === 'string' ? raw : undefined);
  };
  const baseOptions = (): Pick<HubOptions, 'cwd' | 'ocrHome' | 'cliPath' | 'timeoutMs'> => {
    const config = host.config();
    const cwd = typeof config.cwd === 'string' && config.cwd.trim() ? config.cwd.trim() : process.cwd();
    const cli = cliPath();
    return { cwd, ocrHome: host.ocrHome(), ...(cli ? { cliPath: cli } : {}), timeoutMs: host.constants.providerTimeoutMs };
  };
  const acquireOpts = (provider: string, credential?: string) => {
    const proxy = proxyFor(provider);
    return {
      ocrHome: host.ocrHome(),
      cliPath: cliPath(),
      ...(proxy ? { proxy } : {}),
      ...(credential ? { credential } : {}),
      timeoutMs: host.constants.providerTimeoutMs,
      busy: (id: string) => hubs.get(provider)?.hasLiveCredential(id) ?? false,
    };
  };
  const hubFor = (provider: string): SessionHub => {
    const existing = hubs.get(provider);
    if (existing) return existing;
    const bound: { hub?: SessionHub } = {};
    const hub = new SessionHub(createOpener((id) => bound.hub?.hasLiveCredential(id) ?? false), () => {
      const proxy = proxyFor(provider);
      return {
        ...baseOptions(),
        ...(proxy ? { proxy } : {}),
        sessionMap: sessions,
        account: (secret) => accountFor(acquireOpts(provider, secret)),
      };
    });
    bound.hub = hub;
    hubs.set(provider, hub);
    return hub;
  };
  const providerOf = (id: string | undefined): string => id?.trim() || 'codex-cli';
  return {
    createProvider: (config) => {
      startReaper();
      return createBridgeProvider(host, hubFor(providerOf(config.name)), config.apiKey);
    },
    pullModels: (id, opts) => pullCodexModels(
      host,
      () => listModels(acquireOpts(providerOf(id), opts.apiKey)),
      id,
      opts,
    ),
    probe: async (opts) => {
      const started = Date.now();
      const provider = providerOf(opts.provider);
      try {
        await listModels(acquireOpts(provider, opts.apiKey));
        return { ok: true, kind: 'codex-auth', model: opts.model, latencyMs: Date.now() - started };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          kind: 'codex-auth',
          model: opts.model,
          latencyMs: Date.now() - started,
          authHint: /auth|login|credential|not found/i.test(message),
          upstreamBody: message,
        };
      }
    },
    authTypes: ['webLogin', 'key', 'none'],
    localLogin: () => {
      const verdict = lastAuthVerdict();
      return { available: verdict ?? localLoginPresent(), command: 'codex login' };
    },
    webLogin: {
      start: (opts) => {
        const provider = providerOf(opts.provider);
        return startWebLogin({
          ocrHome: () => host.ocrHome(),
          spawn: (home) => spawnReady(home, cliPath(), proxyFor(provider), host.constants.providerTimeoutMs),
        }, provider);
      },
      poll: async (opts) => {
        const provider = providerOf(opts.provider);
        const result = await pollWebLogin(provider);
        if (result.link && result.token) {
          adopt(acquireOpts(provider, result.token), result.link);
        }
        return {
          done: result.done,
          ...(result.error ? { error: result.error } : {}),
          ...(result.token ? { token: result.token } : {}),
        };
      },
    },
    quotaCheck: async (ctx) => {
      try {
        const read = await readRateLimits(acquireOpts(ctx.providerId, ctx.key));
        return quotaFromRead(read.body, read.plan);
      } catch (err) {
        if (err instanceof BridgeAuthError) return { ok: false, reason: 'auth', verdict: 'credential-rejected' };
        if (err instanceof RpcError && (err.code === -32601 || /not supported|unavailable/i.test(err.message))) {
          return { ok: true, windows: [] };
        }
        const message = err instanceof Error ? err.message : String(err);
        if (/unauthori[sz]ed|not logged in/i.test(message)) {
          return { ok: false, reason: 'auth', verdict: 'credential-rejected' };
        }
        return { ok: false, reason: 'network', verdict: 'unreachable' };
      }
    },
    onConfigChange: async () => {
      for (const hub of hubs.values()) await hub.releaseAll();
      await cancelWebLogin();
      await stopAll();
    },
  };
}
