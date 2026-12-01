/**
 * R09-012（治理方案 P1-2，2026-11-24）：**跨端状态词汇一致性**。
 *
 * 缺口：前端状态词汇（工具结果态 / 任务状态表）此前完全不入任何目录，
 * 后端改了取值或前端自行改名都无人发现。
 *
 * 本测试以 `shared/stateVocabulary.ts`（前端经 `@shared/*` 引用）为准：
 * ① `machineId` 必须存在于定义目录；
 * ② `clientFile` 真实存在；
 * ③ 每个前端取值要么能映射到后端 `states`（`aliases` 或同名），
 *    要么在 `uiOnly` 中声明并带非空理由；
 * ④ 不允许"既不可映射又无理由"的裸取值。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DataSessionStatus } from '@openliri/kernel';
import { STATE_MACHINES } from '@openliri/infra/state/engine/stateMachineCatalog';
import { SessionStatus as PersistedSessionStatus } from '@openliri/service/session/types/UnifiedSession';
import { CLIENT_STATE_VOCABULARY } from '../../../shared/stateVocabulary';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');
const byId = new Map(STATE_MACHINES.map((m) => [m.id, m]));

describe('R09-012 前后端状态词汇一致性', () => {
  it('词汇表非空（防筛选失效空跑）', () => {
    expect(CLIENT_STATE_VOCABULARY.length).toBeGreaterThanOrEqual(2);
  });

  for (const entry of CLIENT_STATE_VOCABULARY) {
    it(`${entry.machineId}：机器存在、前端文件存在、取值可解释`, () => {
      const machine = byId.get(entry.machineId);
      expect(machine, `目录缺机器: ${entry.machineId}`).toBeDefined();
      expect(
        existsSync(join(REPO_ROOT, entry.clientFile)),
        `前端文件不存在: ${entry.clientFile}`
      ).toBe(true);

      const states = new Set(machine!.states);
      const unmapped: string[] = [];
      const blankReasons: string[] = [];

      for (const value of entry.values) {
        const uiOnlyReason = entry.uiOnly?.[value];
        if (uiOnlyReason !== undefined) {
          if (uiOnlyReason.trim().length === 0) blankReasons.push(value);
          continue;
        }
        const mapped = entry.aliases?.[value] ?? value;
        if (!states.has(mapped)) unmapped.push(`${value}→${mapped}`);
      }

      expect({ machineId: entry.machineId, unmapped }).toEqual({
        machineId: entry.machineId,
        unmapped: [],
      });
      expect({ machineId: entry.machineId, blankReasons }).toEqual({
        machineId: entry.machineId,
        blankReasons: [],
      });
    });
  }

  /**
   * 2026-12-02：会话 10 态词表三端同集。
   *
   * 该词表此前只在 `scripts/state-machine-allowlist.json` 豁免：kernel 的
   * `DataSessionStatus`（DB 契约）、service 的 `UnifiedSession.SessionStatus`（持久化视图）、
   * client 的 `SessionStatus`（展示投影）各写一份，任一端增删都无人发现。
   * 这里把三者与 `stateVocabulary` 登记值锁定为同一集合 —— 新增状态必须三端同步登记。
   */
  it('sessionState：会话 10 态词表三端同集', () => {
    const entry = CLIENT_STATE_VOCABULARY.find(
      (v) => v.machineId === 'sessionState'
    );
    expect(entry, '缺少 sessionState 词汇登记').toBeDefined();

    const kernelValues = Object.values(DataSessionStatus).sort();
    const persistedValues = Object.values(PersistedSessionStatus).sort();
    expect(persistedValues).toEqual(kernelValues);

    // 前端是 TS 类型联合（无运行时导出）⇒ 源码读取取值（与目录的 source-read 口径一致）
    const clientSrc = readFileSync(
      join(REPO_ROOT, 'client/src/types/session.ts'),
      'utf8'
    );
    const union = /export type SessionStatus\s*=([\s\S]*?);/.exec(clientSrc);
    expect(union, '找不到 client SessionStatus 类型定义').not.toBeNull();
    const clientValues = [...union![1].matchAll(/"([^"]+)"/g)]
      .map((m) => m[1])
      .sort();
    expect(clientValues).toEqual(kernelValues);

    expect([...(entry!.values ?? [])].sort()).toEqual(kernelValues);
  });
});
