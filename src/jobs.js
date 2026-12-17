import { randomUUID } from 'node:crypto';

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

// Address a step by its full path. Workflow keys are only unique within a run.
// A workflow coordinator is not an additional child. A single run with a
// matching self-step keeps its original key as activity becomes available.
export function project(snapshot) {
  if (snapshot?.kind !== 'pi-subagents.async-status-snapshot' || snapshot.version !== 1 || !Array.isArray(snapshot.runs)) return;
  const rows = new Map();
  const visit = (node, path, depth) => {
    if (!node || depth > 12 || node.kind === 'host-step' || !node.id) return;
    if (!active(node.state) && !finished.has(node.state)) return;
    const children = Array.isArray(node.children) ? node.children.filter(c => c && c.kind !== 'host-step') : [];
    if (node.kind === 'subagent' && children.length === 1 && children[0].kind === 'step' && !children[0].children?.length) {
      const step = children[0];
      rows.set(JSON.stringify(path), frame({ ...node, ...step, state: node.state, startedAt: step.startedAt ?? node.startedAt, activity: step.activity ?? node.activity }));
    } else if (node.kind === 'workflow' || children.some(c => c.kind === 'step')) {
      for (const child of children) visit(child, [...path, child.id], depth + 1);
    } else {
      rows.set(JSON.stringify(path), frame(node));
      for (const child of children) visit(child, [...path, child.id], depth + 1);
    }
  };
  for (const root of snapshot.runs) if (root?.id) visit(root, [root.id], 0);
  return rows;
}

// One in-flight status query at a time. A hint during a query schedules one
// fresh read; never let an earlier reply resurrect jobs that have finished.
export function observe(pi, pool, warn) {
  const bus = pi.events;
  let stopped = false, dirty = false, scheduled, cancel;
  let background = new Map();
  const foreground = new Map();
  const show = () => pool.replace(new Map([...background, ...foreground]));
  const subscriptions = [];
  function listen(name, handler) { subscriptions.push(bus.on(name, handler)); }
  function refresh() {
    if (stopped) return;
    dirty = true;
    if (scheduled || cancel) return;
    scheduled = setTimeout(query, 60);
    scheduled.unref?.();
  }
  function query() {
    scheduled = undefined;
    dirty = false;
    const requestId = randomUUID();
    const off = bus.on(`subagents:rpc:v1:reply:${requestId}`, reply => {
      if (stopped || reply?.requestId !== requestId || reply.version !== 1 || reply.method !== 'status') return;
      cancel();
      if (dirty) return refresh();
      const snapshot = reply.success && reply.data?.asyncSnapshot;
      const rows = project(snapshot);
      if (!rows) return warn('pi-subagents 未返回可识别的进度快照');
      const cap = snapshot.omitted;
      if (cap?.runs || cap?.children || cap?.byteLimitExceeded) {
        for (const [key, row] of background) if (!rows.has(key)) rows.set(key, row);
      }
      background = rows;
      show();
    });
    const timeout = setTimeout(() => {
      cancel();
      warn('未收到 pi-subagents 进度，请检查版本或执行 /herdr-subagents sync');
      if (dirty) refresh();
    }, 4000);
    timeout.unref?.();
    cancel = () => { clearTimeout(timeout); off?.(); cancel = undefined; };
    bus.emit('subagents:rpc:v1:request', { version: 1, requestId, method: 'status', params: {} });
  }
  for (const event of ['subagents:rpc:v1:ready', 'subagent:jobs-changed', 'subagent:async-started', 'subagent:child-status']) listen(event, refresh);
  listen('subagent:async-complete', event => {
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
    if (event.status === 'started') {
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
      clearTimeout(scheduled);
      cancel?.();
      for (const unsubscribe of subscriptions) unsubscribe?.();
    },
  };
}
