import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { client, reporter } from './herdr.js';
import { lifecycle } from './status.js';
import { observe } from './jobs.js';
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
  const pane = env.HERDR_PANE_ID, workspace = env.HERDR_WORKSPACE_ID;
  if (env.HERDR_ENV !== '1' || !pane || !env.HERDR_SOCKET_PATH || env.PI_HERDR_VIEW ||
      env.PI_SUBAGENT_CHILD === '1' || env.PI_SUBAGENT_RUNNER_PID) return;

  const call = client(env.HERDR_SOCKET_PATH);
  // A local bridge hint can restrict input in this process, never authorize control of a Tab.
  const run = env.PI_SUBAGENTS_HERDR_RUN_ID;
  const child = process.platform === 'win32' && env.PI_SUBAGENTS_HERDR_BRIDGE === '1' &&
    /^[A-Za-z0-9_-]{8,96}$/.test(run ?? '') &&
    env.PI_SUBAGENTS_HERDR_RUNTIME_DIR === join(getAgentDir(), 'pi-subagents', 'herdr-runs', run);
  let ui, output, pool, jobs, closed = false;
  let childSession, appended = false;
  const warnings = new Set();
  function warn(message) {
    if (closed || warnings.has(message)) return;
    warnings.add(message);
    ui?.notify(`[pi-herdr] ${message}`, 'warning');
  }
  function takeover(ctx) {
    if (!status.manual) {
      status.takeover();
      // A label for the operator only. Never read it back as proof of ownership.
      if (output) void call('pane.report_metadata', {
        pane_id: pane, source: 'pi-herdr-subagents', agent: 'pi', applies_to_source: 'herdr:pi',
        state_labels: { blocked: '人工接管' },
      }).catch(() => warn('无法显示人工接管标签，请核对子 Tab。'));
    }
    const protection = output ? '已请求暂停自动输入' : '状态上报关闭，仅拦截本地自动输入，无法阻止终端投递';
    ctx.ui.notify(`人工接管 · ${protection}。当前原生版本无法安全交还，请勿按旧结果验收。`, 'warning');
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
    // The native child runs only the bridge, not the parent's status RPC.
    if (limit && !child) {
      pool = panePool((peers, signal, exit) => openPane(call, pane, peers, signal, exit, warn), {
        limit, keepFailed: option('KEEP_FAILED', 0, 1, warn) === 1, closeMs: option('CLOSE_MS', 1200, 60000, warn),
      }, warn);
      jobs = observe(pi, pool, warn);
    }
  });
  if (child) pi.on('input', (event, ctx) => {
    if (closed || ctx.mode !== 'tui') return;
    if (event.source === 'interactive') {
      appended = true;
      if (!status.manual) takeover(ctx);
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
    description: child ? '查看子 Tab 状态；takeover 人工接管；handback 核对交还条件（当前版本仅保留现场）' :
      '查看 Herdr 状态与分屏；sync 重新同步；clear 回收保留的失败窗口',
    async handler(args, ctx) {
      if (ctx.mode !== 'tui' || closed) return;
      switch (args.trim()) {
        case 'sync': warnings.clear(); status.sync(); jobs?.refresh(); break;
        case 'clear': pool?.clearFailed(); break;
        case 'takeover':
          if (!child) return ctx.ui.notify('仅在 Windows 原生 Herdr 子 Tab 中接管。', 'warning');
          return takeover(ctx);
        case 'handback':
          if (!status.manual) return ctx.ui.notify('当前没有人工接管，未授予任何操作权。', 'info');
          if (!childSession || ctx.sessionManager.getSessionId() !== childSession) {
            return ctx.ui.notify('未交还：子会话已更换或无法确认。', 'warning');
          }
          if (ctx.isIdle() !== true) return ctx.ui.notify('未交还：子 Pi 仍在执行中或状态未知。', 'warning');
          if (ctx.hasPendingMessages() !== false) return ctx.ui.notify('未交还：仍有待处理输入或队列未知。', 'warning');
          if (ctx.ui.getEditorText() !== '') return ctx.ui.notify('未交还：请先处理未发送的草稿。', 'warning');
          // Bridge v1 settles parent prompts, not a user's follow-up. Neither the
          // old receipt nor a quiet terminal proves the latest request is safe.
          return ctx.ui.notify(appended ? '未交还：追加输入后无法核实最新原生请求和结果，旧结果不可验收。' :
            '未交还：原生 Bridge 未提供受管交还凭据，无法核实最新请求、队列和结果。保留现场。', 'warning');
        case '': case 'status': break;
        default: return ctx.ui.notify(child ? '用法：/herdr-subagents [status|sync|takeover|handback]' :
          '用法：/herdr-subagents [status|sync|clear]', 'warning');
      }
      const control = child && !childSession ? ' · 子会话归属待核' :
        appended ? ' · 人工接管，已追加输入，旧结果不可验收' : status.manual ? ' · 人工接管' : '';
      let display = '';
      if (!child && process.platform === 'win32' && workspace && args.trim() === 'status') {
        // Workspace-scoped display only: these may belong to another parent.
        try {
          const { panes } = await call('pane.list', { workspace_id: workspace });
          const held = panes.filter(p => p.workspace_id === workspace && p.pane_id !== pane && p.agent === 'pi' &&
            p.agent_status === 'blocked' && p.state_labels?.blocked === '人工接管' && /^w[A-Z0-9]+:p[A-Z0-9]+$/.test(p.pane_id));
          if (held.length) display = ` · 工作区人工接管提示：${held.map(p => p.pane_id).join('、')}（仅展示，不证明归属）`;
        } catch { display = ' · 无法读取工作区接管提示'; }
      }
      if (!closed) ctx.ui.notify(`${output ? status.describe() : '状态上报关闭'} · ${pool?.describe() ?? '分屏关闭'}${control}${display}`, 'info');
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
