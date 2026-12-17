// Opt-in only: actual Pi loader, pi-subagents bridges, Herdr and viewer processes.
// The parent context and job activity are fixtures. No model or user session.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { client } from '../src/herdr.js';

const { HERDR_ENV, HERDR_SOCKET_PATH: original, PI_HOST_DIR: pi, PI_CHILD_DIR: sub } = process.env;
assert.ok(HERDR_ENV === '1' && original && pi && sub, 'Run inside Herdr with PI_HOST_DIR and PI_CHILD_DIR set (README).');
const name = `phs-smoke-${randomUUID().slice(0, 10)}`;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(HERDR_|HC_|PI_HERDR_|PI_SUBAGENT_)/i.test(k)));
function cli(...args) {
  return execFileSync('herdr', args, { env, encoding: 'utf8', windowsHide: true, timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] });
}
const session = () => JSON.parse(cli('session', 'list', '--json')).sessions.find(s => s.name === name);
assert.equal(session(), undefined);
const load = (dir, file) => import(pathToFileURL(join(dir, file)).href);
const hostURL = pathToFileURL(join(pi, 'package.json')).href;
// Delegate to the next resolver, never reenter our own hook via require.resolve().
registerHooks({ resolve(spec, context, next) {
  if (/^(typebox(?:\/|$)|@earendil-works\/pi-)/.test(spec)) {
    return next(spec, { ...context, parentURL: hostURL });
  }
  return next(spec, context);
} });
const agentDir = await mkdtemp(join(tmpdir(), 'pi-herdr-check-'));
process.env.PI_CODING_AGENT_DIR = agentDir;
let proc, owned, close, rpc, bridge;
const warnings = [];
async function until(label, read, ok, ms = 6000) {
  const end = Date.now() + ms;
  do {
    const value = await read();
    if (ok(value)) return value;
    if (warnings.length) throw new Error(warnings[0]);
    if (proc.exitCode !== null) throw new Error(`test server exited ${proc.exitCode}`);
    await delay(120);
  } while (Date.now() < end);
  throw new Error(`Timed out: ${label}`);
}

try {
  const { loadExtensions } = await load(pi, 'dist/core/extensions/loader.js');
  const { createEventBus } = await load(pi, 'dist/core/event-bus.js');
  const { registerHerdrStatusBridge } = await load(sub, 'src/integrations/herdr-status.js');
  const { registerSubagentRpcBridge } = await load(sub, 'src/extension/rpc.js');
  console.log('Pi loader + pi-subagents modules loaded');
  proc = spawn('herdr', ['--session', name, 'server'], { env, windowsHide: true, stdio: 'ignore' });
  proc.unref();
  const record = await until('named server', session, s => s?.running);
  assert.ok(record.name === name && !record.default && record.socket_path && record.socket_path !== original);
  owned = record.socket_path;
  const root = JSON.parse(cli('--session', name, 'workspace', 'create', '--cwd', process.cwd(),
    '--env', `PI_CODING_AGENT_DIR=${agentDir}`, '--env', 'PI_OFFLINE=1', '--focus')).result.root_pane;
  const pane_id = root.pane_id;
  const call = client(owned);
  const get = async () => (await call('pane.get', { pane_id })).pane;
  const layout = async () => (await call('pane.layout', { pane_id })).layout;
  assert.equal((await get()).terminal_id, root.terminal_id);
  const initial = await layout();
  assert.equal(initial.panes.length, 1);
  console.log(`Isolated ${name}, viewport ${initial.area.width}x${initial.area.height}`);
  Object.assign(process.env, { HERDR_SOCKET_PATH: owned, HERDR_PANE_ID: pane_id, HERDR_TAB_ID: root.tab_id,
    HERDR_WORKSPACE_ID: root.workspace_id, HERDR_SESSION: name, PI_HERDR_MAX_PANES: '2', PI_HERDR_STATUS: '1',
    PI_HERDR_KEEP_FAILED: '0', PI_HERDR_IDLE_MS: '350', PI_HERDR_CLOSE_MS: '150' });
  // Herdr discards semantic state for a bare shell. Give it a real, offline
  // foreground Pi. The test process runs the extension and controls the events.
  const launch = 'pi --offline --no-approve --no-extensions --no-mcp --no-session --no-skills --no-prompt-templates --no-themes --no-context-files';
  await call('pane.send_input', { pane_id, text: launch, keys: ['Enter'] });
  await until('Pi foreground detection', get, p => p.agent === 'pi', 15000);
  console.log('Herdr detected isolated Pi TUI');
  const events = createEventBus();
  const loaded = await loadExtensions([resolve('src/index.js')], process.cwd(), events);
  assert.deepEqual(loaded.errors, []);
  let ext = loaded.extensions[0];
  assert.ok(ext.commands.has('herdr-subagents'));
  const sessionId = randomUUID();
  const ctx = { mode: 'tui', hasUI: true, cwd: process.cwd(), isIdle: () => true,
    ui: { notify: (s, level) => { console.log(level, s); if (level === 'warning') warnings.push(s); } },
    sessionManager: { getSessionFile: () => undefined, getSessionId: () => sessionId } };
  async function emit(type, payload = {}) {
    for (const handler of ext.handlers.get(type) ?? []) await handler({ type, ...payload }, ctx);
  }
  close = () => emit('session_shutdown', { reason: 'quit' });
  const asyncJobs = new Map();
  rpc = registerSubagentRpcBridge({ events, getContext: () => ctx, execute: assert.fail,
    state: { currentSessionId: sessionId, statusProjectionSessionId: sessionId, foregroundControls: new Map(), asyncJobs } });
  bridge = registerHerdrStatusBridge({ events, runHerdr: () => {} });
  bridge.sessionStarted({ hasUI: true, runs: [] });
  await emit('session_start', { reason: 'startup' });
  await emit('agent_start');
  const job = { asyncId: randomUUID(), asyncDir: agentDir, mode: 'single', agents: ['smoke-child'], status: 'running',
    startedAt: Date.now(), updatedAt: Date.now(), sessionId, currentTool: 'smoke_read', toolCount: 1 };
  asyncJobs.set(job.asyncId, job);
  events.emit('subagent:async-started', { id: job.asyncId, sessionId, mode: 'single', agent: job.agents[0] });
  await emit('agent_settled');
  const split = await until('split', layout, l => l.panes.length === 2);
  assert.equal(split.focused_pane_id, initial.focused_pane_id);
  const viewer = split.panes.find(p => p.pane_id !== pane_id).pane_id;
  const visible = () => cli('--session', name, 'pane', 'read', viewer, '--lines', '20');
  await until('first frame', visible, text => text.includes('smoke_read'), 12000);
  job.currentTool = 'smoke_verify'; job.toolCount++;
  events.emit('subagent:jobs-changed', { version: 1 });
  await until('live update', visible, text => text.includes('smoke_verify'));
  await delay(400);
  const settled = await get();
  assert.equal(settled.agent, 'pi');
  assert.equal(settled.agent_status, 'working');
  console.log('Parent settled with async work: working. Viewer updated, focus unchanged.');
  const second = { ...job, asyncId: randomUUID(), agents: ['second-child'], currentTool: 'smoke_second', startedAt: Date.now() };
  asyncJobs.set(second.asyncId, second);
  events.emit('subagent:async-started', { id: second.asyncId, sessionId, mode: 'single', agent: second.agents[0] });
  const paired = await until('second split', layout, l => l.panes.length === 3);
  assert.equal(paired.focused_pane_id, initial.focused_pane_id);
  const peer = paired.panes.find(p => p.pane_id !== pane_id && p.pane_id !== viewer).pane_id;
  const peerText = async () => (await call('pane.read', { pane_id: peer, source: 'visible' })).read.text;
  await until('second viewer', peerText, text => text.includes('smoke_second'), 12000);
  await emit('ui_prompt_start');
  await until('blocked', get, p => p.agent_status === 'blocked');
  await emit('ui_prompt_end');
  await until('working again', get, p => p.agent_status === 'working');
  job.status = 'complete';
  events.emit('subagent:async-complete', { runId: job.asyncId, state: 'complete', success: true });
  const remaining = await until('first viewer self-close', layout, l => l.panes.length === 2);
  assert.equal(remaining.focused_pane_id, initial.focused_pane_id);
  assert.ok(remaining.panes.some(p => p.pane_id === peer));
  second.currentTool = 'smoke_remaining';
  events.emit('subagent:jobs-changed', { version: 1 });
  await until('surviving viewer update', peerText, text => text.includes('smoke_remaining'));
  await delay(400);
  assert.equal((await get()).agent_status, 'working');
  console.log('Two concurrent jobs: first viewer retired, second still live, parent still working.');
  second.status = 'complete';
  events.emit('subagent:async-complete', { runId: second.asyncId, state: 'complete', success: true });
  const retired = await until('last viewer self-close', layout, l => l.panes.length === 1);
  assert.equal(retired.focused_pane_id, initial.focused_pane_id);
  const final = await until('idle', get, p => ['idle', 'done'].includes(p.agent_status));
  assert.equal(final.terminal_id, root.terminal_id);
  console.log('Blocked -> working -> idle; viewer reclaimed, original terminal intact.');

  // Start from the v8 ID binding. Reproduce the broken v0.1.0 reload: both
  // RPCs succeed, but Herdr 0.9 keeps the original session idle and suppresses
  // subsequent reports. Only read-back of the effective pane state counts.
  await close();
  assert.equal(final.agent_session.kind, 'id');
  assert.equal(final.agent_session.value, sessionId);
  const file = join(agentDir, `sample_${sessionId}.jsonl`);
  const wrong = { pane_id, agent: 'pi', source: 'herdr:pi', agent_session_path: file };
  let seq = Date.now() * 1000;
  await call('pane.report_agent_session', { ...wrong, seq: ++seq, session_start_source: 'reload' });
  await call('pane.report_agent', { ...wrong, seq: ++seq, state: 'working' });
  const stuck = await get();
  assert.equal(stuck.agent_session.kind, 'id');
  assert.ok(['idle', 'done'].includes(stuck.agent_status));
  console.log('Reproduced stale idle after ID -> path on reload.');

  process.env.PI_HERDR_MAX_PANES = '0';
  ctx.sessionManager.getSessionFile = () => file;
  const reload = async reason => {
    const fresh = await loadExtensions([resolve('src/index.js')], process.cwd(), events);
    assert.deepEqual(fresh.errors, []);
    ext = fresh.extensions[0];
    await emit('session_start', { reason });
  };
  await reload('reload');
  await emit('agent_start');
  const recovered = await until('working after legacy reload', get, p => p.agent_status === 'working');
  assert.deepEqual(recovered.agent_session, final.agent_session);
  await emit('agent_settled');
  const idle = p => ['idle', 'done'].includes(p.agent_status);
  await until('idle after recovery', get, idle);
  console.log('Recovered the legacy ID binding without replacing the Pi process.');

  for (const [reason, end, aborted] of [['manual', 'session_compact', false],
    ['manual', 'session_compact_failed', true], ['threshold', 'session_compact_failed', false]]) {
    ctx.isIdle = () => false;
    await emit('session_before_compact', { reason });
    await until('compaction working', get, p => p.agent_status === 'working');
    await emit(end, { reason, aborted });
    ctx.isIdle = () => true;
    await until('compaction released', get, idle);
  }
  console.log('Manual completion, cancellation and automatic compaction failure released working.');
  await close();
  await reload('resume');
  await until('resumed path binding', get, p => p.agent_session?.kind === 'path' && idle(p));
  await close();
  await reload('reload');
  await emit('agent_start');
  const byPath = await until('working after path reload', get, p => p.agent_status === 'working');
  assert.equal(byPath.agent_session.kind, 'path');
  assert.equal(byPath.agent_session.value, file);
  assert.equal(byPath.terminal_id, root.terminal_id);
  await emit('agent_settled');
  await until('final idle', get, idle);
  assert.deepEqual(warnings, []);
  console.log('Path-bound reload also retained its original identity.');
} finally {
  try { await close?.(); bridge?.dispose(); rpc?.dispose(); }
  finally {
    const current = session();
    if (owned && current && !current.default && current.socket_path === owned && current.name === name) {
      if (current.running) cli('session', 'stop', name, '--json');
      const stopped = session();
      if (stopped && !stopped.running && !stopped.default && stopped.socket_path === owned) cli('session', 'delete', name, '--json');
      assert.equal(session(), undefined);
      console.log('Isolated session removed.');
    } else if (current) console.warn(`Inspect temporary session: ${name}`);
    await rm(agentDir, { recursive: true, force: true });
  }
}
