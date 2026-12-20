import { lstatSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

// Windows Herdr 0.9.5 reuses the pipe name across restarts. Its local
// PID:start marker is a continuity check, not proof of control rights.
export function serverMarker(socket, session) {
  const dir = dirname(socket);
  const named = basename(dirname(dir)) === 'sessions';
  if (!/^[A-Za-z]:[\\/]/.test(socket) || basename(socket) !== 'herdr.sock' ||
      (session && session !== 'default' ? !named || basename(dir) !== session : named)) return;
  try {
    const stat = lstatSync(socket);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64) return;
    const marker = readFileSync(socket, 'utf8');
    if (/^[1-9]\d{0,9}:[1-9]\d{0,24}$/.test(marker)) return marker;
  } catch { /* Missing or unreadable marker: do not follow a replacement server. */ }
}

function unique(list, key, value) {
  if (!Array.isArray(list) || typeof value !== 'string' || !value.trim()) return;
  const matches = list.filter(row => row?.[key] === value);
  if (matches.length === 1) return matches[0];
}

// Compare both indexes. A Pane ID survives an occupant change, and the same
// terminal or Pi session claimed twice is not a unique observation.
function occupant(snapshot, { workspaceId, tabId, paneId, terminalId }, prior) {
  if (!unique(snapshot.workspaces, 'workspace_id', workspaceId) ||
      unique(snapshot.tabs, 'tab_id', tabId)?.workspace_id !== workspaceId) return;
  const pane = unique(snapshot.panes, 'pane_id', paneId);
  const agent = unique(snapshot.agents, 'pane_id', paneId);
  const ref = pane?.agent_session;
  if (!agent || !ref || !['id', 'path'].includes(ref.kind) || typeof ref.value !== 'string' || !ref.value.trim()) return;
  // Native children are started with an agent name; the parent may be unnamed.
  if ((terminalId || agent.name) && unique(snapshot.agents, 'name', agent.name) !== agent) return;
  const same = row => row?.agent_session?.kind === ref.kind && row.agent_session.value === ref.value;
  for (const [list, row] of [[snapshot.panes, pane], [snapshot.agents, agent]]) {
    if (row.agent !== 'pi' || row.workspace_id !== workspaceId || row.tab_id !== tabId ||
        unique(list, 'terminal_id', terminalId ?? pane.terminal_id) !== row ||
        !same(row) || row.agent_session.agent !== 'pi' || row.agent_session.source !== 'herdr:pi' ||
        list.filter(same).length !== 1 || !Number.isSafeInteger(row.revision) || row.revision < 0) return;
  }
  if (prior && (prior.terminal !== pane.terminal_id || prior.kind !== ref.kind || prior.value !== ref.value ||
      prior.name !== agent.name || prior.revision > pane.revision || prior.agentRevision > agent.revision)) return;
  return { terminal: pane.terminal_id, kind: ref.kind, value: ref.value, name: agent.name,
    revision: pane.revision, agentRevision: agent.revision };
}

// A Herdr event invalidates the view; it never settles a run. Reuse the
// observer's coalesced status query, including immediately after each ACK.
export function watchTabs(host, current, refresh, warn) {
  const { call, sessionManager } = host;
  const runs = new Map();
  const marker = host.marker();
  let stream, parent, generation = 0, suspended = false;
  function sameServer() {
    if (marker && host.marker() === marker) return true;
    stream?.stop();
    stream = undefined;
    warn('无法确认原 Herdr 服务，窗口待核对');
    return false;
  }
  function verify(result) {
    const snapshot = result?.snapshot;
    if (result?.type !== 'session_snapshot' || snapshot?.version !== '0.9.5' || snapshot.protocol !== 22) return false;
    const pi = occupant(snapshot, host, parent);
    if (!pi || pi.value !== (pi.kind === 'id' ? sessionManager.getSessionId() : sessionManager.getSessionFile())) return false;
    const children = new Map();
    for (const run of runs.values()) {
      if (!run.tab) continue;
      const tab = run.tab;
      if (tab.workspaceId !== host.workspaceId || tab.tabId === host.tabId || children.has(tab.paneId)) return false;
      const child = occupant(snapshot, tab, run.child);
      if (!child) return false;
      children.set(tab.paneId, { run, child });
    }
    parent = pi;
    for (const { run, child } of children.values()) run.child = child;
    return true;
  }
  function subscribe(replacement = false) {
    if (!current() || stream || suspended || !sameServer()) return;
    const next = stream = { replacement };
    const filters = ['pane.closed', 'pane.moved', 'pane.exited', 'pane.agent_detected', 'pane.updated'].map(type => ({ type }));
    next.stop = call.subscribe(filters, {
      ready() {
        if (stream !== next || !current()) return;
        next.ready = true;
        refresh();
      },
      event({ event, data }) {
        if (stream !== next || !next.ready) return;
        const id = data.previous_pane_id ?? data.pane_id ?? data.pane?.pane_id;
        const detected = event === 'pane.agent_detected' && data.agent === 'pi' && data.workspace_id === host.workspaceId;
        if (id && (id === host.paneId || [...runs.values()].some(run => run.tab ? run.tab.paneId === id : detected))) refresh();
      },
      lost() {
        if (stream !== next || !current()) return;
        stream = undefined;
        warn('Herdr 事件连接中断，原生窗口待核对；可用 /herdr-subagents sync 重新同步');
        // A replacement must survive reconciliation before it can trigger
        // another reconnect. Otherwise wait for a native hint or manual sync.
        if (next.ready && !next.replacement) subscribe(true);
        else suspended = true;
      },
    });
  }
  return {
    track(id, tab, foreground = false) {
      if (!tab || !current()) return;
      if (!runs.has(id)) runs.set(id, {});
      const run = runs.get(id);
      if (tab.state === 'attached') {
        const { workspaceId, tabId, paneId, terminalId } = tab;
        // An attached foreground window may first appear at settlement and
        // is never superseded by the background-only status projection.
        if (foreground && !run.foreground) {
          run.foreground = true;
          if (stream?.ready) refresh();
        }
        run.tab ??= { workspaceId, tabId, paneId, terminalId };
        if (Object.keys(run.tab).some(key => run.tab[key] !== tab[key])) {
          warn('同一运行的 Herdr 窗口记录冲突，待核对');
        }
      }
      subscribe();
    },
    invalidate() { generation++; suspended = false; },
    async check(seen) {
      if (seen) for (const [id, run] of runs) if (!run.foreground && !seen.has(id)) runs.delete(id);
      if (!runs.size) {
        stream?.stop();
        stream = undefined;
        return;
      }
      if (!stream) subscribe();
      if (!stream?.ready || !sameServer()) return;
      const observed = stream, revision = generation;
      const fresh = () => observed === stream && revision === generation && current();
      try {
        const result = await call('session.snapshot', {});
        if (!fresh() || !sameServer()) return;
        if (verify(result)) observed.replacement = false;
        else warn('无法确认原生 Herdr 窗口身份，待核对');
      } catch {
        if (fresh()) warn('无法读取 Herdr 快照，原生窗口待核对');
      }
    },
    dispose() {
      stream?.stop();
      stream = undefined;
    },
  };
}
