/**
 * CloudSTTProvider
 * 云端 STT 提供者
 * 通过 OpenAI Whisper API 实现云端语音转文字
 *
 * 用法：
 * ```ts
 * import { CloudSTTProvider } from './cloudSTTProvider';
 * STTRegistry.register(new CloudSTTProvider({ apiKey: 'sk-xxx' }));
 * ```
 */

import { request as httpRequest, type IncomingMessage } from 'http';
import {
  request as httpsRequest,
  type RequestOptions as HttpsRequestOptions,
} from 'https';
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { detectAudioContainer, ensureWavContainer } from './audioNormalizer';
import type { STTProvider, STTStreamConnection } from './sttProvider';
import type {
  STTProviderType,
  STTResult,
  STTTranscribeOptions,
  STTStreamOptions,
} from '../models/types';

const logger = getLogger('voice:stt:cloud');

export interface CloudAudioPayload {
  data: Buffer;
  fileName: string;
  contentType: string;
}

/**
 * 按容器选择 Cloud STT 上传载荷：
 * - 压缩容器（webm/ogg/mp4）保留原格式，OpenAI Whisper 原生支持；
 * - WAV 原样上传；
 * - 裸 PCM/未知格式包装为 WAV，避免固定声明 audio.wav 却上传裸 PCM。
 */
export function prepareCloudAudioPayload(audioData: Buffer): CloudAudioPayload {
  const container = detectAudioContainer(audioData);
  switch (container) {
    case 'webm':
      return {
        data: audioData,
        fileName: 'audio.webm',
        contentType: 'audio/webm',
      };
    case 'ogg':
      return {
        data: audioData,
        fileName: 'audio.ogg',
        contentType: 'audio/ogg',
      };
    case 'mp4':
      return {
        data: audioData,
        fileName: 'audio.m4a',
        contentType: 'audio/mp4',
      };
    case 'mp3':
      return {
        data: audioData,
        fileName: 'audio.mp3',
        contentType: 'audio/mpeg',
      };
    case 'flac':
      return {
        data: audioData,
        fileName: 'audio.flac',
        contentType: 'audio/flac',
      };
    case 'aac':
      return {
        data: audioData,
        fileName: 'audio.aac',
        contentType: 'audio/aac',
      };
    case 'wma':
      return {
        data: audioData,
        fileName: 'audio.wma',
        contentType: 'audio/x-ms-wma',
      };
    case 'wav':
      return {
        data: audioData,
        fileName: 'audio.wav',
        contentType: 'audio/wav',
      };
    default:
      return {
        data: ensureWavContainer(audioData),
        fileName: 'audio.wav',
        contentType: 'audio/wav',
      };
  }
}

/** OpenAI Whisper API 端点 */
const OPENAI_STT_ENDPOINT = 'api.openai.com';

interface CloudSttEndpoint {
  protocol: 'http:' | 'https:';
  hostname: string;
  port?: number;
  audioPath: string;
  modelsUrl: string;
}

/**
 * 统一解析自定义 baseUrl：探测（modelsUrl）与转录（audioPath）共用同一口径。
 * 支持完整 URL、端口、路径前缀以及已含 /v1 的 baseUrl；缺省协议按 https 处理。
 */
function resolveCloudSttEndpoint(baseUrl?: string): CloudSttEndpoint {
  const raw = baseUrl?.trim() || `https://${OPENAI_STT_ENDPOINT}`;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
    ? raw
    : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    url = new URL(`https://${OPENAI_STT_ENDPOINT}`);
  }
  const protocol: 'http:' | 'https:' =
    url.protocol === 'http:' ? 'http:' : 'https:';
  const basePath = url.pathname.replace(/\/+$/, '');
  const apiRoot = basePath.endsWith('/v1') ? basePath : `${basePath}/v1`;
  return {
    protocol,
    hostname: url.hostname,
    port: url.port ? Number(url.port) : undefined,
    audioPath: `${apiRoot}/audio/transcriptions`,
    modelsUrl: `${protocol}//${url.host}${apiRoot}/models`,
  };
}

/** CloudSTTProvider 配置项 */
export interface CloudSTTConfig {
  /** OpenAI API 密钥 */
  apiKey: string;
  /** Whisper 模型名称（默认 whisper-1） */
  model?: string;
  /** API 基础 URL（用于自定义代理） */
  baseUrl?: string;
  /** 请求超时（毫秒，默认 60000） */
  timeout?: number;
}

/** 默认配置 */
const CLOUD_STT_DEFAULT_CONFIG = {
  model: 'whisper-1',
  timeout: 60000,
};

/**
 * 云端 STT 提供者
 * 通过 OpenAI Whisper API 实现语音转文字
 */
export class CloudSTTProvider implements STTProvider {
  readonly id = 'cloud';
  readonly name = 'OpenAI Whisper API';
  readonly type: STTProviderType = 'cloud';
  readonly supportsStreaming = false;
  readonly supportsKeyterms = true;

  private config: CloudSTTConfig;

  /** 可用性缓存 TTL（毫秒） */
  private static readonly AVAILABILITY_TTL = 60_000;

  /** 预编译 multipart 固定字段模板（不含 boundary 前缀） */
  private static readonly FIELD_MODEL_HEADER = Buffer.from(
    '\r\nContent-Disposition: form-data; name="model"\r\n\r\n'
  );
  private static readonly FIELD_LANG_HEADER = Buffer.from(
    '\r\nContent-Disposition: form-data; name="language"\r\n\r\n'
  );
  private static readonly FIELD_PROMPT_HEADER = Buffer.from(
    '\r\nContent-Disposition: form-data; name="prompt"\r\n\r\n'
  );
  private static readonly FIELD_CRLF = Buffer.from('\r\n');
  private static readonly FIELD_BOUNDARY_PREFIX = Buffer.from('--');

  /** 上次探测时间戳 */
  private _lastProbeAt = 0;

  /** 缓存的最新可用性结果 */
  private _cachedAvailable = false;

  /** 进行中的探测 Promise */
  private _pendingProbe: Promise<void> | null = null;

  constructor(config: CloudSTTConfig) {
    this.config = { ...CLOUD_STT_DEFAULT_CONFIG, ...config };
  }

  /**
   * 更新配置
   */
  updateConfig(config: Partial<CloudSTTConfig>): void {
    this.config = { ...this.config, ...config };
    // 配置变更时重置缓存，下次 isAvailable() 将重新探测
    this._lastProbeAt = 0;
    this._cachedAvailable = false;
  }

  /**
   * 检查提供者是否可用
   *
   * 先返回缓存结果（如有），否则触发异步探测并返回配置级可用性。
   * 探测完成后自动更新缓存，后续调用返回真实结果。
   */
  isAvailable(): boolean {
    // 缓存有效期内直接返回探测结果
    if (Date.now() - this._lastProbeAt < CloudSTTProvider.AVAILABILITY_TTL) {
      return this._cachedAvailable;
    }

    // 无 API Key 肯定不可用
    if (!this.config.apiKey) {
      return false;
    }

    // 异步触发探测（不阻塞当前调用）
    if (!this._pendingProbe) {
      this._pendingProbe = this.probeConnection()
        .then((available) => {
          this._cachedAvailable = available;
          this._lastProbeAt = Date.now();
          this._pendingProbe = null;
        })
        .catch(() => {
          this._cachedAvailable = false;
          this._lastProbeAt = Date.now();
          this._pendingProbe = null;
        });
    }

    // 首次调用：缓存未初始化，返回配置级检查结果
    return !!this.config.apiKey;
  }

  /**
   * 轻量 API 连通性探测
   *
   * 向 Whisper API 发送 GET 请求验证端点可达且 API Key 有效。
   * 超时 3 秒，不阻塞 UI。
   */
  private async probeConnection(timeoutMs = 3000): Promise<boolean> {
    const endpoint = resolveCloudSttEndpoint(this.config.baseUrl);

    try {
      const response = await fetch(endpoint.modelsUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * 文件级转录
   * 通过 multipart/form-data 将音频文件上传到 OpenAI Whisper API
   *
   * @param audioData 音频数据
   * @param options 转录选项
   */
  async transcribe(
    audioData: Buffer,
    options?: STTTranscribeOptions
  ): Promise<STTResult> {
    const model = options?.model || this.config.model || 'whisper-1';
    const language = options?.language;
    const keyterms = options?.keyterms;

    const otel = getOTelTracing();
    return otel.wrap(
      {
        name: 'voice.cloud.stt.transcribe',
        attributes: {
          model,
          language: language || 'auto',
          audioSize: audioData.length,
        },
      },
      async () => {
        try {
          const payload = prepareCloudAudioPayload(audioData);
          const formData = this.buildFormData(
            payload,
            model,
            language,
            keyterms
          );
          const response = await this.makeRequest(formData);

          const parsed = JSON.parse(response.toString('utf8'));

          if (parsed.error) {
            throw new Error(
              parsed.error.message || JSON.stringify(parsed.error)
            );
          }

          return {
            text: parsed.text || '',
            confidence: 1.0,
            isFinal: true,
            language: language,
            provider: 'cloud',
          };
        } catch (error) {
          const errorMsg =
            error instanceof Error ? error.message : String(error);
          void handleError(error, {
            module: 'services:voice:cloudSTT',
            action: 'transcribe',
          });

          return {
            text: '',
            confidence: 0,
            isFinal: true,
            provider: 'cloud',
            error: { code: 'TRANSCRIBE_FAILED', message: errorMsg },
          };
        }
      }
    )();
  }

  /**
   * 构建 multipart/form-data 请求体
   *
   * 使用预编译的固定 Buffer 模板，减少每次转录时的 Buffer 分配。
   */
  private buildFormData(
    payload: CloudAudioPayload,
    model: string,
    language?: string,
    keyterms?: string[]
  ): Buffer {
    const boundary = `----FormBoundary${randomHex()}`;
    const boundaryBytes = Buffer.from(boundary);
    const parts: Buffer[] = [];

    // --boundary + model 字段
    parts.push(CloudSTTProvider.FIELD_BOUNDARY_PREFIX);
    parts.push(boundaryBytes);
    parts.push(CloudSTTProvider.FIELD_MODEL_HEADER);
    parts.push(Buffer.from(model));
    parts.push(CloudSTTProvider.FIELD_CRLF);

    // language 字段（可选）
    if (language) {
      parts.push(CloudSTTProvider.FIELD_BOUNDARY_PREFIX);
      parts.push(boundaryBytes);
      parts.push(CloudSTTProvider.FIELD_LANG_HEADER);
      parts.push(Buffer.from(language));
      parts.push(CloudSTTProvider.FIELD_CRLF);
    }

    // prompt 字段（关键词提示，可选）
    if (keyterms && keyterms.length > 0) {
      parts.push(CloudSTTProvider.FIELD_BOUNDARY_PREFIX);
      parts.push(boundaryBytes);
      parts.push(CloudSTTProvider.FIELD_PROMPT_HEADER);
      parts.push(Buffer.from(keyterms.join(', ')));
      parts.push(CloudSTTProvider.FIELD_CRLF);
    }

    // --boundary + file 字段 + 音频数据（文件名/类型跟随真实容器）
    parts.push(CloudSTTProvider.FIELD_BOUNDARY_PREFIX);
    parts.push(boundaryBytes);
    parts.push(
      Buffer.from(
        `\r\nContent-Disposition: form-data; name="file"; filename="${payload.fileName}"\r\nContent-Type: ${payload.contentType}\r\n\r\n`
      )
    );
    parts.push(payload.data);
    parts.push(CloudSTTProvider.FIELD_CRLF);

    // --boundary-- 结束
    parts.push(CloudSTTProvider.FIELD_BOUNDARY_PREFIX);
    parts.push(boundaryBytes);
    parts.push(Buffer.from('--\r\n'));

    return Buffer.concat(parts);
  }

  /**
   * 发起 HTTPS 请求到 OpenAI Whisper API
   */
  private makeRequest(formData: Buffer): Promise<Buffer> {
    const boundary = formData.toString('utf8', 2, 60).split('\r\n')[0];

    const endpoint = resolveCloudSttEndpoint(this.config.baseUrl);

    return new Promise((resolve, reject) => {
      const options: HttpsRequestOptions = {
        hostname: endpoint.hostname,
        ...(endpoint.port !== undefined ? { port: endpoint.port } : {}),
        path: endpoint.audioPath,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': formData.length,
        },
        timeout: this.config.timeout,
      };

      const onResponse = (res: IncomingMessage): void => {
        const chunks: Buffer[] = [];

        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });

        res.on('error', (err: Error) => {
          reject(err);
        });

        res.on('aborted', () => {
          reject(new Error('响应已中止'));
        });

        res.on('end', () => {
          const buffer = Buffer.concat(chunks);

          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve(buffer);
          } else {
            const errorText = buffer.toString('utf8');
            reject(new Error(`API 返回状态码 ${res.statusCode}: ${errorText}`));
          }
        });
      };

      const req =
        endpoint.protocol === 'http:'
          ? httpRequest(options, onResponse)
          : httpsRequest(options, onResponse);

      req.on('error', (error) => {
        reject(error);
      });

      req.on('timeout', () => {
        req.destroy();
        reject(new Error('请求超时'));
      });

      req.write(formData);
      req.end();
    });
  }

  /**
   * CloudSTTProvider 不支持流式转录
   */
  createStream(_options?: STTStreamOptions): STTStreamConnection {
    throw new Error('CloudSTTProvider 不支持流式转录');
  }
}

/**
 * 生成随机十六进制字符串用于 multipart boundary
 * 使用 crypto.randomUUID() 替代 Math.random()
 */
function randomHex(): string {
  return crypto.randomUUID().replace(/-/g, '');
}
