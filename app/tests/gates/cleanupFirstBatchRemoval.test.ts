import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

describe('第一批过时/已废弃代码清理守卫', () => {
  it('临时分析脚本与 vim 过渡 re-export 已移除', () => {
    expect(
      existsSync(join(REPO_ROOT, 'scripts', '_analyze-eslint-warnings.ts'))
    ).toBe(false);
    expect(
      existsSync(join(REPO_ROOT, 'app', 'src', 'ui', 'vim', 'index.ts'))
    ).toBe(false);
  });

  it('voice_output 实现、barrel 导出与文档残留已移除', () => {
    for (const rel of [
      'packages/tool-media/src/tool-media/VoiceOutputTool/VoiceOutputTool.ts',
      'packages/tool-media/src/tool-media/VoiceOutputTool/constants.ts',
      'packages/tool-media/src/tool-media/VoiceOutputTool/schemas.ts',
    ]) {
      expect(existsSync(join(REPO_ROOT, rel)), rel).toBe(false);
    }
    const mediaIndex = readFileSync(
      join(REPO_ROOT, 'packages/tool-media/src/tool-media/index.ts'),
      'utf8'
    );
    expect(mediaIndex).not.toContain('VoiceOutputTool');
    expect(mediaIndex).not.toContain('VoiceOutputOutput');
    expect(mediaIndex).not.toContain('voice_output');
    const help = readFileSync(
      join(REPO_ROOT, 'packages/docs/src/docs/HelpSystem.ts'),
      'utf8'
    );
    expect(help).not.toContain('### VoiceOutputTool');
  });
});
