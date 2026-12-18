import fs from "fs";
import path from "path";
import { NextRequest, NextResponse } from "next/server";
import { generateAutoSpeechScript } from "@/lib/auto-speech-generator";
import { runAgenticSession } from "@/lib/browser-automation";
import { generateDemoPlan } from "@/lib/demo-planner";
import { DemoMode, SpeechSegment } from "@/lib/demo-types";
import {
  createJob,
  getJob,
  isJobCancelled,
  restoreJobFromToken,
  setJobStatus,
  updateJob,
} from "@/lib/job-manager";
import {
  fetchRemoteNarrationMedia,
  getRemoteNarrationStatus,
  startRemoteNarrationJob,
} from "@/lib/narration-client";
import { NarrationProvider } from "@/lib/narration-types";
import {
  checkRateLimit,
  getVideoDir,
  toClientVideoUrl,
  validatePublicUrl,
} from "@/lib/security";
import {
  formatSecondsLabel,
} from "@/lib/speech-script-parser";
import {
  parseSpeechScript,
  synthesizeSpeechSegments,
  validateSpeechSegments,
} from "@/lib/speech-script";
import {
  prepareSynchronizedDemoPlan,
  reconcileNarrationWithExecution,
} from "@/lib/speech-sync-manager";
import {
  DEFAULT_TRIM_START_SECONDS,
  editAndPolishVideo,
  muxNarrationAudio,
} from "@/lib/video-refiner-v2";
import {
  isPythonBackendEnabled,
  pollPythonJob,
  proxyJson,
} from "@/lib/python-backend-client";

export const maxDuration = 300;

/**
 * Adjusts narration segment timestamps after trimming the opening seconds of
 * the raw recording while preserving all narration segments and order.
 */
function shiftSpeechSegmentsForTrim(
  segments: SpeechSegment[],
  trimOffsetSeconds: number
): SpeechSegment[] {
  if (!trimOffsetSeconds || trimOffsetSeconds <= 0) return segments;
  let cursor = 0;
  return segments.map((seg) => {
    const originalDur = Math.max(1.5, seg.endTime - seg.startTime);
    const shiftedStart = Math.max(cursor, seg.startTime - trimOffsetSeconds);
    const shiftedEnd = Math.max(shiftedStart + originalDur, seg.endTime - trimOffsetSeconds);
    cursor = shiftedEnd;
    return {
      ...seg,
      startTime: Number(shiftedStart.toFixed(2)),
      endTime: Number(shiftedEnd.toFixed(2)),
    };
  });
}

async function synthesizeAndMergeAudio(params: {
  jobId: string;
  videoUrl: string;
  segments: SpeechSegment[];
  scriptText: string;
  voice: string;
  speakingSpeed: number;
  ttsProvider: NarrationProvider;
  elevenlabsVoiceId?: string;
  outputPrefix: string;
}): Promise<string> {
  const {
    jobId,
    videoUrl,
    segments,
    scriptText,
    voice,
    speakingSpeed,
    ttsProvider,
    elevenlabsVoiceId,
    outputPrefix,
  } = params;

  if ((process.env.PYTHON_MEDIA_SERVICE_URL || "").trim()) {
    setJobStatus(jobId, "synthesizing_speech", "Generating narration audio...");

    const remote = await startRemoteNarrationJob({
      videoUrl,
      scriptText,
      voice,
      speakingSpeed,
      ttsProvider,
      elevenlabsVoiceId,
      requestedJobId: jobId,
    });

    const pollStart = Date.now();
    while (Date.now() - pollStart < 180_000) {
      if (isJobCancelled(jobId)) {
        throw new Error("Demonstration cancelled by user.");
      }
      const st = await getRemoteNarrationStatus(remote.jobId);
      if (st.stage === "merging_audio_and_video") {
        setJobStatus(jobId, "muxing_audio", "Synchronizing audio and video...");
      } else if (st.stage === "finalizing_mp4") {
        setJobStatus(jobId, "muxing_audio", "Finalizing MP4...");
      }

      if (st.status === "completed") {
        const mediaResp = await fetchRemoteNarrationMedia(
          remote.jobId,
          "output",
          "final-video.mp4"
        );
        const buf = Buffer.from(await mediaResp.arrayBuffer());
        const localName = `${outputPrefix}-${jobId}.mp4`;
        const localPath = path.join(getVideoDir(), localName);
        fs.writeFileSync(localPath, buf);
        return toClientVideoUrl(localPath, localName);
      }
      if (st.status === "failed" || st.status === "cancelled") {
        throw new Error(st.error || `Remote narration job ${st.status}.`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error("Remote narration service timed out.");
  }

  let cleanupDir: string | undefined;
  try {
    setJobStatus(jobId, "synthesizing_speech", "Generating narration audio...");
    const synth = await synthesizeSpeechSegments(segments, jobId, voice);
    cleanupDir = synth.cleanupDir;

    setJobStatus(jobId, "muxing_audio", "Synchronizing audio and video...");
    return await muxNarrationAudio(videoUrl, synth.combinedAudioPath);
  } finally {
    if (cleanupDir) {
      try {
        fs.rmSync(cleanupDir, { recursive: true, force: true });
      } catch {
        // Ignore temp audio cleanup errors
      }
    }
  }
}

export async function POST(req: NextRequest) {
  const clientIp = req.headers.get("x-forwarded-for") || "local";
  const rate = checkRateLimit(`generate:${clientIp}`, 15, 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: `Rate limit exceeded. Retry in ${rate.retryAfterSeconds}s.` },
      { status: 429 }
    );
  }

  let activeJobId: string | undefined;

  try {
    const body = await req.json();
    const {
      url,
      mode,
      content,
      instructions,
      segments,
      rawScript,
      voice,
      speakingSpeed,
      ttsProvider,
      elevenlabsVoiceId,
      includeAudio,
      jobId: providedJobId,
      jobStateToken,
    } = body as {
      url?: string;
      mode?: DemoMode;
      content?: string;
      instructions?: string;
      segments?: SpeechSegment[];
      rawScript?: string;
      voice?: string;
      speakingSpeed?: number;
      ttsProvider?: NarrationProvider;
      elevenlabsVoiceId?: string;
      includeAudio?: boolean;
      jobId?: string;
      jobStateToken?: string;
    };

    const resolvedMode: DemoMode = mode || "script";
    const scriptText = (content ?? instructions ?? "").trim();

    if (isPythonBackendEnabled()) {
      if (resolvedMode === "report" && !providedJobId) {
        return NextResponse.json(
          {
            error:
              "Report mode requires completing /api/analyze-report (and /api/confirm-demonstration if missing functionalities exist) first.",
          },
          { status: 400 }
        );
      }

      const targetUrl = url
        ? (await validatePublicUrl(url)).toString()
        : "";
      if (!targetUrl && resolvedMode !== "report") {
        return NextResponse.json(
          { error: "Website URL is required." },
          { status: 400 }
        );
      }

      const validSpeechSegments =
        resolvedMode === "speech"
          ? Array.isArray(segments) && segments.length > 0
            ? validateSpeechSegments(segments)
            : rawScript?.trim()
              ? parseSpeechScript(rawScript)
              : []
          : undefined;

      const queued = await proxyJson<{ job_id: string }>("/api/video-jobs", {
        method: "POST",
        body: JSON.stringify({
          url: targetUrl,
          mode: resolvedMode,
          instructions: scriptText || undefined,
          content: scriptText || undefined,
          segments: validSpeechSegments,
          raw_script: rawScript,
          voice: voice || "en-US-GuyNeural",
          speaking_speed: Number(speakingSpeed) || 1.0,
          tts_provider: ttsProvider === "elevenlabs" ? "elevenlabs" : "edge",
          elevenlabs_voice_id: elevenlabsVoiceId,
          include_audio: includeAudio,
          report_job_id: resolvedMode === "report" ? providedJobId : undefined,
        }),
      });
      activeJobId = queued.job_id;
      const result = await pollPythonJob(queued.job_id);
      return NextResponse.json({
        success: true,
        jobId: queued.job_id,
        videoUrl: result.final_video_url,
        actions: result.actions || [],
        demoPlan: result.demo_plan,
        generatedSpeechScript: result.generated_speech_script,
        segments: result.segments || [],
        featureCoverage: result.feature_coverage || [],
        sceneResults: result.scene_results || [],
      });
    }

    if (resolvedMode === "speech") {
      if (!url) {
        return NextResponse.json(
          { error: "Website URL is required." },
          { status: 400 }
        );
      }

      const validSegments =
        Array.isArray(segments) && segments.length > 0
          ? validateSpeechSegments(segments)
          : rawScript?.trim()
            ? parseSpeechScript(rawScript)
            : [];

      if (validSegments.length === 0) {
        return NextResponse.json(
          { error: "At least one valid narration segment is required." },
          { status: 400 }
        );
      }

      const parsedUrl = await validatePublicUrl(url);
      const job =
        (providedJobId ? getJob(providedJobId) : undefined) ||
        createJob(parsedUrl.toString(), "speech");
      activeJobId = job.jobId;

      const selectedVoice = voice || "en-US-GuyNeural";
      const selectedSpeed = Number(speakingSpeed) || 1.0;
      const selectedProvider: NarrationProvider =
        ttsProvider === "elevenlabs" ? "elevenlabs" : "edge";
      const totalDuration = Math.max(
        ...validSegments.map((s) => s.endTime),
        5
      );
      setJobStatus(
        activeJobId,
        "executing_actions",
        "Recording synchronized browser demonstration..."
      );

      const result = await runAgenticSession(parsedUrl.toString(), {
        jobId: activeJobId,
        speechSegments: validSegments,
        targetTotalDuration: totalDuration,
        onProgress: (msg, currentAction) => {
          setJobStatus(activeJobId!, "recording_video", msg, {
            currentAction,
          });
        },
      });

      if (!result.videoUrl) {
        throw new Error("Failed to record browser video.");
      }

      setJobStatus(
        activeJobId,
        "recording_video",
        "Trimming opening and polishing video effects..."
      );
      const edited = await editAndPolishVideo(result.videoUrl, result.actionsTaken, {
        trimStartSeconds: DEFAULT_TRIM_START_SECONDS,
        outputPrefix: "polished-speech",
      });
      const syncedSegments = shiftSpeechSegmentsForTrim(
        validSegments,
        edited.trimOffsetSeconds
      );
      const syncedScript = syncedSegments
        .map(
          (seg) =>
            `${formatSecondsLabel(seg.startTime)} - ${formatSecondsLabel(seg.endTime)}\n${seg.text}`
        )
        .join("\n\n");

      const narratedVideoUrl = await synthesizeAndMergeAudio({
        jobId: activeJobId,
        videoUrl: edited.videoUrl,
        segments: syncedSegments,
        scriptText: syncedScript,
        voice: selectedVoice,
        speakingSpeed: selectedSpeed,
        ttsProvider: selectedProvider,
        elevenlabsVoiceId,
        outputPrefix: "narrated-speech",
      });

      updateJob(activeJobId, {
        rawVideoUrl: narratedVideoUrl,
        actionsTaken: edited.adjustedActions,
        featureCoverage: result.featureCoverage,
        sceneResults: result.sceneResults,
        status: "completed",
        statusMessage: "Narrated video ready.",
        completedAt: Date.now(),
      });

      return NextResponse.json({
        success: true,
        jobId: activeJobId,
        videoUrl: narratedVideoUrl,
        actions: edited.adjustedActions,
        segments: syncedSegments,
        featureCoverage: result.featureCoverage,
        sceneResults: result.sceneResults,
      });
    }

    if (resolvedMode === "report") {
      // Report mode requires prior analysis & confirmation (or verified non-missing plan)
      if (!providedJobId) {
        return NextResponse.json(
          {
            error:
              "Report mode requires completing /api/analyze-report (and /api/confirm-demonstration if missing functionalities exist) first.",
          },
          { status: 400 }
        );
      }

      const job = getJob(providedJobId) ?? restoreJobFromToken(jobStateToken);
      if (!job) {
        return NextResponse.json(
          { error: "Demonstration job not found." },
          { status: 404 }
        );
      }
      activeJobId = job.jobId;

      if (job.cancelled || job.status === "cancelled") {
        return NextResponse.json(
          { error: "Demonstration job was cancelled." },
          { status: 409 }
        );
      }

      if (job.status === "waiting_for_confirmation") {
        return NextResponse.json(
          {
            error:
              "Missing functionalities require user confirmation via /api/confirm-demonstration before recording.",
          },
          { status: 409 }
        );
      }

      let demoPlan = job.demoPlan;
      if (!demoPlan) {
        if (!job.reportAnalysis || !job.verificationResults) {
          return NextResponse.json(
            { error: "Report analysis and verification results are missing." },
            { status: 400 }
          );
        }
        setJobStatus(
          activeJobId,
          "generating_plan",
          "Generating demonstration plan..."
        );
        demoPlan = await generateDemoPlan(
          job.reportAnalysis.functionalities,
          job.verificationResults,
          "report",
          { targetUrl: job.websiteUrl }
        );
        updateJob(activeJobId, { demoPlan });
      }

      if (demoPlan.steps.length === 0) {
        return NextResponse.json(
          { error: "No verified demonstrable steps are available in the plan." },
          { status: 422 }
        );
      }

      const selectedVoice = voice || "en-US-GuyNeural";
      const selectedSpeed = Number(speakingSpeed) || 1.0;
      const selectedProvider: NarrationProvider =
        ttsProvider === "elevenlabs" ? "elevenlabs" : "edge";

      setJobStatus(
        activeJobId,
        "generating_speech_script",
        "Generating speech script..."
      );

      const verifiedFunctionalities = (
        job.reportAnalysis?.functionalities || []
      ).filter((f) => f.verificationStatus === "present");

      const autoSegments = await generateAutoSpeechScript({
        websiteUrl: job.websiteUrl,
        reportSummary: job.reportAnalysis?.summary,
        technologies: job.reportAnalysis?.technologies,
        verifiedFunctionalities,
        demoPlan,
        speakingSpeed: selectedSpeed,
      });

      const { synchronizedPlan, estimatedTotalDuration } =
        prepareSynchronizedDemoPlan(demoPlan, autoSegments);

      updateJob(activeJobId, { demoPlan: synchronizedPlan });

      setJobStatus(
        activeJobId,
        "recording_video",
        "Recording website demonstration..."
      );

      const result = await runAgenticSession(job.websiteUrl, {
        jobId: activeJobId,
        demoPlan: synchronizedPlan,
        targetTotalDuration: estimatedTotalDuration,
        onProgress: (msg, currentAction) => {
          setJobStatus(activeJobId!, "recording_video", msg, {
            currentAction,
          });
        },
      });

      if (!result.videoUrl) {
        throw new Error("Failed to record video.");
      }

      if (isJobCancelled(activeJobId)) {
        return NextResponse.json(
          { error: "Demonstration job was cancelled." },
          { status: 409 }
        );
      }

      const reconciled = reconcileNarrationWithExecution(
        autoSegments,
        synchronizedPlan,
        result.actionsTaken
      );

      setJobStatus(
        activeJobId,
        "recording_video",
        "Trimming opening and polishing video effects..."
      );
      const edited = await editAndPolishVideo(result.videoUrl, result.actionsTaken, {
        trimStartSeconds: DEFAULT_TRIM_START_SECONDS,
        outputPrefix: "polished-report",
      });

      const syncedSegments = shiftSpeechSegmentsForTrim(
        reconciled.speechSegments,
        edited.trimOffsetSeconds
      );
      const syncedScriptText =
        edited.trimOffsetSeconds > 0
          ? syncedSegments
              .map(
                (seg) =>
                  `${formatSecondsLabel(seg.startTime)} - ${formatSecondsLabel(seg.endTime)}\n${seg.text}`
              )
              .join("\n\n")
          : reconciled.scriptText;

      updateJob(activeJobId, {
        generatedSpeechScript: syncedScriptText,
      });

      let finalVideoUrl = edited.videoUrl;

      if (includeAudio === false) {
        // Switch OFF: skip TTS synthesis & audio merging, return silent video + generated speech script
        updateJob(activeJobId, {
          rawVideoUrl: finalVideoUrl,
          actionsTaken: edited.adjustedActions,
          featureCoverage: result.featureCoverage,
          sceneResults: result.sceneResults,
          generatedSpeechScript: syncedScriptText,
          status: "completed",
          statusMessage: "Completed (silent video + speech script generated).",
          completedAt: Date.now(),
        });

        return NextResponse.json({
          success: true,
          jobId: activeJobId,
          videoUrl: finalVideoUrl,
          actions: edited.adjustedActions,
          demoPlan: synchronizedPlan,
          generatedSpeechScript: syncedScriptText,
          featureCoverage: result.featureCoverage,
          sceneResults: result.sceneResults,
        });
      }

      finalVideoUrl = await synthesizeAndMergeAudio({
        jobId: activeJobId,
        videoUrl: edited.videoUrl,
        segments: syncedSegments,
        scriptText: syncedScriptText,
        voice: selectedVoice,
        speakingSpeed: selectedSpeed,
        ttsProvider: selectedProvider,
        elevenlabsVoiceId,
        outputPrefix: "narrated-report",
      });

      updateJob(activeJobId, {
        rawVideoUrl: finalVideoUrl,
        actionsTaken: edited.adjustedActions,
        featureCoverage: result.featureCoverage,
        sceneResults: result.sceneResults,
        generatedSpeechScript: syncedScriptText,
        status: "completed",
        statusMessage: "Completed.",
        completedAt: Date.now(),
      });

      return NextResponse.json({
        success: true,
        jobId: activeJobId,
        videoUrl: finalVideoUrl,
        actions: edited.adjustedActions,
        demoPlan: synchronizedPlan,
        generatedSpeechScript: syncedScriptText,
        featureCoverage: result.featureCoverage,
        sceneResults: result.sceneResults,
      });
    }

    // Script mode (default & backward compatible)
    if (!url || !scriptText) {
      return NextResponse.json(
        { error: "Website URL and demonstration script are required." },
        { status: 400 }
      );
    }

    const parsedUrl = await validatePublicUrl(url);
    const job =
      (providedJobId ? getJob(providedJobId) : undefined) ||
      createJob(parsedUrl.toString(), "script");
    activeJobId = job.jobId;

    setJobStatus(
      activeJobId,
      "analyzing_script",
      "Analysing script and inspecting website..."
    );

    const result = await runAgenticSession(parsedUrl.toString(), scriptText, {
      jobId: activeJobId,
      onProgress: (msg, currentAction) => {
        setJobStatus(activeJobId!, "executing_actions", msg, {
          currentAction,
        });
      },
    });

    if (!result.videoUrl) {
      throw new Error("Failed to record video or session failed.");
    }

    setJobStatus(
      activeJobId,
      "recording_video",
      "Trimming opening and polishing video effects..."
    );
    const edited = await editAndPolishVideo(result.videoUrl, result.actionsTaken, {
      trimStartSeconds: DEFAULT_TRIM_START_SECONDS,
      outputPrefix: "polished-script",
    });

    const demoPlan = await generateDemoPlan([], [], "script", {
      targetUrl: parsedUrl.toString(),
      scriptActions: edited.adjustedActions,
    });

    updateJob(activeJobId, {
      demoPlan,
      rawVideoUrl: edited.videoUrl,
      actionsTaken: edited.adjustedActions,
      featureCoverage: result.featureCoverage,
      sceneResults: result.sceneResults,
      status: "completed",
      statusMessage: "Video ready.",
      completedAt: Date.now(),
    });

    return NextResponse.json({
      success: true,
      jobId: activeJobId,
      videoUrl: edited.videoUrl,
      actions: edited.adjustedActions,
      demoPlan,
      featureCoverage: result.featureCoverage,
      sceneResults: result.sceneResults,
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Internal Server Error";
    console.error("Generate API Error:", error);
    if (activeJobId) {
      setJobStatus(activeJobId, "failed", message, { error: message });
    }
    return NextResponse.json(
      { error: message, jobId: activeJobId },
      { status: 500 }
    );
  }
}
