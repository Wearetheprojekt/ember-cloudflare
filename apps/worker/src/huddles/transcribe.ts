import { ASSISTANT_ID, ASSISTANT_NAME } from "@ember/protocol";
import { credentialsOf } from "../auth";
import type { Env } from "../env";
import { workspace } from "../workspace";

// Direct Groq Whisper Large-v3-Turbo transcription for huddles (bypasses Cloudflare Workers AI).
// Requires `GROQ_API_KEY` set as a Cloudflare Worker secret; when unset, clients fall back to local
// in-browser Whisper.

const GROQ_TRANSCRIPTIONS_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
// Full whisper-large-v3 (same 8 hrs/day free tier on Groq, higher accuracy on diverse accents & names than turbo).
const GROQ_MODEL = "whisper-large-v3";
/** 4 MiB covers ~2 minutes of 16 kHz 16-bit mono WAV audio. */
const MAX_AUDIO_BYTES = 4 * 1024 * 1024;
const MAX_PROMPT_LENGTH = 500;
const DEADLINE_MS = 25_000;

const problem = (status: number, error: string) => Response.json({ error }, { status });

const groqKeyOf = (env: Env): string | null => {
  const key = env.GROQ_API_KEY?.trim();
  return key ? key : null;
};

/** Strips common Whisper silence/hallucination artifacts. */
function cleanText(raw: string): string {
  return raw
    .replace(/\[(?:BLANK_AUDIO|SILENCE|MUSIC|APPLAUSE|LAUGHTER|NOISE|INAUDIBLE)\]/gi, "")
    .replace(/\((?:silence|music|applause|laughter|inaudible|background noise)\)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** `GET /api/huddles/transcribe/status`: tells signed-in clients whether Groq Whisper is configured. */
export async function transcriptionStatus(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const me = credentials && (await workspace(env).me(credentials));
  if (!me) return problem(401, "Not signed in");
  return Response.json(
    { provider: groqKeyOf(env) ? "groq" : "local", model: groqKeyOf(env) ? GROQ_MODEL : "whisper-tiny.en" },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * `POST /api/huddles/transcribe`: accepts a `multipart/form-data` audio chunk (`file` + optional `prompt`)
 * from a signed-in user and forwards it directly to Groq's `whisper-large-v3-turbo` endpoint.
 */
export async function transcribeHuddleAudio(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const me = credentials && (await workspace(env).me(credentials));
  if (!me) return problem(401, "Not signed in");

  const apiKey = groqKeyOf(env);
  if (!apiKey) return problem(503, "Groq transcription is not configured (GROQ_API_KEY is not set)");

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return problem(400, "Expected multipart/form-data with an audio file");
  }

  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) return problem(400, "Audio file is missing");
  if (file.size > MAX_AUDIO_BYTES) return problem(413, "Audio chunk is too large");

  const rawPrompt = form.get("prompt");
  const prompt = typeof rawPrompt === "string" ? rawPrompt.trim().slice(0, MAX_PROMPT_LENGTH) : "";

  const upstream = new FormData();
  upstream.append("file", file, file.name || "huddle.wav");
  upstream.append("model", GROQ_MODEL);
  upstream.append("language", "en");
  upstream.append("response_format", "json");
  upstream.append("temperature", "0");
  if (prompt) upstream.append("prompt", prompt);

  let response: Response;
  try {
    response = await fetch(GROQ_TRANSCRIPTIONS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: upstream,
      signal: AbortSignal.timeout(DEADLINE_MS),
    });
  } catch (error) {
    const message = error instanceof Error && error.name === "TimeoutError" ? "Groq transcription timed out" : "Could not reach Groq transcription API";
    return problem(502, message);
  }

  if (!response.ok) {
    let detail = `Groq API error (${response.status})`;
    try {
      const errJson = (await response.json()) as { error?: { message?: string } };
      if (errJson?.error?.message) detail = errJson.error.message;
    } catch {
      // Ignore unparseable upstream error body.
    }
    return problem(response.status === 429 ? 429 : 502, detail);
  }

  const data = (await response.json()) as { text?: unknown };
  const text = typeof data.text === "string" ? cleanText(data.text) : "";
  return Response.json({ text }, { headers: { "Cache-Control": "no-store" } });
}

interface TranscriptEntryInput {
  time: string;
  speaker: string;
  text: string;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * `POST /api/huddles/transcribe/deliver`: delivers a finished huddle transcript straight into the
 * caller's private 1-on-1 DM with `@ProjektBot` so only the huddle host receives it privately.
 */
export async function deliverHuddleTranscript(request: Request, env: Env): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const me = credentials && (await workspace(env).me(credentials));
  if (!credentials || !me) return problem(401, "Not signed in");

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return problem(400, "Expected JSON body");
  }
  const body = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
  const roomName = typeof body.roomName === "string" && body.roomName.trim() ? body.roomName.trim().slice(0, 120) : "Huddle";
  const rawEntries = Array.isArray(body.entries) ? body.entries : [];
  const entries: TranscriptEntryInput[] = [];
  for (const item of rawEntries) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const text = typeof rec.text === "string" ? rec.text.trim() : "";
    if (!text) continue;
    entries.push({
      time: typeof rec.time === "string" ? rec.time.slice(0, 32) : "",
      speaker: typeof rec.speaker === "string" && rec.speaker.trim() ? rec.speaker.trim().slice(0, 80) : "Speaker",
      text: text.slice(0, 2000),
    });
  }
  if (entries.length === 0) return problem(422, "Transcript is empty");

  const started = await workspace(env).startDirect(credentials, [ASSISTANT_ID]);
  if (!started) return problem(401, "Not signed in");
  if ("refusedBy" in started) return problem(403, `Could not open direct message with ${ASSISTANT_NAME}`);

  const dmRoomId = started.room.id;
  const items = entries
    .map((e) => `<li><strong>${e.time ? `[${escapeHtml(e.time)}] ` : ""}${escapeHtml(e.speaker)}:</strong> ${escapeHtml(e.text)}</li>`)
    .join("");
  const html = `<p><strong>Huddle Transcript — ${escapeHtml(roomName)}</strong></p><ul>${items}</ul>`;

  const posted = await env.CHAT_ROOM.getByName(dmRoomId).createBotMessage(
    dmRoomId,
    { bot: { id: ASSISTANT_ID, name: ASSISTANT_NAME }, authorizedAt: Date.now() },
    html,
  );
  if (!posted || typeof posted === "string") {
    return problem(500, typeof posted === "string" ? posted : "Could not deliver huddle transcript");
  }
  return Response.json({ roomId: dmRoomId }, { status: 201, headers: { "Cache-Control": "no-store" } });
}
