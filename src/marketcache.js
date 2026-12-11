'use strict';

// On-disk cache in front of the roseutils market API.
//
// Every RoseLite install calls roseutils with the same owner-issued key, so each
// lookup a player makes lands on someone else's server. Market data moves slowly
// (daily history series, a snapshot that shifts over hours), so refetching it
// gains a player almost nothing. The rules, in order:
//   1. A fresh copy on disk is served with no request. Copies survive restarts.
//   2. A stale but recent copy (under 2x its TTL) is served at once and refreshed
//      behind it, so the next caller gets the new one.
//   3. Anything older, or nothing cached, is fetched; if that fails, whatever old
//      copy exists is served instead of an error.
//   4. A 429 stops ALL lookups until roseutils says to come back (Retry-After) or
//      the next UTC day, plus up to 30 min of spread so installs don't all return
//      at midnight. Persisted, so restarting the app doesn't retry.
//   5. Any other failure backs off that one key for errorBackoff.
//   6. A per-install daily budget caps lookups even if something ever loops.
//   7. Each copy's lifetime is jittered +-15% so installs don't refresh in step.
// Values are stored as the caller's fetch returns them (already normalized, so
// small): { ok, status, data }. Served stale copies carry stale: true.

const fs = require('fs');
const path = require('path');

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const VERSION = 1;

const strip = (r) => ({ ok: !!(r && r.ok), status: (r && Number.isInteger(r.status)) ? r.status : 0, data: r ? r.data ?? null : null });
// A definitive answer (data, or "this item has no market") is worth keeping.
// A network error, a 5xx or a refused key is not.
const keepable = (r) => !!r && (r.ok || r.status === 200 || r.status === 404);

function createMarketCache({
  file = null, dailyBudget = 400, maxEntries = 400, errorBackoff = 2 * MIN, saveDelay = 3000,
  now = Date.now, random = Math.random, log = () => {},
} = {}) {
  let state = { v: VERSION, entries: {}, day: '', used: 0, pausedUntil: 0 };
  if (file) {
    try {
      const loaded = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (loaded && loaded.v === VERSION && loaded.entries && typeof loaded.entries === 'object') state = { ...state, ...loaded };
    } catch { /* first run, or an unreadable file: start empty */ }
  }
  const inflight = new Map();   // key -> Promise of the request in flight
  const failedAt = new Map();   // key -> time of its last transient failure (memory only)
  let timer = null, dirty = false, budgetLoggedDay = '';

  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!dirty || !file) return;
    dirty = false;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, file);   // atomic swap: a crash mid-write never leaves half a file
    } catch (e) { log('cache save failed:', e.message); }
  }
  function save() {
    dirty = true;
    if (timer) return;
    timer = setTimeout(flush, saveDelay);
    if (timer.unref) timer.unref();
  }

  const utcDay = (t) => new Date(t).toISOString().slice(0, 10);
  function spend(cost) {
    const day = utcDay(now());
    if (state.day !== day) { state.day = day; state.used = 0; }
    if (state.used + cost > dailyBudget) {
      if (budgetLoggedDay !== day) { budgetLoggedDay = day; log(`daily budget of ${dailyBudget} market lookups used, serving cached data until tomorrow (UTC)`); }
      return false;
    }
    state.used += cost;
    save();
    return true;
  }
  function prune() {
    const keys = Object.keys(state.entries);
    if (keys.length <= maxEntries) return;
    keys.sort((a, b) => state.entries[b].at - state.entries[a].at);
    for (const k of keys.slice(maxEntries)) delete state.entries[k];
  }
  function pauseUntil(retryAfterMs) {
    const t = now();
    if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) return t + Math.min(retryAfterMs, DAY);
    return Math.floor(t / DAY) * DAY + DAY + Math.floor(random() * 30 * MIN);
  }

  function refresh(key, fetch) {
    const p = (async () => {
      let r;
      try { r = await fetch(); } catch { r = { ok: false, status: 0, data: null }; }
      if (r && r.status === 429) {
        state.pausedUntil = pauseUntil(r.retryAfterMs);
        save();
        log(`429 on ${key}${r.message ? ` (${r.message})` : ''}: no market lookups until ${new Date(state.pausedUntil).toISOString()}`);
      } else if (keepable(r)) {
        state.entries[key] = { at: now(), j: 0.85 + random() * 0.3, value: strip(r) };
        failedAt.delete(key);
        prune();
        save();
      } else {
        failedAt.set(key, now());
        log(`${key} -> ${(r && r.status) || 'network error'}${r && r.message ? ` (${r.message})` : ''}`);
      }
      return r;
    })();
    inflight.set(key, p);
    p.then(() => inflight.delete(key), () => inflight.delete(key));
    return p;
  }

  // get(key, { ttl, cost, fetch }) -> { ok, status, data, stale? }. Never rejects.
  async function get(key, { ttl, cost = 1, fetch }) {
    const t = now();
    const hit = state.entries[key];
    const age = hit ? t - hit.at : Infinity;
    if (hit && age < ttl * (hit.j || 1)) return hit.value;
    const stale = hit ? { ...hit.value, stale: true } : null;
    if (t < state.pausedUntil) return stale || { ok: false, status: 429, data: null };
    if (t - (failedAt.get(key) ?? -Infinity) < errorBackoff) return stale || { ok: false, status: 0, data: null };
    let p = inflight.get(key);
    if (!p) {
      if (!spend(cost)) return stale || { ok: false, status: 429, data: null };
      p = refresh(key, fetch);
    }
    if (stale && age < 2 * ttl) return stale;   // recent enough: show it now, the refresh lands for the next caller
    const r = await p;
    return keepable(r) ? strip(r) : (stale || strip(r));
  }

  return { get, flush, stats: () => ({ entries: Object.keys(state.entries).length, day: state.day, used: state.used, pausedUntil: state.pausedUntil }) };
}

module.exports = { createMarketCache };

// Self-check: node src/marketcache.js
if (require.main === module) {
  const assert = require('assert');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcache-'));
  const file = path.join(dir, 'market-cache.json');
  let clock = Date.UTC(2026, 11, 11, 9, 0, 0);
  const now = () => clock;
  const random = () => 0.5;                       // jitter factor exactly 1.0
  const HOUR = 60 * MIN;
  let calls = 0;
  const ok = (v) => async () => { calls++; return { ok: true, status: 200, data: { v } }; };
  const fail = (status, extra = {}) => async () => { calls++; return { ok: false, status, data: null, ...extra }; };
  const tick = () => new Promise((r) => setImmediate(r));
  const mk = (opts = {}) => createMarketCache({ file, now, random, saveDelay: 10, ...opts });

  (async () => {
    let c = mk();
    // 1. miss -> fetch; fresh -> no fetch
    assert.deepStrictEqual(await c.get('a', { ttl: HOUR, fetch: ok(1) }), { ok: true, status: 200, data: { v: 1 } });
    assert.strictEqual((await c.get('a', { ttl: HOUR, fetch: ok(2) })).data.v, 1);
    assert.strictEqual(calls, 1, 'fresh copy must not refetch');
    // 2. stale but recent -> served stale at once, refreshed behind it
    clock += 1.5 * HOUR;
    const s = await c.get('a', { ttl: HOUR, fetch: ok(2) });
    assert.strictEqual(s.data.v, 1); assert.strictEqual(s.stale, true);
    await tick();
    assert.strictEqual((await c.get('a', { ttl: HOUR, fetch: ok(3) })).data.v, 2, 'background refresh landed');
    assert.strictEqual(calls, 2);
    // 3. old copy -> waits for the fetch; on failure serves the old copy
    clock += 5 * HOUR;
    const f = await c.get('a', { ttl: HOUR, fetch: fail(503) });
    assert.strictEqual(f.data.v, 2); assert.strictEqual(f.stale, true);
    // 5. error backoff: same key not retried within errorBackoff
    await c.get('a', { ttl: HOUR, fetch: ok(9) });
    assert.strictEqual(calls, 3, 'backed off after a failure');
    clock += 3 * MIN;
    assert.strictEqual((await c.get('a', { ttl: HOUR, fetch: ok(4) })).data.v, 4, 'retried after backoff');
    // "no market for this item" (200, normalized empty) and 404 are cached
    assert.strictEqual((await c.get('empty', { ttl: HOUR, fetch: fail(200) })).ok, false);
    await c.get('empty', { ttl: HOUR, fetch: ok(1) });
    assert.strictEqual(calls, 5, 'empty answer cached');
    // in-flight dedupe
    calls = 0;
    let release;
    const slow = () => new Promise((r) => { calls++; release = () => r({ ok: true, status: 200, data: { v: 'x' } }); });
    const p1 = c.get('b', { ttl: HOUR, fetch: slow }), p2 = c.get('b', { ttl: HOUR, fetch: slow });
    await tick(); release();
    assert.strictEqual((await p1).data.v, 'x'); assert.strictEqual((await p2).data.v, 'x');
    assert.strictEqual(calls, 1, 'concurrent callers share one request');
    // 4. 429 pauses everything until next UTC midnight (+spread), stale still served
    clock += 2 * HOUR;
    calls = 0;
    const r429 = await c.get('a', { ttl: HOUR, fetch: fail(429, { message: 'Daily market lookup limit reached' }) });
    assert.strictEqual(r429.data.v, 4); assert.strictEqual(r429.stale, true);
    assert.strictEqual((await c.get('new', { ttl: HOUR, fetch: ok(1) })).status, 429, 'paused: no data, no request');
    assert.strictEqual(calls, 1);
    const paused = c.stats().pausedUntil;
    assert.strictEqual(paused, Date.UTC(2026, 11, 12) + 15 * MIN, 'next UTC day + spread');
    // persisted: a restart stays paused and keeps its copies
    c.flush();
    c = mk();
    assert.strictEqual(c.stats().pausedUntil, paused);
    assert.strictEqual((await c.get('a', { ttl: HOUR, fetch: ok(5) })).data.v, 4);
    assert.strictEqual(calls, 1, 'restart did not retry while paused');
    clock = paused + 1;
    assert.strictEqual((await c.get('new', { ttl: HOUR, fetch: ok(7) })).data.v, 7, 'resumes after the pause');
    // Retry-After wins over "next day"
    clock += 10 * HOUR;
    await c.get('ra', { ttl: HOUR, fetch: fail(429, { retryAfterMs: 90 * 1000 }) });
    assert.strictEqual(c.stats().pausedUntil, clock + 90 * 1000);
    clock += 2 * MIN;
    // 6. daily budget: a snapshot-sized cost that does not fit is refused, cached copy served
    c = mk({ dailyBudget: 50 });
    calls = 0;
    assert.strictEqual((await c.get('snap', { ttl: HOUR, cost: 45, fetch: ok('s1') })).data.v, 's1');
    clock += 3 * HOUR;
    const b = await c.get('snap', { ttl: HOUR, cost: 45, fetch: ok('s2') });
    assert.strictEqual(b.data.v, 's1'); assert.strictEqual(b.stale, true); assert.strictEqual(calls, 1, 'over budget: no request');
    assert.strictEqual((await c.get('x1', { ttl: HOUR, fetch: ok('i') })).data.v, 'i', 'small lookups still fit');
    clock = Date.UTC(2026, 11, 14, 1);   // new UTC day: budget resets
    assert.strictEqual((await c.get('snap', { ttl: HOUR, cost: 45, fetch: ok('s3') })).data.v, 's3');
    // prune keeps the newest maxEntries
    c = createMarketCache({ now, random, maxEntries: 3 });
    for (let i = 0; i < 5; i++) { clock += 1000; await c.get(`k${i}`, { ttl: HOUR, fetch: ok(i) }); }
    assert.strictEqual(c.stats().entries, 3);
    // a corrupt file starts empty instead of crashing
    fs.writeFileSync(file, '{not json');
    assert.strictEqual(mk().stats().entries, 0);
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('marketcache.js self-check OK');
  })().catch((e) => { console.error('marketcache.js self-check FAILED:', e.message); process.exit(1); });
}
