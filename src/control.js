// Same-process Pi contract. The native extension owns the terminal binding,
// request journal, queue and delivery. Never send it a pane or a result.
export async function control(events, sessionId, action) {
  if (!sessionId) return { ok: false, reason: 'session' };
  const unknown = { ok: false, reason: 'unverified' };
  let response, replies = 0;
  try {
    events.emit('pi-subagents:herdr-control:v1', {
      action, sessionId,
      respond(promise) {
        replies++;
        if (typeof promise?.then === 'function') response = Promise.resolve(promise).catch(() => unknown);
      },
    });
  } catch { return unknown; }
  // Exactly one responder must supply its promise synchronously.
  if (!replies) return { ok: false, reason: 'unavailable' };
  return replies === 1 && response ? response : unknown;
}

export function validId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

// Only definitive native refusals can be reconsidered on a later user command.
// Do not render arbitrary bridge diagnostics (which may include local paths).
const refusals = new Map([
  ['queue', '原生队列有待处理输入'], ['busy', '子 Pi 仍在执行或等待确认'],
  ['draft', '存在未发送的草稿'], ['result', '尚未确认最新结果'],
  ['identity', '父子会话或终端身份不匹配'], ['receipt', '最新请求回执不匹配'],
  ['changed', '核验期间任务发生变化'],
]);
export function refusal(answer) {
  if (answer?.ok === false && answer.state === 'manual') return refusals.get(answer.reason);
}

// Only the native owner's projection, never pane metadata or herdrTab.
export function parentDisplay(answer) {
  if (answer?.ok !== true || !Array.isArray(answer.runs)) return ' · 原生接管状态不可用';
  return answer.runs.map(run => {
    if (!validId(run?.runId) || !validId(run.requestId) || typeof run.paneId !== 'string' ||
        !/^w[A-Z0-9]{1,13}:p[A-Z0-9]{1,13}$/.test(run.paneId)) return '\n原生任务身份待核';
    const state = run.state === 'manual' ? '人工接管' : run.state === 'automatic' ? '已交还' : '待核';
    const receipt = ['submitted', 'accepted', 'settled'].includes(run.requestState) ? run.requestState : 'unknown';
    return `\n${run.paneId} · ${run.runId} / ${run.requestId} · ${state} · ${receipt}`;
  }).join('');
}
