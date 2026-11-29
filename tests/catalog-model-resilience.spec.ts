/**
 * 目录的清单韧性：报错之后选择器不得丢当前模型。
 *
 * 背景（2026-11-17 现场）：宿主按 Host 代际缓存目录快照，某次加载时某行交不出
 * 模型会被「粘住」，选择器一直显示「请选择模型」。与 qoder 行同款的硬保证：
 * 账本空覆盖不抹旧值；listModels 任何异常降级用声明清单回答。
 *
 * 范围边界：present-and-empty（运行时自报空清单）就是「这个 agent 什么都不
 * 服务」——声明清单不得覆盖它。本仓只剩外部 agent 行（zcode/minimax 两条模型
 * 行已拆成独立仓），所以这里是唯一的语义。
 */

import { describe, expect, it } from 'vitest'
import { catalogAdapter, providerRoute } from '../src/catalog.ts'
import { runtimeModels } from '../src/catalog-registration.ts'
import type { PresetConfig } from '../src/registry.ts'

describe('运行时账本：空清单不抹掉非空旧值', () => {
  it('非空 → 空：保留旧值', () => {
    const ledger = runtimeModels()
    ledger.record('p', [{ id: 'glm-5.3', name: 'GLM 5.3' }])
    ledger.record('p', [])
    expect(ledger.modelsOf('p')?.map(m => m.id)).toEqual(['glm-5.3'])
  })

  it('非空 → 只含无效条目（id 非字符串）：同样不抹旧值', () => {
    const ledger = runtimeModels()
    ledger.record('p', [{ id: 'glm-5.3', name: 'GLM 5.3' }])
    ledger.record('p', [{ id: 42, name: 'bad' } as never])
    expect(ledger.modelsOf('p')?.map(m => m.id)).toEqual(['glm-5.3'])
  })

  it('非空 → 非空：正常替换', () => {
    const ledger = runtimeModels()
    ledger.record('p', [{ id: 'glm-5.3', name: 'GLM 5.3' }])
    ledger.record('p', [{ id: 'glm-5.5', name: 'GLM 5.5' }])
    expect(ledger.modelsOf('p')?.map(m => m.id)).toEqual(['glm-5.5'])
  })

  it('空 → 空：保持空（没有旧值可保）', () => {
    const ledger = runtimeModels()
    ledger.record('p', [])
    expect(ledger.modelsOf('p')).toEqual([])
  })
})

const CONFIG: PresetConfig = {
  presets: {
    'acp-claude': { agent: 'claude', command: 'claude-agent-acp', models: [{ id: 'claude-opus-4', name: 'Claude Opus 4' }] },
    'acp-cursor': { agent: 'cursor', command: 'cursor-agent', models: [{ id: 'cursor-4.7', name: 'Cursor 4.7' }] },
  },
}

function adapterWith(runtimeModelsOf: unknown, ensureModels?: () => Promise<void>) {
  return catalogAdapter(CONFIG, {
    modelsOf: (presetId: string) => CONFIG.presets[presetId]?.models ?? [],
    ...(runtimeModelsOf === undefined ? {} : { runtimeModelsOf: runtimeModelsOf as (presetId: string) => readonly { id: string; name: string }[] | undefined }),
    dialectOf: () => undefined,
    ...(ensureModels === undefined ? {} : { ensureModels }),
  })
}

describe('目录适配器：外部 agent 行的空与异常', () => {
  it('present-and-empty → 保持空（那是 agent 说自己不服务）', async () => {
    const adapter = adapterWith(() => [])
    const models = await adapter.listModels(providerRoute('acp-claude'))
    expect(models).toEqual([])
  })

  it('ensureModels 抛错 → listModels 仍按声明清单回答', async () => {
    const adapter = adapterWith(undefined, async () => { throw new Error('upstream refused') })
    const models = await adapter.listModels(providerRoute('acp-claude'))
    expect(models.map(m => m.id)).toEqual(['claude-opus-4'])
  })

  it('runtimeModelsOf 抛错 → listModels 仍按声明清单回答', async () => {
    const adapter = adapterWith(() => { throw new Error('ledger blew up') })
    const models = await adapter.listModels(providerRoute('acp-claude'))
    expect(models.map(m => m.id)).toEqual(['claude-opus-4'])
  })

  it('非空运行时清单照旧权威（回退只兜异常）', async () => {
    const adapter = adapterWith((presetId: string) => presetId === 'acp-claude' ? [{ id: 'rt-model', name: 'Runtime Only' }] : undefined)
    const models = await adapter.listModels(providerRoute('acp-claude'))
    expect(models.map(m => m.id)).toEqual(['rt-model'])
  })

  it('resolveModel 对 present-and-empty 里未声明的 id 回身份元数据（不抛）', async () => {
    const adapter = adapterWith(() => [])
    const resolved = await adapter.resolveModel(providerRoute('acp-claude'), 'claude-opus-4')
    expect(resolved).toEqual({ provider: providerRoute('acp-claude'), id: 'claude-opus-4', name: 'claude-opus-4' })
  })
})
