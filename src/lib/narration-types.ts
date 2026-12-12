export type NarrationProvider = "edge" | "elevenlabs";

export interface NarrationVoiceOption {
  id: string;
  label: string;
  provider: NarrationProvider;
}

export const EDGE_VOICES: NarrationVoiceOption[] = [
  { id: "en-US-GuyNeural", label: "Guy (US Male - Natural & Engaging)", provider: "edge" },
  { id: "en-US-ChristopherNeural", label: "Christopher (US Male - Clear & Crisp)", provider: "edge" },
  { id: "en-GB-RyanNeural", label: "Ryan (British Male - Smooth Narrator)", provider: "edge" },
  { id: "en-US-JennyNeural", label: "Jenny (US Female - Warm & Expressive)", provider: "edge" },
  { id: "en-GB-SoniaNeural", label: "Sonia (British Female - Professional)", provider: "edge" },
  { id: "en-AU-WilliamNeural", label: "William (Australian Male)", provider: "edge" },
  { id: "en-US-AriaNeural", label: "Aria (US Female - Expressive)", provider: "edge" },
  { id: "en-AU-NatashaNeural", label: "Natasha (Australian Female)", provider: "edge" },
];

export interface NarrationSegmentMeta {
  id: number;
  label: string;
  start: number;
  end: number;
  start_ms: number;
  end_ms: number;
  slot_seconds: number;
  actual_duration: number;
  text: string;
  functionality?: string | null;
  clip_url?: string | null;
}

export interface NarrationStatusResponse {
  job_id: string;
  status: string;
  stage: string;
  progress: number;
  message: string;
  segments: NarrationSegmentMeta[];
  master_audio_url?: string | null;
  final_video_url?: string | null;
  error?: string | null;
}

export interface NarrationResultResponse {
  job_id: string;
  success: boolean;
  final_video_url?: string | null;
  master_audio_url?: string | null;
  segments: NarrationSegmentMeta[];
  total_audio_duration: number;
  final_video_duration: number;
}
