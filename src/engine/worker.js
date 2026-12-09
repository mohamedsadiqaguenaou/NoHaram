// Dedicated inference worker: one ONNX Runtime (WASM SIMD) instance. The pool runs 1-3 of these
// side by side and splits the CPU's threads between them (see threadsPerWorker in pool.js).
// Multi-threaded WASM needs SharedArrayBuffer (cross-origin isolation, set in the Chrome
// manifest); without it, e.g. in Firefox, each worker is single-threaded.
import * as ort from 'onnxruntime-web/wasm';
import { Pipeline } from './pipeline.js';

// The pool chooses the thread count (?threads=N). Threads need SharedArrayBuffer, i.e. a
// cross-origin isolated context; otherwise single-threaded.
const requested = Number(new URL(self.location.href).searchParams.get('threads')) || 1;
ort.env.wasm.numThreads = self.crossOriginIsolated ? requested : 1;
ort.env.wasm.proxy = false;
ort.env.logLevel = 'error';
// With threads, ORT must load its own loader (.mjs): it starts the helper threads from that file,
// not from this bundle. Single-threaded, the loader bundled into this file is used.
ort.env.wasm.wasmPaths = {
  wasm: new URL('./ort-wasm-simd-threaded.wasm', self.location.href).href,
  ...(ort.env.wasm.numThreads > 1 && { mjs: new URL('./ort-wasm-simd-threaded.mjs', self.location.href).href }),
};

const ready = Pipeline.create(ort, (file) => new URL(`./models/${file}`, self.location.href).href);

ready.then(
  () => self.postMessage({ type: 'ready', threads: ort.env.wasm.numThreads }),
  (err) => self.postMessage({ type: 'ready', error: String(err?.message || err) }),
);

// phase "stage1" (fast check), "stage2" (accurate check) or absent (whole cascade).
self.onmessage = async (event) => {
  const { id, phase, bitmap, opts = {}, s1, region } = event.data;
  try {
    const pipeline = await ready;
    let result;
    if (phase === 'stage1') result = await pipeline.runStage1(bitmap, opts);
    else if (phase === 'stage2') result = await pipeline.runStage2(bitmap, s1, region, opts);
    else result = await pipeline.analyze(bitmap, opts);
    self.postMessage({ type: 'result', id, result });
  } catch (err) {
    self.postMessage({ type: 'result', id, error: String(err?.message || err) });
  } finally {
    bitmap?.close?.(); // free decoded pixels immediately (matters on low-memory phones)
  }
};
