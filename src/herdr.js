import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { isAbsolute } from 'node:path';

export function endpoint(name, platform = process.platform) {
  const prefix = '\\\\.\\pipe\\';
  return platform === 'win32' && !name.startsWith(prefix) ? prefix + name : name;
}

// One request per connection. Never retry a split or keyboard input: a lost
// reply does not mean the server failed to perform the operation.
export function client(name, timeout = 3000) {
  const address = endpoint(name);
  function connect(method, params, resolve, reject, onEvent) {
    const id = `pi-view:${randomUUID()}`;
    const socket = createConnection(address);
    let response = '';
    let done = false, streaming = false;
    const timer = setTimeout(() => finish('timeout'), timeout);
    function stop() {
      done = true;
      clearTimeout(timer);
      socket.destroy();
    }
    function finish(error, result) {
      if (done) return;
      stop();
      if (error) reject(new Error(`${method}: ${error}`));
      else resolve(result);
    }
    socket.setEncoding('utf8');
    socket.once('error', () => finish('socket error'));
    socket.once('close', () => finish('no reply'));
    socket.once('connect', () => socket.write(JSON.stringify({ id, method, params }) + '\n'));
    socket.on('data', chunk => {
      response += chunk;
      while (!done) {
        const end = response.indexOf('\n');
        if ((end < 0 ? response.length : end) > 256 * 1024) return finish('oversized reply');
        if (end < 0) return;
        let reply;
        try { reply = JSON.parse(response.slice(0, end)); }
        catch { return finish('invalid reply'); }
        response = response.slice(end + 1);
        if (streaming) {
          if (reply?.error || !reply?.event || !reply.data) return finish('invalid event');
          onEvent(reply);
          continue;
        }
        if (reply?.id !== id || reply.error || !reply.result) return finish('request rejected');
        if (!onEvent) return finish(null, reply.result);
        if (reply.result.type !== 'subscription_started') return finish('invalid acknowledgement');
        clearTimeout(timer);
        streaming = true;
        resolve();
      }
    });
    return stop;
  }
  const call = (method, params) => new Promise((resolve, reject) => connect(method, params, resolve, reject));
  call.subscribe = (subscriptions, { ready, event, lost }) =>
    connect('events.subscribe', { subscriptions }, ready, lost, event);
  return call;
}

// Herdr compares session references by kind AND value. In particular the v8
// Windows hook anchored by ID even when Pi also had a session file.
async function reloadRef(call, pane, { file, id, ref }) {
  const { pane: current } = await call('pane.get', { pane_id: pane });
  if (current?.pane_id !== pane || current.agent !== 'pi') return;
  const anchor = current.agent_session;
  if (!anchor) return ref;
  if (anchor.agent !== 'pi' || anchor.source !== 'herdr:pi') return;
  if (anchor.kind === 'id' && id && anchor.value === id) return { agent_session_id: id };
  if (anchor.kind === 'path' && file && anchor.value === file) return { agent_session_path: file };
}

// Coalesce superseded reports, keep session and state sequence numbers ordered.
export function reporter(call, pane, warn) {
  let seq = Date.now() * 1000;
  let session, state, previous, pending, sending, stopped = false;
  function push() {
    pending = { session, state };
    if (!sending) sending = Promise.resolve().then(drain);
  }
  async function drain() {
    while (pending && !stopped) {
      const next = pending;
      pending = undefined;
      const binding = next.session;
      if (binding !== previous && binding.reason === 'reload') {
        let ref;
        try { ref = await reloadRef(call, pane, binding); }
        catch { warn('无法读取 Herdr 窗口，请用 /herdr-subagents sync 重新同步'); continue; }
        if (stopped || binding !== session) continue;
        if (!ref) {
          warn('Herdr 窗口与当前 Pi 会话不匹配，已跳过状态上报');
          continue;
        }
        binding.ref = ref;
      }
      const base = { source: 'herdr:pi', agent: 'pi', pane_id: pane, ...binding.ref };
      if (binding !== previous && Object.keys(binding.ref).length) {
        // Herdr 0.9 does not recognize "reload" for recovery. Re-announce
        // the verified identity as startup, never as a session replacement.
        const source = binding.reason === 'reload' ? 'startup' : binding.reason;
        try {
          await call('pane.report_agent_session', { ...base, seq: ++seq, session_start_source: source });
          previous = binding;
        } catch { warn('Herdr 会话上报失败，请用 /herdr-subagents sync 重新同步'); continue; }
      }
      if (stopped || pending || !next.state) continue;
      try {
        await call('pane.report_agent', { ...base, state: next.state, seq: ++seq });
      } catch { warn('Herdr 状态上报失败，请用 /herdr-subagents sync 重新同步'); }
    }
    sending = undefined;
  }
  return {
    bind(manager, reason) {
      const file = manager.getSessionFile();
      const id = manager.getSessionId();
      // agent_start may race pane.get or see a file created after session_start.
      // Keep the chosen reference for the lifetime of this Pi session.
      if (session && (id ? session.id === id : session.file === file)) return;
      const ref = file && isAbsolute(file) ? { agent_session_path: file } : id ? { agent_session_id: id } : {};
      session = { file, id, ref, reason };
      push();
    },
    report(value) { state = value; push(); },
    async dispose() { stopped = true; pending = undefined; await sending; },
  };
}
