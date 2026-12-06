import type { ModelServicePluginHost } from '../../backend/src/plugins/types.js';
import { toOcrDef, type VendorCapabilities, type VendorReasoning } from '../../backend/src/plugins/catalog-def.js';
import { BridgeAuthError, BridgeEntitlementError } from './errors.js';
import { knownModalities } from './messages.js';

/** One row of `model/list`. Anything the vendor did not send stays unset. */
export interface CodexModel {
  id?: string;
  model?: string;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: Array<{ reasoningEffort?: string } | string>;
  /** Absent on older catalogs. The vendor's own rule is to treat that as text+image. */
  inputModalities?: string[];
  contextWindow?: number;
}

export function modelIdOf(row: CodexModel): string {
  return (row.model || row.id || '').trim();
}

export function dedupeModels(rows: CodexModel[]): CodexModel[] {
  const byId = new Map<string, CodexModel>();
  for (const row of rows) {
    if (row.hidden === true) continue;
    const id = modelIdOf(row);
    if (!id) continue;
    const prev = byId.get(id);
    if (!prev || (row.isDefault === true && prev.isDefault !== true)) byId.set(id, row);
  }
  return [...byId.values()];
}

export function modelToDef(row: CodexModel): Record<string, unknown> {
  const id = modelIdOf(row);
  const caps: VendorCapabilities = { id };
  const name = row.displayName?.trim();
  if (name) caps.name = name;
  const efforts = effortsOf(row);
  if (efforts.length > 0) {
    const reasoning: VendorReasoning = { efforts };
    const fallback = row.defaultReasoningEffort?.trim();
    if (fallback) reasoning.defaultEffort = fallback;
    // The published table is the off switch. No `none` means thinking stays on.
    if (!efforts.some((level) => level.toLowerCase() === 'none')) reasoning.disableable = false;
    caps.reasoning = reasoning;
  }
  const modalities = knownModalities(row.inputModalities ?? ['text', 'image']);
  if (modalities.length > 0) caps.inputModalities = modalities;
  if (typeof row.contextWindow === 'number' && row.contextWindow > 0) caps.limit = { context: row.contextWindow };
  if (row.isDefault === true) caps.vendor = { isDefault: true };
  return toOcrDef(caps);
}

function effortsOf(row: CodexModel): string[] {
  const out: string[] = [];
  for (const entry of row.supportedReasoningEfforts ?? []) {
    const level = (typeof entry === 'string' ? entry : entry?.reasoningEffort)?.trim();
    if (level && !out.includes(level)) out.push(level);
  }
  return out;
}

export async function pullCodexModels(
  host: ModelServicePluginHost,
  listModels: () => Promise<CodexModel[]>,
  id: string,
  opts: { pattern?: string; ids?: string[]; dryRun?: boolean } = {},
): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
  if (!host.pull.getProviderNode(id)) {
    return { httpStatus: 404, body: { success: false, error: `Provider '${id}' is not defined in the provider defs file` } };
  }
  let rows: CodexModel[];
  try {
    rows = await listModels();
  } catch (err) {
    if (err instanceof BridgeAuthError) {
      return { httpStatus: 401, body: { success: false, authHint: true, error: err.message } };
    }
    if (err instanceof BridgeEntitlementError) {
      return { httpStatus: 403, body: { success: false, reasonCode: 'pull_forbidden', error: err.message } };
    }
    return {
      httpStatus: 502,
      body: { success: false, reasonCode: 'pull_unreachable', cause: err instanceof Error ? err.message : String(err) },
    };
  }
  const models = dedupeModels(rows).map((row) => modelToDef(row)).filter((row) => row.id);
  const enriched = (await host.pull.enrichFromCatalog(models, id)) as Array<Record<string, unknown> & { id: string }>;
  const pattern = opts.pattern?.trim();
  const idFilter = opts.ids?.length ? new Set(opts.ids.map(String)) : undefined;
  const matched = enriched.filter(
    (row) => (!pattern || host.pull.matchesGlob(pattern, String(row.id))) && (!idFilter || idFilter.has(String(row.id))),
  );
  const existing = host.pull.getModelDefs(id);
  const pullable = matched.filter((row) => !(String(row.id) in existing));
  if (opts.dryRun) {
    return { httpStatus: 200, body: { status: 'ok', live: true, matched: matched.length, pullable: pullable.length, models: pullable } };
  }
  let pulled = 0;
  for (const row of pullable) {
    const result = host.pull.upsertModel(id, String(row.id), host.pull.catalogToDef(row));
    if (!result.success) return { httpStatus: 400, body: result };
    pulled++;
  }
  return {
    httpStatus: 200,
    body: { status: 'ok', success: true, live: true, matched: matched.length, pullable: pullable.length, pulled, skipped: matched.length - pullable.length },
  };
}
