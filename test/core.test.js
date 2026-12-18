import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as flush } from 'node:timers/promises';
import { client, endpoint, reporter } from '../src/herdr.js';
import { lifecycle } from '../src/status.js';
import { frame, observe, project } from '../src/jobs.js';
import { panePool, openPane } from '../src/panes.js';
import { ownsPane, render } from '../src/viewer.js';

function clock(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return ms => t.mock.timers.tick(ms);
}

function state(t) {
  const tick = clock(t), log = [];
  const s = lifecycle(value => log.push(value), 1500);
  return { tick, log, s };
}

test('parent settlement never idles while any balanced hold survives', t => {
  const { s, log, tick } = state(t);
  s.start(true);
  s.hold('busy', true); s.hold('busy', true);
  s.parent(false); tick(3000);
  s.hold('busy', false); tick(3000);
  s.hold('busy', 'false'); tick(3000);
  assert.deepEqual(log, ['working']);
  s.hold('busy', false); tick(1499);
  assert.deepEqual(log, ['working']);
  tick(1);
  assert.deepEqual(log, ['working', 'idle']);
});

test('restore before session_start, label change and wake during grace do not flicker', t => {
  const { s, log, tick } = state(t);
  s.hold('busy', true);
  assert.equal(log.length, 0);
  s.start(false); tick(4000);
  s.hold('busy', false); s.hold('busy', true); tick(4000);
  s.hold('busy', false); tick(500); s.parent(true); tick(2000);
  assert.deepEqual(log, ['working']);
  s.parent(false); tick(1500);
  assert.deepEqual(log, ['working', 'idle']);
});

test('blocked outranks working, native prompt and external holds clear independently', t => {
  const { s, log, tick } = state(t);
  s.start(true); s.prompt(true); s.hold('blocked', true); s.prompt(false);
  s.hold('busy', true); s.parent(false); tick(3000);
  assert.deepEqual(log, ['working', 'blocked']);
  s.hold('blocked', false); s.hold('blocked', false);
  s.hold('busy', false); s.dispose(); s.dispose(); tick(2000);
  assert.deepEqual(log, ['working', 'blocked', 'working']);
});

test('compaction alone keeps working, without clearing a prompt, a run or a child', t => {
  const { s, log, tick } = state(t);
  s.start(false); tick(1500);
  s.compact(true); tick(3000);
  assert.deepEqual(log, ['idle', 'working']);
  s.prompt(true); s.compact(false); tick(2000);
  assert.equal(log.at(-1), 'blocked');
  s.prompt(false); tick(1500);
  s.parent(true); s.compact(true); s.compact(false); tick(2000);
  assert.equal(log.at(-1), 'working');
  s.compact(true); s.parent(false); tick(2000);
  assert.equal(log.at(-1), 'working');
  s.hold('busy', true); s.compact(false); tick(2000);
  assert.equal(log.at(-1), 'working');
  s.hold('busy', false); tick(1500);
  assert.deepEqual(log, ['idle', 'working', 'blocked', 'idle', 'working', 'idle']);
});

test('a new compaction or agent start cancels the pending idle transition', t => {
  const { s, log, tick } = state(t);
  s.start(false); s.compact(true); s.compact(false); tick(1499);
  s.compact(true); tick(1500); s.compact(false); s.parent(true); tick(1500);
  assert.deepEqual(log, ['working']);
  s.parent(false); tick(1500);
  assert.deepEqual(log, ['working', 'idle']);
});

test('Windows pipe name accepts bare and prefixed endpoints', () => {
  const pipe = String.raw`\\.\pipe\herdr-test`;
  assert.equal(endpoint('herdr-test', 'win32'), pipe);
  assert.equal(endpoint(pipe, 'win32'), pipe);
  assert.equal(endpoint('/tmp/x', 'linux'), '/tmp/x');
});

test('socket validates response ID and errors, handles fragmented JSON', async t => {
  const address = process.platform === 'win32' ? endpoint(randomUUID()) : join(tmpdir(), `pi-${randomUUID()}`);
  const server = createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', chunk => {
      const { id, method } = JSON.parse(chunk);
      const response = JSON.stringify({ id: method === 'wrong' ? 'other' : id, result: { type: 'ok' }, error: method === 'bad' || undefined });
      socket.write(response.slice(0, 5));
      setImmediate(() => socket.end(response.slice(5) + '\n'));
    });
  });
  server.listen(address); await once(server, 'listening');
  t.after(() => server.close());
  const call = client(address);
  assert.deepEqual(await call('right', {}), { type: 'ok' });
  for (const method of ['wrong', 'bad']) await assert.rejects(call(method, {}), /rejected/);
});

test('Herdr event stream accepts only a matching acknowledgement and stops on disconnect or disposal', async t => {
  const address = process.platform === 'win32' ? endpoint(randomUUID()) : join(tmpdir(), `pi-${randomUUID()}`);
  const filters = [{ type: 'pane.moved' }];
  const event = { event: 'pane.moved', data: { previous_pane_id: 'w1:p2' } };
  const server = createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', chunk => {
      const { id, method, params } = JSON.parse(chunk);
      assert.equal(method, 'events.subscribe');
      assert.deepEqual(params.subscriptions, filters);
      const ack = JSON.stringify({ id: mode === 'wrong' ? 'other' : id, result: { type: 'subscription_started' } });
      socket.write(ack.slice(0, 10));
      socket.write(ack.slice(10) + '\n' + JSON.stringify(event) + '\n');
      if (mode !== 'dispose') socket.end();
    });
  });
  let mode;
  server.listen(address); await once(server, 'listening');
  t.after(() => server.close());
  const call = client(address);
  for (mode of ['wrong', 'lost', 'dispose']) {
    const log = [];
    const done = Promise.withResolvers();
    const stop = call.subscribe(filters, {
      ready() { log.push('ready'); },
      event(value) { log.push(value); if (mode === 'dispose') { stop(); done.resolve(); } },
      lost() { log.push('lost'); done.resolve(); },
    });
    await done.promise;
    await flush();
    assert.deepEqual(log, mode === 'wrong' ? ['lost'] : mode === 'lost' ? ['ready', event, 'lost'] : ['ready', event]);
  }
});

test('reporter orders session before state, coalesces concurrent changes and resyncs', async () => {
  const sent = [], errors = [];
  const output = reporter(async (method, params) => {
    sent.push({ method, ...params });
    if (sent.length === 2) throw new Error('mock failure');
  }, 'w1:p1', e => errors.push(e));
  output.bind({ getSessionFile: () => undefined, getSessionId: () => 'session' }, 'startup');
  output.report('idle'); output.report('working'); await flush();
  output.report('working'); await flush();
  await output.dispose();
  assert.deepEqual(sent.map(x => x.state), [undefined, 'working', 'working']);
  assert.equal(sent[0].method, 'pane.report_agent_session');
  assert.equal(sent[0].session_start_source, 'startup');
  assert.ok(sent.every((x, i) => x.source === 'herdr:pi' && x.agent_session_id === 'session' && (!i || sent[i-1].seq < x.seq)));
  assert.equal(errors.length, 1);
});

const sessionFile = join(tmpdir(), 'pi session.jsonl');
const manager = { getSessionId: () => 'current', getSessionFile: () => sessionFile };

for (const kind of ['id', 'path']) {
  test(`reload keeps the matching ${kind} anchor through agent_start and later reports`, async () => {
    const sent = [], errors = [];
    let reads = 0;
    const value = kind === 'id' ? 'current' : sessionFile;
    const ref = { source: 'herdr:pi', agent: 'pi', kind, value };
    const out = reporter(async (method, params) => {
      if (method === 'pane.get') {
        reads++;
        return { pane: { pane_id: params.pane_id, agent: 'pi', agent_session: ref } };
      }
      sent.push({ method, ...params });
    }, 'w1:p1', e => errors.push(e));
    out.bind(manager, 'reload'); out.report('working');
    await flush();
    out.bind(manager); out.report('idle'); await flush();
    await out.dispose();
    assert.equal(reads, 1);
    assert.deepEqual(errors, []);
    assert.deepEqual(sent.map(r => r.state), [undefined, 'working', 'idle']);
    assert.equal(sent[0].session_start_source, 'startup');
    assert.ok(sent.every(r => r[`agent_session_${kind}`] === value &&
      !(`agent_session_${kind === 'id' ? 'path' : 'id'}` in r)));
  });
}

test('reload never adopts another session or sends a conflicting state', async () => {
  const sent = [], errors = [];
  const out = reporter(async (method, params) => {
    if (method === 'pane.get') return { pane: { pane_id: params.pane_id, agent: 'pi',
      agent_session: { source: 'herdr:pi', agent: 'pi', kind: 'id', value: 'other' } } };
    sent.push(method);
  }, 'w1:p1', e => errors.push(e));
  out.bind(manager, 'reload'); out.report('working'); await flush();
  await out.dispose();
  assert.deepEqual(sent, []);
  assert.ok(errors.length);
});

test('new, resume and fork keep their replacement reason and do not inherit the old pane', async () => {
  for (const reason of ['new', 'resume', 'fork']) {
    const sent = [];
    const out = reporter(async (method, params) => { sent.push({ method, ...params }); }, 'w1:p1', assert.fail);
    out.bind(manager, reason); out.report('working'); await flush();
    await out.dispose();
    assert.deepEqual(sent.map(r => r.method), ['pane.report_agent_session', 'pane.report_agent']);
    assert.equal(sent[0].session_start_source, reason);
    assert.ok(sent.every(r => r.agent_session_path === sessionFile));
  }
});

const snapshot = (...runs) => ({ kind: 'pi-subagents.async-status-snapshot', version: 1, runs });
const job = (id, extra = {}) => ({ id, kind: 'subagent', label: 'worker', state: 'running', ...extra });

test('workflow steps are scoped to the workflow; skip host jobs and coordinator', () => {
  const workflow = id => job(id, { kind: 'workflow', children: [job('review', { kind: 'step', agent: 'reviewer' }), job('host', { kind: 'host-step' })] });
  const rows = project(snapshot(workflow('one'), workflow('two')));
  assert.deepEqual([...rows.keys()], ['["one","review"]', '["two","review"]']);
  assert.equal(project({ ...snapshot(), version: 2 }), undefined);
});

test('single self-step preserves key and strips arguments, raw task, paths and control characters', () => {
  const input = { kind: 'step', agent: 'worker', task: 'secret', sessionFile: 'secret', currentToolArgs: 'secret', progressText: 'a\x1b]52;b\u0007\nnext', activity: { toolCount: 5, currentTool: 'read' } };
  const rows = project(snapshot(job('one', { children: [job('first', input)] })));
  const row = rows.get('["one"]');
  assert.equal(row.tool, 'read'); assert.equal(row.tools, 5);
  assert.doesNotMatch(JSON.stringify(row), /secret/);
  const text = render({ ...row, startedAt: 1000 }, [row.progress, '\x1b[2J hi'], 65000, 50);
  assert.match(text, /1:04/); assert.doesNotMatch(text, /[\x1b\x07]/);
});

function bus() {
  const emitter = new EventEmitter();
  return {
    on(name, fn) { emitter.on(name, fn); return () => emitter.off(name, fn); },
    emit: emitter.emit.bind(emitter), names: () => emitter.eventNames(),
  };
}

test('RPC coalescing ignores stale response, honours completion, unsubscribes on reload', t => {
  const tick = clock(t), events = bus(), hooks = bus(), requests = [], views = [];
  const rpc = 'subagents:rpc:v1:';
  const off = events.on(rpc + 'request', req => requests.push(req));
  const jobs = observe({ events, on: hooks.on }, { replace: map => views.push(map) }, assert.fail);
  const reply = (i, data) => events.emit(rpc + 'reply:' + requests[i].requestId, { ...requests[i], success: true, data: { asyncSnapshot: data } });
  tick(60);
  events.emit('subagent:jobs-changed'); events.emit('subagent:async-started');
  reply(0, snapshot(job('old'))); tick(60);
  assert.equal(views.length, 0); assert.equal(requests.length, 2);
  reply(1, snapshot(job('new')));
  assert.equal(views.at(-1).get('["new"]').state, 'running');
  events.emit('subagent:async-complete', { runId: 'new', success: false });
  assert.equal(views.at(-1).get('["new"]').state, 'failed');
  tick(60); jobs.dispose(); off(); tick(5000);
  assert.deepEqual(events.names(), []); assert.deepEqual(hooks.names(), []);
});

test('new or forked parent in the same pane cannot consume the previous observer’s pending status', t => {
  const tick = clock(t), events = bus(), hooks = bus(), requests = [], views = [];
  const rpc = 'subagents:rpc:v1:';
  events.on(rpc + 'request', req => requests.push(req));
  for (const replacement of ['new', 'fork']) {
    let session = 'original';
    const host = { sessionManager: { getSessionId: () => session } };
    const watch = observe({ events, on: hooks.on }, { replace: rows => views.push(rows) }, assert.fail, host);
    tick(60);
    const req = requests.at(-1);
    session = replacement;
    events.emit(rpc + 'reply:' + req.requestId, { ...req, success: true, data: { asyncSnapshot: snapshot(job('prior')) } });
    events.emit('task:subagent:lifecycle', { id: 'late', mode: 'foreground', status: 'started' });
    events.emit('subagents:rpc:v1:ready');
    tick(60);
    watch.dispose();
  }
  assert.equal(views.length, 0);
  assert.equal(requests.length, 2);
});

test('foreground lifecycle tracks tool progress and success without task text', t => {
  clock(t);
  const events = bus(), hooks = bus();
  let rows;
  const watch = observe({ events, on: hooks.on }, { replace: v => { rows = v; } }, assert.fail);
  const emit = status => events.emit('task:subagent:lifecycle', { mode: 'foreground', id: 'a', agent: 'tester', status });
  emit('started');
  hooks.emit('tool_execution_update', { toolName: 'subagent', partialResult: { details: { runId: 'a', progress: [{ currentTool: 'grep', task: 'secret' }] } } });
  assert.equal(rows.get('fg:a').tool, 'grep');
  emit('completed'); assert.equal(rows.get('fg:a').state, 'complete');
  watch.dispose();
});

function poolFixture(t, options = {}) {
  const tick = clock(t), views = [];
  const pool = panePool(async (peers, signal, exit) => {
    const view = { peers, signal, exit, sent: [], closed: 0, pane: { pane_id: String(views.length) }, send(r) { this.sent.push(r); }, close() { this.closed++; } };
    views.push(view);
    return view;
  }, { limit: 2, closeMs: 100, ...options }, assert.fail);
  return { views, pool, tick, replace: states => pool.replace(new Map(Object.entries(states).map(([k, state]) => [k, frame(job(k, { state }))]))) };
}

const launching = { state: 'launching' };
const attached = { state: 'attached', workspaceId: 'w1', tabId: 'w1:t2', paneId: 'w1:p2', terminalId: 'term_ab' };

function tabFixture(t, options, warn = assert.fail) {
  const { pool, views, tick } = poolFixture(t, options);
  const events = bus(), hooks = bus(), rpc = 'subagents:rpc:v1:';
  let request;
  events.on(rpc + 'request', req => { request = req; });
  const watch = observe({ events, on: hooks.on }, pool, warn);
  t.after(() => { watch.dispose(); pool.dispose(); });
  function reply(data) {
    const req = request;
    request = undefined;
    events.emit(rpc + 'reply:' + req.requestId, { ...req, success: true, data: { asyncSnapshot: data } });
  }
  return { events, hooks, views, tick, reply };
}

function recoveryFixture(t, { viewers = true } = {}) {
  const tick = clock(t), events = bus(), hooks = bus(), warnings = [], requests = [], streams = [], reads = [], rows = [];
  const rpc = 'subagents:rpc:v1:';
  events.on(rpc + 'request', request => requests.push(request));
  const call = async (method, params) => {
    const read = Promise.withResolvers();
    reads.push({ method, params, ...read });
    return read.promise;
  };
  call.subscribe = (filters, callbacks) => {
    const stream = { ...callbacks, filters, stopped: false };
    streams.push(stream);
    return () => { stream.stopped = true; };
  };
  const host = { call, sessionManager: manager, workspaceId: 'w1', tabId: 'w1:t1', paneId: 'w1:p1', marker: () => '12:345' };
  const pool = viewers ? { replace: map => rows.push(...map.values()) } : undefined;
  const watch = observe({ events, on: hooks.on }, pool, msg => warnings.push(msg), host);
  t.after(() => watch.dispose());
  function reply(...jobs) {
    tick(60);
    const req = requests.at(-1);
    events.emit(rpc + 'reply:' + req.requestId, { ...req, success: true, data: { asyncSnapshot: snapshot(...jobs) } });
  }
  return { host, watch, events, warnings, requests, streams, reads, rows, tick, reply };
}

function hostSnapshot() {
  const pi = (suffix, value) => ({
    workspace_id: 'w1', tab_id: `w1:t${suffix}`, pane_id: `w1:p${suffix}`, revision: 5,
    terminal_id: suffix === 1 ? 'term_aa' : 'term_ab', agent: 'pi', agent_status: 'done',
    agent_session: { agent: 'pi', source: 'herdr:pi', kind: 'id', value },
  });
  const panes = [pi(1, 'current'), pi(2, 'original-child')];
  return { type: 'session_snapshot', snapshot: {
    protocol: 22, version: '0.9.5', workspaces: [{ workspace_id: 'w1' }],
    tabs: panes.map(({ workspace_id, tab_id }) => ({ workspace_id, tab_id })),
    panes, agents: [structuredClone(panes[0]), { ...structuredClone(panes[1]), name: 'pi-child' }],
  } };
}

test('an attached native Tab stays suppressed but reports uncertainty on a stale or replaced host identity', async t => {
  const { streams, reads, watch, rows, reply, warnings } = recoveryFixture(t);
  const native = job('native', { herdrTab: attached });
  reply(native);
  streams[0].ready();
  reply(native);
  reads.at(-1).resolve(hostSnapshot());
  await flush();
  assert.deepEqual(warnings, []);
  for (const [reason, change] of Object.entries({
    protocol: s => s.protocol++,
    workspace: s => s.workspaces.splice(0),
    tab: s => { s.tabs[1].workspace_id = 'moved'; },
    duplicate: s => s.agents.push(s.agents[1]),
    manager: s => s.agents.push({ ...s.agents[1], pane_id: 'w1:p3', terminal_id: 'term_cc', agent_session: null }),
    conflict: s => s.agents.push({ ...s.agents[1], pane_id: 'w1:p3', terminal_id: 'term_cc', name: 'pi-conflict' }),
    pane: s => { s.panes[1].pane_id = 'different'; },
    terminal: s => { for (const list of [s.agents, s.panes]) list[1].terminal_id = 'replaced'; },
    process: s => { for (const list of [s.agents, s.panes]) list[1].agent_session.value = 'private-replacement'; },
    parent: s => { for (const list of [s.agents, s.panes]) list[0].agent_session.value = 'fork'; },
    revision: s => { s.panes[1].revision--; },
  })) {
    const response = hostSnapshot();
    change(response.snapshot);
    watch.refresh(); reply(native);
    reads.at(-1).resolve(response);
    await flush();
    assert.match(warnings.pop() ?? '', /待核对/, reason);
  }
  assert.deepEqual(rows, []);
  assert.ok(reads.every(read => read.method === 'session.snapshot'));
});

test('a rejected host snapshot cannot pin a partial identity and poison the next sync', async t => {
  const { streams, reads, reply, warnings, watch } = recoveryFixture(t);
  const native = job('native', { herdrTab: attached });
  reply(native); streams[0].ready(); reply(native);
  const stale = hostSnapshot();
  stale.snapshot.panes[0].terminal_id = stale.snapshot.agents[0].terminal_id = 'stale-parent';
  stale.snapshot.agents.pop();
  reads[0].resolve(stale); await flush();
  assert.match(warnings.pop(), /待核对/);
  watch.refresh(); reply(native);
  reads[1].resolve(hostSnapshot()); await flush();
  assert.deepEqual(warnings, []);
});

test('disabling viewers still reconciles native Tabs missed during reload', async t => {
  const { streams, reads, reply, warnings } = recoveryFixture(t, { viewers: false });
  const native = job('native', { herdrTab: attached });
  reply(native, job('ordinary'));
  streams[0].ready(); reply(native);
  const changed = hostSnapshot();
  changed.snapshot.agents[1].terminal_id = 'replaced';
  reads[0].resolve(changed);
  await flush();
  assert.match(warnings.join(), /待核对/);
});

test('a replay from a different parent cannot reserve a Tab or end a local viewer', t => {
  const { events, streams, rows, reply } = recoveryFixture(t);
  events.emit('subagent:async-started', { id: 'a', sessionId: 'previous', herdrTab: attached });
  reply(job('a'));
  events.emit('subagent:async-complete', { runId: 'a', sessionId: 'previous', success: true });
  assert.equal(streams.length, 0);
  assert.deepEqual(rows.map(row => row.state), ['running']);
});

test('only relevant hints invalidate a pending host read; an obsolete occupant cannot become the new baseline', async t => {
  const { streams, reads, requests, rows, reply, warnings, tick } = recoveryFixture(t);
  const native = job('native', { herdrTab: attached });
  reply(native);
  const stream = streams[0];
  stream.ready(); reply(native);
  const moved = id => stream.event({ event: 'pane.moved', data: { previous_pane_id: id } });
  moved('w1:p9'); tick(60);
  assert.equal(requests.length, 2);
  moved(attached.paneId); moved(attached.paneId);
  const obsolete = hostSnapshot();
  obsolete.snapshot.panes[1].agent_session.value = obsolete.snapshot.agents[1].agent_session.value = 'obsolete';
  reads[0].resolve(obsolete);
  await flush();
  reply(native);
  reads[1].resolve(hostSnapshot());
  await flush();
  assert.equal(requests.length, 3);
  assert.deepEqual(warnings, []);
  assert.deepEqual(rows, []);
});

test('a Pi detection during launch finds a missed attachment via status, never by adopting the event pane', async t => {
  const { streams, reads, requests, reply, warnings, rows } = recoveryFixture(t);
  const native = job('native', { herdrTab: launching });
  reply(native); streams[0].ready(); reply(native);
  reads[0].resolve(hostSnapshot()); await flush();
  streams[0].event({ event: 'pane.agent_detected', data: { workspace_id: 'w1', pane_id: 'w1:p9', agent: 'pi' } });
  reply(job('native', { herdrTab: attached }));
  assert.equal(requests.length, 3);
  reads[1].resolve(hostSnapshot()); await flush();
  assert.deepEqual(warnings, []);
  assert.deepEqual(rows, []);
});

test('a foreground attachment supplied only at settlement is checked even without a background run', async t => {
  const { events, streams, reads, reply, warnings, rows } = recoveryFixture(t);
  const lifecycle = (status, herdrTab) => events.emit('task:subagent:lifecycle', { mode: 'foreground', id: 'fg', status, herdrTab });
  lifecycle('started', launching);
  streams[0].ready(); reply();
  reads[0].resolve(hostSnapshot()); await flush();
  lifecycle('completed', attached); reply();
  assert.equal(reads.length, 2);
  const changed = hostSnapshot();
  changed.snapshot.agents[1].name = null;
  reads[1].resolve(changed); await flush();
  assert.match(warnings.join(), /待核对/);
  assert.deepEqual(rows, []);
});

test('a full native snapshot dropping a run stops watching its old window without releasing its viewer reservation', async t => {
  const { streams, reads, reply, watch, rows } = recoveryFixture(t);
  const native = job('native', { herdrTab: attached });
  reply(native); streams[0].ready(); reply(native);
  reads[0].resolve(hostSnapshot()); await flush();
  watch.refresh(); reply();
  assert.equal(streams[0].stopped, true);
  watch.refresh(); reply(job('native'));
  assert.deepEqual(rows, []);
  assert.equal(reads.length, 1);
});

test('a different Herdr service at the same socket cannot inherit a subscription or its outstanding read', async t => {
  const { host, streams, reads, rows, reply, warnings, watch } = recoveryFixture(t);
  const native = job('native', { herdrTab: attached });
  reply(native);
  streams[0].ready(); reply(native);
  host.marker = () => '12:678';
  reads[0].resolve(hostSnapshot());
  await flush();
  assert.match(warnings.join(), /服务.*待核对/);
  streams[0].lost();
  watch.refresh(); reply(native);
  assert.equal(streams.length, 1);
  assert.equal(reads.length, 1);
  assert.deepEqual(rows, []);
});

test('a failed handshake waits for sync and a replay without placement does not lose the original Tab', async t => {
  const { streams, reads, reply, warnings, watch, rows, tick } = recoveryFixture(t);
  reply(job('native', { herdrTab: attached }));
  streams[0].lost(); tick(5000);
  assert.equal(streams.length, 1);
  assert.match(warnings.pop(), /待核对/);
  watch.refresh(); watch.refresh(); reply(job('native'));
  assert.equal(streams.length, 2);
  streams[1].ready(); reply(job('native'));
  reads[0].resolve(hostSnapshot());
  await flush();
  assert.deepEqual(warnings, []);
  assert.deepEqual(rows, []);
});

test('a replacement stream which closes immediately after ACK does not create a reconnect loop', t => {
  const { streams, watch, reply, tick } = recoveryFixture(t);
  const native = job('native', { herdrTab: attached });
  reply(native);
  streams[0].ready(); streams[0].lost();
  streams[1].ready(); streams[1].lost();
  reply(native); tick(5000);
  assert.equal(streams.length, 2);
  watch.refresh(); reply(native);
  assert.equal(streams.length, 3);
});

test('reload and repeated Herdr disconnects re-read native status and host snapshot without replaying work', async t => {
  const { watch, streams, requests, reads, rows, tick, reply, warnings } = recoveryFixture(t);
  const native = job('native', { herdrTab: attached });
  reply(native); // No async-started event survived reload.
  assert.equal(streams.length, 1);
  assert.ok(streams[0].filters.some(filter => filter.type === 'pane.moved'));
  for (let i = 0; i < 3; i++) {
    const stream = streams[i];
    stream.ready();
    reply(native);
    assert.equal(requests.length, i + 2);
    assert.deepEqual(reads.map(read => read.method), Array(i + 1).fill('session.snapshot'));
    if (i > 0) {
      reads[i].resolve(hostSnapshot());
      await flush();
    }
    if (i < 2) {
      stream.lost(); stream.lost();
      assert.equal(streams.length, i + 2);
    }
  }
  reads[0].resolve({ type: 'invalid' });
  await flush(); tick(5000);
  assert.equal(warnings.filter(msg => !msg.includes('连接中断')).length, 0);
  assert.deepEqual(requests.map(req => req.method), ['status', 'status', 'status', 'status']);
  assert.deepEqual(rows, []);
  watch.dispose();
  assert.equal(streams[2].stopped, true);
  streams[2].lost(); tick(5000);
  assert.equal(streams.length, 3);
  assert.equal(requests.length, 4);
});

test('foreground native Tab never opens a viewer, even on replay after completion', async t => {
  const { events, hooks, views } = tabFixture(t);
  const emit = (id, status, herdrTab) => events.emit('task:subagent:lifecycle', { mode: 'foreground', id, agent: 'worker', status, herdrTab });
  emit('native', 'started', launching);
  hooks.emit('tool_execution_update', { toolName: 'subagent', partialResult: { details: { runId: 'native', progress: [{ currentTool: 'read' }] } } });
  emit('native', 'completed', attached);
  emit('native', 'started');
  await flush();
  assert.equal(views.length, 0);
  emit('ordinary', 'started');
  await flush();
  assert.equal(views.length, 1);
  assert.equal(views[0].sent[0].agent, 'worker');
});

test('async-started reserves only its run while an older status request is in flight', async t => {
  const { events, views, tick, reply } = tabFixture(t);
  tick(60);
  events.emit('subagent:async-started', { id: 'a', mode: 'single', herdrTab: launching });
  reply(snapshot(job('a')));
  tick(60);
  reply(snapshot(job('a'), job('other', { kind: 'workflow', children: [job('a', { kind: 'step', agent: 'ordinary' })] })));
  await flush();
  assert.deepEqual(views.map(v => v.sent[0].agent), ['ordinary']);
});

test('reload learns native Tabs from status and ignores subsequent unmarked replay, not other runs', async t => {
  const { events, views, tick, reply } = tabFixture(t, { limit: 6 });
  tick(60);
  reply(snapshot(
    job('a', { herdrTab: launching }),
    job('b', { herdrTab: attached, children: [job('self', { kind: 'step' })] }),
    job('c', { agent: 'ordinary' }),
    job('d', { agent: 'unknown', herdrTab: { state: 'other' } }),
    job('e', { agent: 'incomplete', herdrTab: { state: 'attached' } }),
  ));
  await flush();
  events.emit('subagent:jobs-changed');
  tick(60);
  reply({ ...snapshot(job('a'), job('b')), omitted: { runs: 1 } });
  await flush();
  assert.deepEqual(views.map(v => v.sent[0].agent), ['ordinary', 'unknown', 'incomplete']);
});

test('a delayed status snapshot cannot reopen a viewer after a newer native placement', async t => {
  const warnings = [];
  const { events, views, tick, reply } = tabFixture(t, {}, message => warnings.push(message));
  tick(60);
  reply({ ...snapshot(job('native', { herdrTab: attached })), generatedAt: 200 });
  events.emit('subagents:rpc:v1:ready');
  tick(60);
  reply({ ...snapshot(job('obsolete')), generatedAt: 100 });
  await flush();
  assert.equal(views.length, 0);
  assert.match(warnings.join(), /待核对/);
  events.emit('subagent:jobs-changed');
  tick(60);
  reply({ ...snapshot(job('ordinary', { agent: 'fresh' })), generatedAt: 201 });
  await flush();
  assert.deepEqual(views.map(v => v.sent[0].agent), ['fresh']);
});

test('a native run with a nested child suppresses its self-step but not the child', async t => {
  const { views, tick, reply } = tabFixture(t);
  tick(60);
  reply(snapshot(job('parent', { herdrTab: attached, children: [
    job('self', { kind: 'step' }), job('child', { agent: 'ordinary child' }),
  ] })));
  await flush();
  assert.deepEqual(views.map(v => v.sent[0].agent), ['ordinary child']);
});

test('late native placement releases a waiting viewer slot even with a truncated status', async t => {
  const { events, views, tick, reply } = tabFixture(t, { limit: 1 });
  const siblings = [job('self', { kind: 'step' }), job('child', { agent: 'ordinary child' })];
  tick(60);
  reply(snapshot(job('first'), job('a', { children: siblings })));
  await flush();
  events.emit('subagent:async-started', { id: 'a', herdrTab: attached });
  tick(60);
  reply({ ...snapshot(job('first', { state: 'complete' })), omitted: { runs: 1 } });
  tick(100); views[0].exit(); await flush();
  assert.equal(views[1].sent[0].agent, 'ordinary child');
});

test('a step with its own run ID does not inherit the parent Tab', async t => {
  const { views, tick, reply } = tabFixture(t);
  tick(60);
  reply(snapshot(job('native', { herdrTab: launching, children: [
    job('step', { kind: 'step', runId: 'other', agent: 'ordinary' }),
  ] })));
  await flush();
  assert.deepEqual(views.map(v => v.sent[0].agent), ['ordinary']);
});

test('cap includes closing viewers; queue fills only on acknowledged exit', async t => {
  const { views, pool, tick, replace } = poolFixture(t);
  replace({ a: 'running', b: 'running', c: 'running', d: 'queued' }); await flush();
  assert.equal(views.length, 2); assert.equal(views[1].peers.length, 1);
  replace({ a: 'complete', b: 'running', c: 'running' }); tick(100); await flush();
  assert.equal(views[0].closed, 1); assert.equal(views.length, 2);
  views[0].exit(); await flush(); assert.equal(views.length, 3);
  views[1].exit(); replace({ b: 'running', c: 'running' }); await flush();
  assert.equal(views.length, 3, 'manual close should not reopen');
  pool.dispose(); pool.dispose(); assert.equal(views[2].closed, 1);
});

test('failure retention is optional and clear only closes pinned viewers', async t => {
  const { views, pool, tick, replace } = poolFixture(t, { keepFailed: true });
  replace({ a: 'running', b: 'running' }); await flush();
  replace({ a: 'failed', b: 'running' }); replace({ b: 'running' }); tick(200);
  assert.equal(views[0].closed, 0);
  pool.clearFailed(); assert.equal(views[0].closed, 1); assert.equal(views[1].closed, 0);
  pool.dispose();
});

test('shutdown during opening retires the late viewer exactly once', async t => {
  const { pool, views, replace } = poolFixture(t);
  replace({ a: 'running', b: 'running' }); pool.dispose(); await flush();
  assert.equal(views.length, 1); assert.equal(views[0].closed, 1); assert.ok(views[0].signal.aborted);
});

const identity = { pane: 'w1:p2', terminal: 't2', tab: 'tab', workspace: 'w1' };
const pane = { pane_id: 'w1:p2', terminal_id: 't2', tab_id: 'tab', workspace_id: 'w1', focused: false };
test('viewer refuses mismatched IDs, moves, replacement agents and lost foreground process', async () => {
  const mock = (p = pane, pid = 123) => async method => method === 'pane.get' ? { pane: p } : { process_info: { pane_id: p.pane_id, shell_pid: 34, foreground_processes: [{ pid }] } };
  assert.ok(await ownsPane(mock(), identity, pane.pane_id, 123));
  for (const patch of [{ tab_id: 'moved' }, { workspace_id: 'other' }, { agent: 'pi' }, { terminal_id: 'new' }]) {
    assert.equal(await ownsPane(mock({ ...pane, ...patch }), identity, pane.pane_id, 123), false);
  }
  assert.equal(await ownsPane(mock(), identity, pane.pane_id, 999), false);
  assert.equal(await ownsPane(mock(), identity, 'parent', 123), false);
});

test('Windows shell projection requires fresh, visible proof in the original terminal', async () => {
  let proof = '', last = '', reads = 0, switched = false, foreground = 34;
  const io = { platform: 'win32', writeProof: value => { last = proof; proof = value; } };
  const mock = async (method, params) => {
    assert.equal(params.pane_id, pane.pane_id);
    if (method === 'pane.get') return { pane: switched && reads ? { ...pane, terminal_id: 'taken-over' } : pane };
    if (method === 'pane.process_info') return { process_info: { pane_id: pane.pane_id,
      shell_pid: 34, foreground_processes: [{ pid: foreground }] } };
    assert.equal(method, 'pane.read');
    assert.equal(params.source, 'visible');
    reads++;
    return { read: { pane_id: pane.pane_id, workspace_id: pane.workspace_id, tab_id: pane.tab_id,
      text: `viewer\n${proof}\n` } };
  };
  assert.equal(await ownsPane(mock, identity, pane.pane_id, 123, io), true);
  assert.ok(proof.length >= 20);
  assert.equal(await ownsPane(mock, identity, pane.pane_id, 123, io), true);
  assert.notEqual(proof, last);
  for (const wrong of ['previous frame', 'extra output', 'wrong pane']) {
    const mismatch = async (...args) => {
      const result = await mock(...args);
      if (result.read) {
        if (wrong === 'previous frame') result.read.text = last;
        if (wrong === 'extra output') result.read.text += 'shell prompt';
        if (wrong === 'wrong pane') result.read.pane_id = 'other';
      }
      return result;
    };
    assert.equal(await ownsPane(mismatch, identity, pane.pane_id, 123, io), false);
  }
  reads = 0; switched = true;
  assert.equal(await ownsPane(mock, identity, pane.pane_id, 123, io), false);
  assert.ok(reads > 0);
  switched = false; reads = 0; foreground = 999;
  assert.equal(await ownsPane(mock, identity, pane.pane_id, 123, io), false);
  foreground = 34;
  assert.equal(await ownsPane(mock, identity, pane.pane_id, 123, { ...io, platform: 'linux' }), false);
  assert.equal(reads, 0);
});

test('split never sends keys to an existing or refocused pane, even on cancellation', async () => {
  const parent = { ...pane, pane_id: 'w1:p1', terminal_id: 't1' };
  for (const split of [parent, pane]) {
    const calls = [];
    async function mock(method, params) {
      calls.push(method);
      if (method === 'pane.get') return { pane: params.pane_id === parent.pane_id ? parent : { ...pane, focused: true } };
      if (method === 'pane.layout') return { layout: { panes: [{ pane_id: parent.pane_id, rect: { width: 160, height: 30 } }] } };
      if (method === 'pane.split') { assert.equal(params.focus, false); return { pane: split }; }
      assert.fail(method);
    }
    await assert.rejects(openPane(mock, parent.pane_id, [], new AbortController().signal, assert.fail, assert.fail), /未发送命令/);
    assert.equal(calls.includes('pane.send_input'), false); assert.equal(calls.includes('pane.close'), false);
  }
});
