import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import * as modules from 'node:module';
import { join } from 'node:path';

// The package has no test dependencies. Supply only the Pi host API, not a runner
// or a bridge implementation. Real Herdr enforcement needs the Windows live check.
const windows = { skip: process.platform !== 'win32' || !modules.registerHooks };
async function open(t, { report = false, limit = '0', bridge = true, reason = 'startup' } = {}) {
  const agent = join(process.cwd(), randomUUID());
  const run = randomUUID();
  const env = {
    HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2', HERDR_SOCKET_PATH: randomUUID(),
    PI_SUBAGENTS_HERDR_BRIDGE: bridge ? '1' : '', PI_SUBAGENTS_HERDR_RUN_ID: run,
    PI_SUBAGENTS_HERDR_RUNTIME_DIR: join(agent, 'pi-subagents', 'herdr-runs', run),
    PI_SUBAGENT_CHILD: '', PI_SUBAGENT_RUNNER_PID: '', PI_HERDR_VIEW: '',
    PI_HERDR_STATUS: '0', PI_HERDR_MAX_PANES: limit, PI_CODING_AGENT_DIR: agent,
  };
  const requests = [];
  if (report) {
    env.PI_HERDR_STATUS = '1';
    const server = createServer(socket => {
      let line = '';
      socket.setEncoding('utf8');
      socket.on('data', chunk => {
        line += chunk;
        if (!line.includes('\n')) return;
        const request = JSON.parse(line);
        requests.push(request);
        socket.end(JSON.stringify({ id: request.id, result: { type: 'ok' } }) + '\n');
      });
    });
    server.listen(`\\\\.\\pipe\\${env.HERDR_SOCKET_PATH}`);
    await once(server, 'listening');
    t.after(() => server.close());
  }
  const previous = process.env;
  const hook = modules.registerHooks({
    resolve(name, ctx, next) {
      if (name !== '@earendil-works/pi-coding-agent') return next(name, ctx);
      return { shortCircuit: true, url: 'data:text/javascript,export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR' };
    },
  });
  let extension;
  try { extension = (await import('../src/index.js')).default; } finally { hook.deregister(); }
  const handlers = new Map(), commands = new Map(), events = new EventEmitter(), notifications = [];
  const pi = {
    events: {
      on(name, fn) { events.on(name, fn); return () => events.off(name, fn); },
      emit: events.emit.bind(events),
    },
    on(name, fn) { handlers.set(name, fn); },
    registerCommand(name, command) { commands.set(name, command); },
  };
  const session = randomUUID();
  const ctx = {
    mode: 'tui', isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => session, getSessionFile: () => undefined },
    ui: { notify: message => notifications.push(message), getEditorText: () => '' },
  };
  const emit = (type, data) => handlers.get(type)?.({ type, ...data }, ctx);
  t.after(() => emit('session_shutdown'));
  try {
    process.env = env;
    extension(pi);
    await emit('session_start', { reason });
  } finally { process.env = previous; }
  return {
    events, emit, ctx, requests,
    async command(args) {
      notifications.length = 0;
      await commands.get('herdr-subagents').handler(args, ctx);
      return notifications.at(-1);
    },
    async input(source) { return (await emit('input', { source, text: 'fixture' }))?.action ?? 'continue'; },
  };
}

// Stand in only for the external pi-subagents event contract. The real runner
// must separately prove that the result reaches the parent exactly once.
function native(host, reply) {
  host.events.on('pi-subagents:herdr-control:v1', request => {
    if (request.sessionId !== host.ctx.sessionManager.getSessionId()) return;
    request.respond(Promise.resolve(reply(request.action)));
  });
}

const held = { ok: true, state: 'manual', runId: 'job-1', requestId: 'req-1' };
const returned = { ...held, state: 'automatic' };

test('parent status shows only its current native run/request pairs, never control from a viewer hint', windows, async t => {
  const parent = await open(t, { bridge: false });
  let first = { ...held, paneId: 'w1:pA', requestState: 'accepted' };
  native(parent, action => action === 'status' && { ok: true, runs: [first,
    { runId: 'job-2', requestId: 'req-2', paneId: 'w1:p3', state: 'automatic', requestState: 'settled' },
  ] });
  parent.events.emit('subagent:async-started', { id: 'unrelated', herdrTab: { state: 'attached' } });
  const label = await parent.command('status');
  assert.match(label, /w1:pA.*job-1.*req-1.*人工接管.*accepted/);
  assert.match(label, /w1:p3.*job-2.*req-2.*已交还.*settled/);
  assert.doesNotMatch(label, /unrelated/);
  first = { ...first, requestId: 'req-3', requestState: 'submitted' };
  const newer = await parent.command('');
  assert.match(newer, /job-1.*req-3.*submitted/);
  assert.doesNotMatch(newer, /req-1/);
  assert.equal(await parent.input('extension'), 'continue');
});

test('an older status query cannot replace the parent’s latest request with a historical result', windows, async t => {
  const parent = await open(t, { bridge: false });
  const old = Promise.withResolvers();
  const view = requestId => ({ ok: true, runs: [{ ...held, paneId: 'w1:p2', requestId, requestState: 'accepted' }] });
  let next = old.promise;
  native(parent, () => next);
  const reading = parent.command('status');
  next = view('latest');
  assert.match(await parent.command('status'), /latest/);
  old.resolve(view('historical'));
  assert.match(await reading, /latest/);
});

test('explicit takeover reaches the native child and only verified handback allows automatic input again', windows, async t => {
  const child = await open(t);
  let manual = false;
  native(child, action => {
    if (action === 'takeover') manual = true;
    if (action === 'handback') manual = false;
    return manual ? held : returned;
  });
  assert.match(await child.command('takeover'), /原生已确认.*job-1.*req-1/);
  assert.equal(await child.input('extension'), 'handled');
  assert.match(await child.command('handback'), /已交还.*job-1.*req-1/);
  assert.equal(await child.input('extension'), 'continue');
});

test('a new interactive input during handback invalidates even a late native success', windows, async t => {
  const child = await open(t);
  const sent = Promise.withResolvers(), reply = Promise.withResolvers();
  native(child, action => {
    if (action !== 'handback') return held;
    sent.resolve();
    return reply.promise;
  });
  await child.input('interactive');
  const returning = child.command('handback');
  await sent.promise;
  assert.equal(await child.input('interactive'), 'continue');
  reply.resolve(returned);
  assert.match(await returning, /未交还.*变化/);
  assert.equal(await child.input('extension'), 'handled');
  assert.match(await child.command('status'), /旧结果不可验收/);
});

test('a native changed refusal for racing input allows a later explicit handback of the new request only', windows, async t => {
  const child = await open(t);
  const latest = { ...held, requestId: 'req-2' };
  let current = held;
  native(child, async action => {
    if (action === 'status') return current;
    if (current === latest) return { ...latest, state: 'automatic' };
    await child.input('interactive');
    current = latest;
    return { ...latest, ok: false, reason: 'changed' };
  });
  await child.input('interactive');
  assert.match(await child.command('handback'), /未交还.*变化/);
  assert.equal(await child.input('extension'), 'handled');
  assert.match(await child.command('handback'), /已交还.*req-2/);
});

test('session or queue changes during the status read prevent the handback request', windows, async t => {
  for (const change of [ctx => { ctx.sessionManager.getSessionId = () => 'different'; },
    ctx => { ctx.hasPendingMessages = () => true; }, ctx => { ctx.ui.getEditorText = () => 'draft'; }]) {
    const child = await open(t);
    let released = false;
    native(child, action => {
      if (action === 'status') { change(child.ctx); return held; }
      released = true;
      return returned;
    });
    await child.input('interactive');
    assert.match(await child.command('handback'), /未交还.*(子会话|待处理输入|草稿)/);
    assert.equal(released, false);
    assert.equal(await child.input('extension'), 'handled');
  }
});

test('a concurrent handback cannot submit or release the same request twice', windows, async t => {
  const child = await open(t);
  const sent = Promise.withResolvers(), reply = Promise.withResolvers();
  native(child, action => {
    if (action === 'status') return held;
    if (action !== 'handback') return { ok: false };
    if (sent.done) return returned;
    sent.done = true;
    sent.resolve();
    return reply.promise;
  });
  await child.input('interactive');
  const first = child.command('handback');
  await sent.promise;
  assert.match(await child.command('handback'), /交还.*核验中/);
  assert.equal(await child.input('extension'), 'handled');
  reply.resolve(returned);
  assert.match(await first, /已交还/);
  assert.match(await child.command('handback'), /没有人工接管/);
  assert.equal(await child.input('extension'), 'continue');
});

test('conflicting native owners or a non-protocol status reply cannot authorize handback', windows, async t => {
  for (const conflict of [true, false]) {
    const child = await open(t);
    if (conflict) native(child, () => ({ ok: false, reason: 'session' }));
    child.events.on('pi-subagents:herdr-control:v1', ({ action, respond }) => {
      const answer = action === 'status' ? held : returned;
      respond(conflict ? Promise.resolve(answer) : answer);
    });
    await child.input('interactive');
    assert.match(await child.command('handback'), /未交还/);
    assert.equal(await child.input('extension'), 'handled');
  }
});

test('an uncertain takeover stays protected without a second mutation', windows, async t => {
  const child = await open(t);
  let submissions = 0;
  native(child, action => {
    if (action === 'status') return held;
    if (++submissions > 1) return action === 'takeover' ? held : returned;
    return Promise.reject(new Error('private transport details'));
  });
  assert.match(await child.command('takeover'), /原生未确认/);
  assert.match(await child.command('takeover'), /待核.*不会重发/);
  assert.match(await child.command('handback'), /未交还/);
  assert.equal(submissions, 1);
  assert.equal(await child.input('extension'), 'handled');
});

test('unknown delivery or an unmatched handback reply is never retried', windows, async t => {
  for (const answer of [
    () => ({ ...held, ok: false, reason: 'delivery-unknown' }),
    () => Promise.reject(new Error('private transport details')),
    () => ({ ...returned, runId: 'other' }), () => ({ ...returned, requestId: 'old' }),
  ]) {
    const child = await open(t);
    let submissions = 0;
    native(child, action => action === 'status' ? held : ++submissions === 1 ? answer() : returned);
    await child.input('interactive');
    await child.command('handback');
    assert.match(await child.command('handback'), /未交还.*待核.*不.*重发/);
    assert.equal(submissions, 1);
    assert.equal(await child.input('extension'), 'handled');
  }
});

test('a known hold cannot be handed back under another run or the pre-input request', windows, async t => {
  const child = await open(t);
  let current = held;
  native(child, action => action === 'handback' ? { ...current, state: 'automatic' } : current);
  await child.command('takeover');
  current = { ...held, runId: 'foreign' };
  assert.match(await child.command('handback'), /未交还.*归属/);
  await child.input('interactive');
  current = held;
  assert.match(await child.command('handback'), /未交还.*轮次/);
  assert.equal(await child.input('extension'), 'handled');
  current = { ...held, requestId: 'new-request' };
  assert.match(await child.command('handback'), /已交还.*new-request/);
});

test('native queue, receipt, result and identity refusals explain the hold until a verified handback', windows, async t => {
  const child = await open(t);
  let reason;
  native(child, action => action === 'status' ? held : reason ? { ...held, ok: false, reason } : returned);
  await child.input('interactive');
  for (const [code, detail] of [['queue', '队列'], ['result', '结果'], ['receipt', '回执'], ['identity', '身份']]) {
    reason = code;
    assert.match(await child.command('handback'), new RegExp(`未交还.*${detail}`));
    assert.equal(await child.input('extension'), 'handled');
  }
  reason = undefined;
  assert.match(await child.command('handback'), /已交还/);
  assert.equal(await child.input('extension'), 'continue');
});

test('explicit takeover blocks a late extension prompt in this child only', windows, async t => {
  const child = await open(t), sibling = await open(t);
  assert.equal(await child.input('extension'), 'continue');
  await child.command('takeover');
  assert.equal(await child.input('extension'), 'handled');
  assert.equal(await sibling.input('extension'), 'continue');
});

test('direct input invalidates the previous result even if completion and clear arrive late', windows, async t => {
  const child = await open(t);
  assert.equal(await child.input('interactive'), 'continue');
  child.events.emit('subagent:async-complete', { id: 'old', success: true });
  await child.emit('agent_settled');
  await child.command('clear');
  assert.match(await child.command('status'), /人工接管.*旧结果不可验收/);
  assert.equal(await child.input('extension'), 'handled');
  assert.equal(await child.input('interactive'), 'continue');
});

test('late hold releases and UI prompt closures cannot lift a human hold', windows, async t => {
  const child = await open(t, { report: true });
  await child.command('takeover');
  child.events.emit('herdr:blocked', { active: false });
  await child.emit('ui_prompt_end');
  await child.emit('agent_settled');
  assert.match(await child.command('sync'), /^blocked/);
});

test('repeated handback after a new input refuses old settlement without a new native result', windows, async t => {
  const child = await open(t);
  await child.command('takeover');
  await child.input('interactive');
  await child.emit('agent_settled');
  for (let i = 0; i < 2; i++) {
    assert.match(await child.command('handback'), /未交还.*追加输入.*最新.*结果/);
    assert.equal(await child.input('extension'), 'handled');
  }
});

test('handback checks current activity, pending messages and unsent work each time', windows, async t => {
  const child = await open(t);
  await child.command('takeover');
  child.ctx.isIdle = () => false;
  assert.match(await child.command('handback'), /未交还.*执行中/);
  child.ctx.isIdle = () => true;
  child.ctx.hasPendingMessages = () => true;
  assert.match(await child.command('handback'), /未交还.*待处理输入/);
  child.ctx.hasPendingMessages = () => false;
  child.ctx.ui.getEditorText = () => 'unsent';
  assert.match(await child.command('handback'), /未交还.*草稿/);
  child.ctx.ui.getEditorText = () => '';
  assert.match(await child.command('handback'), /未交还.*原生.*队列/);
  assert.equal(await child.input('extension'), 'handled');
});

test('native session rejection is visible even if the local session still looks current', windows, async t => {
  const child = await open(t);
  native(child, () => ({ ok: false, state: 'unknown', reason: 'session' }));
  await child.input('interactive');
  assert.match(await child.command('handback'), /未交还.*原生.*子会话/);
  assert.equal(await child.input('extension'), 'handled');
});

test('a different Pi in the same pane cannot hand back another child session', windows, async t => {
  const child = await open(t);
  await child.command('takeover');
  child.ctx.sessionManager.getSessionId = () => 'other';
  assert.match(await child.command('handback'), /未交还.*子会话/);
  assert.equal(await child.input('extension'), 'handled');
});

test('only the Windows parent observes native Tabs, even with viewer panes disabled', windows, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = { id: 'job', herdrTab: {
    state: 'attached', workspaceId: 'w1', tabId: 'w1:t3', paneId: 'w1:p3', terminalId: 'term_a',
  } };
  async function probe(options) {
    const host = await open(t, options);
    const methods = [];
    host.events.on('subagents:rpc:v1:request', request => {
      methods.push(request.method);
      host.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, { ...request, success: true, data: {
        asyncSnapshot: { kind: 'pi-subagents.async-status-snapshot', version: 1, runs: [] },
      } });
    });
    t.mock.timers.tick(100);
    // EventEmitter.emit also tells the fixture if the host subscribed to placement hints.
    const subscribed = host.events.emit('subagent:async-started', run);
    assert.match(await host.command('sync'), /分屏关闭/);
    t.mock.timers.tick(100);
    return { methods, subscribed };
  }
  assert.deepEqual(await probe({ bridge: false, reason: 'reload' }), { methods: ['status', 'status'], subscribed: true });
  for (const options of [{ limit: '2' }, { limit: '0', reason: 'reload' }]) {
    assert.deepEqual(await probe(options), { methods: [], subscribed: false });
  }
});

test('a managed child does not run the parent viewer or retire a Tab on a delayed clear', windows, async t => {
  const child = await open(t, { report: true, limit: '2' });
  await child.input('interactive');
  child.events.emit('subagent:async-complete', { id: 'old', success: true });
  assert.match(await child.command('clear'), /^blocked.*分屏关闭/);
  await child.emit('session_shutdown');
  assert.ok(child.requests.every(({ method }) => ['pane.report_agent_session', 'pane.report_agent', 'pane.report_metadata'].includes(method)));
});

test('only a managed child offers takeover; seeing an attached Tab cannot confer control', windows, async t => {
  const parent = await open(t, { bridge: false, limit: '2' });
  parent.events.emit('task:subagent:lifecycle', {
    mode: 'foreground', id: 'job', status: 'started',
    herdrTab: { state: 'attached', workspaceId: 'w1', tabId: 'w1:t1', paneId: 'w1:p2', terminalId: 'term_a' },
  });
  assert.doesNotMatch(await parent.command('?'), /takeover/);
  assert.match(await parent.command('takeover'), /仅在.*子 Tab/);
  await parent.input('interactive');
  assert.equal(await parent.input('extension'), 'continue');
  const child = await open(t);
  assert.match(await child.command('?'), /takeover.*handback/);
  assert.match(await child.command('takeover'), /无法安全交还/);
});

test('reload, resume and fork cannot implicitly hand a native Tab back to automation', windows, async t => {
  for (const reason of ['reload', 'resume', 'new', 'fork']) {
    const child = await open(t, { reason });
    assert.equal(await child.input('extension'), 'handled');
    assert.match(await child.command('status'), /归属待核/);
    assert.match(await child.command('handback'), /未交还.*子会话/);
  }
});
