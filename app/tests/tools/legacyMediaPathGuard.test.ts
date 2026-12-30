/**
 * Issue #2410：三个遗留的模型可见媒体工具（`image` / `music` / `video`）必须与
 * 新一代 media 工具同源接入 `MediaPathGuard`：
 * - 输入：`resolveReadablePath`（只读语义，拦路径穿越 + 系统目录黑名单）
 * - 输出：`resolveSafePath`（受管目录白名单），**默认输出**同样受判
 * - `ImageTool` 的 `batch`：每个 operation 各自校验，非法项失败且不产生任何文件
 *
 * 关键约束：越界判定必须发生在 `existsSync` / `readFileSync` / `mkdirSync` /
 * ffmpeg / 写盘**之前** ⇒ 用例同时断言「没有产生输出文件，也没有创建目录」。
 */
import { describe, it, expect } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ImageTool } from '../../../packages/tool-media/src/tool-media/ImageTool';
import { MusicTool } from '../../../packages/tool-media/src/tool-media/MusicTool';
import { VideoTool } from '../../../packages/tool-media/src/tool-media/VideoTool';
import { videoProcessor } from '@openliri/infra/media/video/VideoProcessor';
import { ffmpegWrapper } from '@openliri/infra/media/ffmpeg/FFmpegWrapper';
import { createManagedMediaTempDir } from '../helpers/managedMediaTempDir';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

/**
 * 路径穿越输入（相对写法 + 以临时目录为锚的绝对写法，跨平台）。
 *
 * 注意：不能用 `join(tmpdir(),'..','..','etc','passwd')` —— `path.join` 会**归一化**掉
 * `..`，得到的字符串已不含穿越段，无法覆盖"含 `..` 段的绝对路径"这一分支。
 */
const TRAVERSAL_INPUTS = ['../../etc/passwd', `${tmpdir()}/../../etc/passwd`];

/** 系统目录黑名单路径（按平台取等价物，避免 Windows 上 `/etc/x` 不是绝对路径） */
function systemPath(fileName: string): string {
  return process.platform === 'win32'
    ? `C:\\Windows\\${fileName}`
    : `/etc/${fileName}`;
}

/** 受管目录之外的唯一目标路径（用于断言"没有创建目录/文件"） */
function outsideManagedPath(fileName: string): string {
  return join(
    tmpdir(),
    `legacy-guard-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    fileName
  );
}

/** 断言越界失败：失败归因是 PathGuard 门禁类，且目标文件未被创建 */
function expectBlockedWithoutSideEffect(
  result: { success?: boolean; failureKind?: string; error?: string },
  target?: string
): void {
  expect(result.success).toBe(false);
  expect(result.failureKind).toBe('safety_blocked');
  expect(String(result.error)).toMatch(/路径/);
  if (target) expect(existsSync(target)).toBe(false);
}

type TrimFn = typeof videoProcessor.trim;
type ExtractAudioFn = typeof videoProcessor.extractAudio;
type RunFn = typeof ffmpegWrapper.run;

/** 视频处理器替身：落盘但不跑真实 ffmpeg */
async function withStubbedVideoProcessor(
  run: () => Promise<void>
): Promise<void> {
  const originalTrim = videoProcessor.trim;
  const originalExtract = videoProcessor.extractAudio;
  (videoProcessor as unknown as { trim: TrimFn }).trim = async (
    _input,
    output
  ) => {
    writeFileSync(output, 'trimmed');
    return { success: true, stderr: '' };
  };
  (videoProcessor as unknown as { extractAudio: ExtractAudioFn }).extractAudio =
    async (_input, output) => {
      writeFileSync(output, 'wav');
      return true;
    };
  try {
    await run();
  } finally {
    (videoProcessor as unknown as { trim: TrimFn }).trim = originalTrim;
    (
      videoProcessor as unknown as { extractAudio: ExtractAudioFn }
    ).extractAudio = originalExtract;
  }
}

/** ffmpeg 替身：落盘但不跑真实 ffmpeg */
async function withStubbedFfmpeg(run: () => Promise<void>): Promise<void> {
  const originalRun = ffmpegWrapper.run;
  const stub: RunFn = async (call) => {
    writeFileSync(call.output, 'out');
    return { success: true, stdout: '', stderr: '' } as never;
  };
  (ffmpegWrapper as unknown as { run: RunFn }).run = stub;
  try {
    await run();
  } finally {
    (ffmpegWrapper as unknown as { run: RunFn }).run = originalRun;
  }
}

describe('ImageTool 路径守卫（Issue #2410）', () => {
  it('越界 inputPath（穿越）⇒ 失败且不产生输出文件', async () => {
    for (const inputPath of TRAVERSAL_INPUTS) {
      const managed = createManagedMediaTempDir();
      try {
        const output = join(managed.mediaRoot, 'out.png');
        const result = await new ImageTool().execute(
          { action: 'resize', inputPath, width: 4, outputPath: output },
          {} as never
        );
        expectBlockedWithoutSideEffect(result, output);
      } finally {
        managed.dispose();
      }
    }
  });

  it('越界 inputPath（系统目录）⇒ 失败且不产生输出文件', async () => {
    const managed = createManagedMediaTempDir();
    try {
      const output = join(managed.mediaRoot, 'out.png');
      const result = await new ImageTool().execute(
        {
          action: 'resize',
          inputPath: systemPath('passwd'),
          width: 4,
          outputPath: output,
        },
        {} as never
      );
      expectBlockedWithoutSideEffect(result, output);
    } finally {
      managed.dispose();
    }
  });

  it('越界 outputPath（相对穿越 / 受管目录之外 / 系统目录）⇒ 失败且不创建目录', async () => {
    const managed = createManagedMediaTempDir();
    try {
      const input = join(managed.mediaRoot, 'in.png');
      writeFileSync(input, TINY_PNG);

      const outsideTarget = outsideManagedPath('escape.png');
      const cases = [
        '../../escape.png',
        outsideTarget,
        systemPath('escape.png'),
      ];

      for (const outputPath of cases) {
        const result = await new ImageTool().execute(
          { action: 'resize', inputPath: input, width: 4, outputPath },
          {} as never
        );
        expect(result.success).toBe(false);
        expect(result.failureKind).toBe('safety_blocked');
        expect(String(result.error)).toMatch(/路径/);
      }
      // 受管目录之外的相对穿越不得落地
      expect(existsSync(resolve('../../escape.png'))).toBe(false);
      expect(existsSync(outsideTarget)).toBe(false);
      expect(existsSync(dirname(outsideTarget))).toBe(false);
    } finally {
      managed.dispose();
    }
  });

  it('默认输出（未传 outputPath）落在受管目录之外 ⇒ 失败且不写盘', async () => {
    const outsideInputDir = dirname(outsideManagedPath('in.png'));
    mkdirSync(outsideInputDir, { recursive: true });
    try {
      const input = join(outsideInputDir, 'in.png');
      writeFileSync(input, TINY_PNG);
      const result = await new ImageTool().execute(
        { action: 'grayscale', inputPath: input },
        {} as never
      );
      expect(result.success).toBe(false);
      expect(result.failureKind).toBe('safety_blocked');
      expect(existsSync(join(outsideInputDir, 'in_grayscale.png'))).toBe(false);
    } finally {
      rmSync(outsideInputDir, { recursive: true, force: true });
    }
  });

  it('batch：合法项成功、越界项失败，且越界项不写出任何文件', async () => {
    const managed = createManagedMediaTempDir();
    try {
      const dir = managed.makeDir('img-batch-guard-');
      const input = join(dir, 'in.png');
      writeFileSync(input, TINY_PNG);
      const okOutput = join(dir, 'ok.png');
      const escapeOutput = outsideManagedPath('escape.png');

      const result = await new ImageTool().execute(
        {
          action: 'batch',
          inputPath: input,
          operations: [
            {
              action: 'resize',
              inputPath: input,
              width: 8,
              outputPath: okOutput,
            },
            {
              action: 'resize',
              inputPath: input,
              width: 8,
              outputPath: escapeOutput,
            },
          ],
        },
        {} as never
      );

      // 既有 batch 语义（stopOnError=continue）：整体 success，但如实报失败项数
      expect(result.success).toBe(true);
      expect(String(result.error)).toContain('1 operation(s) failed');
      const data = result.data as { batchResults?: unknown[] };
      expect(data.batchResults?.length).toBe(1);
      expect(existsSync(okOutput)).toBe(true);
      expect(existsSync(escapeOutput)).toBe(false);
      expect(existsSync(dirname(escapeOutput))).toBe(false);
    } finally {
      managed.dispose();
    }
  });

  it('batch：operation 自带越界 inputPath 同样被拦，且不写盘', async () => {
    const managed = createManagedMediaTempDir();
    try {
      const dir = managed.makeDir('img-batch-input-guard-');
      const input = join(dir, 'in.png');
      writeFileSync(input, TINY_PNG);
      const output = join(dir, 'out.png');

      const result = await new ImageTool().execute(
        {
          action: 'batch',
          inputPath: input,
          operations: [
            {
              action: 'resize',
              inputPath: '../../etc/passwd',
              width: 8,
              outputPath: output,
            },
          ],
        },
        {} as never
      );

      expect(result.success).toBe(true);
      expect(String(result.error)).toContain('1 operation(s) failed');
      expect(existsSync(output)).toBe(false);
    } finally {
      managed.dispose();
    }
  });

  it('负向对照：受管目录内的输入 + 受管输出 ⇒ 成功并落盘', async () => {
    const managed = createManagedMediaTempDir();
    try {
      const dir = managed.makeDir('img-ok-');
      const input = join(dir, 'in.png');
      const output = join(dir, 'out.png');
      writeFileSync(input, TINY_PNG);

      const result = await new ImageTool().execute(
        { action: 'resize', inputPath: input, width: 8, outputPath: output },
        {} as never
      );

      expect(result.success).toBe(true);
      expect(existsSync(output)).toBe(true);
    } finally {
      managed.dispose();
    }
  });
});

describe('MusicTool 路径守卫（Issue #2410）', () => {
  it('越界 inputPath ⇒ 失败且不产生输出文件', async () => {
    for (const inputPath of TRAVERSAL_INPUTS) {
      const managed = createManagedMediaTempDir();
      try {
        const output = join(managed.mediaRoot, 'out.mp3');
        const result = await new MusicTool().execute(
          {
            action: 'trim',
            inputPath,
            duration: 1,
            outputPath: output,
          },
          {} as never
        );
        expectBlockedWithoutSideEffect(result, output);
      } finally {
        managed.dispose();
      }
    }
  });

  it('越界 outputPath ⇒ 失败且不创建目录/文件，且不调用 ffmpeg', async () => {
    const managed = createManagedMediaTempDir();
    try {
      const input = join(managed.mediaRoot, 'in.mp3');
      writeFileSync(input, 'mp3-placeholder');
      const outsideTarget = outsideManagedPath('escape.mp3');

      let ffmpegCalls = 0;
      const originalRun = ffmpegWrapper.run;
      (ffmpegWrapper as unknown as { run: RunFn }).run = (async (call) => {
        ffmpegCalls++;
        writeFileSync(call.output, 'out');
        return { success: true, stdout: '', stderr: '' } as never;
      }) as RunFn;
      try {
        for (const outputPath of [
          '../../escape.mp3',
          outsideTarget,
          systemPath('escape.mp3'),
        ]) {
          const result = await new MusicTool().execute(
            {
              action: 'trim',
              inputPath: input,
              duration: 1,
              outputPath,
            },
            {} as never
          );
          expect(result.success).toBe(false);
          expect(result.failureKind).toBe('safety_blocked');
          expect(String(result.error)).toMatch(/路径/);
        }
      } finally {
        (ffmpegWrapper as unknown as { run: RunFn }).run = originalRun;
      }

      expect(ffmpegCalls).toBe(0);
      expect(existsSync(resolve('../../escape.mp3'))).toBe(false);
      expect(existsSync(outsideTarget)).toBe(false);
      expect(existsSync(dirname(outsideTarget))).toBe(false);
    } finally {
      managed.dispose();
    }
  });

  it('越界 inputPath 不得触发 ffmpeg', async () => {
    const managed = createManagedMediaTempDir();
    try {
      let ffmpegCalls = 0;
      const originalRun = ffmpegWrapper.run;
      (ffmpegWrapper as unknown as { run: RunFn }).run = (async () => {
        ffmpegCalls++;
        return { success: true, stdout: '', stderr: '' } as never;
      }) as RunFn;
      try {
        const result = await new MusicTool().execute(
          {
            action: 'volume',
            inputPath: `${tmpdir()}/../../etc/passwd`,
            volume: 0.5,
            outputPath: join(managed.mediaRoot, 'out.mp3'),
          },
          {} as never
        );
        expect(result.success).toBe(false);
        expect(result.failureKind).toBe('safety_blocked');
      } finally {
        (ffmpegWrapper as unknown as { run: RunFn }).run = originalRun;
      }
      expect(ffmpegCalls).toBe(0);
      expect(existsSync(join(managed.mediaRoot, 'out.mp3'))).toBe(false);
    } finally {
      managed.dispose();
    }
  });

  it('负向对照：受管目录内的输入 + 受管输出 ⇒ 成功并落盘', async () => {
    await withStubbedFfmpeg(async () => {
      const managed = createManagedMediaTempDir();
      try {
        const dir = managed.makeDir('music-ok-');
        const input = join(dir, 'in.mp3');
        const output = join(dir, 'out.mp3');
        writeFileSync(input, 'mp3-placeholder');

        const result = await new MusicTool().execute(
          {
            action: 'trim',
            inputPath: input,
            duration: 1,
            outputPath: output,
          },
          {} as never
        );

        expect(result.success).toBe(true);
        expect(existsSync(output)).toBe(true);
      } finally {
        managed.dispose();
      }
    });
  });
});

describe('VideoTool 路径守卫（Issue #2410）', () => {
  it('越界 inputPath ⇒ 失败且不产生输出文件', async () => {
    await withStubbedVideoProcessor(async () => {
      for (const inputPath of TRAVERSAL_INPUTS) {
        const managed = createManagedMediaTempDir();
        try {
          const output = join(managed.mediaRoot, 'out.mp4');
          const result = await new VideoTool().execute(
            {
              action: 'trim',
              inputPath,
              duration: 1,
              outputPath: output,
            },
            {} as never
          );
          expectBlockedWithoutSideEffect(result, output);
        } finally {
          managed.dispose();
        }
      }
    });
  });

  it('越界 outputPath ⇒ 失败且不创建目录/文件，且不调用处理器', async () => {
    let processorCalls = 0;
    const originalTrim = videoProcessor.trim;
    (videoProcessor as unknown as { trim: TrimFn }).trim = (async (
      _input: string,
      output: string
    ) => {
      processorCalls++;
      writeFileSync(output, 'trimmed');
      return { success: true, stderr: '' };
    }) as TrimFn;
    const managed = createManagedMediaTempDir();
    try {
      const input = join(managed.mediaRoot, 'in.mp4');
      writeFileSync(input, 'video-placeholder');
      const outsideTarget = outsideManagedPath('escape.mp4');

      for (const outputPath of [
        '../../escape.mp4',
        outsideTarget,
        systemPath('escape.mp4'),
      ]) {
        const result = await new VideoTool().execute(
          {
            action: 'trim',
            inputPath: input,
            duration: 1,
            outputPath,
          },
          {} as never
        );
        expect(result.success).toBe(false);
        expect(result.failureKind).toBe('safety_blocked');
        expect(String(result.error)).toMatch(/路径/);
      }

      expect(processorCalls).toBe(0);
      expect(existsSync(resolve('../../escape.mp4'))).toBe(false);
      expect(existsSync(outsideTarget)).toBe(false);
      expect(existsSync(dirname(outsideTarget))).toBe(false);
    } finally {
      (videoProcessor as unknown as { trim: TrimFn }).trim = originalTrim;
      managed.dispose();
    }
  });

  it('负向对照：受管目录内的输入 + 受管输出 ⇒ 成功并落盘', async () => {
    await withStubbedVideoProcessor(async () => {
      const managed = createManagedMediaTempDir();
      try {
        const dir = managed.makeDir('video-ok-');
        const input = join(dir, 'in.mp4');
        const output = join(dir, 'out.mp4');
        writeFileSync(input, 'video-placeholder');

        const result = await new VideoTool().execute(
          {
            action: 'trim',
            inputPath: input,
            duration: 1,
            outputPath: output,
          },
          {} as never
        );

        expect(result.success).toBe(true);
        expect(existsSync(output)).toBe(true);
      } finally {
        managed.dispose();
      }
    });
  });
});
