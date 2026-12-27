/**
 * Issue #1629：media_video_compress / extract_audio / extract_thumbnail
 * 必须在调用 videoProcessor 前创建输出父目录，支持嵌套受管路径。
 */
import { describe, it, expect } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveOutputDir } from '@openliri/infra/environment';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import { createVideoCompressTool } from '../../../packages/tool-media/src/tool-media/VideoCompressTool';
import { createVideoExtractAudioTool } from '../../../packages/tool-media/src/tool-media/VideoExtractAudioTool';
import { createVideoExtractThumbnailTool } from '../../../packages/tool-media/src/tool-media/VideoExtractThumbnailTool';
import { videoProcessor } from '@openliri/infra/media/video/VideoProcessor';

type CompressFn = typeof videoProcessor.compress;
type ExtractAudioFn = typeof videoProcessor.extractAudio;
type ExtractThumbnailFn = typeof videoProcessor.extractThumbnail;

interface Observed {
  tool: string;
  dirExists: boolean;
  output: string;
}

async function withStubbedVideoProcessor(
  run: (observed: Observed[]) => Promise<void>
): Promise<void> {
  const originalCompress = videoProcessor.compress;
  const originalAudio = videoProcessor.extractAudio;
  const originalThumb = videoProcessor.extractThumbnail;
  const observed: Observed[] = [];
  const recordAndWrite = (tool: string, output: string) => {
    observed.push({
      tool,
      dirExists: existsSync(dirname(output)),
      output,
    });
    writeFileSync(output, 'out');
  };
  (videoProcessor as unknown as { compress: CompressFn }).compress = async (
    _input,
    output
  ) => {
    recordAndWrite('compress', output);
    return true;
  };
  (videoProcessor as unknown as { extractAudio: ExtractAudioFn }).extractAudio =
    async (_input, output) => {
      recordAndWrite('extractAudio', output);
      return true;
    };
  (
    videoProcessor as unknown as { extractThumbnail: ExtractThumbnailFn }
  ).extractThumbnail = async (_input, output) => {
    recordAndWrite('extractThumbnail', output);
    return true;
  };
  try {
    await run(observed);
  } finally {
    (videoProcessor as unknown as { compress: CompressFn }).compress =
      originalCompress;
    (
      videoProcessor as unknown as { extractAudio: ExtractAudioFn }
    ).extractAudio = originalAudio;
    (
      videoProcessor as unknown as { extractThumbnail: ExtractThumbnailFn }
    ).extractThumbnail = originalThumb;
  }
}

describe('视频封装工具输出目录（Issue #1629）', () => {
  it('嵌套受管输出路径在处理器调用前已创建父目录', async () => {
    const inputDir = mkdtempSync(join(tmpdir(), 'video-wrap-in-'));
    const input = join(inputDir, 'in.mp4');
    writeFileSync(input, 'video-placeholder');
    const outputRoot = join(
      resolveOutputDir(),
      `issue1629-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    try {
      await withStubbedVideoProcessor(async (observed) => {
        const compressOut = join(outputRoot, 'compress', 'sub', 'out.mp4');
        const r1 = await createVideoCompressTool().execute(
          { input, output: compressOut },
          {} as never
        );
        expect(r1.status).toBe(ToolExecutionStatus.SUCCESS);
        expect(existsSync(compressOut)).toBe(true);
        expect(observed[0]).toMatchObject({
          tool: 'compress',
          dirExists: true,
          output: compressOut,
        });

        const audioOut = join(outputRoot, 'audio', 'sub', 'out.wav');
        const r2 = await createVideoExtractAudioTool().execute(
          { input, output: audioOut },
          {} as never
        );
        expect(r2.status).toBe(ToolExecutionStatus.SUCCESS);
        expect(existsSync(audioOut)).toBe(true);
        expect(observed[1]).toMatchObject({
          tool: 'extractAudio',
          dirExists: true,
          output: audioOut,
        });

        const thumbOut = join(outputRoot, 'thumb', 'sub', 'out.jpg');
        const r3 = await createVideoExtractThumbnailTool().execute(
          { input, output: thumbOut },
          {} as never
        );
        expect(r3.status).toBe(ToolExecutionStatus.SUCCESS);
        expect(existsSync(thumbOut)).toBe(true);
        expect(observed[2]).toMatchObject({
          tool: 'extractThumbnail',
          dirExists: true,
          output: thumbOut,
        });
      });
    } finally {
      rmSync(inputDir, { recursive: true, force: true });
      rmSync(outputRoot, { recursive: true, force: true });
    }
  });

  it('负向对照：已存在父目录的平级输出仍成功', async () => {
    const inputDir = mkdtempSync(join(tmpdir(), 'video-wrap-flat-in-'));
    const input = join(inputDir, 'in.mp4');
    writeFileSync(input, 'video-placeholder');
    const outputRoot = join(
      resolveOutputDir(),
      `issue1629-flat-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(outputRoot, { recursive: true });
    try {
      await withStubbedVideoProcessor(async (observed) => {
        const flatOut = join(outputRoot, 'flat.mp4');
        const r = await createVideoCompressTool().execute(
          { input, output: flatOut },
          {} as never
        );
        expect(r.status).toBe(ToolExecutionStatus.SUCCESS);
        expect(observed[0]).toMatchObject({
          tool: 'compress',
          dirExists: true,
          output: flatOut,
        });
      });
    } finally {
      rmSync(inputDir, { recursive: true, force: true });
      rmSync(outputRoot, { recursive: true, force: true });
    }
  });
});
