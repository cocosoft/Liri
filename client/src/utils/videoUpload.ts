/**
 * issue #2502：上传文件是否应按视频字幕接口处理。
 * MIME 明确为 video/*，或 audio MIME 缺失/octet-stream 时按扩展名兜底；
 * 明确 audio/*（如 audio/webm）仍走音频转录。
 */
const VIDEO_EXTENSIONS = /\.(?:mp4|mkv|mov|avi|wmv|flv|m4v|webm)$/i;

export function isVideoUploadForTranscribe(file: {
  name?: string;
  type?: string;
}): boolean {
  const mime = (file.type ?? "").toLowerCase();
  if (mime.startsWith("video/")) return true;
  if (mime.startsWith("audio/")) return false;
  return VIDEO_EXTENSIONS.test(file.name ?? "");
}
