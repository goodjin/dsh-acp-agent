/**
 * 设置段「整体启用」总闸的纯逻辑（presetEnabled / enabledToggleIds）。
 *
 * 与既有浏览器测试一致：本仓库不挂 react-dom/jsdom，组件本身不渲染；这里直接
 * 断言与渲染解耦的两个纯函数——它们决定总闸的开/关状态与切换后的落盘 id，
 * 是三控件（总闸 + 全选/反选 + 逐模型勾选）协调的唯一真相来源。
 */

import { describe, expect, it } from 'vitest'
import { enabledToggleIds, presetEnabled } from '../src/client/acp-selection-section.tsx'
import type { AcpSelectionPreset } from '../src/client/acp-selection-section.tsx'

const MODELS = [{ id: 'm1', name: 'M1' }, { id: 'm2', name: 'M2' }, { id: 'm3', name: 'M3' }]
const ALL = MODELS.map(model => model.id)

function preset(partial: Partial<AcpSelectionPreset>): AcpSelectionPreset {
  return { preset: 'acp-minimax', scope: 'acp-minimax', name: 'MiniMax', models: MODELS, selected: undefined, custom: false, ...partial }
}

describe('presetEnabled（总闸开/关）', () => {
  it('没勾过（undefined）= 默认全开', () => {
    expect(presetEnabled(preset({ selected: undefined, custom: false }))).toBe(true)
  })
  it('自定义全量 = 开', () => {
    expect(presetEnabled(preset({ selected: ALL, custom: true }))).toBe(true)
  })
  it('自定义部分勾选 = 开', () => {
    expect(presetEnabled(preset({ selected: ['m1'], custom: true }))).toBe(true)
  })
  it('自定义空名单 []（显式清空）= 关', () => {
    expect(presetEnabled(preset({ selected: [], custom: true }))).toBe(false)
  })
  it('undefined 永不判关，哪怕 custom=true', () => {
    // 没勾过 = 默认全在，不能因为 custom 标志被误读成关。
    expect(presetEnabled(preset({ selected: undefined, custom: true }))).toBe(true)
  })
})

describe('enabledToggleIds（总闸切换后落盘什么）', () => {
  it('关 → 落空名单 []（整个 agent 不展示）', () => {
    // 无论从哪种开态关下去，结果都是显式空名单，宿主隐藏该 group。
    expect(enabledToggleIds(preset({ selected: ALL, custom: true }), false)).toEqual([])
    expect(enabledToggleIds(preset({ selected: ['m1'], custom: true }), false)).toEqual([])
    expect(enabledToggleIds(preset({ selected: undefined, custom: false }), false)).toEqual([])
  })

  it('从关（空名单）开 → 回到默认全在（全量）', () => {
    expect(enabledToggleIds(preset({ selected: [], custom: true }), true)).toEqual(ALL)
  })

  it('从自定义部分勾选开 → 原样保留那份勾选，不动下面', () => {
    expect(enabledToggleIds(preset({ selected: ['m1', 'm3'], custom: true }), true)).toEqual(['m1', 'm3'])
  })

  it('从未配置过开 → 默认全在（全量）', () => {
    expect(enabledToggleIds(preset({ selected: undefined, custom: false }), true)).toEqual(ALL)
  })
})
