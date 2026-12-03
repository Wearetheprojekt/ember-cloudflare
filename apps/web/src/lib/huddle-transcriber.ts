import { ASSISTANT_ID, ASSISTANT_NAME, type User, type UserId } from "@ember/protocol";
import { isSpeaking, joinedHuddle } from "./huddle-store";

// Local in-browser Whisper transcription for Huddles.
// Captures the huddle's mixed WebRTC audio (local mic + remote participants), downsamples to 16 kHz mono,
// and transcribes locally in `/whisper-worker.js` using open-source Whisper (zero Cloudflare Workers AI).

export type TranscriberStatus = "idle" | "loading" | "recording" | "error";

export interface TranscriptEntry {
  id: string;
  time: string;
  speaker: string;
  text: string;
}

export interface HuddleTranscriptState {
  status: TranscriberStatus;
  progress: number;
  device: string | null;
  entries: TranscriptEntry[];
  pendingChunks: number;
  error: string | null;
}

const TARGET_SAMPLE_RATE = 16_000;
const CHUNK_MAX_SECONDS = 12;
const SILENCE_FLUSH_SECONDS = 1.8;
const MIN_SPEECH_SECONDS = 2.5;
const SPEECH_RMS_THRESHOLD = 0.008;

const activeTracks = new Map<UserId, MediaStreamTrack>();
const listeners = new Set<() => void>();

let state: HuddleTranscriptState = {
  status: "idle",
  progress: 0,
  device: null,
  entries: [],
  pendingChunks: 0,
  error: null,
};

let worker: Worker | null = null;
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

/** Stops active recording and clears registered tracks when leaving a huddle. */
export function clearHuddleAudioTracks(): void {
  stopHuddleTranscription();
  activeTracks.clear();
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

function downsampleTo16k(input: Float32Array, sourceRate: number): Float32Array {
  if (sourceRate === TARGET_SAMPLE_RATE) return new Float32Array(input);
  const ratio = sourceRate / TARGET_SAMPLE_RATE;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const pos = i * ratio;
    const index = Math.floor(pos);
    const frac = pos - index;
    const next = Math.min(index + 1, input.length - 1);
    output[i] = input[index]! * (1 - frac) + input[next]! * frac;
  }
  return output;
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

function sampleActiveSpeakers() {
  const huddle = joinedHuddle();
  if (!huddle) return;
  for (const person of huddle.people) {
    if (!person.muted && isSpeaking(person.user.id)) {
      speakerCounts.set(person.user.id, (speakerCounts.get(person.user.id) ?? 0) + 1);
    }
  }
}

function flushBuffer() {
  if (!worker || bufferedSamples === 0 || !speechDetected) {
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
      const text = typeof data.text === "string" ? data.text.trim() : "";
      const speaker = typeof data.speaker === "string" ? data.speaker : "Speaker";
      const time = typeof data.time === "string" ? data.time : formatClock(new Date());
      const id = typeof data.id === "string" ? data.id : crypto.randomUUID();
      const pendingChunks = Math.max(0, state.pendingChunks - 1);
      if (!text) {
        emit({ pendingChunks });
        return;
      }
      const prev = state.entries.at(-1);
      // Merge consecutive chunks from the same speaker within the same minute for cleaner notes.
      const entries =
        prev && prev.speaker === speaker && prev.time === time
          ? [...state.entries.slice(0, -1), { ...prev, text: `${prev.text} ${text}` }]
          : [...state.entries, { id, time, speaker, text }];
      emit({ entries, pendingChunks, error: null });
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

/** Starts local in-browser Whisper transcription of the current huddle's audio. */
export function startHuddleTranscription(nameOf: (user: User) => string): void {
  if (state.status === "recording" || state.status === "loading") return;
  if (typeof window === "undefined" || !("AudioContext" in window) || !("Worker" in window)) {
    emit({ status: "error", error: "This browser doesn't support local audio transcription." });
    return;
  }
  resolveSpeakerName = nameOf;
  emit({ status: state.device ? "recording" : "loading", error: null });

  const w = ensureWorker();
  w.postMessage({ type: "load" });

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
      if (bufferedSeconds >= CHUNK_MAX_SECONDS || (bufferedSeconds >= MIN_SPEECH_SECONDS && silenceSeconds >= SILENCE_FLUSH_SECONDS)) {
        flushBuffer();
      }
    };

    if (ctx.state !== "running") void ctx.resume().catch(() => {});
  } catch (error) {
    emit({ status: "error", error: error instanceof Error ? error.message : "Could not capture huddle audio." });
  }
}

/** Stops capturing huddle audio and flushes any remaining speech buffer to Whisper. */
export function stopHuddleTranscription(): void {
  flushBuffer();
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
