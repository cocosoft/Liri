/**
 * GitHub #92（SessionMemoryManager 部分）：getMemoryPath 路径穿越防护。
 *
 * 原实现用 `normalized.startsWith(this.memoryDir)` 判断包含关系，
 * 兄弟前缀目录（`<base>-evil`）会通过前缀检查。改为 path.resolve + path.relative
 * 的严格包含判断，并覆盖合法 sessionId。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { SessionMemoryManager } from '@openliri/service/session/memory/SessionMemoryManager';

const createdDirs: string[] = [];

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

function makeService(): { service: SessionMemoryManager; baseDir: string } {
  const baseDir = mkdtempSync(join(tmpdir(), 'session-memory-path-'));
  createdDirs.push(baseDir);
  return { service: new SessionMemoryManager(baseDir), baseDir };
}

describe('getMemoryPath：路径穿越防护', () => {
  it('拒绝兄弟前缀（sibling prefix）逃逸', () => {
    const { service, baseDir } = makeService();
    const evilSessionId = `..${sep}${basename(baseDir)}-evil${sep}abc`;

    expect(() => service.getMemoryPath(evilSessionId)).toThrow(
      /非法 sessionId/
    );
  });

  it('拒绝 ../ 逃逸', () => {
    const { service } = makeService();

    expect(() => service.getMemoryPath(`..${sep}outside`)).toThrow(
      /非法 sessionId/
    );
  });

  it('拒绝绝对路径 sessionId', () => {
    const { service } = makeService();
    const absolute =
      process.platform === 'win32' ? 'C:\\Windows\\Temp\\evil' : '/tmp/evil';

    expect(() => service.getMemoryPath(absolute)).toThrow(/非法 sessionId/);
  });

  it('接受合法 sessionId（含嵌套目录）并落在会话目录内', () => {
    const { service, baseDir } = makeService();

    expect(service.getMemoryPath('sess-valid_123')).toBe(
      join(baseDir, 'sess-valid_123', 'memory.md')
    );

    const nested = `team${sep}member-1`;
    expect(service.getMemoryPath(nested)).toBe(
      join(baseDir, 'team', 'member-1', 'memory.md')
    );
  });

  it('合法 ID 只是与 memoryDir 同前缀时仍允许', () => {
    const { service, baseDir } = makeService();
    const prefixLikeId = `${basename(baseDir)}-sibling`;

    expect(service.getMemoryPath(prefixLikeId)).toBe(
      join(baseDir, prefixLikeId, 'memory.md')
    );
  });
});
