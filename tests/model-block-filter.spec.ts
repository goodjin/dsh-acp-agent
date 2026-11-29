/**
 * 屏蔽名单的纯过滤语义 + 包装器的兜底形状判断。
 *
 * 这一层是「看不见」的实现：provider 命中整组去掉，model 命中只去掉那一条；
 * 名单为空时原样返回（引用相等，避免无谓拷贝）；宿主给的答案不是数组时原样
 * 透传并记一条原因——宁可不生效，也不把整份目录打空（本仓 codex 那条「空清单
 * 把当前型号踢出目录」的教训）。
 */

import { describe, expect, it } from 'vitest'
import {
  blockedCallMessage,
  blockedModelMessage,
  blockedProviderMessage,
  emptySnapshot,
  installModelBlock,
  snapshotOf,
  visibleModels,
  visibleProviders,
} from '../src/model-block.ts'

const PROVIDERS = [{ id: 'openai' }, { id: 'deepseek-official' }, { id: 'other' }]
const MODELS = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]

const list = (providers: string[], models: { provider: string; model: string }[]) =>
  snapshotOf({ version: 1, providers, models })

describe('visibleProviders', () => {
  it('命中提供方 → 整组去掉，其余原样', () => {
    const visible = visibleProviders(PROVIDERS, list(['openai'], []))
    expect(visible.map(row => row.id)).toEqual(['deepseek-official', 'other'])
  })
  it('可配置目录的形状（provider 字段）也认——两张表都要过滤', () => {
    const entries = [{ provider: 'openai', displayName: 'OpenAI' }, { provider: 'other', displayName: 'Other' }]
    const visible = visibleProviders(entries, list(['openai'], []))
    expect(visible.map(entry => entry.provider)).toEqual(['other'])
  })
  it('名单里的未知 id 不影响任何行', () => {
    expect(visibleProviders(PROVIDERS, list(['gone'], []))).toEqual(PROVIDERS)
  })
  it('空名单 → 原样返回（引用相等）', () => {
    expect(visibleProviders(PROVIDERS, emptySnapshot())).toBe(PROVIDERS)
  })
  it('形状奇怪的行走不掉（没有 id 的行保留）', () => {
    const rows = [{ id: 'openai' }, { name: 'no id' }] as { id?: string; name?: string }[]
    expect(visibleProviders(rows, list(['openai'], [])).map(row => row.name ?? row.id)).toEqual(['no id'])
  })
})

describe('visibleModels', () => {
  it('命中模型 → 只去掉那一条', () => {
    expect(visibleModels('openai', MODELS, list([], [{ provider: 'openai', model: 'b' }])).map(m => m.id))
      .toEqual(['a', 'c'])
  })
  it('别的提供方的同名条目不受影响', () => {
    const blocked = list([], [{ provider: 'other', model: 'b' }])
    expect(visibleModels('openai', MODELS, blocked)).toEqual(MODELS)
  })
  it('提供方整块屏蔽 → 一个模型都不剩', () => {
    expect(visibleModels('openai', MODELS, list(['openai'], []))).toEqual([])
  })
  it('提供方与模型同时命中 → 不重复过滤，仍是空', () => {
    expect(visibleModels('openai', MODELS, list(['openai'], [{ provider: 'openai', model: 'a' }]))).toEqual([])
  })
  it('空名单 → 原样返回（引用相等）', () => {
    expect(visibleModels('openai', MODELS, emptySnapshot())).toBe(MODELS)
  })
})

describe('包装器的形状兜底', () => {
  it('listProviders 回答不是数组时原样透传，并大声报一次', () => {
    const reports: string[] = []
    const service = {
      listProviders: () => 'oops' as unknown,
      listConfigurableProviders: () => [],
      listModels: async () => [],
      prepareCall: async () => ({}),
    }
    installModelBlock(service, message => reports.push(message))
    expect(service.listProviders()).toBe('oops')
    expect(reports.join('\n')).toContain('not a list')
  })

  it('listModels 回答不是数组时原样透传，并大声报一次', async () => {
    const reports: string[] = []
    const service = {
      listProviders: () => [],
      listConfigurableProviders: () => [],
      listModels: async (_provider: string) => ({ shape: 'wrong' }) as unknown,
      prepareCall: async () => ({}),
    }
    installModelBlock(service, message => reports.push(message))
    expect(await service.listModels('openai')).toEqual({ shape: 'wrong' })
    expect(reports.join('\n')).toContain('not a list')
  })
})

describe('拒绝文案', () => {
  it('provider 级点名提供方，并给出恢复路径（中英并列）', () => {
    const message = blockedProviderMessage('openai')
    expect(message).toContain('openai')
    expect(message).toContain('Settings →')
    expect(message).toContain('屏蔽提供方与模型')
  })
  it('model 级点名 provider/model 与恢复路径', () => {
    const message = blockedModelMessage('openai', 'gpt-4o')
    expect(message).toContain('openai/gpt-4o')
    expect(message).toContain('Settings →')
  })
  it('blockedCallMessage：provider 级优先，其次是 model 级，未屏蔽为 undefined', () => {
    const blocked = list(['openai'], [{ provider: 'other', model: 'b' }])
    expect(blockedCallMessage(blocked, { provider: 'openai', model: 'a' })).toContain('provider openai')
    expect(blockedCallMessage(blocked, { provider: 'other', model: 'b' })).toContain('other/b')
    expect(blockedCallMessage(blocked, { provider: 'other', model: 'a' })).toBeUndefined()
    expect(blockedCallMessage(blocked, { provider: 'other' })).toBeUndefined()
    expect(blockedCallMessage(blocked, null)).toBeUndefined()
  })
})
