import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ASSISTANT_NAME, type Me, type Room } from "@ember/protocol";
import { CheckCircle, Copy, Page, Sparks, Trash, WarningTriangle, Xmark } from "@/components/icons/iconoir";
import { useNameOf } from "@/hooks/use-directory";
import { useRoomApart } from "@/hooks/use-room-apart";
import {
  buildSummaryMessageHtml,
  checkTranscriptionProvider,
  clearHuddleTranscript,
  formatTranscriptMarkdown,
  huddleTranscriptState,
  removeProjektBotFromHuddle,
  startHuddleTranscription,
  watchHuddleTranscript,
} from "@/lib/huddle-transcriber";
import { cn } from "@/lib/utils";

interface Props {
  room: Room;
  me: Me;
  /** The room's message of the huddle, so summaries post neatly into the huddle's thread. */
  messageId?: string;
  onClose: () => void;
  /** Opens the huddle thread after posting so the user can watch @ProjektBot reply. */
  onShowThread?: () => void;
}

/**
 * Local in-browser Whisper transcription panel for a huddle. Runs open-source Whisper entirely on the
 * user's device (bypassing Cloudflare Workers AI) and lets anyone send the transcript to @ProjektBot
 * (xAI Grok) to post structured meeting notes into the huddle's thread.
 */
export function HuddleTranscript({ room, me, messageId, onClose, onShowThread }: Props) {
  const transcript = useSyncExternalStore(watchHuddleTranscript, huddleTranscriptState);
  const nameOf = useNameOf();
  const { frames, status: roomStatus } = useRoomApart(room.id, me.id);
  const [copied, setCopied] = useState(false);
  const [sent, setSent] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void checkTranscriptionProvider();
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [transcript.entries.length]);

  const recording = transcript.status === "recording";
  const loading = transcript.status === "loading";
  const hasEntries = transcript.entries.length > 0;
  const usingGroq = transcript.provider === "groq";

  const toggleRecording = () => {
    if (recording || loading) removeProjektBotFromHuddle();
    else void startHuddleTranscription(nameOf);
  };

  const copyTranscript = async () => {
    if (!hasEntries) return;
    try {
      await navigator.clipboard.writeText(formatTranscriptMarkdown(transcript.entries));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable.
    }
  };

  const summarizeWithBot = () => {
    if (!hasEntries || roomStatus !== "open") return;
    if (recording || loading || transcript.botJoined) removeProjektBotFromHuddle();
    const body = buildSummaryMessageHtml(transcript.entries);
    const ok = frames.send({
      type: "message.create",
      clientMessageId: crypto.randomUUID(),
      body,
      ...(messageId !== undefined && { parentId: messageId, alsoSend: false }),
    });
    if (ok) {
      setSent(true);
      setTimeout(() => setSent(false), 3500);
      onShowThread?.();
    }
  };

  return (
    <aside
      aria-label="Huddle notes"
      className="flex w-[340px] shrink-0 flex-col border-l bg-background max-md:absolute max-md:inset-0 max-md:z-30 max-md:w-full max-md:border-l-0"
    >
      <header className="flex min-h-[52px] items-center gap-2 border-b py-2 pr-2.5 pl-4">
        <Page className="size-4 shrink-0 text-muted-foreground" />
        <h3 className="text-[15px] leading-[1.4] font-[650]">Huddle notes</h3>
        {recording && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-positive/15 px-2 py-0.5 text-[11px] font-semibold text-positive">
            <span className="size-1.5 animate-pulse rounded-full bg-positive" />
            Live
          </span>
        )}
        <button type="button" title="Close notes" aria-label="Close notes" onClick={onClose} className="ml-auto grid size-9 cursor-pointer place-items-center rounded-[10px] hover:bg-hover">
          <Xmark className="size-5" />
        </button>
      </header>

      <div className="flex items-center gap-2 border-b bg-surface px-4 py-2.5">
        <button
          type="button"
          onClick={toggleRecording}
          className={cn(
            "inline-flex h-8 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold transition-colors",
            recording || loading ? "bg-negative-button text-white hover:brightness-90" : "bg-primary text-primary-foreground hover:opacity-90",
          )}
        >
          {loading ? `Loading Whisper… ${transcript.progress}%` : recording ? "Stop transcribing" : "Start transcribing"}
        </button>
        {hasEntries && (
          <>
            <button
              type="button"
              title="Copy transcript"
              aria-label="Copy transcript"
              onClick={() => void copyTranscript()}
              className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg border bg-background text-foreground hover:bg-hover"
            >
              {copied ? <CheckCircle className="size-4 text-positive" /> : <Copy className="size-4" />}
            </button>
            {!recording && !loading && (
              <button
                type="button"
                title="Clear transcript"
                aria-label="Clear transcript"
                onClick={clearHuddleTranscript}
                className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg border bg-background text-muted-foreground hover:bg-hover hover:text-foreground"
              >
                <Trash className="size-4" />
              </button>
            )}
          </>
        )}
      </div>

      {transcript.error && (
        <div role="alert" className="mx-4 mt-3 flex items-start gap-2 rounded-lg border border-auth-error-border bg-auth-error-background px-3 py-2 text-xs text-auth-error">
          <WarningTriangle className="mt-0.5 size-4 shrink-0" />
          <span>{transcript.error}</span>
        </div>
      )}

      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {!hasEntries ? (
          <div className="flex h-full flex-col items-center justify-center text-center text-sm text-muted-foreground">
            <p className="font-medium text-foreground">{usingGroq ? "Groq Whisper Large-v3" : "Local Whisper transcription"}</p>
            <p className="mt-1 max-w-[26ch] text-xs leading-5">
              {usingGroq
                ? "High-accuracy huddle transcription powered directly by Groq Whisper (no Cloudflare Workers AI)."
                : "Runs open-source Whisper directly in your browser (no Cloudflare Workers AI). Add GROQ_API_KEY in Cloudflare for Whisper Large-v3-Turbo."}
            </p>
          </div>
        ) : (
          <ul className="flex flex-col gap-2.5 text-[13px] leading-5">
            {transcript.entries.map((entry) => (
              <li key={entry.id} className="rounded-lg bg-surface px-3 py-2">
                <div className="mb-0.5 flex items-baseline justify-between gap-2">
                  <span className="font-semibold text-foreground">{entry.speaker}</span>
                  <span className="text-[11px] text-muted-foreground">{entry.time}</span>
                </div>
                <p className="text-message-ink">{entry.text}</p>
              </li>
            ))}
          </ul>
        )}
        {transcript.pendingChunks > 0 && <p className="mt-2 text-center text-xs text-muted-foreground">{usingGroq ? "Transcribing with Groq Whisper…" : "Transcribing audio locally…"}</p>}
      </div>

      <div className="border-t bg-surface p-3">
        <button
          type="button"
          disabled={!hasEntries || roomStatus !== "open"}
          onClick={summarizeWithBot}
          className="inline-flex h-9 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-foreground px-3 text-[13px] font-semibold text-background hover:opacity-90 disabled:cursor-default disabled:opacity-40"
        >
          {sent ? (
            <>
              <CheckCircle className="size-4" />
              Sent to @{ASSISTANT_NAME}
            </>
          ) : (
            <>
              <Sparks className="size-4" />
              Summarize with @{ASSISTANT_NAME}
            </>
          )}
        </button>
        <p className="mt-1.5 text-center text-[11px] text-muted-foreground">
          {usingGroq
            ? "Powered by Groq Whisper Large-v3"
            : transcript.device
              ? `Running locally on ${transcript.device.toUpperCase()}`
              : "100% local in-browser Whisper"}
        </p>
      </div>
    </aside>
  );
}
