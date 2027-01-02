import { useState, useRef, useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import {
  voiceService,
  createSTTStream,
  type STTResult,
  type STTStreamClient,
} from "../../services/voiceService";
import { getSupportedMimeType } from "../../utils/audioMime";
import { startPcmCollector } from "../../utils/pcmCollector";
import { isVideoUploadForTranscribe } from "../../utils/videoUpload";
import { createLogger } from "@/utils/logger";
import { http as apiHttp } from "../../services/httpClient";
import { translateSubtitleText } from "../../services/translateService";

const logger = createLogger("components:sttTest");

/** 转录历史记录 */
interface HistoryItem {
  id: string;
  timestamp: number;
  providerId: string;
  language: string;
  audioName: string;
  text: string;
  confidence: number;
  result: STTResult;
  /** 字幕下载链接（仅 media/subtitle 端点返回） */
  downloadSrt?: string;
  downloadTxt?: string;
  /** Issue #1781：译文与双语字幕下载链接 */
  translatedText?: string;
  translatedSegments?: STTResult["segments"];
  targetLang?: string;
  downloadTranslatedSrt?: string;
  downloadTranslatedTxt?: string;
  downloadBilingualSrt?: string;
  downloadBilingualTxt?: string;
}

const STT_TEST_MAX_HISTORY = 50;

/**
 * STT 语音识别测试页面
 * 提供录音和文件上传两种输入方式，调用后端 STT 提供者进行语音转文字测试
 */
function STTTestPage() {
  const { t } = useTranslation();
  const [isRecording, setIsRecording] = useState(false);
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [providerId, setProviderId] = useState("local");
  const [language, setLanguage] = useState("zh-CN");
  const [keyterms, setKeyterms] = useState("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [result, setResult] = useState<STTResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [providers, setProviders] = useState<string[]>([]);
  // S3.3: 处理计时器
  const [elapsed, setElapsed] = useState(0);
  // S2.2: 转录历史记录
  const [history, setHistory] = useState<HistoryItem[]>([]);
  // S2.4: 输入模式（录音/上传）
  const [inputMode, setInputMode] = useState<"record" | "upload">("record");
  // S2.6: 麦克风设备
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  // S2.6: 麦克风设备选择
  const [selectedDeviceId, setSelectedDeviceId] = useState("");
  // S1.3: 录音电平指示
  const [level, setLevel] = useState(0);
  const [recordingTime, setRecordingTime] = useState(0);
  // S3.4: 播放速度
  const [playbackRate, setPlaybackRate] = useState(1);
  // Issue #1781: 字幕自动翻译选项与译文状态
  const [autoTranslate, setAutoTranslate] = useState(false);
  const [targetLang, setTargetLang] = useState("zh-CN");
  const [translatedText, setTranslatedText] = useState<string | null>(null);
  const [, setTranslatedSegments] = useState<STTResult["segments"]>(undefined);
  const [translatedTargetLang, setTranslatedTargetLang] = useState<string>("");
  const [translationError, setTranslationError] = useState<string | null>(null);
  const [isTranslating, setIsTranslating] = useState(false);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  // S1.3: 音频分析器
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number>(0);
  /** issue #2172：按真实时钟计算录音时长 */
  const recordingStartRef = useRef<number>(0);
  // S3.3: 处理计时器
  const elapsedTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // S2.1: 一键测试自动转录标记
  const autoTranscribeRef = useRef(false);
  // S3.4: 音频播放器 ref（用于控制播放速度）
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  // ── 流式 STT（/v1/voice/stt WS 实时识别）──
  const sttStreamRef = useRef<STTStreamClient | null>(null);
  const pcmCollectorRef = useRef<{ stop: () => void } | null>(null);
  const streamingActiveRef = useRef(false);
  const [streamingActive, setStreamingActive] = useState(false);
  const [streamInterim, setStreamInterim] = useState("");
  const [streamFinal, setStreamFinal] = useState("");
  const [streamError, setStreamError] = useState<string | null>(null);

  /**
   * 开始录音
   */
  const startRecording = useCallback(async () => {
    let stream: MediaStream | null = null;
    let audioCtx: AudioContext | null = null;
    let mediaRecorder: MediaRecorder | null = null;
    try {
      setError(null);
      setResult(null);
      recordingStartRef.current = Date.now();
      setRecordingTime(0);
      audioChunksRef.current = [];

      stream = await navigator.mediaDevices.getUserMedia({
        audio: selectedDeviceId
          ? { deviceId: { exact: selectedDeviceId } }
          : true,
      });
      streamRef.current = stream;

      // S1.3: 创建音频分析器（用于电平指示）
      audioCtx = new AudioContext();
      const source = audioCtx.createMediaStreamSource(stream);
      const analyserNode = audioCtx.createAnalyser();
      analyserNode.fftSize = 64;
      source.connect(analyserNode);
      audioContextRef.current = audioCtx;
      analyserRef.current = analyserNode;

      const dataArray = new Uint8Array(analyserNode.frequencyBinCount);
      const updateLevel = () => {
        analyserNode.getByteFrequencyData(dataArray);
        const avg =
          Array.from(dataArray).reduce((a, b) => a + b, 0) / dataArray.length;
        setLevel(avg / 255);
        setRecordingTime((Date.now() - recordingStartRef.current) / 1000);
        rafRef.current = requestAnimationFrame(updateLevel);
      };
      updateLevel();

      const mimeType = getSupportedMimeType();
      const mime = mimeType ?? "";
      const ext = mime.includes("mp4")
        ? "mp4"
        : mime.includes("ogg")
          ? "ogg"
          : "webm";
      mediaRecorder = new MediaRecorder(stream, {
        mimeType: mimeType || undefined,
      });

      mediaRecorderRef.current = mediaRecorder;

      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      const recordingStream = stream;
      mediaRecorder.onstop = () => {
        if (rafRef.current) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = 0;
        }
        const activeCtx = audioContextRef.current;
        audioContextRef.current = null;
        analyserRef.current = null;
        if (activeCtx) {
          try {
            void activeCtx.close().catch(() => {});
          } catch {
            // @ignore-catch — 停止清理阶段忽略 AudioContext.close 异常
          }
        }
        setLevel(0);
        setRecordingTime(0);
        setIsRecording(false);
        if (mediaRecorderRef.current === mediaRecorder) {
          mediaRecorderRef.current = null;
        }

        const audioBlob = new Blob(audioChunksRef.current, {
          type: mimeType || "audio/webm",
        });
        const url = URL.createObjectURL(audioBlob);
        setAudioUrl(url);
        setAudioFile(
          new File([audioBlob], "recording." + ext, {
            type: mimeType || "audio/webm",
          }),
        );

        recordingStream.getTracks().forEach((track) => track.stop());
        if (streamRef.current === recordingStream) {
          streamRef.current = null;
        }
      };

      mediaRecorder.start();
      setIsRecording(true);
    } catch (err) {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      if (mediaRecorder && mediaRecorder.state !== "inactive") {
        mediaRecorder.onstop = null;
        mediaRecorder.ondataavailable = null;
        try {
          mediaRecorder.stop();
        } catch {
          // 启动失败清理阶段忽略 stop 异常
        }
      }
      mediaRecorderRef.current = null;
      if (audioCtx) {
        try {
          void audioCtx.close().catch(() => {});
        } catch {
          // 启动失败清理阶段忽略 close 异常
        }
      }
      audioContextRef.current = null;
      analyserRef.current = null;
      if (stream) {
        try {
          stream.getTracks().forEach((track) => track.stop());
        } catch {
          // 启动失败清理阶段忽略轨道停止异常
        }
      }
      if (streamRef.current === stream) {
        streamRef.current = null;
      }
      setIsRecording(false);
      setLevel(0);
      setRecordingTime(0);
      setError(
        t("voice.micAccessError", {
          error: err instanceof Error ? err.message : t("voice.unknownError"),
        }),
      );
    }
  }, [selectedDeviceId, t]);

  /**
   * 停止录音
   */
  const stopRecording = useCallback(() => {
    // S1.3: 停止电平指示
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    const activeCtx = audioContextRef.current;
    audioContextRef.current = null;
    analyserRef.current = null;
    if (activeCtx) {
      try {
        void activeCtx.close().catch(() => {});
      } catch {
        // @ignore-catch — 停止清理阶段忽略 AudioContext.close 异常
      }
    }
    setLevel(0);
    setRecordingTime(0);
    setIsRecording(false);

    if (
      mediaRecorderRef.current &&
      mediaRecorderRef.current.state !== "inactive"
    ) {
      mediaRecorderRef.current.stop();
    }
  }, []);

  /**
   * 处理文件上传
   */
  const handleFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setError(null);
      setResult(null);
      setTranslatedText(null);
      setTranslatedSegments(undefined);
      setTranslatedTargetLang("");
      setTranslationError(null);
      setIsTranslating(false);

      const file = e.target.files?.[0];
      if (!file) return;

      setAudioFile(file);

      setAudioUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return URL.createObjectURL(file);
      });
    },
    [],
  );

  /**
   * 执行语音转录
   * 音频文件使用 /v1/voice/transcribe，视频文件使用 /v1/media/subtitle
   */
  const handleTranscribe = useCallback(async () => {
    if (!audioFile) {
      setError(t("voice.needAudio"));
      return;
    }

    setIsProcessing(true);
    setError(null);
    setResult(null);
    setTranslatedText(null);
    setTranslatedSegments(undefined);
    setTranslatedTargetLang("");
    setTranslationError(null);
    setIsTranslating(false);

    // S3.3: 启动处理计时器
    setElapsed(0);
    elapsedTimerRef.current = setInterval(() => {
      setElapsed((prev) => prev + 1);
    }, 1000);

    // 视频文件使用 media/subtitle 端点（含音频提取 + 转录 + 字幕生成）
    const isVideo = isVideoUploadForTranscribe(audioFile);

    try {
      const parsedKeyterms = keyterms
        .split(",")
        .map((k) => k.trim())
        .filter((k) => k.length > 0);

      let sttResult: STTResult;
      let downloadSrt: string | undefined;
      let downloadTxt: string | undefined;
      let translatedTextValue: string | undefined;
      let translatedSegmentsValue: STTResult["segments"] | undefined;
      let translatedLangValue = "";
      let downloadTranslatedSrt: string | undefined;
      let downloadTranslatedTxt: string | undefined;
      let downloadBilingualSrt: string | undefined;
      let downloadBilingualTxt: string | undefined;

      if (isVideo) {
        // 调用 media/subtitle 端点（自动提取音频并转录）
        const formData = new FormData();
        formData.append("media", audioFile);
        if (autoTranslate) {
          formData.append("autoTranslate", "true");
          formData.append("targetLang", targetLang);
          formData.append("bilingual", "true");
        }

        const res = await apiHttp.post<{
          text?: string;
          duration?: number;
          language?: string;
          segments?: STTResult["segments"];
          downloadSrt?: string;
          downloadTxt?: string;
          translatedText?: string;
          translatedSegments?: STTResult["segments"];
          targetLang?: string;
          downloadTranslatedSrt?: string;
          downloadTranslatedTxt?: string;
          downloadBilingualSrt?: string;
          downloadBilingualTxt?: string;
        }>("/v1/media/subtitle", formData);

        if (!res.ok) {
          throw new Error(
            res.error?.message ||
              t("voice.serverError", { status: res.error?.code }),
          );
        }

        const data = res.data ?? {};
        sttResult = {
          text: data.text ?? "",
          confidence: data.segments?.[0]?.confidence ?? 0,
          isFinal: true,
          duration: data.duration,
          language: data.language,
          segments: data.segments,
        };
        downloadSrt = data.downloadSrt;
        downloadTxt = data.downloadTxt;
        if (data.translatedText) {
          translatedTextValue = data.translatedText;
          translatedSegmentsValue = data.translatedSegments;
          translatedLangValue = data.targetLang || targetLang;
          setTranslatedText(data.translatedText);
          setTranslatedSegments(data.translatedSegments);
          setTranslatedTargetLang(translatedLangValue);
          downloadTranslatedSrt = data.downloadTranslatedSrt;
          downloadTranslatedTxt = data.downloadTranslatedTxt;
          downloadBilingualSrt = data.downloadBilingualSrt;
          downloadBilingualTxt = data.downloadBilingualTxt;
        }
      } else {
        // 音频文件使用原有 voice/transcribe 端点
        sttResult = await voiceService.transcribe(audioFile, {
          providerId: providerId || undefined,
          language: language || undefined,
          keyterms: parsedKeyterms.length > 0 ? parsedKeyterms : undefined,
        });
      }

      setResult(sttResult);

      // Issue #1781：音频路径转录完成后按开关调用统一翻译接口（失败不阻断原文）
      if (!isVideo && autoTranslate && sttResult.text?.trim()) {
        setIsTranslating(true);
        try {
          const translated = await translateSubtitleText(
            sttResult.text,
            targetLang,
            "auto",
          );
          translatedTextValue = translated.translatedText;
          translatedLangValue = targetLang;
          setTranslatedText(translated.translatedText);
          setTranslatedTargetLang(targetLang);
        } catch (trErr) {
          const reason =
            trErr instanceof Error ? trErr.message : t("voice.unknownError");
          setTranslationError(t("voice.translationFailed", { error: reason }));
        } finally {
          setIsTranslating(false);
        }
      }

      // S2.2: 添加到历史记录
      const histItem: HistoryItem = {
        id: Date.now().toString(),
        timestamp: Date.now(),
        providerId: providerId || "default",
        language: language || "auto",
        audioName: audioFile.name || t("voice.recordingFile"),
        text: sttResult.text || "",
        confidence: sttResult.confidence || 0,
        result: sttResult,
        downloadSrt,
        downloadTxt,
        translatedText: translatedTextValue,
        translatedSegments: translatedSegmentsValue,
        targetLang: translatedLangValue || undefined,
        downloadTranslatedSrt,
        downloadTranslatedTxt,
        downloadBilingualSrt,
        downloadBilingualTxt,
      };
      setHistory((prev) => [histItem, ...prev].slice(0, STT_TEST_MAX_HISTORY));
    } catch (err) {
      setError(
        t("voice.transcribeFailed", {
          error: err instanceof Error ? err.message : t("voice.unknownError"),
        }),
      );
    } finally {
      setIsProcessing(false);
      // S3.3: 停止处理计时器
      if (elapsedTimerRef.current) {
        clearInterval(elapsedTimerRef.current);
        elapsedTimerRef.current = null;
      }
    }
  }, [audioFile, providerId, language, keyterms, autoTranslate, targetLang, t]);

  /**
   * 清除当前结果
   */
  // S3.2: 清除所有状态（全面清理）
  const handleClear = useCallback(() => {
    setResult(null);
    setError(null);
    setAudioFile(null);
    setIsProcessing(false);
    setTranslatedText(null);
    setTranslatedSegments(undefined);
    setTranslatedTargetLang("");
    setTranslationError(null);
    setIsTranslating(false);

    // issue #2174：清除时同步停止流式 STT 采集与连接
    streamingActiveRef.current = false;
    setStreamingActive(false);
    pcmCollectorRef.current?.stop();
    pcmCollectorRef.current = null;
    sttStreamRef.current?.finalize();
    sttStreamRef.current = null;

    // S2.5: 关闭 WebSocket
    wsRef.current?.close();
    wsRef.current = null;

    // S3.2: 停止录音
    if (
      mediaRecorderRef.current &&
      mediaRecorderRef.current.state !== "inactive"
    ) {
      mediaRecorderRef.current.stop();
      setIsRecording(false);
    }

    // S4.2: 释放 Blob URL
    setAudioUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });

    // S1.3: 清理音频分析器
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    if (audioContextRef.current) {
      audioContextRef.current.close();
      audioContextRef.current = null;
    }
    analyserRef.current = null;
    setLevel(0);
    setRecordingTime(0);

    // S3.3: 停止计时器
    if (elapsedTimerRef.current) {
      clearInterval(elapsedTimerRef.current);
      elapsedTimerRef.current = null;
    }
    setElapsed(0);
  }, []);

  /** 停止流式识别（发 finalize，结果由 onFinal 回调处理） */
  const stopStreaming = useCallback(() => {
    streamingActiveRef.current = false;
    setStreamingActive(false);
    pcmCollectorRef.current?.stop();
    pcmCollectorRef.current = null;
    sttStreamRef.current?.finalize();
    // 连接保留到 onFinal 到达后关闭（避免 final 帧丢失）
    sttStreamRef.current = null;
  }, []);

  /**
   * 开始流式实时识别（PCM16 采集 → /v1/voice/stt WS）
   * 与文件转录互斥路径：实时推流，interim 实时字幕 + final 最终结果
   */
  const startStreaming = useCallback(async () => {
    if (streamingActiveRef.current) return;
    streamingActiveRef.current = true;
    setStreamError(null);
    setStreamFinal("");
    setStreamInterim("");
    let stream: MediaStream | null = null;
    let sttStream: STTStreamClient | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
      });
      sttStream = await createSTTStream({
        language: language.split("-")[0] || "zh",
        providerId: providerId || undefined,
      });
      sttStreamRef.current = sttStream;

      sttStream.onInterim((text) => setStreamInterim(text));
      sttStream.onFinal((text) => {
        setStreamFinal(text);
        setStreamInterim("");
      });
      sttStream.onError((err) => {
        setStreamError(err.message);
        stopStreaming();
      });

      // 复用共享 PCM16 16kHz mono 采集器（AudioWorklet 优先，ScriptProcessorNode 降级）
      pcmCollectorRef.current = await startPcmCollector(stream, {
        onPcm: (pcm) => sttStreamRef.current?.sendPcm(pcm),
        stopTracks: true,
      });

      setStreamingActive(true);
    } catch (err) {
      pcmCollectorRef.current?.stop();
      pcmCollectorRef.current = null;
      if (sttStream) {
        try {
          sttStream.close();
        } catch {
          // 流式启动失败清理阶段忽略关闭异常
        }
      }
      if (sttStreamRef.current === sttStream) {
        sttStreamRef.current = null;
      }
      if (stream) {
        try {
          stream.getTracks().forEach((track) => track.stop());
        } catch {
          // 流式启动失败清理阶段忽略轨道停止异常
        }
      }
      streamingActiveRef.current = false;
      setStreamingActive(false);
      setStreamError(
        err instanceof Error ? err.message : t("voice.streamStartFailed"),
      );
    }
  }, [language, providerId, stopStreaming, t]);

  // S1.3: 组件卸载时清理音频资源
  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      if (audioContextRef.current) {
        try {
          void audioContextRef.current.close().catch(() => {});
        } catch {
          // @ignore-catch — 卸载清理阶段忽略 AudioContext.close 异常
        }
        audioContextRef.current = null;
      }
      const recorder = mediaRecorderRef.current;
      mediaRecorderRef.current = null;
      if (recorder && recorder.state !== "inactive") {
        recorder.onstop = null;
        recorder.ondataavailable = null;
        try {
          recorder.stop();
        } catch {
          // @ignore-catch — 卸载清理阶段忽略 MediaRecorder.stop 异常
        }
      }
      if (streamRef.current) {
        try {
          streamRef.current.getTracks().forEach((track) => track.stop());
        } catch {
          // @ignore-catch — 卸载清理阶段忽略音轨停止异常
        }
        streamRef.current = null;
      }
      // 流式识别资源清理
      streamingActiveRef.current = false;
      pcmCollectorRef.current?.stop();
      pcmCollectorRef.current = null;
      sttStreamRef.current?.close();
      sttStreamRef.current = null;
      // 转录耗时计时器清理
      if (elapsedTimerRef.current) {
        clearInterval(elapsedTimerRef.current);
        elapsedTimerRef.current = null;
      }
    };
  }, []);

  // S2.2: 初始化时从 sessionStorage 恢复历史记录
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem("stt_history");
      if (saved) {
        const parsed = JSON.parse(saved) as HistoryItem[];
        setHistory(parsed.slice(0, STT_TEST_MAX_HISTORY));
      }
    } catch {
      // @ignore-catch — sessionStorage 历史数据损坏时忽略并按空历史处理
    }
  }, []);

  // S2.2: 历史记录变更时持久化到 sessionStorage
  useEffect(() => {
    if (history.length === 0) return;
    try {
      sessionStorage.setItem("stt_history", JSON.stringify(history));
    } catch {
      logger.warn("STT 历史记录存储失败，超出 sessionStorage 上限");
    }
  }, [history]);

  // S2.1: 一键测试 — 录音完成后自动触发转录
  useEffect(() => {
    if (autoTranscribeRef.current && audioFile) {
      autoTranscribeRef.current = false;
      handleTranscribe();
    }
  }, [audioFile]); // eslint-disable-line react-hooks/exhaustive-deps

  // S2.6: 页面加载时枚举麦克风设备
  useEffect(() => {
    navigator.mediaDevices
      .enumerateDevices()
      .then((devs) => setDevices(devs.filter((d) => d.kind === "audioinput")))
      .catch(() => {});
  }, []);

  // S1.1: 页面加载时拉取可用提供者列表
  useEffect(() => {
    voiceService
      .getProviders()
      .then((list) => setProviders(list.map((p) => p)))
      .catch(() => setProviders(["local", "sensevoice", "cloud", "stream"]));
  }, []);

  // S3.4: 同步播放速度到 audio 元素
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate, audioUrl]);

  const inputClass = `w-full px-3 py-2 text-sm rounded-lg border bg-white border-gray-300 text-gray-700 placeholder-gray-400 dark:bg-gray-800 dark:border-gray-600 dark:text-gray-300 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-blue-500`;

  const labelClass = `block text-sm font-medium mb-1 text-gray-700 dark:text-gray-300`;

  return (
    <div className={`flex-1 overflow-y-auto bg-gray-50 dark:bg-gray-900`}>
      <div className="max-w-4xl mx-auto p-6">
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1
              className={`text-2xl font-bold text-gray-900 dark:text-gray-100`}
            >
              {t("voice.sttTestTitle")}
            </h1>
            <p className={`mt-1 text-sm text-gray-500 dark:text-gray-400`}>
              {t("voice.sttTestDesc")}
            </p>
          </div>
        </div>

        {/* S2.1: 一键测试工具栏 */}
        <div className="flex flex-wrap items-center gap-2 mb-4 p-3 rounded-lg bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700">
          <span className="text-xs font-medium text-gray-500 dark:text-gray-400 mr-1">
            {t("voice.quickActions")}
          </span>
          <button
            onClick={() => {
              if (!isRecording) startRecording();
            }}
            className="px-3 py-1.5 text-xs rounded-md bg-blue-500 hover:bg-blue-600 text-white transition-colors"
          >
            {t("voice.recordAndTranscribe")}
          </button>
          <button
            onClick={() => {
              if (audioFile) handleTranscribe();
              else setError(t("voice.needAudioFile"));
            }}
            disabled={!audioFile}
            className={`px-3 py-1.5 text-xs rounded-md transition-colors ${
              audioFile
                ? "bg-green-500 hover:bg-green-600 text-white"
                : "bg-gray-300 text-gray-500 cursor-not-allowed dark:bg-gray-600 dark:text-gray-400"
            }`}
          >
            {t("voice.transcribeCurrentFile")}
          </button>
          <button
            onClick={handleClear}
            className="px-3 py-1.5 text-xs rounded-md bg-gray-100 hover:bg-gray-200 text-gray-700 border border-gray-300 dark:bg-gray-700 dark:hover:bg-gray-600 dark:text-gray-300 dark:border-gray-600 transition-colors"
          >
            {t("voice.clear")}
          </button>
        </div>

        {error && (
          <div
            className={`mb-4 p-3 rounded-lg text-sm bg-red-50 text-red-600 border border-red-200 dark:bg-red-900/30 dark:text-red-400 dark:border dark:border-red-800`}
          >
            {error}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 space-y-6">
            <div
              className={`rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800 p-5`}
            >
              <h2
                className={`text-lg font-semibold mb-4 text-gray-800 dark:text-gray-200`}
              >
                {t("voice.audioInput")}
              </h2>
              {/* S2.4: 输入模式切换 */}
              <div className="flex mb-4 border-b border-gray-200 dark:border-gray-700">
                <button
                  className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
                    inputMode === "record"
                      ? "border-blue-500 text-blue-600 dark:text-blue-400 dark:border-blue-400"
                      : "border-transparent text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-300"
                  }`}
                  onClick={() => setInputMode("record")}
                >
                  {t("voice.recordInput")}
                </button>
                <button
                  className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
                    inputMode === "upload"
                      ? "border-blue-500 text-blue-600 dark:text-blue-400 dark:border-blue-400"
                      : "border-transparent text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-300"
                  }`}
                  onClick={() => setInputMode("upload")}
                >
                  {t("voice.uploadFile")}
                </button>
              </div>
              {/* S2.6: 麦克风设备选择 */}
              {devices.length > 0 && inputMode === "record" && (
                <div className="mb-4">
                  <label className="text-xs text-gray-500 dark:text-gray-400 block mb-1">
                    {t("voice.micDevice")}
                  </label>
                  <select
                    value={selectedDeviceId}
                    onChange={(e) => setSelectedDeviceId(e.target.value)}
                    className="w-full px-3 py-1.5 text-xs rounded-lg border bg-white border-gray-300 text-gray-700 dark:bg-gray-800 dark:border-gray-600 dark:text-gray-300 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  >
                    <option value="">{t("voice.defaultDevice")}</option>
                    {devices.map((d) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label ||
                          t("voice.micName", { id: d.deviceId.slice(0, 8) })}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {/* S1.3: 录音电平指示器 */}
              {isRecording && (
                <div className="mb-4">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs text-gray-500 dark:text-gray-400">
                      {t("voice.recordingLevel")}
                    </span>
                    <span className="text-xs text-gray-500 dark:text-gray-400">
                      {recordingTime.toFixed(1)}s
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-gray-200 dark:bg-gray-700 overflow-hidden">
                    <div
                      className="h-full rounded-full transition-all duration-100"
                      style={{
                        width: `${Math.min(level * 100, 100)}%`,
                        background:
                          level > 0.7
                            ? "linear-gradient(90deg, var(--color-success-strong), var(--color-warning-strong), var(--color-error))"
                            : "linear-gradient(90deg, var(--color-success-strong), var(--color-warning-strong))",
                      }}
                    />
                  </div>
                  <div className="flex justify-between mt-1">
                    <span className="text-xs text-gray-400 dark:text-gray-500">
                      {t("voice.levelMin")}
                    </span>
                    <span className="text-xs text-gray-400 dark:text-gray-500">
                      {t("voice.levelMax")}
                    </span>
                  </div>
                </div>
              )}
              {/* S3.1: 拖拽上传区域 — 包裹按钮组 */}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const file = e.dataTransfer.files?.[0];
                  if (
                    file &&
                    (file.type.startsWith("audio/") ||
                      file.type.startsWith("video/"))
                  ) {
                    setAudioFile(file);
                    setAudioUrl((prev) => {
                      if (prev) URL.revokeObjectURL(prev);
                      return URL.createObjectURL(file);
                    });
                  }
                }}
                className={`rounded-lg border-2 border-dashed p-1 transition-colors ${
                  !isRecording && !audioFile
                    ? "border-blue-300 bg-blue-50/50 dark:border-blue-700 dark:bg-blue-900/10"
                    : "border-transparent"
                }`}
              >
                <div className="flex items-center gap-4 mb-4">
                  <button
                    onClick={isRecording ? stopRecording : startRecording}
                    className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                      isRecording
                        ? "bg-red-600 hover:bg-red-700 text-white"
                        : "bg-blue-500 hover:bg-blue-600 text-white dark:bg-blue-600 dark:hover:bg-blue-700 dark:text-white"
                    }`}
                  >
                    <svg
                      className="w-4 h-4"
                      fill="currentColor"
                      viewBox="0 0 24 24"
                    >
                      {isRecording ? (
                        <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" />
                      ) : (
                        <path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm-1-9c0-.55.45-1 1-1s1 .45 1 1v6c0 .55-.45 1-1 1s-1-.45-1-1V5zm6 6c0 2.76-2.24 5-5 5s-5-2.24-5-5H5c0 3.53 2.61 6.43 6 6.92V21h2v-3.08c3.39-.49 6-3.39 6-6.92h-2z" />
                      )}
                    </svg>
                    {isRecording
                      ? t("voice.stopRecording")
                      : t("voice.startRecording")}
                  </button>

                  <span className={`text-sm text-gray-500 dark:text-gray-400`}>
                    {t("voice.or")}
                  </span>

                  <label
                    className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium cursor-pointer transition-colors bg-gray-100 hover:bg-gray-200 text-gray-700 border border-gray-300 dark:bg-gray-700 dark:hover:bg-gray-600 dark:text-gray-300 dark:border dark:border-gray-600`}
                  >
                    <svg
                      className="w-4 h-4"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12"
                      />
                    </svg>
                    {t("voice.selectMediaFile")}
                    <input
                      type="file"
                      accept="audio/*,video/*"
                      onChange={handleFileChange}
                      className="hidden"
                    />
                  </label>
                </div>

                {audioUrl && (
                  <div
                    className={`p-3 rounded-lg bg-gray-100 dark:bg-gray-700/50`}
                  >
                    <p
                      className={`text-xs mb-2 text-gray-500 dark:text-gray-400`}
                    >
                      {t("voice.selectedFilePrefix")}
                      {audioFile?.name || t("voice.recordingFile")} (
                      {audioFile?.size ? (audioFile.size / 1024).toFixed(1) : 0}{" "}
                      KB)
                    </p>
                    <audio
                      ref={audioRef}
                      src={audioUrl}
                      controls
                      className="w-full h-8"
                    />
                    {/* S3.4: 播放速度控制 */}
                    <div className="flex items-center gap-2 mt-2">
                      <span className="text-xs text-gray-500 dark:text-gray-400">
                        {t("voice.playbackSpeed")}
                      </span>
                      {[0.5, 0.75, 1, 1.25, 1.5, 2].map((speed) => (
                        <button
                          key={speed}
                          onClick={() => setPlaybackRate(speed)}
                          className={`px-2 py-0.5 text-xs rounded transition-colors ${
                            playbackRate === speed
                              ? "bg-blue-500 text-white"
                              : "bg-gray-200 text-gray-600 hover:bg-gray-300 dark:bg-gray-600 dark:text-gray-300 dark:hover:bg-gray-500"
                          }`}
                        >
                          {speed}x
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>{" "}
              {/* S3.1: drag-drop wrap end */}
            </div>

            <div
              className={`rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800 p-5`}
            >
              <h2
                className={`text-lg font-semibold mb-4 text-gray-800 dark:text-gray-200`}
              >
                {t("voice.transcribeOptions")}
              </h2>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className={labelClass}>{t("voice.providerId")}</label>
                  <select
                    value={providerId}
                    onChange={(e) => setProviderId(e.target.value)}
                    className={inputClass}
                  >
                    {providers.map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className={labelClass}>
                    {t("voice.languageCode")}
                  </label>
                  <input
                    type="text"
                    value={language}
                    onChange={(e) => setLanguage(e.target.value)}
                    list="languages"
                    placeholder="zh-CN, en-US"
                    className={inputClass}
                  />
                </div>
              </div>

              {/* Issue #1781：字幕自动翻译选项 */}
              <div className="mt-4 flex flex-wrap items-end gap-4">
                <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                  <input
                    type="checkbox"
                    checked={autoTranslate}
                    onChange={(e) => setAutoTranslate(e.target.checked)}
                    className="rounded border-gray-300 dark:border-gray-600"
                  />
                  {t("voice.autoTranslateSubtitles")}
                </label>
                <div>
                  <label htmlFor="stt-target-lang" className={labelClass}>
                    {t("voice.targetLanguage")}
                  </label>
                  <select
                    id="stt-target-lang"
                    value={targetLang}
                    onChange={(e) => setTargetLang(e.target.value)}
                    disabled={!autoTranslate}
                    className={inputClass}
                  >
                    <option value="zh-CN">{t("settings.langChinese")}</option>
                    <option value="en-US">{t("settings.langEnglish")}</option>
                    <option value="ja-JP">{t("settings.langJapanese")}</option>
                    <option value="ko-KR">{t("settings.langKorean")}</option>
                  </select>
                </div>
              </div>

              <div className="mt-4">
                <label className={labelClass}>{t("voice.keytermsLabel")}</label>
                <input
                  type="text"
                  value={keyterms}
                  onChange={(e) => setKeyterms(e.target.value)}
                  placeholder={t("voice.keytermsPlaceholder")}
                  className={inputClass}
                />
              </div>

              <div className="flex items-center gap-3 mt-4">
                <button
                  onClick={handleTranscribe}
                  disabled={!audioFile || isProcessing}
                  className={`flex items-center gap-2 px-5 py-2 rounded-lg text-sm font-medium transition-colors ${
                    !audioFile || isProcessing
                      ? "bg-gray-400 cursor-not-allowed text-gray-200"
                      : "bg-green-500 hover:bg-green-600 text-white dark:bg-green-600 dark:hover:bg-green-700 dark:text-white"
                  }`}
                >
                  {isProcessing ? (
                    <>
                      <svg
                        className="animate-spin w-4 h-4"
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
                      {t("voice.transcribing", { seconds: elapsed })}
                    </>
                  ) : (
                    <>
                      <svg
                        className="w-4 h-4"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M5 13l4 4L19 7"
                        />
                      </svg>
                      {t("voice.runTranscribe")}
                    </>
                  )}
                </button>

                <button
                  onClick={handleClear}
                  className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors bg-gray-100 hover:bg-gray-200 text-gray-700 border border-gray-300 dark:bg-gray-700 dark:hover:bg-gray-600 dark:text-gray-300 dark:border dark:border-gray-600`}
                >
                  {t("voice.clear")}
                </button>
              </div>
            </div>

            {/* S3.5: 流式实时识别（/v1/voice/stt WS） */}
            <div
              className={`rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800 p-5`}
            >
              <div className="flex items-center justify-between mb-2">
                <h2
                  className={`text-lg font-semibold text-gray-800 dark:text-gray-200`}
                >
                  {t("voice.streamingTitle")}
                </h2>
                <span
                  className={`text-xs px-2 py-0.5 rounded-full ${
                    streamingActive
                      ? "bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400"
                      : "bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-400"
                  }`}
                >
                  {streamingActive
                    ? t("voice.recognizing")
                    : t("common.stopped")}
                </span>
              </div>
              <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">
                {t("voice.streamingDesc")}
              </p>

              <div className="flex items-center gap-3 mb-3">
                <button
                  onClick={streamingActive ? stopStreaming : startStreaming}
                  disabled={isProcessing}
                  className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                    streamingActive
                      ? "bg-red-600 hover:bg-red-700 text-white"
                      : "bg-indigo-500 hover:bg-indigo-600 text-white"
                  } disabled:opacity-50`}
                >
                  {streamingActive
                    ? t("voice.stopStreaming")
                    : t("voice.startStreaming")}
                </button>
                <span className="text-xs text-gray-500 dark:text-gray-400">
                  {t("voice.streamInfo", {
                    language,
                    provider: providerId || t("voice.default"),
                  })}
                </span>
              </div>

              {streamError && (
                <div className="mb-3 p-3 rounded-lg text-sm bg-red-50 text-red-600 border border-red-200 dark:bg-red-900/30 dark:text-red-400 dark:border-red-800">
                  {streamError}
                </div>
              )}

              {streamingActive && (
                <div className="p-3 rounded-lg text-sm min-h-12 bg-gray-50 dark:bg-gray-700/50">
                  <span className="text-xs text-gray-400 dark:text-gray-500 mr-2">
                    {t("voice.interimCaption")}
                  </span>
                  {streamInterim || (
                    <span className="text-gray-400 dark:text-gray-500">
                      {t("voice.listeningNow")}
                    </span>
                  )}
                </div>
              )}

              {streamFinal && (
                <div
                  className={`mt-3 p-3 rounded-lg text-sm bg-green-50 text-gray-900 dark:bg-green-900/20 dark:text-gray-100`}
                >
                  <span className="text-xs font-medium text-green-600 dark:text-green-400 mr-2">
                    {t("voice.finalResult")}
                  </span>
                  {streamFinal}
                </div>
              )}
            </div>

            {result && (
              <div
                className={`rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800 p-5`}
              >
                <h2
                  className={`text-lg font-semibold mb-4 text-gray-800 dark:text-gray-200`}
                >
                  {t("voice.transcribeResult")}
                </h2>

                <div
                  className={`p-4 rounded-lg mb-4 text-base leading-relaxed bg-blue-50 text-gray-900 dark:bg-gray-700/50 dark:text-gray-100`}
                >
                  {result.text || (
                    <div>
                      <p className={"text-gray-400 dark:text-gray-500"}>
                        {t("voice.noResult")}
                      </p>
                      {result.status && (
                        <p
                          className={`mt-2 text-xs text-yellow-600 dark:text-yellow-400`}
                        >
                          {result.status}
                        </p>
                      )}
                    </div>
                  )}
                </div>

                {/* Issue #1781：译文行 / 翻译中 / 可恢复错误 */}
                {isTranslating && (
                  <div className="mb-3 text-sm text-blue-600 dark:text-blue-400">
                    {t("voice.translating")}
                  </div>
                )}
                {translationError && (
                  <div
                    role="alert"
                    className="mb-3 p-3 rounded-lg text-sm bg-red-50 text-red-600 border border-red-200 dark:bg-red-900/30 dark:text-red-400 dark:border-red-800"
                  >
                    {translationError}
                  </div>
                )}
                {translatedText && (
                  <div className="mb-4 p-4 rounded-lg text-base leading-relaxed bg-green-50 text-gray-900 dark:bg-green-900/20 dark:text-gray-100">
                    <div className="text-xs font-medium text-green-600 dark:text-green-400 mb-1">
                      {t("voice.subtitleTranslationTarget", {
                        lang: translatedTargetLang || targetLang,
                      })}
                    </div>
                    {translatedText}
                  </div>
                )}

                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  <div
                    className={`p-3 rounded-lg bg-gray-100 dark:bg-gray-700/50`}
                  >
                    <p className={`text-xs text-gray-500 dark:text-gray-400`}>
                      {t("voice.confidence")}
                    </p>
                    <p
                      className={`text-lg font-semibold text-gray-900 dark:text-gray-100`}
                    >
                      {result.confidence
                        ? (result.confidence * 100).toFixed(1) + "%"
                        : "--"}
                    </p>
                  </div>

                  <div
                    className={`p-3 rounded-lg bg-gray-100 dark:bg-gray-700/50`}
                  >
                    <p className={`text-xs text-gray-500 dark:text-gray-400`}>
                      {t("voice.processingTime")}
                    </p>
                    <p
                      className={`text-lg font-semibold text-gray-900 dark:text-gray-100`}
                    >
                      {result.timing ? result.timing.elapsed + " ms" : "--"}
                    </p>
                  </div>

                  <div
                    className={`p-3 rounded-lg bg-gray-100 dark:bg-gray-700/50`}
                  >
                    <p className={`text-xs text-gray-500 dark:text-gray-400`}>
                      {t("voice.audioDuration")}
                    </p>
                    <p
                      className={`text-lg font-semibold text-gray-900 dark:text-gray-100`}
                    >
                      {result.duration
                        ? result.duration.toFixed(1) + "s"
                        : "--"}
                    </p>
                  </div>

                  <div
                    className={`p-3 rounded-lg bg-gray-100 dark:bg-gray-700/50`}
                  >
                    <p className={`text-xs text-gray-500 dark:text-gray-400`}>
                      {t("voice.detectedLanguage")}
                    </p>
                    <p
                      className={`text-lg font-semibold text-gray-900 dark:text-gray-100`}
                    >
                      {result.language || "--"}
                    </p>
                  </div>
                </div>

                {/* 字幕下载按钮（视频文件转录后显示） */}
                {history.length > 0 && history[0].downloadSrt && (
                  <div className="flex flex-wrap items-center gap-3 mt-3">
                    <a
                      href={history[0].downloadSrt}
                      download
                      className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors bg-blue-500 hover:bg-blue-600 text-white`}
                    >
                      <svg
                        className="w-4 h-4"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
                        />
                      </svg>
                      {t("voice.downloadSrt")}
                    </a>
                    {history[0].downloadTxt && (
                      <a
                        href={history[0].downloadTxt}
                        download
                        className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors bg-gray-500 hover:bg-gray-600 text-white`}
                      >
                        {t("voice.downloadTxt")}
                      </a>
                    )}
                    {history[0].downloadTranslatedSrt && (
                      <a
                        href={history[0].downloadTranslatedSrt}
                        download
                        className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors bg-green-600 hover:bg-green-700 text-white`}
                      >
                        {t("voice.downloadTranslatedSrt")}
                      </a>
                    )}
                    {history[0].downloadTranslatedTxt && (
                      <a
                        href={history[0].downloadTranslatedTxt}
                        download
                        className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors bg-green-500 hover:bg-green-600 text-white`}
                      >
                        {t("voice.downloadTranslatedTxt")}
                      </a>
                    )}
                    {history[0].downloadBilingualSrt && (
                      <a
                        href={history[0].downloadBilingualSrt}
                        download
                        className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors bg-purple-600 hover:bg-purple-700 text-white`}
                      >
                        {t("voice.downloadBilingualSrt")}
                      </a>
                    )}
                    {history[0].downloadBilingualTxt && (
                      <a
                        href={history[0].downloadBilingualTxt}
                        download
                        className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors bg-purple-500 hover:bg-purple-600 text-white`}
                      >
                        {t("voice.downloadBilingualTxt")}
                      </a>
                    )}
                  </div>
                )}

                {result.provider && typeof result.provider !== "string" && (
                  <div
                    className={`mt-3 p-3 rounded-lg bg-gray-100 dark:bg-gray-700/50`}
                  >
                    <p className={`text-xs text-gray-500 dark:text-gray-400`}>
                      {t("voice.providerLabel")}
                    </p>
                    <p
                      className={`text-sm font-medium text-gray-800 dark:text-gray-200`}
                    >
                      {result.provider.name} ({result.provider.id}) —{" "}
                      {result.provider.type}
                    </p>
                  </div>
                )}

                <details className="mt-3">
                  <summary
                    className={`text-xs cursor-pointer text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-300`}
                  >
                    {t("voice.viewRawJson")}
                  </summary>
                  <pre
                    className={`mt-2 p-3 rounded-lg text-xs overflow-auto max-h-60 bg-gray-100 text-gray-700 dark:bg-gray-900 dark:text-gray-300`}
                  >
                    {JSON.stringify(result, null, 2)}
                  </pre>
                </details>
              </div>
            )}
          </div>

          <div className="space-y-6">
            {/* S2.2: 转录历史记录 */}
            <div className="rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800 p-5">
              <div className="flex items-center justify-between mb-3">
                <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-200">
                  {t("voice.historyTitle")}
                </h2>
                {history.length > 0 && (
                  <button
                    onClick={() => setHistory([])}
                    className="text-xs text-gray-500 hover:text-red-500 dark:text-gray-400 dark:hover:text-red-400 transition-colors"
                  >
                    {t("voice.clearAll")}
                  </button>
                )}
              </div>

              {history.length === 0 ? (
                <p className="text-sm text-gray-400 dark:text-gray-500 text-center py-4">
                  {t("voice.noHistory")}
                </p>
              ) : (
                <div className="space-y-2 max-h-96 overflow-y-auto">
                  {history.map((item) => (
                    <div
                      key={item.id}
                      className="p-2.5 rounded-lg bg-gray-50 dark:bg-gray-700/50 cursor-pointer hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
                      onClick={() => {
                        setResult(item.result);
                        setTranslatedText(item.translatedText ?? null);
                        setTranslatedSegments(item.translatedSegments);
                        setTranslatedTargetLang(item.targetLang ?? "");
                        setTranslationError(null);
                        setIsTranslating(false);
                      }}
                    >
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-xs font-medium text-gray-700 dark:text-gray-300 truncate max-w-[140px]">
                          {item.audioName}
                        </span>
                        <span className="text-xs text-gray-400 dark:text-gray-500">
                          {new Date(item.timestamp).toLocaleTimeString()}
                        </span>
                      </div>
                      <p className="text-xs text-gray-500 dark:text-gray-400 line-clamp-2">
                        {item.text || t("voice.noResult")}
                      </p>
                      <div className="flex items-center gap-2 mt-1">
                        <span className="text-xs text-gray-400 dark:text-gray-500">
                          {item.providerId}
                        </span>
                        {item.confidence > 0 && (
                          <span className="text-xs text-gray-400 dark:text-gray-500">
                            {(item.confidence * 100).toFixed(0)}%
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default STTTestPage;
