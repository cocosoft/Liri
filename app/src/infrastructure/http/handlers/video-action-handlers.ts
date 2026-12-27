/**
 * Video 音频提取/缩略图 action handlers 与视频路径边界（P2 切片 9 / issue #1410）
 */
import type http from 'http';
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import { handleError } from '@openliri/infra/error';
import { resolveMediaDir, isPathWithin } from '@openliri/infra/environment';
import { videoProcessor } from '@openliri/infra/media/video/VideoProcessor';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';

/** 视频根目录（AI 生成持久化） */
export const VIDEOS_ROOT = path.join(resolveMediaDir(), 'video');
/**
 * 安全检查 — 确保解析后的绝对路径在安全根目录内
 */
export function isVideoRootSafe(requestedPath: string): boolean {
  if (path.isAbsolute(requestedPath)) {
    const resolved = path.resolve(requestedPath);
    return isPathWithin(VIDEOS_ROOT, resolved);
  }

  const resolved = path.resolve(VIDEOS_ROOT, requestedPath);
  return isPathWithin(VIDEOS_ROOT, resolved);
}

/**
 * 解析请求路径到完整文件路径
 */
export function resolveVideoPath(requestedPath: string): string | null {
  if (path.isAbsolute(requestedPath)) {
    const resolved = path.resolve(requestedPath);
    if (isPathWithin(VIDEOS_ROOT, resolved)) return resolved;
    return null;
  }

  const resolved = path.resolve(VIDEOS_ROOT, requestedPath);
  if (!isPathWithin(VIDEOS_ROOT, resolved)) return null;
  return resolved;
}

/**
 * POST /v1/videos/extract-audio?path=fileName.mp4
 * 从视频中提取音频（P0-3 第二步，2026-08-26）
 *
 * 仿字幕管线路径处理（media-handlers handleMediaSubtitleGenerate）：
 * 用 videoProcessor.extractAudio 转码为 16kHz 单声道 WAV，
 * 输出到音频目录 ~/.pyapp/media/audio/，返回 /v1/audio/static/ 可访问 URL。
 */
export async function handleVideoExtractAudio(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const rawUrl = req.url || '/';
    const urlObj = new URL(
      rawUrl,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const filePath = urlObj.searchParams.get('path');

    if (!filePath) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: 'Missing path parameter',
      });
      return;
    }

    // 安全检查（与 handleVideoDelete 一致）
    if (!isVideoRootSafe(filePath)) {
      sendApiError(res, {
        status: 403,
        code: 'forbidden',
        message: 'Access denied',
      });
      return;
    }

    const fullPath = resolveVideoPath(filePath);
    if (!fullPath || !fs.existsSync(fullPath)) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Video not found',
      });
      return;
    }

    // 输出到音频目录（与 handleAudioStatic 的 AUDIO_ROOT 一致）
    const audioDir = path.join(resolveMediaDir(), 'audio');
    if (!fs.existsSync(audioDir)) {
      fs.mkdirSync(audioDir, { recursive: true });
    }
    const baseName = path.basename(fullPath, path.extname(fullPath));
    const outName = `${baseName}_audio_${randomUUID().slice(0, 8)}.wav`;
    const outPath = path.join(audioDir, outName);

    const success = await videoProcessor.extractAudio(fullPath, outPath);
    if (!success || !fs.existsSync(outPath)) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: '音频提取失败，请确认 ffmpeg 已安装',
      });
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        url: `/v1/audio/static/${outName}`,
        path: outPath,
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'video_extract_audio',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Internal server error',
      });
    }
  }
}

/**
 * GET /v1/videos/thumbnail?path=fileName.mp4
 * 生成/返回视频缩略图（JPG），供画廊 poster 使用（2026-08-26）
 *
 * 复用 videoProcessor.extractThumbnail（ffmpeg 截帧，-ss 1s -vframes 1）。
 * 缓存：缩略图写入 ~/.pyapp/media/video/thumbs/，视频 mtime 变化时重新生成。
 */
export async function handleVideoThumbnail(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const rawUrl = req.url || '/';
    const urlObj = new URL(
      rawUrl,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const filePath = urlObj.searchParams.get('path');

    if (!filePath) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: 'Missing path parameter',
      });
      return;
    }

    // 安全检查（与 handleVideoDelete 一致）
    if (!isVideoRootSafe(filePath)) {
      sendApiError(res, {
        status: 403,
        code: 'forbidden',
        message: 'Access denied',
      });
      return;
    }

    const fullPath = resolveVideoPath(filePath);
    if (!fullPath || !fs.existsSync(fullPath)) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Video not found',
      });
      return;
    }

    const videoMtime = fs.statSync(fullPath).mtimeMs;

    // 可选时间点（秒）：视频分析逐帧缩略图按 t 参数截帧；缺省仍为第 1 秒
    const rawTime = urlObj.searchParams.get('t');
    const parsedTime = rawTime !== null ? Number(rawTime) : 1;
    const seekTime =
      Number.isFinite(parsedTime) && parsedTime >= 0
        ? Math.min(parsedTime, 86400)
        : 1;

    // 缩略图目录（视频目录下 thumbs/，与 VIDEOS_ROOT 同根）
    const thumbsDir = path.join(VIDEOS_ROOT, 'thumbs');
    if (!fs.existsSync(thumbsDir)) {
      fs.mkdirSync(thumbsDir, { recursive: true });
    }
    const baseName = path.basename(fullPath, path.extname(fullPath));
    const thumbName =
      rawTime !== null
        ? `${baseName}-t${Math.round(seekTime * 10)}.jpg`
        : `${baseName}.jpg`;
    const thumbPath = path.join(thumbsDir, thumbName);

    // 缓存命中：缩略图存在且不比视频旧
    if (
      !fs.existsSync(thumbPath) ||
      fs.statSync(thumbPath).mtimeMs < videoMtime
    ) {
      const ok = await videoProcessor.extractThumbnail(
        fullPath,
        thumbPath,
        seekTime
      );
      if (!ok || !fs.existsSync(thumbPath)) {
        sendApiError(res, {
          status: 500,
          code: 'internal_error',
          message: '缩略图生成失败，请确认 ffmpeg 已安装',
        });
        return;
      }
    }

    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    });
    res.end(fs.readFileSync(thumbPath));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'video_thumbnail',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Internal server error',
      });
    }
  }
}
