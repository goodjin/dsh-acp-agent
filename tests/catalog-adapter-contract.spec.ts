/**
 * The contract between our catalog adapter and the host's LLM service.
 *
 * The host calls some adapter methods unconditionally: it asks every
 * registered adapter for its retry policy at registration time, and it asks
 * for the image pricing of a route while it measures a session's tokens. A
 * class-based adapter inherits the host's defaults for those; an object
 * adapter states them itself. An adapter that omits one does not lose that
 * one route — it takes down every route the host touches while measuring,
 * which is how a model switch dies as a TypeError before it even runs.
 */

import { describe, expect, it } from 'vitest'
import { catalogAdapter, providerRoute } from '../src/catalog.ts'
import { qoderDialect } from '../src/index.ts'
import type { PresetConfig } from '../src/registry.ts'

const CONFIG: PresetConfig = {
  presets: {
    'acp-qoder': { agent: 'qoder', url: 'ws://127.0.0.1:2419', model: 'qoder-max' },
  },
}

const modelsOf = () => [{ id: 'qoder-max', name: 'GPT-6-Astra' }]

/** The adapter as the host sees it: the object it registered. */
const adapter = catalogAdapter(CONFIG, { modelsOf, dialectOf: () => qoderDialect })

/** The methods the host calls without asking whether they exist. */
const HOST_CALLED = [
  'providerInfo',
  'providerRetryPolicy',
  'listModels',
  'resolveModel',
  'prepareCall',
  'stream',
  'imageRequestPricing',
  'imageRequestTarget',
] as const

describe('acp 目录适配器与宿主的契约', () => {
  it('宿主无条件调用的方法，适配器都得有', () => {
    const missing = HOST_CALLED.filter(name => typeof (adapter as unknown as Record<string, unknown>)[name] !== 'function')
    expect(missing).toEqual([])
  })

  it('图像计价：本路由不声明（undefined 即「没有」，宿主据此用自己的中性估算）', () => {
    const pricing = (adapter as unknown as { imageRequestPricing: (p: string, m: string) => unknown })
      .imageRequestPricing('acp:acp-qoder', 'qoder-max')
    expect(pricing).toBeUndefined()
  })

  it('图像投影：沿用宿主默认——尺寸与字节上限原样交出去', () => {
    const target = (adapter as unknown as {
      imageRequestTarget: (p: string, m: string, image: unknown) => unknown
    }).imageRequestTarget('acp:acp-qoder', 'qoder-max', { width: 640, height: 480, bytes: 4096 })
    expect(target).toEqual({ width: 640, height: 480, maxBytes: 4096 })
  })
})

describe('重试策略', () => {
  const DEPS = { modelsOf: () => [{ id: 'claude-opus-4', name: 'Claude Opus 4' }], dialectOf: () => undefined }
  const adapter = catalogAdapter({
    presets: { 'acp-claude': { agent: 'claude', command: 'claude-agent-acp' } },
  }, DEPS)

  it('本仓没有自带重试策略的路由（undefined 即宿主默认）', () => {
    // zcode 那条有界策略随模型行一起搬去 dsh-zcode；这里只剩外部 agent 行，
    // 宿主默认就是它们的语义。方法本身仍在，因为宿主会无条件调用它。
    expect(adapter.providerRetryPolicy(providerRoute('acp-claude'))).toBeUndefined()
    expect(adapter.providerRetryPolicy(providerRoute('acp-nope'))).toBeUndefined()
  })
})
