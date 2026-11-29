/**
 * Hiding providers and models the user configured with API keys — the host half.
 *
 * What this is for: a machine may carry several key-backed providers (the pi-ai
 * set, plus DeepSeek's own key provider), and not every one of them should be
 * offered on every machine — a shared box, a metered plan, a provider kept for
 * one project only. "Hide" here means two separate things, and both are needed:
 *
 * - **Not shown.** `listProviders`, `listConfigurableProviders` and `listModels`
 *   feed the model catalog (`sessionController.buildModelCatalog` rebuilds it
 *   from exactly these three), the settings provider cards, the subagent tools
 *   and the SDK's provider registry. Filtering them is what makes a hidden
 *   provider or model disappear from the composer seat, the `/model` popup,
 *   the role/subagent model pickers and Settings → Models.
 * - **Not callable.** Filtering alone only hides: the host does not validate the
 *   model on the send path (`requireModel` is only ever called from
 *   `selectModel`, and `prompt` never calls it), and `llm.listModels`'
 *   documented shape says catalog membership "does not constrain core routing".
 *   The one step every model call must pass is `llm.prepareCall` (the agent loop
 *   calls it once per step), so the fourth wrap refuses there — with our own
 *   message, because the host's own sentences are hard-coded and name neither
 *   the provider nor the way back.
 *
 * What is deliberately NOT wrapped:
 * - `sessionController.modelCatalog`: derived from the three lists above, so
 *   wrapping it would be a second truth — and it would not reach the subagent
 *   tools, which read `llm.listModels` directly.
 * - `resolveModelInfo` / `resolveCallConfig`: not on the per-step path;
 *   `prepareCall` reaches them itself.
 * - `stream`: no session path calls it directly (the agent loop goes through
 *   `prepareCall` first).
 *
 * The list lives in `${DSH_HOME}/model-block/blocked.json`. The filter reads an
 * in-memory snapshot (the wrapped methods are synchronous); the file is the
 * truth and the snapshot is refreshed at mount, on every panel GET/POST and on
 * the panel's "reload" action.
 *
 * A broken file degrades to **nothing blocked**, never to an empty catalog: the
 * codex lesson (`docs`/README) is that an empty model list kicks the current
 * model out of the catalog and takes the composer apart.
 */

import { chmod, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'acp-agent-model-block'

/** `${DSH_HOME}/model-block/` — this plugin's own scope, beside `acp-<preset>/`. */
export const BLOCK_SCOPE = 'model-block'
/** The one file that holds the list. */
export const BLOCK_FILE = 'blocked.json'
/**
 * The provider directory entry that is not key-backed: DeepSeek's official
 * account login. It has no key to hide and is turned off by logging out, so it
 * is never part of the hidden list.
 */
export const DEEPSEEK_ACCOUNT_PROVIDER = 'deepseek-account'
/** Caps so a hand-edited or runaway file cannot grow without bound. */
export const MAX_PROVIDERS = 200
export const MAX_MODELS = 2000

/** The four methods this row wraps, in install order. */
export const BLOCKED_METHODS = [
  'listProviders',
  'listConfigurableProviders',
  'listModels',
  'prepareCall',
] as const
export type BlockedMethod = (typeof BLOCKED_METHODS)[number]
/** What one wrapped method looks like from the outside. */
export type MethodState = 'wrapped' | 'missing' | 'overridden'

/** One hidden route. Pairs, not bare ids: the same id can exist under two providers. */
export interface BlockedEntry {
  readonly provider: string
  readonly model: string
}

/** The file's shape. `version` is here so a future change can migrate instead of guess. */
export interface BlockedList {
  readonly version: 1
  readonly providers: readonly string[]
  readonly models: readonly BlockedEntry[]
}

/** Read state of the file — what the panel's status bar reports. */
export type FileStateKind = 'ok' | 'missing' | 'corrupt' | 'partial'

export interface BlockFileState {
  readonly path: string
  readonly state: FileStateKind
  readonly error?: string
}

/** The in-memory form the filters read. */
export interface BlockSnapshot {
  readonly providers: ReadonlySet<string>
  readonly models: ReadonlyMap<string, ReadonlySet<string>>
}

/** One provider row the panel draws. */
export interface BlockProviderRow {
  readonly id: string
  readonly name: string
  readonly models: readonly { readonly id: string; readonly name: string }[]
}

/** The hidden list as the panel receives it (already de-duplicated). */
export interface BlockedView {
  readonly providers: readonly string[]
  readonly models: readonly BlockedEntry[]
}

/** The panel's whole view: what exists, what is hidden, and whether hiding works. */
export interface BlockView {
  readonly providers: readonly BlockProviderRow[]
  readonly blocked: BlockedView
}

/** The self-check the panel shows above everything else. */
export interface BlockStatus {
  /** All four methods are wrapped with our own wrappers. */
  readonly installed: boolean
  readonly methods: Readonly<Record<BlockedMethod, MethodState>>
  readonly file: BlockFileState
  /** When the snapshot was last refreshed (ms since epoch). */
  readonly snapshotAt: number
  /** Named reasons — `missing:<method>`, `overridden:<method>`, `file.state=…`. */
  readonly reasons: readonly string[]
}

/**
 * Where the list lives.
 * @param env - the environment (`DSH_HOME` decides the root).
 * @returns the absolute path of `blocked.json`.
 */
export function modelBlockFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env['DSH_HOME'] !== undefined && env['DSH_HOME'] !== ''
    ? env['DSH_HOME']
    : join(homedir(), '.dsh')
  return join(home, BLOCK_SCOPE, BLOCK_FILE)
}

/** An empty snapshot — the correct degradation for "nothing is hidden". */
export function emptySnapshot(): BlockSnapshot {
  return { providers: new Set(), models: new Map() }
}

/** Fold the file's list into the shape the filters read. */
export function snapshotOf(list: BlockedList): BlockSnapshot {
  const providers = new Set<string>()
  for (const provider of list.providers) providers.add(provider)
  const models = new Map<string, Set<string>>()
  for (const entry of list.models) {
    const held = models.get(entry.provider)
    if (held === undefined) models.set(entry.provider, new Set([entry.model]))
    else held.add(entry.model)
  }
  return { providers, models }
}

/** Turn a snapshot back into the persisted list (sorted, so a rewrite is stable). */
export function listOf(snapshot: BlockSnapshot): BlockedList {
  const providers = [...snapshot.providers].sort()
  const models: BlockedEntry[] = []
  for (const provider of [...snapshot.models.keys()].sort()) {
    for (const model of [...(snapshot.models.get(provider) ?? [])].sort()) models.push({ provider, model })
  }
  return { version: 1, providers, models }
}

/**
 * Parse the file body.
 *
 * A body this cannot read degrades to "nothing hidden" — never to an empty
 * catalog — and says why. Entries beyond the caps are dropped and reported as
 * `partial`, because silently accepting an unbounded list is its own failure.
 * @param text - the file's content.
 * @param path - where it came from (echoed in the state).
 * @returns the list plus its read state.
 */
export function parseBlockFile(text: string, path = ''): { list: BlockedList; file: BlockFileState } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch (error) {
    return {
      list: { version: 1, providers: [], models: [] },
      file: { path, state: 'corrupt', error: `not JSON: ${errorText(error)}` },
    }
  }
  if (!isRecord(parsed)) {
    return {
      list: { version: 1, providers: [], models: [] },
      file: { path, state: 'corrupt', error: 'top level is not an object' },
    }
  }
  const rawProviders = parsed['providers']
  const rawModels = parsed['models']
  // A file that parses but carries neither list is not our shape: it still hides
  // nothing (safe), yet reading it as a clean empty list would tell the panel
  // "all good" about a list the user probably damaged. `partial` says it out
  // loud without pretending the file is unreadable.
  if (rawProviders === undefined && rawModels === undefined) {
    return {
      list: { version: 1, providers: [], models: [] },
      file: { path, state: 'partial', error: 'no providers or models list in this file' },
    }
  }
  if (rawProviders !== undefined && !Array.isArray(rawProviders)) {
    return {
      list: { version: 1, providers: [], models: [] },
      file: { path, state: 'corrupt', error: 'providers is not a list' },
    }
  }
  if (rawModels !== undefined && !Array.isArray(rawModels)) {
    return {
      list: { version: 1, providers: [], models: [] },
      file: { path, state: 'corrupt', error: 'models is not a list' },
    }
  }
  // Only entries this cannot understand count as dropped. A blank line or a
  // repeated id is not damage — counting them would fill the tally and, with the
  // caps below, end up dropping good entries that came later (review, suggestion 5).
  let dropped = 0
  const providers: string[] = []
  const seenProviders = new Set<string>()
  for (const entry of (rawProviders ?? []) as unknown[]) {
    if (typeof entry !== 'string') {
      dropped += 1
      continue
    }
    if (entry.trim() === '' || seenProviders.has(entry)) continue
    seenProviders.add(entry)
    providers.push(entry)
  }
  let models: BlockedEntry[] = []
  const seenRoutes = new Set<string>()
  for (const entry of (rawModels ?? []) as unknown[]) {
    if (!isRecord(entry) || typeof entry['provider'] !== 'string' || typeof entry['model'] !== 'string') {
      dropped += 1
      continue
    }
    if (entry['provider'].trim() === '' || entry['model'].trim() === '') continue
    const provider = entry['provider']
    const model = entry['model']
    const key = `${provider}\u0000${model}`
    if (seenRoutes.has(key)) continue
    seenRoutes.add(key)
    models.push({ provider, model })
  }
  const notes: string[] = []
  if (dropped > 0) notes.push(`${dropped} invalid entries ignored`)
  if (providers.length > MAX_PROVIDERS) {
    notes.push(`more than ${MAX_PROVIDERS} providers; the rest were ignored`)
    providers.length = MAX_PROVIDERS
  }
  if (models.length > MAX_MODELS) {
    notes.push(`more than ${MAX_MODELS} models; the rest were ignored`)
    models = models.slice(0, MAX_MODELS)
  }
  const list: BlockedList = { version: 1, providers, models }
  if (notes.length === 0) return { list, file: { path, state: 'ok' } }
  return { list, file: { path, state: 'partial', error: notes.join('; ') } }
}

/**
 * Read the file (or its absence) into a list plus a read state.
 * @param path - the file to read.
 * @returns list + state; a missing file is a normal empty list.
 */
export async function readBlockFile(path: string): Promise<{ list: BlockedList; file: BlockFileState }> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { list: { version: 1, providers: [], models: [] }, file: { path, state: 'missing' } }
    }
    return {
      list: { version: 1, providers: [], models: [] },
      file: { path, state: 'corrupt', error: errorText(error) },
    }
  }
  return parseBlockFile(text, path)
}

/** The current snapshot the wrapped methods filter against. */
let liveSnapshot: BlockSnapshot = emptySnapshot()
/** When it was last refreshed. */
let liveSnapshotAt = 0
/** The last read state of the file (what the status bar reports). */
let liveFile: BlockFileState = { path: modelBlockFilePath(), state: 'missing' }

/** The snapshot the wrapped methods read (module state — they are synchronous). */
export function currentBlock(): BlockSnapshot {
  return liveSnapshot
}

/** When the snapshot was last refreshed (ms) — the panel prints it. */
export function blockSnapshotAt(): number {
  return liveSnapshotAt
}

/**
 * Read the file **without** touching the snapshot.
 *
 * Separated from {@link publishBlock} so a transaction can look at the file and
 * still leave the filters on the last published list if anything afterwards
 * fails: a failed write must not change what this process allows to send (the
 * review's finding 3 — the snapshot used to end up on whatever the read saw,
 * even though the write was refused).
 * @param env - the environment that decides the path.
 * @returns the list as read, and the file's read state.
 */
export async function readBlockState(env: NodeJS.ProcessEnv = process.env): Promise<{ list: BlockedList; file: BlockFileState }> {
  return await readBlockFile(modelBlockFilePath(env))
}

/**
 * Make one list the snapshot the wrapped methods filter against.
 *
 * The only way the snapshot moves: a successful write, or a read running on the
 * list's chain ({@link loadBlock}). Publishing outside the chain is what the
 * review's blocking finding was about — a mount-time read could land after a
 * write and leave the filters on the pre-write list.
 * @param list - the list that is now the truth.
 * @param file - the file state that goes with it.
 */
export function publishBlock(list: BlockedList, file: BlockFileState): void {
  liveSnapshot = snapshotOf(list)
  liveSnapshotAt = Date.now()
  liveFile = file
}

/**
 * Read the file into the snapshot, on the list's chain.
 *
 * A broken file yields an empty snapshot — the degradation is "nothing hidden",
 * so the model lists stay whole. Chained so this read can never land inside (or
 * just after) somebody else's read-modify-write transaction.
 * @param env - the environment that decides the path.
 * @returns the file's read state.
 */
export async function loadBlock(env: NodeJS.ProcessEnv = process.env): Promise<BlockFileState> {
  return await withBlockLock(async () => {
    const read = await readBlockState(env)
    publishBlock(read.list, read.file)
    return liveFile
  })
}

/**
 * The list's one chain: every read-modify-write pair runs here, in call order.
 *
 * `rename` only makes a single *file write* atomic. A pair (read the list, merge
 * one change, write it back) is not: two concurrent requests would both merge
 * onto the same old list and the later write would drop the earlier entry —
 * 2026-11-29 field report (router-level repro, `/tmp/mb-verify-home/repro-b5b.mjs`):
 * two concurrent `set-model` POSTs both answered `ok:true` and the file kept one.
 * So the chain covers the whole transaction, and the route's mutations run inside
 * {@link withBlockLock}; `saveBlock`/`clearBlock` take the same chain when called
 * on their own (a quick pair of checkbox clicks never interleaves either).
 */
let writeChain: Promise<unknown> = Promise.resolve()
let tmpSeq = 0

function serialised<T>(task: () => Promise<T>): Promise<T> {
  const next = writeChain.then(task, task)
  writeChain = next.then(() => undefined, () => undefined)
  return next
}

/**
 * Run one transaction on the list's chain.
 *
 * Everything that reads the list, changes it and writes it back belongs inside
 * one call: concurrent callers queue up, and each one merges onto what the
 * previous one wrote instead of onto a stale copy. The storage helpers with a
 * `…Unlocked` name are for the body of this call only — they must not take the
 * chain again (that would deadlock).
 * @param task - the read-merge-write body.
 * @returns the body's result.
 */
export function withBlockLock<T>(task: () => Promise<T>): Promise<T> {
  return serialised(task)
}

/**
 * Write the list atomically (tmp + rename) and swap the snapshot in the same
 * step, so the filters never see a half-written file.
 * @param list - the list to persist.
 * @param env - the environment that decides the path.
 * @returns the file state after the write.
 */
export async function saveBlock(list: BlockedList, env: NodeJS.ProcessEnv = process.env): Promise<BlockFileState> {
  return await serialised(() => saveBlockUnlocked(list, env))
}

/**
 * The write half of {@link saveBlock}, without taking the chain.
 *
 * Only for a caller already inside {@link withBlockLock} — taking the chain
 * twice would wait on itself.
 * @param list - the list to persist.
 * @param env - the environment that decides the path.
 * @returns the file state after the write.
 */
export async function saveBlockUnlocked(list: BlockedList, env: NodeJS.ProcessEnv = process.env): Promise<BlockFileState> {
  const path = modelBlockFilePath(env)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await chmod(dirname(path), 0o700).catch(() => undefined)
  const tmp = join(dirname(path), `.${BLOCK_FILE}.tmp-${process.pid}-${++tmpSeq}`)
  try {
    await writeFile(tmp, JSON.stringify(list), { encoding: 'utf8', mode: 0o600 })
    await chmod(tmp, 0o600).catch(() => undefined)
    // Flushed before the rename: otherwise a crash can leave the directory entry
    // pointing at content that never reached the disk. The next read would then
    // fall back to "nothing hidden" — safe, but the user's hiding would be gone
    // until they open the panel and see the red line.
    await syncFile(tmp)
    await rename(tmp, path)
    await syncDir(dirname(path))
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
  // Published only now: a failed write above leaves the filters on the previous
  // list, which is the last state this process knows to be on disk.
  publishBlock(list, { path, state: 'ok' })
  return liveFile
}

/** `fsync` one file (its contents must be on disk before the rename counts). */
async function syncFile(path: string): Promise<void> {
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * `fsync` a directory so the rename itself is durable. Best effort: opening a
 * directory for read is not allowed everywhere, and a directory fsync that is
 * refused does not undo the rename that already happened.
 */
async function syncDir(path: string): Promise<void> {
  try {
    const handle = await open(path, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch {
    // Not supported here (e.g. Windows); the file itself was already flushed.
  }
}

/**
 * Delete the file and forget everything (`restore all`).
 * @param env - the environment that decides the path.
 * @returns the file state after the delete.
 */
export async function clearBlock(env: NodeJS.ProcessEnv = process.env): Promise<BlockFileState> {
  return await serialised(() => clearBlockUnlocked(env))
}

/**
 * The delete half of {@link clearBlock}, without taking the chain — for callers
 * already inside {@link withBlockLock}.
 * @param env - the environment that decides the path.
 * @returns the file state after the delete.
 */
export async function clearBlockUnlocked(env: NodeJS.ProcessEnv = process.env): Promise<BlockFileState> {
  const path = modelBlockFilePath(env)
  // `force` already ignores a missing file; anything else (permissions) is a real
  // failure and must not clear the snapshot as if it had worked.
  await rm(path, { force: true })
  publishBlock({ version: 1, providers: [], models: [] }, { path, state: 'missing' })
  return liveFile
}

/**
 * The pure half of `listProviders` / `listConfigurableProviders`: drop whole
 * rows whose id is hidden. Survivors are returned untouched — hiding is how a
 * row leaves the catalog, not how the rest of the rows get rewritten.
 * @param rows - the provider rows the host answered with.
 * @param blocked - the snapshot to read.
 * @returns the visible rows.
 */
export function visibleProviders<T>(rows: readonly T[], blocked: BlockSnapshot): readonly T[] {
  if (blocked.providers.size === 0) return rows
  return rows.filter(row => {
    const id = providerIdOf(row)
    return id === undefined || !blocked.providers.has(id)
  })
}

/**
 * The pure half of `listModels`: a hidden provider has no models at all, a
 * hidden model drops just that row.
 * @param provider - whose list this is.
 * @param models - the rows the host answered with.
 * @param blocked - the snapshot to read.
 * @returns the visible rows.
 */
export function visibleModels<T>(provider: string, models: readonly T[], blocked: BlockSnapshot): readonly T[] {
  if (blocked.providers.has(provider)) return []
  const hidden = blocked.models.get(provider)
  if (hidden === undefined || hidden.size === 0) return models
  return models.filter(model => {
    const id = idOf(model)
    return id === undefined || !hidden.has(id)
  })
}

/** The message a refused provider-only call carries. */
export function blockedProviderMessage(provider: string): string {
  return `Blocked on this machine: provider ${provider}. 已在设置 → 屏蔽提供方与模型 中屏蔽；恢复后即可使用（Settings → Hide providers and models）。`
}

/** The message a refused exact route carries. */
export function blockedModelMessage(provider: string, model: string): string {
  return `Blocked on this machine: ${provider}/${model}. 恢复：设置 → 屏蔽提供方与模型（Settings → Hide providers and models）。`
}

/**
 * The gate: the message `prepareCall` must throw for this call, or `undefined`
 * when the route may proceed.
 *
 * This is the only place a hidden route is actually refused. Everything else is
 * about not showing it.
 * @param blocked - the snapshot to read.
 * @param config - the call config (`provider`, `model`).
 * @returns the refusal message, or `undefined`.
 */
export function blockedCallMessage(blocked: BlockSnapshot, config: unknown): string | undefined {
  if (!isRecord(config)) return undefined
  const provider = config['provider']
  const model = config['model']
  if (typeof provider !== 'string' || provider === '') return undefined
  if (blocked.providers.has(provider)) return blockedProviderMessage(provider)
  if (typeof model !== 'string' || model === '') return undefined
  if (blocked.models.get(provider)?.has(model) === true) return blockedModelMessage(provider, model)
  return undefined
}

/** A restore report: the loud channel every decline goes through. */
export type BlockReport = (message: string) => void

/** What one install did, per method. */
export interface InstallResult {
  readonly methods: Readonly<Record<BlockedMethod, MethodState>>
  readonly installed: boolean
}

/**
 * The pristine methods, per service.
 *
 * Only the originals are remembered — never the wrap currently installed — so a
 * reinstall rebuilds on them instead of stacking wrappers (a stacked filter
 * could never un-hide anything).
 */
const originals = new WeakMap<object, Record<BlockedMethod, unknown>>()
/** Our own wraps, per service, so a re-check can tell ours from someone else's. */
const installedWraps = new WeakMap<object, Partial<Record<BlockedMethod, unknown>>>()

function captureOriginals(service: object): Record<BlockedMethod, unknown> {
  const held = originals.get(service)
  if (held !== undefined) return held
  const fresh = {} as Record<BlockedMethod, unknown>
  const holder = service as Record<string, unknown>
  for (const method of BLOCKED_METHODS) fresh[method] = holder[method]
  originals.set(service, fresh)
  return fresh
}

/**
 * Wrap the four methods on one `llm` service instance.
 *
 * Idempotent: installing twice leaves one wrapper per method, built on the
 * original both times. Each wrapper falls back to the original answer whenever
 * the filter itself fails, and says so once — a broken filter must not take the
 * catalog down with it.
 * @param service - the `llm` service instance.
 * @param report - the loud channel (logger + stderr, wired by `apply`).
 * @returns per-method state; `installed` is true only when all four are wrapped.
 */
export function installModelBlock(service: object, report: BlockReport): InstallResult {
  const pristine = captureOriginals(service)
  const holder = service as Record<string, unknown>
  const wraps: Partial<Record<BlockedMethod, unknown>> = installedWraps.get(service) ?? {}
  const methods = {} as Record<BlockedMethod, MethodState>
  for (const method of BLOCKED_METHODS) {
    const original = pristine[method]
    if (typeof original !== 'function') {
      methods[method] = 'missing'
      report(`model block: the llm service has no ${method}() — hiding cannot be enforced for it (the DSH shape may have changed)`)
      continue
    }
    const wrap = makeWrapper(method, original, report)
    try {
      holder[method] = wrap
      wraps[method] = wrap
      methods[method] = 'wrapped'
    } catch (error) {
      methods[method] = 'missing'
      report(`model block: could not replace llm.${method}(): ${errorText(error)}`)
    }
  }
  installedWraps.set(service, wraps)
  return { methods, installed: BLOCKED_METHODS.every(method => methods[method] === 'wrapped') }
}

/**
 * Re-check one service without touching it: is each method ours, gone, or
 * someone else's now?
 * @param service - the `llm` service instance.
 * @returns per-method state.
 */
export function inspectModelBlock(service: object): Record<BlockedMethod, MethodState> {
  const wraps = installedWraps.get(service) ?? {}
  const holder = service as Record<string, unknown>
  const methods = {} as Record<BlockedMethod, MethodState>
  for (const method of BLOCKED_METHODS) {
    const current = holder[method]
    const wrap = wraps[method]
    if (typeof current !== 'function') methods[method] = 'missing'
    else if (wrap !== undefined && current === wrap) methods[method] = 'wrapped'
    else methods[method] = 'overridden'
  }
  return methods
}

/**
 * Put the original methods back (plugin unload / reload).
 *
 * Only what is still ours is restored: a third party's replacement stays theirs
 * to own.
 * @param service - the `llm` service instance.
 */
export function restoreModelBlock(service: object): void {
  const pristine = originals.get(service)
  if (pristine === undefined) return
  const wraps = installedWraps.get(service) ?? {}
  const holder = service as Record<string, unknown>
  for (const method of BLOCKED_METHODS) {
    const original = pristine[method]
    if (typeof original !== 'function') continue
    const wrap = wraps[method]
    if (wrap !== undefined && holder[method] !== wrap) continue
    try {
      holder[method] = original
    } catch {
      // A frozen service cannot be restored; the reinstall path is still safe
      // (it rebuilds from the captured originals, never from the property).
    }
  }
  originals.delete(service)
  installedWraps.delete(service)
}

/**
 * One original method, bound to the service — what the route reads so its list
 * is *unfiltered* (a hidden provider must still be listed to be restored).
 * @param service - the `llm` service instance.
 * @param method - which method.
 * @returns the bound original, or `undefined` when the host lacks it.
 */
export function rawMethod(service: object | undefined, method: BlockedMethod): ((...args: never[]) => unknown) | undefined {
  if (service === undefined) return undefined
  const pristine = originals.get(service)
  const candidate = pristine?.[method] ?? (service as Record<string, unknown>)[method]
  if (typeof candidate !== 'function') return undefined
  const bound = (candidate as (...args: never[]) => unknown).bind(service)
  return bound
}

/**
 * The wrapped method — one per name, built on the captured original.
 */
function makeWrapper(method: BlockedMethod, original: unknown, report: BlockReport): (...args: unknown[]) => unknown {
  const pristine = original as (...args: never[]) => unknown
  const said = new Set<string>()
  const note = (reason: string): void => {
    if (said.has(reason)) return
    said.add(reason)
    report(`model block: ${reason} — passing the answer through unfiltered`)
  }
  switch (method) {
    case 'listProviders':
    case 'listConfigurableProviders':
      return function (this: unknown, ...args: unknown[]): unknown {
        const raw = pristine.apply(this, args as never[])
        try {
          if (!Array.isArray(raw)) {
            note(`${method}: the host answer is not a list`)
            return raw
          }
          return visibleProviders(raw, liveSnapshot)
        } catch (error) {
          note(`${method}: filter failed (${errorText(error)})`)
          return raw
        }
      }
    case 'listModels':
      return async function (this: unknown, ...args: unknown[]): Promise<unknown> {
        const provider = args[0]
        try {
          if (typeof provider === 'string' && liveSnapshot.providers.has(provider)) return []
        } catch {
          // A snapshot this cannot read must not stop the call: fall through.
        }
        const raw = await (pristine.apply(this, args as never[]) as Promise<unknown>)
        try {
          if (!Array.isArray(raw)) {
            note('listModels: the host answer is not a list')
            return raw
          }
          return typeof provider === 'string' ? visibleModels(provider, raw, liveSnapshot) : raw
        } catch (error) {
          note(`listModels: filter failed (${errorText(error)})`)
          return raw
        }
      }
    case 'prepareCall':
      return async function (this: unknown, ...args: unknown[]): Promise<unknown> {
        const refusal = ((): string | undefined => {
          try {
            return blockedCallMessage(liveSnapshot, args[0])
          } catch {
            return undefined
          }
        })()
        if (refusal !== undefined) throw new Error(refusal)
        return await (pristine.apply(this, args as never[]) as Promise<unknown>)
      }
  }
}

/**
 * Assemble the self-check: what is wrapped, what the file says, when the
 * snapshot was read, and every named reason it is not working.
 * @param service - the `llm` service instance, when there is one.
 * @returns the status the panel shows.
 */
export function blockStatus(service: object | undefined): BlockStatus {
  const methods = service === undefined
    ? missingMethods()
    : inspectModelBlock(service)
  const reasons: string[] = []
  if (service === undefined) reasons.push('not-mounted')
  for (const method of BLOCKED_METHODS) {
    if (methods[method] === 'missing') reasons.push(`missing:${method}`)
    if (methods[method] === 'overridden') reasons.push(`overridden:${method}`)
  }
  if (liveFile.state === 'corrupt' || liveFile.state === 'partial') reasons.push(`file.state=${liveFile.state}`)
  return {
    installed: service !== undefined && BLOCKED_METHODS.every(method => methods[method] === 'wrapped'),
    methods,
    file: liveFile,
    snapshotAt: liveSnapshotAt,
    reasons,
  }
}

/**
 * The unfiltered view the panel draws: every key-backed provider (and its
 * models), the hidden list, and the status.
 *
 * Reads the *originals* on purpose — a hidden provider must still be listed to
 * be restorable, and the hide/show decision is the panel's, not the catalog's.
 * A provider whose models cannot be listed (no key yet, adapter dormant) shows
 * up with no models rather than not at all.
 * @param service - the `llm` service instance.
 * @returns the panel's view.
 */
export async function blockViewOf(service: object | undefined): Promise<BlockView> {
  const providers: BlockProviderRow[] = []
  const listDirectory = rawMethod(service, 'listConfigurableProviders')
  if (listDirectory !== undefined) {
    let raw: unknown
    try {
      raw = listDirectory()
    } catch {
      raw = []
    }
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (!isRecord(entry)) continue
        const id = entry['provider']
        if (typeof id !== 'string' || id === '' || id === DEEPSEEK_ACCOUNT_PROVIDER) continue
        const name = typeof entry['displayName'] === 'string' && entry['displayName'] !== ''
          ? entry['displayName']
          : id
        providers.push({ id, name, models: await rawModelsOf(service, id) })
      }
    }
  }
  return { providers, blocked: blockedViewOf(liveSnapshot) }
}

/** The hidden list as the panel receives it. */
function blockedViewOf(blocked: BlockSnapshot): BlockedView {
  const list = listOf(blocked)
  return { providers: list.providers, models: list.models }
}

/**
 * A provider's models, unfiltered, guarded: `listModels` throws for a provider
 * with no registered adapter (no key configured yet), and the panel must still
 * draw the provider.
 */
async function rawModelsOf(
  service: object | undefined,
  provider: string,
): Promise<{ id: string; name: string }[]> {
  const listModels = rawMethod(service, 'listModels')
  if (listModels === undefined) return []
  try {
    const raw = await (listModels(provider as never) as Promise<unknown>)
    if (!Array.isArray(raw)) return []
    const out: { id: string; name: string }[] = []
    for (const entry of raw) {
      if (!isRecord(entry)) continue
      const id = entry['id']
      if (typeof id !== 'string' || id === '') continue
      const name = typeof entry['name'] === 'string' && entry['name'] !== '' ? entry['name'] : id
      out.push({ id, name })
    }
    return out
  } catch {
    return []
  }
}

function missingMethods(): Record<BlockedMethod, MethodState> {
  const methods = {} as Record<BlockedMethod, MethodState>
  for (const method of BLOCKED_METHODS) methods[method] = 'missing'
  return methods
}

function idOf(row: unknown): string | undefined {
  if (!isRecord(row)) return undefined
  const id = row['id']
  return typeof id === 'string' ? id : undefined
}

/**
 * A provider row's id, in either of the two shapes the host publishes:
 * `listProviders` rows carry `id`, `listConfigurableProviders` entries carry
 * `provider`. Both are filtered by the same list, so both shapes must resolve.
 */
function providerIdOf(row: unknown): string | undefined {
  if (!isRecord(row)) return undefined
  const id = row['id']
  if (typeof id === 'string') return id
  const provider = row['provider']
  return typeof provider === 'string' ? provider : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Mount: wait for `llm`, wrap it, and load the list.
 *
 * `inject` defers this half until the service exists and re-runs it if the
 * service is ever replaced — the new instance is wrapped the same way. A
 * context without the seam falls back to one immediate attempt, so the row
 * still loads and says what happened.
 * @param ctx - the host context.
 */
export function apply(ctx: unknown): void {
  const report = (message: string): void => {
    const logger = (ctx as { logger?: { warn(message: string): void } } | null)?.logger
    logger?.warn(message)
    process.stderr.write(`[acp-agent] ${message}\n`)
  }
  const mount = (service: unknown): void => {
    if (typeof service !== 'object' || service === null) {
      report('model block: the llm service is not an object — nothing to wrap')
      return
    }
    // The host treats an unhandled rejection as fatal, and this mount is kicked
    // off without anyone waiting: every path out of it goes through `report`.
    const begin = async (): Promise<void> => {
      // The list is read before the wrap goes in: a first filter call must never
      // see a stale snapshot from a previous mount in the same process.
      //
      // `loadBlock` reads *and* publishes on the list's chain, so a mount that
      // lands while a checkbox POST is mid-transaction (a plugin reload can
      // happen at any moment) waits for it instead of replacing the snapshot the
      // request is about to write from — the review's blocking finding: the
      // unchained read here could make an in-flight check merge onto the old list
      // and still answer ok.
      let state = 'unread'
      try {
        state = (await loadBlock()).state
      } catch (error) {
        report(`model block: the blocked list could not be read (${errorText(error)}) — nothing is hidden until it reads again`)
      }
      const result = installModelBlock(service, report)
      const effect = (ctx as { effect?: (factory: () => unknown, label?: string) => unknown } | null)?.effect
      if (typeof effect === 'function') {
        effect(() => () => restoreModelBlock(service), 'acp-agent-model-block: restore llm methods')
      }
      if (result.installed) {
        report(`model block mounted: ${state} list, hiding is enforced in llm.prepareCall`)
      } else {
        const summary = BLOCKED_METHODS.map(method => `${method}=${result.methods[method]}`).join(' ')
        report(`model block: the wrap is incomplete (${summary}) — the panel names which methods failed`)
      }
    }
    begin().catch(error => {
      report(`model block: mounting failed (${errorText(error)}) — nothing is hidden`)
    })
  }
  const injector = (ctx as { inject?(deps: string[], body: (child: unknown) => void): unknown } | null)?.inject
  if (typeof injector === 'function') {
    injector.call(ctx, ['llm'], child => {
      mount((child as { llm?: unknown } | null)?.llm)
    })
    return
  }
  mount((ctx as { llm?: unknown } | null)?.llm)
}
