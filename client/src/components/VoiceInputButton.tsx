import { useTranslation } from "react-i18next";
import {
  useState,
  useRef,
  useEffect,
  useCallback,
  forwardRef,
  useImperativeHandle,
} from "react";
import { createLogger } from "@/utils/logger";
import { getSupportedMimeType, getRecordedBlobType } from "../utils/audioMime";
import { startPcmCollector } from "../utils/pcmCollector";

const logger = createLogger("components:voiceInput");
import { useVoiceStore } from "../stores/voiceStore";
import { DEFAULT_LOCALE } from "../constants/locale";
import {
  voiceService,
  createSTTStream,
  type STTStreamClient,
} from "../services/voiceService";
import { handleClientError } from "../utils/handleError";

// 浏览器 SpeechRecognition API 类型声明（非标准 API，手动补充）
declare class SpeechRecognition extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
}

interface SpeechRecognitionEvent extends Event {
  resultIndex: number;
  results: SpeechRecognitionResultList;
}

interface SpeechRecognitionResultList {
  length: number;
  [index: number]: SpeechRecognitionResult;
}

interface SpeechRecognitionResult {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternative;
}

interface SpeechRecognitionAlternative {
  transcript: string;
  confidence: number;
}

interface SpeechRecognitionErrorEvent extends Event {
  error: string;
  message: string;
}

declare global {
  interface Window {
    SpeechRecognition?: typeof SpeechRecognition;
    webkitSpeechRecognition?: typeof SpeechRecognition;
  }
}

interface VoiceInputButtonProps {
  isDark: boolean;
  /** 转录完成后回调，将文字填入聊天输入框 */
  onTranscribed?: (text: string) => void;
  /** 浏览器 SpeechRecognition 语言（默认中文） */
  subtitleLang?: string;
  /** 转录完成后自动触发提交（为 true 时需同时提供 onShouldSubmit） */
  autoSubmit?: boolean;
  /** 自动提交回调，仅 autoSubmit=true 时有效 */
  onShouldSubmit?: (text: string) => void;
}

/** VoiceInputButton 暴露的句柄，用于外部触发录音/停止 */
export interface VoiceInputHandle {
  start(): void;
  stop(): void;
}

/**
 * 语音输入按钮
 *
 * 按住录音 → 松手后自动调用后端 STT 转文字 → 通过 onTranscribed 回调传出。
 * 录音前会检测麦克风健康状态（静音/低音量/无设备/权限拒绝）。
 * 集成音频电平可视化，支持 pulsating 动画反馈。
 */
const VoiceInputButton = forwardRef<VoiceInputHandle, VoiceInputButtonProps>(
  (
    {
      isDark,
      onTranscribed,
      subtitleLang = DEFAULT_LOCALE,
      autoSubmit = false,
      onShouldSubmit,
    },
    ref,
  ) => {
    const { t } = useTranslation();
    const { isRecording, isProcessing, audioLevel } = useVoiceStore();

    const mediaRecorderRef = useRef<MediaRecorder | null>(null);
    const audioChunksRef = useRef<Blob[]>([]);
    const streamRef = useRef<MediaStream | null>(null);
    const analyzerRef = useRef<AudioContext | null>(null);
    const animationRef = useRef<number | null>(null);
    const recognitionRef = useRef<InstanceType<
      typeof SpeechRecognition
    > | null>(null);
    /** 主动停止 SpeechRecognition 标记：阻止 onend 在停止/卸载后自动重启 */
    const recognitionStopRequestedRef = useRef(false);
    const [micWarning, setMicWarning] = useState<string | null>(null);
    /** 按住说话已录制秒数（电平可视化增强） */
    const [recordingSeconds, setRecordingSeconds] = useState(0);
    const recordingStartRef = useRef<number | null>(null);

    // 3.4/P1-1：流式 STT（字幕与最终转录统一走后端链路）
    const sttStreamRef = useRef<STTStreamClient | null>(null);
    const pcmCollectorRef = useRef<{ stop: () => void } | null>(null);
    const streamingActiveRef = useRef(false);
    /** 停止请求标记：async 采集器启动期间（worklet 加载等）用户已松手 → 避免 AudioContext 泄漏 */
    const stopRequestedRef = useRef(false);
    /** 录音启动中/已占用标记：防止重复按下启动多套录制 */
    const startingRef = useRef(false);
    /** 启动完成前用户已松手：启动流程看到后立即回收，避免麦克风常开 */
    const stopBeforeStartRef = useRef(false);
    /** 流式 STT 已返回 final（终态）：阻止 MediaRecorder.onstop 再走文件转写 */
    const streamingFinalizedRef = useRef(false);
    /** 流式会话代际：旧连接的 final/error 不得影响新会话 */
    const streamGenerationRef = useRef(0);
    /** Issue #1781：浏览器识别路径已触发翻译的 final 文本 */
    const lastAutoTranslatedTextRef = useRef("");

    /** 浏览器 SpeechRecognition 是否可用 */
    const hasSpeechRecognition =
      typeof window !== "undefined" &&
      ("SpeechRecognition" in window || "webkitSpeechRecognition" in window);

    useEffect(() => {
      return () => {
        streamGenerationRef.current++;
        stopAudioAnalysis();
        cleanupStream();
        stopSubtitleRecognition();
        recordingStartRef.current = null;
        startingRef.current = false;
        // 3.4/P1-1：组件卸载时关闭流式 STT 连接
        streamingActiveRef.current = false;
        stopRequestedRef.current = true;
        stopBeforeStartRef.current = true;
        pcmCollectorRef.current?.stop();
        pcmCollectorRef.current = null;
        sttStreamRef.current?.close();
        sttStreamRef.current = null;
      };
      // 卸载清理：仅需执行一次，内部函数不随渲染变化
    }, []);

    /** 清理音频流 */
    const cleanupStream = () => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };

    /** 停止音频电平分析 */
    const stopAudioAnalysis = () => {
      if (animationRef.current) {
        cancelAnimationFrame(animationRef.current);
        animationRef.current = null;
      }
      if (analyzerRef.current) {
        analyzerRef.current.close();
        analyzerRef.current = null;
      }
    };

    /**
     * 启动音频电平分析
     * 用 AnalyserNode 采集频域数据，归一化后写入 store
     */
    const startAudioAnalysis = (stream: MediaStream) => {
      const audioContext = new AudioContext();
      analyzerRef.current = audioContext;
      const source = audioContext.createMediaStreamSource(stream);
      const analyzer = audioContext.createAnalyser();
      analyzer.fftSize = 256;
      source.connect(analyzer);

      const dataArray = new Uint8Array(analyzer.frequencyBinCount);

      const updateLevel = () => {
        analyzer.getByteFrequencyData(dataArray);
        const average = dataArray.reduce((a, b) => a + b) / dataArray.length;
        const normalizedLevel = Math.min(100, (average / 128) * 100);
        useVoiceStore.setState({ audioLevel: normalizedLevel });
        // 顺带更新已录制时长（rAF 循环中计算，避免额外定时器）
        if (recordingStartRef.current) {
          setRecordingSeconds(
            Math.floor((Date.now() - recordingStartRef.current) / 1000),
          );
        }
        animationRef.current = requestAnimationFrame(updateLevel);
      };

      updateLevel();
    };

    /**
     * 启动浏览器原生 SpeechRecognition 获取实时字幕
     * 仅在录音时同步启用，松手后自动停止
     */
    const startSubtitleRecognition = useCallback(() => {
      if (!hasSpeechRecognition) return;

      // 清除旧的字幕状态
      useVoiceStore.setState({
        interimText: "",
        finalText: "",
        subtitleStatus: "listening",
      });

      try {
        const SpeechRecognitionAPI =
          window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SpeechRecognitionAPI) return;
        recognitionStopRequestedRef.current = false;
        const recognition = new SpeechRecognitionAPI() as SpeechRecognition;
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.lang = subtitleLang;

        recognition.onresult = (event: SpeechRecognitionEvent) => {
          let interim = "";
          let final = "";

          // final 结果需累积全量历史，避免后续 final 事件只携带新段时覆盖前文
          for (let i = 0; i < event.results.length; i++) {
            const result = event.results[i];
            if (result.isFinal) {
              final += result[0].transcript;
            } else if (i >= event.resultIndex) {
              interim += result[0].transcript;
            }
          }

          const accumulatedFinal = final || useVoiceStore.getState().finalText;
          useVoiceStore.setState({
            interimText: interim,
            finalText: accumulatedFinal,
            subtitleStatus: "listening",
          });
          // Issue #1781：浏览器识别路径在 final 到达后同样走统一翻译接口
          if (final && final !== lastAutoTranslatedTextRef.current) {
            lastAutoTranslatedTextRef.current = final;
            void useVoiceStore.getState().translateSubtitle(final);
          }
        };

        recognition.onerror = (event) => {
          // 致命错误（权限/设备不可用）后禁止 onend 自动重启，避免无限重启风暴
          const error = (event as { error?: string } | undefined)?.error;
          if (
            error === "not-allowed" ||
            error === "service-not-allowed" ||
            error === "audio-capture"
          ) {
            recognitionStopRequestedRef.current = true;
          }
          // SpeechRecognition 出错时不中断录音，静默降级
          useVoiceStore.setState({
            subtitleStatus: "idle",
          });
        };

        recognition.onend = () => {
          // 自动重连：仅意外 end 且仍在录音时重启；主动停止/卸载后不得重启
          if (
            !recognitionStopRequestedRef.current &&
            useVoiceStore.getState().isRecording
          ) {
            try {
              recognition.start();
            } catch (e) {
              handleClientError(e, {
                module: "components:voice:VoiceInput",
                action: "recognitionRestart",
              });
              // 忽略重启失败
            }
          }
        };

        recognition.start();
        recognitionRef.current = recognition;
      } catch (e) {
        handleClientError(e, {
          module: "components:voice:VoiceInput",
          action: "startSubtitleRecognition",
        });
        // SpeechRecognition 初始化失败，静默降级
        useVoiceStore.setState({ subtitleStatus: "idle" });
      }
    }, [hasSpeechRecognition, subtitleLang]);

    /**
     * 停止浏览器 SpeechRecognition
     */
    const stopSubtitleRecognition = useCallback(() => {
      recognitionStopRequestedRef.current = true;
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch (e) {
          handleClientError(e, {
            module: "components:voice:VoiceInput",
            action: "stopSubtitleRecognition",
          });
          // 忽略停止错误
        }
        recognitionRef.current = null;
      }
    }, []);

    /** 3.4/P1-1：结束流式 STT（发 finalize，结果由 onFinal 回调处理） */
    const stopStreamingSTT = () => {
      stopRequestedRef.current = true;
      pcmCollectorRef.current?.stop();
      pcmCollectorRef.current = null;
      sttStreamRef.current?.finalize();
      // 连接保留到 onFinal 到达后关闭（避免 final 帧丢失）
    };

    /**
     * 录音结束后用已采集音频 Blob 走文件级 STT（流式失败/浏览器降级兜底）
     * 与 recorder.onstop 共用，避免流式失败时丢弃已录音频。
     */
    const transcribeRecordedBlob = async (): Promise<void> => {
      if (!onTranscribed) {
        useVoiceStore.setState({ subtitleStatus: "idle" });
        return;
      }
      const audioBlob = new Blob(audioChunksRef.current, {
        type: getRecordedBlobType(),
      });
      audioChunksRef.current = [];
      if (audioBlob.size === 0) {
        useVoiceStore.setState({ subtitleStatus: "idle" });
        return;
      }
      useVoiceStore.setState({ isProcessing: true });
      try {
        // 从设置中读取用户选择的 STT 引擎
        const sttProviderId =
          useVoiceStore.getState().settings?.config?.sttProviderId;
        const result = await voiceService.transcribe(audioBlob, {
          providerId: sttProviderId || undefined,
        });
        if (result.text && result.text.trim()) {
          onTranscribed(result.text);
          // 自动提交模式：转录完成后触发提交
          if (autoSubmit && onShouldSubmit) {
            onShouldSubmit(result.text);
          }
          useVoiceStore.setState({
            subtitleStatus: "done",
            finalText: result.text,
            interimText: "",
          });
          lastAutoTranslatedTextRef.current = result.text;
          // Issue #1781：final 文本经统一翻译接口生成译文（失败不阻断原文）
          void useVoiceStore.getState().translateSubtitle(result.text);
        } else {
          useVoiceStore.setState({ subtitleStatus: "idle" });
        }
      } catch (err) {
        logger.error("语音转录失败", err);
        useVoiceStore.setState({
          error: err instanceof Error ? err.message : t("voice.sttFailed"),
          subtitleStatus: "idle",
        });
      } finally {
        useVoiceStore.setState({ isProcessing: false });
      }
    };

    /**
     * 3.4/P1-1：启动流式 STT（字幕与最终转录统一走后端）
     * 流式不可用时降级到浏览器 SpeechRecognition（保留降级开关）。
     */
    const startStreamingSTT = async (stream: MediaStream) => {
      const generation = streamGenerationRef.current;
      // 3.4 降级开关：关闭流式时直接用浏览器 SpeechRecognition
      const useStreaming =
        useVoiceStore.getState().settings?.config?.useStreamingSTT !== false;

      if (!useStreaming) {
        startSubtitleRecognition();
        return;
      }

      try {
        const settings = useVoiceStore.getState().settings?.config;
        const rawLanguage =
          settings?.inputLanguage && settings.inputLanguage !== "auto"
            ? settings.inputLanguage
            : settings?.sttLanguage;
        const configuredLanguage =
          rawLanguage && rawLanguage !== "auto" ? rawLanguage : undefined;
        const sttStream = await createSTTStream({
          language: configuredLanguage || subtitleLang.split("-")[0],
          providerId: settings?.sttProviderId || undefined,
        });
        if (
          stopRequestedRef.current ||
          generation !== streamGenerationRef.current
        ) {
          // 连接建立期间用户已松手/已开始新会话 → 直接关闭，不启动采集
          sttStream.close();
          return;
        }
        sttStreamRef.current = sttStream;

        sttStream.onInterim((text) => {
          if (
            generation !== streamGenerationRef.current ||
            !streamingActiveRef.current
          ) {
            return;
          }
          if (text) {
            useVoiceStore.setState({
              interimText: text,
              subtitleStatus: "listening",
            });
          }
        });

        sttStream.onFinal((text) => {
          if (
            generation !== streamGenerationRef.current ||
            !streamingActiveRef.current
          ) {
            return;
          }
          streamingFinalizedRef.current = true;
          stopRequestedRef.current = true;
          // 转录完成即停采集器：后端自动 final（如静音检测）时用户未松手，
          // handleMouseUp 不会走 stopStreamingSTT，此处必须主动回收，避免 AudioContext 空转。
          // 正常路径（stopStreamingSTT 已 stop）下重复调用幂等无害。
          pcmCollectorRef.current?.stop();
          pcmCollectorRef.current = null;
          // 后端自动 final 时用户可能仍按住：主动停止 MediaRecorder/分析并释放音轨
          const recorder = mediaRecorderRef.current;
          mediaRecorderRef.current = null;
          if (recorder && recorder.state !== "inactive") {
            recorder.onstop = null;
            recorder.ondataavailable = null;
            try {
              recorder.stop();
            } catch (stopErr) {
              logger.warn("停止终态 MediaRecorder 异常", stopErr);
            }
          }
          stopAudioAnalysis();
          cleanupStream();
          audioChunksRef.current = [];
          recordingStartRef.current = null;
          setRecordingSeconds(0);
          useVoiceStore.setState({
            interimText: "",
            finalText: text,
            subtitleStatus: text ? "done" : "idle",
            isRecording: false,
            isProcessing: false,
          });
          if (text) {
            onTranscribed?.(text);
            if (autoSubmit && onShouldSubmit) {
              onShouldSubmit(text);
            }
            lastAutoTranslatedTextRef.current = text;
            // Issue #1781：流式 STT final 到达后调用统一翻译接口
            void useVoiceStore.getState().translateSubtitle(text);
          }
          // 转录完成，关闭当前连接（不误关新会话连接）
          sttStream.close();
          if (sttStreamRef.current === sttStream) {
            sttStreamRef.current = null;
          }
          streamingActiveRef.current = false;
        });

        sttStream.onError((err) => {
          if (generation !== streamGenerationRef.current) return;
          const recorderActive =
            mediaRecorderRef.current?.state === "recording";
          logger.warn(
            recorderActive
              ? "流式 STT 错误，降级到浏览器识别"
              : "流式 STT 错误，回退已录音频文件转写",
            err,
          );
          stopRequestedRef.current = true;
          sttStream.close();
          if (sttStreamRef.current === sttStream) {
            sttStreamRef.current = null;
          }
          streamingActiveRef.current = false;
          pcmCollectorRef.current?.stop();
          pcmCollectorRef.current = null;
          useVoiceStore.setState({ isProcessing: false });
          if (recorderActive) {
            startSubtitleRecognition();
            return;
          }
          if (
            !streamingFinalizedRef.current &&
            audioChunksRef.current.length > 0
          ) {
            void transcribeRecordedBlob();
            return;
          }
          useVoiceStore.setState({
            error: err.message,
            subtitleStatus: "idle",
            isRecording: false,
          });
        });

        streamingActiveRef.current = true;
        pcmCollectorRef.current = await startPcmCollector(stream, {
          onPcm: (pcm) => sttStreamRef.current?.sendPcm(pcm),
        });
        // 竞态保护：await worklet 加载期间用户已松手（stopRequestedRef 已置位）
        // → 立即回收采集器，避免 AudioContext / worklet 节点泄漏。
        // 不重置 streamingActiveRef：stopStreamingSTT 已发 finalize，
        // onFinal 仍会到达并完成 UI 收尾（done/idle）。
        if (stopRequestedRef.current && pcmCollectorRef.current) {
          pcmCollectorRef.current.stop();
          pcmCollectorRef.current = null;
        }
      } catch (err) {
        if (generation !== streamGenerationRef.current) return;
        // 流式 STT 不可用（后端未启用/连接失败/采集器初始化失败）→ 清理连接并降级
        logger.warn("流式 STT 启动失败，降级到浏览器 SpeechRecognition", err);
        streamingActiveRef.current = false;
        sttStreamRef.current?.close();
        sttStreamRef.current = null;
        pcmCollectorRef.current?.stop();
        pcmCollectorRef.current = null;
        startSubtitleRecognition();
      }
    };

    /** 暴露给父组件的录音控制方法 */
    useImperativeHandle(ref, () => ({
      start: handleMouseDown,
      stop: handleMouseUp,
    }));

    /**
     * 麦克风健康检测
     * 采集 500ms 样本计算平均能量，判断麦克风状态
     */
    const checkMicHealth = useCallback(async (): Promise<{
      ok: boolean;
      warning?: string;
    }> => {
      let stream: MediaStream | null = null;
      let audioContext: AudioContext | null = null;
      try {
        const mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: true,
        });
        stream = mediaStream;
        const ctx = new AudioContext();
        audioContext = ctx;
        const source = ctx.createMediaStreamSource(mediaStream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);

        const dataArray = new Uint8Array(analyser.frequencyBinCount);

        // 采集 500ms 样本，计算平均能量
        const samples: number[] = [];
        for (let i = 0; i < 10; i++) {
          await new Promise((r) => setTimeout(r, 50));
          analyser.getByteFrequencyData(dataArray);
          samples.push(dataArray.reduce((a, b) => a + b, 0) / dataArray.length);
        }
        const avgLevel = samples.reduce((a, b) => a + b, 0) / samples.length;

        useVoiceStore.setState({
          micStatus: {
            status:
              avgLevel >= 5 ? "ok" : avgLevel >= 1 ? "low_volume" : "muted",
            audioLevel: Math.round(avgLevel * 10),
          },
        });

        if (avgLevel < 1) {
          return {
            ok: true,
            warning: t("voice.muted"),
          };
        }
        if (avgLevel < 5) {
          return {
            ok: true,
            warning: t("voice.lowVolume"),
          };
        }
        return { ok: true };
      } catch (err) {
        if ((err as DOMException).name === "NotAllowedError") {
          useVoiceStore.setState({
            micStatus: { status: "permission_denied", audioLevel: 0 },
          });
          return { ok: false, warning: t("voice.micPermissionDenied") };
        }
        useVoiceStore.setState({
          micStatus: { status: "no_device", audioLevel: 0 },
        });
        return { ok: false, warning: t("voice.micNoDevice") };
      } finally {
        // 成功/异常路径都释放测试流音轨并关闭 AudioContext
        stream?.getTracks().forEach((track) => track.stop());
        if (audioContext) void audioContext.close();
      }
    }, [t]);

    /**
     * 开始录音
     * 先检测麦克风健康，通过后启动 MediaRecorder + 电平分析
     */
    const handleMouseDown = async () => {
      if (
        startingRef.current ||
        mediaRecorderRef.current?.state === "recording"
      ) {
        return;
      }
      setMicWarning(null);
      startingRef.current = true;
      stopBeforeStartRef.current = false;
      streamingFinalizedRef.current = false;
      streamingActiveRef.current = false;
      stopRequestedRef.current = false;
      streamGenerationRef.current++;

      try {
        // 麦克风健康检测
        const health = await checkMicHealth();
        if (stopBeforeStartRef.current) return;
        if (!health.ok) {
          setMicWarning(health.warning ?? null);
          return;
        }
        if (health.warning) {
          setMicWarning(health.warning);
        }

        const stream = await navigator.mediaDevices.getUserMedia({
          audio: true,
        });
        if (stopBeforeStartRef.current) {
          // 健康检测/取流期间用户已松手 → 立即释放轨道，避免麦克风常开
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        streamRef.current = stream;
        audioChunksRef.current = [];

        const mimeType = getSupportedMimeType();
        const recorder = mimeType
          ? new MediaRecorder(stream, { mimeType })
          : new MediaRecorder(stream);
        mediaRecorderRef.current = recorder;

        // 收集音频数据块
        recorder.ondataavailable = (event) => {
          if (event.data.size > 0) {
            audioChunksRef.current.push(event.data);
          }
        };

        recorder.onstop = async () => {
          cleanupStream();
          stopAudioAnalysis();
          useVoiceStore.setState({ audioLevel: 0, isRecording: false });
          recordingStartRef.current = null;
          setRecordingSeconds(0);

          // 流式路径已拿到 final（或仍在处理中）→ 最终转录由 onFinal 处理，不重复文件级转写
          if (streamingFinalizedRef.current || streamingActiveRef.current) {
            if (!streamingFinalizedRef.current) {
              useVoiceStore.setState({ subtitleStatus: "processing" });
            }
            return;
          }

          await transcribeRecordedBlob();
        };

        recorder.start();
        startingRef.current = false;
        recordingStartRef.current = Date.now();
        setRecordingSeconds(0);
        useVoiceStore.setState({
          isRecording: true,
          isProcessing: false,
          error: null,
          audioLevel: 0,
          subtitleStatus: "listening",
          // 新一轮录音从空字幕开始，避免覆盖层残留上一轮结果
          interimText: "",
          finalText: "",
        });
        lastAutoTranslatedTextRef.current = "";
        useVoiceStore.getState().resetSubtitleTranslation();
        if (stopBeforeStartRef.current) {
          // 启动完成前用户已松手：让 onstop 走统一清理（无流式会话，不产生假字幕）
          recorder.stop();
          return;
        }
        startAudioAnalysis(stream);
        // 3.4/P1-1：启动流式 STT（字幕与最终转录统一走后端；不可用时降级浏览器 SpeechRecognition）
        startStreamingSTT(stream);
      } catch (e) {
        logger.error("无法启动录音", e);
        startingRef.current = false;
        stopAudioAnalysis();
        const recorder = mediaRecorderRef.current;
        mediaRecorderRef.current = null;
        if (recorder && recorder.state !== "inactive") {
          // 启动失败清理：阻止 onstop 触发转写/状态更新，再停止仍活跃的 MediaRecorder
          recorder.onstop = null;
          recorder.ondataavailable = null;
          try {
            recorder.stop();
          } catch (stopErr) {
            logger.warn("停止失败的 MediaRecorder 异常", stopErr);
          }
        }
        audioChunksRef.current = [];
        cleanupStream();
        useVoiceStore.setState({ isRecording: false, isProcessing: false });
        setMicWarning(t("voice.micAccessFailed"));
      } finally {
        startingRef.current = false;
      }
    };

    /**
     * 停止录音
     */
    const handleMouseUp = async () => {
      stopBeforeStartRef.current = true;
      const recorder = mediaRecorderRef.current;
      if (!recorder || recorder.state !== "recording") {
        return;
      }
      recorder.stop();
      stopRequestedRef.current = true;

      if (streamingFinalizedRef.current) {
        useVoiceStore.setState({ isRecording: false });
        return;
      }
      useVoiceStore.setState({ isRecording: false, isProcessing: true });

      // 3.4/P1-1：流式路径 → finalize 获取最终转录；降级路径 → 停止浏览器 SpeechRecognition
      if (streamingActiveRef.current) {
        stopStreamingSTT();
      } else {
        stopSubtitleRecognition();
      }
      if (!streamingFinalizedRef.current) {
        useVoiceStore.setState({ subtitleStatus: "processing" });
      }
    };

    const pulseScale = isRecording ? 1 + (audioLevel / 100) * 0.3 : 1;
    const buttonLabel = isProcessing
      ? t("voice.speechRecognizing")
      : isRecording
        ? t("voice.releaseToSend")
        : t("voice.pushToTalk");

    return (
      <div className="relative">
        {/* 麦克风警告提示 */}
        {micWarning && !isRecording && (
          <div className="absolute bottom-full mb-2 left-1/2 -translate-x-1/2 w-max max-w-48 px-2 py-1 text-xs bg-yellow-100 dark:bg-yellow-900 text-yellow-800 dark:text-yellow-200 rounded shadow whitespace-nowrap">
            {micWarning}
          </div>
        )}
        {/* 录音时长徽章（按住说话时显示） */}
        {isRecording && (
          <span className="absolute -top-5 left-1/2 -translate-x-1/2 px-1.5 py-0.5 text-[10px] leading-none font-medium tabular-nums rounded-full bg-red-500/90 text-white shadow">
            {recordingSeconds}s
          </span>
        )}
        {/* 电平指示环（实时音量可视化） */}
        {isRecording && (
          <svg
            className="absolute -inset-1 pointer-events-none"
            viewBox="0 0 48 48"
            fill="none"
          >
            <circle
              cx="24"
              cy="24"
              r="21"
              className="text-red-500/25"
              stroke="currentColor"
              strokeWidth="3"
            />
            <circle
              cx="24"
              cy="24"
              r="21"
              className="text-red-500"
              stroke="currentColor"
              strokeWidth="3"
              strokeLinecap="round"
              strokeDasharray={2 * Math.PI * 21}
              strokeDashoffset={2 * Math.PI * 21 * (1 - audioLevel / 100)}
              transform="rotate(-90 24 24)"
              style={{ transition: "stroke-dashoffset 60ms linear" }}
            />
          </svg>
        )}
        <button
          type="button"
          onMouseDown={handleMouseDown}
          onMouseUp={handleMouseUp}
          onMouseLeave={isRecording ? handleMouseUp : undefined}
          onKeyDown={(event) => {
            if (event.repeat) return;
            if (event.key === " " || event.key === "Enter") {
              event.preventDefault();
              void handleMouseDown();
            }
          }}
          onKeyUp={(event) => {
            if (event.key === " " || event.key === "Enter") {
              event.preventDefault();
              void handleMouseUp();
            }
          }}
          onBlur={isRecording ? () => void handleMouseUp() : undefined}
          aria-label={buttonLabel}
          aria-pressed={isRecording}
          disabled={isProcessing}
          className={`relative flex items-center justify-center w-10 h-10 rounded-full transition-all duration-150 ${
            isProcessing
              ? isDark
                ? "bg-gray-700 cursor-not-allowed"
                : "bg-gray-300 cursor-not-allowed"
              : isRecording
                ? "bg-red-500 hover:bg-red-600"
                : isDark
                  ? "bg-gray-700 hover:bg-gray-600 text-gray-300"
                  : "bg-gray-200 hover:bg-gray-300 text-gray-600"
          }`}
          style={{ transform: `scale(${pulseScale})` }}
          title={buttonLabel}
        >
          {isProcessing ? (
            <svg
              className="w-5 h-5 animate-spin"
              fill="none"
              viewBox="0 0 24 24"
            >
              <circle
                className="opacity-25"
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                strokeWidth="4"
              />
              <path
                className="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
              />
            </svg>
          ) : isRecording ? (
            <svg
              className="w-5 h-5 text-white"
              fill="currentColor"
              viewBox="0 0 24 24"
            >
              <rect x="6" y="6" width="12" height="12" rx="2" />
            </svg>
          ) : (
            <svg
              className="w-5 h-5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z"
              />
            </svg>
          )}

          {isRecording && (
            <span
              className="absolute inset-0 rounded-full bg-red-500 animate-ping opacity-30"
              style={{ animationDuration: "1s" }}
            />
          )}
        </button>
      </div>
    );
  },
);

export default VoiceInputButton;
