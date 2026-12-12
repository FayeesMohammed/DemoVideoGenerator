
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: [
    "@ffmpeg-installer/ffmpeg",
    "@ffprobe-installer/ffprobe",
    "fluent-ffmpeg",
    "@sparticuz/chromium",
  ],
  outputFileTracingIncludes: {
    "/api/**": [
      "./node_modules/@sparticuz/chromium/bin/**",
      "./node_modules/@ffmpeg-installer/**",
      "./node_modules/@ffprobe-installer/**",
    ],
  },
};

export default nextConfig;
