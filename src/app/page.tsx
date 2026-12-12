"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Download,
  ExternalLink,
  FileText,
  HelpCircle,
  Loader2,
  Mic,
  Play,
  Plus,
  ScrollText,
  Sparkles,
  StopCircle,
  Trash2,
  Volume2,
  Wand2,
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
  const [showPasteSpeech, setShowPasteSpeech] = useState(false);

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
    setShowNarrationPanel(false);
    setNarrationSegments([]);
    setMasterAudioUrl(null);
    setRemoteNarrationJobId(null);
    setNarrationProgress(0);
    setNarrationStageMessage("");
  };

  const executeReportRecording = async (activeJobId: string) => {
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
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Video generation failed.");
      }

      setVideoUrl(data.videoUrl);
      setActions(data.actions || []);
      if (data.demoPlan) setDemoPlan(data.demoPlan);
      setStatusMessage("Video ready.");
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

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Something went wrong");
      }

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

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Report analysis failed.");
      }

      setJobId(data.jobId);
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
      await executeReportRecording(data.jobId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Report analysis failed.";
      setError(msg);
      setStatusMessage("");
      setAnalyzing(false);
    }
  };

  const handleSpeechSubmit = async () => {
    if (speechSegments.length === 0) {
      setError("Please add at least one narration segment.");
      return;
    }
    for (let i = 0; i < speechSegments.length; i++) {
      const seg = speechSegments[i];
      if (!seg.text.trim()) {
        setError(`Segment ${i + 1} cannot have empty speech text.`);
        return;
      }
      if (seg.endTime <= seg.startTime) {
        setError(`Segment ${i + 1} end time must be greater than start time.`);
        return;
      }
    }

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
          segments: speechSegments,
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Speech script generation failed.");
      }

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

  const addSpeechSegment = () => {
    const lastEnd =
      speechSegments.length > 0
        ? speechSegments[speechSegments.length - 1].endTime
        : 0;
    setSpeechSegments((prev) => [
      ...prev,
      {
        id: `seg-${Date.now()}`,
        startTime: lastEnd,
        endTime: lastEnd + 8,
        text: "",
        functionality: "",
      },
    ]);
  };

  const updateSpeechSegment = (
    id: string,
    patch: Partial<SpeechSegment>
  ) => {
    setSpeechSegments((prev) =>
      prev.map((s) => (s.id === id ? { ...s, ...patch } : s))
    );
  };

  const deleteSpeechSegment = (id: string) => {
    setSpeechSegments((prev) => prev.filter((s) => s.id !== id));
  };

  const moveSpeechSegment = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= speechSegments.length) return;
    setSpeechSegments((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const handleParsePastedSpeech = () => {
    const parsed = parsePastedSpeechClient(pastedSpeechScript);
    if (parsed.length === 0) {
      setError(
        "Could not parse any timestamped segments. Use format like '00:00 - 00:08' followed by narration text."
      );
      return;
    }
    setError(null);
    setSpeechSegments(parsed);
    setShowPasteSpeech(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (demoMode === "script") {
      await handleScriptSubmit();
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
        body: JSON.stringify({ jobId, decision }),
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Failed to process confirmation decision.");
      }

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

      await executeReportRecording(jobId);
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

      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Refinement failed");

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

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to start narration job.");
      }

      const rJobId = data.remoteJobId as string;
      setRemoteNarrationJobId(rJobId);

      if (narrationPollRef.current) clearInterval(narrationPollRef.current);
      narrationPollRef.current = setInterval(async () => {
        try {
          const stRes = await fetch(
            `/api/narration-status/${encodeURIComponent(rJobId)}`
          );
          const stData = await stRes.json();
          if (!stRes.ok) {
            throw new Error(stData.error || "Status check failed.");
          }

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

  return (
    <main className="min-h-screen bg-[radial-gradient(ellipse_at_top,var(--tw-gradient-stops))] from-slate-900 via-slate-950 to-black text-white selection:bg-blue-500/30">
      {/* Header */}
      <header className="fixed top-0 w-full z-40 border-b border-white/5 bg-slate-950/60 backdrop-blur-md">
        <div className="container mx-auto px-6 h-16 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="size-8 rounded-lg bg-blue-600 flex items-center justify-center glow">
              <Play className="fill-white size-4" />
            </div>
            <span className="font-bold text-lg tracking-tight">
              AutoDemo<span className="text-blue-500">.ai</span>
            </span>
          </div>
          <div className="text-sm text-slate-400">
            Dual-Mode Demonstration Engine • Gemini & Playwright
          </div>
        </div>
      </header>

      <div className="container mx-auto px-6 pt-28 pb-20">
        {/* Hero */}
        <div className="max-w-3xl mx-auto text-center mb-12 space-y-5">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-blue-500/10 border border-blue-500/20 text-blue-400 text-sm font-medium">
            <Sparkles className="size-3" />
            <span>Script-Based & Report-Verified Video Generation</span>
          </div>
          <h1 className="text-4xl md:text-6xl font-extrabold tracking-tight leading-tight">
            Turn Website Interactions into <br />
            <span className="gradient-text">Professional Videos</span>
          </h1>
          <p className="text-base md:text-lg text-slate-400 max-w-2xl mx-auto leading-relaxed">
            Provide an explicit demonstration script or paste a detailed
            functionality report—AutoDemo.ai verifies live website behaviour and
            records an accurate demo video.
          </p>
        </div>

        {/* Main Grid */}
        <div className="grid lg:grid-cols-2 gap-10 items-start max-w-6xl mx-auto">
          {/* Left Panel: Mode Selection & Form */}
          <div className="glass-panel p-7 rounded-2xl relative overflow-hidden group">
            <div className="absolute top-0 left-0 w-full h-1 bg-linear-to-r from-transparent via-blue-500 to-transparent opacity-50 group-hover:opacity-100 transition-opacity" />

            {/* Mode Selector */}
            <div className="mb-6">
              <label className="text-xs font-semibold uppercase tracking-wider text-slate-400 block mb-2.5">
                Demonstration Mode
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => {
                    setDemoMode("script");
                    setError(null);
                  }}
                  className={clsx(
                    "p-3 rounded-xl border text-left transition-all flex items-start gap-2.5",
                    demoMode === "script"
                      ? "bg-blue-600/20 border-blue-500 text-white shadow-lg shadow-blue-500/10"
                      : "bg-slate-900/50 border-white/10 text-slate-400 hover:border-white/20 hover:text-slate-200"
                  )}
                >
                  <ScrollText
                    className={clsx(
                      "size-4 shrink-0 mt-0.5",
                      demoMode === "script" ? "text-blue-400" : "text-slate-500"
                    )}
                  />
                  <div>
                    <div className="text-xs font-semibold">Script Mode</div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      Step sequence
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
                    "p-3 rounded-xl border text-left transition-all flex items-start gap-2.5",
                    demoMode === "report"
                      ? "bg-purple-600/20 border-purple-500 text-white shadow-lg shadow-purple-500/10"
                      : "bg-slate-900/50 border-white/10 text-slate-400 hover:border-white/20 hover:text-slate-200"
                  )}
                >
                  <FileText
                    className={clsx(
                      "size-4 shrink-0 mt-0.5",
                      demoMode === "report"
                        ? "text-purple-400"
                        : "text-slate-500"
                    )}
                  />
                  <div>
                    <div className="text-xs font-semibold">Report Mode</div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      Verify & demo
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => {
                    setDemoMode("speech");
                    setError(null);
                  }}
                  className={clsx(
                    "p-3 rounded-xl border text-left transition-all flex items-start gap-2.5",
                    demoMode === "speech"
                      ? "bg-emerald-600/20 border-emerald-500 text-white shadow-lg shadow-emerald-500/10"
                      : "bg-slate-900/50 border-white/10 text-slate-400 hover:border-white/20 hover:text-slate-200"
                  )}
                >
                  <Mic
                    className={clsx(
                      "size-4 shrink-0 mt-0.5",
                      demoMode === "speech"
                        ? "text-emerald-400"
                        : "text-slate-500"
                    )}
                  />
                  <div>
                    <div className="text-xs font-semibold">Speech Script</div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      Timed narration
                    </div>
                  </div>
                </button>
              </div>
            </div>

            <form onSubmit={handleSubmit} className="space-y-5">
              {/* Target URL */}
              <div className="space-y-2">
                <label className="text-sm font-medium text-slate-300 ml-1">
                  Target Website URL
                </label>
                <div className="relative">
                  <ExternalLink className="absolute left-3 top-3 size-5 text-slate-500" />
                  <input
                    type="url"
                    required
                    disabled={isBusy}
                    placeholder="https://example.com"
                    className="w-full bg-slate-900/50 border border-white/10 rounded-xl py-3 pl-10 pr-4 focus:ring-2 focus:ring-blue-500/50 focus:border-blue-500/50 outline-none transition-all placeholder:text-slate-600"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                  />
                </div>
              </div>

              {/* Script, Report, or Speech Script Input */}
              {demoMode === "script" ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="text-sm font-medium text-slate-300 ml-1">
                      Demonstration Script
                    </label>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        setScriptContent(SCRIPT_EXAMPLE);
                        setInstructions(SCRIPT_EXAMPLE);
                      }}
                      className="text-xs text-blue-400 hover:text-blue-300 transition-colors"
                    >
                      Insert Example Script
                    </button>
                  </div>
                  <textarea
                    required
                    disabled={isBusy}
                    rows={7}
                    placeholder={SCRIPT_EXAMPLE}
                    className="w-full bg-slate-900/50 border border-white/10 rounded-xl p-4 text-sm focus:ring-2 focus:ring-blue-500/50 focus:border-blue-500/50 outline-none transition-all resize-y placeholder:text-slate-600"
                    value={scriptContent}
                    onChange={(e) => {
                      setScriptContent(e.target.value);
                      setInstructions(e.target.value);
                    }}
                  />
                </div>
              ) : demoMode === "report" ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="text-sm font-medium text-slate-300 ml-1">
                      Detailed Functionality Report
                    </label>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setReportContent(REPORT_EXAMPLE)}
                      className="text-xs text-purple-400 hover:text-purple-300 transition-colors"
                    >
                      Insert Example Report
                    </button>
                  </div>
                  <textarea
                    required
                    disabled={isBusy}
                    rows={11}
                    placeholder={REPORT_EXAMPLE}
                    className="w-full bg-slate-900/50 border border-white/10 rounded-xl p-4 text-sm focus:ring-2 focus:ring-purple-500/50 focus:border-purple-500/50 outline-none transition-all resize-y placeholder:text-slate-600"
                    value={reportContent}
                    onChange={(e) => setReportContent(e.target.value)}
                  />
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <label className="text-sm font-medium text-slate-300 ml-1">
                      Timestamped Narration Segments
                    </label>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setShowPasteSpeech((v) => !v)}
                        className="text-xs text-emerald-400 hover:text-emerald-300 transition-colors"
                      >
                        {showPasteSpeech ? "Hide Paste Box" : "Paste Full Script"}
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={addSpeechSegment}
                        className="inline-flex items-center gap-1 text-xs px-2.5 py-1 rounded-lg bg-emerald-600/20 border border-emerald-500/30 text-emerald-300 hover:bg-emerald-600/30 transition-colors"
                      >
                        <Plus className="size-3.5" /> Add Segment
                      </button>
                    </div>
                  </div>

                  {showPasteSpeech && (
                    <div className="p-3.5 rounded-xl bg-slate-900/80 border border-emerald-500/30 space-y-2.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-slate-300 font-medium">
                          Paste Timestamped Script
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setPastedSpeechScript(SPEECH_SCRIPT_EXAMPLE)
                          }
                          className="text-emerald-400 hover:text-emerald-300"
                        >
                          Insert Example
                        </button>
                      </div>
                      <textarea
                        rows={6}
                        placeholder={SPEECH_SCRIPT_EXAMPLE}
                        className="w-full bg-slate-950/70 border border-white/10 rounded-lg p-3 text-xs focus:ring-1 focus:ring-emerald-500 outline-none"
                        value={pastedSpeechScript}
                        onChange={(e) => setPastedSpeechScript(e.target.value)}
                      />
                      <button
                        type="button"
                        onClick={handleParsePastedSpeech}
                        className="w-full py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition-colors"
                      >
                        Parse Into Segments
                      </button>
                    </div>
                  )}

                  <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
                    {speechSegments.map((seg, idx) => (
                      <div
                        key={seg.id}
                        className="p-3 rounded-xl bg-slate-900/60 border border-white/10 space-y-2 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-emerald-400">
                              #{idx + 1}
                            </span>
                            <label className="text-slate-400">Start (s)</label>
                            <input
                              type="number"
                              min={0}
                              step={1}
                              disabled={isBusy}
                              value={seg.startTime}
                              onChange={(e) =>
                                updateSpeechSegment(seg.id, {
                                  startTime: Math.max(0, Number(e.target.value)),
                                })
                              }
                              className="w-16 bg-slate-950 border border-white/10 rounded-md px-2 py-1 text-white"
                            />
                            <label className="text-slate-400">End (s)</label>
                            <input
                              type="number"
                              min={1}
                              step={1}
                              disabled={isBusy}
                              value={seg.endTime}
                              onChange={(e) =>
                                updateSpeechSegment(seg.id, {
                                  endTime: Math.max(1, Number(e.target.value)),
                                })
                              }
                              className="w-16 bg-slate-950 border border-white/10 rounded-md px-2 py-1 text-white"
                            />
                            <span className="text-slate-500">
                              ({formatSeconds(seg.startTime)} -{" "}
                              {formatSeconds(seg.endTime)})
                            </span>
                          </div>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={isBusy || idx === 0}
                              onClick={() => moveSpeechSegment(idx, -1)}
                              className="p-1 text-slate-400 hover:text-white disabled:opacity-30"
                              title="Move up"
                            >
                              <ArrowUp className="size-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={
                                isBusy || idx === speechSegments.length - 1
                              }
                              onClick={() => moveSpeechSegment(idx, 1)}
                              className="p-1 text-slate-400 hover:text-white disabled:opacity-30"
                              title="Move down"
                            >
                              <ArrowDown className="size-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={isBusy || speechSegments.length <= 1}
                              onClick={() => deleteSpeechSegment(seg.id)}
                              className="p-1 text-red-400/70 hover:text-red-400 disabled:opacity-30"
                              title="Delete segment"
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          </div>
                        </div>

                        <input
                          type="text"
                          disabled={isBusy}
                          placeholder="Optional website functionality (e.g. Navigation Menu, Search Bar)"
                          value={seg.functionality || ""}
                          onChange={(e) =>
                            updateSpeechSegment(seg.id, {
                              functionality: e.target.value,
                            })
                          }
                          className="w-full bg-slate-950/70 border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-200 placeholder:text-slate-600"
                        />

                        <textarea
                          rows={2}
                          required
                          disabled={isBusy}
                          placeholder="Spoken narration text for this segment..."
                          value={seg.text}
                          onChange={(e) =>
                            updateSpeechSegment(seg.id, { text: e.target.value })
                          }
                          className="w-full bg-slate-950/70 border border-white/10 rounded-lg p-2.5 text-xs text-white placeholder:text-slate-600 resize-none"
                        />
                      </div>
                    ))}
                  </div>

                  {/* Narration Timeline Preview */}
                  {speechSegments.length > 0 && (
                    <div className="p-3 rounded-xl bg-slate-950/60 border border-white/5 space-y-1.5 text-[11px]">
                      <div className="flex items-center justify-between text-slate-400">
                        <span className="font-medium text-slate-300">
                          Narration Timeline Preview
                        </span>
                        <span>
                          Total:{" "}
                          {formatSeconds(
                            Math.max(...speechSegments.map((s) => s.endTime))
                          )}
                        </span>
                      </div>
                      <div className="flex gap-1 h-3 rounded-md overflow-hidden bg-slate-900">
                        {speechSegments.map((seg) => {
                          const total = Math.max(
                            1,
                            ...speechSegments.map((s) => s.endTime)
                          );
                          const widthPct = Math.max(
                            6,
                            ((seg.endTime - seg.startTime) / total) * 100
                          );
                          return (
                            <div
                              key={seg.id}
                              style={{ width: `${widthPct}%` }}
                              title={`${formatSeconds(seg.startTime)}-${formatSeconds(seg.endTime)}: ${seg.functionality || seg.text}`}
                              className="bg-emerald-500/60 hover:bg-emerald-400 transition-colors h-full"
                            />
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}

              <button
                type="submit"
                disabled={isBusy}
                className={clsx(
                  "w-full py-4 rounded-xl font-bold text-base transition-all flex items-center justify-center gap-2 shadow-lg",
                  isBusy
                    ? "bg-slate-800 text-slate-300 cursor-not-allowed"
                    : demoMode === "script"
                      ? "bg-blue-600 hover:bg-blue-500 text-white hover:shadow-blue-500/25 active:scale-[0.98]"
                      : demoMode === "report"
                        ? "bg-purple-600 hover:bg-purple-500 text-white hover:shadow-purple-500/25 active:scale-[0.98]"
                        : "bg-emerald-600 hover:bg-emerald-500 text-white hover:shadow-emerald-500/25 active:scale-[0.98]"
                )}
              >
                {analyzing || loading ? (
                  <>
                    <Loader2 className="animate-spin size-5" />
                    <span>{statusMessage || "Processing..."}</span>
                  </>
                ) : demoMode === "script" ? (
                  <>
                    <span>Generate Script Demo</span>
                    <Play className="size-4 fill-white/60" />
                  </>
                ) : demoMode === "report" ? (
                  <>
                    <span>Analyze Report & Generate Demo</span>
                    <Sparkles className="size-4" />
                  </>
                ) : (
                  <>
                    <span>Generate Narrated Demo</span>
                    <Mic className="size-4" />
                  </>
                )}
              </button>
            </form>

            {/* Live Progress Feed */}
            {(isBusy || completedActions.length > 0) && (
              <div className="mt-5 p-4 rounded-xl bg-slate-900/60 border border-white/10 space-y-2 text-xs">
                <div className="flex items-center justify-between text-slate-300 font-medium">
                  <span>Execution Status</span>
                  <span className="text-blue-400">{statusMessage}</span>
                </div>
                {currentAction && (
                  <div className="text-amber-300 flex items-center gap-1.5">
                    <Loader2 className="size-3.5 animate-spin shrink-0" />
                    <span className="truncate">Current: {currentAction}</span>
                  </div>
                )}
                {completedActions.length > 0 && (
                  <div className="max-h-28 overflow-y-auto space-y-1 pt-1 border-t border-white/5">
                    {completedActions.map((act, idx) => (
                      <div
                        key={`${act}-${idx}`}
                        className="text-emerald-400/90 flex items-center gap-1.5"
                      >
                        <CheckCircle2 className="size-3 shrink-0" />
                        <span className="truncate">{act}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {cancellationMessage && (
              <div className="mt-5 p-4 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-300 text-sm flex items-start gap-2.5">
                <StopCircle className="size-5 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">Generation Cancelled</p>
                  <p className="text-xs text-amber-200/80 mt-0.5">
                    {cancellationMessage}
                  </p>
                </div>
              </div>
            )}

            {error && (
              <div className="mt-5 p-4 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-sm">
                <p className="font-semibold">Operation Failed</p>
                <p className="mt-0.5">{error}</p>
              </div>
            )}
          </div>

          {/* Right Panel: Preview, Verification Summary, & Actions */}
          <div className="space-y-6">
            <div
              className={clsx(
                "aspect-video rounded-2xl border border-white/10 bg-black/50 overflow-hidden flex items-center justify-center relative group",
                !videoUrl && "border-dashed"
              )}
            >
              {videoUrl ? (
                <video
                  src={videoUrl}
                  controls
                  className="w-full h-full object-contain"
                  autoPlay
                  key={videoUrl}
                />
              ) : (
                <div className="text-center space-y-4 p-8">
                  <div className="size-20 bg-slate-900/50 rounded-full flex items-center justify-center mx-auto border border-white/5 group-hover:scale-110 transition-transform duration-500">
                    <Play className="size-8 text-slate-700 ml-1" />
                  </div>
                  <div className="space-y-1">
                    <p className="text-slate-400 font-medium">
                      No video generated yet
                    </p>
                    <p className="text-slate-600 text-sm">
                      Your demonstration preview will appear here
                    </p>
                  </div>
                </div>
              )}
            </div>

            {videoUrl && (
              <div className="flex flex-col gap-3">
                <div className="flex gap-4">
                  <button
                    onClick={handleRefine}
                    disabled={refining || !actions.length}
                    className={clsx(
                      "flex-1 py-3 px-6 rounded-xl font-medium flex items-center justify-center gap-2 transition-all border border-purple-500/20",
                      refining
                        ? "bg-purple-900/20 text-purple-300 cursor-wait"
                        : !actions.length
                          ? "bg-slate-900/50 text-slate-500 cursor-not-allowed"
                          : "bg-purple-600/10 hover:bg-purple-600/20 text-purple-300 hover:text-purple-200"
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
                    className="flex-1 py-3 px-6 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-medium flex items-center justify-center gap-2 transition-colors border border-white/5"
                  >
                    <Download className="size-4" />
                    Download MP4
                  </a>
                </div>
                {actions.length > 0 && !refining && (
                  <p className="text-center text-xs text-slate-500">
                    Refine applies FFmpeg dynamic zoom & pan to verified
                    interactions.
                  </p>
                )}

                {/* Optional AI Narration Button (Section 27.9) */}
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={openNarrationPanel}
                  className="w-full py-3 px-5 rounded-xl bg-emerald-600/15 hover:bg-emerald-600/25 border border-emerald-500/30 text-emerald-300 text-sm font-semibold flex items-center justify-center gap-2 transition-colors"
                >
                  <Volume2 className="size-4" />
                  <span>
                    {showNarrationPanel
                      ? "Hide AI Narration Controls"
                      : "Add AI Narration to Video"}
                  </span>
                </button>

                {showNarrationPanel && (
                  <div className="p-5 rounded-2xl bg-slate-900/70 border border-emerald-500/25 space-y-4 text-xs">
                    <div className="flex items-center justify-between">
                      <h3 className="text-sm font-semibold text-white">
                        AI Narration & Audio Merging
                      </h3>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setNarrationSource("generated");
                            setNarrationScript(
                              buildGeneratedSpeechScript(
                                undefined,
                                actions,
                                demoMode === "speech"
                                  ? speechSegments
                                  : undefined
                              )
                            );
                          }}
                          className={clsx(
                            "px-2.5 py-1 rounded-lg border transition-colors",
                            narrationSource === "generated"
                              ? "bg-emerald-600/25 border-emerald-500 text-emerald-200"
                              : "bg-slate-950/60 border-white/10 text-slate-400"
                          )}
                        >
                          Use Generated Script
                        </button>
                        <button
                          type="button"
                          onClick={() => setNarrationSource("custom")}
                          className={clsx(
                            "px-2.5 py-1 rounded-lg border transition-colors",
                            narrationSource === "custom"
                              ? "bg-emerald-600/25 border-emerald-500 text-emerald-200"
                              : "bg-slate-950/60 border-white/10 text-slate-400"
                          )}
                        >
                          Custom Script
                        </button>
                      </div>
                    </div>

                    <textarea
                      rows={6}
                      disabled={narrating}
                      value={narrationScript}
                      onChange={(e) => setNarrationScript(e.target.value)}
                      placeholder={SPEECH_SCRIPT_EXAMPLE}
                      className="w-full bg-slate-950/80 border border-white/10 rounded-xl p-3 text-xs text-slate-100 placeholder:text-slate-600 outline-none focus:ring-1 focus:ring-emerald-500"
                    />

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                      <div>
                        <label className="text-slate-400 block mb-1">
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
                          className="w-full bg-slate-950 border border-white/10 rounded-lg px-2.5 py-2 text-slate-200"
                        >
                          <option value="edge">Edge Neural TTS</option>
                          <option value="elevenlabs">ElevenLabs TTS</option>
                        </select>
                      </div>

                      {narrationProvider === "edge" ? (
                        <div>
                          <label className="text-slate-400 block mb-1">
                            Voice
                          </label>
                          <select
                            disabled={narrating}
                            value={narrationVoice}
                            onChange={(e) => setNarrationVoice(e.target.value)}
                            className="w-full bg-slate-950 border border-white/10 rounded-lg px-2.5 py-2 text-slate-200"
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
                          <label className="text-slate-400 block mb-1">
                            ElevenLabs Voice ID
                          </label>
                          <input
                            type="text"
                            disabled={narrating}
                            placeholder="e.g. 21m00Tcm4TlvDq8ikWAM"
                            value={elevenlabsVoiceId}
                            onChange={(e) =>
                              setElevenlabsVoiceId(e.target.value)
                            }
                            className="w-full bg-slate-950 border border-white/10 rounded-lg px-2.5 py-2 text-slate-200"
                          />
                        </div>
                      )}

                      <div>
                        <label className="text-slate-400 block mb-1">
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
                          className="w-full mt-2 accent-emerald-500"
                        />
                      </div>
                    </div>

                    <div className="flex gap-2.5">
                      <button
                        type="button"
                        disabled={narrating}
                        onClick={handleGenerateNarration}
                        className="flex-1 py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-semibold flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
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
                          className="py-2.5 px-4 rounded-xl bg-red-600/20 hover:bg-red-600/30 border border-red-500/30 text-red-300 font-semibold"
                        >
                          Cancel
                        </button>
                      )}
                    </div>

                    {(narrating || narrationStageMessage) && (
                      <div className="space-y-1.5">
                        <div className="flex justify-between text-slate-300">
                          <span>{narrationStageMessage}</span>
                          <span>{Math.round(narrationProgress)}%</span>
                        </div>
                        <div className="h-1.5 w-full bg-slate-950 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-emerald-500 transition-all duration-300"
                            style={{ width: `${narrationProgress}%` }}
                          />
                        </div>
                      </div>
                    )}

                    {masterAudioUrl && (
                      <div className="p-3 rounded-xl bg-slate-950/70 border border-white/10 space-y-1.5">
                        <div className="text-slate-300 font-medium">
                          Master Voiceover Preview
                        </div>
                        <audio
                          controls
                          src={masterAudioUrl}
                          className="w-full h-8"
                        />
                      </div>
                    )}

                    {narrationSegments.length > 0 && (
                      <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                        <div className="text-slate-400 font-medium">
                          Generated Narration Segments
                        </div>
                        {narrationSegments.map((seg) => (
                          <div
                            key={seg.id}
                            className="p-2.5 rounded-lg bg-slate-950/60 border border-white/5 space-y-1.5"
                          >
                            <div className="flex justify-between text-slate-300">
                              <span className="font-semibold text-emerald-400">
                                {seg.label}
                              </span>
                              <span className="text-slate-500">
                                {seg.actual_duration}s
                              </span>
                            </div>
                            <p className="text-slate-400">{seg.text}</p>
                            {seg.clip_url && (
                              <audio
                                controls
                                src={seg.clip_url}
                                className="w-full h-7"
                              />
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Verification Summary Panel (Report Mode) */}
            {verificationResults.length > 0 && (
              <div className="p-5 rounded-2xl bg-slate-900/50 border border-white/10 space-y-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-slate-200">
                    Functionality Verification Results
                  </h3>
                  <div className="flex items-center gap-2 text-xs">
                    <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400">
                      {presentCount} Present
                    </span>
                    <span className="px-2 py-0.5 rounded-full bg-red-500/15 text-red-400">
                      {missingFunctionalities.length} Missing
                    </span>
                    <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-400">
                      {unverifiedFunctionalities.length} Unverified
                    </span>
                  </div>
                </div>

                {unverifiedFunctionalities.length > 0 &&
                  missingFunctionalities.length === 0 && (
                    <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-xs text-amber-200">
                      Some functionalities could not be verified (e.g., behind
                      login or restricted controls) and were excluded from the
                      demonstration rather than marked missing.
                    </div>
                  )}

                <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                  {verificationResults.map((item) => (
                    <div
                      key={item.functionalityId}
                      className="p-3 rounded-xl bg-slate-950/60 border border-white/5 text-xs space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-200">
                          {item.name}
                        </span>
                        {item.status === "present" && (
                          <span className="inline-flex items-center gap-1 text-emerald-400 shrink-0">
                            <CheckCircle2 className="size-3.5" /> Present
                          </span>
                        )}
                        {item.status === "missing" && (
                          <span className="inline-flex items-center gap-1 text-red-400 shrink-0">
                            <XCircle className="size-3.5" /> Missing
                          </span>
                        )}
                        {item.status === "unverified" && (
                          <span className="inline-flex items-center gap-1 text-amber-400 shrink-0">
                            <HelpCircle className="size-3.5" /> Unverified
                          </span>
                        )}
                      </div>
                      <p className="text-slate-400">{item.reason}</p>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Approved Plan Summary */}
            {demoPlan && demoPlan.steps.length > 0 && (
              <div className="p-4 rounded-2xl bg-slate-900/30 border border-white/5 text-xs space-y-2">
                <div className="font-semibold text-slate-300">
                  {demoPlan.title} ({demoPlan.steps.length} steps)
                </div>
                {demoPlan.excludedFunctionalities.length > 0 && (
                  <p className="text-slate-500">
                    Excluded: {demoPlan.excludedFunctionalities.join(", ")}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Missing Functionality Confirmation Dialog */}
      {showMissingFunctionalityDialog && missingFunctionalities.length > 0 && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="max-w-lg w-full rounded-2xl bg-slate-900 border border-white/10 p-6 shadow-2xl space-y-5">
            <div className="flex items-start gap-3">
              <div className="size-10 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center shrink-0">
                <AlertTriangle className="size-5 text-amber-400" />
              </div>
              <div>
                <h2 className="text-lg font-bold text-white">
                  Some functionalities are missing
                </h2>
                <p className="text-sm text-slate-400 mt-1">
                  {missingFunctionalities.length} reported{" "}
                  {missingFunctionalities.length === 1
                    ? "functionality could"
                    : "functionalities could"}{" "}
                  not be found on the target website. Choose how to proceed:
                </p>
              </div>
            </div>

            <div className="max-h-64 overflow-y-auto space-y-3 pr-1">
              {missingFunctionalities.map((item) => (
                <div
                  key={item.functionalityId}
                  className="p-3.5 rounded-xl bg-slate-950/70 border border-red-500/20 space-y-1.5 text-xs"
                >
                  <div className="font-semibold text-red-300 text-sm">
                    {item.name}
                  </div>
                  <p className="text-slate-300">{item.reason}</p>
                  {item.evidence.length > 0 && (
                    <p className="text-slate-500">
                      Evidence: {item.evidence.join(" • ")}
                    </p>
                  )}
                </div>
              ))}
            </div>

            <div className="flex flex-col sm:flex-row gap-3 pt-2">
              <button
                type="button"
                disabled={confirmingDecision}
                onClick={() => handleConfirmationDecision("continue")}
                className="flex-1 py-3 px-4 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold transition-colors disabled:opacity-50"
              >
                {confirmingDecision
                  ? "Processing..."
                  : "Continue Without Missing Functionalities"}
              </button>
              <button
                type="button"
                disabled={confirmingDecision}
                onClick={() => handleConfirmationDecision("stop")}
                className="flex-1 py-3 px-4 rounded-xl bg-slate-800 hover:bg-red-600/20 border border-white/10 hover:border-red-500/40 text-slate-200 hover:text-red-300 text-sm font-semibold transition-colors disabled:opacity-50"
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
