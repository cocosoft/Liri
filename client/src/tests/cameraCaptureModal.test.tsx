// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * CameraCaptureModal：浏览器侧摄像头采集 UI 契约。
 *
 * 锁定：getUserMedia({ video: true }) 调用、拍照生成 JPEG File 并回调、
 * 关闭/卸载停止所有 track、权限拒绝/无设备/不支持环境的可解释文案。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import CameraCaptureModal from "../components/ChatArea/CameraCaptureModal";
import zh from "../i18n/locales/zh";

function makeStream() {
  const stop = vi.fn();
  const stream = {
    getTracks: () => [{ stop }],
  } as unknown as MediaStream;
  return { stream, stop };
}

function setMediaDevices(value: unknown) {
  Object.defineProperty(navigator, "mediaDevices", {
    value,
    configurable: true,
  });
}

const originalMediaDevices = Object.getOwnPropertyDescriptor(
  navigator,
  "mediaDevices",
);

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
    cb(new Blob(["jpeg-bytes"], { type: "image/jpeg" }));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalMediaDevices) {
    Object.defineProperty(navigator, "mediaDevices", originalMediaDevices);
  } else {
    setMediaDevices(undefined);
  }
});

describe("CameraCaptureModal", () => {
  it("打开时申请摄像头，拍照生成 JPEG File 并回调，关闭后停止 track", async () => {
    const { stream, stop } = makeStream();
    const getUserMedia = vi.fn().mockResolvedValue(stream);
    setMediaDevices({ getUserMedia });
    const onCapture = vi.fn();
    const onClose = vi.fn();

    const { rerender } = render(
      <CameraCaptureModal open onClose={onClose} onCapture={onCapture} />,
    );

    expect(getUserMedia).toHaveBeenCalledWith({ video: true });

    const captureBtn = screen.getByRole("button", {
      name: zh.chat.cameraCaptureAction,
    }) as HTMLButtonElement;
    await waitFor(() => expect(captureBtn.disabled).toBe(false));

    const video = document.querySelector("video") as HTMLVideoElement;
    Object.defineProperty(video, "videoWidth", { value: 640 });
    Object.defineProperty(video, "videoHeight", { value: 480 });

    fireEvent.click(captureBtn);

    expect(onCapture).toHaveBeenCalledTimes(1);
    const file = onCapture.mock.calls[0][0] as File;
    expect(file.type).toBe("image/jpeg");
    expect(file.name).toMatch(/^camera-\d+\.jpg$/);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();

    rerender(
      <CameraCaptureModal
        open={false}
        onClose={onClose}
        onCapture={onCapture}
      />,
    );
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("权限被拒绝时展示可解释文案且禁用拍照", async () => {
    const getUserMedia = vi
      .fn()
      .mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    setMediaDevices({ getUserMedia });

    render(<CameraCaptureModal open onClose={vi.fn()} onCapture={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText(zh.chat.cameraPermissionDenied)).toBeTruthy();
    });
    const captureBtn = screen.getByRole("button", {
      name: zh.chat.cameraCaptureAction,
    }) as HTMLButtonElement;
    expect(captureBtn.disabled).toBe(true);
  });

  it("未找到摄像头设备时展示对应文案", async () => {
    const getUserMedia = vi
      .fn()
      .mockRejectedValue(new DOMException("not found", "NotFoundError"));
    setMediaDevices({ getUserMedia });

    render(<CameraCaptureModal open onClose={vi.fn()} onCapture={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText(zh.chat.cameraNotFound)).toBeTruthy();
    });
  });

  it("环境不支持 mediaDevices 时展示不支持文案，不抛异常", async () => {
    setMediaDevices(undefined);

    render(<CameraCaptureModal open onClose={vi.fn()} onCapture={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText(zh.chat.cameraUnsupported)).toBeTruthy();
    });
    const captureBtn = screen.getByRole("button", {
      name: zh.chat.cameraCaptureAction,
    }) as HTMLButtonElement;
    expect(captureBtn.disabled).toBe(true);
  });

  it("打开期间按 Escape 关闭，且关闭后不再渲染弹层", async () => {
    const { stream } = makeStream();
    setMediaDevices({ getUserMedia: vi.fn().mockResolvedValue(stream) });
    const onClose = vi.fn();

    const { rerender } = render(
      <CameraCaptureModal open onClose={onClose} onCapture={vi.fn()} />,
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <CameraCaptureModal open={false} onClose={onClose} onCapture={vi.fn()} />,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
