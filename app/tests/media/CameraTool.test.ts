/**
 * CameraTool 单元测试（2026-12-16，P0）
 *
 * 使用注入的 runFfmpeg 假实现覆盖：设备枚举解析、拍照、白名单校验、录像时长上限、
 * 无 ffmpeg/无设备失败归因与审计元数据；不依赖本机真实摄像头或 ffmpeg。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CameraTool } from '@openliri/tool-media/CameraTool/CameraTool';
import type { CameraExecResult } from '@openliri/tool-media/CameraTool/CameraTool';
import { parseDshowDevices } from '@openliri/infra/media/dshowDevices';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';

const LIST_OUTPUT = `
[dshow @ 000] "Integrated Camera" (video)
[dshow @ 000]   Alternative name "@device_pnp_\\\\?\\usb#vid_0000"
[dshow @ 000] "Microphone (Realtek(R) Audio)" (audio)
`;

describe('parseDshowDevices', () => {
  it('解析视频/音频设备并去重', () => {
    const devices = parseDshowDevices(
      LIST_OUTPUT + '\n"Integrated Camera" (视频)'
    );
    expect(devices).toEqual([
      { name: 'Integrated Camera', kind: 'video' },
      { name: 'Microphone (Realtek(R) Audio)', kind: 'audio' },
    ]);
  });
});

describe('CameraTool', () => {
  let dir: string;
  let calls: string[][];

  const makeTool = (
    runner: (args: string[]) => Promise<CameraExecResult>
  ): CameraTool =>
    new CameraTool({
      platform: 'win32',
      outputDir: dir,
      now: () => 1700000000000,
      runFfmpeg: async (args) => {
        calls.push(args);
        return await runner(args);
      },
    });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'liri-camera-'));
    calls = [];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('list 返回枚举到的视频设备', async () => {
    const tool = makeTool(async () => ({
      ok: false,
      stdout: '',
      stderr: LIST_OUTPUT,
    }));
    const r = await tool.execute({ action: 'list' });
    expect(r.status).toBe('success');
    expect(r.data).toMatchObject({
      action: 'list',
      devices: [{ name: 'Integrated Camera', kind: 'video' }],
    });
  });

  it('list 缺少 ffmpeg 时明确失败', async () => {
    const tool = makeTool(async () => ({
      ok: false,
      stdout: '',
      stderr: '',
      code: 'ENOENT',
    }));
    const r = await tool.execute({ action: 'list' });
    expect(r.status).toBe('failure');
    expect(r.error).toContain('ffmpeg');
  });

  it('snapshot 生成文件并记录审计元数据', async () => {
    const outPath = join(dir, 'shot.jpg');
    const tool = makeTool(async (args) => {
      if (args.includes('-list_devices')) {
        return { ok: false, stdout: '', stderr: LIST_OUTPUT };
      }
      writeFileSync(args[args.length - 1]!, 'jpeg-bytes');
      return { ok: true, stdout: '', stderr: '' };
    });
    const r = await tool.execute({
      action: 'snapshot',
      device: 'Integrated Camera',
      output: outPath,
    });
    expect(r.status).toBe('success');
    expect(existsSync(outPath)).toBe(true);
    expect(r.data).toMatchObject({
      action: 'snapshot',
      file: outPath,
      device: 'Integrated Camera',
    });
    expect(r.metadata).toMatchObject({
      tool: 'camera',
      action: 'snapshot',
      device: 'Integrated Camera',
      outputPath: outPath,
    });
    const captureArgs = calls.find((a) => !a.includes('-list_devices'));
    expect(captureArgs).toContain('video=Integrated Camera');
    expect(captureArgs).toContain('-frames:v');
  });

  it('device 不在白名单或含非法字符 ⇒ 失败且不调用采集', async () => {
    const tool = makeTool(async () => ({
      ok: false,
      stdout: '',
      stderr: LIST_OUTPUT,
    }));
    const bad = await tool.execute({
      action: 'snapshot',
      device: 'evil"; rm -rf /',
    });
    expect(bad.status).toBe('failure');
    expect(bad.error).toContain('非法字符');

    const notFound = await tool.execute({
      action: 'snapshot',
      device: 'Unknown Camera',
    });
    expect(notFound.status).toBe('failure');
    expect(notFound.error).toContain('不在可用列表');
    expect(calls.some((a) => !a.includes('-list_devices'))).toBe(false);
  });

  it('record 超过 60 秒 ⇒ 校验失败', async () => {
    const tool = makeTool(async () => ({
      ok: false,
      stdout: '',
      stderr: LIST_OUTPUT,
    }));
    const r = await tool.execute({
      action: 'record',
      device: 'Integrated Camera',
      durationSecs: 61,
    });
    expect(r.status).toBe('failure');
    expect(r.error).toContain('60');
  });

  it('record 5 秒成功并产出文件', async () => {
    const outPath = join(dir, 'clip.mp4');
    const tool = makeTool(async (args) => {
      if (args.includes('-list_devices')) {
        return { ok: false, stdout: '', stderr: LIST_OUTPUT };
      }
      writeFileSync(args[args.length - 1]!, 'mp4-bytes');
      return { ok: true, stdout: '', stderr: '' };
    });
    const r = await tool.execute({
      action: 'record',
      device: 'Integrated Camera',
      durationSecs: 5,
      output: outPath,
    });
    expect(r.status).toBe('success');
    expect(r.data).toMatchObject({
      action: 'record',
      file: outPath,
      durationMs: 5000,
    });
  });

  it('未显式 outputDir 时默认输出目录跟随运行期数据目录切换', async () => {
    const originalOverride = getUserDataDirOverride();
    const dirA = mkdtempSync(join(tmpdir(), 'liri-camera-home-a-'));
    const dirB = mkdtempSync(join(tmpdir(), 'liri-camera-home-b-'));
    try {
      setUserDataDirOverride(dirA);
      const tool = new CameraTool({
        platform: 'win32',
        now: () => 1700000000000,
        runFfmpeg: async (args) => {
          if (args.includes('-list_devices')) {
            return { ok: false, stdout: '', stderr: LIST_OUTPUT };
          }
          writeFileSync(args[args.length - 1]!, 'jpeg-bytes');
          return { ok: true, stdout: '', stderr: '' };
        },
      });

      setUserDataDirOverride(dirB);
      const r = await tool.execute({ action: 'snapshot' });
      expect(r.status).toBe('success');
      const file = (r.data as { file: string }).file;
      expect(file.startsWith(join(dirB, 'output'))).toBe(true);
      expect(existsSync(file)).toBe(true);
    } finally {
      setUserDataDirOverride(originalOverride);
      rmSync(dirA, { recursive: true, force: true, maxRetries: 5 });
      rmSync(dirB, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
