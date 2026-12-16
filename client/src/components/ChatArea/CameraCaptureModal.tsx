/**
 * 摄像头拍照弹层（浏览器侧 getUserMedia 采集）
 *
 * 打开后申请摄像头权限并显示实时预览；点击拍照把当前帧编码为 JPEG File，
 * 通过 onCapture 交给 ChatInput 复用既有图片上传链路（handleImageFiles）。
 * 关闭或卸载时停止所有 MediaStreamTrack，避免摄像头指示灯常亮。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { handleClientError } from "@/utils/handleError";

interface CameraCaptureModalProps {
  open: boolean;
  onClose: () => void;
  onCapture: (file: File) => void;
}

type CameraStatus = "closed" | "requesting" | "ready" | "unavailable";

type CameraErrorKey =
  | "chat.cameraUnsupported"
  | "chat.cameraPermissionDenied"
  | "chat.cameraNotFound"
  | "chat.cameraBusy"
  | "chat.cameraOpenFailed"
  | "chat.cameraCaptureFailed";

/**
 * 将 getUserMedia 抛出的 DOMException 映射为可解释的错误文案键。
 * 用结构化读 name/message：部分环境下 DOMException 并非 Error 实例。
 */
function readErrorField(err: unknown, field: "name" | "message"): string {
  if (typeof err === "object" && err !== null && field in err) {
    const value = (err as Record<string, unknown>)[field];
    if (typeof value === "string") return value;
  }
  return "";
}

function mapCameraError(err: unknown): CameraErrorKey {
  const name = readErrorField(err, "name");
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "chat.cameraPermissionDenied";
  }
  if (
    name === "NotFoundError" ||
    name === "DevicesNotFoundError" ||
    name === "OverconstrainedError"
  ) {
    return "chat.cameraNotFound";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "chat.cameraBusy";
  }
  return "chat.cameraOpenFailed";
}

export default function CameraCaptureModal({
  open,
  onClose,
  onCapture,
}: CameraCaptureModalProps) {
  const { t } = useTranslation();
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  /** 递增序号：关闭/重开时令在途 getUserMedia 结果作废，避免流泄漏 */
  const requestSeqRef = useRef(0);
  const [status, setStatus] = useState<CameraStatus>("closed");
  const [errorKey, setErrorKey] = useState<CameraErrorKey | null>(null);
  const [errorDetail, setErrorDetail] = useState("");
  const [capturing, setCapturing] = useState(false);

  const stopStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  useEffect(() => {
    if (!open) {
      requestSeqRef.current += 1;
      stopStream();
      setStatus("closed");
      setErrorKey(null);
      setErrorDetail("");
      setCapturing(false);
      return;
    }

    const seq = ++requestSeqRef.current;
    setStatus("requesting");
    setErrorKey(null);
    setErrorDetail("");

    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus("unavailable");
      setErrorKey("chat.cameraUnsupported");
      return;
    }

    navigator.mediaDevices
      .getUserMedia({ video: true })
      .then((stream) => {
        if (requestSeqRef.current !== seq) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
        }
        setStatus("ready");
      })
      .catch((err: unknown) => {
        if (requestSeqRef.current !== seq) return;
        handleClientError(err, {
          module: "components:chat:CameraCapture",
          action: "openCamera",
        });
        setStatus("unavailable");
        setErrorKey(mapCameraError(err));
        setErrorDetail(readErrorField(err, "message") || String(err));
      });

    return () => {
      requestSeqRef.current += 1;
      stopStream();
    };
  }, [open, stopStream]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const handleCapture = () => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) {
      setErrorKey("chat.cameraCaptureFailed");
      return;
    }
    setCapturing(true);
    setErrorKey(null);

    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      setCapturing(false);
      setErrorKey("chat.cameraCaptureFailed");
      return;
    }
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        setCapturing(false);
        if (!blob) {
          setErrorKey("chat.cameraCaptureFailed");
          return;
        }
        const file = new File([blob], `camera-${Date.now()}.jpg`, {
          type: "image/jpeg",
          lastModified: Date.now(),
        });
        onCapture(file);
        onClose();
      },
      "image/jpeg",
      0.92,
    );
  };

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="camera-capture-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-xl border border-gray-200 bg-white p-4 shadow-xl dark:border-gray-700 dark:bg-gray-800"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <h3
            id="camera-capture-title"
            className="text-sm font-semibold text-gray-900 dark:text-gray-100"
          >
            {t("chat.cameraCaptureTitle")}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("chat.cameraClose")}
            title={t("chat.cameraClose")}
            className="rounded p-1 text-gray-400 transition-colors hover:text-gray-600 dark:hover:text-gray-200"
          >
            ✕
          </button>
        </div>

        <div className="relative aspect-video overflow-hidden rounded-lg bg-black">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className="h-full w-full object-contain"
          />
          {status === "requesting" && (
            <div className="absolute inset-0 flex items-center justify-center px-4 text-center text-xs text-gray-200">
              {t("chat.cameraRequesting")}
            </div>
          )}
        </div>

        {errorKey && (
          <p className="mt-2 text-xs text-red-500">
            {t(errorKey, { message: errorDetail })}
          </p>
        )}

        <div className="mt-3 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-3 py-1.5 text-sm text-gray-600 transition-colors hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
          >
            {t("chat.cameraClose")}
          </button>
          <button
            type="button"
            onClick={handleCapture}
            disabled={status !== "ready" || capturing}
            className="rounded-lg bg-blue-500 px-4 py-1.5 text-sm text-white transition-colors hover:bg-blue-600 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("chat.cameraCaptureAction")}
          </button>
        </div>
      </div>
    </div>
  );
}
