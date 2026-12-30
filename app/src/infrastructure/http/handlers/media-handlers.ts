/**
 * 媒体文件处理 handler
 *
 * 提供媒体文件导入 → 音频提取 → STT 转录 → 字幕导出的完整管线。
 *
 * 端点：
 *   POST /v1/media/subtitle — 上传媒体文件并生成字幕
 *   GET  /v1/media/subtitle/:id/download — 下载字幕文件（SRT/TXT）
 */

import type http from 'http';
import { randomUUID } from 'crypto';
import { join, extname } from 'path';
import {
  existsSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  mkdirSync,
} from 'fs';
import { handleError, AppError } from '@openliri/infra/error';
import { ErrorCategory, ErrorSeverity } from '@openliri/infra/error/types';
import { resolveTempDir } from '@openliri/infra/environment';
import { videoProcessor } from '@openliri/infra/media/video/VideoProcessor';
import { sendApiError, MAX_HTTP_BODY_BYTES } from './handler-utils';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';
import { SUBTITLE_CACHE_TTL_MS } from '@openliri/infra/constants';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';

/** 支持的媒体文件扩展名 */
const SUPPORTED_AUDIO_EXTS = new Set([
  '.mp3',
  '.wav',
  '.flac',
  '.ogg',
  '.m4a',
  '.aac',
  '.wma',
  '.opus',
  '.webm',
]);
const SUPPORTED_VIDEO_EXTS = new Set([
  '.mp4',
  '.mkv',
  '.avi',
  '.mov',
  '.wmv',
  '.flv',
  '.webm',
]);

/** 字幕结果缓存 TTL（30 分钟） */
export { SUBTITLE_CACHE_TTL_MS };
/** 字幕结果缓存最大条目数 */
export const MAX_SUBTITLE_CACHE_ENTRIES = 100;

/** 字幕生成结果缓存（内存中，应用重启即丢失；按 TTL + LRU 上限清理） */
const subtitleCache = new Map<string, SubtitleResult>();

/** 清理过期字幕并按插入顺序淘汰超出上限的最旧条目 */
function pruneSubtitleCache(now: number = Date.now()): void {
  for (const [id, result] of subtitleCache) {
    if (now - result.createdAt > SUBTITLE_CACHE_TTL_MS) {
      subtitleCache.delete(id);
    }
  }
  while (subtitleCache.size > MAX_SUBTITLE_CACHE_ENTRIES) {
    const oldestId = subtitleCache.keys().next().value;
    if (oldestId === undefined) break;
    subtitleCache.delete(oldestId);
  }
}

/** 字幕条目 */
interface SubtitleEntry {
  index: number;
  start: number;
  end: number;
  text: string;
}

/** 字幕生成结果 */
interface SubtitleResult {
  id: string;
  fileName: string;
  text: string;
  language: string;
  duration: number;
  segments: SubtitleEntry[];
  createdAt: number;
  /** 自动翻译目标语言（仅在请求翻译时存在） */
  targetLang?: string;
  /** 按段翻译后的译文条目，时间轴与 segments 一一对应 */
  translatedSegments?: SubtitleEntry[];
  /** 译文全文（按段换行拼接） */
  translatedText?: string;
}

/** multipart 表单中的可选布尔字段解析（未提供返回 undefined） */
function parseOptionalBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  // #1965：非法值显式失败，不能当作未提供（否则带 targetLang 时仍触发翻译）
  throw new RangeError('autoTranslate 必须为布尔值（true/false/1/0）');
}

/**
 * 通过 CoreAPI 端口按段调用 TranslationService，
 * 复用语言检测、术语表、历史记录与日预算闸门。
 */
async function translateSubtitleSegments(
  segments: SubtitleEntry[],
  targetLang: string,
  sourceLang: string
): Promise<SubtitleEntry[]> {
  const aiOps = await getCoreAPI().getAiOpsPort();
  const translated: SubtitleEntry[] = [];
  for (const segment of segments) {
    if (!segment.text.trim()) {
      translated.push({ ...segment, text: '' });
      continue;
    }
    const result = (await aiOps.translateText({
      text: segment.text,
      sourceLang: sourceLang || 'auto',
      targetLang,
    })) as { translatedText?: string } | undefined;
    const translatedText = result?.translatedText?.trim() ?? '';
    if (!translatedText) {
      throw new AppError(
        '字幕翻译返回空译文，请重试或更换翻译模型',
        ErrorCategory.EXECUTION,
        ErrorSeverity.MEDIUM,
        'TRANSLATION_EMPTY'
      );
    }
    translated.push({
      index: segment.index,
      start: segment.start,
      end: segment.end,
      text: translatedText,
    });
  }
  return translated;
}

/** 翻译错误 → HTTP 状态/机器码映射（显式失败，不静默返回空译文） */
function mapSubtitleTranslationError(err: unknown): {
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
} {
  const code =
    (err instanceof AppError
      ? err.code
      : (err as { code?: string } | null)?.code) ?? 'translation_failed';
  const message =
    err instanceof Error && err.message ? err.message : '字幕翻译失败';
  const context = (err as { context?: Record<string, unknown> } | null)
    ?.context;
  if (code === 'DAILY_BUDGET_EXCEEDED') {
    return {
      status: 429,
      code,
      message,
      ...(context ? { details: context } : {}),
    };
  }
  if (code === 'TRANSLATION_NO_MODEL' || code === 'TRANSLATION_NO_PROVIDER') {
    return { status: 503, code, message };
  }
  if (
    code === 'TRANSLATION_PROVIDER_ERROR' ||
    code === 'TRANSLATION_REFUSED' ||
    code === 'TRANSLATION_EMPTY'
  ) {
    return { status: 502, code, message };
  }
  return { status: 503, code, message };
}

/**
 * 读取请求体（multipart 解析简化版）
 */
async function readMultipartBody(req: http.IncomingMessage): Promise<{
  fileName: string;
  data: Buffer;
  mimeType?: string;
  fields: Record<string, string>;
} | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let received = 0;

    // P2-9 修复：上传体积上限（防大文件整包进内存 OOM）
    const contentLength = parseInt(req.headers['content-length'] || '0', 10);
    if (contentLength > MAX_HTTP_BODY_BYTES) {
      // issue #2484：超限时清理请求流，避免连接悬挂
      req.destroy();
      resolve(null);
      return;
    }

    req.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > MAX_HTTP_BODY_BYTES) {
        req.destroy();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks);

      // 解析 multipart/form-data boundary（支持带引号值与 ; 后附加参数）
      const contentType = req.headers['content-type'] || '';
      const boundaryMatch = contentType.match(
        /boundary=(?:"([^"]+)"|([^;]+))/i
      );
      if (!boundaryMatch) {
        resolve(null);
        return;
      }

      const boundary = (boundaryMatch[1] ?? boundaryMatch[2] ?? '').trim();
      if (!boundary) {
        resolve(null);
        return;
      }
      const boundaryBuffer = Buffer.from(`--${boundary}`);

      // 遍历所有 part：提取文件与普通文本字段（如 language）
      let fileResult: {
        fileName: string;
        data: Buffer;
        mimeType?: string;
      } | null = null;
      const fields: Record<string, string> = {};
      let startIdx = raw.indexOf(boundaryBuffer);
      while (startIdx !== -1) {
        const headerEnd = raw.indexOf('\r\n\r\n', startIdx);
        if (headerEnd === -1) break;

        const headerSection = raw.slice(startIdx, headerEnd).toString();
        const nextBoundary = raw.indexOf(boundaryBuffer, headerEnd + 4);
        const bodyEnd = nextBoundary !== -1 ? nextBoundary - 2 : raw.length - 2;

        if (headerSection.includes('filename=')) {
          if (!fileResult) {
            // 提取文件名（兼容 filename="x" 与非引号 filename=x）
            const filenameMatch = headerSection.match(
              /filename="([^"]*)"|filename=([^;\r\n]+)/i
            );
            const fileName =
              (filenameMatch?.[1] ?? filenameMatch?.[2] ?? '').trim() ||
              'unknown';

            const fileData = raw.slice(headerEnd + 4, bodyEnd);
            // issue #2228：保留 part MIME 供 .webm 音频/视频消歧
            const mimeMatch = headerSection.match(
              /content-type:\s*([^\r\n;]+)/i
            );
            const mimeType = mimeMatch?.[1]?.trim().toLowerCase();
            fileResult = {
              fileName,
              data: fileData,
              ...(mimeType ? { mimeType } : {}),
            };
          }
        } else {
          const nameMatch = headerSection.match(
            /name="([^"]+)"|name=([^;\r\n]+)/i
          );
          const fieldName = (nameMatch?.[1] ?? nameMatch?.[2] ?? '').trim();
          if (fieldName) {
            fields[fieldName] = raw
              .slice(headerEnd + 4, bodyEnd)
              .toString('utf8')
              .trim();
          }
        }

        if (nextBoundary === -1) break;
        startIdx = nextBoundary;
      }

      if (fileResult) {
        resolve({ ...fileResult, fields });
      } else {
        resolve(null);
      }
    });

    req.on('error', () => resolve(null));
  });
}

/**
 * 将秒数格式化为 SRT 时间戳格式 (HH:MM:SS,mmm)
 */
function formatSrtTimestamp(seconds: number): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(totalMs / 3_600_000);
  const m = Math.floor((totalMs % 3_600_000) / 60_000);
  const s = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

/**
 * 生成 SRT 格式字幕文本
 */
function generateSRT(segments: SubtitleEntry[]): string {
  return segments
    .map((seg) => {
      return `${seg.index}\n${formatSrtTimestamp(seg.start)} --> ${formatSrtTimestamp(seg.end)}\n${seg.text}\n`;
    })
    .join('\n');
}

/**
 * 生成纯文本格式字幕
 */
function generateTXT(segments: SubtitleEntry[]): string {
  return segments.map((seg) => seg.text).join('\n');
}

/**
 * 生成双语 SRT：每条字幕原文行在上、译文行在下，保留原时间轴
 */
function generateBilingualSRT(
  source: SubtitleEntry[],
  translated: SubtitleEntry[]
): string {
  const translatedByIndex = new Map(translated.map((seg) => [seg.index, seg]));
  return source
    .map((seg) => {
      const translation = translatedByIndex.get(seg.index)?.text ?? '';
      const body = translation ? `${seg.text}\n${translation}` : seg.text;
      return `${seg.index}\n${formatSrtTimestamp(seg.start)} --> ${formatSrtTimestamp(seg.end)}\n${body}\n`;
    })
    .join('\n');
}

/**
 * 生成双语 TXT：每段原文与译文成对输出
 */
function generateBilingualTXT(
  source: SubtitleEntry[],
  translated: SubtitleEntry[]
): string {
  const translatedByIndex = new Map(translated.map((seg) => [seg.index, seg]));
  return source
    .map((seg) => {
      const translation = translatedByIndex.get(seg.index)?.text ?? '';
      return translation ? `${seg.text}\n${translation}` : seg.text;
    })
    .join('\n');
}

/**
 * 根据转录音频时长将文本切分为固定间隔的字幕段落
 * STT 返回 segments 时直接使用；无 segments 时按 2 秒间隔切分
 */
function buildSegments(
  text: string,
  duration: number,
  rawSegments?: Array<{ text: string; start: number; end: number }>
): SubtitleEntry[] {
  if (rawSegments && rawSegments.length > 0) {
    return rawSegments.map((seg, i) => ({
      index: i + 1,
      start: seg.start,
      end: seg.end,
      text: seg.text,
    }));
  }

  // 无 segments 时按句子切分，均匀分配时间
  // 中文标点/换行直接切分；ASCII 句末标点仅在后接空白或结尾时切分（避免拆开 3.14 等小数）
  const sentences = text
    .split(/(?<=[。！？\n])|(?<=[.!?])(?=\s|$)/)
    .filter((s) => s.trim());
  if (sentences.length === 0) return [];

  const totalDuration = Math.max(duration, sentences.length * 2);
  const perSegment = totalDuration / sentences.length;

  return sentences.map((sentence, i) => ({
    index: i + 1,
    start: i * perSegment,
    end: Math.min((i + 1) * perSegment, totalDuration),
    text: sentence.trim(),
  }));
}

/**
 * 判断文件是否为音频文件
 */
function isAudioFile(fileName: string): boolean {
  return SUPPORTED_AUDIO_EXTS.has(extname(fileName).toLowerCase());
}

/**
 * 判断文件是否为视频文件
 */
function isVideoFile(fileName: string, mimeType?: string): boolean {
  const ext = extname(fileName).toLowerCase();
  if (ext === '.webm') {
    // issue #2228：仅有 audio/webm 或未声明 video/* 的 webm 按音频处理
    return mimeType?.toLowerCase().startsWith('video/') === true;
  }
  return SUPPORTED_VIDEO_EXTS.has(ext);
}

/**
 * 处理媒体文件字幕生成 POST /v1/media/subtitle
 *
 * 接受 multipart/form-data 上传的媒体文件（音频或视频），
 * 视频则先提取音频，再通过 STT 转录，返回字幕结果。
 */
export async function handleMediaSubtitleGenerate(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsed = await readMultipartBody(req);
    if (!parsed) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: '无法解析上传文件',
      });
      return;
    }

    const { fileName, data, fields, mimeType } = parsed;
    const ext = extname(fileName).toLowerCase();

    // 字幕自动翻译参数校验（显式失败，不静默忽略）
    const targetLang = fields.targetLang?.trim() ?? '';
    let autoTranslateFlag: boolean | undefined;
    try {
      autoTranslateFlag = parseOptionalBoolean(fields.autoTranslate);
    } catch {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: 'autoTranslate 必须为布尔值',
      });
      return;
    }
    if (autoTranslateFlag === true && !targetLang) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: '开启自动翻译时必须提供 targetLang',
      });
      return;
    }
    if (
      fields.targetLang !== undefined &&
      !targetLang &&
      autoTranslateFlag !== false
    ) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: 'targetLang 不能为空',
      });
      return;
    }
    const translateRequested =
      Boolean(targetLang) && autoTranslateFlag !== false;

    if (!isAudioFile(fileName) && !isVideoFile(fileName, mimeType)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: `不支持的文件格式 "${ext}"，支持的格式: ${[...SUPPORTED_AUDIO_EXTS, ...SUPPORTED_VIDEO_EXTS].join(', ')}`,
        })
      );
      return;
    }

    // 确保临时目录存在
    const tempDir = resolveTempDir();
    if (!existsSync(tempDir)) {
      mkdirSync(tempDir, { recursive: true });
    }

    const taskId = randomUUID();
    const inputPath = join(tempDir, `media_${taskId}${ext}`);
    const tempFiles = new Set<string>([inputPath]);

    try {
      // 写入上传文件到临时目录
      writeFileSync(inputPath, data);

      let audioPath: string;

      // 视频文件 → 先提取音频
      if (isVideoFile(fileName, mimeType)) {
        audioPath = join(tempDir, `audio_${taskId}.wav`);
        tempFiles.add(audioPath);
        const success = await videoProcessor.extractAudio(inputPath, audioPath);
        if (!success || !existsSync(audioPath)) {
          sendApiError(res, {
            status: 500,
            code: 'internal_error',
            message: '视频音频提取失败，请确认 ffmpeg 已安装',
          });
          return;
        }
      } else {
        audioPath = inputPath;
      }

      // 读取音频数据并转录
      const audioData = readFileSync(audioPath);

      // 统一入口：确保默认 STT Provider 已注册并真实可用（不隐式启用云端）
      const { ensureSTTProvidersReady } =
        await import('@openliri/service/services/voice/services/sttBootstrap');
      const readiness = await ensureSTTProvidersReady();
      if (!readiness.ready) {
        sendApiError(res, {
          status: 503,
          code: 'service_unavailable',
          message:
            '语音识别服务不可用，请安装 faster-whisper/SenseVoice 或配置可用的 STT Provider',
        });
        return;
      }

      const { STTRegistry } =
        await import('@openliri/service/services/voice/services/sttRegistry');

      const requestedLanguage = fields.language?.trim();
      const language = requestedLanguage || 'zh';
      const sttResult = await STTRegistry.transcribe(
        audioData,
        language === 'auto' ? {} : { language }
      );
      // issue #2528：auto 模式不猜测中文，无法检测时保留 auto 交给下游语言检测
      const fallbackLanguage = language === 'auto' ? 'auto' : language;

      // 全部 Provider 失败时返回空结果（provider 为空）；Provider 内部失败以
      // result.error 表达。两种情况都必须显式失败，不能当成功空字幕返回。
      if (!sttResult.provider || sttResult.error) {
        const reason = sttResult.error?.message
          ? `：${sttResult.error.message}`
          : '';
        await handleError(new Error(`字幕生成 STT 转录失败${reason}`), {
          module: 'http:media',
          action: 'subtitle_stt',
        });
        sendApiError(res, {
          status: 503,
          code: 'service_unavailable',
          message: `语音识别服务失败或不可用${reason}`,
        });
        return;
      }

      // 构建字幕条目
      const segments = buildSegments(
        sttResult.text,
        sttResult.duration || 0,
        sttResult.segments
      );

      // 按段自动翻译（保留时间轴；失败/未配置模型/预算不足均显式返回错误）
      let translatedSegments: SubtitleEntry[] | undefined;
      if (translateRequested) {
        try {
          translatedSegments = await translateSubtitleSegments(
            segments,
            targetLang,
            sttResult.language || fallbackLanguage || 'auto'
          );
        } catch (err) {
          const mapped = mapSubtitleTranslationError(err);
          if (mapped.status >= 500) {
            await handleError(err, {
              module: 'http:media',
              action: 'subtitle_translate',
            });
          }
          sendApiError(res, {
            status: mapped.status,
            code: mapped.code,
            message: mapped.message,
            ...(mapped.details ? { details: mapped.details } : {}),
          });
          return;
        }
      }

      // 保存结果到缓存
      const result: SubtitleResult = {
        id: taskId,
        fileName,
        text: sttResult.text,
        language: sttResult.language || fallbackLanguage,
        duration: sttResult.duration || 0,
        segments,
        createdAt: Date.now(),
        ...(translatedSegments
          ? {
              targetLang,
              translatedSegments,
              translatedText: translatedSegments
                .map((seg) => seg.text)
                .join('\n'),
            }
          : {}),
      };
      subtitleCache.set(taskId, result);
      pruneSubtitleCache();

      const translationPayload = translatedSegments
        ? {
            targetLang: result.targetLang,
            translatedText: result.translatedText,
            translatedSegments: result.translatedSegments,
            downloadTranslatedSrt: `/v1/media/subtitle/${taskId}/download?format=translated-srt`,
            downloadTranslatedTxt: `/v1/media/subtitle/${taskId}/download?format=translated-txt`,
            downloadBilingualSrt: `/v1/media/subtitle/${taskId}/download?format=bilingual-srt`,
            downloadBilingualTxt: `/v1/media/subtitle/${taskId}/download?format=bilingual-txt`,
          }
        : {};

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: taskId,
          fileName,
          text: sttResult.text,
          language: result.language,
          duration: result.duration,
          segments,
          downloadSrt: `/v1/media/subtitle/${taskId}/download?format=srt`,
          downloadTxt: `/v1/media/subtitle/${taskId}/download?format=txt`,
          ...translationPayload,
        })
      );
    } finally {
      // 覆盖成功/失败/提前返回的所有临时文件清理（含视频提取出的音频）
      for (const tempFile of tempFiles) {
        try {
          if (existsSync(tempFile)) unlinkSync(tempFile);
        } catch (_err) {
          // @ignore-catch: 临时文件清理失败不影响主流程（残留由系统临时目录回收）
        }
      }
    }
  } catch (err) {
    await handleError(err, {
      module: 'http:media',
      action: 'subtitle_generate',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '字幕生成失败',
    });
  }
}

/**
 * 下载字幕文件 GET /v1/media/subtitle/:id/download?format=srt|txt
 */
export async function handleMediaSubtitleDownload(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  id: string
): Promise<void> {
  try {
    pruneSubtitleCache();
    const result = subtitleCache.get(id);
    if (!result) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: '字幕结果不存在或已过期',
      });
      return;
    }
    // LRU：命中后移到末尾（最近使用）
    subtitleCache.delete(id);
    subtitleCache.set(id, result);

    // 解析 format 查询参数
    const urlObj = new URL(
      req.url || '/',
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const format = urlObj.searchParams.get('format') || 'srt';

    let content: string;
    let contentType: string;
    let fileExt: string;
    let nameSuffix = '_subtitle';

    const requiresTranslation =
      format === 'translated-srt' ||
      format === 'translated-txt' ||
      format === 'bilingual-srt' ||
      format === 'bilingual-txt';
    if (requiresTranslation && !result.translatedSegments) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: '该字幕未生成译文，请开启自动翻译并指定 targetLang 后重新生成',
      });
      return;
    }

    if (format === 'srt') {
      content = generateSRT(result.segments);
      contentType = 'text/plain; charset=utf-8';
      fileExt = '.srt';
    } else if (format === 'txt') {
      content = generateTXT(result.segments);
      contentType = 'text/plain; charset=utf-8';
      fileExt = '.txt';
    } else if (format === 'translated-srt') {
      content = generateSRT(result.translatedSegments!);
      contentType = 'text/plain; charset=utf-8';
      fileExt = '.srt';
      nameSuffix = '_subtitle_translated';
    } else if (format === 'translated-txt') {
      content = generateTXT(result.translatedSegments!);
      contentType = 'text/plain; charset=utf-8';
      fileExt = '.txt';
      nameSuffix = '_subtitle_translated';
    } else if (format === 'bilingual-srt') {
      content = generateBilingualSRT(
        result.segments,
        result.translatedSegments!
      );
      contentType = 'text/plain; charset=utf-8';
      fileExt = '.srt';
      nameSuffix = '_subtitle_bilingual';
    } else if (format === 'bilingual-txt') {
      content = generateBilingualTXT(
        result.segments,
        result.translatedSegments!
      );
      contentType = 'text/plain; charset=utf-8';
      fileExt = '.txt';
      nameSuffix = '_subtitle_bilingual';
    } else {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message:
          '不支持的格式，请使用 srt、txt、translated-srt、translated-txt、bilingual-srt 或 bilingual-txt',
      });
      return;
    }

    const baseName = result.fileName.replace(/\.[^.]+$/, '');
    const downloadName = encodeURIComponent(
      `${baseName}${nameSuffix}${fileExt}`
    );

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename*=UTF-8''${downloadName}`,
    });
    res.end(content);
  } catch (err) {
    await handleError(err, {
      module: 'http:media',
      action: 'subtitle_download',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '下载失败',
    });
  }
}
