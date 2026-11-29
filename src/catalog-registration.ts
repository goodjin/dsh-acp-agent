/**
 * Getting the ACP models into the model catalog.
 *
 * The catalog is global to one Host generation and DSH's own picker reads it,
 * so registering here is what makes an external agent's models appear in the
 * composer — without replacing that picker. Without it the session runs on the
 * external agent while the model list stays native-only, which reads as a
 * picker that has quietly stopped matching the session.
 */

import { catalogAdapter, providerRoute } from './catalog.ts'
import type { CatalogDeps } from './catalog.ts'
import type { AcpDialect } from './index.ts'
import { isModelBackedAgent } from './model-plugins.ts'
import type { AcpPresetConfig, PresetConfig } from './registry.ts'
import { loadAllSelections } from './selection.ts'

/**
 * The preset configs mounted in this process, keyed by preset id.
 *
 * Module-level for the same reason the model-refresh refresher table is: the
 * selection route is its own loader row and shares nothing with the preset
 * rows but the module graph, yet its GET must answer with each preset's RAW
 * model list — which lives in the preset row's config (`acp-codex` row carries
 * Codex's declared models, `acp-cursor` Cursor's, …). Without this table the route
 * has no way to reach that config (its `apply` gets an empty `deps`, never the
 * host's preset config), so `configOf` reads `undefined` and every preset comes
 * back with an empty model list — the settings section renders six empty
 * subsections, nothing to check, so no whitelist ever lands and the picker
 * stays all-on (2026-11-27 field report). Each preset row registers its own
 * config as it mounts; re-mounting overwrites the entry.
 */
const presetConfigs = new Map<string, AcpPresetConfig>()

/** Register (or replace) one preset's config. Called from the preset row. */
export function registerPresetConfig(presetId: string, config: AcpPresetConfig): void {
  presetConfigs.set(presetId, config)
}

/** One preset's config, or `undefined` when no preset row mounted one. */
export function presetConfigOf(presetId: string): AcpPresetConfig | undefined {
  return presetConfigs.get(presetId)
}

/** Forget every registered preset config (tests use this between cases). */
export function clearPresetConfigs(): void {
  presetConfigs.clear()
}

/**
 * One model as a live `session/new` reply reported it.
 *
 * The same shape `AcpDialect.readModels` returns, keyed by preset so several
 * configured agents each keep their own report.
 */
export type ReportedModel = { readonly id: string; readonly name: string; readonly description?: string; readonly contextWindow?: number }

/**
 * The models the agents themselves reported, per preset.
 *
 * The picker is meant to serve what the agent serves — not the operator's
 * configured guess that predates the first turn. The runner reads the list off
 * each `session/new` reply and records it here; the catalog adapter prefers
 * this report over the configured list the moment one exists.
 */
export interface RuntimeModels {
  /** Record (or replace) one preset's report. A re-opened session reports afresh. */
  record(presetId: string, models: readonly ReportedModel[]): void
  /** The preset's latest report, or `undefined` while none has arrived. */
  modelsOf(presetId: string): readonly ReportedModel[] | undefined
}

/**
 * A ledger that joins the declared list's context windows into every report
 * it records.
 *
 * See {@link mergeDeclaredWindows}: the runtime report stays authoritative,
 * but a model the agent reports without a window keeps the declared one,
 * so compaction keeps a capacity it had while only the declared list existed.
 * @param declaredOf - the configured list per preset, as declared at attach time.
 */
export function runtimeModelsWithDeclaredWindows(
  declaredOf: (presetId: string) => readonly ReportedModel[] | undefined,
): RuntimeModels & { readonly inner: RuntimeModels } {
  const inner = runtimeModels()
  return {
    inner,
    record: (presetId, models) => inner.record(presetId, mergeDeclaredWindows(declaredOf(presetId), models)),
    modelsOf: presetId => inner.modelsOf(presetId),
  }
}

/** One in-memory report ledger, shared by the runner seam and the catalog adapter. */
export function runtimeModels(): RuntimeModels {
  const byPreset = new Map<string, readonly ReportedModel[]>()
  return {
    record: (presetId, models) => {
      // Keep only entries an agent could actually serve: a model names itself
      // with a wire id, and anything else would render as a broken picker row.
      const valid = models.filter(model => typeof model?.id === 'string')
      // An empty (or all-invalid) report must not overwrite a non-empty one:
      // the host caches the catalog per generation, so one empty answer sticks
      // and the picker would keep showing "select a model". A truly empty
      // answer only lands when there is no old value to protect.
      if (valid.length === 0) {
        const previous = byPreset.get(presetId)
        if (previous !== undefined && previous.length > 0) return
      }
      byPreset.set(presetId, valid)
    },
    modelsOf: presetId => byPreset.get(presetId),
  }
}

/**
 * Merge the declared list's context windows into a runtime report.
 *
 * A runtime report replaces the declared list wholesale — the picker serves
 * what the agent actually serves. But the window must not ride that replace
 * out: agents that report no window for a model (most of them) would leave
 * compaction without a capacity it had while only the declared list existed.
 * Windows join per id — the runtime's when it reports one, the declared
 * value as the fallback; every other field stays the runtime's. Models the
 * agent no longer serves do not come back.
 */
export function mergeDeclaredWindows(
  declared: readonly ReportedModel[] | undefined,
  runtime: readonly ReportedModel[],
): readonly ReportedModel[] {
  const windows = new Map(declared === undefined ? [] : declared
    .filter(model => model.contextWindow !== undefined)
    .map(model => [model.id, model.contextWindow]))
  return runtime.map(model => (
    model.contextWindow !== undefined || !windows.has(model.id)
      ? model
      : { ...model, contextWindow: windows.get(model.id) }
  ))
}

/**
 * The provider routes this configuration adds to the catalog.
 *
 * One per preset, named after the preset so the picker's provider column reads
 * as the agent rather than as a generic adapter.
 */
export function catalogRoutes(config: PresetConfig): string[] {
  return Object.keys(config.presets).map(providerRoute)
}

/**
 * The models one preset's agent offers the picker.
 *
 * Shared by every path that answers for the catalog (the mounted plugin and the
 * standalone entry alike): two places deriving this differently is how the
 * picker and the dispatcher start disagreeing about what an agent serves.
 */
export function modelsOfPreset(
  config: PresetConfig,
  factory: { dialectFor(presetId: string, preset: AcpPresetConfig): AcpDialect | undefined },
  presetId: string,
): readonly { id: string; name: string; description?: string; contextWindow?: number }[] {
  const preset = config.presets[presetId]
  if (preset === undefined) return []
  const dialect = factory.dialectFor(presetId, preset)
  // Not ours, or an agent that publishes nothing: no models to advertise.
  // A model row has no frame dialect of its own — it is answered inside the
  // native loop — so the configured list is the catalog, and that is exactly
  // what the picker offers. This has to read the same list the plugin gate
  // reads; naming one member of it here is how a row ends up registered with
  // an empty model list.
  if (dialect === undefined && !isModelBackedAgent(preset.agent)) return []
  return preset.models ?? []
}

/**
 * Register the ACP routes with the host's model registry.
 *
 * Reads every built-in preset's positive whitelist off disk first, so the
 * catalog's `modelsFor` filters against the in-memory snapshot from the very
 * first publish — the picker never advertises a model the user has unchecked.
 * The read is best-effort: a host that cannot read the file (no DSH_HOME, a
 * permission edge) just keeps the default "everything is on", which is the
 * pre-existing behavior and never breaks a session.
 *
 * Silently does nothing when the host has no registry: dispatch still works
 * without it, and failing the whole attach over a missing catalog would take
 * the sessions down with it. Registers nothing when there are no presets,
 * because an empty registration is rejected by the runtime.
 */
export async function registerCatalog(ctx: unknown, config: PresetConfig, deps: CatalogDeps): Promise<void> {
  // Best-effort: a read failure must not fail the attach. The snapshot stays
  // empty (every preset = "no file = everything on"), which is the safe default.
  // The failure is named, not swallowed: a persistently unreadable DSH_HOME
  // (permissions, a half-written file) would otherwise leave every preset on
  // "all models" with no signal as to why the user's saved selections are
  // being ignored (2026-11-26 review, P1).
  await loadAllSelections().catch(error => {
    console.warn(`[acp-agent] whitelist read failed, every preset shows all models: ${error instanceof Error ? error.message : String(error)}`)
  })
  const routes = catalogRoutes(config)
  if (routes.length === 0) return
  const registry = registryOf(ctx)
  if (registry === undefined) return
  registry.registerAdapter(routes, catalogAdapter(config, deps))
}

type RegistryLike = {
  registerAdapter(providers: string[], adapter: unknown): unknown
}

/**
 * Read the host's LLM registry, or `undefined` when this host has none.
 *
 * The registry is looked up through `get` when the context offers it — the same
 * seam the entry uses for `approval` and `sessionProjections`. The property
 * fallback is guarded because on a cordis context an uninjected property throws
 * on read, and "this host has no registry" must stay a normal composition, not
 * a failed mount.
 */
function registryOf(ctx: unknown): RegistryLike | undefined {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  const getter = ctx as { get?: unknown }
  let llm: unknown
  if (typeof getter.get === 'function') {
    llm = (getter.get as (key: string) => unknown).call(ctx, 'llm')
  } else {
    try {
      llm = (ctx as { llm?: unknown }).llm
    } catch {
      // The context refuses the read rather than answering "absent"; that is
      // the same "no registry here" as a missing property.
      return undefined
    }
  }
  if (typeof llm !== 'object' || llm === null) return undefined
  const register = (llm as { registerAdapter?: unknown }).registerAdapter
  return typeof register === 'function' ? (llm as RegistryLike) : undefined
}