import os
import tempfile


class Settings:
    GEMINI_API_KEY: str = os.environ.get("GEMINI_API_KEY", "").strip()
    PYTHON_BACKEND_SECRET: str = (
        os.environ.get("PYTHON_BACKEND_SECRET")
        or os.environ.get("PYTHON_MEDIA_SERVICE_SECRET")
        or ""
    ).strip()
    REDIS_URL: str = os.environ.get("REDIS_URL", "").strip()
    EMBEDDED_WORKER: bool = (
        os.environ.get("EMBEDDED_WORKER", "true").strip().lower() != "false"
    )
    QUEUE_NAME: str = os.environ.get("REDIS_QUEUE_NAME", "autodemo-jobs").strip()

    # S3-compatible / Cloudflare R2 storage
    STORAGE_ENDPOINT: str = os.environ.get("STORAGE_ENDPOINT", "").strip()
    STORAGE_ACCESS_KEY: str = os.environ.get("STORAGE_ACCESS_KEY", "").strip()
    STORAGE_SECRET_KEY: str = os.environ.get("STORAGE_SECRET_KEY", "").strip()
    STORAGE_BUCKET: str = os.environ.get("STORAGE_BUCKET", "").strip()
    STORAGE_PUBLIC_URL: str = os.environ.get("STORAGE_PUBLIC_URL", "").strip()
    STORAGE_REGION: str = os.environ.get("STORAGE_REGION", "auto").strip()

    ELEVENLABS_API_KEY: str = os.environ.get("ELEVENLABS_API_KEY", "").strip()
    MEDIA_JOBS_DIR: str = os.environ.get(
        "MEDIA_JOBS_DIR", os.path.join(tempfile.gettempdir(), "autodemo-media-jobs")
    )
    MAX_CONCURRENT_JOBS: int = max(
        1, int(os.environ.get("MAX_CONCURRENT_JOBS", "1") or "1")
    )
    MAX_UPLOAD_BYTES: int = int(
        os.environ.get("MAX_UPLOAD_BYTES", str(200 * 1024 * 1024))
    )

    @property
    def storage_configured(self) -> bool:
        return bool(
            self.STORAGE_ENDPOINT
            and self.STORAGE_ACCESS_KEY
            and self.STORAGE_SECRET_KEY
            and self.STORAGE_BUCKET
        )


settings = Settings()
