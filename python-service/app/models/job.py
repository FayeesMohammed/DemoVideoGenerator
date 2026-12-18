from enum import Enum
from typing import Any, Dict, List, Optional
from pydantic import BaseModel, Field


class JobStage(str, Enum):
    PREPARING = "preparing_narration"
    PARSING = "parsing_script"
    GENERATING_SPEECH = "generating_speech_segments"
    MEASURING = "measuring_audio_durations"
    CONSTRUCTING_AUDIO = "constructing_master_audio"
    PREPARING_VIDEO = "preparing_video_input"
    MERGING = "merging_audio_and_video"
    FINALIZING = "finalizing_mp4"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


class VideoJobStatus(str, Enum):
    QUEUED = "queued"
    ANALYZING = "analyzing"
    RECORDING = "recording"
    REFINING = "refining"
    UPLOADING = "uploading"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


class SegmentMetadata(BaseModel):
    id: int
    label: str
    start: float
    end: float
    start_ms: int
    end_ms: int
    slot_seconds: float
    actual_duration: float
    text: str
    functionality: Optional[str] = None
    clip_url: Optional[str] = None


class JobStatusResponse(BaseModel):
    job_id: str
    status: str
    stage: str
    progress: float = Field(ge=0.0, le=100.0)
    message: str
    current_action: Optional[str] = None
    completed_actions: List[str] = []
    segments: List[SegmentMetadata] = []
    master_audio_url: Optional[str] = None
    final_video_url: Optional[str] = None
    error: Optional[str] = None


class JobResultResponse(BaseModel):
    job_id: str
    success: bool
    final_video_url: Optional[str] = None
    master_audio_url: Optional[str] = None
    segments: List[SegmentMetadata] = []
    total_audio_duration: float = 0.0
    final_video_duration: float = 0.0
    actions: List[Dict[str, Any]] = []
    demo_plan: Optional[Dict[str, Any]] = None
    generated_speech_script: Optional[str] = None
    feature_coverage: List[Dict[str, Any]] = []
    scene_results: List[Dict[str, Any]] = []
    report_analysis: Optional[Dict[str, Any]] = None
    verification_results: List[Dict[str, Any]] = []
    missing_functionalities: List[Dict[str, Any]] = []
    unverified_functionalities: List[Dict[str, Any]] = []
    requires_confirmation: bool = False
