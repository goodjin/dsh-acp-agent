/**
 * 状态帧的读法：ACP 里「agent 现在在干什么」的那几帧。
 *
 * 状态帧和内容帧不是一类东西。它们不产出文字，却决定「静默」两个字是否成立：
 * 压缩上下文时 agent 可能一个帧都不发（2026-10-27 实测）——状态只能从最后一次
 * 上报里读。
 *
 * 这里只做归类，不写任何东西：什么时候提示、提示在哪，由调用方决定。
 */
function recordOf(value) {
    return typeof value === 'object' && value !== null ? value : {};
}
function stringOf(value) {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}
function compactionOf(update) {
    const status = stringOf(update['status']) ?? 'unknown';
    if (status === 'in_progress') {
        return { key: 'compaction:in_progress', label: '正在压缩上下文', working: true, notable: false };
    }
    if (status === 'completed') {
        return { key: 'compaction:completed', label: '上下文压缩完成', working: true, notable: false };
    }
    if (status === 'failed') {
        const error = stringOf(update['error']);
        return {
            key: 'compaction:failed',
            label: `上下文压缩失败${error === undefined ? '' : `：${error}`}`,
            working: true,
            notable: false,
        };
    }
    if (status === 'cancelled') {
        return { key: 'compaction:cancelled', label: '上下文压缩已取消', working: true, notable: false };
    }
    return { key: `compaction:${status}`, label: `上下文压缩：${status}`, working: true, notable: false };
}
/**
 * 从一帧里读出状态，读不出就是 undefined。
 *
 * 只看 `session/update`（含厂商私有包装里带 `update` 的那种）。标题、目标、用法
 * 这类帧不是状态：它们各自有展示位（遥测汇总/用量行），塞进「最后状态」只会让
 * 超时消息里出现一句和死活无关的话。
 */
export function readSessionStatus(frame) {
    if (frame.method === undefined)
        return undefined;
    const update = recordOf(recordOf(frame.params)['update']);
    const kind = stringOf(update['sessionUpdate']);
    if (kind === 'compaction_update')
        return compactionOf(update);
    if (kind === 'current_mode_update') {
        const modeId = stringOf(update['currentModeId']);
        return modeId === undefined
            ? undefined
            : { key: `mode:${modeId}`, label: `模式切换：${modeId}`, working: true, notable: true };
    }
    return undefined;
}
