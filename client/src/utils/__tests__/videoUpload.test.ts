/**
 * issue #2502：视频上传判定 MIME/扩展名兜底回归。
 */
import { describe, expect, it } from "vitest";
import { isVideoUploadForTranscribe } from "../videoUpload";

describe("isVideoUploadForTranscribe（issue #2502）", () => {
  it("空/octet-stream MIME 的视频按扩展名判为视频，audio MIME 仍走音频", () => {
    expect(isVideoUploadForTranscribe({ name: "clip.mp4", type: "" })).toBe(
      true,
    );
    expect(
      isVideoUploadForTranscribe({
        name: "clip.mkv",
        type: "application/octet-stream",
      }),
    ).toBe(true);
    expect(
      isVideoUploadForTranscribe({ name: "clip.mov", type: "video/quicktime" }),
    ).toBe(true);
    expect(
      isVideoUploadForTranscribe({ name: "rec.webm", type: "audio/webm" }),
    ).toBe(false);
    expect(isVideoUploadForTranscribe({ name: "a.mp3", type: "" })).toBe(false);
  });
});
