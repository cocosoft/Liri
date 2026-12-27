/**
 * Issue #1253：MediaStore 未显式配置 basePath 时必须跟随运行期数据目录切换，
 * 显式配置的 basePath 保持固定。
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MediaStore, mediaStore } from '@openliri/infra/media/store/MediaStore';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';

const originalOverride = getUserDataDirOverride();
const createdDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  setUserDataDirOverride(originalOverride);
  for (const dir of createdDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('MediaStore 动态 basePath（Issue #1253）', () => {
  it('未显式配置 basePath 时跟随数据目录切换并写到新目录', () => {
    const dirA = makeDir('media-store-a-');
    const dirB = makeDir('media-store-b-');

    setUserDataDirOverride(dirA);
    const store = new MediaStore();
    expect(store.getBasePath()).toBe(join(dirA, 'media'));

    setUserDataDirOverride(dirB);
    expect(mediaStore.getBasePath()).toBe(join(dirB, 'media'));
    expect(new MediaStore().getBasePath()).toBe(join(dirB, 'media'));
    expect(store.getBasePath()).toBe(join(dirB, 'media'));

    const saved = store.save('test', 'a.txt', 'x');
    expect(saved).not.toBeNull();
    const savedPath = saved as string;
    expect(savedPath.startsWith(join(dirB, 'media'))).toBe(true);
    expect(existsSync(savedPath)).toBe(true);
  });

  it('显式 basePath 在切换 override 后保持固定', () => {
    const dirA = makeDir('media-store-explicit-a-');
    const dirB = makeDir('media-store-explicit-b-');
    const explicitDir = makeDir('media-store-explicit-fixed-');
    setUserDataDirOverride(dirA);
    const store = new MediaStore({ basePath: explicitDir });

    setUserDataDirOverride(dirB);
    expect(store.getBasePath()).toBe(explicitDir);
    const saved = store.save('test', 'b.txt', 'y');
    expect(saved).not.toBeNull();
    expect((saved as string).startsWith(explicitDir)).toBe(true);
    expect(existsSync(saved as string)).toBe(true);
  });
});
