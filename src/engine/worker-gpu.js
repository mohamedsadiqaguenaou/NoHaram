// WebGPU inference worker: same pipeline as worker.js, with the large models (float16 copies,
// config gpuFile) on the GPU and the small ones (faces, gender) on this worker's CPU thread.
import * as ort from 'onnxruntime-web/webgpu';
import { serve } from './serve.js';

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.logLevel = 'error';
ort.env.wasm.wasmPaths = { wasm: new URL('./ort-wasm-simd-threaded.asyncify.wasm', self.location.href).href };

serve(ort, { gpu: true, info: { ep: 'webgpu', threads: 1 } });
