from enum import Enum
from typing import List, Optional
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
    stage: JobStage
    progress: float = Field(ge=0.0, le=100.0)
    message: str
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
