import os
from typing import Optional

import boto3
from botocore.client import Config

from ..config import settings


def _get_s3_client():
    if not settings.storage_configured:
        return None
    return boto3.client(
        "s3",
        endpoint_url=settings.STORAGE_ENDPOINT,
        aws_access_key_id=settings.STORAGE_ACCESS_KEY,
        aws_secret_access_key=settings.STORAGE_SECRET_KEY,
        region_name=settings.STORAGE_REGION or "auto",
        config=Config(signature_version="s3v4"),
    )


def upload_video_to_storage(
    local_path: str,
    object_key: str,
    content_type: str = "video/mp4",
) -> Optional[str]:
    """Uploads an MP4/audio file to Cloudflare R2 / S3-compatible storage and returns a usable URL."""
    client = _get_s3_client()
    if client is None or not os.path.exists(local_path):
        return None

    client.upload_file(
        local_path,
        settings.STORAGE_BUCKET,
        object_key,
        ExtraArgs={"ContentType": content_type},
    )

    if settings.STORAGE_PUBLIC_URL:
        base = settings.STORAGE_PUBLIC_URL.rstrip("/")
        return f"{base}/{object_key.lstrip('/')}"

    return client.generate_presigned_url(
        "get_object",
        Params={"Bucket": settings.STORAGE_BUCKET, "Key": object_key},
        ExpiresIn=7 * 24 * 3600,
    )
