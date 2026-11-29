/**
 * 正向白名单（per-preset selection）的读写与语义：
 * - src/selection.ts 的落盘路径、读写、applySelection 语义（undefined=全在、
 *   空数组=全在防零模型、有值=只留勾中的）；
 * - selection-route 的 GET 列 RAW 清单 + POST 落盘，非本插件 preset 回 not-ours。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  applySelection,
  clearSelection,
  currentSelection,
  loadAllSelections,
  loadSelection,
  readSelection,
  selectionFilePath,
  writeSelection,
} from '../src/selection.ts'
import { apply, notOurs, registerSelectionRoute, SELECTION_ROUTE_PATH } from '../src/selection-route.ts'
import { clearPresetConfigs, registerPresetConfig } from '../src/catalog-registration.ts'

let dir = ''
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'wb-selroute-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

describe('selection 落盘路径', () => {
  it('按 scope 分开放，DSH_HOME 说了算', () => {
    expect(selectionFilePath('acp-minimax', { DSH_HOME: '/tmp/x' })).toBe('/tmp/x/acp-minimax/selection.json')
    expect(selectionFilePath('acp-cursor', { DSH_HOME: '/tmp/x' })).toBe('/tmp/x/acp-cursor/selection.json')
  })
})

describe('applySelection 语义（正向白名单）', () => {
  const models = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  it('undefined（没勾过）→ 原样返回，默认全在', () => {
    expect(applySelection(models, undefined)).toEqual(models)
  })
  it('空数组（显式空名单）→ 原样返回空：该 preset 不展示任何模型', () => {
    // 反选清空 = 显式空名单，宿主隐藏空 group（用户合法选择）。防零保护在客户端
    // （单勾取消最后一个时不发空），白名单语义如实反映空名单。
    expect(applySelection(models, [])).toEqual([])
  })
  it('有值 → 只留勾中的那几个', () => {
    expect(applySelection(models, ['a', 'c'])).toEqual([{ id: 'a' }, { id: 'c' }])
  })
  it('勾了不存在的 id → 只留真有的', () => {
    expect(applySelection(models, ['a', 'zzz'])).toEqual([{ id: 'a' }])
  })
  it('旧「base[effort]」名单按 base id 归一，不误伤（迁移保护）', () => {
    const efforted = [{ id: 'minimax-m2[low]' }, { id: 'minimax-m2[high]' }]
    // 历史落盘存的是 collapse 前的 base[effort] 形态；归一后整组 base 命中。
    expect(applySelection(efforted, ['minimax-m2[low]'])).toEqual(efforted)
    // 同时新存的 base id 也照常命中。
    expect(applySelection(efforted, ['minimax-m2'])).toEqual(efforted)
  })
})

describe('读写与内存快照', () => {
  it('写进去能读回来，顺序照旧', async () => {
    await writeSelection('acp-minimax', ['glm-5.3', 'qoder-turbo'], join(dir, 'minimax.json'))
    expect(await readSelection('acp-minimax', join(dir, 'minimax.json'))).toEqual(['glm-5.3', 'qoder-turbo'])
  })
  it('没勾过是 undefined', async () => {
    expect(await readSelection('acp-cursor', join(dir, 'absent.json'))).toBeUndefined()
  })
  it('清掉之后回到 undefined', async () => {
    const file = join(dir, 'cursor.json')
    await writeSelection('acp-cursor', ['cursor-4.7'], file)
    await clearSelection('acp-cursor', file)
    expect(await readSelection('acp-cursor', file)).toBeUndefined()
  })
  it('坏文件当没勾过，不崩', async () => {
    const { writeFile } = await import('node:fs/promises')
    const file = join(dir, 'bad.json')
    await writeFile(file, 'not json', 'utf8')
    expect(await readSelection('acp-minimax', file)).toBeUndefined()
  })
  it('loadSelection / currentSelection：启动时读进快照', async () => {
    await writeSelection('acp-minimax', ['a'], join(dir, 'minimax.json'))
    const env = { DSH_HOME: dir }
    // 注意：writeSelection 用 join(dir,'minimax.json')，但 loadSelection 走 DSH_HOME 默认路径，
    // 所以这里直接写一个 DSH_HOME 布局的文件。
    await writeSelection('acp-minimax', ['b'], undefined, env)
    const loaded = await loadSelection('acp-minimax', env)
    expect(loaded).toEqual(['b'])
    expect(currentSelection('acp-minimax')).toEqual(['b'])
  })
  it('loadAllSelections：读全部内置 scope，无文件的不进 map', async () => {
    const env = { DSH_HOME: dir }
    await writeSelection('acp-claude', ['x'], undefined, env)
    await writeSelection('acp-minimax', ['y'], undefined, env)
    const all = await loadAllSelections(env)
    expect(all.get('acp-claude')).toEqual(['x'])
    expect(all.get('acp-minimax')).toEqual(['y'])
    expect(all.has('acp-cursor')).toBe(false)
  })
})

/** 注册路由时的假 webServer / connection。 */
function fakeHost() {
  const routes = new Map<string, (req: { method?: string }, res: { writeHead(s: number, h?: Record<string, string>): void; end(b: string): void }) => void>()
  return {
    routes,
    ctx: {
      effect: (fn: () => unknown) => fn(),
      webServer: {
        register: (route: { path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }) => {
          routes.set(route.path, route.handler as never)
          return () => {}
        },
      },
      connection: { admit: () => ({ peer: {} }) },
    } as never,
  }
}

describe('selection-route', () => {
  it('GET 列出各 preset 的 RAW 模型清单 + 勾选；POST 落盘', async () => {
    const { ctx, routes } = fakeHost()
    const config = {
      presets: {
        'acp-minimax': { agent: 'minimaxi' },
        'acp-cursor': { agent: 'cursor' },
      },
    }
    const written: { scope: string; ids: string[] }[] = []
    registerSelectionRoute(ctx, {
      configOf: () => config as never,
      modelsOf: presetId => presetId === 'acp-minimax'
        ? [{ id: 'minimax-m2[low]', name: 'MiniMax M2 (low)' }, { id: 'minimax-m2[high]', name: 'MiniMax M2 (high)' }]
        : presetId === 'acp-cursor'
          ? [{ id: 'cursor-4.7', name: 'Cursor 4.7' }]
          : [],
      persist: {
        write: async (scope, ids) => { written.push({ scope, ids: [...ids] }) },
        clear: async () => {},
      },
    })
    const handler = routes.get(SELECTION_ROUTE_PATH)
    expect(handler).toBeDefined()

    // GET：列出全部 4 个内置 scope；未配置清单的 preset 给空 models。
    const reply = await callJson(handler!, 'GET')
    expect(reply['ok']).toBe(true)
    const presets = reply['presets'] as { preset: string; models: { id: string }[]; name: string }[]
    expect(presets.map(p => p.preset)).toEqual(['acp-claude', 'acp-cursor', 'acp-zcode', 'acp-minimax'])
    const minimax = presets.find(p => p.preset === 'acp-minimax')
    expect(minimax?.models.map(m => m.id)).toEqual(['minimax-m2[low]', 'minimax-m2[high]'])
    expect(minimax?.name).toBe('MiniMax')
    expect(presets.find(p => p.preset === 'acp-cursor')?.models.map(m => m.id)).toEqual(['cursor-4.7'])
    // 未配置清单的 preset（acp-claude 等）给空 models。
    expect(presets.find(p => p.preset === 'acp-claude')?.models).toEqual([])

    // POST 保存子集
    const post = await callJson(handler!, 'POST', { preset: 'acp-minimax', ids: ['minimax-m2[low]'] })
    expect(post['ok']).toBe(true)
    expect(written).toEqual([{ scope: 'acp-minimax', ids: ['minimax-m2[low]'] }])
  })

  it('POST 非本插件 preset → not-ours', async () => {
    const { ctx, routes } = fakeHost()
    registerSelectionRoute(ctx, { configOf: () => ({ presets: {} }) as never })
    const reply = await callJson(routes.get(SELECTION_ROUTE_PATH)!, 'POST', { preset: 'acp-qoder-global' })
    expect(reply['ok']).toBe(false)
    expect(reply['code']).toBe('not-ours')
  })

  it('POST 无 ids → 回到默认（clear）', async () => {
    const { ctx, routes } = fakeHost()
    let cleared = false
    registerSelectionRoute(ctx, {
      configOf: () => ({ presets: { 'acp-cursor': { agent: 'cursor' } } }) as never,
      persist: { write: async () => {}, clear: async () => { cleared = true } },
    })
    const reply = await callJson(routes.get(SELECTION_ROUTE_PATH)!, 'POST', { preset: 'acp-cursor' })
    expect(reply['ok']).toBe(true)
    expect(cleared).toBe(true)
  })

  it('POST ids 为显式 []（反选清空）→ write 空名单，不 clear', async () => {
    const { ctx, routes } = fakeHost()
    const written: { scope: string; ids: string[] }[] = []
    let cleared = false
    registerSelectionRoute(ctx, {
      configOf: () => ({ presets: { 'acp-cursor': { agent: 'cursor' } } }) as never,
      persist: {
        write: async (scope, ids) => { written.push({ scope, ids: [...ids] }) },
        clear: async () => { cleared = true },
      },
    })
    const reply = await callJson(routes.get(SELECTION_ROUTE_PATH)!, 'POST', { preset: 'acp-cursor', ids: [] })
    expect(reply['ok']).toBe(true)
    expect(reply['selected']).toEqual([])
    expect(cleared).toBe(false)
    expect(written).toEqual([{ scope: 'acp-cursor', ids: [] }])
  })

  it('apply 装载入口：挂上路由', () => {
    const { ctx, routes } = fakeHost()
    apply(ctx, { configOf: () => ({ presets: {} }) as never })
    expect(routes.has(SELECTION_ROUTE_PATH)).toBe(true)
  })

  it('notOurs 文案不透内部腔', () => {
    const reply = notOurs('acp-qoder-global')
    expect(reply.error).not.toContain('internal')
  })

  // 回归（反选清空全链路）：全选后反选 = 该 agent 这轮不展示任何模型。
  // 链路：POST ids:[] → 路由 write([]) 落盘 → GET 读回 selected:[] →
  // applySelection(models, []) → 空清单（宿主隐藏空 group）。注入一个基于临时
  // DSH_HOME 的 persist + selectionOf（都走 selection.ts 的真实读写，只是把
  // DSH_HOME 指到临时目录），端到端验一遍且不碰真实 ~/.dsh。
  it('反选到零全链路：POST [] 落盘 → GET 读回 [] → applySelection → 空清单', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-selchain-'))
    const env = { DSH_HOME: dir }
    // 内存快照（GET 同步读它）与落盘（验证真的写了 []）分离：persist 同时
    // 更新两者；落盘写到临时 DSH_HOME，不碰真实 ~/.dsh。
    const snapshot = new Map<string, readonly string[]>([['acp-cursor', ['cursor-4.7']]])
    await writeSelection('acp-cursor', ['cursor-4.7'], undefined, env)
    const { ctx, routes } = fakeHost()
    registerPresetConfig('acp-cursor', { agent: 'cursor', models: [{ id: 'cursor-4.7', name: 'Cursor 4.7' }] })
    registerSelectionRoute(ctx, {
      persist: {
        write: async (scope, ids) => {
          snapshot.set(scope, [...ids])
          await writeSelection(scope, [...ids], undefined, env)
        },
        clear: async (scope) => {
          snapshot.delete(scope)
          await clearSelection(scope, undefined, env)
        },
      },
      selectionOf: scope => snapshot.get(scope),
    })
    const handler = routes.get(SELECTION_ROUTE_PATH)!
    // 全选：GET 读回快照里的全选名单。
    let reply = await callJson(handler, 'GET')
    let cursor = (reply['presets'] as { preset: string; selected: unknown }[]).find(p => p.preset === 'acp-cursor')
    expect(cursor?.selected).toEqual(['cursor-4.7'])
    // 反选清空：POST ids:[] → 快照存 []，落盘写空名单。
    await callJson(handler, 'POST', { preset: 'acp-cursor', ids: [] })
    reply = await callJson(handler, 'GET')
    cursor = (reply['presets'] as { preset: string; selected: unknown }[]).find(p => p.preset === 'acp-cursor')
    expect(cursor?.selected).toEqual([])
    // applySelection([]) → 空清单（宿主据此隐藏该 preset 的 group）。
    expect(applySelection([{ id: 'cursor-4.7' }], [])).toEqual([])
    // 落盘文件真的是空名单 {"ids":[]}，不是被 clear 删掉（区分「清空」与「默认」）。
    const text = await readSelection('acp-cursor', undefined, env)
    expect(text).toEqual([])
    await rm(dir, { recursive: true, force: true })
    clearPresetConfigs()
  })

  // 回归（2026-11-27 实机）：GET 的默认 configOf 读不到 preset 配置时，各个
  // preset 的 RAW 模型清单恒为空 → 设置段空小节、勾选落不了盘、picker 不
  // 屏蔽。根因是 selection-route 作为独立 loader 行拿不到宿主 preset 配置；
  // 修复走 presetConfigOf 注册表（preset 行挂载时注册）。这条测试不注入
  // configOf/modelsOf，专测默认路径：注册表有真实 config 时 GET 必须出非空清单。
  it('默认 configOf 从 presetConfigOf 注册表拼配置：GET 出非空 RAW 清单（防回归）', async () => {
    clearPresetConfigs()
    registerPresetConfig('acp-minimax', {
      agent: 'minimaxi',
      models: [{ id: 'minimax-m2[low]', name: 'MiniMax M2 (low)' }, { id: 'minimax-m2[high]', name: 'MiniMax M2 (high)' }],
    })
    registerPresetConfig('acp-cursor', { agent: 'cursor', models: [{ id: 'cursor-4.7', name: 'Cursor 4.7' }] })
    const { ctx, routes } = fakeHost()
    // 不注入 configOf / modelsOf：走生产默认路径。
    registerSelectionRoute(ctx)
    const reply = await callJson(routes.get(SELECTION_ROUTE_PATH)!, 'GET')
    expect(reply['ok']).toBe(true)
    const presets = reply['presets'] as { preset: string; models: { id: string }[] }[]
    // 注册表里有的 preset 出非空清单；没注册的（acp-claude 等）出空——诚实缺失。
    // 清单按 base id 塌缩：声明的两个 `base[effort]` 变体合成一行 `minimax-m2`，
    // 不把推理强度当独立模型列（修复「清单数量翻倍」）。
    expect(presets.find(p => p.preset === 'acp-minimax')?.models.map(m => m.id))
      .toEqual(['minimax-m2'])
    expect(presets.find(p => p.preset === 'acp-cursor')?.models.map(m => m.id))
      .toEqual(['cursor-4.7'])
    expect(presets.find(p => p.preset === 'acp-claude')?.models).toEqual([])
    clearPresetConfigs()
  })

  it('默认 configOf：注册表空时 GET 仍 200 且 presets 齐全（不抛、不崩）', async () => {
    clearPresetConfigs()
    const { ctx, routes } = fakeHost()
    registerSelectionRoute(ctx)
    const reply = await callJson(routes.get(SELECTION_ROUTE_PATH)!, 'GET')
    expect(reply['ok']).toBe(true)
    const presets = reply['presets'] as { preset: string; models?: unknown }[]
    expect(presets.map(p => p.preset)).toEqual(['acp-claude', 'acp-cursor', 'acp-zcode', 'acp-minimax'])
    expect(presets.every(p => p.models === undefined || Array.isArray(p.models))).toBe(true)
  })
})

/** 调一次 handler 并解析它的 JSON 应答。 */
async function callJson(
  handler: (req: { method?: string }, res: { writeHead(s: number, h?: Record<string, string>): void; end(b: string): void }) => void,
  method: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const chunks = body === undefined ? [] : [JSON.stringify(body)]
  const req = { method, [Symbol.asyncIterator](): AsyncIterator<Buffer> {
    let i = 0
    return { next: async () => (i < chunks.length ? { value: Buffer.from(chunks[i++] as string), done: false } : { value: undefined as never, done: true }) }
  } }
  let status = 0
  let payload = ''
  const res = {
    writeHead(s: number) { status = s },
    end(b: string) { payload = b },
  }
  await handler(req as never, res)
  expect(status).toBe(200)
  return JSON.parse(payload) as Record<string, unknown>
}
