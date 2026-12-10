// Per-model inference benchmark: runs each model in src/models (or --models <dir>) on the CPU
// (WASM, N threads) and on WebGPU in headless Chrome, and prints the median time per run.
// Tells which models gain from the GPU before converting / shipping GPU versions of them.
//
//   node test/bench-models.mjs [--models src/models] [--threads 3] [--runs 30] [--headful]
//                              [--only stage2,nsfw] [--files a.onnx,b.onnx]
//
// Inputs are random RGBA images at the sizes the pipeline uses (models/config.json).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
const MODELS = path.resolve(arg('models', path.join(ROOT, 'src', 'models')));
const THREADS = Number(arg('threads', '3'));
const RUNS = Number(arg('runs', '30'));
const ONLY = arg('only', null)?.split(',');
const FILES = arg('files', null)?.split(',');
const ORT = path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist');
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'models', 'config.json'), 'utf8'));

// One entry per model run the pipeline makes: [name, file, size, outputs].
const m = config.models;
let jobs = [
  ['stage1', m.stage1.file, m.stage1.size, ['image']],
  ['stage2', m.stage2.file, m.stage2.size, ['image']],
  ['stage2-face', m.stage2.file, m.stage2.faceSize, ['face']],
  ['faces', m.faces.file, m.faces.maxInput, null],
  ['gender', m.gender.file, m.gender.size, null],
  ['nsfw', m.nsfw.file, m.nsfw.size, ['nsfw']],
];
if (ONLY) jobs = jobs.filter(([name]) => ONLY.includes(name));
// --files a,b,...: same jobs, other files (e.g. fp16 versions), in config order.
if (FILES) jobs = jobs.map((j, i) => [j[0], FILES[i] ?? j[1], j[2], j[3]]);

const page = (ep) => `<!doctype html><script type="module">
const ort = await import(${JSON.stringify(ep === 'webgpu' ? '/ort/ort.webgpu.min.mjs' : '/ort/ort.wasm.min.mjs')});
ort.env.wasm.numThreads = ${ep === 'webgpu' ? 1 : THREADS};
ort.env.wasm.wasmPaths = '/ort/';
ort.env.logLevel = 'error';
const out = {};
for (const [name, file, size, outputs] of ${JSON.stringify(jobs)}) {
  try {
    const bytes = new Uint8Array(await (await fetch('/models/' + file)).arrayBuffer());
    const t0 = performance.now();
    const s = await ort.InferenceSession.create(bytes, { executionProviders: ['${ep}'], graphOptimizationLevel: 'all', logSeverityLevel: 3 });
    const loadMs = performance.now() - t0;
    const px = new Uint8Array(size * size * 4);
    for (let i = 0; i < px.length; i++) px[i] = (i * 2654435761) >>> 24;
    const feed = { pixels: new ort.Tensor('uint8', px, [1, size, size, 4]) };
    for (let i = 0; i < 3; i++) await s.run(feed, outputs ?? undefined);
    const t = [];
    for (let i = 0; i < ${RUNS}; i++) {
      const a = performance.now();
      await s.run(feed, outputs ?? undefined);
      t.push(performance.now() - a);
    }
    t.sort((a, b) => a - b);
    out[name] = { file, size, median: t[t.length >> 1], p95: t[Math.floor(t.length * 0.95)], loadMs };
    await s.release();
  } catch (err) {
    out[name] = { file, error: String(err?.message || err).slice(0, 200) };
  }
}
window.__result = out;
</script>`;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  // Cross-origin isolation, so WASM can use threads.
  const headers = { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' };
  if (url.pathname === '/wasm' || url.pathname === '/webgpu') {
    res.writeHead(200, { ...headers, 'content-type': 'text/html' });
    return res.end(page(url.pathname.slice(1)));
  }
  const m2 = /^\/(ort|models)\/([\w.-]+)$/.exec(url.pathname);
  const file = m2 && path.join(m2[1] === 'ort' ? ORT : MODELS, m2[2]);
  if (!file || !fs.existsSync(file)) {
    res.writeHead(404);
    return res.end();
  }
  const type = file.endsWith('.mjs') ? 'text/javascript' : file.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream';
  res.writeHead(200, { ...headers, 'content-type': type });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, 'localhost', r));
const base = `http://localhost:${server.address().port}`;

const browser = await puppeteer.launch({ headless: !argv.includes('--headful'), args: ['--enable-unsafe-webgpu'] });
const results = {};
try {
  for (const ep of ['wasm', 'webgpu']) {
    const tab = await browser.newPage();
    tab.on('pageerror', (e) => console.log(`[${ep}] ${e.message}`));
    await tab.goto(`${base}/${ep}`);
    await tab.waitForFunction(() => window.__result, { timeout: 600000, polling: 500 });
    results[ep] = await tab.evaluate(() => window.__result);
    if (ep === 'webgpu') results.adapter = await tab.evaluate(async () => (await navigator.gpu?.requestAdapter())?.info?.architecture ?? null);
    await tab.close();
  }
} finally {
  await browser.close();
  server.close();
}

const row = {};
for (const [name] of jobs) {
  const c = results.wasm[name];
  const g = results.webgpu[name];
  const f = (r) => (r?.error ? `error: ${r.error}` : r ? Math.round(r.median * 10) / 10 : null);
  row[name] = {
    file: g?.file ?? c?.file,
    size: c?.size,
    [`wasm x${THREADS} ms`]: f(c),
    'webgpu ms': f(g),
    'gpu speedup': c?.median && g?.median ? `${(c.median / g.median).toFixed(2)}x` : '',
  };
}
console.log(`models: ${path.relative(ROOT, MODELS) || '.'}, GPU: ${results.adapter ?? 'none'}, median of ${RUNS} runs`);
console.table(row);
