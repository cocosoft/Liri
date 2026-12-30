/**
 * #2410：遗留媒体工具（`image` / `music` / `video`）的输出路径统一走
 * `MediaPathGuard.resolveSafePath`（受管目录白名单） ⇒ 覆盖其**写盘行为**的既有用例，
 * 夹具必须落在受管目录内（`<临时 home>/media`），否则会被守卫拒绝。
 *
 * 本辅助只做"把临时目录搬到受管根之下 + 切换数据目录 override"，不改变任何断言语义：
 * 用例仍可用相对路径 / 同目录默认命名等原有写法。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';

export interface ManagedMediaTempDir {
  /** 受管 `media` 根（已创建） */
  mediaRoot: string;
  /** 在受管 `media` 根下再建一个子目录；`prefix` 同 `mkdtempSync` 语义 */
  makeDir(prefix: string): string;
  /** 还原数据目录 override 并删除临时 home */
  dispose(): void;
}

export function createManagedMediaTempDir(): ManagedMediaTempDir {
  const previousOverride = getUserDataDirOverride();
  const home = mkdtempSync(join(tmpdir(), 'media-managed-home-'));
  setUserDataDirOverride(home);
  const mediaRoot = join(home, 'media');
  mkdirSync(mediaRoot, { recursive: true });

  return {
    mediaRoot,
    makeDir(prefix: string): string {
      return mkdtempSync(join(mediaRoot, prefix));
    },
    dispose(): void {
      setUserDataDirOverride(previousOverride);
      rmSync(home, { recursive: true, force: true });
    },
  };
}
