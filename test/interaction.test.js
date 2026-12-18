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

test('a different Pi in the same pane cannot hand back another child session', windows, async t => {
  const child = await open(t);
  await child.command('takeover');
  child.ctx.sessionManager.getSessionId = () => 'other';
  assert.match(await child.command('handback'), /未交还.*子会话/);
  assert.equal(await child.input('extension'), 'handled');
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
