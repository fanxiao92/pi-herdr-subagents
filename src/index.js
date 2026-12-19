import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { client, reporter } from './herdr.js';
import { lifecycle } from './status.js';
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
  let ui, output, pool, jobs, closed = false;
  const warnings = new Set();
  function warn(message) {
    if (closed || warnings.has(message)) return;
    warnings.add(message);
    ui?.notify(`[pi-herdr] ${message}`, 'warning');
  }
  // pi-subagents can restore a hold in its session_start before ours runs.
  const status = lifecycle(value => output?.report(value), option('IDLE_MS', 1500, 30000, () => {}));
  const off = ['busy', 'blocked'].map(kind => pi.events.on(`herdr:${kind}`, event => status.hold(kind, event?.active)));
  pi.on('session_start', (event, ctx) => {
    if (closed || ctx.mode !== 'tui') return;
    ui = ctx.ui;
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
    description: '查看 Herdr 状态与分屏；sync 重新同步；clear 回收保留的失败窗口',
    handler(args, ctx) {
      if (ctx.mode !== 'tui' || closed) return;
      switch (args.trim()) {
        case 'sync': warnings.clear(); status.sync(); jobs?.refresh(); break;
        case 'clear': pool?.clearFailed(); break;
        case '': case 'status': break;
        default: return ctx.ui.notify('用法：/herdr-subagents [status|sync|clear]', 'warning');
      }
      ctx.ui.notify(`${output ? status.describe() : '状态上报关闭'} · ${pool?.describe() ?? '分屏关闭'}`, 'info');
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
