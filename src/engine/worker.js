// Dedicated inference worker: one ONNX Runtime (WASM SIMD) instance. The pool runs 1-3 of these
// side by side and splits the CPU's threads between them (see threadsPerWorker in pool.js).
// Multi-threaded WASM needs SharedArrayBuffer (cross-origin isolation, set in the Chrome
// manifest); without it, e.g. in Firefox, each worker is single-threaded.
import * as ort from 'onnxruntime-web/wasm';
import { serve } from './serve.js';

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

serve(ort, { info: { ep: 'wasm', threads: ort.env.wasm.numThreads } });
