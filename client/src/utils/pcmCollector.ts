/**
 * 共享 PCM16 16kHz mono 采集器
 *
 * 优先使用 AudioWorklet（独立线程），不支持时回退 ScriptProcessorNode。
 * 供主录音输入与 STTTestPage 流式测试共用，避免两份重复实现。
 */
import { createLogger } from "@/utils/logger";
import { getPcmWorkletUrl, PCM_WORKLET_PROCESSOR } from "./pcmWorklet";

const logger = createLogger("utils:pcmCollector");

export interface PcmCollectorHandle {
  stop: () => void;
}

export interface StartPcmCollectorOptions {
  /** 每个 PCM16 数据块回调 */
  onPcm: (pcm: Uint8Array) => void;
  /** AudioContext 采样率，默认 16000 */
  sampleRate?: number;
  /** 停止采集时是否一并停止麦克风轨道，默认 false（由调用方管理） */
  stopTracks?: boolean;
}

export async function startPcmCollector(
  stream: MediaStream,
  options: StartPcmCollectorOptions,
): Promise<PcmCollectorHandle> {
  const audioContext = new AudioContext({
    sampleRate: options.sampleRate ?? 16000,
  });
  let source: MediaStreamAudioSourceNode | null = null;
  const stopTracks = () => {
    if (options.stopTracks) {
      stream.getTracks().forEach((t) => t.stop());
    }
  };

  try {
    source = audioContext.createMediaStreamSource(stream);
    const mediaSource = source;

    const workletUrl = getPcmWorkletUrl();
    if (workletUrl) {
      try {
        await audioContext.audioWorklet.addModule(workletUrl);
        const node = new AudioWorkletNode(audioContext, PCM_WORKLET_PROCESSOR);
        node.port.onmessage = (e: MessageEvent) => {
          options.onPcm(new Uint8Array(e.data));
        };
        mediaSource.connect(node);
        logger.debug("PCM 采集使用 AudioWorklet");
        return {
          stop: () => {
            try {
              node.port.close();
            } catch {
              // @ignore-catch — 停止采集失败不影响主流程
            }
            try {
              node.disconnect();
            } catch {
              // @ignore-catch — 停止采集失败不影响主流程
            }
            try {
              mediaSource.disconnect();
            } catch {
              // @ignore-catch — 停止采集失败不影响主流程
            }
            try {
              audioContext.close();
            } catch {
              // @ignore-catch — 停止采集失败不影响主流程
            }
            try {
              stopTracks();
            } catch {
              // @ignore-catch — 停止采集失败不影响主流程
            }
          },
        };
      } catch (err) {
        logger.warn("AudioWorklet 初始化失败，降级 ScriptProcessorNode", err);
      }
    }

    const processor = audioContext.createScriptProcessor(4096, 1, 1);
    mediaSource.connect(processor);
    processor.connect(audioContext.destination);
    processor.onaudioprocess = (e) => {
      const input = e.inputBuffer.getChannelData(0);
      const pcm = new Int16Array(input.length);
      for (let i = 0; i < input.length; i++) {
        const s = Math.max(-1, Math.min(1, input[i]));
        pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      options.onPcm(new Uint8Array(pcm.buffer));
    };

    return {
      stop: () => {
        try {
          processor.disconnect();
        } catch {
          // @ignore-catch — 停止采集失败不影响主流程
        }
        try {
          mediaSource.disconnect();
        } catch {
          // @ignore-catch — 停止采集失败不影响主流程
        }
        try {
          audioContext.close();
        } catch {
          // @ignore-catch — 停止采集失败不影响主流程
        }
        try {
          stopTracks();
        } catch {
          // @ignore-catch — 停止采集失败不影响主流程
        }
      },
    };
  } catch (err) {
    try {
      source?.disconnect();
    } catch {
      // @ignore-catch — 初始化失败清理阶段忽略 disconnect 错误
    }
    try {
      await audioContext.close();
    } catch {
      // @ignore-catch — 初始化失败清理阶段忽略 close 错误
    }
    try {
      stopTracks();
    } catch {
      // @ignore-catch — 初始化失败清理阶段忽略停止轨道错误
    }
    throw err;
  }
}
