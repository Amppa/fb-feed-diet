'use strict';

/**
 * Compare Facebook baseline, Relay mode, and DOM mode under the same scrolling workload.
 *
 * Example:
 *   node tests/e2e/test-mode-benchmark.js --runs=5 --units=20 --scrolls=20 --delay=1000
 *
 * A run is invalid unless it observes the requested number of feed articles. Invalid runs are
 * retained in the JSON report but never folded into the aggregate statistics.
 */

const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const ROOT = path.resolve(__dirname, '../..');
const BASE_USER_DATA_DIR = path.join(ROOT, '.user_data');
const REPORT_DIR = path.join(__dirname, 'reports');
const REPORT_PATH = path.join(REPORT_DIR, 'mode-benchmark-report.json');
const MODES = ['off', 'relay', 'dom'];

const args = process.argv.slice(2);
const numberArg = (name, fallback) => {
  const value = args.find((arg) => arg.startsWith(`--${name}=`));
  const parsed = value ? Number.parseInt(value.split('=')[1], 10) : fallback;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};
const runs = numberArg('runs', 5);
const minUnits = numberArg('units', 20);
const scrolls = numberArg('scrolls', 20);
const delay = numberArg('delay', 1000);
const keepOpen = args.includes('--keep-open');

const EDGE_PATHS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  `${process.env.LOCALAPPDATA || ''}\\Microsoft\\Edge\\Application\\msedge.exe`,
];

const CHROME_PATHS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  `${process.env.LOCALAPPDATA || ''}\\Google\\Chrome\\Application\\chrome.exe`,
];

function executablePath() {
  if (args.includes('--use-edge') || args.includes('--edge')) {
    return EDGE_PATHS.find((candidate) => candidate && fs.existsSync(candidate));
  }
  if (args.includes('--use-local-chrome')) {
    return CHROME_PATHS.find((candidate) => candidate && fs.existsSync(candidate));
  }
  return undefined;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower);
}

function summarize(values) {
  const clean = values.filter((value) => Number.isFinite(value));
  return {
    count: clean.length,
    median: percentile(clean, 0.5),
    p95: percentile(clean, 0.95),
    max: clean.length ? Math.max(...clean) : null,
  };
}

async function isFacebookLoggedIn(page) {
  return page.evaluate(() => {
    const hasSearch = !!document.querySelector('input[type="search"], [aria-label*="搜尋"], [aria-label*="Search"]');
    const hasNav = !!document.querySelector('[role="navigation"], [aria-label*="Facebook"]');
    const hasFeed = !!document.querySelector('[role="feed"], [role="main"]');
    const hasLoginForm = !!document.querySelector('#email, #pass, input[name="email"]');
    return (hasSearch || hasNav || hasFeed) && !hasLoginForm;
  });
}

async function waitForFeed(page) {
  try {
    await page.waitForFunction(
      () => document.querySelectorAll('[role="article"]').length > 0,
      { timeout: 30000, polling: 500 }
    );
  } catch {
    // The run will be marked invalid by the unit gate; keep the failure data for diagnosis.
  }
}

async function collectPageMetrics(page) {
  const cdpMetrics = await page.metrics();
  const pageMetrics = await page.evaluate(() => {
    const articles = document.querySelectorAll('[role="article"]');
    const unitKeys = [...articles].map((article) => {
      const link = article.querySelector(
        'a[href*="/posts/"], a[href*="/permalink/"], a[href*="/reel/"], a[href*="story_fbid"], a[href*="/groups/"]'
      );
      if (link && link.href) {
        try {
          const url = new URL(link.href);
          url.search = '';
          url.hash = '';
          return `url:${url.href}`;
        } catch {}
      }
      const label = article.getAttribute('aria-label') || '';
      const text = (article.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 240);
      return `text:${label}|${text}`;
    }).filter((key) => key !== 'text:|');
    const folded = document.querySelectorAll('.fb-diet-titlebar').length;
    const squash = document.querySelectorAll('.fb-diet-foldsquash, .fb-diet-fold-hidden').length;
    const debug = typeof window.__fbDietDebug === 'function' ? window.__fbDietDebug() : null;
    return {
      units: articles.length,
      unitKeys,
      foldBars: folded,
      squashedUnits: squash,
      heap: window.performance?.memory?.usedJSHeapSize || null,
      debug,
      longTasks: (window.__modeBenchmarkPerf && window.__modeBenchmarkPerf.longTasks) || [],
    };
  });
  return {
    ...pageMetrics,
    heap: cdpMetrics.JSHeapUsedSize || pageMetrics.heap || 0,
    layoutCount: cdpMetrics.LayoutCount || 0,
    recalcStyleCount: cdpMetrics.RecalcStyleCount || 0,
  };
}

async function runOne(mode, runIndex) {
  // Reuse the project's logged-in profile. Runs are strictly sequential, so Chrome releases the
  // profile lock between modes while preserving the same Facebook session for fair comparison.
  const profile = BASE_USER_DATA_DIR;
  const extensionArgs = mode === 'off'
    ? []
    : [`--disable-extensions-except=${ROOT}`, `--load-extension=${ROOT}`];
  const browser = await puppeteer.launch({
    headless: false,
    defaultViewport: null,
    userDataDir: profile,
    executablePath: executablePath(),
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--start-maximized', '--enable-precise-memory-info', '--disable-blink-features=AutomationControlled', ...extensionArgs],
    timeout: 45000,
  });

  try {
    const page = (await browser.pages())[0] || await browser.newPage();
    const longTasks = [];
    await page.evaluateOnNewDocument(() => {
      try {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      } catch (e) {}
      window.__modeBenchmarkPerf = { longTasks: [] };
      try {
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            window.__modeBenchmarkPerf.longTasks.push({ duration: entry.duration, startTime: entry.startTime });
          }
        });
        observer.observe({ entryTypes: ['longtask'] });
      } catch {}
    });
    await page.goto('https://www.facebook.com', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(3000);
    if (!(await isFacebookLoggedIn(page))) {
      throw new Error('Facebook is not logged in for this profile');
    }
    await waitForFeed(page);

    // Set mode through the MAIN-world bridge after the extension has booted, then reload so the
    // complete feed is classified under the requested mode. This avoids depending on service
    // worker startup timing and works with both Chrome MV3 and Firefox event-page packaging.
    if (mode !== 'off') {
      const applied = await page.evaluate((dietMode) => {
        if (typeof window.__fbDietSetSettings !== 'function') return false;
        window.__fbDietSetSettings({ enabled: true, dietMode });
        return true;
      }, mode);
      if (!applied) throw new Error('Codex benchmark could not find the FB Diet settings bridge');
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      await sleep(3000);
      await waitForFeed(page);
    }

    const baseline = await collectPageMetrics(page);
    const seenUnitKeys = new Set(baseline.unitKeys);
    for (let i = 0; i < scrolls; i += 1) {
      await page.evaluate(() => window.scrollBy({ top: 1200, behavior: 'smooth' }));
      await sleep(delay);
      const sample = await collectPageMetrics(page);
      for (const key of sample.unitKeys) seenUnitKeys.add(key);
    }
    await sleep(1000);
    const final = await collectPageMetrics(page);
    longTasks.push(...final.longTasks);

    const units = seenUnitKeys.size;
    const valid = units >= minUnits;
    const tbt = longTasks.reduce((sum, task) => sum + Math.max(0, task.duration - 50), 0);
    const result = {
      mode,
      run: runIndex,
      valid,
      invalidReason: valid ? null : `observed ${units} feed units; required ${minUnits}`,
      units,
      visibleUnitsAtEnd: final.units,
      baseline,
      final,
      delta: {
        heap: final.heap - baseline.heap,
        domUnits: final.units - baseline.units,
        foldBars: final.foldBars - baseline.foldBars,
        squashedUnits: final.squashedUnits - baseline.squashedUnits,
        layoutCount: final.layoutCount - baseline.layoutCount,
        recalcStyleCount: final.recalcStyleCount - baseline.recalcStyleCount,
      },
      longTasks: {
        count: longTasks.length,
        maxDuration: longTasks.length ? Math.max(...longTasks.map((task) => task.duration)) : 0,
        tbt,
      },
    };
    if (keepOpen) await new Promise((resolve) => browser.once('disconnected', resolve));
    return result;
  } finally {
    if (!keepOpen && browser.connected) await browser.close();
  }
}

function aggregate(results) {
  const valid = results.filter((result) => result.valid);
  return {
    runs: results.length,
    validRuns: valid.length,
    invalidRuns: results.length - valid.length,
    metrics: {
      heapDeltaBytes: summarize(valid.map((result) => result.delta.heap)),
      domUnitsDelta: summarize(valid.map((result) => result.delta.domUnits)),
      layoutCount: summarize(valid.map((result) => result.delta.layoutCount)),
      recalcStyleCount: summarize(valid.map((result) => result.delta.recalcStyleCount)),
      longTaskCount: summarize(valid.map((result) => result.longTasks.count)),
      maxLongTaskMs: summarize(valid.map((result) => result.longTasks.maxDuration)),
      tbtMs: summarize(valid.map((result) => result.longTasks.tbt)),
    },
  };
}

async function main() {
  const report = {
    timestamp: new Date().toISOString(),
    config: { runs, minUnits, scrolls, delay, modes: MODES },
    results: [],
    aggregates: {},
  };

  for (const mode of MODES) {
    console.log(`\n=== mode: ${mode} (${runs} runs, >=${minUnits} units) ===`);
    const results = [];
    for (let runIndex = 1; runIndex <= runs; runIndex += 1) {
      console.log(`run ${runIndex}/${runs}...`);
      const result = await runOne(mode, runIndex);
      results.push(result);
      report.results.push(result);
      console.log(result.valid
        ? `  valid: ${result.units} units, heap Δ ${(result.delta.heap / 1048576).toFixed(2)} MB, TBT ${Math.round(result.longTasks.tbt)} ms`
        : `  INVALID: ${result.invalidReason}`);
    }
    report.aggregates[mode] = aggregate(results);
  }

  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  console.log(`\nReport: ${REPORT_PATH}`);
  for (const mode of MODES) console.log(`${mode}:`, JSON.stringify(report.aggregates[mode]));
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
