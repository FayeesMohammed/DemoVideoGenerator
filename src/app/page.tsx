"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Download,
  FileText,
  Globe,
  HelpCircle,
  Loader2,
  Mic,
  Play,
  Sparkles,
  StopCircle,
  Volume2,
  Wand2,
  X,
  XCircle,
} from "lucide-react";
import clsx from "clsx";
import type {
  BrowserAction,
  DemoMode,
  DemoPlan,
  FunctionalityVerification,
  SpeechSegment,
} from "@/lib/demo-types";
import {
  EDGE_VOICES,
  type NarrationProvider,
  type NarrationSegmentMeta,
} from "@/lib/narration-types";
import { buildGeneratedSpeechScript } from "@/lib/speech-script-parser";

/**
 * Safely parses an API Response as JSON, surfacing readable errors if the
 * server/gateway returns plain-text or HTML (e.g., Vercel 500/504 timeouts or
 * payload-limit errors).
 */
async function parseApiJson<T extends { error?: string }>(
  response: Response,
  fallbackError: string
): Promise<T> {
  const rawText = await response.text();
  if (!rawText) {
    if (!response.ok) {
      throw new Error(`${fallbackError} (HTTP ${response.status})`);
    }
    return {} as T;
  }

  let parsed: T | null = null;
  try {
    parsed = JSON.parse(rawText) as T;
  } catch {
    const snippet = rawText.replace(/\s+/g, " ").trim().slice(0, 140);
    if (response.status === 504 || /timeout/i.test(snippet)) {
      throw new Error(
        `Request timed out on the server (HTTP ${response.status}). Try a shorter script or fewer actions.`
      );
    }
    throw new Error(
      `${fallbackError} (HTTP ${response.status}): ${snippet || "Invalid server response"}`
    );
  }

  if (!response.ok) {
    throw new Error(parsed?.error || `${fallbackError} (HTTP ${response.status})`);
  }
  return parsed;
}

const SCRIPT_EXAMPLE = `1. Open the homepage.
2. Show the navigation menu.
3. Navigate to the products section.
4. Select a laptop and open its product details.
5. Click Add to Cart and open the shopping cart.`;

const REPORT_EXAMPLE = `Application: E-Commerce Storefront (Next.js, React, PostgreSQL, REST API)

1. Product Catalog & Filtering:
   - Users can browse products and filter by category or price.
   - Expected behaviour: Selecting a category updates the visible product grid.
2. Shopping Cart:
   - Users can add items to their cart and view subtotal in a cart drawer.
   - Implementation: Client state synced with /api/cart.
3. User Authentication:
   - Users can sign in via /login using email and password.`;

const SPEECH_SCRIPT_EXAMPLE = `00:00 - 00:08
[Functionality: Homepage Overview]
Welcome to AutoDemo.ai. Today, we will explore this website.

00:08 - 00:18
[Functionality: Navigation & Main Features]
First, let's look at the homepage and its main features.

00:18 - 00:28
[Functionality: Interactive Call to Action]
Here, users can explore details and interact with key controls.`;

function formatSeconds(sec: number): string {
  const safe = Math.max(0, Math.round(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function parseTimestampClient(ts: string): number {
  const parts = ts.trim().split(":").map(Number);
  if (parts.some((n) => Number.isNaN(n) || n < 0)) return 0;
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function parsePastedSpeechClient(raw: string): SpeechSegment[] {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const segments: SpeechSegment[] = [];
  const timeRangeRegex =
    /^(\d{1,2}:\d{2}(?::\d{2})?)\s*[-–—]\s*(\d{1,2}:\d{2}(?::\d{2})?)(?:\s*[:|-]\s*(.*))?$/;
  const funcTagRegex = /^\[(?:Functionality|Feature)\s*:\s*(.+?)\]$/i;

  let current: {
    startTime: number;
    endTime: number;
    functionality?: string;
    textLines: string[];
  } | null = null;

  const flush = () => {
    if (!current) return;
    const text = current.textLines.join(" ").replace(/\s+/g, " ").trim();
    if (text) {
      segments.push({
        id: `seg-${Date.now()}-${segments.length + 1}`,
        startTime: current.startTime,
        endTime: Math.max(current.endTime, current.startTime + 1),
        text,
        functionality: current.functionality,
      });
    }
    current = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const match = line.match(timeRangeRegex);
    if (match) {
      flush();
      current = {
        startTime: parseTimestampClient(match[1]),
        endTime: parseTimestampClient(match[2]),
        textLines: match[3]?.trim() ? [match[3].trim()] : [],
      };
      continue;
    }
    if (!current || !line) continue;
    const funcMatch = line.match(funcTagRegex);
    if (funcMatch && !current.functionality) {
      current.functionality = funcMatch[1].trim();
      continue;
    }
    current.textLines.push(line);
  }
  flush();
  return segments.sort((a, b) => a.startTime - b.startTime);
}

export default function Home() {
  // Mode & inputs
  const [demoMode, setDemoMode] = useState<DemoMode>("script");
  const [scriptSpeechEnabled, setScriptSpeechEnabled] = useState(false);
  const [reportAudioEnabled, setReportAudioEnabled] = useState(false);
  const [showReportVoiceSettings, setShowReportVoiceSettings] = useState(false);
  const [generatedReportSpeechScript, setGeneratedReportSpeechScript] =
    useState<string | null>(null);
  const [showGeneratedScript, setShowGeneratedScript] = useState(false);
  const [url, setUrl] = useState("");
  const [instructions, setInstructions] = useState("");
  const [scriptContent, setScriptContent] = useState("");
  const [reportContent, setReportContent] = useState("");
  const [speechSegments, setSpeechSegments] = useState<SpeechSegment[]>([
    {
      id: "seg-1",
      startTime: 0,
      endTime: 8,
      text: "Welcome to this website demonstration. Let's start on the homepage.",
      functionality: "Homepage Overview",
    },
  ]);
  const [pastedSpeechScript, setPastedSpeechScript] = useState("");

  // Execution & progress states
  const [loading, setLoading] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [refining, setRefining] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [currentAction, setCurrentAction] = useState<string | null>(null);
  const [completedActions, setCompletedActions] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [cancellationMessage, setCancellationMessage] = useState<string | null>(
    null
  );

  // Outputs & report verification states
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [actions, setActions] = useState<BrowserAction[]>([]);
  const [jobId, setJobId] = useState<string | null>(null);
  const [jobStateToken, setJobStateToken] = useState<string | null>(null);
  const [demoPlan, setDemoPlan] = useState<DemoPlan | null>(null);
  const [verificationResults, setVerificationResults] = useState<
    FunctionalityVerification[]
  >([]);
  const [missingFunctionalities, setMissingFunctionalities] = useState<
    FunctionalityVerification[]
  >([]);
  const [unverifiedFunctionalities, setUnverifiedFunctionalities] = useState<
    FunctionalityVerification[]
  >([]);
  const [showMissingFunctionalityDialog, setShowMissingFunctionalityDialog] =
    useState(false);
  const [confirmingDecision, setConfirmingDecision] = useState(false);

  // Remote Python AI Narration states (Section 27)
  const [showNarrationPanel, setShowNarrationPanel] = useState(false);
  const [narrationSource, setNarrationSource] = useState<"generated" | "custom">(
    "generated"
  );
  const [narrationScript, setNarrationScript] = useState("");
  const [narrationProvider, setNarrationProvider] =
    useState<NarrationProvider>("edge");
  const [narrationVoice, setNarrationVoice] = useState("en-US-GuyNeural");
  const [elevenlabsVoiceId, setElevenlabsVoiceId] = useState("");
  const [narrationSpeed, setNarrationSpeed] = useState(1.0);
  const [narrating, setNarrating] = useState(false);
  const [remoteNarrationJobId, setRemoteNarrationJobId] = useState<string | null>(
    null
  );
  const [narrationProgress, setNarrationProgress] = useState(0);
  const [narrationStageMessage, setNarrationStageMessage] = useState("");
  const [narrationSegments, setNarrationSegments] = useState<
    NarrationSegmentMeta[]
  >([]);
  const [masterAudioUrl, setMasterAudioUrl] = useState<string | null>(null);
  const narrationPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const eventSourceRef = useRef<EventSource | null>(null);

  const closeProgressStream = () => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      closeProgressStream();
      if (narrationPollRef.current) clearInterval(narrationPollRef.current);
    };
  }, []);

  const attachProgressStream = (activeJobId: string) => {
    closeProgressStream();
    const es = new EventSource(`/api/job-status?jobId=${encodeURIComponent(activeJobId)}`);
    eventSourceRef.current = es;

    es.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.statusMessage) setStatusMessage(data.statusMessage);
        setCurrentAction(data.currentAction || null);
        if (Array.isArray(data.completedActions)) {
          setCompletedActions(data.completedActions);
        }
        if (data.generatedSpeechScript) {
          setGeneratedReportSpeechScript(data.generatedSpeechScript);
        }
        if (
          data.status === "completed" ||
          data.status === "failed" ||
          data.status === "cancelled"
        ) {
          closeProgressStream();
        }
      } catch {
        // Ignore malformed SSE payload
      }
    };

    es.onerror = () => {
      closeProgressStream();
    };
  };

  const resetRunOutputs = () => {
    closeProgressStream();
    setError(null);
    setCancellationMessage(null);
    setVideoUrl(null);
    setActions([]);
    setDemoPlan(null);
    setVerificationResults([]);
    setMissingFunctionalities([]);
    setUnverifiedFunctionalities([]);
    setShowMissingFunctionalityDialog(false);
    setCurrentAction(null);
    setCompletedActions([]);
    setJobId(null);
    setJobStateToken(null);
    setShowNarrationPanel(false);
    setGeneratedReportSpeechScript(null);
    setShowGeneratedScript(false);
    setNarrationSegments([]);
    setMasterAudioUrl(null);
    setRemoteNarrationJobId(null);
    setNarrationProgress(0);
    setNarrationStageMessage("");
  };

  const executeReportRecording = async (
    activeJobId: string,
    overrideToken?: string
  ) => {
    setLoading(true);
    setStatusMessage("Executing approved demonstration plan...");
    attachProgressStream(activeJobId);

    try {
      const response = await fetch("/api/generate-video", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url,
          mode: "report",
          jobId: activeJobId,
          jobStateToken: overrideToken ?? jobStateToken ?? undefined,
          includeAudio: reportAudioEnabled,
          voice: narrationVoice,
          speakingSpeed: narrationSpeed,
          ttsProvider: narrationProvider,
          elevenlabsVoiceId:
            narrationProvider === "elevenlabs" ? elevenlabsVoiceId : undefined,
        }),
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = await parseApiJson<any>(response, "Video generation failed.");

      setVideoUrl(data.videoUrl);
      setActions(data.actions || []);
      if (data.demoPlan) setDemoPlan(data.demoPlan);
      if (data.generatedSpeechScript) {
        setGeneratedReportSpeechScript(data.generatedSpeechScript);
        if (!reportAudioEnabled) {
          setShowGeneratedScript(true);
        }
      }
      setStatusMessage("Completed.");
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Video generation failed.";
      setError(msg);
      setStatusMessage("");
    } finally {
      closeProgressStream();
      setLoading(false);
    }
  };

  const handleScriptSubmit = async () => {
    const trimmedScript = (scriptContent || instructions).trim();
    if (!trimmedScript) {
      setError("Please enter a demonstration script.");
      return;
    }

    resetRunOutputs();
    setLoading(true);
    setStatusMessage("Preparing request...");

    try {
      setStatusMessage("Analysing script and recording demonstration...");
      const response = await fetch("/api/generate-video", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url,
          mode: "script",
          content: trimmedScript,
          instructions: trimmedScript,
        }),
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = await parseApiJson<any>(response, "Something went wrong");

      if (data.jobId) setJobId(data.jobId);
      if (data.demoPlan) setDemoPlan(data.demoPlan);
      setVideoUrl(data.videoUrl);
      setActions(data.actions || []);
      setCompletedActions(
        (data.actions || [])
          .filter((a: BrowserAction) => a.success !== false)
          .map(
            (a: BrowserAction) =>
              a.description || `${a.action}${a.selector ? ` (${a.selector})` : ""}`
          )
      );
      setStatusMessage("Video ready.");
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Script generation failed.";
      setError(msg);
      setStatusMessage("");
    } finally {
      setLoading(false);
    }
  };

  const handleReportSubmit = async () => {
    const trimmedReport = reportContent.trim();
    if (!trimmedReport) {
      setError("Please paste a detailed functionality report.");
      return;
    }

    resetRunOutputs();
    setAnalyzing(true);
    setStatusMessage("Analysing report and verifying website functionalities...");

    try {
      const response = await fetch("/api/analyze-report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url,
          reportContent: trimmedReport,
        }),
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = await parseApiJson<any>(response, "Report analysis failed.");

      setJobId(data.jobId);
      if (data.jobStateToken) setJobStateToken(data.jobStateToken);
      setVerificationResults(data.verificationResults || []);
      setMissingFunctionalities(data.missingFunctionalities || []);
      setUnverifiedFunctionalities(data.unverifiedFunctionalities || []);

      if (data.requiresConfirmation) {
        setStatusMessage("Waiting for confirmation on missing functionalities...");
        setShowMissingFunctionalityDialog(true);
        setAnalyzing(false);
        return;
      }

      setAnalyzing(false);
      await executeReportRecording(data.jobId, data.jobStateToken);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Report analysis failed.";
      setError(msg);
      setStatusMessage("");
      setAnalyzing(false);
    }
  };

  const handleSpeechScriptChange = (value: string) => {
    setPastedSpeechScript(value);
    const parsed = parsePastedSpeechClient(value);
    setSpeechSegments(parsed);
  };

  const handleSpeechSubmit = async () => {
    const parsed = parsePastedSpeechClient(pastedSpeechScript);
    const segmentsToUse = parsed.length > 0 ? parsed : speechSegments;

    if (segmentsToUse.length === 0) {
      setError(
        "Could not detect any timestamped segments. Format like '0:00 - 0:06' followed by narration text."
      );
      return;
    }

    setSpeechSegments(segmentsToUse);
    resetRunOutputs();
    setLoading(true);
    setStatusMessage("Synthesizing speech & recording synchronized demo...");

    try {
      const response = await fetch("/api/generate-video", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url,
          mode: "speech",
          segments: segmentsToUse,
          rawScript: pastedSpeechScript,
          voice: narrationVoice,
        }),
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = await parseApiJson<any>(response, "Speech script generation failed.");

      if (data.jobId) setJobId(data.jobId);
      setVideoUrl(data.videoUrl);
      setActions(data.actions || []);
      setCompletedActions(
        (data.actions || [])
          .filter((a: BrowserAction) => a.success !== false)
          .map(
            (a: BrowserAction) =>
              a.description || `${a.action}${a.selector ? ` (${a.selector})` : ""}`
          )
      );
      setStatusMessage("Narrated video ready.");
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : "Speech script generation failed.";
      setError(msg);
      setStatusMessage("");
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (demoMode === "script") {
      if (scriptSpeechEnabled) {
        await handleSpeechSubmit();
      } else {
        await handleScriptSubmit();
      }
    } else if (demoMode === "report") {
      await handleReportSubmit();
    } else {
      await handleSpeechSubmit();
    }
  };

  const handleConfirmationDecision = async (decision: "continue" | "stop") => {
    if (!jobId || confirmingDecision) return;
    setConfirmingDecision(true);
    setError(null);

    try {
      const response = await fetch("/api/confirm-demonstration", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jobId,
          decision,
          jobStateToken: jobStateToken ?? undefined,
        }),
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = await parseApiJson<any>(response, "Failed to process confirmation decision.");

      setShowMissingFunctionalityDialog(false);

      if (decision === "stop") {
        setStatusMessage("Cancelled.");
        setCancellationMessage(
          data.message ||
            "Video generation was stopped because missing functionalities were detected."
        );
        return;
      }

      if (data.demoPlan) {
        setDemoPlan(data.demoPlan);
      }
      if (data.jobStateToken) {
        setJobStateToken(data.jobStateToken);
      }

      await executeReportRecording(jobId, data.jobStateToken);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Confirmation failed.";
      setError(msg);
      setShowMissingFunctionalityDialog(false);
    } finally {
      setConfirmingDecision(false);
    }
  };

  const handleRefine = async () => {
    if (!videoUrl || !actions.length) return;

    setRefining(true);
    setError(null);
    setStatusMessage("Refining video with dynamic zoom...");

    try {
      const response = await fetch("/api/refine-video", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ videoUrl, actions, jobId }),
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = await parseApiJson<any>(response, "Refinement failed");

      setVideoUrl(data.videoUrl);
      setActions([]);
      setStatusMessage("Video ready.");
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Refinement failed.";
      setError(msg);
    } finally {
      setRefining(false);
    }
  };

  const openNarrationPanel = () => {
    setShowNarrationPanel((prev) => {
      const next = !prev;
      if (next && !narrationScript.trim()) {
        const autoScript = buildGeneratedSpeechScript(
          undefined,
          actions,
          demoMode === "speech" ? speechSegments : undefined
        );
        setNarrationScript(autoScript);
      }
      return next;
    });
  };

  const handleCancelNarration = async () => {
    if (!remoteNarrationJobId) return;
    try {
      await fetch(
        `/api/narration-status/${encodeURIComponent(remoteNarrationJobId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "cancel" }),
        }
      );
      if (narrationPollRef.current) {
        clearInterval(narrationPollRef.current);
        narrationPollRef.current = null;
      }
      setNarrating(false);
      setNarrationStageMessage("Narration cancelled.");
    } catch {
      // Ignore cancel error
    }
  };

  const handleGenerateNarration = async () => {
    if (!videoUrl || !narrationScript.trim()) {
      setError("Please provide a timestamped speech script for narration.");
      return;
    }

    setNarrating(true);
    setError(null);
    setNarrationProgress(5);
    setNarrationStageMessage("Preparing narration...");
    setNarrationSegments([]);
    setMasterAudioUrl(null);

    try {
      const res = await fetch("/api/generate-narration", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jobId,
          videoUrl,
          scriptText: narrationScript,
          voice: narrationVoice,
          speakingSpeed: narrationSpeed,
          ttsProvider: narrationProvider,
          elevenlabsVoiceId:
            narrationProvider === "elevenlabs" ? elevenlabsVoiceId : undefined,
        }),
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = await parseApiJson<any>(res, "Failed to start narration job.");

      const rJobId = data.remoteJobId as string;
      setRemoteNarrationJobId(rJobId);

      if (narrationPollRef.current) clearInterval(narrationPollRef.current);
      narrationPollRef.current = setInterval(async () => {
        try {
          const stRes = await fetch(
            `/api/narration-status/${encodeURIComponent(rJobId)}`
          );
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const stData = await parseApiJson<any>(stRes, "Status check failed.");

          setNarrationProgress(stData.progress ?? 0);
          setNarrationStageMessage(stData.message || stData.stage);
          if (Array.isArray(stData.segments) && stData.segments.length > 0) {
            setNarrationSegments(stData.segments);
          }
          if (stData.master_audio_url) {
            setMasterAudioUrl(stData.master_audio_url);
          }

          if (stData.status === "completed") {
            if (narrationPollRef.current) {
              clearInterval(narrationPollRef.current);
              narrationPollRef.current = null;
            }
            if (stData.final_video_url) {
              setVideoUrl(stData.final_video_url);
            }
            setNarrating(false);
            setStatusMessage("Narrated MP4 ready!");
          } else if (
            stData.status === "failed" ||
            stData.status === "cancelled"
          ) {
            if (narrationPollRef.current) {
              clearInterval(narrationPollRef.current);
              narrationPollRef.current = null;
            }
            setNarrating(false);
            if (stData.status === "failed") {
              setError(stData.error || "Narration generation failed.");
            }
          }
        } catch (pollErr: unknown) {
          if (narrationPollRef.current) {
            clearInterval(narrationPollRef.current);
            narrationPollRef.current = null;
          }
          setNarrating(false);
          setError(
            pollErr instanceof Error
              ? pollErr.message
              : "Failed to poll narration status."
          );
        }
      }, 1200);
    } catch (err: unknown) {
      setNarrating(false);
      setError(
        err instanceof Error ? err.message : "Narration generation failed."
      );
    }
  };

  const isBusy =
    loading || analyzing || refining || confirmingDecision || narrating;
  const presentCount = verificationResults.filter(
    (v) => v.status === "present"
  ).length;
  const scriptWordCount = scriptContent.trim()
    ? scriptContent.trim().split(/\s+/).length
    : 0;
  const reportWordCount = reportContent.trim()
    ? reportContent.trim().split(/\s+/).length
    : 0;
  const totalSpeechDuration =
    speechSegments.length > 0
      ? Math.max(...speechSegments.map((s) => s.endTime))
      : 0;

  return (
    <main className="min-h-screen bg-[#FFFCF6] text-[#392A1C] selection:bg-[#FFD166]/40 overflow-x-hidden">
      {/* Header */}
      <header className="sticky top-0 w-full z-40 border-b border-[#D96B22] bg-[#E99524] shadow-sm">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <div className="size-9 rounded-xl bg-white/20 border border-white/30 flex items-center justify-center shrink-0">
              <Play className="fill-white text-white size-4 ml-0.5" />
            </div>
            <span className="font-bold text-lg tracking-tight text-white">
              AutoDemo<span className="text-[#FFF0CC]">.ai</span>
            </span>
          </div>
          <div className="hidden sm:flex items-center gap-2 text-xs font-medium text-[#392A1C] bg-[#FFF0CC] border border-[#D96B22] px-3 py-1.5 rounded-full">
            <Sparkles className="size-3.5 text-[#D96B22]" />
            <span>AI Website Demonstration Studio</span>
          </div>
        </div>
      </header>

      <div className="max-w-7xl mx-auto px-4 sm:px-6 pt-8 pb-16">
        {/* Compact Hero */}
        <section className="max-w-3xl mx-auto text-center mb-10 space-y-4">
          <div className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full bg-[#FFF0CC] border border-[#FFD166] text-[#D96B22] text-xs font-semibold">
            <Sparkles className="size-3.5" />
            <span>Automated Walkthroughs & AI Narration</span>
          </div>
          <h1 className="text-3xl sm:text-4xl lg:text-5xl font-bold tracking-tight leading-tight text-[#392A1C]">
            Turn websites into{" "}
            <span className="warm-gradient-text">
              professional video demonstrations.
            </span>
          </h1>
          <p className="text-sm sm:text-base text-[#806C55] max-w-2xl mx-auto leading-relaxed">
            Automate website walkthroughs, verify functionality, and create
            polished videos with AI-powered narration.
          </p>

          {/* Feature Indicators */}
          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white border border-[#EEE5D9] text-xs font-medium text-[#392A1C] shadow-xs">
              <Play className="size-3.5 text-[#E99524]" />
              Automated website interactions
            </span>
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white border border-[#EEE5D9] text-xs font-medium text-[#392A1C] shadow-xs">
              <CheckCircle2 className="size-3.5 text-[#16A36A]" />
              Functionality verification
            </span>
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white border border-[#EEE5D9] text-xs font-medium text-[#392A1C] shadow-xs">
              <Volume2 className="size-3.5 text-[#D96B22]" />
              AI voice narration
            </span>
          </div>
        </section>

        {/* Two-Column Workspace: 45% Left / 55% Right on Desktop */}
        <div className="grid grid-cols-1 lg:grid-cols-[9fr_11fr] gap-7 items-start">
          {/* LEFT PANEL — INPUT & CREATION */}
          <div className="warm-card rounded-2xl p-5 sm:p-6 space-y-6">
            {/* Mode Selector */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-semibold uppercase tracking-wider text-[#806C55]">
                  Demonstration Mode
                </label>
                <span className="text-[11px] font-mono text-[#A99B89]">
                  2 modes available
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => {
                    setDemoMode("script");
                    setError(null);
                  }}
                  className={clsx(
                    "p-3.5 rounded-xl border text-left transition-all duration-200 flex items-start gap-2.5",
                    demoMode === "script"
                      ? "bg-[#FFF0CC] border-[#E99524] text-[#392A1C] shadow-xs"
                      : "bg-white border-[#EEE5D9] text-[#806C55] hover:border-[#FFD166] hover:bg-[#FFFCF6]"
                  )}
                >
                  <FileText
                    className={clsx(
                      "size-4 shrink-0 mt-0.5",
                      demoMode === "script"
                        ? "text-[#D96B22]"
                        : "text-[#A99B89]"
                    )}
                  />
                  <div>
                    <div className="text-xs font-semibold text-[#392A1C]">
                      Script
                    </div>
                    <div className="text-[11px] text-[#806C55] mt-0.5 leading-snug">
                      Step-by-step instructions
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => {
                    setDemoMode("report");
                    setError(null);
                  }}
                  className={clsx(
                    "p-3.5 rounded-xl border text-left transition-all duration-200 flex items-start gap-2.5",
                    demoMode === "report"
                      ? "bg-[#FFF0CC] border-[#E99524] text-[#392A1C] shadow-xs"
                      : "bg-white border-[#EEE5D9] text-[#806C55] hover:border-[#FFD166] hover:bg-[#FFFCF6]"
                  )}
                >
                  <ClipboardList
                    className={clsx(
                      "size-4 shrink-0 mt-0.5",
                      demoMode === "report"
                        ? "text-[#D96B22]"
                        : "text-[#A99B89]"
                    )}
                  />
                  <div>
                    <div className="text-xs font-semibold text-[#392A1C]">
                      Report
                    </div>
                    <div className="text-[11px] text-[#806C55] mt-0.5 leading-snug">
                      Functionality analysis
                    </div>
                  </div>
                </button>
              </div>
            </div>

            <div className="border-t border-[#EEE5D9]" />

            {/* Input Form */}
            <form onSubmit={handleSubmit} className="space-y-5">
              {/* Target Website URL */}
              <div className="space-y-2">
                <label className="text-sm font-semibold text-[#392A1C] block">
                  Target Website URL
                </label>
                <div className="relative">
                  <Globe className="absolute left-3.5 top-1/2 -translate-y-1/2 size-4 text-[#A99B89]" />
                  <input
                    type="url"
                    required
                    disabled={isBusy}
                    placeholder="https://example.com"
                    className="w-full bg-[#FFFCF6] border border-[#EEE5D9] rounded-xl py-3 pl-10 pr-4 text-sm text-[#392A1C] placeholder:text-[#A99B89] focus:bg-white focus:ring-2 focus:ring-[#FFD166] focus:border-[#E99524] outline-none transition-all duration-200 disabled:opacity-60"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                  />
                </div>
              </div>

              {/* Mode-Specific Editor */}
              {demoMode === "script" ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-sm font-semibold text-[#392A1C]">
                      Demonstration Script
                    </label>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        setScriptContent(SCRIPT_EXAMPLE);
                        setInstructions(SCRIPT_EXAMPLE);
                      }}
                      className="text-xs font-medium text-[#D96B22] hover:text-[#E99524] bg-[#FFF0CC]/70 hover:bg-[#FFF0CC] px-2.5 py-1 rounded-lg transition-colors"
                    >
                      Insert Example Script
                    </button>
                  </div>
                  <textarea
                    required={!scriptSpeechEnabled}
                    disabled={isBusy}
                    rows={7}
                    placeholder={SCRIPT_EXAMPLE}
                    className="w-full bg-[#FFFCF6] border border-[#EEE5D9] rounded-xl p-4 text-sm text-[#392A1C] placeholder:text-[#A99B89] focus:bg-white focus:ring-2 focus:ring-[#FFD166] focus:border-[#E99524] outline-none transition-all duration-200 resize-y leading-relaxed disabled:opacity-60"
                    value={scriptContent}
                    onChange={(e) => {
                      setScriptContent(e.target.value);
                      setInstructions(e.target.value);
                    }}
                  />
                  <div className="flex items-center justify-between text-[11px] font-mono text-[#A99B89]">
                    <span>Ordered step-by-step browser instructions</span>
                    <span>
                      {scriptWordCount} words · {scriptContent.length} chars
                    </span>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <label className="text-sm font-semibold text-[#392A1C]">
                        Detailed Functionality Report
                      </label>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setReportContent(REPORT_EXAMPLE)}
                        className="text-xs font-medium text-[#D96B22] hover:text-[#E99524] bg-[#FFF0CC]/70 hover:bg-[#FFF0CC] px-2.5 py-1 rounded-lg transition-colors"
                      >
                        Insert Example Report
                      </button>
                    </div>
                    <textarea
                      required
                      disabled={isBusy}
                      rows={11}
                      placeholder={REPORT_EXAMPLE}
                      className="w-full bg-[#FFFCF6] border border-[#EEE5D9] rounded-xl p-4 text-sm text-[#392A1C] placeholder:text-[#A99B89] focus:bg-white focus:ring-2 focus:ring-[#FFD166] focus:border-[#E99524] outline-none transition-all duration-200 resize-y leading-relaxed disabled:opacity-60"
                      value={reportContent}
                      onChange={(e) => setReportContent(e.target.value)}
                    />
                    <div className="flex items-center justify-between text-[11px] font-mono text-[#A99B89]">
                      <span>AI verifies live features before recording</span>
                      <span>
                        {reportWordCount} words · {reportContent.length} chars
                      </span>
                    </div>
                  </div>

                  {/* Informational Description (Section 28.2) */}
                  <div className="p-3.5 rounded-xl bg-[#FFF0CC]/55 border border-[#FFD166] text-xs text-[#392A1C] flex items-start gap-2.5">
                    <Sparkles className="size-4 text-[#D96B22] shrink-0 mt-0.5" />
                    <p className="leading-relaxed">
                      AutoDemo.ai will analyze your report, verify website
                      functionalities, and generate a matching speech script.
                      Turn on the switch below to also synthesize voiceover and
                      merge audio into the video.
                    </p>
                  </div>

                  {/* Report Mode Speech / Audio Merging ON/OFF Slide Switch */}
                  <div className="rounded-xl border border-[#EEE5D9] bg-[#FFFCF6] p-3.5 transition-all duration-200">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5">
                        <div
                          className={clsx(
                            "size-8 rounded-lg flex items-center justify-center transition-colors",
                            reportAudioEnabled
                              ? "bg-[#FFF0CC] text-[#D96B22]"
                              : "bg-white border border-[#EEE5D9] text-[#A99B89]"
                          )}
                        >
                          <Volume2 className="size-4" />
                        </div>
                        <div>
                          <div className="text-xs font-semibold text-[#392A1C]">
                            Speech / Voice Narration
                          </div>
                          <div className="text-[11px] text-[#806C55]">
                            {reportAudioEnabled
                              ? "On — synthesize voiceover & merge audio into video"
                              : "Off — silent video + auto-generated speech script only"}
                          </div>
                        </div>
                      </div>

                      <button
                        type="button"
                        role="switch"
                        aria-checked={reportAudioEnabled}
                        aria-label="Speech / Voice Narration"
                        disabled={isBusy}
                        onClick={() => setReportAudioEnabled((prev) => !prev)}
                        className={clsx(
                          "relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus-visible:ring-2 focus-visible:ring-[#E99524] disabled:opacity-50",
                          reportAudioEnabled ? "bg-[#E99524]" : "bg-[#D8D2C8]"
                        )}
                      >
                        <span
                          className={clsx(
                            "pointer-events-none inline-block size-5 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out",
                            reportAudioEnabled
                              ? "translate-x-5"
                              : "translate-x-0"
                          )}
                        />
                      </button>
                    </div>

                    {/* Optional Voice Settings when Report Audio is ON */}
                    {reportAudioEnabled && (
                      <div className="mt-3 pt-3 border-t border-[#FFD166]/60">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setShowReportVoiceSettings((v) => !v)}
                          className="w-full flex items-center justify-between text-xs font-semibold text-[#806C55] hover:text-[#392A1C]"
                        >
                          <span className="inline-flex items-center gap-2">
                            <Mic className="size-3.5 text-[#D96B22]" />
                            Voice Settings (Optional)
                          </span>
                          <span className="font-mono text-[11px] text-[#A99B89]">
                            {showReportVoiceSettings
                              ? "Hide"
                              : "Default: Guy (1.0x)"}
                          </span>
                        </button>

                        {showReportVoiceSettings && (
                          <div className="mt-3 pt-3 border-t border-[#EEE5D9] grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                            <div>
                              <label className="text-[11px] font-semibold uppercase tracking-wider text-[#806C55] block mb-1">
                                Narrator Voice
                              </label>
                              <select
                                disabled={isBusy}
                                value={
                                  narrationProvider === "elevenlabs"
                                    ? "elevenlabs"
                                    : narrationVoice
                                }
                                onChange={(e) => {
                                  if (e.target.value === "elevenlabs") {
                                    setNarrationProvider("elevenlabs");
                                  } else {
                                    setNarrationProvider("edge");
                                    setNarrationVoice(e.target.value);
                                  }
                                }}
                                className="w-full bg-white border border-[#EEE5D9] rounded-lg px-2.5 py-2 text-[#392A1C] focus:border-[#E99524] outline-none"
                              >
                                {EDGE_VOICES.map((v) => (
                                  <option key={v.id} value={v.id}>
                                    {v.label}
                                  </option>
                                ))}
                                <option value="elevenlabs">
                                  ElevenLabs (Custom Voice ID)
                                </option>
                              </select>
                            </div>

                            <div>
                              <label className="text-[11px] font-semibold uppercase tracking-wider text-[#806C55] block mb-1">
                                Speed ({narrationSpeed.toFixed(2)}x)
                              </label>
                              <input
                                type="range"
                                min={0.75}
                                max={1.4}
                                step={0.05}
                                disabled={isBusy}
                                value={narrationSpeed}
                                onChange={(e) =>
                                  setNarrationSpeed(Number(e.target.value))
                                }
                                className="w-full mt-2 accent-[#E99524]"
                              />
                            </div>

                            {narrationProvider === "elevenlabs" && (
                              <div className="sm:col-span-2">
                                <label className="text-[11px] font-semibold uppercase tracking-wider text-[#806C55] block mb-1">
                                  ElevenLabs Voice ID
                                </label>
                                <input
                                  type="text"
                                  disabled={isBusy}
                                  placeholder="e.g. 21m00Tcm4TlvDq8ikWAM"
                                  value={elevenlabsVoiceId}
                                  onChange={(e) =>
                                    setElevenlabsVoiceId(e.target.value)
                                  }
                                  className="w-full bg-white border border-[#EEE5D9] rounded-lg px-2.5 py-2 text-xs text-[#392A1C]"
                                />
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Speech / Voice Narration Toggle (Script Mode Only) */}
              {demoMode === "script" && (
              <div className="rounded-xl border border-[#EEE5D9] bg-[#FFFCF6] p-3.5 transition-all duration-200">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <div
                      className={clsx(
                        "size-8 rounded-lg flex items-center justify-center transition-colors",
                        scriptSpeechEnabled
                          ? "bg-[#FFF0CC] text-[#D96B22]"
                          : "bg-white border border-[#EEE5D9] text-[#A99B89]"
                      )}
                    >
                      <Mic className="size-4" />
                    </div>
                    <div>
                      <div className="text-xs font-semibold text-[#392A1C]">
                        Speech / Voice Narration
                      </div>
                      <div className="text-[11px] text-[#806C55]">
                        {scriptSpeechEnabled
                          ? "Enabled — configure voiceover & narrator voice"
                          : "Off — silent website demonstration"}
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={scriptSpeechEnabled}
                    aria-label="Speech / Voice Narration"
                    disabled={isBusy}
                    onClick={() => setScriptSpeechEnabled((prev) => !prev)}
                    className={clsx(
                      "relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus-visible:ring-2 focus-visible:ring-[#E99524] disabled:opacity-50",
                      scriptSpeechEnabled ? "bg-[#E99524]" : "bg-[#D8D2C8]"
                    )}
                  >
                    <span
                      className={clsx(
                        "pointer-events-none inline-block size-5 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out",
                        scriptSpeechEnabled ? "translate-x-5" : "translate-x-0"
                      )}
                    />
                  </button>
                </div>

                {/* Expandable Speech Configuration Section */}
                {scriptSpeechEnabled && (
                  <div className="mt-4 pt-4 border-t border-[#FFD166]/60 space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <FileText className="size-4 text-[#D96B22]" />
                        <span className="text-xs font-semibold text-[#392A1C]">
                          Voiceover Script & Timeline Cues
                        </span>
                      </div>
                      <span className="px-2.5 py-0.5 rounded-full bg-[#FFF0CC] border border-[#FFD166] text-[#D96B22] text-[11px] font-semibold">
                        Timestamped Editor
                      </span>
                    </div>

                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <label className="text-[11px] font-semibold uppercase tracking-wider text-[#806C55]">
                          Voiceover Script With Timestamps
                        </label>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            handleSpeechScriptChange(SPEECH_SCRIPT_EXAMPLE)
                          }
                          className="text-xs font-medium text-[#D96B22] hover:text-[#E99524] bg-[#FFF0CC]/70 hover:bg-[#FFF0CC] px-2.5 py-1 rounded-lg transition-colors"
                        >
                          Insert Example
                        </button>
                      </div>
                      <textarea
                        required={demoMode === "script" && scriptSpeechEnabled}
                        disabled={isBusy}
                        rows={7}
                        placeholder={`Paste your timestamped script here, for example:\n\n0:00 - 0:06\nWelcome to our product showcase. An organizer signs in and submits a new proposal.\n\n0:06 - 0:12\nThe platform administrator reviews the submission and approves it.`}
                        className="w-full bg-white border border-[#EEE5D9] rounded-xl p-3.5 text-xs font-mono text-[#392A1C] placeholder:text-[#A99B89] focus:ring-2 focus:ring-[#FFD166] focus:border-[#E99524] outline-none transition-all duration-200 resize-y leading-relaxed disabled:opacity-60"
                        value={pastedSpeechScript}
                        onChange={(e) =>
                          handleSpeechScriptChange(e.target.value)
                        }
                      />
                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          disabled={isBusy || !pastedSpeechScript}
                          onClick={() => handleSpeechScriptChange("")}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white border border-[#EEE5D9] hover:border-[#DC5B65]/50 hover:text-[#DC5B65] text-xs font-medium text-[#806C55] transition-colors disabled:opacity-40"
                        >
                          <X className="size-3.5" />
                          <span>Clear Script</span>
                        </button>
                        <span className="text-[11px] font-mono text-[#806C55]">
                          {speechSegments.length} segment
                          {speechSegments.length === 1 ? "" : "s"} detected
                        </span>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <label className="text-[11px] font-semibold uppercase tracking-wider text-[#806C55] block">
                        Narrator Voice
                      </label>
                      <select
                        disabled={isBusy}
                        value={
                          narrationProvider === "elevenlabs"
                            ? "elevenlabs"
                            : narrationVoice
                        }
                        onChange={(e) => {
                          if (e.target.value === "elevenlabs") {
                            setNarrationProvider("elevenlabs");
                          } else {
                            setNarrationProvider("edge");
                            setNarrationVoice(e.target.value);
                          }
                        }}
                        className="w-full bg-white border border-[#EEE5D9] rounded-xl px-3.5 py-2.5 text-xs sm:text-sm text-[#392A1C] focus:ring-2 focus:ring-[#FFD166] focus:border-[#E99524] outline-none transition-all"
                      >
                        {EDGE_VOICES.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.label}
                          </option>
                        ))}
                        <option value="elevenlabs">
                          ElevenLabs (Custom Voice ID & Server API Key)
                        </option>
                      </select>
                    </div>

                    {narrationProvider === "elevenlabs" && (
                      <div className="space-y-1.5">
                        <label className="text-[11px] font-semibold uppercase tracking-wider text-[#806C55] block">
                          ElevenLabs Voice ID
                        </label>
                        <input
                          type="text"
                          disabled={isBusy}
                          placeholder="e.g. 21m00Tcm4TlvDq8ikWAM"
                          value={elevenlabsVoiceId}
                          onChange={(e) => setElevenlabsVoiceId(e.target.value)}
                          className="w-full bg-white border border-[#EEE5D9] rounded-xl px-3.5 py-2 text-xs text-[#392A1C] focus:border-[#E99524] outline-none"
                        />
                      </div>
                    )}

                    {speechSegments.length > 0 && (
                      <div className="p-3 rounded-xl bg-white border border-[#EEE5D9] space-y-2 text-xs">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-[#392A1C]">
                            Narration Timeline
                          </span>
                          <span className="font-mono text-[#806C55]">
                            Total: {formatSeconds(totalSpeechDuration)}
                          </span>
                        </div>
                        <div className="flex gap-1 h-4 rounded-lg overflow-hidden bg-[#EEE5D9]/60 p-0.5">
                          {speechSegments.map((seg, i) => {
                            const total = Math.max(1, totalSpeechDuration);
                            const widthPct = Math.max(
                              6,
                              ((seg.endTime - seg.startTime) / total) * 100
                            );
                            const hasOverlap =
                              i > 0 &&
                              seg.startTime < speechSegments[i - 1].endTime;
                            return (
                              <div
                                key={seg.id}
                                style={{ width: `${widthPct}%` }}
                                title={`${formatSeconds(seg.startTime)}–${formatSeconds(seg.endTime)}: ${seg.functionality || seg.text}`}
                                className={clsx(
                                  "h-full rounded-md transition-all",
                                  hasOverlap
                                    ? "bg-[#DC5B65]"
                                    : "bg-linear-to-r from-[#FFD166] to-[#E99524]"
                                )}
                              />
                            );
                          })}
                        </div>
                        <div className="flex justify-between text-[10px] font-mono text-[#A99B89]">
                          <span>00:00</span>
                          <span>{formatSeconds(totalSpeechDuration / 2)}</span>
                          <span>{formatSeconds(totalSpeechDuration)}</span>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
              )}

              {/* Primary Submit Button */}
              <button
                type="submit"
                disabled={isBusy}
                className={clsx(
                  "w-full py-3.5 px-5 rounded-xl font-semibold text-base transition-all duration-200 flex items-center justify-center gap-2",
                  isBusy
                    ? "bg-[#EEE5D9] text-[#806C55] cursor-not-allowed"
                    : "orange-cta text-white active:scale-[0.99]"
                )}
              >
                {analyzing || loading ? (
                  <>
                    <Loader2 className="animate-spin size-5" />
                    <span>{statusMessage || "Processing..."}</span>
                  </>
                ) : demoMode === "script" ? (
                  scriptSpeechEnabled ? (
                    <>
                      <span>Generate Narrated Script Demo</span>
                      <Mic className="size-4" />
                    </>
                  ) : (
                    <>
                      <span>Generate Script Demo</span>
                      <Play className="size-4 fill-white" />
                    </>
                  )
                ) : (
                  <>
                    <span>Analyze Report & Generate Demo</span>
                    <Sparkles className="size-4" />
                  </>
                )}
              </button>
            </form>

            {/* Vertical Execution Progress Timeline */}
            {(isBusy || completedActions.length > 0 || statusMessage) && (
              <div className="p-4 rounded-xl bg-[#FFFCF6] border border-[#EEE5D9] space-y-3">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-[#392A1C]">
                    Execution Activity
                  </span>
                  <span className="px-2.5 py-0.5 rounded-full bg-[#FFF0CC] text-[#D96B22] font-medium">
                    {statusMessage || "Working..."}
                  </span>
                </div>

                {(completedActions.length > 0 || currentAction) && (
                  <div className="relative pl-4 space-y-2.5 max-h-40 overflow-y-auto border-l-2 border-[#EEE5D9] ml-1.5">
                    {completedActions.map((act, idx) => (
                      <div
                        key={`${act}-${idx}`}
                        className="relative flex items-start gap-2 text-xs text-[#392A1C]"
                      >
                        <CheckCircle2 className="size-3.5 text-[#16A36A] shrink-0 mt-0.5" />
                        <span className="leading-snug">{act}</span>
                      </div>
                    ))}
                    {currentAction && (
                      <div className="relative flex items-start gap-2 text-xs font-medium text-[#D96B22]">
                        <Loader2 className="size-3.5 animate-spin shrink-0 mt-0.5 text-[#E99524]" />
                        <span className="leading-snug">{currentAction}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Cancellation Banner */}
            {cancellationMessage && (
              <div className="p-4 rounded-xl bg-[#FFF0CC]/70 border border-[#E9A23B] text-[#392A1C] text-sm flex items-start gap-2.5">
                <StopCircle className="size-5 text-[#E99524] shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">Generation Cancelled</p>
                  <p className="text-xs text-[#806C55] mt-0.5">
                    {cancellationMessage}
                  </p>
                </div>
              </div>
            )}

            {/* Error Banner */}
            {error && (
              <div className="p-4 rounded-xl bg-[#DC5B65]/10 border border-[#DC5B65]/40 text-[#392A1C] text-sm flex items-start gap-2.5">
                <XCircle className="size-5 text-[#DC5B65] shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold text-[#DC5B65]">
                    Operation Failed
                  </p>
                  <p className="text-xs text-[#806C55] mt-0.5">{error}</p>
                </div>
              </div>
            )}
          </div>

          {/* RIGHT PANEL — VIDEO PREVIEW, VERIFICATION & NARRATION */}
          <div className="space-y-6">
            {/* Video Preview Card */}
            <div className="warm-card rounded-2xl p-4 sm:p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-[#392A1C]">
                  Demonstration Video Preview
                </h2>
                {videoUrl && (
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-[#16A36A] bg-[#16A36A]/10 px-2.5 py-0.5 rounded-full">
                    <CheckCircle2 className="size-3.5" /> Ready
                  </span>
                )}
              </div>

              <div
                className={clsx(
                  "aspect-video rounded-xl overflow-hidden flex items-center justify-center relative",
                  videoUrl
                    ? "bg-neutral-950 border border-[#EEE5D9]"
                    : "bg-[#FFFCF6] border-2 border-dashed border-[#EEE5D9]"
                )}
              >
                {loading || analyzing ? (
                  <div className="text-center space-y-3 p-6">
                    <div className="size-14 rounded-2xl bg-[#FFF0CC] border border-[#FFD166] flex items-center justify-center mx-auto">
                      <Loader2 className="size-7 text-[#D96B22] animate-spin" />
                    </div>
                    <div className="space-y-1">
                      <p className="text-sm font-semibold text-[#392A1C]">
                        {statusMessage || "Generating demonstration..."}
                      </p>
                      <p className="text-xs text-[#806C55]">
                        Playwright is recording your website walkthrough
                      </p>
                    </div>
                  </div>
                ) : videoUrl ? (
                  <video
                    src={videoUrl}
                    controls
                    className="w-full h-full object-contain"
                    autoPlay
                    key={videoUrl}
                  />
                ) : (
                  <div className="text-center space-y-3 p-8">
                    <div className="size-16 rounded-2xl bg-[#FFF0CC] border border-[#FFD166] flex items-center justify-center mx-auto">
                      <Play className="size-7 text-[#D96B22] ml-0.5" />
                    </div>
                    <div className="space-y-1">
                      <p className="text-sm font-semibold text-[#392A1C]">
                        No video generated yet
                      </p>
                      <p className="text-xs text-[#806C55]">
                        Select a mode and submit to record your walkthrough
                      </p>
                    </div>
                  </div>
                )}
              </div>

              {/* Post-Generation Actions */}
              {videoUrl && (
                <div className="space-y-3 pt-1">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <button
                      onClick={handleRefine}
                      disabled={refining || !actions.length}
                      className={clsx(
                        "py-3 px-5 rounded-xl font-semibold text-sm flex items-center justify-center gap-2 transition-all",
                        refining || !actions.length
                          ? "bg-[#EEE5D9] text-[#806C55] cursor-not-allowed"
                          : "orange-cta text-white"
                      )}
                    >
                      {refining ? (
                        <Loader2 className="animate-spin size-4" />
                      ) : (
                        <Wand2 className="size-4" />
                      )}
                      {refining ? "Refining Video..." : "Refine with AI"}
                    </button>

                    <a
                      href={videoUrl}
                      download={`autodemo-recording-${Date.now()}.mp4`}
                      className="py-3 px-5 rounded-xl bg-white hover:bg-[#FFFCF6] text-[#392A1C] font-semibold text-sm flex items-center justify-center gap-2 transition-colors border border-[#EEE5D9] hover:border-[#E99524]"
                    >
                      <Download className="size-4 text-[#D96B22]" />
                      Download MP4
                    </a>
                  </div>

                  {actions.length > 0 && !refining && (
                    <p className="text-center text-[11px] text-[#806C55]">
                      Refine applies FFmpeg dynamic zoom & pan to verified
                      interactions.
                    </p>
                  )}

                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={openNarrationPanel}
                    className="w-full py-3 px-5 rounded-xl bg-[#FFF0CC]/75 hover:bg-[#FFF0CC] border border-[#FFD166] text-[#392A1C] text-sm font-semibold flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
                  >
                    <Volume2 className="size-4 text-[#D96B22]" />
                    <span>
                      {showNarrationPanel
                        ? "Hide AI Narration Controls"
                        : "Add AI Narration to Video"}
                    </span>
                  </button>
                </div>
              )}
            </div>

            {/* Optional AI Narration Workspace */}
            {videoUrl && showNarrationPanel && (
              <div className="warm-card rounded-2xl p-5 space-y-5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#EEE5D9] pb-3">
                  <div>
                    <h3 className="text-sm font-semibold text-[#392A1C]">
                      AI Narration & Audio Merging
                    </h3>
                    <p className="text-[11px] text-[#806C55]">
                      Generate voiceover and merge into your MP4
                    </p>
                  </div>

                  {/* Section 1 — Script Source */}
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setNarrationSource("generated");
                        setNarrationScript(
                          buildGeneratedSpeechScript(
                            undefined,
                            actions,
                            demoMode === "speech" ? speechSegments : undefined
                          )
                        );
                      }}
                      className={clsx(
                        "px-3 py-1.5 rounded-lg border font-medium transition-colors",
                        narrationSource === "generated"
                          ? "bg-[#FFF0CC] border-[#E99524] text-[#392A1C]"
                          : "bg-white border-[#EEE5D9] text-[#806C55] hover:border-[#FFD166]"
                      )}
                    >
                      Use Generated Script
                    </button>
                    <button
                      type="button"
                      onClick={() => setNarrationSource("custom")}
                      className={clsx(
                        "px-3 py-1.5 rounded-lg border font-medium transition-colors",
                        narrationSource === "custom"
                          ? "bg-[#FFF0CC] border-[#E99524] text-[#392A1C]"
                          : "bg-white border-[#EEE5D9] text-[#806C55] hover:border-[#FFD166]"
                      )}
                    >
                      Custom Script
                    </button>
                  </div>
                </div>

                {/* Section 2 — Narration Script */}
                <div className="space-y-1.5">
                  <label className="font-semibold text-[#392A1C] block">
                    Timestamped Narration Script
                  </label>
                  <textarea
                    rows={6}
                    disabled={narrating}
                    value={narrationScript}
                    onChange={(e) => setNarrationScript(e.target.value)}
                    placeholder={SPEECH_SCRIPT_EXAMPLE}
                    className="w-full bg-[#FFFCF6] border border-[#EEE5D9] rounded-xl p-3 text-xs font-mono text-[#392A1C] placeholder:text-[#A99B89] focus:bg-white focus:ring-2 focus:ring-[#FFD166] focus:border-[#E99524] outline-none"
                  />
                </div>

                {/* Section 3 — Voice Configuration */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3.5 rounded-xl bg-[#FFFCF6] border border-[#EEE5D9]">
                  <div>
                    <label className="text-[#806C55] font-medium block mb-1">
                      TTS Provider
                    </label>
                    <select
                      disabled={narrating}
                      value={narrationProvider}
                      onChange={(e) =>
                        setNarrationProvider(
                          e.target.value as NarrationProvider
                        )
                      }
                      className="w-full bg-white border border-[#EEE5D9] rounded-lg px-2.5 py-2 text-[#392A1C] focus:border-[#E99524] outline-none"
                    >
                      <option value="edge">Edge Neural TTS</option>
                      <option value="elevenlabs">ElevenLabs TTS</option>
                    </select>
                  </div>

                  {narrationProvider === "edge" ? (
                    <div>
                      <label className="text-[#806C55] font-medium block mb-1">
                        Voice
                      </label>
                      <select
                        disabled={narrating}
                        value={narrationVoice}
                        onChange={(e) => setNarrationVoice(e.target.value)}
                        className="w-full bg-white border border-[#EEE5D9] rounded-lg px-2.5 py-2 text-[#392A1C] focus:border-[#E99524] outline-none"
                      >
                        {EDGE_VOICES.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : (
                    <div>
                      <label className="text-[#806C55] font-medium block mb-1">
                        ElevenLabs Voice ID
                      </label>
                      <input
                        type="text"
                        disabled={narrating}
                        placeholder="e.g. 21m00Tcm4TlvDq8ikWAM"
                        value={elevenlabsVoiceId}
                        onChange={(e) => setElevenlabsVoiceId(e.target.value)}
                        className="w-full bg-white border border-[#EEE5D9] rounded-lg px-2.5 py-2 text-[#392A1C] focus:border-[#E99524] outline-none"
                      />
                    </div>
                  )}

                  <div>
                    <label className="text-[#806C55] font-medium block mb-1">
                      Speed ({narrationSpeed.toFixed(2)}x)
                    </label>
                    <input
                      type="range"
                      min={0.75}
                      max={1.4}
                      step={0.05}
                      disabled={narrating}
                      value={narrationSpeed}
                      onChange={(e) =>
                        setNarrationSpeed(Number(e.target.value))
                      }
                      className="w-full mt-2 accent-[#E99524]"
                    />
                  </div>
                </div>

                {/* Section 4 — Audio Generation */}
                <div className="space-y-2.5">
                  <div className="flex gap-2.5">
                    <button
                      type="button"
                      disabled={narrating}
                      onClick={handleGenerateNarration}
                      className="flex-1 py-3 px-4 rounded-xl orange-cta text-white font-semibold flex items-center justify-center gap-2 transition-all disabled:opacity-50"
                    >
                      {narrating ? (
                        <Loader2 className="animate-spin size-4" />
                      ) : (
                        <Mic className="size-4" />
                      )}
                      <span>
                        {narrating
                          ? `Processing (${Math.round(narrationProgress)}%)...`
                          : masterAudioUrl
                            ? "Regenerate & Merge Narration"
                            : "Generate & Merge Narration"}
                      </span>
                    </button>

                    {narrating && (
                      <button
                        type="button"
                        onClick={handleCancelNarration}
                        className="py-3 px-4 rounded-xl bg-white hover:bg-[#DC5B65]/10 border border-[#DC5B65]/40 text-[#DC5B65] font-semibold transition-colors"
                      >
                        Cancel
                      </button>
                    )}
                  </div>

                  {(narrating || narrationStageMessage) && (
                    <div className="space-y-1.5 p-3 rounded-xl bg-[#FFFCF6] border border-[#EEE5D9]">
                      <div className="flex justify-between font-medium text-[#392A1C]">
                        <span>{narrationStageMessage}</span>
                        <span className="font-mono text-[#D96B22]">
                          {Math.round(narrationProgress)}%
                        </span>
                      </div>
                      <div className="h-2 w-full bg-[#EEE5D9] rounded-full overflow-hidden">
                        <div
                          className="h-full bg-linear-to-r from-[#FFD166] to-[#E99524] transition-all duration-300"
                          style={{ width: `${narrationProgress}%` }}
                        />
                      </div>
                    </div>
                  )}
                </div>

                {/* Section 5 — Audio Previews */}
                {masterAudioUrl && (
                  <div className="p-3.5 rounded-xl bg-[#FFF0CC]/45 border border-[#FFD166] space-y-2">
                    <div className="text-[#392A1C] font-semibold">
                      Master Voiceover Preview
                    </div>
                    <audio
                      controls
                      src={masterAudioUrl}
                      className="w-full h-9"
                    />
                  </div>
                )}

                {narrationSegments.length > 0 && (
                  <div className="space-y-2 max-h-52 overflow-y-auto pr-1">
                    <div className="text-[#806C55] font-semibold">
                      Generated Narration Segments
                    </div>
                    {narrationSegments.map((seg) => (
                      <div
                        key={seg.id}
                        className="p-3 rounded-xl bg-[#FFFCF6] border border-[#EEE5D9] space-y-1.5"
                      >
                        <div className="flex justify-between items-center">
                          <span className="font-mono font-semibold text-[#D96B22]">
                            {seg.label}
                          </span>
                          <span className="font-mono text-[#806C55]">
                            {seg.actual_duration}s
                          </span>
                        </div>
                        <p className="text-[#392A1C]">{seg.text}</p>
                        {seg.clip_url && (
                          <audio
                            controls
                            src={seg.clip_url}
                            className="w-full h-8"
                          />
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Functionality Verification Summary (Report Mode) */}
            {verificationResults.length > 0 && (
              <div className="warm-card rounded-2xl p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-[#392A1C]">
                    Functionality Verification Results
                  </h3>
                  <span className="text-xs font-mono text-[#806C55]">
                    {verificationResults.length} checked
                  </span>
                </div>

                {/* Metric Cards */}
                <div className="grid grid-cols-3 gap-2.5 text-center">
                  <div className="p-3 rounded-xl bg-[#16A36A]/10 border border-[#16A36A]/25">
                    <div className="text-lg font-bold font-mono text-[#16A36A]">
                      {presentCount}
                    </div>
                    <div className="text-[11px] font-medium text-[#392A1C]">
                      Present
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-[#DC5B65]/10 border border-[#DC5B65]/25">
                    <div className="text-lg font-bold font-mono text-[#DC5B65]">
                      {missingFunctionalities.length}
                    </div>
                    <div className="text-[11px] font-medium text-[#392A1C]">
                      Missing
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-[#FFF0CC] border border-[#FFD166]">
                    <div className="text-lg font-bold font-mono text-[#D96B22]">
                      {unverifiedFunctionalities.length}
                    </div>
                    <div className="text-[11px] font-medium text-[#392A1C]">
                      Unverified
                    </div>
                  </div>
                </div>

                {unverifiedFunctionalities.length > 0 &&
                  missingFunctionalities.length === 0 && (
                    <div className="p-3 rounded-xl bg-[#FFF0CC]/70 border border-[#FFD166] text-xs text-[#392A1C]">
                      Some functionalities could not be verified (e.g., behind
                      login or restricted controls) and were excluded from the
                      demonstration rather than marked missing.
                    </div>
                  )}

                <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                  {verificationResults.map((item) => (
                    <div
                      key={item.functionalityId}
                      className="p-3 rounded-xl bg-[#FFFCF6] border border-[#EEE5D9] text-xs space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-[#392A1C]">
                          {item.name}
                        </span>
                        {item.status === "present" && (
                          <span className="inline-flex items-center gap-1 text-[#16A36A] font-medium shrink-0">
                            <CheckCircle2 className="size-3.5" /> Present
                          </span>
                        )}
                        {item.status === "missing" && (
                          <span className="inline-flex items-center gap-1 text-[#DC5B65] font-medium shrink-0">
                            <XCircle className="size-3.5" /> Missing
                          </span>
                        )}
                        {item.status === "unverified" && (
                          <span className="inline-flex items-center gap-1 text-[#E9A23B] font-medium shrink-0">
                            <HelpCircle className="size-3.5" /> Unverified
                          </span>
                        )}
                      </div>
                      <p className="text-[#806C55]">{item.reason}</p>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Approved Plan Summary */}
            {demoPlan && demoPlan.steps.length > 0 && (
              <div className="warm-card rounded-2xl p-4 text-xs space-y-1.5">
                <div className="font-semibold text-[#392A1C]">
                  {demoPlan.title}{" "}
                  <span className="font-mono text-[#806C55]">
                    ({demoPlan.steps.length} steps)
                  </span>
                </div>
                {demoPlan.excludedFunctionalities.length > 0 && (
                  <p className="text-[#806C55]">
                    Excluded: {demoPlan.excludedFunctionalities.join(", ")}
                  </p>
                )}
              </div>
            )}

            {/* Read-Only Auto-Generated Speech Script Preview (Section 28.10) */}
            {generatedReportSpeechScript && (
              <div className="warm-card rounded-2xl p-4 text-xs space-y-2.5">
                <button
                  type="button"
                  onClick={() => setShowGeneratedScript((v) => !v)}
                  className="w-full flex items-center justify-between text-left"
                >
                  <span className="font-semibold text-[#392A1C] inline-flex items-center gap-2">
                    <Mic className="size-3.5 text-[#D96B22]" />
                    Auto-Generated Speech Script (Read-Only)
                  </span>
                  <span className="text-[11px] font-medium text-[#D96B22]">
                    {showGeneratedScript ? "Hide" : "View Script"}
                  </span>
                </button>
                {showGeneratedScript && (
                  <pre className="p-3 rounded-xl bg-[#FFFCF6] border border-[#EEE5D9] font-mono text-[11px] text-[#392A1C] whitespace-pre-wrap max-h-60 overflow-y-auto leading-relaxed">
                    {generatedReportSpeechScript}
                  </pre>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Missing Functionality Confirmation Modal */}
      {showMissingFunctionalityDialog && missingFunctionalities.length > 0 && (
        <div className="fixed inset-0 z-50 bg-[#392A1C]/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="max-w-lg w-full rounded-2xl bg-white border border-[#EEE5D9] p-6 shadow-2xl space-y-5">
            <div className="flex items-start gap-3 p-3.5 rounded-xl bg-[#FFF0CC]/70 border border-[#FFD166]">
              <div className="size-10 rounded-xl bg-[#FFD166]/40 flex items-center justify-center shrink-0">
                <AlertTriangle className="size-5 text-[#D96B22]" />
              </div>
              <div>
                <h2 className="text-lg font-bold text-[#392A1C]">
                  Review missing functionalities
                </h2>
                <p className="text-xs text-[#806C55] mt-1">
                  {missingFunctionalities.length} reported{" "}
                  {missingFunctionalities.length === 1
                    ? "functionality could"
                    : "functionalities could"}{" "}
                  not be found on the target website. Choose how to proceed:
                </p>
              </div>
            </div>

            <div className="max-h-64 overflow-y-auto space-y-2.5 pr-1">
              {missingFunctionalities.map((item) => (
                <div
                  key={item.functionalityId}
                  className="p-3.5 rounded-xl bg-[#FFFCF6] border border-[#DC5B65]/30 space-y-1.5 text-xs"
                >
                  <div className="font-semibold text-[#DC5B65] text-sm">
                    {item.name}
                  </div>
                  <p className="text-[#392A1C]">{item.reason}</p>
                  {item.evidence.length > 0 && (
                    <p className="text-[#806C55] font-mono text-[11px]">
                      Evidence: {item.evidence.join(" • ")}
                    </p>
                  )}
                </div>
              ))}
            </div>

            <div className="flex flex-col sm:flex-row gap-3 pt-1">
              <button
                type="button"
                disabled={confirmingDecision}
                onClick={() => handleConfirmationDecision("continue")}
                className="flex-1 py-3 px-4 rounded-xl orange-cta text-white text-sm font-semibold transition-all disabled:opacity-50"
              >
                {confirmingDecision
                  ? "Processing..."
                  : "Continue Without Missing Functionalities"}
              </button>
              <button
                type="button"
                disabled={confirmingDecision}
                onClick={() => handleConfirmationDecision("stop")}
                className="flex-1 py-3 px-4 rounded-xl bg-white hover:bg-[#DC5B65]/10 border border-[#EEE5D9] hover:border-[#DC5B65]/50 text-[#392A1C] hover:text-[#DC5B65] text-sm font-semibold transition-colors disabled:opacity-50"
              >
                Stop Video Generation
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
