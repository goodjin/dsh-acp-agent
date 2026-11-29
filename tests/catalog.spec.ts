/**
 * External agents presented to the model selector as providers.
 *
 * DSH's model catalog is Host-generation-global by design, and the adapter
 * contract explicitly blesses an adapter that only advertises models
 * ("Adapters used there must advertise their available models"). So each
 * external agent gets one provider route, and the existing UI — which already
 * renders provider + model — gains those groups with no client change.
 *
 * The route these models belong to is also the routing key: a selection tells
 * us which agent the session should be on, which is what makes "pick a model,
 * switch agent" work.
 */

import { describe, expect, it } from 'vitest'
import { catalogAdapter, presetForModel, providerRoute } from '../src/catalog.ts'
import { runtimeModels } from '../src/catalog-registration.ts'
import { cursorDialect } from '../src/index.ts'
import type { PresetConfig } from '../src/registry.ts'

const CONFIG: PresetConfig = {
  presets: {
    'acp-cursor': { agent: 'cursor', url: 'ws://127.0.0.1:2419', model: 'cursor-4.7' },
    'acp-claude': { agent: 'claude', command: 'claude-agent-acp' },
  },
}

/** Answers with the models each agent reports for itself. */
const modelsOf = (presetId: string) => presetId === 'acp-cursor'
  ? [{ id: 'cursor-4.7', name: 'Cursor 4.7' }, { id: 'cursor-4.7-fast', name: 'Cursor 4.7 Fast' }]
  : [{ id: 'claude-opus-4', name: 'Claude Opus 4', description: 'strongest' }]

describe('providerRoute', () => {
  it('gives each agent a route of its own', () => {
    expect(providerRoute('acp-cursor')).not.toBe(providerRoute('acp-claude'))
  })

  it('builds a route that reads back as the same preset', () => {
    // The route is the only thing tying a catalog entry back to an agent, so
    // it has to survive a round trip through the id.
    expect(providerRoute('acp-cursor')).toContain('acp-cursor')
  })

  it('is stable across calls', () => {
    // A route that changed per call would make every lookup miss.
    expect(providerRoute('acp-claude')).toBe(providerRoute('acp-claude'))
  })
})

/** Read a stream to its end; rejections propagate. */
async function readStream(iterable: AsyncIterable<{ type: string }>): Promise<{ type: string }[]> {
  const chunks: { type: string }[] = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

/** A stand-in answerer that records the request and streams one text block. */
function fakeGateway() {
  const seen: {
    sessionId: string
    presetId: string
    modelId?: string
    reasoningEffort?: string
    messages: readonly unknown[]
    position: { turn: number; step: number }
  }[] = []
  return {
    seen,
    gateway: {
      answer: async (sessionId: string, presetId: string, request: {
        messages: readonly unknown[]
        modelId?: string
        reasoningEffort?: string
        position: { turn: number; step: number }
      }, sink: { chunk(c: unknown): void }) => {
        seen.push({ sessionId, presetId, ...request })
        sink.chunk({ type: 'block-start', index: 0, blockType: 'text' })
        sink.chunk({ type: 'text-delta', index: 0, text: '答' })
        sink.chunk({ type: 'block-end', index: 0, block: { type: 'text', text: '答' } })
        sink.chunk({ type: 'finish', reason: { kind: 'stop' } })
      },
    },
  }
}

describe('catalogAdapter', () => {
  const adapter = catalogAdapter(CONFIG, { modelsOf, dialectOf: () => cursorDialect })

  it('names the provider after the agent, for humans', () => {
    expect(adapter.providerInfo(providerRoute('acp-cursor')).name).toBe('Cursor')
  })

  it('先把清单准备好再回答：模型插件的清单要能主动进账本', async () => {
    // 选择器在用户打开时就会问「这一行有哪些模型」；清单要在这之前就位，
    // 否则用户看到的是一份静态兜底清单。
    const ensured: string[] = []
    const ensuredAdapter = catalogAdapter(CONFIG, {
      modelsOf,
      dialectOf: () => undefined,
      ensureModels: async (presetId: string) => { ensured.push(presetId) },
    })
    await ensuredAdapter.listModels(providerRoute('acp-claude'))
    expect(ensured).toEqual(['acp-claude'])
  })

  it('advertises the models that agent actually reports', async () => {
    const models = await adapter.listModels(providerRoute('acp-claude'))
    expect(models).toEqual([{
      provider: providerRoute('acp-claude'),
      id: 'claude-opus-4',
      name: 'Claude Opus 4',
      description: 'strongest',
    }])
  })

  it('attributes each model to the route that owns it', async () => {
    const models = await adapter.listModels(providerRoute('acp-cursor'))
    expect(models.every(m => m.provider === providerRoute('acp-cursor'))).toBe(true)
  })

  it('reports nothing for a route it does not own', async () => {
    // Returning another agent's models here would show them under the wrong
    // provider, and selecting one would switch to an agent that cannot serve it.
    expect(await adapter.listModels('deepseek')).toEqual([])
  })

  it('answers the exact-model lookup the host makes, with the declared metadata', async () => {
    // The catalog resolves every advertised model once at build time; a missing
    // `resolveModel` turns the whole group into a catalog failure and the picker
    // silently drops it.
    expect(await adapter.resolveModel(providerRoute('acp-claude'), 'claude-opus-4')).toEqual({
      provider: providerRoute('acp-claude'),
      id: 'claude-opus-4',
      name: 'Claude Opus 4',
      description: 'strongest',
    })
  })

  it('answers an undeclared model id without throwing', async () => {
    // The host also resolves model ids that never went through the catalog
    // (a session stamped with one before the list changed, for instance). The
    // runtime's own default answer is identity metadata; ours must keep that
    // contract instead of failing the lookup.
    expect(await adapter.resolveModel(providerRoute('acp-cursor'), 'unlisted-model')).toEqual({
      provider: providerRoute('acp-cursor'),
      id: 'unlisted-model',
      name: 'unlisted-model',
    })
  })

  it('refuses without a session, loudly, naming the route that asked', async () => {
    // Nowhere to hang an in-place answer on: the refusal names the route so
    // the failure cannot read as a healthy empty answer.
    await expect(readStream(adapter.stream({
      provider: providerRoute('acp-cursor'), model: 'cursor-4.7',
    }))).rejects.toThrow(/acp:acp-cursor\/cursor-4\.7/s)
  })

  it('answers a foreign conversation request in place through the gateway', async () => {
    // The pick never moves the conversation: the gateway borrows the agent as
    // a model and its answer arrives as this route's own chunk stream.
    const { gateway, seen } = fakeGateway()
    const hooked = catalogAdapter(CONFIG, {
      modelsOf,
      dialectOf: () => cursorDialect,
      gateway,
    })
    const messages = [{ role: 'user', content: [{ type: 'text', text: '问' }] }]
    const chunks = await readStream(hooked.stream({
      provider: providerRoute('acp-cursor'), model: 'cursor-4.7', sessionId: 's1', messages,
    }))
    expect(chunks.map(c => c.type)).toEqual(['block-start', 'text-delta', 'block-end', 'finish'])
    // GenerateOptions carries no step numbers, and this adapter must not invent
    // any: a 0/0 placeholder is what the gateway used to write into the session
    // log, and the log checks a tool/call against the turn and step open when it
    // was written — so the whole session became unopenable. Leaving the field off
    // says "this adapter does not know"; the gateway resolves the real pair from
    // the loop's own announcement, and skips tool events when even that is absent.
    expect(seen).toEqual([{
      sessionId: 's1',
      presetId: 'acp-cursor',
      modelId: 'cursor-4.7',
      messages,
    }])
  })

  it('keeps its refusal when a request carries no session to answer in', async () => {
    const { gateway, seen } = fakeGateway()
    const hooked = catalogAdapter(CONFIG, {
      modelsOf,
      dialectOf: () => cursorDialect,
      gateway,
    })
    await expect(readStream(hooked.stream({
      provider: providerRoute('acp-cursor'), model: 'cursor-4.7',
    }))).rejects.toThrow(/never streams on its own/)
    expect(seen).toEqual([])
  })

  it('refuses background housekeeping requests without touching the switch hook', async () => {
    // Title generation and compaction borrow the session's route but are not
    // conversation turns: letting them reach the switch chain would race the
    // turn's own switch — or fork a session whose first prompt is the title
    // question. They refuse by name instead; the title falls back to the
    // first-prompt text exactly as it already does for driven sessions.
    const { gateway, seen } = fakeGateway()
    const hooked = catalogAdapter(CONFIG, {
      modelsOf,
      dialectOf: () => cursorDialect,
      gateway,
    })
    await expect(readStream(hooked.stream({
      provider: providerRoute('acp-cursor'), model: 'cursor-4.7', sessionId: 's1', purpose: 'session-title',
    }))).rejects.toThrow(/background session-title request/)
    await expect(readStream(hooked.stream({
      provider: providerRoute('acp-cursor'), model: 'cursor-4.7', sessionId: 's1', purpose: 'compaction',
    }))).rejects.toThrow(/background compaction request/)
    expect(seen).toEqual([])
  })

  it('answers the per-step preparation the loop makes before any dispatch', async () => {
    // The loop resolves every native step through `llm.prepareCall()` before
    // the request is admitted (reference agent-loop `prepareRequest`), and the
    // runtime forwards that to the adapter unconditionally. The base class a
    // class-based adapter would inherit composes `resolveModel` + `stream`;
    // this is a plain object, so the method has to exist here or every step
    // on one of our routes dies as a TypeError before `stream` — and the
    // switch chain behind it — is ever reached.
    const prepared = await adapter.prepareCall(providerRoute('acp-claude'), 'claude-opus-4')
    expect(prepared.model).toEqual(await adapter.resolveModel(providerRoute('acp-claude'), 'claude-opus-4'))
    expect(typeof prepared.stream).toBe('function')
  })

  it('dispatches a prepared call with a session into the gateway', async () => {
    // Picking one of our models in a started session is answered in place at
    // that session's next turn: the native step prepares, then dispatches
    // through the prepared stream. The gateway must sit at the end of that
    // path, not only on the bare `stream` method.
    const { gateway, seen } = fakeGateway()
    const hooked = catalogAdapter(CONFIG, {
      modelsOf,
      dialectOf: () => cursorDialect,
      gateway,
    })
    const prepared = await hooked.prepareCall(providerRoute('acp-cursor'), 'cursor-4.7')
    const chunks = await readStream(prepared.stream({
      provider: providerRoute('acp-cursor'), model: 'cursor-4.7', sessionId: 's1',
    }))
    expect(chunks.map(c => c.type)).toEqual(['block-start', 'text-delta', 'block-end', 'finish'])
    expect(seen.map(entry => entry.sessionId)).toEqual(['s1'])
  })

  it('keeps the refusal when a prepared call has no session to answer in', async () => {
    const prepared = await adapter.prepareCall(providerRoute('acp-cursor'), 'cursor-4.7')
    await expect(readStream(prepared.stream({
      provider: providerRoute('acp-cursor'), model: 'cursor-4.7',
    }))).rejects.toThrow(/never streams on its own/)
  })
})

/**
 * The picker serves what the AGENT reported once it has reported, not the
 * operator's configured guess. `runtimeModelsOf` carries the models read off a
 * live `session/new` reply; `undefined` (no session has opened on this host
 * generation yet) degrades to the configured list, while a reported EMPTY list
 * is served as empty — the agent's own word beats a stale configuration.
 */
describe('catalogAdapter — model list from the live runtime', () => {
  it('serves the runtime report once one has arrived, replacing the configured list', async () => {
    const adapter = catalogAdapter(CONFIG, {
      modelsOf,
      dialectOf: () => cursorDialect,
      runtimeModelsOf: presetId => presetId === 'acp-cursor'
        ? [{ id: 'cursor-5', name: 'Cursor 5' }, { id: 'cursor-5-fast', name: 'Cursor 5 Fast' }]
        : undefined,
    })
    expect(await adapter.listModels(providerRoute('acp-cursor'))).toEqual([
      { provider: providerRoute('acp-cursor'), id: 'cursor-5', name: 'Cursor 5' },
      { provider: providerRoute('acp-cursor'), id: 'cursor-5-fast', name: 'Cursor 5 Fast' },
    ])
  })

  it('serves a reported-empty list as empty — the stale configured list must not resurrect', async () => {
    // The agent answered the question "what do you serve" with "nothing".
    // Showing the configured models anyway would advertise sessions that
    // cannot run.
    const adapter = catalogAdapter(CONFIG, {
      modelsOf,
      dialectOf: () => cursorDialect,
      runtimeModelsOf: presetId => presetId === 'acp-cursor' ? [] : undefined,
    })
    expect(await adapter.listModels(providerRoute('acp-cursor'))).toEqual([])
  })

  it('degrades to the configured list while no session has reported yet', async () => {
    // Before the first turn there is no runtime answer; the operator's
    // declaration keeps the picker usable instead of showing a dead group.
    const adapter = catalogAdapter(CONFIG, {
      modelsOf,
      dialectOf: () => cursorDialect,
      runtimeModelsOf: () => undefined,
    })
    const models = await adapter.listModels(providerRoute('acp-cursor'))
    expect(models.map(model => model.id)).toEqual(['cursor-4.7', 'cursor-4.7-fast'])
  })

  it('resolves an advertised runtime model against the runtime metadata', async () => {
    const adapter = catalogAdapter(CONFIG, {
      modelsOf,
      dialectOf: () => cursorDialect,
      runtimeModelsOf: presetId => presetId === 'acp-cursor'
        ? [{ id: 'cursor-5', name: 'Cursor 5', description: 'from the agent' }]
        : undefined,
    })
    expect(await adapter.resolveModel(providerRoute('acp-cursor'), 'cursor-5')).toEqual({
      provider: providerRoute('acp-cursor'),
      id: 'cursor-5',
      name: 'Cursor 5',
      description: 'from the agent',
    })
  })
})

describe('runtimeModels holder', () => {
  it('keeps each preset’s report apart and replaces it on a later report', () => {
    const models = runtimeModels()
    expect(models.modelsOf('acp-cursor')).toBeUndefined()
    models.record('acp-cursor', [{ id: 'cursor-5', name: 'Cursor 5' }])
    models.record('acp-qoder', [{ id: 'qoder-max', name: 'Qoder Max' }])
    expect(models.modelsOf('acp-cursor')).toEqual([{ id: 'cursor-5', name: 'Cursor 5' }])
    expect(models.modelsOf('acp-qoder')).toEqual([{ id: 'qoder-max', name: 'Qoder Max' }])
    // A later session/new replaces the list wholesale — a re-opened external
    // conversation reports what it serves now, not what it served before.
    // An EMPTY report, though, must not wipe a non-empty one: the host caches
    // the catalog per generation, so one empty answer sticks and the picker
    // would keep showing "select a model" (2026-11-17 field report). A later
    // non-empty report still replaces.
    models.record('acp-cursor', [])
    expect(models.modelsOf('acp-cursor')).toEqual([{ id: 'cursor-5', name: 'Cursor 5' }])
    models.record('acp-cursor', [{ id: 'cursor-6', name: 'Cursor 6' }])
    expect(models.modelsOf('acp-cursor')).toEqual([{ id: 'cursor-6', name: 'Cursor 6' }])
  })

  it('keeps only model-shaped entries the agent actually named', () => {
    // A frame field of the wrong shape is not a model; advertising it would
    // put a broken row in the picker.
    const models = runtimeModels()
    models.record('acp-cursor', [
      { id: 'cursor-5', name: 'Cursor 5' },
      { name: 'no id' },
      { id: 7, name: 'numeric id' },
    ] as unknown as readonly { id: string; name: string }[])
    expect(models.modelsOf('acp-cursor')).toEqual([{ id: 'cursor-5', name: 'Cursor 5' }])
  })
})

describe('presetForModel', () => {
  const deps = { modelsOf, dialectOf: () => cursorDialect }

  it('maps a model back to the preset that serves it', () => {
    expect(presetForModel(CONFIG, deps, providerRoute('acp-cursor'), 'cursor-4.7-fast')).toBe('acp-cursor')
  })

  it('maps every model of an agent, not just the configured one', () => {
    // Only the first model resolving would make the rest of the list unselectable.
    expect(presetForModel(CONFIG, deps, providerRoute('acp-cursor'), 'cursor-4.7')).toBe('acp-cursor')
  })

  it('returns nothing for a model the agent does not serve', () => {
    expect(presetForModel(CONFIG, deps, providerRoute('acp-cursor'), 'somebody-elses-model')).toBeUndefined()
  })

  it('returns nothing for a native provider', () => {
    expect(presetForModel(CONFIG, deps, 'deepseek', 'deepseek-chat')).toBeUndefined()
  })

  // Effort publishers declare base[effort] ids; the picker collapses
  // them to the base and rides effort separately, so the pick that arrives at
  // the switch chain names the bare base. Mapping that pick back to a preset
  // is what makes "pick a model, switch agent" fire at all for these agents.
  const EFFORTED: PresetConfig = { presets: { 'acp-qoder': { agent: 'qoder', command: 'qoder' } } }
  const effortedDeps = {
    modelsOf: () => [{ id: 'qoder-max[low]', name: 'low' }, { id: 'qoder-max[high]', name: 'high' }],
    dialectOf: () => cursorDialect,
  }

  it('maps a collapsed base pick to the preset that serves it at any effort', () => {
    expect(presetForModel(EFFORTED, effortedDeps, providerRoute('acp-qoder'), 'qoder-max')).toBe('acp-qoder')
  })

  it('still maps an exact suffixed id', () => {
    expect(presetForModel(EFFORTED, effortedDeps, providerRoute('acp-qoder'), 'qoder-max[low]')).toBe('acp-qoder')
  })

  it('returns nothing for a base the preset serves at no effort', () => {
    expect(presetForModel(EFFORTED, effortedDeps, providerRoute('acp-qoder'), 'qoder-lite')).toBeUndefined()
  })
})

describe('zcode model plugin', () => {
  it('names ZCode in the picker and streams tool calls without the gateway', async () => {
    const { gateway, seen } = fakeGateway()
    const asked: { purpose?: unknown; tools?: unknown }[] = []
    const adapter = catalogAdapter(
      { presets: { 'acp-zcode': { agent: 'zcode', models: [{ id: 'GLM-5.3', name: 'GLM 5.3' }] } } },
      {
        modelsOf: () => [{ id: 'GLM-5.3', name: 'GLM 5.3' }],
        dialectOf: () => undefined,
        gateway,
        modelStream: (_presetId, request) => {
          asked.push({ purpose: request.purpose, tools: request.tools })
          return (async function* () {
            yield { type: 'tool-call-delta' as const, index: 0, id: 'c1', name: 'read', argumentsDelta: '{}' }
            yield { type: 'finish' as const, reason: { kind: 'tool-calls' as const } }
          })()
        },
      },
    )
    expect(adapter.providerInfo(providerRoute('acp-zcode'))).toEqual({ id: 'acp:acp-zcode', name: 'ZCode' })
    const chunks = await readStream(adapter.stream({
      provider: providerRoute('acp-zcode'),
      model: 'GLM-5.3',
      sessionId: 's1',
      purpose: 'compaction',
      tools: [{ name: 'read', description: 'Read a file', parameters: { type: 'object' } }],
    }))
    expect(chunks.map(chunk => chunk.type)).toEqual(['tool-call-delta', 'finish'])
    expect(asked).toEqual([{
      purpose: 'compaction',
      tools: [{ name: 'read', description: 'Read a file', parameters: { type: 'object' } }],
    }])
    expect(seen).toEqual([])
  })
})
describe('agent 自己发布的强度档位（preset 声明）', () => {
  /** 一个用声明式档位的 preset：模型 id 不带后缀，强度走会话级选项。 */
  const declaredEffortAdapter = catalogAdapter({
    presets: {
      'acp-claude': {
        agent: 'claude',
        command: 'claude-agent-acp',
        efforts: [
          { id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }, { id: 'max', name: 'Maximum' },
        ],
      },
    },
  }, {
    modelsOf: () => [{ id: 'claude-opus-4', name: 'Claude Opus 4' }],
    runtimeModelsOf: () => undefined,
    dialectFor: () => undefined,
  } as never)

  it('目录给每个模型挂上 reasoning.efforts，标签只写档位本身', async () => {
    const models = await declaredEffortAdapter.listModels(providerRoute('acp-claude'))
    expect(models[0]?.reasoning?.efforts).toEqual([
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'xhigh', name: 'xHigh' },
      { id: 'max', name: 'Maximum' },
    ])
  })

  it('没有声明档位的 preset 照旧不带 reasoning（不凭空造强度控件）', async () => {
    const plain = catalogAdapter({
      presets: { 'acp-claude': { agent: 'claude', command: 'claude-agent-acp' } },
    }, {
      modelsOf: () => [{ id: 'claude-opus-4', name: 'Claude Opus 4' }],
      runtimeModelsOf: () => undefined,
      dialectFor: () => undefined,
    } as never)
    const models = await plain.listModels(providerRoute('acp-claude'))
    expect(models[0]?.reasoning).toBeUndefined()
  })

  it('模型 id 自带 [强度] 时以 id 归并结果为准（带档位的 id 那种），声明不覆盖它', async () => {
    const both = catalogAdapter({
      presets: {
        'acp-qoder': { agent: 'qoder', command: 'qoder', efforts: [{ id: 'bogus' }] },
      },
    }, {
      modelsOf: () => [
        { id: 'qoder-max[low]', name: 'Qoder Max (low)' },
        { id: 'qoder-max[high]', name: 'Qoder Max (high)' },
      ],
      runtimeModelsOf: () => undefined,
      dialectFor: () => undefined,
    } as never)
    const models = await both.listModels(providerRoute('acp-qoder'))
    expect(models[0]?.reasoning?.efforts?.map(effort => effort.id)).toEqual(['low', 'high'])
  })
})
