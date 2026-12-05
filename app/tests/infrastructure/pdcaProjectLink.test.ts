/**
 * §7.2（2026-12-05）：编排启动的**项目关联旁路**。
 *
 * 锁定：关联失败（Store 取不到 / addPdca 抛错）不得阻塞编排启动 ——
 * 函数只返回 false 并记 warn，不向上抛。
 */
import { describe, expect, it } from 'bun:test';
import {
  linkPdcaToProject,
  type ProjectPdcaLinker,
} from '../../src/infrastructure/http/handlers/pdcaProjectLink';

describe('linkPdcaToProject', () => {
  it('正常关联 ⇒ true 且写入 (projectId, taskId)', async () => {
    const calls: Array<[string, string]> = [];
    const store: ProjectPdcaLinker = {
      addPdca: (projectId, taskId) => {
        calls.push([projectId, taskId]);
        return null;
      },
    };

    await expect(
      linkPdcaToProject(async () => store, 'p1', 'pdca_a')
    ).resolves.toBe(true);
    expect(calls).toEqual([['p1', 'pdca_a']]);
  });

  it('addPdca 抛错 ⇒ 返回 false，不向上抛（启动不受影响）', async () => {
    const store: ProjectPdcaLinker = {
      addPdca: () => {
        throw new Error('disk full');
      },
    };

    await expect(
      linkPdcaToProject(async () => store, 'p1', 'pdca_b')
    ).resolves.toBe(false);
  });

  it('Store 入口不可用 ⇒ 返回 false，不向上抛', async () => {
    await expect(
      linkPdcaToProject(
        async () => {
          throw new Error('port unavailable');
        },
        'p1',
        'pdca_c'
      )
    ).resolves.toBe(false);
  });
});
