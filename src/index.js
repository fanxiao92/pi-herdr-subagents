import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { client, reporter } from './herdr.js';
import { lifecycle } from './status.js';
import { control, parentDisplay, refusal, validId } from './control.js';
import { observe } from './jobs.js';
import { serverMarker } from './recovery.js';
import { openPane, panePool } from './panes.js';

function option(name, fallback, max, warn) {
  const raw = process.env[`PI_HERDR_${name}`];
  if (raw === undefined) return fallback;
  if (/^\d+$/.test(raw) && Number(raw) <= max) return Number(raw);
  warn(`PI_HERDR_${name} 需要 0–${max} 的整数，本次采用 ${fallback}`);
  return fallback;
}

export default function herdrSubagents(pi) {
  const env = process.env;
  const pane = env.HERDR_PANE_ID;
  if (env.HERDR_ENV !== '1' || !pane || !env.HERDR_SOCKET_PATH || env.PI_HERDR_VIEW ||
      env.PI_SUBAGENT_CHILD === '1' || env.PI_SUBAGENT_RUNNER_PID) return;

  const { HERDR_SOCKET_PATH: socket, HERDR_SESSION: session } = env;
  const call = client(socket);
  // A local bridge hint can restrict input in this process, never authorize control of a Tab.
  const run = env.PI_SUBAGENTS_HERDR_RUN_ID;
  const child = process.platform === 'win32' && env.PI_SUBAGENTS_HERDR_BRIDGE === '1' &&
    /^[A-Za-z0-9_-]{8,96}$/.test(run ?? '') &&
    env.PI_SUBAGENTS_HERDR_RUNTIME_DIR === join(getAgentDir(), 'pi-subagents', 'herdr-runs', run);
  let ui, output, pool, jobs, closed = false, query = 0;
  let childSession, known, appended = false, revision = 0;
  const warnings = new Set();
  function warn(message) {
    if (closed || warnings.has(message)) return;
    warnings.add(message);
    ui?.notify(`[pi-herdr] ${message}`, 'warning');
  }
  // A label for the operator only. Never read it back as proof of ownership.
  let labelSeq = Date.now() * 1000;
  function label() {
    if (output) void call('pane.report_metadata', {
      pane_id: pane, source: 'pi-herdr-subagents', agent: 'pi', applies_to_source: 'herdr:pi', seq: ++labelSeq,
      ...(status.manual ? { state_labels: { blocked: '人工接管' } } : { clear_state_labels: true }),
    }).catch(() => warn('无法更新人工接管标签，请核对子 Tab。'));
  }
  function hold() {
    revision++;
    if (status.manual) return;
    status.takeover();
    label();
  }
  let taking = false, returning = false, uncertain = false;
  const unconfirmed = '原生操作结果待核，不会重发。请在原父会话核对。';
  const wrongSession = '未交还：原生端无法确认当前子会话，请核对原任务。';
  async function takeover(ctx) {
    if (uncertain) return ctx.ui.notify(unconfirmed, 'warning');
    if (taking || (status.manual && !returning)) return ctx.ui.notify('已处于本地保护中，不重复接管。', 'info');
    hold();
    if (!childSession || ctx.sessionManager.getSessionId() !== childSession) {
      return ctx.ui.notify('子会话归属待核，保留本地保护。', 'warning');
    }
    const expected = revision;
    taking = true;
    const answer = await control(pi.events, childSession, 'takeover');
    taking = false;
    if (closed || revision !== expected || ctx.sessionManager.getSessionId() !== childSession) return;
    if (answer?.ok === true && answer.state === 'manual' && validId(answer.runId) && validId(answer.requestId) &&
        (!known || known.runId === answer.runId)) {
      known = { runId: answer.runId, requestId: answer.requestId, revision };
      return ctx.ui.notify(`人工接管，原生已确认：${answer.runId} / ${answer.requestId}`, 'info');
    }
    if (answer?.reason !== 'unavailable') uncertain = true;
    ctx.ui.notify('已启用本地保护，原生未确认，无法安全交还。请核对原任务。', 'warning');
  }
  async function handback(ctx) {
    if (!status.manual) return ctx.ui.notify('当前没有人工接管，未授予任何操作权。', 'info');
    if (taking || returning) return ctx.ui.notify('接管或交还核验中，请勿重复提交。', 'info');
    if (uncertain) return ctx.ui.notify(`未交还：${unconfirmed}`, 'warning');
    const expected = revision, session = childSession;
    function ready() {
      if (closed) return false;
      let reason;
      if (!session || childSession !== session || ctx.sessionManager.getSessionId() !== session) reason = '子会话已更换或无法确认';
      else if (expected !== revision) reason = '核对期间输入发生变化';
      else if (ctx.isIdle() !== true) reason = '子 Pi 仍在执行中或状态未知';
      else if (ctx.hasPendingMessages() !== false) reason = '仍有待处理输入或队列未知';
      else if (ctx.ui.getEditorText() !== '') reason = '请先处理未发送的草稿';
      if (reason) ctx.ui.notify(`未交还：${reason}。`, 'warning');
      return !reason;
    }
    if (!ready()) return;
    returning = true;
    try {
      const held = await control(pi.events, session, 'status');
      if (!ready()) return;
      if (held?.reason === 'session') return ctx.ui.notify(wrongSession, 'warning');
      if (held?.ok !== true || held.state !== 'manual' || !validId(held.runId) || !validId(held.requestId)) {
        return ctx.ui.notify(appended ? '未交还：追加输入后无法核实最新原生请求和结果，旧结果不可验收。' :
          '未交还：原生 Bridge 未提供受管交还凭据，无法核实最新请求、队列和结果。保留现场。', 'warning');
      }
      const { runId, requestId } = held;
      if (known && known.runId !== runId) return ctx.ui.notify('未交还：任务归属变化。', 'warning');
      // A direct input must advance the native request. A status read cannot.
      if (known && (known.revision === revision) !== (known.requestId === requestId)) {
        return ctx.ui.notify('未交还：原生轮次与当前输入不一致。', 'warning');
      }
      known = { runId, requestId, revision };
      const answer = await control(pi.events, session, 'handback');
      const matched = answer?.runId === runId && answer.requestId === requestId;
      const released = matched && answer.ok === true && answer.state === 'automatic';
      // An unacknowledged mutation may have delivered a result already.
      const superseded = expected !== revision && answer?.reason === 'changed' &&
        answer.runId === runId && validId(answer.requestId);
      const reason = (matched || superseded) && refusal(answer);
      if (!released && !reason) uncertain = true;
      if (!ready()) return;
      if (uncertain) return ctx.ui.notify(answer?.reason === 'session' ? wrongSession : `未交还：${unconfirmed}`, 'warning');
      if (!released) return ctx.ui.notify(`未交还：${reason}，保留现场。`, 'warning');
      appended = false;
      status.handback();
      label();
      return ctx.ui.notify(`已交还：${answer.runId} / ${answer.requestId}`, 'info');
    } finally { returning = false; }
  }
  // pi-subagents can restore a hold in its session_start before ours runs.
  const status = lifecycle(value => output?.report(value), option('IDLE_MS', 1500, 30000, () => {}));
  const off = ['busy', 'blocked'].map(kind => pi.events.on(`herdr:${kind}`, event => status.hold(kind, event?.active)));
  pi.on('session_start', (event, ctx) => {
    if (closed || ctx.mode !== 'tui') return;
    ui = ctx.ui;
    if (child) {
      childSession = event.reason === 'startup' ? ctx.sessionManager.getSessionId() : undefined;
      if (!childSession) {
        status.takeover();
        warn('子会话归属待核，暂停本地自动输入。请在原父会话核对，不要重新派工。');
        // Only reload can re-bind an existing matching Herdr session. A fork
        // or replacement session must not publish itself over the previous Pi.
        if (event.reason !== 'reload') return;
      }
    }
    const installed = ['ts', 'js'].some(ext => existsSync(join(getAgentDir(), 'extensions', `herdr-agent-state.${ext}`)));
    if (option('STATUS', 1, 1, warn)) {
      if (installed) warn('检测到 Herdr 自带的 Pi 集成，已停用本包的状态上报以避免冲突。分屏仍可用。');
      else {
        output = reporter(call, pane, warn);
        output.bind(ctx.sessionManager, event.reason);
        status.start(!ctx.isIdle());
      }
    }
    const limit = option('MAX_PANES', 2, 6, warn);
    // Keep the child's own reporter, but leave both viewers and Tab recovery to the parent.
    if (child) return;
    if (limit) {
      pool = panePool((peers, signal, exit) => openPane(call, pane, peers, signal, exit, warn), {
        limit, keepFailed: option('KEEP_FAILED', 0, 1, warn) === 1, closeMs: option('CLOSE_MS', 1200, 60000, warn),
      }, warn);
    }
    if (pool || process.platform === 'win32') {
      jobs = observe(pi, pool, warn, {
        sessionManager: ctx.sessionManager, call: process.platform === 'win32' ? call : undefined,
        workspaceId: env.HERDR_WORKSPACE_ID, tabId: env.HERDR_TAB_ID, paneId: pane,
        marker: () => serverMarker(socket, session),
      });
    }
  });
  if (child) pi.on('input', (event, ctx) => {
    if (closed || ctx.mode !== 'tui') return;
    if (event.source === 'interactive') {
      appended = true;
      // The native input hook owns the new request; do not issue a second takeover.
      hold();
      ctx.ui.notify('人工接管：已追加输入，旧结果不可验收。请在本 Tab 执行 /herdr-subagents handback 核对交还。', 'warning');
      return;
    }
    if (!status.manual) return;
    ctx.ui.notify('已拦截自动输入。请核对原生请求，不会自动补发。', 'warning');
    return { action: 'handled' };
  });
  pi.on('agent_start', (_, ctx) => {
    output?.bind(ctx.sessionManager);
    status.parent(true);
  });
  pi.on('agent_settled', (_, ctx) => { if (ctx.isIdle()) status.parent(false); });
  // Manual compaction has no agent_start; automatic compaction may precede it.
  // Pi can still be non-idle inside session_compact and session_compact_failed.
  pi.on('session_before_compact', () => status.compact(true));
  pi.on('session_compact', () => status.compact(false));
  pi.on('session_compact_failed', () => status.compact(false));
  pi.on('ui_prompt_start', () => status.prompt(true));
  pi.on('ui_prompt_end', () => status.prompt(false));
  pi.registerCommand('herdr-subagents', {
    description: child ? '查看子 Tab 状态；takeover 人工接管；handback 经原生核验后交还' :
      '查看 Herdr 状态与分屏；sync 重新同步；clear 回收保留的失败窗口',
    async handler(args, ctx) {
      if (ctx.mode !== 'tui' || closed) return;
      switch (args.trim()) {
        case 'sync': warnings.clear(); status.sync(); jobs?.refresh(); break;
        case 'clear': pool?.clearFailed(); break;
        case 'takeover':
          if (!child) return ctx.ui.notify('仅在 Windows 原生 Herdr 子 Tab 中接管。', 'warning');
          return takeover(ctx);
        case 'handback': return handback(ctx);
        case '': case 'status': break;
        default: return ctx.ui.notify(child ? '用法：/herdr-subagents [status|sync|takeover|handback]' :
          '用法：/herdr-subagents [status|sync|clear]', 'warning');
      }
      const local = child && !childSession ? ' · 子会话归属待核' :
        appended ? ' · 人工接管，已追加输入，旧结果不可验收' : status.manual ? ' · 人工接管' : '';
      let display = '';
      if (!child && process.platform === 'win32' && ['', 'status'].includes(args.trim())) {
        const owner = ctx.sessionManager.getSessionId(), current = ++query;
        const answer = await control(pi.events, owner, 'status');
        if (closed || current !== query || ctx.sessionManager.getSessionId() !== owner) return;
        display = parentDisplay(answer);
      }
      if (!closed) ctx.ui.notify(`${output ? status.describe() : '状态上报关闭'} · ${pool?.describe() ?? '分屏关闭'}${local}${display}`, 'info');
    },
  });
  pi.on('session_shutdown', async () => {
    if (closed) return;
    closed = true;
    for (const unsubscribe of off) unsubscribe();
    status.dispose();
    jobs?.dispose();
    await Promise.all([pool?.dispose(), output?.dispose()]);
  });
}
