// A busy event is a balanced hold, not a job count. A label change releases
// and re-acquires it synchronously. Never publish idle between those events.
export function lifecycle(report, graceMs) {
  let parent = false, compacting = false, prompt = false, manual = false, busy = 0, blocked = 0;
  let ready = false, closed = false, last, timer;
  const desired = () => manual || prompt || blocked ? 'blocked' : parent || compacting || busy ? 'working' : 'idle';
  function update(force = false) {
    if (!ready || closed) return;
    const next = desired();
    if (next !== 'idle') {
      clearTimeout(timer);
      timer = undefined;
      if (force || last !== next) report(last = next);
      return;
    }
    if (timer || (!force && last === 'idle')) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!closed && desired() === 'idle') report(last = 'idle');
    }, graceMs);
    timer.unref?.();
  }
  return {
    start(active) { ready = true; parent = active; update(true); },
    parent(active) { parent = active; update(); },
    compact(active) { compacting = active; update(); },
    prompt(active) { prompt = active; update(); },
    // Not a balanced event: a late release from another source must not clear this hold.
    get manual() { return manual; },
    takeover() { manual = true; update(); },
    handback() { manual = false; update(); },
    hold(kind, active) {
      if (typeof active !== 'boolean' || closed) return;
      const delta = active ? 1 : -1;
      if (kind === 'busy') busy = Math.max(0, busy + delta);
      else if (kind === 'blocked') blocked = Math.max(0, blocked + delta);
      update();
    },
    sync() { update(true); },
    describe() { return `${desired()}${timer ? ' (缓冲中)' : ''} · busy ${busy} · blocked ${blocked + Number(prompt) + Number(manual)}`; },
    dispose() { closed = true; clearTimeout(timer); },
  };
}
