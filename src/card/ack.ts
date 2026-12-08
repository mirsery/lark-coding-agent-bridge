/**
 * 飞书要求卡片回调在 3 秒内应答，超时客户端就弹「出错了，请稍后重试
 * code: 108002」，哪怕操作随后照常执行了（2026-12-01 点运行卡「终止」：
 * 任务停了，弹窗照样出）。分发前要调接口查卡片所在话题、再跑命令或转发给
 * agent，接口一慢就过 3 秒。
 *
 * 分发结果本来就不回给飞书（handleCardAction 不返回卡片 / toast），所以先
 * 应答、处理放到后台；出错只记日志。转给 agent 的点击另见 callbackClickToast。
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

/** 卡片按钮值里标记「转给 agent」的两个键（与 dispatcher 的常量一致）。 */
const AGENT_CALLBACK_KEYS = ['__skill_cb', '__bridge_cb'] as const;

/** 这次点击会不会转给 agent（技能回调 / agent 签名回调）。 */
export function isAgentCallbackClick(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  return AGENT_CALLBACK_KEYS.some((key) => key in (value as Record<string, unknown>));
}

/** 话题查询超时（查不到话题就不知道该排在哪个任务后面）。 */
export const THREAD_LOOKUP_TIMEOUT = Symbol('thread-lookup-timeout');

/**
 * 转给 agent 的点击（方案确认卡的「确认」等）进的是会话的排队：卡片只有等
 * agent 跑到这一轮、调脚本时才变色。同一话题里还有任务在跑时要等它结束，
 * 期间卡片毫无变化，点的人以为没点上（2026-12-08 ANTELOPE-9165 方案确认卡：
 * 点击后排了 84 秒）。所以应答时先给一个 toast，说清收到了、是不是在排队。
 *
 * `threadId`：卡片所在话题；undefined 表示不在话题里，THREAD_LOOKUP_TIMEOUT
 * 表示没在时限内查到——这时不判断排队，只说收到了。
 */
export function callbackClickToast(
  chatId: string,
  threadId: string | undefined | typeof THREAD_LOOKUP_TIMEOUT,
  isBusy: (scope: string) => boolean,
): { toast: { type: 'info' | 'success'; content: string } } {
  if (threadId !== THREAD_LOOKUP_TIMEOUT) {
    const scope = threadId ? `${chatId}:${threadId}` : chatId;
    if (isBusy(scope)) {
      return { toast: { type: 'info', content: '已收到，等当前任务结束后接着处理' } };
    }
  }
  return { toast: { type: 'success', content: '已收到，正在处理' } };
}

/** promise 在 ms 内没结果就返回 THREAD_LOOKUP_TIMEOUT。 */
export function withLookupTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | typeof THREAD_LOOKUP_TIMEOUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof THREAD_LOOKUP_TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(THREAD_LOOKUP_TIMEOUT), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
