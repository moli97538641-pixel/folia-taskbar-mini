'use strict';
// The clock runs in the Node main process, not in the throttled renderer.
function createSleepState({ idle = 60000, wakeTimeout = 8000 } = {}) {
  let locked = false, request = null, lease = false, idleSince = null, sequence = 0;
  function tick({ now, hidden, foreground, enabled, paused, stale }) {
    if (request && now >= request.until) {
      request = null;
      if (lease) { lease = false; idleSince = null; return 'restore'; }
    }
    if (request) return null;
    if (lease && (!enabled || !hidden)) { lease = false; idleSince = null; return 'restore'; }
    if (locked) return null; // No heartbeat, clock tick or policy update unlocks this latch.
    if (foreground || !hidden || !enabled || !paused) { idleSince = null; return null; }
    if (idleSince === null) idleSince = now;
    if (stale || now - idleSince >= idle) {
      locked = true; idleSince = null;
      if (lease) { lease = false; return 'restore'; }
      return 'lock';
    }
    return null;
  }
  function begin(now, background) {
    if (!locked || request) return null;
    request = { id: `${now}-${++sequence}`, until: now + wakeTimeout };
    lease = background;
    idleSince = null;
    return request.id;
  }
  function acknowledge(id, now, paused) {
    if (!request || request.id !== id || now >= request.until) return false;
    request = null; locked = false;
    idleSince = paused ? now : null;
    return true;
  }
  function activity(now) { if (!locked && !request) idleSince = now; }
  function forceLock() { if (locked || request) return false; locked = true; idleSince = null; return true; }
  function cancel() { request = null; lease = false; idleSince = null; }
  return { tick, begin, acknowledge, activity, forceLock, cancel, get locked() { return locked; }, get request() { return request; }, get lease() { return lease; } };
}
module.exports = { createSleepState };
