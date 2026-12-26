'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: nextTurn } = require('node:timers/promises');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../stealth-server'), 'utf8');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stealth-browser-sweep-'));
  const closes = [];
  const releases = [];
  const now = 120_000;
  const { contextPool, sweepIdleContexts, beginShutdown } = vm.runInNewContext(`
    ${source}
    ({ contextPool, sweepIdleContexts, beginShutdown: () => { shuttingDown = true; } });
  `, {
    module: {},
    require: (name) => name === 'patchright' ? {} : require(name),
    process: { env: { CONTEXTS_DIR: dir, CONTEXT_IDLE_TTL_MS: '30000' } },
    Date: { now: () => now },
    setInterval: () => ({}),
    setTimeout,
    clearTimeout,
  });
  t.after(() => {
    for (const release of releases) {
      release();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function add(domain, overrides = {}) {
    let release;
    const closed = new Promise((resolve) => {
      release = resolve;
    });
    releases.push(release);
    const entry = {
      context: {
        close() {
          closes.push(domain);
          return closed;
        },
      },
      busyCount: 0,
      lastUsedAt: 0,
      ...overrides,
    };
    contextPool.set(domain, entry);
    return { entry, release };
  }

  return { add, closes, now, sweepIdleContexts, beginShutdown };
}

test('idle sweep overlaps at most two closes across timer ticks', async (t) => {
  const { add, closes, sweepIdleContexts } = fixture(t);
  const a = add('a.example');
  const b = add('b.example');
  const c = add('c.example');
  const d = add('d.example');

  const sweep = sweepIdleContexts();
  await nextTurn();
  assert.deepEqual(closes, ['a.example', 'b.example']);

  const overlapping = sweepIdleContexts();
  await nextTurn();
  assert.deepEqual(closes, ['a.example', 'b.example']);
  b.release();
  await nextTurn();
  assert.deepEqual(closes, ['a.example', 'b.example', 'c.example']);
  c.release();
  await nextTurn();
  assert.deepEqual(closes, ['a.example', 'b.example', 'c.example', 'd.example']);
  a.release();
  d.release();
  await Promise.all([sweep, overlapping]);
});

test('idle sweep rechecks entries when a close slot opens', async (t) => {
  const { add, closes, now, sweepIdleContexts } = fixture(t);
  const a = add('a.example');
  const b = add('b.example');
  const fresh = add('fresh.example');
  const busy = add('busy.example');
  const launching = add('launching.example');
  add('replaced.example');
  const idle = add('idle.example');
  const sweep = sweepIdleContexts();
  await nextTurn();

  fresh.entry.lastUsedAt = now;
  busy.entry.busyCount += 1;
  launching.entry.launchPromise = Promise.resolve();
  add('replaced.example');
  a.release();
  await nextTurn();
  assert.deepEqual(closes, ['a.example', 'b.example', 'idle.example']);
  b.release();
  idle.release();
  await sweep;
});

test('idle sweep stops claiming entries at shutdown', async (t) => {
  const { add, closes, sweepIdleContexts, beginShutdown } = fixture(t);
  const a = add('a.example');
  const b = add('b.example');
  add('pending.example');
  const sweep = sweepIdleContexts();
  await nextTurn();

  beginShutdown();
  a.release();
  b.release();
  await sweep;
  await sweepIdleContexts();
  assert.deepEqual(closes, ['a.example', 'b.example']);
});

test('a failed idle close leaves the running sweep guarded until its other close finishes', async (t) => {
  const { add, closes, sweepIdleContexts } = fixture(t);
  const b = add('b.example');
  add('failing.example', {
    context: {
      close() {
        throw new Error('test close failure');
      },
    },
  });
  const sweep = sweepIdleContexts();
  await nextTurn();

  const later = add('later.example');
  const overlapping = sweepIdleContexts();
  overlapping.catch(() => {});
  await nextTurn();
  assert.deepEqual(closes, ['b.example']);
  b.release();
  await Promise.all([sweep, overlapping]);

  const nextSweep = sweepIdleContexts();
  await nextTurn();
  assert.deepEqual(closes, ['b.example', 'later.example']);
  later.release();
  await nextSweep;
});
