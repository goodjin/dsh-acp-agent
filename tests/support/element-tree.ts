/**
 * 元素树断言的小工具（不引 react-dom）。
 *
 * 实现照抄共享 UI 包 `dsh-model-settings-ui` 的 `tests/helpers.ts`：视图是纯函数，
 * 但内部会用 `<TitleRow>` / `<ActionButton>` 这类自定义组件组合；React 元素在渲染
 * 前只是 `{ type, props }`，所以这里把函数组件就地展开，断言看到的是最终的元素树
 * （真正的 `<button>` / `data-*` / `disabled`），而不是源码里的类名。
 *
 * 为什么不直接引用共享包那份文件：它在另一个仓里，相对路径在「主仓」与「worktree」
 * 两种布局下深度不同，引用过来合回主干就会断。实现一致、就地放一份最稳。
 */

import { isValidElement } from 'react'
import type { ReactElement, ReactNode } from 'react'

export type ElementProps = Record<string, unknown> & { readonly children?: ReactNode }

function isComponent(type: unknown): type is (props: ElementProps) => ReactNode {
  return typeof type === 'function'
}

function render(type: (props: ElementProps) => ReactNode, props: ElementProps): ReactNode {
  return type(props)
}

/**
 * 就地展开函数组件。
 * @param node - 元素树。
 * @param out - 摊平后的元素。
 */
function expand(node: ReactNode, out: ReactElement<ElementProps>[]): void {
  if (Array.isArray(node)) {
    for (const child of node) expand(child, out)
    return
  }
  if (!isValidElement<ElementProps>(node)) return
  const element = node as ReactElement<ElementProps>
  if (isComponent(element.type)) {
    expand(render(element.type as (props: ElementProps) => ReactNode, element.props), out)
    return
  }
  out.push(element)
  expand(element.props.children, out)
}

/**
 * 按深度优先把元素树里的元素摊平（函数组件就地展开）。
 * @param node - 元素树。
 * @returns 摊平后的元素列表。
 */
export function elements(node: ReactNode): ReactElement<ElementProps>[] {
  const out: ReactElement<ElementProps>[] = []
  expand(node, out)
  return out
}

/**
 * 按顺序收元素树里的文本（函数组件就地展开）。
 * @param node - 元素树。
 * @returns 拼起来的文本。
 */
export function text(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join('')
  if (!isValidElement<ElementProps>(node)) return ''
  const element = node as ReactElement<ElementProps>
  if (isComponent(element.type)) {
    return text(render(element.type as (props: ElementProps) => ReactNode, element.props))
  }
  return text(element.props.children)
}

/**
 * 找第一个 `props[key] === value` 的元素。
 * @param node - 元素树。
 * @param key - 属性名。
 * @param value - 属性值，缺省 true。
 * @returns 命中的元素（或 undefined）。
 */
export function byData(
  node: ReactNode,
  key: string,
  value: unknown = true,
): ReactElement<ElementProps> | undefined {
  return elements(node).find(element => element.props[key] === value)
}

/**
 * 找第一个 `props[key] === value` 的元素的下标（摊平后的顺序）。
 * @param node - 元素树。
 * @param key - 属性名。
 * @param value - 属性值，缺省 true。
 * @returns 下标（或 -1）。
 */
export function indexOfData(node: ReactNode, key: string, value: unknown = true): number {
  return elements(node).findIndex(element => element.props[key] === value)
}
