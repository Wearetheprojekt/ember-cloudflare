import { ASSISTANT_ID, ASSISTANT_NAME, type User, type UserId } from "@ember/protocol";
import { isSpeaking, joinedHuddle } from "./huddle-store";

// Huddle transcription (100% bypassing Cloudflare Workers AI).
// Uses Groq's free-tier `whisper-large-v3-turbo` via `/api/huddles/transcribe` whenever `GROQ_API_KEY`
// is configured on the Worker, and falls back automatically to local in-browser Whisper (`/whisper-worker.js`).

export type TranscriberStatus = "idle" | "loading" | "recording" | "error";
export type TranscriberProvider = "groq" | "local";

export interface TranscriptEntry {
  id: string;
  time: string;
  speaker: string;
  text: string;
}

export interface HuddleTranscriptState {
  status: TranscriberStatus;
  /** Whether @ProjektBot has been invited into the huddle as a Fireflies-style AI notetaker. */
  botJoined: boolean;
  provider: TranscriberProvider | null;
  progress: number;
  device: string | null;
  entries: TranscriptEntry[];
  pendingChunks: number;
  error: string | null;
}

const TARGET_SAMPLE_RATE = 16_000;
const CHUNK_MAX_SECONDS_LOCAL = 12;
const CHUNK_MAX_SECONDS_GROQ = 18;
const SILENCE_FLUSH_SECONDS = 1.8;
const MIN_SPEECH_SECONDS_LOCAL = 2.5;
// Groq counts at least 10s per request, so waiting for ~8s of speech maximizes the 8 hrs/day free quota.
const MIN_SPEECH_SECONDS_GROQ = 8.0;
const SPEECH_RMS_THRESHOLD = 0.008;

const activeTracks = new Map<UserId, MediaStreamTrack>();
const listeners = new Set<() => void>();

let state: HuddleTranscriptState = {
  status: "idle",
  botJoined: false,
  provider: null,
  progress: 0,
  device: null,
  entries: [],
  pendingChunks: 0,
  error: null,
};

let worker: Worker | null = null;
let groqQueue: Promise<void> = Promise.resolve();
let providerCheck: Promise<TranscriberProvider> | null = null;
let audioContext: AudioContext | null = null;
let mixerNode: GainNode | null = null;
let processorNode: ScriptProcessorNode | null = null;
let silentGain: GainNode | null = null;
const connectedSources = new Map<UserId, MediaStreamAudioSourceNode>();

let pcmBuffers: Float32Array[] = [];
let bufferedSamples = 0;
let speechDetected = false;
let silenceSamples = 0;
let speakerCounts = new Map<UserId, number>();
let chunkSeq = 0;
let resolveSpeakerName: (user: User) => string = (user) => user.name;
let currentHuddleLabel = "Huddle";
let delivering = false;

function emit(patch: Partial<HuddleTranscriptState>) {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

/** Subscribes to huddle transcript state updates (`useSyncExternalStore`). */
export function watchHuddleTranscript(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Current huddle transcript state snapshot. */
export function huddleTranscriptState(): HuddleTranscriptState {
  return state;
}

/** Checks whether the server has `GROQ_API_KEY` configured, caching the result for this session. */
export function checkTranscriptionProvider(): Promise<TranscriberProvider> {
  if (providerCheck) return providerCheck;
  providerCheck = fetch("/api/huddles/transcribe/status", { credentials: "same-origin" })
    .then(async (res) => {
      if (!res.ok) return "local" as const;
      const data = (await res.json()) as { provider?: unknown };
      return data.provider === "groq" ? ("groq" as const) : ("local" as const);
    })
    .catch(() => "local" as const)
    .then((provider) => {
      emit({ provider });
      return provider;
    });
  return providerCheck;
}

/** Registers a huddle participant's audio track (local mic or remote peer) for mixing. */
export function registerHuddleAudioTrack(userId: UserId, track: MediaStreamTrack): void {
  activeTracks.set(userId, track);
  if (audioContext && mixerNode) attachTrack(userId, track);
}

/** Removes a participant's audio track when they leave or unplug their mic. */
export function unregisterHuddleAudioTrack(userId: UserId): void {
  activeTracks.delete(userId);
  detachTrack(userId);
}

/** Sets the display name of the active huddle (used as the heading when delivered to the host's DM). */
export function setHuddleTranscriptLabel(label: string): void {
  if (label.trim()) currentHuddleLabel = label.trim();
}

/** Resets all transcript state so every new huddle starts fresh with zero record of prior calls. */
export function resetHuddleTranscript(): void {
  stopHuddleTranscription(false);
  pcmBuffers = [];
  bufferedSamples = 0;
  speechDetected = false;
  silenceSamples = 0;
  speakerCounts = new Map();
  delivering = false;
  emit({ status: "idle", botJoined: false, entries: [], pendingChunks: 0, error: null });
}

/** Waits briefly for any in-flight transcription chunks to finish before delivering the final transcript. */
async function waitForPendingChunks(timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (state.pendingChunks > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/**
 * Stops transcribing, flushes any remaining speech, immediately delivers the full transcript to the
 * host's private DM with `@ProjektBot`, and clears local transcript state so no old record remains.
 */
export async function deliverTranscriptToHostDm(): Promise<{ roomId: string } | null> {
  if (delivering) return null;
  delivering = true;
  try {
    stopHuddleTranscription(true);
    await waitForPendingChunks();
    const entriesToSend = state.entries;
    if (entriesToSend.length === 0) {
      emit({ botJoined: false, entries: [], pendingChunks: 0, error: null });
      return null;
    }
    const label = currentHuddleLabel;
    // Clear immediately so a subsequent call never sees old entries.
    emit({ status: "idle", botJoined: false, entries: [], pendingChunks: 0, error: null });
    const res = await fetch("/api/huddles/transcribe/deliver", {
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomName: label, entries: entriesToSend }),
    });
    if (!res.ok) return null;
    return (await res.json()) as { roomId: string };
  } catch {
    return null;
  } finally {
    delivering = false;
  }
}

/**
 * Stops active recording and clears registered tracks when leaving a huddle. If the host recorded
 * a transcript during the call, immediately delivers it to their private DM with `@ProjektBot` and
 * wipes the local transcript so the next call starts clean.
 */
export function clearHuddleAudioTracks(): void {
  const hasContent = state.entries.length > 0 || state.pendingChunks > 0 || (speechDetected && bufferedSamples > 0);
  if (hasContent) {
    void deliverTranscriptToHostDm();
  } else {
    stopHuddleTranscription(false);
    emit({ status: "idle", botJoined: false, entries: [], pendingChunks: 0, error: null });
  }
  activeTracks.clear();
}

/** Invites @ProjektBot into the huddle as an AI notetaker and begins transcribing automatically. */
export function inviteProjektBotToHuddle(nameOf: (user: User) => string): void {
  if (!state.botJoined) emit({ botJoined: true });
  void startHuddleTranscription(nameOf);
}

/** Removes @ProjektBot from the huddle and stops transcribing. */
export function removeProjektBotFromHuddle(): void {
  stopHuddleTranscription();
  if (state.botJoined) emit({ botJoined: false });
}

/** Clears saved transcript entries. */
export function clearHuddleTranscript(): void {
  emit({ entries: [], error: null });
}

function attachTrack(userId: UserId, track: MediaStreamTrack) {
  detachTrack(userId);
  if (!audioContext || !mixerNode || track.readyState === "ended") return;
  try {
    const source = audioContext.createMediaStreamSource(new MediaStream([track]));
    source.connect(mixerNode);
    connectedSources.set(userId, source);
  } catch {
    // Ignore tracks the browser refuses to route into Web Audio.
  }
}

function detachTrack(userId: UserId) {
  const existing = connectedSources.get(userId);
  if (!existing) return;
  try {
    existing.disconnect();
  } catch {
    // Already disconnected.
  }
  connectedSources.delete(userId);
}

/** Downsamples audio to 16 kHz using boxcar averaging (anti-aliased) instead of naive point sampling. */
function downsampleTo16k(input: Float32Array, sourceRate: number): Float32Array<ArrayBuffer> {
  if (sourceRate === TARGET_SAMPLE_RATE) return new Float32Array(input);
  const ratio = sourceRate / TARGET_SAMPLE_RATE;
  const outputLength = Math.max(1, Math.floor(input.length / ratio));
  const output = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += input[j]!;
      count++;
    }
    output[i] = count > 0 ? sum / count : input[start]!;
  }
  return output;
}

/** Encodes 16 kHz mono Float32 samples into a compact 16-bit PCM WAV Blob for Groq Whisper. */
function encodeWav16k(samples: Float32Array): Blob {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, TARGET_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

function rmsOf(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    sum += s * s;
  }
  return Math.sqrt(sum / Math.max(1, samples.length));
}

function formatClock(date: Date): string {
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function dominantSpeakerName(): string {
  const huddle = joinedHuddle();
  if (!huddle) return "Speaker";
  let bestId: UserId | null = null;
  let bestCount = 0;
  for (const [userId, count] of speakerCounts) {
    if (count > bestCount) {
      bestCount = count;
      bestId = userId;
    }
  }
  if (bestId) {
    const match = huddle.people.find((p) => p.user.id === bestId);
    if (match) return resolveSpeakerName(match.user);
  }
  if (huddle.people.length === 1 && huddle.people[0]) return resolveSpeakerName(huddle.people[0].user);
  return "Huddle";
}

/** Builds a short spelling-hint prompt containing participant names for higher Groq accuracy. */
function transcriptionPrompt(): string {
  const huddle = joinedHuddle();
  const names = huddle ? huddle.people.map((p) => resolveSpeakerName(p.user)).filter(Boolean) : [];
  const unique = [...new Set(names)].slice(0, 12);
  const parts = ["ProjektChat", "The Projekt", ...unique];
  return `Team huddle. Speakers and terms: ${parts.join(", ")}.`;
}

function sampleActiveSpeakers() {
  const huddle = joinedHuddle();
  if (!huddle) return;
  for (const person of huddle.people) {
    if (!person.muted && isSpeaking(person.user.id)) {
      speakerCounts.set(person.user.id, (speakerCounts.get(person.user.id) ?? 0) + 1);
    }
  }
}

function appendEntry(id: string, time: string, speaker: string, text: string) {
  const pendingChunks = Math.max(0, state.pendingChunks - 1);
  const cleaned = text.trim();
  if (!cleaned) {
    emit({ pendingChunks });
    return;
  }
  const prev = state.entries.at(-1);
  // Merge consecutive chunks from the same speaker within the same minute for cleaner notes.
  const entries =
    prev && prev.speaker === speaker && prev.time === time
      ? [...state.entries.slice(0, -1), { ...prev, text: `${prev.text} ${cleaned}` }]
      : [...state.entries, { id, time, speaker, text: cleaned }];
  emit({ entries, pendingChunks, error: null });
}

function sendChunkToGroq(id: string, audio: Float32Array, speaker: string, time: string) {
  const wav = encodeWav16k(audio);
  const prompt = transcriptionPrompt();
  groqQueue = groqQueue.then(async () => {
    try {
      const form = new FormData();
      form.append("file", wav, `${id}.wav`);
      form.append("prompt", prompt);
      const res = await fetch("/api/huddles/transcribe", {
        method: "POST",
        credentials: "same-origin",
        body: form,
      });
      if (!res.ok) {
        let message = `Transcription failed (${res.status})`;
        try {
          const data = (await res.json()) as { error?: string };
          if (data?.error) message = data.error;
        } catch {
          // Ignore non-JSON error body.
        }
        emit({ pendingChunks: Math.max(0, state.pendingChunks - 1), error: message });
        return;
      }
      const data = (await res.json()) as { text?: string };
      appendEntry(id, time, speaker, data.text ?? "");
    } catch (error) {
      emit({
        pendingChunks: Math.max(0, state.pendingChunks - 1),
        error: error instanceof Error ? error.message : "Could not reach transcription service.",
      });
    }
  });
}

function flushBuffer() {
  if (bufferedSamples === 0 || !speechDetected) {
    pcmBuffers = [];
    bufferedSamples = 0;
    speechDetected = false;
    silenceSamples = 0;
    speakerCounts = new Map();
    return;
  }
  const merged = new Float32Array(bufferedSamples);
  let offset = 0;
  for (const chunk of pcmBuffers) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  const speaker = dominantSpeakerName();
  const time = formatClock(new Date());
  const id = `chunk-${++chunkSeq}`;

  pcmBuffers = [];
  bufferedSamples = 0;
  speechDetected = false;
  silenceSamples = 0;
  speakerCounts = new Map();

  if (state.provider === "groq") {
    emit({ pendingChunks: state.pendingChunks + 1 });
    sendChunkToGroq(id, merged, speaker, time);
    return;
  }
  if (!worker) return;
  emit({ pendingChunks: state.pendingChunks + 1 });
  worker.postMessage({ type: "transcribe", id, audio: merged, speaker, time }, [merged.buffer]);
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const created = new Worker("/whisper-worker.js", { type: "module" });
  created.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object") return;

    if (data.type === "status" && data.status === "loading") {
      emit({ status: "loading", progress: typeof data.progress === "number" ? data.progress : 0, error: null });
      return;
    }
    if (data.type === "progress" && typeof data.progress === "number") {
      emit({ progress: data.progress });
      return;
    }
    if (data.type === "ready") {
      const device = typeof data.device === "string" ? data.device : "wasm";
      emit({ device, progress: 100, ...(state.status === "loading" && { status: "recording" }) });
      return;
    }
    if (data.type === "transcript") {
      const text = typeof data.text === "string" ? data.text : "";
      const speaker = typeof data.speaker === "string" ? data.speaker : "Speaker";
      const time = typeof data.time === "string" ? data.time : formatClock(new Date());
      const id = typeof data.id === "string" ? data.id : crypto.randomUUID();
      appendEntry(id, time, speaker, text);
      return;
    }
    if (data.type === "error") {
      const message = typeof data.message === "string" ? data.message : "Whisper transcription failed.";
      const pendingChunks = data.id ? Math.max(0, state.pendingChunks - 1) : state.pendingChunks;
      emit({ status: state.status === "loading" ? "error" : state.status, error: message, pendingChunks });
    }
  });
  created.addEventListener("error", () => {
    emit({ status: "error", error: "Could not start local Whisper worker." });
  });
  worker = created;
  return created;
}

/** Starts huddle transcription (Groq Whisper Large-v3-Turbo when configured, else local in-browser Whisper). */
export async function startHuddleTranscription(nameOf: (user: User) => string): Promise<void> {
  if (state.status === "recording" || state.status === "loading") return;
  if (typeof window === "undefined" || !("AudioContext" in window)) {
    emit({ status: "error", error: "This browser doesn't support audio capture." });
    return;
  }
  resolveSpeakerName = nameOf;
  emit({ status: "loading", error: null });

  const provider = await checkTranscriptionProvider();
  if (provider === "local") {
    if (!("Worker" in window)) {
      emit({ status: "error", error: "This browser doesn't support local audio transcription." });
      return;
    }
    emit({ status: state.device ? "recording" : "loading" });
    ensureWorker().postMessage({ type: "load" });
  } else {
    emit({ status: "recording", device: "groq" });
  }

  try {
    const ctx = new AudioContext();
    const mixer = ctx.createGain();
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    const silent = ctx.createGain();
    silent.gain.value = 0;

    audioContext = ctx;
    mixerNode = mixer;
    processorNode = processor;
    silentGain = silent;

    mixer.connect(processor);
    processor.connect(silent);
    silent.connect(ctx.destination);

    for (const [userId, track] of activeTracks) attachTrack(userId, track);

    const maxSeconds = provider === "groq" ? CHUNK_MAX_SECONDS_GROQ : CHUNK_MAX_SECONDS_LOCAL;
    const minSpeechSeconds = provider === "groq" ? MIN_SPEECH_SECONDS_GROQ : MIN_SPEECH_SECONDS_LOCAL;

    processor.onaudioprocess = (event: AudioProcessingEvent) => {
      const input = event.inputBuffer.getChannelData(0);
      const downsampled = downsampleTo16k(input, ctx.sampleRate);
      const level = rmsOf(downsampled);
      const isLoud = level >= SPEECH_RMS_THRESHOLD;

      if (isLoud) {
        speechDetected = true;
        silenceSamples = 0;
        sampleActiveSpeakers();
      } else if (speechDetected) {
        silenceSamples += downsampled.length;
      }

      if (speechDetected) {
        pcmBuffers.push(downsampled);
        bufferedSamples += downsampled.length;
      }

      const bufferedSeconds = bufferedSamples / TARGET_SAMPLE_RATE;
      const silenceSeconds = silenceSamples / TARGET_SAMPLE_RATE;
      if (bufferedSeconds >= maxSeconds || (bufferedSeconds >= minSpeechSeconds && silenceSeconds >= SILENCE_FLUSH_SECONDS)) {
        flushBuffer();
      }
    };

    if (ctx.state !== "running") void ctx.resume().catch(() => {});
  } catch (error) {
    emit({ status: "error", error: error instanceof Error ? error.message : "Could not capture huddle audio." });
  }
}

/** Stops capturing huddle audio and optionally flushes any remaining speech buffer. */
export function stopHuddleTranscription(flush = true): void {
  if (flush) flushBuffer();
  for (const userId of [...connectedSources.keys()]) detachTrack(userId);
  try {
    processorNode?.disconnect();
    mixerNode?.disconnect();
    silentGain?.disconnect();
  } catch {
    // Ignore disconnect errors during teardown.
  }
  void audioContext?.close().catch(() => {});
  audioContext = null;
  mixerNode = null;
  processorNode = null;
  silentGain = null;
  if (state.status === "recording" || state.status === "loading") emit({ status: "idle" });
}

/** Formats transcript entries as clean Markdown text for copying. */
export function formatTranscriptMarkdown(entries: readonly TranscriptEntry[]): string {
  return entries.map((e) => `**[${e.time}] ${e.speaker}:** ${e.text}`).join("\n");
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Builds an HTML message body that mentions `@ProjektBot` (xAI Grok) with the huddle transcript so
 * `@ProjektBot` replies in the huddle thread with structured meeting notes and action items.
 */
export function buildSummaryMessageHtml(entries: readonly TranscriptEntry[]): string {
  const mention = `<action-text-attachment sgid="${ASSISTANT_ID}" content-type="application/vnd.actiontext.mention" content="@${escapeHtml(ASSISTANT_NAME)}"></action-text-attachment>`;
  const lines = entries.map((e) => `<li><strong>[${escapeHtml(e.time)}] ${escapeHtml(e.speaker)}:</strong> ${escapeHtml(e.text)}</li>`).join("");
  return `<p>${mention} Please turn this huddle transcript into structured meeting notes with <strong>Summary</strong>, <strong>Key Decisions</strong>, and <strong>Action Items (with owners)</strong>:</p><ul>${lines}</ul>`;
}
