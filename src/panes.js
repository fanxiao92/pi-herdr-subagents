import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const script = fileURLToPath(new URL('./viewer.js', import.meta.url));
// Constant across cmd, PowerShell and POSIX shells. Never interpolate a path,
// run id, agent name, prompt or progress into terminal input.
const launch = `node --input-type=commonjs -e "import(require('node:url').pathToFileURL(process.env.PI_HERDR_VIEW).href)"`;

async function channel() {
  const token = randomUUID();
  const dir = process.platform === 'win32' ? undefined : await mkdtemp(join(tmpdir(), 'pih-'));
  const address = dir ? join(dir, 'view.sock') : `\\\\.\\pipe\\pi-herdr-${randomUUID()}`;
  const server = createServer();
  const sockets = new Set();
  const cleanup = () => {
    for (const socket of sockets) socket.destroy();
    server.close();
  };
  if (dir) server.once('close', () => { void rmdir(dir).catch(() => {}); });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(address, resolve);
    });
  } catch (error) { cleanup(); throw error; }
  return { token, address, server, sockets, cleanup };
}

// Validate the pane returned by the split, not the pane currently focused.
function sameTab(a, b) {
  return a?.workspace_id && a.workspace_id === b?.workspace_id && a.tab_id && a.tab_id === b.tab_id;
}

export async function openPane(call, parentId, peers, signal, onExit, warn) {
  const parent = (await call('pane.get', { pane_id: parentId })).pane;
  if (parent?.pane_id !== parentId || !parent.terminal_id) throw new Error('无法确认 Pi 窗口');
  const { layout } = await call('pane.layout', { pane_id: parentId });
  const anchor = [...peers].reverse().find(p => sameTab(p, parent) && layout?.panes?.some(v => v.pane_id === p.pane_id));
  const target = anchor ?? parent;
  const rect = layout?.panes?.find(v => v.pane_id === target.pane_id)?.rect;
  const direction = !anchor && rect?.width >= 120 ? 'right' : 'down';
  if (!rect || layout.zoomed || (direction === 'down' && rect.height < 16)) throw new Error('分屏空间不足或窗口已放大');
  signal.throwIfAborted();
  const ch = await channel();
  let pane, peer, timer, done = false;
  function end() {
    if (done) return;
    done = true;
    clearTimeout(timer);
    ch.cleanup();
    onExit();
  }
  try {
    signal.throwIfAborted();
    const result = await call('pane.split', {
      target_pane_id: target.pane_id, direction, focus: false, cwd: dirname(script),
      env: { PI_HERDR_VIEW: script, PI_HERDR_PIPE: ch.address, PI_HERDR_TOKEN: ch.token },
    });
    pane = result.pane;
    if (!sameTab(pane, parent) || !pane.pane_id || !pane.terminal_id || pane.focused || pane.agent ||
        pane.terminal_id === parent.terminal_id || layout.panes.some(v => v.pane_id === pane.pane_id)) {
      throw new Error('无法验证新分屏，未发送命令');
    }
    const current = (await call('pane.get', { pane_id: pane.pane_id })).pane;
    if (!sameTab(current, pane) || current.pane_id !== pane.pane_id || current.terminal_id !== pane.terminal_id || current.focused || current.agent) {
      throw new Error('新分屏已被接管，未发送命令');
    }
    const connected = new Promise(resolve => {
      timer = setTimeout(() => resolve(false), 10000);
      ch.server.on('connection', socket => {
        if (peer || ch.sockets.size >= 4) return socket.destroy();
        ch.sockets.add(socket);
        socket.on('error', () => socket.destroy());
        socket.once('close', () => {
          ch.sockets.delete(socket);
          if (peer === socket) end();
        });
        socket.setEncoding('utf8');
        let line = '';
        socket.on('data', chunk => {
          if (peer) return socket.destroy();
          line += chunk;
          if (line.length > 512) return socket.destroy();
          if (!line.includes('\n')) return;
          if (line !== `${ch.token} ${pane.pane_id}\n`) return socket.destroy();
          peer = socket;
          clearTimeout(timer);
          peer.write(JSON.stringify({ pane: pane.pane_id, terminal: pane.terminal_id, tab: pane.tab_id, workspace: pane.workspace_id }) + '\n');
          resolve(true);
        });
      });
    });
    // Even if the job ended during split, start the verified viewer so it can
    // retire itself. No parent-side pane.close, even on an ambiguous timeout.
    await call('pane.send_input', { pane_id: pane.pane_id, text: launch, keys: ['Enter'] });
    if (!(await connected) || done) throw new Error('观察器未连接，请检查新窗口中的 Node 命令');
    return {
      pane,
      send(row) {
        if (!done && peer.writableLength < 65536) peer.write(JSON.stringify({ row }) + '\n');
      },
      close() {
        if (done) return;
        peer.write('{"close":true}\n');
        timer = setTimeout(() => { warn('观察器未确认退出，请手动检查分屏'); end(); }, 8000);
      },
    };
  } catch (error) {
    done = true;
    clearTimeout(timer);
    ch.cleanup();
    throw error;
  }
}

export function panePool(open, { limit, keepFailed, closeMs }, warn) {
  const slots = new Map(), skipped = new Set();
  let rows = new Map(), opening = false, stopped = false;
  const live = r => r?.state === 'running';
  function retire(slot) {
    clearTimeout(slot.timer);
    if (slot.closing) return;
    slot.closing = true;
    slot.controller.abort();
    slot.view?.close();
  }
  function update(key, slot) {
    if (slot.closing) return;
    const row = rows.get(key);
    if (row && slot.view) {
      const fingerprint = JSON.stringify(row);
      if (slot.sent !== fingerprint) slot.view.send(row);
      slot.sent = fingerprint;
    }
    if (live(row)) return;
    if (keepFailed && ['failed', 'partial', 'rejected'].includes(row?.state)) slot.pinned = true;
    if (slot.pinned || slot.timer) return;
    slot.timer = setTimeout(() => retire(slot), closeMs);
  }
  async function fill() {
    if (opening || stopped || slots.size >= limit) return;
    const key = [...rows.keys()].find(k => live(rows.get(k)) && !slots.has(k) && !skipped.has(k));
    if (!key) return;
    const slot = { controller: new AbortController() };
    slots.set(key, slot);
    opening = true;
    const exited = () => {
      if (slots.get(key) !== slot) return;
      clearTimeout(slot.timer);
      slots.delete(key);
      if (live(rows.get(key))) skipped.add(key);
      void fill();
    };
    try {
      const peers = [...slots.values()].filter(s => s.view && !s.closing).map(s => s.view.pane);
      slot.view = await open(peers, slot.controller.signal, exited);
      if (slot.closing || stopped) slot.view.close();
      else update(key, slot);
    } catch (error) {
      if (!slot.closing && !stopped) warn(`分屏未启动：${error.message}`);
      exited();
    } finally { opening = false; void fill(); }
  }
  return {
    replace(next) {
      if (stopped) return;
      rows = next;
      for (const key of skipped) if (!rows.has(key)) skipped.delete(key);
      for (const [key, slot] of slots) update(key, slot);
      void fill();
    },
    clearFailed() { for (const slot of slots.values()) if (slot.pinned) retire(slot); },
    describe() { return `${slots.size}/${limit} 分屏 · ${[...rows.values()].filter(live).length} 运行中`; },
    dispose() { stopped = true; for (const slot of slots.values()) retire(slot); },
  };
}
