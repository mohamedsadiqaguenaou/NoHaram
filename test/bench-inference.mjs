// Inference benchmark on a real page full of photos of people (default: Wikimedia Commons'
// featured pictures of people, a large gallery that rarely changes). Starts Chrome with a fresh
// profile and an empty result cache, scrolls the page like a user, then reports how long the
// models took per image and in total.
//
//   node test/bench-inference.mjs [--url <page>] [--scrolls 8] [--label baseline]
//                                 [--engine auto|gpu|cpu] [--baseline bench/baseline.json] [--headful]
//
// The engine is started and fully loaded before the page opens: its one-time startup (once per
// browser session) is reported separately and is not part of the per-image times.
//
// Results are written to bench/<label>.json. Pass --baseline <file> to print a comparison
// with an earlier run (e.g. WASM vs WebGPU, int8 vs fp16). Pages can change between runs,
// so compare per-image figures (mean / median / p95) rather than totals.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
const URL_ = arg('url', 'https://commons.wikimedia.org/wiki/Commons:Featured_pictures/People');
const SCROLLS = Number(arg('scrolls', '8'));
const LABEL = arg('label', 'baseline');
const BASELINE = arg('baseline', null);
const HEADFUL = argv.includes('--headful');
const ENGINE = arg('engine', 'auto');
const OUT = path.join(ROOT, 'bench', `${LABEL}.json`);
const EXT = path.join(ROOT, 'dist', 'chrome');
if (!fs.existsSync(path.join(EXT, 'manifest.json'))) throw new Error('build first: npm run build:chrome');

// Every check on, so each image runs the whole cascade the user can ask for (worst case).
const SETTINGS = { blurFemale: true, blurMale: true, blurNudity: true, sensitivity: 'balanced', engine: ENGINE };
const SETTLE_MS = 60000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- browser, empty cache
// No userDataDir: Puppeteer creates a new temporary profile, so the HTTP cache and the
// extension's IndexedDB result cache start empty. Both are also cleared and checked below.
const browser = await puppeteer.launch({
  headless: !HEADFUL,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run', '--lang=en-US'],
  defaultViewport: { width: 1366, height: 900 },
});
try {
  const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'), { timeout: 20000 });
  const extBase = `chrome-extension://${new URL(swTarget.url()).host}`;
  const control = await browser.newPage();
  await control.goto(`${extBase}/popup.html`);
  for (let i = 0; i < 50 && !(await control.evaluate(async () => !!(await chrome.storage.local.get('settings')).settings)); i++) await sleep(100);
  await control.evaluate(async (s) => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...settings, ...s } });
  }, SETTINGS);
  const status = () => control.evaluate(() => chrome.runtime.sendMessage({ t: 'status' }));

  const before = await status();
  if (before.cached !== 0) throw new Error(`result cache is not empty (${before.cached} entries)`);

  // Start the engine and wait until every worker has loaded its models, so the one-time startup
  // (once per browser session: ~1 s on the CPU, ~2 s on the GPU) is reported apart and not
  // counted in the per-image times.
  const startT0 = Date.now();
  let warm = before.engine;
  while (!warm?.layout || warm.starting) {
    if (Date.now() - startT0 > 60000) throw new Error(`engine did not start: ${JSON.stringify(warm)}`);
    await sleep(100);
    warm = (await status()).engine;
  }
  const engineStartMs = Date.now() - startT0;

  const tab = await browser.newPage();
  const cdp = await tab.createCDPSession();
  await cdp.send('Network.clearBrowserCache');
  await cdp.send('Network.clearBrowserCookies');
  // Ask the content script for per-image timings (data-nh-ms).
  await tab.evaluateOnNewDocument(() => {
    document.addEventListener('readystatechange', () => document.documentElement?.setAttribute('data-nh-debug', ''), { once: true });
    if (document.documentElement) document.documentElement.setAttribute('data-nh-debug', '');
  });

  const settleVisible = async () => {
    const start = Date.now();
    while (Date.now() - start < SETTLE_MS) {
      const pending = await tab.evaluate(() =>
        [...document.querySelectorAll('[data-nh="p"]')].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.bottom > 0 && r.top < innerHeight && r.width > 0;
        }).length,
      );
      if (!pending) return true;
      await sleep(100);
    }
    return false;
  };

  // ---------------------------------------------------------------- run
  const t0 = Date.now();
  const res = await tab.goto(URL_, { waitUntil: 'domcontentloaded', timeout: 45000 });
  if (!res?.ok()) throw new Error(`${URL_}: HTTP ${res?.status()}`);
  let timeouts = 0;
  if (!(await settleVisible())) timeouts++;
  for (let i = 0; i < SCROLLS; i++) {
    await tab.evaluate(() => window.scrollBy(0, innerHeight * 0.9));
    await sleep(400); // let lazy-loaded images start
    if (!(await settleVisible())) timeouts++;
  }
  const wallMs = Date.now() - t0;

  const rows = await tab.evaluate(() =>
    [...document.querySelectorAll('[data-nh-ms]')].map((el) => ({
      src: el.currentSrc || el.src || '',
      state: el.getAttribute('data-nh'),
      ...JSON.parse(el.getAttribute('data-nh-ms')),
    })),
  );
  const states = await tab.evaluate(() =>
    [...document.querySelectorAll('[data-nh]')].reduce((m, el) => ((m[el.getAttribute('data-nh')] = (m[el.getAttribute('data-nh')] || 0) + 1), m), {}),
  );
  const engine = (await status()).engine;

  // ---------------------------------------------------------------- report
  const analysed = rows.filter((r) => typeof r.s1 === 'number' && r.s1 > 0);
  const stats = (key) => {
    const v = analysed.map((r) => r[key]).filter((x) => typeof x === 'number' && x > 0).sort((a, b) => a - b);
    if (!v.length) return { n: 0, sum: 0, mean: 0, median: 0, p95: 0, max: 0 };
    const sum = v.reduce((a, b) => a + b, 0);
    const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
    return { n: v.length, sum: Math.round(sum), mean: Math.round(sum / v.length), median: Math.round(q(0.5)), p95: Math.round(q(0.95)), max: Math.round(v[v.length - 1]) };
  };
  if (!analysed.length) throw new Error(`no image was analysed (engine: ${JSON.stringify(engine)}, states: ${JSON.stringify(states)})`);
  for (const r of analysed) r.inference = (r.s1 || 0) + (r.s2 || 0);

  const result = {
    label: LABEL,
    date: new Date().toISOString(),
    url: URL_,
    scrolls: SCROLLS,
    headless: !HEADFUL,
    machine: { cpu: os.cpus()[0]?.model?.trim(), cores: os.cpus().length, os: `${os.type()} ${os.release()}`, chrome: await browser.version() },
    engine,
    images: { analysed: analysed.length, withTiming: rows.length, errors: rows.filter((r) => r.err).length, skipped: rows.filter((r) => r.skip).length, states },
    settleTimeouts: timeouts,
    engineStartMs,
    wallMs,
    ms: { inference: stats('inference'), s1: stats('s1'), s2: stats('s2'), load: stats('load'), queue: stats('queue'), total: stats('total') },
    perImage: analysed.map(({ src, state, scores1, scores2 }) => ({ src, state, scores1, scores2 })),
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));

  console.log(`\nengine: ${engine?.layout} (started in ${(engineStartMs / 1000).toFixed(1)} s before the page, not counted below)`);
  console.log(`${new URL(URL_).hostname}: ${analysed.length} images analysed in ${(wallMs / 1000).toFixed(1)} s wall time`);
  console.log(`total inference time: ${(result.ms.inference.sum / 1000).toFixed(2)} s  (stage 1 ${(result.ms.s1.sum / 1000).toFixed(2)} s + stage 2 ${(result.ms.s2.sum / 1000).toFixed(2)} s on ${result.ms.s2.n} images)`);
  if (timeouts) console.log(`warning: ${timeouts} screen(s) did not finish scanning within ${SETTLE_MS / 1000} s`);
  console.table(Object.fromEntries(Object.entries(result.ms).map(([k, s]) => [k, { n: s.n, mean: s.mean, median: s.median, p95: s.p95, max: s.max }])));

  if (BASELINE) {
    const base = JSON.parse(fs.readFileSync(path.resolve(BASELINE), 'utf8'));
    const pct = (a, b) => (b ? `${a <= b ? '' : '+'}${Math.round(((a - b) / b) * 100)}%` : 'n/a');
    const cmp = {};
    for (const k of ['inference', 's1', 's2', 'total']) {
      for (const m of ['mean', 'median', 'p95']) cmp[`${k} ${m}`] = { [base.label]: base.ms[k][m], [LABEL]: result.ms[k][m], change: pct(result.ms[k][m], base.ms[k][m]) };
    }
    cmp['images analysed'] = { [base.label]: base.images.analysed, [LABEL]: result.images.analysed, change: '' };
    console.log(`\ncompared with ${base.label} (${base.date.slice(0, 10)}), ms per image:`);
    console.table(cmp);
    // Same images in both runs: did the verdicts (blurred / clean) or the scores change?
    if (base.perImage) {
      const before = new Map(base.perImage.map((r) => [r.src, r]));
      const keys = ['f', 'm', 'p', 'n'];
      let same = 0;
      const flips = [];
      const drift = Object.fromEntries(keys.map((k) => [k, 0]));
      for (const r of result.perImage) {
        const b = before.get(r.src);
        if (!b) continue;
        same++;
        if (b.state !== r.state) flips.push(`${b.state} -> ${r.state}  ${r.src.slice(0, 100)}`);
        for (const k of keys) {
          const x = r.scores2?.[k] ?? r.scores1?.[k];
          const y = b.scores2?.[k] ?? b.scores1?.[k];
          if (typeof x === 'number' && typeof y === 'number') drift[k] = Math.max(drift[k], Math.abs(x - y));
        }
      }
      console.log(`\nverdicts: ${same - flips.length}/${same} images unchanged; largest score change: ${keys.map((k) => `${k} ${drift[k].toFixed(3)}`).join(', ')}`);
      for (const f of flips) console.log(`  changed: ${f}`);
    }
  }
  console.log(`saved ${path.relative(ROOT, OUT)}`);
} finally {
  await browser.close();
}
