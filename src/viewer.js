import { randomBytes } from 'node:crypto';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { client } from './herdr.js';

// Never take a close target from a message. This process can only retire its
// own pane, while it is still running in the original foreground terminal.
const terminal = {
  platform: process.platform,
  writeProof(mark) {
    if (!process.stdout.isTTY || !process.stdin.isTTY) throw new Error('not a terminal');
    return new Promise((resolve, reject) => {
      process.stdout.write(`\r\n${mark}`, error => error ? reject(error) : resolve());
    });
  },
};

export async function ownsPane(call, expected, paneId, pid, io = terminal) {
  if (!paneId || !expected?.terminal || !expected.tab || !expected.workspace || expected.pane !== paneId) return false;
  const params = { pane_id: paneId };
  const matches = p => p?.pane_id === paneId && p.tab_id === expected.tab && p.workspace_id === expected.workspace;
  async function sameTerminal() {
    const { pane } = await call('pane.get', params);
    return matches(pane) && pane.terminal_id === expected.terminal && !pane.agent;
  }
  if (!await sameTerminal()) return false;
  const { process_info: info } = await call('pane.process_info', params);
  const foreground = info?.foreground_processes;
  if (info?.pane_id !== paneId || info.shell_pid === pid || !Array.isArray(foreground)) return false;
  if (foreground.some(p => p.pid === pid)) return true;

  // Herdr 0.9 on Windows reports the shell for non-agent children. A shell
  // alone isn't evidence: prove that THIS viewer can still paint the pane.
  const shellOnly = p => p?.pane_id === paneId && Number.isSafeInteger(p.shell_pid) && p.shell_pid > 0 &&
    p.foreground_processes?.length === 1 && p.foreground_processes[0].pid === p.shell_pid;
  if (io.platform !== 'win32' || !shellOnly(info)) return false;
  const mark = `phs:${randomBytes(15).toString('base64url')}`;
  await io.writeProof(mark);
  // The terminal renderer can lag the successful stdout write by a few frames.
  for (const wait of [0, 35, 85, 160]) {
    if (wait) await delay(wait);
    const { read } = await call('pane.read', { ...params, source: 'visible', strip_ansi: true });
    if (!matches(read) || read.truncated || typeof read.text !== 'string') return false;
    const screen = read.text.trimEnd();
    if (!screen.includes(mark)) continue;
    if (screen.split(/\r?\n/).at(-1).trim() !== mark) return false;
    const latest = (await call('pane.process_info', params)).process_info;
    return shellOnly(latest) && latest.shell_pid === info.shell_pid && await sameTerminal();
  }
  return false;
}

const clean = s => typeof s === 'string' ? s.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 500) : '';
const states = { running: '执行中', complete: '已完成', failed: '失败', partial: '部分完成', stopped: '已停止', paused: '暂停', rejected: '被拒绝', queued: '排队中' };
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : '–';

export function render(row, history, now, width) {
  const elapsed = Math.floor(Math.max(0, now - row.startedAt) / 1000);
  const time = Number.isSafeInteger(elapsed) ? `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}` : '–';
  const status = Object.hasOwn(states, row.state) ? states[row.state] : '等待进度';
  const lines = [
    `Pi  /  ${clean(row.agent) || '子任务'}`,
    `${status}   ${time}   轮次 ${number(row.turns)}   工具 ${number(row.tools)}`,
    '─'.repeat(Math.max(1, Math.min(80, width - 1))),
    clean(row.tool) ? `工具  ${clean(row.tool)}` : '等待下一步…',
    ...history.slice(-4).map(line => `› ${clean(line)}`),
    '', '只读  ·  关闭此窗口不会停止子任务',
  ];
  return lines.join('\n');
}

function start(env) {
  const paneId = env.HERDR_PANE_ID;
  const call = client(env.HERDR_SOCKET_PATH);
  const socket = createConnection(env.PI_HERDR_PIPE);
  let identity, row = {}, history = [], line = '', exiting = false, endedAt;
  const paint = () => {
    if (!exiting) process.stdout.write('\x1b[H\x1b[2J' + render(row, history, endedAt ?? Date.now(), process.stdout.columns ?? 60));
  };
  const clock = setInterval(paint, 1000);
  const deadline = setTimeout(() => void quit(), 12000);
  async function quit() {
    if (exiting) return;
    exiting = true;
    clearInterval(clock);
    clearTimeout(deadline);
    process.stdout.write('\x1b[?25h\n');
    try {
      if (await ownsPane(call, identity, paneId, process.pid)) {
        await call('pane.close', { pane_id: paneId });
        return;
      }
      console.info('无法确认窗口归属，已退出观察器，保留分屏。');
    } catch { console.info('Herdr 连接已断开或窗口已关闭。'); }
    finally { socket.destroy(); }
  }
  socket.setEncoding('utf8');
  socket.once('connect', () => {
    socket.write(`${env.PI_HERDR_TOKEN} ${paneId}\n`);
    process.stdout.write('\x1b[?25l');
  });
  socket.on('data', chunk => {
    line += chunk;
    if (line.length > 128 * 1024) return void quit();
    while (!exiting && line.includes('\n')) {
      const end = line.indexOf('\n');
      let msg;
      try { msg = JSON.parse(line.slice(0, end)); } catch { return void quit(); }
      line = line.slice(end + 1);
      if (!identity) {
        if (msg?.pane !== paneId || !msg.terminal || !msg.tab || !msg.workspace) return void quit();
        identity = msg;
        clearTimeout(deadline);
      } else if (msg?.close === true) return void quit();
      else if (msg?.row) {
        row = msg.row;
        if (row.state !== 'running') endedAt ??= Date.now();
        const progress = clean(row.progress);
        if (progress && progress !== history.at(-1)) history = [...history.slice(-3), progress];
        paint();
      }
    }
  });
  socket.once('error', quit);
  socket.once('close', quit);
  process.once('SIGINT', quit);
}

if (process.env.HERDR_ENV === '1' && process.env.HERDR_PANE_ID && process.env.HERDR_SOCKET_PATH &&
    process.env.PI_HERDR_PIPE && process.env.PI_HERDR_TOKEN && process.env.PI_HERDR_VIEW) start(process.env);
