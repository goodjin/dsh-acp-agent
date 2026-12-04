/**
 * 共享 UI 包 `@goodjin2/dsh-model-settings-ui` 的接入层。
 *
 * 这个包是模型厂商设置页共用的视图层：标题行（标题左 / 动作右）、统一按钮、
 * 一套样式 token。本仓只接三处——两段设置面板的标题行与刷新按钮、工具条与根
 * 容器。provider 卡、折叠与 CSS 模块内部结构保持原样，不在统一范围内。
 *
 * 这里做两件事：
 *
 * 1. 类型归一。共享包与本仓各自装了一份 `@types/react`（版本差一个补丁号），
 *    连带 `csstype` 也不同：共享包的 `CSSProperties` 与本仓的不是同一个类型，
 *    直接塞进 `style` 会红。这里把 token 表与两个组件的入参/返回值统一到本仓
 *    的 React 类型上，共享包本身不动。
 * 2. 只导出本仓真正用到的件。共享包的其余导出（模型清单、积分块、领取按钮）
 *    本仓不用，就不引进来了。
 */

import type { CSSProperties, ReactNode } from 'react'
import {
  ActionButton as SharedActionButton,
  TitleRow as SharedTitleRow,
  styles as rawStyles,
} from '@goodjin2/dsh-model-settings-ui'

/** 共享包的 token 表（键名沿用共享包原样）。 */
export type SharedStyleKey = keyof typeof rawStyles

/**
 * 共享 token 表，本仓的 `CSSProperties` 版。
 *
 * 只做类型层面的归一，不改键也不改值：改一处全生效的前提是共享包那份
 * `styles` 说了算。
 */
export const styles = Object.fromEntries(
  Object.entries(rawStyles).map(([key, value]) => [key, value as unknown as CSSProperties]),
) as Record<SharedStyleKey, CSSProperties>

/** 共享标题行的入参（本仓视角）。 */
export type TitleRowProps = {
  /** 标题文本。 */
  readonly title: ReactNode
  /** 右侧动作（刷新按钮等）。 */
  readonly actions?: ReactNode | undefined
  /** 2 = 面板级标题（16px）；4 = 小节级标题（14px）。 */
  readonly level?: 2 | 4 | undefined
  /** 宿主用的 `data-*` 属性名。 */
  readonly attrs?: {
    readonly row?: string | undefined
    readonly title?: string | undefined
    readonly actions?: string | undefined
  } | undefined
}

/** 共享标题行：标题在左、动作在右，窄屏时动作换行。 */
export const TitleRow = SharedTitleRow as unknown as (props: TitleRowProps) => ReactNode

/** 共享按钮的入参（本仓视角）。 */
export type ActionButtonProps = {
  /** 按钮文案。 */
  readonly children: ReactNode
  /** 点击回调。 */
  readonly onClick?: (() => void) | undefined
  /** 禁用态。 */
  readonly disabled?: boolean | undefined
  /** 宿主用的 `data-*` 属性名。 */
  readonly attr?: string | undefined
}

/** 共享按钮：外观与其它插件的设置页一致。 */
export const ActionButton = SharedActionButton as unknown as (props: ActionButtonProps) => ReactNode
