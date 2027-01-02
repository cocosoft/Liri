/**
 * R09-006 状态机登记豁免清单**自洽守卫**（状态机规范管理方案 阶段 1.4，2026-10-12）。
 *
 * `lint:arch` 的 R09-006 保证「候选 ⊆ 目录 ∪ 豁免」；本测试补另一半：**豁免条目本身必须真实、带理由、不陈旧**
 * （否则清单会退化为"随手加一行"的垃圾桶，门禁形同虚设）。
 *
 * 断言：
 * ① 每条豁免的 `file` 真实存在，且 `exportName` **确实**由该文件导出（陈旧豁免 ⇒ 红，须删除）；
 * ② 每条豁免必须带 `reason`（"显式且附理由" = 阶段 1.4 验收口径）；
 * ③ 豁免键唯一（无重复登记）；
 * ④ 豁免**不得**与定义目录的 `verifyRef` 锚点重复（同一 `file#exportName` 只能有一处登记）。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STATE_MACHINES } from '@openliri/infra/state/engine/stateMachineCatalog';
import {
  ALLOWLIST_CATEGORIES,
  evaluateAllowlistRatchet,
  type StateMachineAllowlistBaseline,
  type StateMachineAllowlistEntry,
} from '../../../scripts/state-machine-allowlist-core.js';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');
const ALLOWLIST = join(REPO_ROOT, 'scripts', 'state-machine-allowlist.json');
const RATCHET_BASELINE = join(
  REPO_ROOT,
  '.trae',
  'architecture',
  'state-machine-allowlist-baseline.json'
);

interface Exemption extends StateMachineAllowlistEntry {
  file: string;
  exportName: string;
  reason?: string;
}

const exemptions = (
  JSON.parse(readFileSync(ALLOWLIST, 'utf8')) as { exemptions: Exemption[] }
).exemptions;

/** 该文件是否**导出**了 `exportName`（enum / const / type 声明） */
function isExported(file: string, exportName: string): boolean {
  const src = readFileSync(join(REPO_ROOT, file), 'utf8');
  const escaped = exportName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `^export\\s+(?:enum|const|type)\\s+${escaped}\\b`,
    'm'
  ).test(src);
}

describe('R09-006 状态机豁免清单守卫（阶段 1.4）', () => {
  it('清单非空且每条豁免带 reason（"显式且附理由"）', () => {
    expect(exemptions.length).toBeGreaterThan(0);
    for (const e of exemptions) {
      expect(e.file.length).toBeGreaterThan(0);
      expect(e.exportName.length).toBeGreaterThan(0);
      expect((e.reason ?? '').trim().length).toBeGreaterThan(0);
    }
  });

  it('豁免条目真实有效：文件存在且确实导出该符号（不陈旧）', () => {
    const stale: string[] = [];
    for (const e of exemptions) {
      if (!existsSync(join(REPO_ROOT, e.file))) {
        stale.push(`${e.file} —— 文件不存在`);
        continue;
      }
      if (!isExported(e.file, e.exportName)) {
        stale.push(`${e.file}#${e.exportName} —— 该文件未导出此符号`);
      }
    }
    expect(stale).toEqual([]);
  });

  it('豁免键唯一（无重复登记）', () => {
    const keys = exemptions.map((e) => `${e.file}#${e.exportName}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('豁免与定义目录**不重叠**（同一 file#exportName 只登记一处）', () => {
    const anchors = new Set(
      STATE_MACHINES.filter((m) => m.verifyRef).map((m) =>
        `${m.verifyRef!.module}#${m.verifyRef!.exportName}`.toLowerCase()
      )
    );
    const overlapped = exemptions
      .map((e) => `${e.file}#${e.exportName}`)
      .filter((k) => anchors.has(k.toLowerCase()));
    expect(overlapped).toEqual([]);
  });

  it('SM-0 分类完备：type-union 豁免均有合法 category / owner / reason', () => {
    const typeUnions = exemptions.filter((e) => e.kind === 'type-union');
    expect(typeUnions.length).toBeGreaterThan(0);
    for (const e of typeUnions) {
      expect(
        ALLOWLIST_CATEGORIES as readonly string[],
        `${e.file}#${e.exportName} category 非法`
      ).toContain(e.category);
      expect(
        (e.owner ?? '').trim().length,
        `${e.file}#${e.exportName} 缺 owner`
      ).toBeGreaterThan(0);
      expect(
        (e.reason ?? '').trim().length,
        `${e.file}#${e.exportName} 缺 reason`
      ).toBeGreaterThan(0);
      if (e.category === 'to-migrate') {
        expect(
          ['P1', 'P2'],
          `${e.file}#${e.exportName} to-migrate 缺优先级`
        ).toContain(e.priority);
        expect(
          e.expiresOn ?? '',
          `${e.file}#${e.exportName} to-migrate 缺到期日`
        ).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
    }
  });

  it('SM-3 全部豁免均有 owner / reason / 复核到期日', () => {
    expect(exemptions.length).toBeGreaterThan(0);
    for (const e of exemptions) {
      const id = `${e.file}#${e.exportName}`;
      expect((e.owner ?? '').trim().length, `${id} 缺 owner`).toBeGreaterThan(
        0
      );
      expect((e.reason ?? '').trim().length, `${id} 缺 reason`).toBeGreaterThan(
        0
      );
      expect(e.expiresOn ?? '', `${id} 缺复核到期日`).toMatch(
        /^\d{4}-\d{2}-\d{2}$/
      );
    }
  });

  it('SM-3 豁免清单棘轮不超基线（只减不增；to-migrate 未过期）', () => {
    const baseline = JSON.parse(
      readFileSync(RATCHET_BASELINE, 'utf8')
    ) as StateMachineAllowlistBaseline;
    const violations = evaluateAllowlistRatchet(exemptions, baseline);
    expect(violations).toEqual([]);
  });

  it('SM-3 棘轮负向自证：超基线 / to-migrate 到期必报违规', () => {
    const baseline: StateMachineAllowlistBaseline = {
      version: 1,
      maxExemptions: 1,
      maxTypeUnionExemptions: 1,
      maxToMigrate: 1,
    };
    const entries: StateMachineAllowlistEntry[] = [
      {
        file: 'a.ts',
        exportName: 'AState',
        kind: 'type-union',
        category: 'to-migrate',
        owner: 'x',
        priority: 'P2',
        expiresOn: '2027-06-30',
        reason: 'r',
      },
      {
        file: 'b.ts',
        exportName: 'BState',
        kind: 'type-union',
        category: 'to-migrate',
        owner: 'x',
        priority: 'P2',
        expiresOn: '2027-06-30',
        reason: 'r',
      },
    ];
    const violations = evaluateAllowlistRatchet(
      entries,
      baseline,
      '2027-01-02'
    );
    expect(violations.some((v) => v.includes('豁免总数'))).toBe(true);
    expect(violations.some((v) => v.includes('type-union'))).toBe(true);
    expect(violations.some((v) => v.includes('to-migrate'))).toBe(true);

    const expired = evaluateAllowlistRatchet(
      [entries[0]],
      { ...baseline, maxExemptions: 10, maxTypeUnionExemptions: 10 },
      '2027-07-01'
    );
    expect(expired.some((v) => v.includes('已到期'))).toBe(true);

    const missingOwner = evaluateAllowlistRatchet(
      [
        {
          file: 'c.ts',
          exportName: 'CState',
          kind: 'type-union',
          category: 'domain-local',
          expiresOn: '2027-06-30',
          reason: 'r',
        },
      ],
      {
        ...baseline,
        maxExemptions: 10,
        maxTypeUnionExemptions: 10,
        maxToMigrate: 0,
      },
      '2027-01-02'
    );
    expect(missingOwner.some((v) => v.includes('缺少 owner'))).toBe(true);

    const nonMigrateExpired = evaluateAllowlistRatchet(
      [
        {
          file: 'd.ts',
          exportName: 'DState',
          kind: 'type-union',
          category: 'domain-local',
          owner: 'x',
          expiresOn: '2020-01-01',
          reason: 'r',
        },
      ],
      {
        ...baseline,
        maxExemptions: 10,
        maxTypeUnionExemptions: 10,
        maxToMigrate: 0,
      },
      '2027-01-02'
    );
    expect(nonMigrateExpired.some((v) => v.includes('已到期'))).toBe(true);
  });
});
