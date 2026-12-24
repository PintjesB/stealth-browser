'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

process.env.CONTEXTS_DIR = path.join(os.tmpdir(), 'stealth-browser-unit-tests');

const {
  clampTimeout,
  domainOf,
  normalizeActions,
  normalizeDomain,
  normalizeScrapeUrl,
  normalizeSelector,
  parseBody,
  removeStaleProfileLocks,
  safeErrorMessage,
  scrapeDeadlineMs,
  settlesWithin,
} = require('../stealth-server');

test('normalizeDomain canonicalizes hostnames', () => {
  assert.equal(normalizeDomain(' WWW.Example.COM '), 'example.com');
});

test('normalizeDomain rejects malformed domains', () => {
  assert.throws(() => normalizeDomain('bad..example.com'), /invalid domain/);
  assert.throws(() => normalizeDomain(''), /invalid domain/);
});

test('domainOf extracts normalized host and tolerates invalid input', () => {
  assert.equal(domainOf('https://www.Example.com/path'), 'example.com');
  assert.equal(domainOf('not a url'), 'unknown');
});

test('parseBody accepts empty and object JSON bodies', () => {
  assert.deepEqual(parseBody([]), {});
  assert.deepEqual(parseBody([Buffer.from('{"url":"https://example.com"}')]), {
    url: 'https://example.com',
  });
});

test('parseBody rejects non-object JSON', () => {
  assert.throws(() => parseBody([Buffer.from('[]')]), /JSON object/);
});

test('clampTimeout applies defaults and bounds', () => {
  assert.equal(clampTimeout('invalid'), 30000);
  assert.equal(clampTimeout(1), 1000);
  assert.equal(clampTimeout(5000.4), 5000);
  assert.equal(clampTimeout(999999), 120000);
});

test('normalizeSelector trims and validates selectors', () => {
  assert.equal(normalizeSelector('  #login  '), '#login');
  assert.throws(() => normalizeSelector(''), /required/);
  assert.throws(() => normalizeSelector('x'.repeat(301)), /too long/);
});

test('normalizeActions normalizes supported actions', () => {
  assert.deepEqual(
    normalizeActions([
      { type: 'wait', ms: 250 },
      { type: 'click', selector: ' #go ', timeout: 200 },
      { type: 'type', selector: '#name', value: 42 },
      { type: 'scroll' },
    ]),
    [
      { type: 'wait', ms: 1000 },
      { type: 'click', selector: '#go', timeout: 1000 },
      { type: 'type', selector: '#name', value: '42' },
      { type: 'scroll' },
    ],
  );
});

test('normalizeActions bounds work and rejects unsupported types', () => {
  const actions = Array.from({ length: 30 }, () => ({ type: 'scroll' }));
  assert.equal(normalizeActions(actions).length, 25);
  assert.throws(() => normalizeActions([{ type: 'execute_script' }]), /unsupported action/);
  assert.throws(() => normalizeActions(null), /must be an array/);
});

test('normalizeScrapeUrl accepts only HTTP(S)', () => {
  assert.equal(normalizeScrapeUrl('https://example.com/a'), 'https://example.com/a');
  assert.throws(() => normalizeScrapeUrl('file:///etc/passwd'), /http or https/);
  assert.throws(() => normalizeScrapeUrl('not a url'), /invalid url/);
});

const LOCKS = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stealth-browser-locks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('removeStaleProfileLocks removes dangling locks and keeps profile data', (t) => {
  const dir = tempDir(t);
  for (const domain of ['a.example', 'b.example', 'clean.example']) {
    fs.mkdirSync(path.join(dir, domain, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(dir, domain, 'Default', 'Cookies'), 'keep');
  }
  for (const domain of ['a.example', 'b.example']) {
    for (const name of LOCKS) {
      fs.symlinkSync('oldhost-123', path.join(dir, domain, name));
    }
  }

  assert.equal(removeStaleProfileLocks(dir), 2);
  for (const domain of ['a.example', 'b.example', 'clean.example']) {
    assert.deepEqual(fs.readdirSync(path.join(dir, domain)), ['Default']);
    assert.equal(fs.readFileSync(path.join(dir, domain, 'Default', 'Cookies'), 'utf8'), 'keep');
  }
  assert.equal(removeStaleProfileLocks(dir), 0);
});

test('removeStaleProfileLocks never follows links', (t) => {
  const dir = tempDir(t);
  const outside = tempDir(t);
  fs.writeFileSync(path.join(outside, 'SingletonLock'), 'keep');
  fs.symlinkSync(outside, path.join(dir, 'linked.example'));
  fs.mkdirSync(path.join(dir, 'a.example'));
  fs.symlinkSync(path.join(outside, 'SingletonLock'), path.join(dir, 'a.example', 'SingletonLock'));

  assert.equal(removeStaleProfileLocks(dir), 1);
  assert.equal(fs.readFileSync(path.join(outside, 'SingletonLock'), 'utf8'), 'keep');
});

test('removeStaleProfileLocks logs a failure and continues with other profiles', (t) => {
  const dir = tempDir(t);
  const logged = t.mock.method(console, 'error', () => {});
  // A directory cannot be unlinked, even by root.
  fs.mkdirSync(path.join(dir, 'a.example', 'SingletonLock'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'b.example'));
  fs.symlinkSync('oldhost-123', path.join(dir, 'b.example', 'SingletonLock'));

  assert.equal(removeStaleProfileLocks(dir), 1);
  assert.equal(logged.mock.callCount(), 1);
  assert.match(logged.mock.calls[0].arguments[0], /a\.example/);
});

test('removeStaleProfileLocks accepts a missing or empty directory', (t) => {
  const dir = tempDir(t);
  const logged = t.mock.method(console, 'error', () => {});
  assert.equal(removeStaleProfileLocks(dir), 0);
  assert.equal(removeStaleProfileLocks(path.join(dir, 'missing')), 0);
  assert.equal(logged.mock.callCount(), 0);
});

test('safeErrorMessage drops URL details, selectors and call logs', () => {
  assert.equal(
    safeErrorMessage(new Error(
      'page.goto: net::ERR_ABORTED at https://user:pw@example.com:8443/a\'b?token=secret#x\nCall log:\n  - secret',
    )),
    'page.goto: net::ERR_ABORTED at https://example.com:8443',
  );
  assert.equal(
    safeErrorMessage(new Error('page.fill: Unexpected token while parsing css selector "secret["')),
    'page.fill: Unexpected token while parsing css selector [redacted]',
  );
});

test('safeErrorMessage keeps the Chrome output of launch failures', () => {
  assert.equal(
    safeErrorMessage(new Error(
      'browserType.launchPersistentContext: closed\nBrowser logs:\n\n<launching> /chrome --flag\n[err] profile in use',
    )),
    'browserType.launchPersistentContext: closed | Browser logs: | <launching> | [err] profile in use',
  );
});

test('settlesWithin reports whether a promise settled in time', async () => {
  assert.equal(await settlesWithin(Promise.resolve(), 1000), true);
  assert.equal(await settlesWithin(Promise.reject(new Error('x')), 1000), true);
  assert.equal(await settlesWithin(new Promise(() => {}), 10), false);
});

test('scrapeDeadlineMs allows for the page load and every action', () => {
  const base = scrapeDeadlineMs(30000, []);
  assert.ok(base > 30000);
  assert.equal(scrapeDeadlineMs(30000, [
    { type: 'wait', ms: 2000 },
    { type: 'click', selector: 'a', timeout: 5000 },
    { type: 'type', selector: 'a', value: 'x' },
    { type: 'scroll' },
  ]), base + 37000);
});
