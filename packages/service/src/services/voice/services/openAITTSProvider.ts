/**
 * OpenAITTSProvider
 * OpenAI TTS 提供者
 * 通过 OpenAI TTS API 合成语音，支持多种语音和格式
 */

import { request as httpRequest, RequestOptions } from 'http';
import {
  request as httpsRequest,
  type RequestOptions as HttpsRequestOptions,
} from 'https';

type HttpsRequestFn = typeof httpsRequest;
let requestImpl: HttpsRequestFn = httpsRequest;

/** 测试注入请求实现（DI 端口，避免模块 mock 泄漏） */
export function setOpenAIRequestImpl(fn: HttpsRequestFn): void {
  requestImpl = fn;
}

export function resetOpenAIRequestImpl(): void {
  requestImpl = httpsRequest;
}
import { createWriteStream, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import type {
  TTSProvider,
  TTSVoice,
  TTSSpeakOptions,
  TTSSpeakResult,
} from './ttsProvider';

const logger = getLogger('voice:openaiTTS');

/** OpenAI TTS API 端点 */
const OPENAI_TTS_ENDPOINT = 'api.openai.com';
const OPENAI_TTS_PATH = '/v1/audio/speech';

interface OpenAITtsEndpoint {
  protocol: 'http:' | 'https:';
  hostname: string;
  port?: number;
  path: string;
}

/** 统一解析自定义 baseUrl：支持完整 URL、端口、路径前缀及已含 /v1 的基础路径 */
function resolveOpenAITtsEndpoint(baseUrl?: string): OpenAITtsEndpoint {
  const raw = baseUrl?.trim() || `https://${OPENAI_TTS_ENDPOINT}`;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
    ? raw
    : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    url = new URL(`https://${OPENAI_TTS_ENDPOINT}`);
  }
  const protocol: 'http:' | 'https:' =
    url.protocol === 'http:' ? 'http:' : 'https:';
  const basePath = url.pathname.replace(/\/+$/, '');
  const apiRoot = basePath.endsWith('/v1') ? basePath : `${basePath}/v1`;
  return {
    protocol,
    hostname: url.hostname,
    port: url.port ? Number(url.port) : undefined,
    path: basePath === '' ? OPENAI_TTS_PATH : `${apiRoot}/audio/speech`,
  };
}

/** OpenAI 支持的语音列表 */
const OPENAI_VOICES: TTSVoice[] = [
  { id: 'alloy', name: 'Alloy', language: 'en-US', gender: 'male' },
  { id: 'echo', name: 'Echo', language: 'en-US', gender: 'male' },
  { id: 'fable', name: 'Fable', language: 'en-GB', gender: 'female' },
  { id: 'onyx', name: 'Onyx', language: 'en-US', gender: 'male' },
  { id: 'nova', name: 'Nova', language: 'en-US', gender: 'female' },
  { id: 'shimmer', name: 'Shimmer', language: 'en-US', gender: 'female' },
];

/** 可用模型 */
type OpenAITTSModel = 'tts-1' | 'tts-1-hd';

/** 可用音频格式 */
type OpenAIResponseFormat = 'mp3' | 'opus' | 'aac' | 'flac' | 'wav' | 'pcm';

/** OpenAI TTS 提供者配置 */
export interface OpenAITTSConfig {
  apiKey: string;
  model?: OpenAITTSModel;
  format?: OpenAIResponseFormat;
  baseUrl?: string;
  /** 单次请求超时（毫秒），默认 30000 */
  timeoutMs?: number;
}

/**
 * OpenAI TTS 提供者
 * 通过 OpenAI TTS API 合成高质量神经网络语音
 */
export class OpenAITTSProvider implements TTSProvider {
  readonly name = 'openai';
  readonly supportedFormats = ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'];

  private config: OpenAITTSConfig;
  private activeControllers = new Set<AbortController>();

  constructor(config: OpenAITTSConfig) {
    this.config = {
      model: 'tts-1',
      format: 'mp3',
      timeoutMs: 30_000,
      ...config,
    };
  }

  /**
   * 更新配置
   */
  updateConfig(config: Partial<OpenAITTSConfig>): void {
    this.config = { ...this.config, ...config };
  }

  /**
   * 获取支持的语音列表
   */
  getVoices(): TTSVoice[] {
    return OPENAI_VOICES.map((voice) => ({ ...voice }));
  }

  /**
   * 合成语音
   */
  async speak(options: TTSSpeakOptions): Promise<TTSSpeakResult> {
    const voiceId = options.voice || 'alloy';
    const voice = OPENAI_VOICES.find((v) => v.id === voiceId);

    if (!options.text || !options.text.trim()) {
      return { success: false, error: '合成文本不能为空' };
    }
    if (!voice) {
      return { success: false, error: `不支持的语音: "${voiceId}"` };
    }
    if (options.signal?.aborted) {
      return { success: false, error: 'TTS 合成已被用户取消' };
    }

    const format = options.format ?? this.config.format;

    const body = {
      model: this.config.model,
      input: options.text,
      voice: voiceId,
      response_format: format,
      speed: options.speed ?? 1.0,
    };

    const otel = getOTelTracing();
    return otel.wrap(
      {
        name: 'voice.openai.tts.speak',
        attributes: { voice: voiceId, textLength: options.text.length },
      },
      async () => {
        try {
          const audioBuffer = await this.makeRequest(body, options.signal);

          const durationEstimate = this.estimateDuration(
            options.text,
            options.speed
          );

          logger.info('OpenAI TTS 合成成功', {
            voice: voiceId,
            textLength: options.text.length,
            durationEstimate,
          });

          return {
            success: true,
            audioDurationSec: durationEstimate,
            voice,
            audioData: audioBuffer,
            audioFormat: format,
          };
        } catch (error) {
          const errorMsg =
            error instanceof Error ? error.message : String(error);
          void handleError(error, {
            module: 'services:voice:openaiTTS',
            action: 'speak',
            context: { voice: options.voice, textLength: options.text.length },
          });
          return {
            success: false,
            error: `OpenAI TTS 合成失败: ${errorMsg}`,
          };
        }
      }
    )();
  }

  /**
   * 合成并保存到文件
   */
  async save(
    options: TTSSpeakOptions & { filename: string }
  ): Promise<TTSSpeakResult> {
    const voiceId = options.voice || 'alloy';
    const voice = OPENAI_VOICES.find((v) => v.id === voiceId);
    if (!options.text || !options.text.trim()) {
      return { success: false, error: '合成文本不能为空' };
    }
    if (!voice) {
      return { success: false, error: `不支持的语音: "${voiceId}"` };
    }
    if (options.signal?.aborted) {
      return { success: false, error: 'TTS 合成已被用户取消' };
    }

    const format = options.format ?? this.config.format;

    const body = {
      model: this.config.model,
      input: options.text,
      voice: voiceId,
      response_format: format,
      speed: options.speed ?? 1.0,
    };

    try {
      const audioBuffer = await this.makeRequest(body, options.signal);

      const fs = await import('fs');
      fs.writeFileSync(options.filename, audioBuffer);

      const durationEstimate = this.estimateDuration(
        options.text,
        options.speed
      );

      logger.info('OpenAI TTS 保存成功', {
        voice: voiceId,
        filePath: options.filename,
        durationEstimate,
      });

      return {
        success: true,
        audioDurationSec: durationEstimate,
        filePath: options.filename,
        voice,
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      void handleError(error, {
        module: 'services:voice:openaiTTS',
        action: 'save',
        context: { voice: options.voice, filePath: options.filename },
      });
      return {
        success: false,
        error: `OpenAI TTS 保存失败: ${errorMsg}`,
      };
    }
  }

  /**
   * 停止合成
   */
  stop(): void {
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
  }

  /**
   * 发起 HTTPS 请求到 OpenAI TTS API
   */
  private makeRequest(
    body: Record<string, unknown>,
    externalSignal?: AbortSignal
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      this.activeControllers.add(controller);

      const onExternalAbort = (): void => controller.abort();
      if (externalSignal) {
        if (externalSignal.aborted) controller.abort();
        else
          externalSignal.addEventListener('abort', onExternalAbort, {
            once: true,
          });
      }

      const cleanup = (): void => {
        this.activeControllers.delete(controller);
        externalSignal?.removeEventListener('abort', onExternalAbort);
      };

      const bodyStr = JSON.stringify(body);
      const endpoint = resolveOpenAITtsEndpoint(this.config.baseUrl);
      const options: HttpsRequestOptions = {
        hostname: endpoint.hostname,
        ...(endpoint.port !== undefined ? { port: endpoint.port } : {}),
        path: endpoint.path,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
        },
        signal: controller.signal,
        timeout: this.config.timeoutMs,
      };

      const onResponse = (
        res: import('http').IncomingMessage
      ): void => {
        const chunks: Buffer[] = [];

        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });

        res.on('error', (err: Error) => {
          cleanup();
          reject(err);
        });

        res.on('aborted', () => {
          cleanup();
          reject(new Error('响应已中止'));
        });

        res.on('end', () => {
          cleanup();
          const buffer = Buffer.concat(chunks);

          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve(buffer);
          } else {
            const errorText = buffer.toString('utf8');
            reject(new Error(`API 返回状态码 ${res.statusCode}: ${errorText}`));
          }
        });
      };

      let createdReq: import('http').ClientRequest | null = null;
      try {
        const req =
          endpoint.protocol === 'http:'
            ? httpRequest(options, onResponse)
            : requestImpl(options, onResponse);
        createdReq = req;

        req.on('timeout', () => {
          req.destroy(new Error('OpenAI TTS 请求超时'));
        });

        req.on('error', (error) => {
          cleanup();
          if (error.name === 'AbortError' || controller.signal.aborted) {
            reject(new Error('请求已取消'));
          } else {
            reject(error);
          }
        });

        req.write(bodyStr);
        req.end();
      } catch (error) {
        cleanup();
        try {
          createdReq?.destroy();
        } catch {
          // 忽略 destroy 失败
        }
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /**
   * 估计音频时长（基于文本长度和经验系数）
   */
  private estimateDuration(text: string, speed?: number): number {
    const baseSpeed = speed ?? 1.0;
    const charsPerSecond = 15 * baseSpeed;
    return Math.max(1, Math.round(text.length / charsPerSecond));
  }
}
