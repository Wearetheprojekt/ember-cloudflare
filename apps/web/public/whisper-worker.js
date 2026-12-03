// In-browser open-source Whisper worker (runs 100% locally on the user's device, bypassing Cloudflare Workers AI).
// Loads @huggingface/transformers on demand when the user starts transcribing a huddle, caches the quantized
// open-source Whisper model in browser storage, and transcribes 16 kHz mono Float32Array audio chunks.

const TRANSFORMERS_CDN = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1";
const MODEL_ID = "onnx-community/whisper-tiny.en";

let transcriberPromise = null;
// ONNX Runtime Web cannot run two inferences concurrently on the same session ("Session mismatch"),
// so every transcription job runs strictly one at a time through this queue.
let transcribeQueue = Promise.resolve();

/** Filters out common Whisper silence / hallucination markers. */
function cleanTranscript(raw) {
  if (!raw || typeof raw !== "string") return "";
  return raw
    .replace(/\[(?:BLANK_AUDIO|SILENCE|MUSIC|APPLAUSE|LAUGHTER|NOISE|INAUDIBLE)\]/gi, "")
    .replace(/\((?:silence|music|applause|laughter|inaudible|background noise)\)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function loadTranscriber() {
  if (transcriberPromise) return transcriberPromise;
  transcriberPromise = (async () => {
    self.postMessage({ type: "status", status: "loading", progress: 0 });
    const { pipeline, env } = await import(TRANSFORMERS_CDN);
    env.allowLocalModels = false;
    env.useBrowserCache = true;

    // Prefer WebGPU when available; fall back seamlessly to WASM on any CPU/browser.
    const hasWebGpu = typeof navigator !== "undefined" && "gpu" in navigator;
    let device = "wasm";
    if (hasWebGpu) {
      try {
        const adapter = await navigator.gpu.requestAdapter();
        if (adapter) device = "webgpu";
      } catch {
        device = "wasm";
      }
    }

    const fileProgress = new Map();
    const onProgress = (info) => {
      if (!info || typeof info !== "object") return;
      if (info.status === "progress" && typeof info.progress === "number") {
        fileProgress.set(info.file || "model", info.progress);
        let sum = 0;
        for (const v of fileProgress.values()) sum += v;
        const pct = Math.min(99, Math.round(sum / Math.max(1, fileProgress.size)));
        self.postMessage({ type: "progress", progress: pct });
      }
    };

    try {
      const transcriber = await pipeline("automatic-speech-recognition", MODEL_ID, {
        dtype: device === "webgpu" ? { encoder_model: "fp32", decoder_model_merged: "q4" } : "q8",
        device,
        progress_callback: onProgress,
      });
      self.postMessage({ type: "ready", device });
      return transcriber;
    } catch (firstError) {
      if (device !== "webgpu") throw firstError;
      // Retry on WASM if WebGPU initialization failed on this GPU/driver.
      const transcriber = await pipeline("automatic-speech-recognition", MODEL_ID, {
        dtype: "q8",
        device: "wasm",
        progress_callback: onProgress,
      });
      self.postMessage({ type: "ready", device: "wasm" });
      return transcriber;
    }
  })().catch((error) => {
    transcriberPromise = null;
    throw error;
  });
  return transcriberPromise;
}

self.addEventListener("message", async (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;

  if (data.type === "load") {
    try {
      await loadTranscriber();
    } catch (error) {
      self.postMessage({
        type: "error",
        message: error instanceof Error ? error.message : "Could not load Whisper model.",
      });
    }
    return;
  }

  if (data.type === "transcribe") {
    const { id, audio, speaker, time } = data;
    transcribeQueue = transcribeQueue.then(async () => {
      try {
        const transcriber = await loadTranscriber();
        const result = await transcriber(audio, {
          chunk_length_s: 30,
          stride_length_s: 5,
          return_timestamps: false,
        });
        const text = cleanTranscript(Array.isArray(result) ? result.map((r) => r.text).join(" ") : result?.text);
        self.postMessage({ type: "transcript", id, text, speaker, time });
      } catch (error) {
        self.postMessage({
          type: "error",
          id,
          message: error instanceof Error ? error.message : "Whisper transcription failed.",
        });
      }
    });
  }
});
