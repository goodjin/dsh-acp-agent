/**
 * The refresh behind the settings section's "刷新模型列表" buttons.
 *
 * The runtime model ledger (`catalog-registration.ts`) is what the picker and
 * this plugin's settings section both read; a refresh means fetching an
 * upstream list for one preset and recording it there. Each preset row
 * registers its own refresher (`registerModelRefresher`) when it mounts — the
 * ledger is per row, so the route can only reach it through this registry.
 *
 * Per provider, honestly:
 * - **The ACP agents** (qoder, claude, cursor) publish their
 *   model list only on a live `session/new` — none of them keeps a readable
 *   catalogue file. The refresh is a short read-only probe: start the agent
 *   the way a session starts it, initialize, open one session, read the
 *   reply's list with the dialect, reclaim the process, record. Bounded by a
 *   deadline and a per-preset concurrency lock (the lock lives on the route).
 *   A probe that cannot answer says why — not logged in, empty list, timeout
 *   — instead of reporting a fake success.
 * - **Everyone else** (the rows the browser agent mounts, and any agent that
 *   publishes nothing on `session/new`) has no upstream fetch of its own; the
 *   honest answer is "the catalog was re-read" — the route's reply says so, and
 *   the browser re-reads the catalog either way.
 *
 * An empty upstream list records nothing: the ledger's own protection keeps a
 * non-empty report from being overwritten by an empty one, and the outcome
 * distinguishes "fetched a list" from "fetched nothing" so the button never
 * reports a fake success.
 */

import type { ReportedModel } from './catalog-registration.ts'
import { AcpProbeError, probeAcpModels } from './model-probe.ts'
import type { AcpProbeReason } from './model-probe.ts'

/** What one refresh answers with — the shape the route replies to the browser. */
export type ModelRefreshOutcome =
  | {
    readonly ok: true
    readonly kind: 'upstream'
    /** Which agent kind ran (`qoder`, `claude`, …). */
    readonly agent: string
    /** Models the preset's ledger now serves. */
    readonly total: number
    /** Ids that were not in the list before (case-insensitive compare). */
    readonly added: number
    /** Models without a verified context window. */
    readonly unverifiedWindow: number
  }
  | { readonly ok: true; readonly kind: 'reread'; readonly agent: string }
  | {
    readonly ok: false
    /** `busy` — a refresh for this preset is already running; `not-ours` —
     *  the preset is mounted by another plugin and cannot be refreshed here. */
    readonly code?: 'busy' | 'not-ours'
    /** Where the browser should point the user when `code` is `not-ours`
     *  (`codex-global` → the dsh-codex settings, `qoder-global` → dsh-qoder). */
    readonly hint?: 'codex' | 'qoder'
    /** Why the refresh could not fetch a list, when it is the probe's own
     *  reason (not logged in, empty list, timeout…). The browser turns it
     *  into a sentence; the raw text stays in `error`. */
    readonly reason?: AcpProbeReason
    /** The command that logs the agent in, when the probe knows one. */
    readonly login?: string
    readonly error: string
  }

/** The per-preset refresh entry the route dispatches to. */
export type ModelRefresher = () => Promise<ModelRefreshOutcome>

/**
 * The refreshers of the presets mounted in this process.
 *
 * Module-level because the route is its own loader row: rows share nothing
 * but the module graph, and the ledger a refresher closes over lives in the
 * preset row that created it. Re-mounting a preset row overwrites its entry.
 */
const refreshers = new Map<string, ModelRefresher>()

/** Register (or replace) one preset's refresher. Called from the preset row. */
export function registerModelRefresher(presetId: string, refresher: ModelRefresher): void {
  refreshers.set(presetId, refresher)
}

/** One preset's refresher, or `undefined` when no preset row mounted one. */
export function modelRefresherOf(presetId: string): ModelRefresher | undefined {
  return refreshers.get(presetId)
}

/** Forget every refresher (tests use this between cases). */
export function clearModelRefreshers(): void {
  refreshers.clear()
}

/** What one preset's refresh needs — everything comes from the mounting row. */
export type RefreshRequest = {
  readonly presetId: string
  /** The preset's agent kind (`qoder`, `claude`, …); anything else re-reads. */
  readonly agent?: string
  /** The preset's declared models, for merging and comparison. */
  readonly declared: readonly ReportedModel[]
  /** The ledger's current report, when one exists. */
  readonly previous: readonly ReportedModel[] | undefined
  /** Write the refreshed list into the preset's ledger. */
  readonly record: (models: readonly ReportedModel[]) => void
  /** The command the preset spawns (the probe's target). */
  readonly command?: string
  /** The preset's own arguments, when the defaults are not what it needs. */
  readonly args?: readonly string[]
  /** Test seam: swap the probe so nothing real runs. */
  readonly deps?: {
    readonly probeAcp?: typeof probeAcpModels
  }
}

/**
 * The agents whose model list can be read by asking the agent itself.
 *
 * (The old doubao browser agent was removed; nothing here reads a one-item
 * list by opening a browser window.)
 */
const PROBED_AGENTS: ReadonlySet<string> = new Set(['qoder', 'claude', 'cursor'])

/**
 * Run one preset's refresh, per its agent kind.
 *
 * This is the body every registered refresher shares: fetch per kind, record,
 * and fold the result into the outcome the route replies with. Failures
 * propagate — the route turns them into `ok:false` answers — and a fetch that
 * produced nothing records nothing.
 * @param request - the preset's identity, lists and record seam.
 */
export async function refreshPresetModels(request: RefreshRequest): Promise<ModelRefreshOutcome> {
  const agent = request.agent ?? ''
  if (PROBED_AGENTS.has(agent) && request.command !== undefined) {
    const probe = request.deps?.probeAcp ?? probeAcpModels
    let models: readonly ReportedModel[]
    try {
      models = await probe({
        agent,
        command: request.command,
        ...(request.args === undefined ? {} : { args: request.args }),
      })
    } catch (error) {
      // A probe failure that knows why is told why: the reason code and the
      // login command travel with the answer, so the browser can say "run
      // qoderclicn login" instead of "it did not work". Everything else keeps
      // travelling up as an error.
      if (!(error instanceof AcpProbeError)) throw error
      return {
        ok: false,
        reason: error.reason,
        ...(error.login === undefined ? {} : { login: error.login }),
        error: error.message,
      }
    }
    return recordUpstream(request, agent, models)
  }
  // No upstream fetch of its own: the catalog re-read happens browser-side
  // after any refresh, which is the whole truth for these rows.
  return { ok: true, kind: 'reread', agent }
}

/**
 * Record a list the agent published, and say what changed.
 *
 * The ledger joins the declared windows by exact id at record time, so a model
 * the agent added after startup arrives without a window: say so, instead of
 * counting every row unverified.
 * @param request - the preset's declared list and the record seam.
 * @param agent - the agent kind, for the outcome.
 * @param models - the list the agent published.
 */
function recordUpstream(
  request: RefreshRequest,
  agent: string,
  models: readonly ReportedModel[],
): ModelRefreshOutcome {
  request.record(models)
  const declaredWindows = new Set(request.declared
    .filter(model => model.contextWindow !== undefined)
    .map(model => model.id))
  const unverifiedWindow = models.filter(model => !declaredWindows.has(model.id)).length
  const previousIds = new Set((request.previous ?? request.declared).map(model => model.id.toLowerCase()))
  const added = models.filter(model => !previousIds.has(model.id.toLowerCase())).length
  return { ok: true, kind: 'upstream', agent, total: models.length, added, unverifiedWindow }
}
