import { randomUUID } from 'node:crypto';
import { watchTabs } from './recovery.js';

const active = state => state === 'running' || state === 'queued';
const finished = new Set(['complete', 'failed', 'partial', 'paused', 'stopped', 'rejected']);
const text = value => typeof value === 'string'
  ? value.slice(0, 500).replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim() : '';
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;

// Only project display fields. Never pass session files, tool arguments,
// transcript entries or arbitrary event payloads to the viewer.
export function frame(node) {
  const a = node.activity ?? node;
  return {
    agent: (text(node.agent) || text(node.label) || 'subagent').slice(0, 70),
    state: text(node.state), tool: text(a.currentTool).slice(0, 90),
    progress: text(node.progressText), turns: count(a.turnCount), tools: count(a.toolCount),
    startedAt: count(node.startedAt),
  };
}

// Native placement suppresses the viewer independently of window verification.
function rememberTab(nativeRuns, id, tab, track) {
  if (typeof id !== 'string' || !id.trim()) return;
  if (tab?.state === 'launching' || (tab?.state === 'attached' &&
      [tab.workspaceId, tab.tabId, tab.paneId, tab.terminalId].every(v => typeof v === 'string' && v.trim()))) {
    nativeRuns.add(id);
    track?.(id, tab);
  } else if (nativeRuns.has(id)) track?.(id);
}

// Address a step by its full path. Workflow keys are only unique within a run.
// A workflow coordinator is not an additional child. A single run with a
// matching self-step keeps its original key as activity becomes available.
export function project(snapshot, { nativeRuns = new Set(), runIds, track } = {}) {
  if (snapshot?.kind !== 'pi-subagents.async-status-snapshot' || snapshot.version !== 1 || !Array.isArray(snapshot.runs)) return;
  const rows = new Map();
  const visit = (node, path, depth, parentRun) => {
    if (!node || depth > 12 || node.kind === 'host-step' || !node.id) return;
    if (!active(node.state) && !finished.has(node.state)) return;
    const runId = node.kind === 'step' ? node.runId ?? parentRun : node.id;
    if (node.kind === 'subagent' || (node.kind === 'step' && node.runId)) rememberTab(nativeRuns, runId, node.herdrTab, track);
    const add = (value, id = runId) => {
      const key = JSON.stringify(path);
      runIds?.set(key, id);
      if (!nativeRuns.has(id)) rows.set(key, frame(value));
    };
    const children = Array.isArray(node.children) ? node.children.filter(c => c && c.kind !== 'host-step') : [];
    const step = children.length === 1 ? children[0] : undefined;
    if (node.kind === 'subagent' && step?.kind === 'step' && !step.children?.length) {
      if (step.runId) rememberTab(nativeRuns, step.runId, step.herdrTab, track);
      add({ ...node, ...step, state: node.state, startedAt: step.startedAt ?? node.startedAt, activity: step.activity ?? node.activity }, step.runId ?? runId);
      return;
    }
    if (node.kind !== 'workflow' && !children.some(c => c.kind === 'step')) add(node);
    for (const child of children) visit(child, [...path, child.id], depth + 1, runId);
  };
  for (const root of snapshot.runs) if (root?.id) visit(root, [root.id], 0);
  return rows;
}

// One in-flight status query at a time. A hint during a query schedules one
// fresh read; never let an earlier reply resurrect jobs that have finished.
export function observe(pi, pool, warn, host) {
  const bus = pi.events;
  const owner = host?.sessionManager.getSessionId();
  let stopped = false, dirty = false, scheduled, cancel;
  const current = () => !stopped && (!host || (owner && owner === host.sessionManager.getSessionId()));
  let background = new Map(), generatedAt;
  const foreground = new Map();
  // A replay or truncated snapshot may omit a previously observed Tab.
  const nativeRuns = new Set(), runIds = new Map();
  const tabs = host?.call && watchTabs(host, current, refresh, warn);
  function show() {
    if (!current()) return;
    // A late hint also applies to rows still waiting for a free slot.
    const rows = new Map([...background, ...foreground]);
    for (const [key, id] of runIds) {
      if (!rows.has(key)) runIds.delete(key);
      else if (nativeRuns.has(id)) rows.delete(key);
    }
    pool?.replace(rows);
  }
  const subscriptions = [];
  function listen(name, handler) { subscriptions.push(bus.on(name, handler)); }
  function refresh() {
    if (!current()) return;
    tabs?.invalidate();
    dirty = true;
    if (scheduled || cancel) return;
    scheduled = setTimeout(query, 60);
    scheduled.unref?.();
  }
  function query() {
    scheduled = undefined;
    if (!current()) return;
    dirty = false;
    const requestId = randomUUID();
    const off = bus.on(`subagents:rpc:v1:reply:${requestId}`, reply => {
      if (!current() || reply?.requestId !== requestId || reply.version !== 1 || reply.method !== 'status') return;
      cancel();
      if (dirty) return refresh();
      const snapshot = reply.success && reply.data?.asyncSnapshot;
      const stamp = count(snapshot?.generatedAt);
      if (generatedAt !== undefined && (stamp === undefined || stamp < generatedAt)) {
        return warn('pi-subagents 进度快照已失效，任务待核对');
      }
      const seen = new Set();
      const rows = project(snapshot, { nativeRuns, runIds, track(id, tab) {
        seen.add(id);
        if (tab) tabs?.track(id, tab);
      } });
      if (!rows) return warn('pi-subagents 未返回可识别的进度快照');
      generatedAt = stamp;
      const cap = snapshot.omitted;
      const partial = cap?.runs || cap?.children || cap?.byteLimitExceeded;
      if (partial) {
        for (const [key, row] of background) if (!rows.has(key)) rows.set(key, row);
      }
      background = rows;
      for (const key of foreground.keys()) seen.add(runIds.get(key));
      void tabs?.check(partial ? undefined : seen);
      show();
    });
    const timeout = setTimeout(() => {
      cancel();
      if (!current()) return;
      if (pool || nativeRuns.size) warn('未收到 pi-subagents 进度，请检查版本或执行 /herdr-subagents sync');
      if (dirty) refresh();
    }, 4000);
    timeout.unref?.();
    cancel = () => { clearTimeout(timeout); off?.(); cancel = undefined; };
    bus.emit('subagents:rpc:v1:request', { version: 1, requestId, method: 'status', params: {} });
  }
  for (const event of ['subagents:rpc:v1:ready', 'subagent:jobs-changed', 'subagent:child-status']) listen(event, refresh);
  listen('subagent:async-started', event => {
    if (owner && event?.sessionId && event.sessionId !== owner) return refresh();
    if (event?.id) {
      rememberTab(nativeRuns, event.id, event.herdrTab, tabs?.track);
      if (nativeRuns.has(event.id)) show();
    }
    refresh();
  });
  listen('subagent:async-complete', event => {
    if (owner && event?.sessionId && event.sessionId !== owner) return refresh();
    const id = event?.runId ?? event?.id;
    for (const [key, row] of background) {
      if (JSON.parse(key)[0] !== id || !active(row.state)) continue;
      const state = finished.has(event.state) ? event.state : event.success === true ? 'complete' : 'failed';
      background.set(key, { ...row, state });
    }
    show();
    refresh();
  });
  listen('task:subagent:lifecycle', event => {
    if (!event?.id || event.mode !== 'foreground') return;
    const key = `fg:${event.id}`;
    rememberTab(nativeRuns, event.id, event.herdrTab, (id, tab) => tabs?.track(id, tab, true));
    if (event.status === 'started') {
      runIds.set(key, event.id);
      foreground.set(key, frame({ agent: event.agent, state: 'running', startedAt: Date.now() }));
    } else if (foreground.has(key)) {
      const state = event.status === 'completed' ? 'complete' : event.status === 'aborted' ? 'stopped' : 'failed';
      foreground.set(key, { ...foreground.get(key), state });
    }
    show();
    if (event.status !== 'started') foreground.delete(key);
  });
  subscriptions.push(pi.on('tool_execution_update', event => {
    if (event.toolName !== 'subagent') return;
    const details = event.partialResult?.details;
    const key = `fg:${details?.runId}`;
    const row = foreground.get(key);
    const progress = details?.progress?.[0];
    if (!row || !progress) return;
    foreground.set(key, frame({ ...progress, agent: row.agent, state: 'running', startedAt: row.startedAt }));
    show();
  }));
  refresh();
  return {
    refresh,
    dispose() {
      stopped = true;
      tabs?.dispose();
      clearTimeout(scheduled);
      cancel?.();
      for (const unsubscribe of subscriptions) unsubscribe?.();
    },
  };
}
