// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * vision_worker.py JSON-RPC 协议回归（2026-12-25）。
 *
 * 不依赖任何可选视觉模型：
 * - startup/health 模型注册表包含新增的 cv2/torch/sam/timm；
 * - SAM / depth 缺文件先归 `FILE_NOT_FOUND`（不得先加载模型或误报 IMAGE_ERROR）；
 * - extract_frames 缺视频归 `INVALID_PARAMS`；未知方法归 `UNKNOWN_METHOD`。
 *
 * 本机无 python 时跳过（返回成功），不阻塞只装 Bun 的环境。
 */
import { describe, expect, it } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import * as os from 'os';
import * as path from 'path';

const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const WORKER_SCRIPT = path.join(
  REPO_ROOT,
  'packages/tool-runtime/src/tool-runtime/python/vision_worker.py'
);

function findPython(): string | null {
  for (const cmd of ['python', 'python3']) {
    try {
      const probe = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
      if (probe.status === 0) return cmd;
    } catch {
      /* 尝试下一个命令 */
    }
  }
  return null;
}

const pythonCmd = findPython();

function runWorker(lines: string[]): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const proc = spawn(pythonCmd as string, [WORKER_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill();
      rejectPromise(new Error('vision_worker did not exit in time'));
    }, 15000);
    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    proc.on('close', () => {
      clearTimeout(timer);
      if (stdout.trim().length === 0) {
        rejectPromise(new Error(`worker produced no output: ${stderr}`));
        return;
      }
      const parsed = stdout
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      resolvePromise(parsed);
    });
    proc.stdin.write(lines.join('\n') + '\n__SHUTDOWN__\n');
    proc.stdin.end();
  });
}

describe('vision_worker.py JSON-RPC 协议', () => {
  it('health 注册表 / 缺文件归因 / 未知方法', async () => {
    if (!pythonCmd) return;
    const missingImage = path.join(os.tmpdir(), 'liri-no-such-image-xyz.png');
    const missingVideo = path.join(os.tmpdir(), 'liri-no-such-video-xyz.mp4');
    const messages = await runWorker([
      JSON.stringify({ id: 'h', method: 'health', params: {} }),
      JSON.stringify({ id: 'c', method: 'capabilities', params: {} }),
      JSON.stringify({
        id: 's',
        method: 'sam_segment',
        params: { image_path: missingImage },
      }),
      JSON.stringify({
        id: 'd',
        method: 'depth_estimate',
        params: { image_path: missingImage },
      }),
      JSON.stringify({
        id: 'o',
        method: 'ocr',
        params: { image_path: missingImage },
      }),
      JSON.stringify({
        id: 'obj',
        method: 'object_detection',
        params: { image_path: missingImage },
      }),
      JSON.stringify({
        id: 'sim',
        method: 'image_similarity',
        params: { image_path: missingImage, labels: ['cat', 'dog'] },
      }),
      JSON.stringify({
        id: 'ac',
        method: 'analyze_colors',
        params: { image_path: missingImage },
      }),
      JSON.stringify({
        id: 'f',
        method: 'extract_frames',
        params: { video_path: missingVideo },
      }),
      JSON.stringify({ id: 'u', method: 'no_such_method', params: {} }),
    ]);

    expect(messages[0]).toMatchObject({ type: 'startup' });
    expect(messages[0].models).toEqual(
      expect.arrayContaining([
        'cv2',
        'torch',
        'sam',
        'timm',
        'easyocr',
        'open_clip',
        'ultralytics',
      ])
    );

    const byId = new Map(
      messages
        .filter((msg) => typeof msg.id === 'string')
        .map((msg) => [msg.id as string, msg])
    );
    expect(byId.get('h')).toMatchObject({ success: true });
    const caps = byId.get('c') as {
      success: boolean;
      result?: {
        models?: Record<string, { installed?: boolean; install_hint?: string }>;
        ffmpeg?: boolean;
        ffprobe?: boolean;
        python_version?: string;
      };
    };
    expect(caps.success).toBe(true);
    expect(typeof caps.result?.python_version).toBe('string');
    expect(typeof caps.result?.models?.easyocr?.installed).toBe('boolean');
    expect(typeof caps.result?.models?.sam?.installed).toBe('boolean');
    expect(caps.result?.models?.sam?.install_hint).toContain(
      'segment-anything'
    );
    expect(typeof caps.result?.ffmpeg).toBe('boolean');
    expect(typeof caps.result?.ffprobe).toBe('boolean');
    expect(byId.get('s')).toMatchObject({
      success: false,
      error: { code: 'FILE_NOT_FOUND' },
    });
    expect(byId.get('d')).toMatchObject({
      success: false,
      error: { code: 'FILE_NOT_FOUND' },
    });
    // 缺文件必须先归 FILE_NOT_FOUND，不得先报 MODEL_NOT_INSTALLED
    expect(byId.get('o')).toMatchObject({
      success: false,
      error: { code: 'FILE_NOT_FOUND' },
    });
    expect(byId.get('obj')).toMatchObject({
      success: false,
      error: { code: 'FILE_NOT_FOUND' },
    });
    expect(byId.get('sim')).toMatchObject({
      success: false,
      error: { code: 'FILE_NOT_FOUND' },
    });
    expect(byId.get('ac')).toMatchObject({
      success: false,
      error: { code: 'FILE_NOT_FOUND' },
    });
    expect(byId.get('f')).toMatchObject({
      success: false,
      error: { code: 'INVALID_PARAMS' },
    });
    expect(byId.get('u')).toMatchObject({
      success: false,
      error: { code: 'UNKNOWN_METHOD' },
    });
  });
});
