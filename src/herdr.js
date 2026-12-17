import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { isAbsolute } from 'node:path';

export function endpoint(name, platform = process.platform) {
  const prefix = '\\\\.\\pipe\\';
  return platform === 'win32' && !name.startsWith(prefix) ? prefix + name : name;
}

// One JSON line per connection. Never retry a split or keyboard input: a lost
// reply does not mean the server failed to perform the operation.
export function client(name, timeout = 3000) {
  const address = endpoint(name);
  return (method, params) => new Promise((resolve, reject) => {
    const id = `pi-view:${randomUUID()}`;
    const socket = createConnection(address);
    let response = '';
    let done = false;
    const timer = setTimeout(() => finish('timeout'), timeout);
    function finish(error, result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(new Error(`${method}: ${error}`));
      else resolve(result);
    }
    socket.setEncoding('utf8');
    socket.once('error', () => finish('socket error'));
    socket.once('close', () => finish('no reply'));
    socket.once('connect', () => socket.write(JSON.stringify({ id, method, params }) + '\n'));
    socket.on('data', chunk => {
      response += chunk;
      if (response.length > 256 * 1024) return finish('oversized reply');
      const end = response.indexOf('\n');
      if (end < 0) return;
      try {
        const reply = JSON.parse(response.slice(0, end));
        if (reply.id !== id || reply.error || !reply.result) return finish('request rejected');
        finish(null, reply.result);
      } catch { finish('invalid reply'); }
    });
  });
}

// Coalesce superseded reports, keep session and state sequence numbers ordered.
export function reporter(call, pane, warn) {
  let seq = Date.now() * 1000;
  let session, state, previous, pending, sending, stopped = false;
  function push() {
    pending = { session, state };
    if (!sending) sending = drain();
  }
  async function drain() {
    while (pending && !stopped) {
      const next = pending;
      pending = undefined;
      const base = { source: 'herdr:pi', agent: 'pi', pane_id: pane, ...next.session.ref };
      if (next.session !== previous && Object.keys(next.session.ref).length) {
        try {
          await call('pane.report_agent_session', { ...base, seq: ++seq, session_start_source: next.session.reason });
          previous = next.session;
        } catch { warn('Herdr 会话上报失败'); }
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
      const ref = file && isAbsolute(file) ? { agent_session_path: file } : id ? { agent_session_id: id } : {};
      if (session && JSON.stringify(session.ref) === JSON.stringify(ref)) return;
      session = { ref, reason };
      push();
    },
    report(value) { state = value; push(); },
    async dispose() { stopped = true; pending = undefined; await sending; },
  };
}
