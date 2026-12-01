/**
 * 飞书要求卡片回调在 3 秒内应答，超时客户端就弹「出错了，请稍后重试
 * code: 108002」，哪怕操作随后照常执行了（2026-12-01 点运行卡「终止」：
 * 任务停了，弹窗照样出）。分发前要调接口查卡片所在话题、再跑命令或转发给
 * agent，接口一慢就过 3 秒。
 *
 * 分发结果本来就不回给飞书（handleCardAction 不返回卡片 / toast），所以先
 * 空应答，处理放到后台；出错只记日志。
 */
export function ackThenRun(work: () => Promise<unknown>, onError: (err: unknown) => void): void {
  void Promise.resolve()
    .then(work)
    .catch(onError);
}

/**
 * 点击到 bridge 收到之间的延迟（毫秒），取不到时返回 undefined。事件头的
 * create_time 有毫秒（13 位）和微秒（16 位）两种写法。
 */
export function cardActionLagMs(raw: unknown, now = Date.now()): number | undefined {
  const value = (raw as { create_time?: unknown } | undefined)?.create_time;
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const ms = n > 1e14 ? Math.floor(n / 1000) : n;
  return now - ms;
}
