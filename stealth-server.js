const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { chromium } = require('patchright');

const HOST = String(process.env.HOST || '0.0.0.0').trim() || '0.0.0.0';
const PORT = Number.isFinite(Number(process.env.PORT))
  ? Math.max(1, Math.min(65535, Math.round(Number(process.env.PORT))))
  : 7332;
const HOME_DIR = String(process.env.HOME || os.homedir() || '/home/nonroot').trim() || '/home/nonroot';
const CONTEXTS_DIR = String(process.env.CONTEXTS_DIR || path.join(HOME_DIR, '.stealth-browser', 'browser-contexts')).trim();
const BROWSER_CHANNEL = String(process.env.BROWSER_CHANNEL || 'chrome').trim() || 'chrome';
const BROWSER_LOCALE = String(process.env.BROWSER_LOCALE || 'en-US').trim() || 'en-US';
const BROWSER_TIMEZONE = String(process.env.BROWSER_TIMEZONE || 'UTC').trim() || 'UTC';
const ENABLE_NO_SANDBOX = process.env.PATCHRIGHT_NO_SANDBOX === '1';
const WARMUP_ON_START = process.env.BROWSER_WARMUP_ON_START === '1';
const MAX_BODY_BYTES = 256 * 1024;
const MAX_ACTIONS = 25;
const MAX_TIMEOUT_MS = 120000;
const DEFAULT_TIMEOUT_MS = 30000;
const DOMAIN_RE = /^(?=.{1,253}$)(?!-)[a-z0-9.-]+(?<!-)$/i;
const CONTEXT_IDLE_TTL_MS = Number.isFinite(Number(process.env.CONTEXT_IDLE_TTL_MS))
  ? Math.max(30_000, Math.round(Number(process.env.CONTEXT_IDLE_TTL_MS)))
  : 10 * 60 * 1000;
const CONTEXT_SWEEP_INTERVAL_MS = Number.isFinite(Number(process.env.CONTEXT_SWEEP_INTERVAL_MS))
  ? Math.max(10_000, Math.round(Number(process.env.CONTEXT_SWEEP_INTERVAL_MS)))
  : 60_000;

const LAUNCH_TIMEOUT_MS = 60_000;
const CLOSE_TIMEOUT_MS = 5000;
// Extra time a scrape gets on top of its own timeouts before Chrome counts as frozen.
const SCRAPE_GRACE_MS = 15_000;
const MAX_FAILING_DOMAINS = 100;
const PROFILE_LOCK_FILES = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];

const contextPool = new Map();
const closingDomains = new Map();
const failingDomains = new Map();
let shuttingDown = false;
let idleSweepRunning = false;
const startupState = {
  warmupAttempted: false,
  warmupSucceeded: false,
  warmupError: null,
};

fs.mkdirSync(CONTEXTS_DIR, { recursive: true });

function requestError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function normalizeDomain(domain) {
  const normalized = String(domain || '').trim().toLowerCase().replace(/^www\./, '');
  if (!normalized || !DOMAIN_RE.test(normalized) || normalized.includes('..')) {
    throw requestError('invalid domain');
  }
  return normalized;
}

function domainOf(url) {
  try {
    return normalizeDomain(new URL(url).hostname);
  } catch {
    return 'unknown';
  }
}

// Chrome leaves these behind when it is killed. SingletonLock names the old
// container's hostname, so a recreated container cannot open the profile.
// Only safe before this process launches Chrome, with one server per directory.
function removeStaleProfileLocks(contextsDir = CONTEXTS_DIR) {
  let entries;
  try {
    entries = fs.readdirSync(contextsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error(`could not check profiles for stale locks: ${error.message}`);
    }
    return 0;
  }

  let cleaned = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    let removed = false;
    for (const name of PROFILE_LOCK_FILES) {
      try {
        // These are usually dangling symlinks; unlink removes the link itself.
        fs.unlinkSync(path.join(contextsDir, entry.name, name));
        removed = true;
      } catch (error) {
        if (error.code !== 'ENOENT') {
          console.error(`could not remove stale lock: ${error.message}`);
        }
      }
    }
    if (removed) {
      cleaned += 1;
    }
  }
  return cleaned;
}

async function launchContext(domain) {
  const dir = path.join(CONTEXTS_DIR, domain);
  fs.mkdirSync(dir, { recursive: true });

  return chromium.launchPersistentContext(dir, {
    channel: BROWSER_CHANNEL,
    headless: true,
    timeout: LAUNCH_TIMEOUT_MS,
    viewport: null,
    locale: BROWSER_LOCALE,
    timezoneId: BROWSER_TIMEZONE,
    args: ENABLE_NO_SANDBOX ? ['--no-sandbox'] : [],
    // shutdown() closes the contexts. Patchright's own handlers would close them
    // a second time, which it treats as a force kill that leaves locks behind.
    handleSIGTERM: false,
    handleSIGINT: false,
  });
}

async function getContextEntry(domain) {
  // Two browsers cannot share a profile, so let the old one finish closing.
  while (closingDomains.has(domain)) {
    await closingDomains.get(domain);
  }
  if (shuttingDown) {
    throw requestError('server is shutting down', 503);
  }

  let entry = contextPool.get(domain);
  if (!entry) {
    entry = {
      domain,
      context: null,
      launchPromise: null,
      busyCount: 0,
      lastUsedAt: Date.now(),
      closing: false,
    };
    contextPool.set(domain, entry);
  }

  entry.lastUsedAt = Date.now();
  if (entry.context) {
    return entry;
  }

  if (!entry.launchPromise) {
    entry.launchPromise = launchContext(domain)
      .then((context) => {
        if (entry.closing) {
          return context.close().catch(() => {}).then(() => null);
        }
        entry.context = context;
        entry.lastUsedAt = Date.now();
        context.on('close', () => {
          const current = contextPool.get(domain);
          if (current === entry) {
            contextPool.delete(domain);
          }
        });
        return context;
      })
      .finally(() => {
        entry.launchPromise = null;
      });
  }

  await entry.launchPromise;
  if (!entry.context) {
    throw requestError(`context unavailable for ${domain}`, 503);
  }
  return entry;
}

// Resolves to false if the promise is still pending after ms.
async function settlesWithin(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true, () => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// The profile lock is a symlink to <hostname>-<pid> of the Chrome that owns it.
function lockOwnerPid(dir) {
  try {
    const target = fs.readlinkSync(path.join(dir, 'SingletonLock'));
    const prefix = `${os.hostname()}-`;
    const pid = target.startsWith(prefix) ? Number(target.slice(prefix.length)) : NaN;
    return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
  } catch {
    return null;
  }
}

async function closeBrowser(domain, context) {
  const closed = context.close();
  if (await settlesWithin(closed, CLOSE_TIMEOUT_MS)) {
    return;
  }
  const pid = lockOwnerPid(path.join(CONTEXTS_DIR, domain));
  console.error(`Chrome did not close in time, killing it: domain=${domain} pid=${pid}`);
  if (pid) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  await settlesWithin(closed, CLOSE_TIMEOUT_MS);
}

async function closeEntryNow(domain, { removeDir, onlyEntry }) {
  const entry = contextPool.get(domain);
  if (onlyEntry && entry !== onlyEntry) {
    return;
  }
  if (entry) {
    entry.closing = true;
    contextPool.delete(domain);
    if (entry.launchPromise) {
      try {
        await entry.launchPromise;
      } catch {}
    }
    if (entry.context) {
      await closeBrowser(domain, entry.context);
    }
  }

  if (removeDir) {
    fs.rmSync(path.join(CONTEXTS_DIR, domain), { recursive: true, force: true, maxRetries: 5 });
  }
}

function closeContextEntry(domain, { removeDir = false, onlyEntry = null } = {}) {
  const previous = closingDomains.get(domain) || Promise.resolve();
  const result = previous.then(() => closeEntryNow(domain, { removeDir, onlyEntry }));
  const done = result.catch(() => {}).then(() => {
    if (closingDomains.get(domain) === done) {
      closingDomains.delete(domain);
    }
  });
  closingDomains.set(domain, done);
  return result;
}

async function sweepIdleContexts() {
  if (shuttingDown || idleSweepRunning) {
    return;
  }
  idleSweepRunning = true;
  try {
    const candidates = Array.from(contextPool.entries()).values();
    async function closeIdleEntries() {
      for (const [domain, entry] of candidates) {
        if (shuttingDown) {
          return;
        }
        // A request or explicit close can change the entry while a worker waits.
        if (contextPool.get(domain) !== entry || closingDomains.has(domain) ||
            !entry.context || entry.launchPromise || entry.closing || entry.busyCount > 0) {
          continue;
        }
        if (Date.now() - entry.lastUsedAt >= CONTEXT_IDLE_TTL_MS) {
          await closeContextEntry(domain, { onlyEntry: entry });
        }
      }
    }
    // Keep at most two idle closes in flight, even if a close fails or another tick fires.
    await Promise.allSettled([closeIdleEntries(), closeIdleEntries()]);
  } finally {
    idleSweepRunning = false;
  }
}

const contextSweeper = setInterval(() => {
  sweepIdleContexts().catch(() => {});
}, CONTEXT_SWEEP_INTERVAL_MS);
contextSweeper.unref?.();

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let settled = false;

    const fail = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    };

    const finish = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        fail(requestError('request body too large', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        finish(parseBody(chunks));
      } catch (error) {
        fail(error);
      }
    });
    req.on('error', fail);
  });
}

function parseBody(chunks) {
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw requestError('request body must be a JSON object');
  }
  return parsed;
}

function clampTimeout(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.min(Math.max(Math.round(parsed), 1000), MAX_TIMEOUT_MS);
}

function normalizeSelector(value, fieldName = 'selector') {
  if (typeof value !== 'string') {
    throw requestError(`${fieldName} must be a string`);
  }
  const normalized = value.trim();
  if (!normalized) {
    throw requestError(`${fieldName} is required`);
  }
  if (normalized.length > 300) {
    throw requestError(`${fieldName} is too long`);
  }
  return normalized;
}

function normalizeActions(actions) {
  if (!Array.isArray(actions)) {
    throw requestError('actions must be an array');
  }

  return actions.slice(0, MAX_ACTIONS).map((action) => {
    if (!action || typeof action !== 'object' || Array.isArray(action)) {
      throw requestError('invalid action');
    }

    const type = String(action.type || '').trim();
    switch (type) {
      case 'wait':
        return { type, ms: clampTimeout(action.ms || 1000) };
      case 'click':
        return {
          type,
          selector: normalizeSelector(action.selector),
          timeout: clampTimeout(action.timeout || 5000),
        };
      case 'wait_for':
        return {
          type,
          selector: normalizeSelector(action.selector),
          timeout: clampTimeout(action.timeout || 5000),
        };
      case 'type':
        return {
          type,
          selector: normalizeSelector(action.selector),
          value: String(action.value || '').slice(0, 2000),
        };
      case 'scroll':
        return { type };
      default:
        throw requestError(`unsupported action type: ${type}`);
    }
  });
}

function normalizeScrapeUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw requestError('invalid url');
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw requestError('url must use http or https');
  }
  return parsed.toString();
}

function scrapeDeadlineMs(timeout, actions) {
  const actionMs = actions.reduce((total, action) => {
    // page.fill has no explicit timeout, so Playwright's 30 second default applies.
    const budget = action.type === 'type' ? 30_000 : action.ms || action.timeout || 0;
    return total + budget;
  }, 0);
  return timeout + actionMs + SCRAPE_GRACE_MS;
}

function isBrowserGone(error) {
  return /has been closed|target closed|page crashed/i.test(String(error?.message || ''));
}

async function handleScrape(body) {
  const request = {
    url: normalizeScrapeUrl(body.url),
    actions: normalizeActions(body.actions || []),
    timeout: clampTimeout(body.timeout),
    fullHtml: body.full_html === true,
    interacted: false,
  };
  const domain = domainOf(request.url);

  for (let attempt = 1; ; attempt += 1) {
    const entry = await getContextEntry(domain);
    const scrape = scrapeOnce(entry, request);
    if (!await settlesWithin(scrape, scrapeDeadlineMs(request.timeout, request.actions))) {
      scrape.catch(() => {});
      // A frozen browser would hang every later request for this domain.
      await closeContextEntry(domain, { onlyEntry: entry });
      throw requestError('browser stopped responding and was restarted', 504);
    }
    try {
      return await scrape;
    } catch (error) {
      // Never repeat clicks or typing: they may already have had an effect.
      if (attempt > 1 || request.interacted || shuttingDown || !isBrowserGone(error)) {
        throw error;
      }
      console.error(`browser closed during a scrape, retrying once: domain=${domain}`);
      await closeContextEntry(domain, { onlyEntry: entry });
    }
  }
}

async function scrapeOnce(entry, request) {
  const { url, actions, timeout, fullHtml } = request;
  const context = entry.context;
  entry.busyCount += 1;
  entry.lastUsedAt = Date.now();
  let page = null;

  try {
    page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout });

    for (const action of actions) {
      if (action.type === 'click' || action.type === 'type') {
        request.interacted = true;
      }
      switch (action.type) {
        case 'wait':
          await page.waitForTimeout(action.ms || 1000);
          break;
        case 'click':
          await page.locator(action.selector).first().click({ timeout: action.timeout || 5000 }).catch(() => {});
          break;
        case 'wait_for':
          await page.waitForSelector(action.selector, { timeout: action.timeout || 5000 }).catch(() => {});
          break;
        case 'type':
          await page.fill(action.selector, action.value);
          break;
        case 'scroll':
          await page.evaluate(() => window.scrollBy(0, window.innerHeight));
          break;
      }
    }

    const extracted = await page.evaluate((pageUrl) => {
      const clean = (value) => (value || '').replace(/\s+/g, ' ').trim();
      const pushUnique = (items, value, maxLength = 180) => {
        const text = clean(value);
        if (!text || text.length < 3 || text.length > maxLength || items.includes(text)) {
          return;
        }
        items.push(text);
      };
      const blockedTerms = [
        'help', 'privacy', 'cookie', 'sign in', 'register',
        'saved search', 'filter', 'sort',
      ];
      const blockedHrefBits = [
        '/messages', '/notifications', '/help',
      ];
      const pageHost = (() => {
        try {
          return new URL(pageUrl).hostname.replace(/^www\./, '');
        } catch {
          return '';
        }
      })();
      const root = document.querySelector('main,[role="main"],#main,article') || document.body;
      const bodyText = clean(root?.innerText || document.body?.innerText || '');
      const categoryPaths = [];
      const categoryHints = [];

      [
        'nav[aria-label*="breadcrumb" i]',
        '[data-testid*="breadcrumb" i]',
        '[class*="breadcrumb"]',
        '[typeof="BreadcrumbList"]',
        'ol[aria-label*="breadcrumb" i]',
        'ul[aria-label*="breadcrumb" i]',
      ].forEach((selector) => {
        document.querySelectorAll(selector).forEach((node) => {
          const text = clean(node.innerText || node.textContent || '');
          if (!text) {
            return;
          }
          const normalized = text
            .replace(/\s*(?:>|›|»|\/|\\|\|)\s*/g, ' > ')
            .replace(/\s{2,}/g, ' ')
            .trim();
          pushUnique(categoryPaths, normalized, 220);
        });
      });

      Array.from(document.querySelectorAll('a[href],button,[role="link"]')).forEach((node) => {
        const text = clean(node.innerText || node.textContent || node.getAttribute?.('aria-label') || node.title || '');
        if (!text) {
          return;
        }
        const href = String(node.getAttribute?.('href') || '').toLowerCase();
        const cls = String(node.className || '').toLowerCase();
        const aria = String(node.getAttribute?.('aria-label') || '').toLowerCase();
        const testId = String(node.getAttribute?.('data-testid') || '').toLowerCase();
        if (
          href.includes('/c/') || href.includes('/category/') ||
          cls.includes('breadcrumb') || cls.includes('category') ||
          aria.includes('category') ||
          testId.includes('breadcrumb') || testId.includes('category')
        ) {
          pushUnique(categoryHints, text, 120);
        }
      });

      const seen = new Set();
      const links = [];
      for (const anchor of document.querySelectorAll('a[href]')) {
        const text = clean(anchor.innerText || anchor.textContent || anchor.getAttribute('aria-label') || anchor.title || '');
        if (text.length < 4) {
          continue;
        }
        let linkUrl;
        try {
          linkUrl = new URL(anchor.getAttribute('href'), location.href);
        } catch {
          continue;
        }
        const href = linkUrl.href;
        if (!href.startsWith('http')) {
          continue;
        }
        const linkHost = linkUrl.hostname.replace(/^www\./, '');
        if (pageHost && linkHost && pageHost !== linkHost) {
          continue;
        }
        const textLower = text.toLowerCase();
        const hrefLower = href.toLowerCase();
        if (blockedTerms.some((term) => textLower.includes(term) || hrefLower.includes(term))) {
          continue;
        }
        if (blockedHrefBits.some((bit) => hrefLower.includes(bit))) {
          continue;
        }
        if (seen.has(href)) {
          continue;
        }
        seen.add(href);
        links.push({ text, href });
        if (links.length === 80) {
          break;
        }
      }

      const categoryText = [
        categoryPaths.length ? `CATEGORY PATHS:\n${categoryPaths.join('\n')}` : '',
        categoryHints.length ? `CATEGORY HINTS:\n${categoryHints.join('\n')}` : '',
      ].filter(Boolean).join('\n\n');
      const linkText = links.length
        ? `\n\nLINKS:\n${links.map(({ text, href }) => `${text} => ${href}`).join('\n')}`
        : '';

      return {
        text: `${bodyText}${categoryText ? `\n\n${categoryText}` : ''}${linkText}`.trim(),
        links,
        categoryPaths,
        categoryHints,
      };
    }, page.url());

    return {
      success: true,
      url: page.url(),
      title: await page.title(),
      text: extracted.text,
      links: extracted.links,
      category_paths: extracted.categoryPaths,
      category_hints: extracted.categoryHints,
      ...(fullHtml ? { html: await page.content() } : {}),
    };
  } finally {
    entry.busyCount = Math.max(0, entry.busyCount - 1);
    entry.lastUsedAt = Date.now();
    if (page) {
      await page.close().catch(() => {});
    }
  }
}

async function handleContextClear(body) {
  const domain = normalizeDomain(body.domain);
  await closeContextEntry(domain, { removeDir: true });
  return { success: true, message: `Context cleared: ${domain}` };
}

async function runStartupWarmup() {
  startupState.warmupAttempted = true;
  const domain = 'warmup.local';
  try {
    await getContextEntry(domain);
    await closeContextEntry(domain, { removeDir: true });
    startupState.warmupSucceeded = true;
    startupState.warmupError = null;
  } catch (error) {
    startupState.warmupSucceeded = false;
    startupState.warmupError = error.message;
    throw error;
  }
}

// Error text can quote URLs, selectors, typed values and page content.
function safeErrorMessage(error) {
  let message = String(error?.message || error).replace(/\x1b\[[0-9;]*m/g, '')
    .split('\nCall log:', 1)[0];
  if (message.startsWith('browserType.launch')) {
    // Launch errors hold Chrome's own output, which explains the failure.
    message = message.replace(/<launching>.*/g, '<launching>').replace(/\s*\n\s*/g, ' | ');
  } else {
    message = message.split('\n', 1)[0].replace(/\b(selector|locator)\b.*/i, '$1 [redacted]');
  }
  return message
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/?#@]*@)?([^\s/?#"'@]*)\S*/gi, '$1$2')
    .slice(0, 2000);
}

function recordRequestFailure(endpoint, body, error) {
  const domain = domainOf(endpoint === '/scrape' ? body.url : `http://${body.domain}`);
  const message = safeErrorMessage(error);
  console.error(`request failed: endpoint=${endpoint} domain=${domain} error=${message}`);
  if (endpoint !== '/scrape') {
    return;
  }
  const failures = (failingDomains.get(domain)?.consecutive_failures || 0) + 1;
  failingDomains.delete(domain);
  failingDomains.set(domain, {
    consecutive_failures: failures,
    last_failure_at: new Date().toISOString(),
    last_error: message.slice(0, 300),
  });
  if (failingDomains.size > MAX_FAILING_DOMAINS) {
    failingDomains.delete(failingDomains.keys().next().value);
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');

  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200);
    return res.end(JSON.stringify({
      status: 'ok',
      host: HOST,
      port: PORT,
      engine: 'patchright',
      browser_channel: BROWSER_CHANNEL,
      sandbox: ENABLE_NO_SANDBOX ? 'disabled' : 'enabled',
      idle_ttl_ms: CONTEXT_IDLE_TTL_MS,
      warmup_attempted: startupState.warmupAttempted,
      warmup_succeeded: startupState.warmupSucceeded,
      warmup_error: startupState.warmupError,
      active_contexts: Array.from(contextPool.keys()),
      failing_domains: Object.fromEntries(failingDomains),
      persisted_contexts: fs.readdirSync(CONTEXTS_DIR),
    }));
  }

  if (req.method !== 'POST') {
    res.writeHead(405);
    return res.end(JSON.stringify({ error: 'Method not allowed' }));
  }

  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    res.writeHead(error.statusCode || 400);
    return res.end(JSON.stringify({ error: error.message }));
  }

  try {
    let result;
    if (req.url === '/scrape') {
      result = await handleScrape(body);
      failingDomains.delete(domainOf(body.url));
    } else if (req.url === '/context/clear') {
      result = await handleContextClear(body);
    } else {
      res.writeHead(404);
      return res.end(JSON.stringify({ error: 'Unknown endpoint' }));
    }
    res.writeHead(200);
    res.end(JSON.stringify(result));
  } catch (error) {
    const statusCode = error.statusCode || 500;
    if (statusCode >= 500) {
      recordRequestFailure(req.url, body, error);
    }
    res.writeHead(statusCode);
    res.end(JSON.stringify({ success: false, error: error.message }));
  }
});

server.headersTimeout = MAX_TIMEOUT_MS + 5000;
server.requestTimeout = MAX_TIMEOUT_MS + 5000;

async function shutdown(exitCode = 0) {
  shuttingDown = true;
  clearInterval(contextSweeper);
  // Close together: Docker allows 10 seconds in total before it kills everything.
  await Promise.allSettled([
    ...closingDomains.values(),
    ...Array.from(contextPool.keys(), (domain) => closeContextEntry(domain)),
  ]);
  server.close(() => process.exit(exitCode));
  setTimeout(() => process.exit(exitCode), 5000).unref?.();
}

async function start() {
  console.log(`removed stale Chrome locks from ${removeStaleProfileLocks()} profile(s)`);

  if (WARMUP_ON_START) {
    await runStartupWarmup();
  }

  server.listen(PORT, HOST, () => {
    console.log(`stealth-browser running on http://${HOST}:${PORT}`);
  });
}

if (require.main === module) {
  process.on('SIGTERM', () => {
    shutdown(0).catch(() => process.exit(1));
  });
  process.on('SIGINT', () => {
    shutdown(0).catch(() => process.exit(1));
  });

  start().catch((error) => {
    console.error(error && error.stack ? error.stack : String(error));
    process.exit(1);
  });
}

module.exports = {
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
};
