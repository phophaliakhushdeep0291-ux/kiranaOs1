import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  lazy,
  Suspense,
} from "react";
import { useLocation } from "wouter";
import { Bot, GripVertical, Mic, MicOff, SendHorizonal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { openAssistantCommand } from "@/features/core/assistant/task-commands";
import { executeVoiceAction } from "./voice-actions";
import { parseLocalVoiceIntent, parseSpokenNavigation } from "./voice-command-parser";
import { useAppLanguage } from "@/features/core/settings/i18n";
import { createOneShotRecognition, getSpeechRecognitionConstructor, shouldAcceptFinalTranscript, speechRecognitionLocale, voiceTranscriptKey } from "./voice-recognition";
import type { SpeechRecognitionLike, VoiceIntent, VoiceToastPayload } from "./voice-types";
import { AssistantLanguageSelect } from "@/features/core/assistant/AssistantLanguageSelect";
import { useAssistantLanguage } from "@/features/core/assistant/use-assistant-language";
import { backendTranscriptionErrorMessage, startBackendTranscription, type BackendTranscriptionSession } from "./backend-transcription";
import { submitAiFeedback, type AiFeedbackOutcome } from "@/lib/ai/ai-feedback-client";
import { selectedMicrophone, type MicrophoneFeedback } from "./microphone-input";
const MicrophoneInput = lazy(() => import("./MicrophoneInput"));

type AssistantPosition = { x: number; y: number };

const VOICE_ASSISTANT_POSITION_KEY = "kirana:voice-assistant-position";
const FLOATING_MARGIN = 12;
const MOBILE_BOTTOM_NAV_OFFSET = 110;

function getFloatingBottomOffset(): number {
  if (typeof window === "undefined") return FLOATING_MARGIN + 4;
  return window.innerWidth < 1024 ? MOBILE_BOTTOM_NAV_OFFSET : FLOATING_MARGIN + 4;
}

function readStoredAssistantPosition(): AssistantPosition | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(VOICE_ASSISTANT_POSITION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AssistantPosition>;
    if (typeof parsed.x !== "number" || typeof parsed.y !== "number") return null;
    if (!Number.isFinite(parsed.x) || !Number.isFinite(parsed.y)) return null;
    return { x: parsed.x, y: parsed.y };
  } catch {
    return null;
  }
}

function clampAssistantPosition(position: AssistantPosition, width: number, height: number): AssistantPosition {
  if (typeof window === "undefined") return position;
  const safeWidth = Math.max(1, width);
  const safeHeight = Math.max(1, height);
  const maxX = Math.max(FLOATING_MARGIN, window.innerWidth - safeWidth - FLOATING_MARGIN);
  const maxY = Math.max(FLOATING_MARGIN, window.innerHeight - safeHeight - getFloatingBottomOffset());
  return {
    x: Math.min(Math.max(FLOATING_MARGIN, Math.round(position.x)), maxX),
    y: Math.min(Math.max(FLOATING_MARGIN, Math.round(position.y)), maxY),
  };
}

function saveAssistantPosition(position: AssistantPosition): void {
  try {
    window.localStorage.setItem(VOICE_ASSISTANT_POSITION_KEY, JSON.stringify(position));
  } catch {
    // Position is only a UI preference.
  }
}

export function VoiceAssistant() {
  const [assistantLanguage, setAssistantLanguage] = useAssistantLanguage();
  const [location, setLocation] = useLocation();
  const { toast } = useToast();
  const { t } = useAppLanguage();
  const [open, setOpen] = useState(false);
  const [command, setCommand] = useState("");
  const [listening, setListening] = useState(false);
  const [status, setStatus] = useState(t("assistant.inputPlaceholder"));
  const [feedbackTarget, setFeedbackTarget] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<AiFeedbackOutcome | "submitting" | "failed" | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const backendRecordingRef = useRef<BackendTranscriptionSession | null>(null);
  const pendingMicRef = useRef<AbortController | null>(null);
  const [startingMic, setStartingMic] = useState(false);
  const [microphoneInput, setMicrophoneInput] = useState<MicrophoneFeedback | null>(null);
  const [transcribing, setTranscribing] = useState(false);
  const preferBackendRecordingRef = useRef(false);
  const lastCapturedTranscriptRef = useRef<{ key: string; at: number } | null>(null);
  const lastProcessedTranscriptRef = useRef<{ key: string; at: number } | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const livePositionRef = useRef<AssistantPosition | null>(null);
  const dragFrameRef = useRef<number | null>(null);
  const suppressMicClickRef = useRef(false);
  const [position, setPosition] = useState<AssistantPosition | null>(readStoredAssistantPosition);
  const [dragging, setDragging] = useState(false);
  const Recognition = useMemo(() => getSpeechRecognitionConstructor(), []);
  const floatingStyle = useMemo<CSSProperties>(() => {
    if (!position) return { bottom: getFloatingBottomOffset(), right: FLOATING_MARGIN + 4 };
    return { left: position.x, top: position.y };
  }, [position]);
  const assistantIsIdle = !open && !dragging;

  useEffect(() => {
    livePositionRef.current = position;
  }, [position]);

  useEffect(() => {
    return () => {
      if (dragFrameRef.current !== null) window.cancelAnimationFrame(dragFrameRef.current);
      recognitionRef.current?.abort?.();
      pendingMicRef.current?.abort();
      backendRecordingRef.current?.cancel();
    };
  }, []);

  useEffect(() => {
    const clampCurrentPosition = () => {
      const current = livePositionRef.current;
      const rect = containerRef.current?.getBoundingClientRect();
      if (!current || !rect) return;
      const next = clampAssistantPosition(current, rect.width, rect.height);
      livePositionRef.current = next;
      setPosition(next);
      saveAssistantPosition(next);
    };

    clampCurrentPosition();
    window.addEventListener("resize", clampCurrentPosition);
    return () => window.removeEventListener("resize", clampCurrentPosition);
  }, [open]);

  const showToast = (payload: VoiceToastPayload) => toast(payload);

  const handleMovePointerDown = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    const container = containerRef.current;
    if (!container) return;

    const draggingFromMic = event.currentTarget.dataset.voiceMic === "true";
    if (!draggingFromMic) event.preventDefault();
    event.stopPropagation();
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Window-level pointer listeners below keep dragging functional when an
      // embedded browser exposes pointer capture but rejects the active pointer.
    }

    const rect = container.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const offsetX = event.clientX - rect.left;
    const offsetY = event.clientY - rect.top;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    let dragStarted = !draggingFromMic;

    const startDrag = () => {
      document.body.style.cursor = "grabbing";
      document.body.style.userSelect = "none";
      setDragging(true);
    };

    if (dragStarted) startDrag();

    const updatePosition = (next: AssistantPosition) => {
      livePositionRef.current = next;
      if (dragFrameRef.current !== null) return;
      dragFrameRef.current = window.requestAnimationFrame(() => {
        dragFrameRef.current = null;
        setPosition(livePositionRef.current);
      });
    };

    const handlePointerMove = (moveEvent: PointerEvent) => {
      if (!dragStarted) {
        const distance = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY);
        if (distance < 5) return;
        dragStarted = true;
        suppressMicClickRef.current = true;
        startDrag();
      }
      moveEvent.preventDefault();
      updatePosition(clampAssistantPosition(
        { x: moveEvent.clientX - offsetX, y: moveEvent.clientY - offsetY },
        rect.width,
        rect.height,
      ));
    };

    const finishPointerInteraction = () => {
      if (dragFrameRef.current !== null) {
        window.cancelAnimationFrame(dragFrameRef.current);
        dragFrameRef.current = null;
      }
      if (dragStarted) {
        const next = livePositionRef.current ?? clampAssistantPosition({ x: rect.left, y: rect.top }, rect.width, rect.height);
        setPosition(next);
        saveAssistantPosition(next);
        setDragging(false);
        document.body.style.cursor = previousCursor;
        document.body.style.userSelect = previousUserSelect;
      }
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", finishPointerInteraction);
      window.removeEventListener("pointercancel", finishPointerInteraction);
      if (draggingFromMic && dragStarted) {
        window.setTimeout(() => { suppressMicClickRef.current = false; }, 0);
      }
    };

    if (dragStarted) updatePosition(clampAssistantPosition({ x: rect.left, y: rect.top }, rect.width, rect.height));
    window.addEventListener("pointermove", handlePointerMove, { passive: false });
    window.addEventListener("pointerup", finishPointerInteraction, { once: true });
    window.addEventListener("pointercancel", finishPointerInteraction, { once: true });
  }, []);

  function stopMic() {
    if (startingMic) { pendingMicRef.current?.abort(); recognitionRef.current?.abort?.(); setStartingMic(false); return; }
    if (backendRecordingRef.current) {
      setStatus("Recording stopped. Transcribing securely...");
      backendRecordingRef.current.stop();
      return;
    }
    recognitionRef.current?.stop?.();
    recognitionRef.current = null;
    setListening(false);
  }

  async function startBackendMic() {
    setOpen(true);
    if (pendingMicRef.current) return;
    const request = new AbortController();
    pendingMicRef.current = request;
    setStartingMic(true);
    setStatus("Requesting microphone access for cloud transcription...");
    try {
      backendRecordingRef.current = await startBackendTranscription({
        onInput: setMicrophoneInput,
        onStart: () => {
          setStartingMic(false);
          setListening(true);
          setStatus("Recording securely. Speak one command, then press Stop. Auto-stops after 15 seconds.");
        },
        onTranscribing: () => {
          setListening(false);
          setTranscribing(true);
          setStatus(t("assistant.transcribingAny"));
        },
        onTranscript: ({ transcript, provider }) => {
          const now = Date.now();
          if (!shouldAcceptFinalTranscript(transcript, lastCapturedTranscriptRef.current, now)) {
            setStatus("Duplicate voice result ignored. Review the captured command and press Run.");
            return;
          }
          lastCapturedTranscriptRef.current = { key: voiceTranscriptKey(transcript), at: now };
          setCommand(transcript);
          setStatus(`Command captured with ${provider}. Review it and press Run.`);
        },
        onError: (message) => {
          setStatus(message);
          toast({ title: "Voice assistant", description: message, variant: "destructive" });
        },
        onEnd: () => {
          backendRecordingRef.current = null;
          setListening(false);
          setTranscribing(false);
          setMicrophoneInput(null);
        },
      }, undefined, assistantLanguage, request.signal);
    } catch (error) {
      if (request.signal.aborted) return;
      const message = backendTranscriptionErrorMessage(error);
      backendRecordingRef.current = null;
      setListening(false);
      setStatus(message);
      toast({ title: "Voice assistant", description: message, variant: "destructive" });
    } finally { pendingMicRef.current = null; setStartingMic(false); }
  }

  function startMic() {
    setOpen(true);
    if (listening || startingMic) {
      stopMic();
      return;
    }
    if (backendRecordingRef.current) return;
    if (import.meta.env.VITE_NATIVE_APP || selectedMicrophone() || assistantLanguage === "auto" || !Recognition || preferBackendRecordingRef.current) {
      void startBackendMic();
      return;
    }

    try {
      const recognition = createOneShotRecognition(Recognition, {
        onStart: () => {
          setOpen(true);
          setStartingMic(false);
          setListening(true);
          setStatus("Listening once. Speak one complete command, then wait.");
        },
        onTranscript: (text) => {
          const now = Date.now();
          if (!shouldAcceptFinalTranscript(text, lastCapturedTranscriptRef.current, now)) {
            setStatus("Duplicate voice result ignored. Review the captured command and press Run.");
            return;
          }
          lastCapturedTranscriptRef.current = { key: voiceTranscriptKey(text), at: now };
          setCommand(text);
          setStatus("Command captured. Review it and press Run.");
        },
        onError: (message, variant, errorCode) => {
          if (errorCode === "network" || errorCode === "service-not-allowed") {
            preferBackendRecordingRef.current = true;
            message = `${message} Press Speak again to use Artha cloud transcription.`;
          }
          setStatus(message);
          toast({ title: "Voice assistant", description: message, variant });
        },
        onEnd: () => {
          setStartingMic(false);
          setListening(false);
          recognitionRef.current = null;
        },
      }, speechRecognitionLocale(assistantLanguage));

      recognitionRef.current = recognition;
      setStartingMic(true);
      setStatus(t("assistant.micStarting"));
      recognition.start();
    } catch {
      setStartingMic(false);
      setStatus("Mic could not start. Refresh the page or type the command.");
      setListening(false);
      recognitionRef.current = null;
    }
  }

  async function runCommand(input = command) {
    const spoken = input.trim();
    if (!spoken) {
      setStatus("Type or speak a command first.");
      return;
    }

    const now = Date.now();
    if (!shouldAcceptFinalTranscript(spoken, lastProcessedTranscriptRef.current, now)) {
      setStatus("Duplicate command ignored. Say a new command or edit the text before running again.");
      setCommand("");
      return;
    }

    setStatus("Understanding command...");
    setFeedbackTarget(null);
    setFeedback(null);
    const local = parseLocalVoiceIntent(spoken, location);
    // Navigation and local counters stay instant. Business questions and
    // mutations need the conversation's history, clarification and approval.
    if (navigator.onLine !== false && !["navigate", "search", "sync_count"].includes(local.action)
      && openAssistantCommand(spoken)) {
      recognitionRef.current?.abort?.();
      pendingMicRef.current?.abort();
      backendRecordingRef.current?.cancel();
      setListening(false);
      setOpen(false);
      setCommand("");
      return;
    }
    const preferLocalContext = location.startsWith("/products") && local.action === "product_draft";
    let aiIntent: VoiceIntent | null = null;
    if (navigator.onLine !== false && !preferLocalContext && !parseSpokenNavigation(spoken) && !["search", "sync_count"].includes(local.action)) {
      // Cloud interpretation is optional. Keep it out of the offline install,
      // and retain the local command if loading it or contacting AI fails.
      try {
        const { askAiIntent } = await import("./voice-ai-client");
        aiIntent = await askAiIntent(spoken, location);
      } catch { /* The local parser remains available. */ }
    }
    const intent = aiIntent && aiIntent.action !== "noop" ? aiIntent : local;

    await executeVoiceAction({
      spoken,
      intent,
      currentLocation: location,
      setLocation,
      setStatus,
      toast: showToast,
    });
    setFeedbackTarget(aiIntent?.aiActionLogId ?? null);

    lastProcessedTranscriptRef.current = { key: voiceTranscriptKey(spoken), at: Date.now() };
    setCommand("");
  }

  async function labelAiResult(outcome: AiFeedbackOutcome) {
    if (!feedbackTarget) return;
    setFeedback("submitting");
    try {
      await submitAiFeedback(feedbackTarget, outcome);
      setFeedback(outcome);
    } catch {
      setFeedback("failed");
    }
  }

  return (
    <div
      data-voice-assistant="true"
      ref={containerRef}
      className={`fixed z-40 print:hidden transition-[opacity,transform] duration-200 ${assistantIsIdle ? "opacity-75 hover:opacity-100 focus-within:opacity-100" : "z-[60] opacity-100"} ${dragging ? "select-none" : ""}`}
      style={floatingStyle}
    >
      {open && (
        <div className={`app-scrollbar mb-3 max-h-[min(calc(100dvh-120px),620px)] w-[min(calc(100vw-24px),420px)] overflow-y-auto rounded-[14px] border bg-card p-3 shadow-2xl ring-1 ring-black/[0.03] transition-transform duration-150 ${dragging ? "scale-[1.01]" : ""}`}>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold">
              <button
                type="button"
                aria-label="Move voice assistant"
                title="Move voice assistant"
                onPointerDown={handleMovePointerDown}
                className="flex h-8 w-8 touch-none cursor-grab items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground active:cursor-grabbing"
              >
                <GripVertical className="h-4 w-4" aria-hidden="true" />
              </button>
              <Bot className="h-4 w-4 text-primary" />
              AI voice assistant
            </div>
            <Button type="button" size="icon" variant="ghost" aria-label={t("actions.close")} title={t("actions.close")} className="h-8 w-8" onClick={() => { pendingMicRef.current?.abort(); recognitionRef.current?.abort?.(); backendRecordingRef.current?.cancel(); setStartingMic(false); setListening(false); setOpen(false); }}><X className="h-4 w-4" /></Button>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">Control app pages and prepare product, customer, inventory, billing, payment, and search drafts. Nothing financial or sensitive is saved without review.</p>
          <div className="mt-2"><AssistantLanguageSelect value={assistantLanguage} onChange={setAssistantLanguage} disabled={listening || !!backendRecordingRef.current} /></div>
          {navigator.onLine !== false && <Suspense fallback={null}><MicrophoneInput busy={startingMic || listening || transcribing} input={microphoneInput} /></Suspense>}
          <Textarea
            dir="auto"
            value={command}
            onChange={(event) => setCommand(event.target.value)}
            className="mt-3 min-h-20 resize-none"
            aria-label={t("assistant.inputPlaceholder")}
            placeholder={t("assistant.inputPlaceholder")}
          />
          <div className="mt-2 grid grid-cols-2 gap-2 min-[420px]:flex min-[420px]:flex-wrap">
            <Button type="button" disabled={transcribing} variant={listening ? "destructive" : "outline"} onClick={() => startMic()}>
              {listening ? <MicOff className="mr-2 h-4 w-4" /> : <Mic className="mr-2 h-4 w-4" />}
              {startingMic ? t("assistant.micStarting") : listening ? "Stop" : "Speak"}
            </Button>
            <Button type="button" disabled={startingMic || listening || transcribing || !command.trim()} onClick={() => void runCommand()}><SendHorizonal className="mr-2 h-4 w-4" />Run</Button>
            <Button type="button" variant="secondary" onClick={() => void runCommand("add product chini cost 40 selling 45 stock 10 kg")}>Product demo</Button>
            <Button type="button" variant="secondary" onClick={() => void runCommand("purchase 10 kilo chini cost 40")}>Inventory demo</Button>
          </div>
          <div className="mt-2 rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">{status}</div>
          {feedbackTarget ? (
            <div className="mt-2 rounded-lg border bg-card px-3 py-2 text-xs">
              {feedback && !["submitting", "failed"].includes(feedback) ? (
                <p className="font-semibold text-emerald-700">{t("assistant.feedback.thanks")}</p>
              ) : (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-muted-foreground">{t("assistant.feedback.question")}</span>
                  {(["correct", "misunderstood", "unsafe"] as const).map((outcome) => (
                    <button
                      key={outcome}
                      type="button"
                      disabled={feedback === "submitting"}
                      onClick={() => void labelAiResult(outcome)}
                      className="min-h-8 rounded-md border px-2 font-semibold disabled:opacity-50"
                    >
                      {t(`assistant.feedback.${outcome}`)}
                    </button>
                  ))}
                  {feedback === "failed" ? <span className="font-semibold text-destructive">{t("assistant.feedback.failed")}</span> : null}
                </div>
              )}
            </div>
          ) : null}
          <Badge variant="outline" className="mt-2">AI used when backend proxy is configured</Badge>
        </div>
      )}
      <div className={`flex justify-end gap-1.5 transition-transform duration-200 ${assistantIsIdle ? "scale-95" : "scale-100"}`}>
        {open && (
          <button
            type="button"
            aria-label="Move voice assistant"
            title="Move voice assistant"
            onPointerDown={handleMovePointerDown}
            className="flex h-10 w-9 touch-none cursor-grab items-center justify-center rounded-full border bg-card text-muted-foreground shadow-xl backdrop-blur-md transition-all duration-200 hover:bg-muted hover:text-foreground active:cursor-grabbing"
          >
            <GripVertical className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
        <Button
          type="button"
          data-voice-mic="true"
          size="icon"
          variant="ghost"
          className={`touch-none rounded-full border backdrop-blur-md transition-all duration-200 ${dragging ? "cursor-grabbing" : "cursor-grab"} ${open ? "h-10 w-10 bg-primary text-primary-foreground shadow-xl hover:bg-primary/90 hover:text-primary-foreground" : "h-11 w-11 border-[var(--brand-border)] bg-white text-[var(--brand)] shadow-[0_12px_28px_rgba(7,95,255,0.2)] hover:-translate-y-0.5 hover:bg-[var(--brand)] hover:text-white hover:shadow-2xl"}`}
          onPointerDown={handleMovePointerDown}
          onClick={() => {
            if (suppressMicClickRef.current) {
              suppressMicClickRef.current = false;
              return;
            }
            startMic();
          }}
        >
          <Mic className="h-4 w-4" aria-hidden="true" />
          <span className="sr-only">Voice assistant</span>
        </Button>
      </div>
    </div>
  );
}
