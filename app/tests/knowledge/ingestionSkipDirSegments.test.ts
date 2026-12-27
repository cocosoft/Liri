/**
 * Issue #1414：shouldSkipFile 按路径段匹配跳过目录，不误伤名称子串。
 */
import { describe, expect, it } from 'bun:test';
import { shouldSkipFile } from '@openliri/knowledge/ingestion/ingestionRules';

describe('shouldSkipFile 目录段匹配', () => {
  it('文件名含 dist/bin/env/obj 子串不被误跳；真实目录仍跳过', () => {
    expect(shouldSkipFile('/notes/objective.md')).toBe(false);
    expect(shouldSkipFile('/notes/environment.md')).toBe(false);
    expect(shouldSkipFile('/notes/binary.txt')).toBe(false);
    expect(shouldSkipFile('/notes/distribution/data.txt')).toBe(false);

    expect(shouldSkipFile('/repo/node_modules/pkg/index.js')).toBe(true);
    expect(shouldSkipFile('/repo/dist/app.js')).toBe(true);
    expect(shouldSkipFile('C:\\repo\\ENV\\file.txt')).toBe(true);
    expect(shouldSkipFile('/tmp/app.exe')).toBe(true);
  });
});
