// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * vision_worker.py `extract_frames` 真机回归（2026-12-25）：
 * 本机存在 python + ffmpeg 时实际生成测试视频，验证 worker 侧帧提取
 * （含 FFmpeg 9 `-fps_mode vfr` 兼容参数）返回帧文件、frame_count 与 output_dir。
 * 缺 python/ffmpeg 自动跳过。
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const WORKER_SCRIPT = path.join(
  REPO_ROOT,
  'packages/tool-runtime/src/tool-runtime/python/vision_worker.py'
);

function findCommand(candidates: string[]): string | null {
  for (const cmd of candidates) {
    try {
      const probe = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
      if (probe.status === 0) return cmd;
    } catch {
      /* 尝试下一个命令 */
    }
  }
  return null;
}

const pythonCmd = findCommand(['python', 'python3']);
const ffmpegCmd = findCommand(['ffmpeg']);

describe('vision_worker.py · extract_frames 真机 ffmpeg', () => {
  it('生成视频并提取 2 帧（帧文件存在、frame_count 一致）', () => {
    if (!pythonCmd || !ffmpegCmd) return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vw-frames-'));
    try {
      const videoPath = path.join(tmpDir, 'sample.mp4');
      const generated = spawnSync(
        ffmpegCmd,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'testsrc=duration=2:size=160x120:rate=5',
          '-pix_fmt',
          'yuv420p',
          videoPath,
        ],
        { encoding: 'utf8' }
      );
      if (generated.status !== 0) {
        throw new Error(`生成测试视频失败: ${generated.stderr}`);
      }

      const request = JSON.stringify({
        id: 'f',
        method: 'extract_frames',
        params: { video_path: videoPath, max_frames: 2 },
      });
      const workerRun = spawnSync(pythonCmd, [WORKER_SCRIPT], {
        input: `${request}\n__SHUTDOWN__\n`,
        encoding: 'utf8',
      });
      if (workerRun.status !== 0) {
        throw new Error(`worker 运行失败: ${workerRun.stderr}`);
      }
      const lines = workerRun.stdout
        .split(/\r?\n/)
        .filter((line) => line.trim().startsWith('{'))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const response = lines.find((msg) => msg.id === 'f') as
        | {
            success: boolean;
            result?: {
              frames: string[];
              frame_count: number;
              output_dir: string;
            };
            error?: { code: string; message: string };
          }
        | undefined;
      expect(response).toBeDefined();
      expect(response?.success, JSON.stringify(response?.error)).toBe(true);
      const result = response?.result!;
      expect(result.frame_count).toBeGreaterThan(0);
      expect(result.frames.length).toBe(result.frame_count);
      for (const frame of result.frames) {
        expect(fs.existsSync(frame)).toBe(true);
        expect(fs.statSync(frame).size).toBeGreaterThan(0);
      }
      fs.rmSync(result.output_dir, { recursive: true, force: true });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
