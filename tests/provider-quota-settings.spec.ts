/**
 * 各家额度进设置页：一个 provider 只画它自己的数字。
 *
 * 用户的原始要求是「在每个插件自己的设置界面上展示自家额度」，不是做一个
 * 四家汇总的额度面板。这里钉住三件事：
 * 1. 每个 provider 的额度块只读它自己那只轮询器的快照；
 * 2. 缺窗口时绝不补 0%，登录过期时不给数字、只给授权入口；
 * 3. 快照里的 percent 原样透传（本机口径就是「已用」），不在视图层再翻一次。
 */

import { describe, expect, it } from 'vitest'
import {
  CODEX_QUOTA_PILL_SPEC,
  DEEPSEEK_QUOTA_PILL_SPEC,
  GROK_QUOTA_PILL_SPEC,
  createQuotaPoller,
  windowQuotaGroupsOf,
} from '../src/client/quota-pill.ts'
import type { QuotaAnswer, QuotaWindows } from '../src/client/quota-pill.ts'
import { fallbackT } from '../src/client/locales.ts'

function pollerOf(answer: QuotaAnswer | (() => Promise<QuotaAnswer>)): ReturnType<typeof createQuotaPoller> {
  let current: QuotaAnswer | undefined
  const fetchQuota = typeof answer === 'function' ? answer : async () => answer
  const poller = createQuotaPoller({
    fetchQuota: async () => {
      current = await fetchQuota()
      return current
    },
    setInterval: () => 0,
    clearInterval: () => {},
  })
  return poller
}

const CODEX_QUOTA: QuotaWindows = {
  level: 'plus',
  fiveHour: { kind: 'five-hour', percent: 20, used: 2, total: 10, resetAt: 1792150126523 },
  weekly: { kind: 'weekly', percent: 45, used: 45, total: 100 },
  credit: { remaining: 12.5 },
}

describe('设置页各家额度块', () => {
  it('Codex：两个窗口 + 档位，百分比原样透传', () => {
    const groups = windowQuotaGroupsOf(CODEX_QUOTA, CODEX_QUOTA_PILL_SPEC, fallbackT)
    expect(groups).toHaveLength(1)
    expect(groups[0]?.level).toBe('plus')
    expect(groups[0]?.windows.map(window => window.kind)).toEqual(['five-hour', 'weekly'])
    expect(groups[0]?.windows.map(window => window.percent)).toEqual([20, 45])
    expect(groups[0]?.windows[0]?.resetAt).toBe(1792150126523)
  })

  it('缺窗口不补 0：只有周窗口时只画周窗口', () => {
    const groups = windowQuotaGroupsOf({ weekly: { kind: 'weekly', percent: 10 } }, GROK_QUOTA_PILL_SPEC, fallbackT)
    expect(groups[0]?.windows.map(window => window.kind)).toEqual(['weekly'])
    expect(windowQuotaGroupsOf(undefined, GROK_QUOTA_PILL_SPEC, fallbackT)).toEqual([])
    expect(windowQuotaGroupsOf({}, GROK_QUOTA_PILL_SPEC, fallbackT)).toEqual([])
  })

  it('只展示自家数字：不同 provider 的快照互不串', () => {
    const codex = windowQuotaGroupsOf(CODEX_QUOTA, CODEX_QUOTA_PILL_SPEC, fallbackT)
    const deepseek = windowQuotaGroupsOf(
      { credit: { remaining: 88, recharge: 80, bonus: 8 } },
      DEEPSEEK_QUOTA_PILL_SPEC,
      fallbackT,
    )
    expect(codex[0]?.title).toContain('codex')
    expect(deepseek[0]?.title).toContain('deepseek')
    // DeepSeek 只有余额，没有窗口；Codex 的窗口不会出现在它那里。
    expect(deepseek[0]?.windows).toEqual([])
  })

  it('积分行只归带积分口径的 provider', () => {
    const withCredit = windowQuotaGroupsOf({ credit: { remaining: 3 } }, CODEX_QUOTA_PILL_SPEC, fallbackT)
    expect(withCredit).toHaveLength(1)
    // Grok 没有积分胶囊：只给积分快照时不画任何东西。
    expect(windowQuotaGroupsOf({ credit: { remaining: 3 } }, GROK_QUOTA_PILL_SPEC, fallbackT)).toEqual([])
  })

  it('轮询器失败清空快照：不把旧数字当新数字', async () => {
    const poller = pollerOf({ ok: false, error: 'not signed in' })
    expect(poller.getSnapshot()).toBeUndefined()
    await poller.refresh()
    expect(poller.getSnapshot()).toBeUndefined()
  })

  it('轮询器成功：快照与登录信息各自可取', async () => {
    const poller = pollerOf({ ok: true, quota: CODEX_QUOTA })
    await poller.refresh()
    expect(poller.getSnapshot()?.weekly?.percent).toBe(45)
    expect(poller.getLogin()).toBeUndefined()
  })
})
