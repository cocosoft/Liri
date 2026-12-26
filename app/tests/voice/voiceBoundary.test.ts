/**
 * 语音能力域边界（R50）静态守门。
 *
 * 语音是「第一方可选能力域」，工具层只允许依赖公开门面
 * `@openliri/service/voice` 或 `@openliri/service/services/voice`，
 * 不得深度导入内部 Provider/实现文件。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const REPO_DIR = resolve(import.meta.dir, '../../..');
const read = (relative: string): string =>
  readFileSync(resolve(REPO_DIR, relative), 'utf8');

const VOICE_TOOL_FILES = [
  'packages/tool-media/src/tool-media/TTSTool.ts',
  'packages/tool-media/src/tool-media/VoiceInputTool/VoiceInputTool.ts',
  'packages/tool-media/src/tool-media/VoiceInputTool/audioSegmenter.ts',
  'packages/tool-media/src/tool-media/VoiceOutputTool/VoiceOutputTool.ts',
  'packages/tool-media/src/tool-media/CameraTool/CameraTool.ts',
] as const;

describe('语音能力域边界（R50）', () => {
  it('工具层只依赖语音公开门面，不深度导入内部实现/Provider', () => {
    const deepImport =
      /@openliri\/service\/(?:services\/voice\/services|voice)\//;
    for (const file of VOICE_TOOL_FILES) {
      const src = read(file);
      expect(
        src,
        `${file} 不得深度导入语音内部实现，应使用公开门面`
      ).not.toMatch(deepImport);
    }
  });

  it('语音公开门面导出唤醒管理，供工具层通过门面使用', () => {
    const index = read('packages/service/src/voice/index.ts');
    expect(index).toContain('loadVoiceWakeConfig');
    expect(index).toContain('stopWakeListening');
    expect(index).toContain('isWakeListening');
  });

  it('摄像头工具不再依赖语音能力域（dshow 解析归 infra 平台适配器）', () => {
    const camera = read(
      'packages/tool-media/src/tool-media/CameraTool/CameraTool.ts'
    );
    expect(camera).toContain('@openliri/infra/media/dshowDevices');
    expect(camera).not.toMatch(/@openliri\/service\/(?:services\/voice|voice)/);
  });

  it('通用任务路由表不再静态导入语音 handler，改由 voice-routes 模块承接', () => {
    const taskRoutes = read(
      'app/src/infrastructure/http/handlers/routes/task-agent-routes.ts'
    );
    expect(taskRoutes).not.toContain("from '../voice-handlers'");
    expect(taskRoutes).toContain("from './voice-routes'");
    const voiceRoutes = read(
      'app/src/infrastructure/http/handlers/routes/voice-routes.ts'
    );
    expect(voiceRoutes).toContain('export async function dispatchVoiceRoutes');
    expect(voiceRoutes).toContain('export async function dispatchTtsRoutes');
  });

  it('语音实现不反向依赖应用层/HTTP 层', () => {
    const files = [
      'packages/service/src/services/voice/services/voiceService.ts',
      'packages/service/src/voice/VoiceSession.ts',
      'packages/service/src/voice/STTStreamServer.ts',
    ];
    for (const file of files) {
      const src = read(file);
      expect(src, `${file} 不得反向 import app/src`).not.toMatch(
        /from\s+['"][^'"]*app\/src/
      );
    }
  });
});
