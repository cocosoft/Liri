/**
 * Issue #1605：image_display / audio_play / video_display 必须识别协议相对 URL（//...），
 * 不得当成本地路径 stat 失败而跳过。
 */
import { describe, it, expect } from 'bun:test';
import { ImageDisplayTool } from '../../../packages/tool-media/src/tool-media/ImageDisplayTool';
import { AudioPlayTool } from '../../../packages/tool-media/src/tool-media/AudioPlayTool';
import { VideoDisplayTool } from '../../../packages/tool-media/src/tool-media/VideoDisplayTool';

describe('媒体展示工具协议相对 URL（Issue #1605）', () => {
  it('三个工具均原样保留 // 外部 URL', async () => {
    const imageUrl = '//cdn.example.com/a.png';
    const audioUrl = '//cdn.example.com/a.mp3';
    const videoUrl = '//cdn.example.com/a.mp4';

    const imageResult = await new ImageDisplayTool().execute(
      { images: [imageUrl] },
      {} as never
    );
    expect(imageResult.success).toBe(true);
    const images = (
      imageResult.data as {
        images: Array<{ url: string; name: string; originalPath: string }>;
        count: number;
      }
    ).images;
    expect(imageResult.data).toMatchObject({ count: 1 });
    expect(images[0]).toMatchObject({
      url: imageUrl,
      name: 'a.png',
      originalPath: imageUrl,
    });

    const audioResult = await new AudioPlayTool().execute(
      { audios: [audioUrl] },
      {} as never
    );
    expect(audioResult.success).toBe(true);
    const audios = (
      audioResult.data as {
        audios: Array<{ url: string; name: string; originalPath: string }>;
        count: number;
      }
    ).audios;
    expect(audioResult.data).toMatchObject({ count: 1 });
    expect(audios[0]).toMatchObject({
      url: audioUrl,
      name: 'a.mp3',
      originalPath: audioUrl,
    });

    const videoResult = await new VideoDisplayTool().execute(
      { videos: [videoUrl] },
      {} as never
    );
    expect(videoResult.success).toBe(true);
    const videos = (
      videoResult.data as {
        videos: Array<{ url: string; name: string; originalPath: string }>;
        count: number;
      }
    ).videos;
    expect(videoResult.data).toMatchObject({ count: 1 });
    expect(videos[0]).toMatchObject({
      url: videoUrl,
      name: 'a.mp4',
      originalPath: videoUrl,
    });
  });

  it('负向对照：不存在的本地路径仍 not_found，https URL 仍成功', async () => {
    const missing = await new ImageDisplayTool().execute(
      { images: ['/definitely/not/exist/issue-1605.png'] },
      {} as never
    );
    expect(missing.success).toBe(false);
    expect(missing.failureKind).toBe('not_found');

    const https = await new AudioPlayTool().execute(
      { audios: ['https://example.com/issue-1605.mp3'] },
      {} as never
    );
    expect(https.success).toBe(true);
    expect((https.data as { count: number }).count).toBe(1);
  });
});
