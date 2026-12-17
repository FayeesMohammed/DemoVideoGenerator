export type DemoMode = "script" | "report" | "speech";

export interface SpeechSegment {
  id: string;
  startTime: number; // seconds
  endTime: number; // seconds
  text: string;
  functionality?: string;
}

export type BrowserActionType =
  | "click"
  | "type"
  | "scroll"
  | "wait"
  | "navigate"
  | "hover"
  | "select"
  | "press"
  | "screenshot"
  | "extract"
  | "done";

export type FeatureTrackingStatus =
  | "planned"
  | "executing"
  | "verified"
  | "failed"
  | "skipped";

export interface BrowserAction {
  id?: string;
  sceneId?: string;
  action: BrowserActionType;
  selector?: string;
  value?: string;
  description?: string;
  timestamp?: number;
  duration?: number;
  coordinates?: { x: number; y: number };
  elementBounds?: { x: number; y: number; width: number; height: number };
  expectedOutcome?: string;
  functionalityId?: string;
  segmentId?: string;
  targetStartTime?: number; // seconds from start of demo
  required?: boolean;
  status?: FeatureTrackingStatus;
  retryCount?: number;
  success?: boolean;
  error?: string;
}

export interface FeatureCoverageItem {
  featureId: string;
  featureName: string;
  sceneId?: string;
  status: FeatureTrackingStatus;
  reason?: string;
  actionsTotal: number;
  actionsSucceeded: number;
}

export interface SceneExecutionResult {
  sceneId: string;
  featureId?: string;
  featureName: string;
  startMs: number;
  endMs: number;
  status: FeatureTrackingStatus;
  reason?: string;
}

export interface Functionality {
  id: string;
  name: string;
  description: string;
  expectedBehaviour: string;
  dependencies: string[];
  userJourney: string[];
  technologyDetails: string[];
  implementationDetails: string;
  demonstrationPriority: "high" | "medium" | "low";
  verificationStatus: "pending" | "present" | "missing" | "unverified";
  verificationEvidence: string[];
}

export interface FunctionalityVerification {
  functionalityId: string;
  name: string;
  status: "present" | "missing" | "unverified";
  reason: string;
  evidence: string[];
  verificationMethod: string;
}

export interface DemoStep {
  id: string;
  functionalityId?: string;
  feature: string;
  description: string;
  actions: BrowserAction[];
  expectedOutcome: string;
}

export interface DemoPlan {
  title: string;
  mode: DemoMode;
  steps: DemoStep[];
  excludedFunctionalities: string[];
  estimatedDuration?: number;
}

export interface ReportAnalysisResult {
  summary: string;
  technologies: string[];
  functionalities: Functionality[];
}

export type JobStatus =
  | "preparing"
  | "analyzing_script"
  | "analyzing_report"
  | "inspecting_website"
  | "verifying_functionalities"
  | "waiting_for_confirmation"
  | "generating_plan"
  | "generating_speech_script"
  | "synthesizing_speech"
  | "executing_actions"
  | "recording_video"
  | "muxing_audio"
  | "refining_video"
  | "completed"
  | "failed"
  | "cancelled";

export interface DemoJob {
  jobId: string;
  websiteUrl: string;
  demonstrationMode: DemoMode;
  status: JobStatus;
  statusMessage: string;
  currentAction?: string;
  completedActions: string[];
  reportAnalysis?: ReportAnalysisResult;
  verificationResults?: FunctionalityVerification[];
  demoPlan?: DemoPlan;
  generatedSpeechScript?: string;
  actionsTaken?: BrowserAction[];
  featureCoverage?: FeatureCoverageItem[];
  sceneResults?: SceneExecutionResult[];
  rawVideoUrl?: string;
  refinedVideoUrl?: string;
  confirmedDecision?: "continue" | "stop";
  cancelled: boolean;
  error?: string;
  createdAt: number;
  completedAt?: number;
}
