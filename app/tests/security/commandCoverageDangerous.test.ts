// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * §7.4（2026-11-29）：危险族登记棘轮 —— 负向自证。
 *
 * 门禁要求（`app/scripts/lint-command-coverage.ts` 调用的纯判据）：
 *  ① `DANGEROUS_BASE_COMMANDS` 每个命令都要在 `COMMAND_SPECS` 登记；
 *  ② 登记条目必须有 `kind`；
 *  ③ 不得误标为 `read`。
 *
 * 背景：`requiresApprovalDespiteSandbox` 依赖 `DANGEROUS_BASE_COMMANDS`；
 * 词表外的破坏性命令会被判"沙箱可覆盖"⇒ 免审批。此前门禁只校验 `kind` 覆盖，
 * 不校验"危险族是否登记"，新增危险族不会触发任何提醒。
 */

import { describe, expect, it } from 'bun:test';
import {
  findDangerousCoverageProblems,
  normalizeCommandName,
} from '../../scripts/lib/commandCoverage';
import {
  COMMAND_SPECS,
  type CommandSpec,
} from '../../../packages/infra/src/security/patterns/commandSpecs';
import { DANGEROUS_BASE_COMMANDS } from '../../../packages/infra/src/security/patterns/dangerousCommands';

describe('§7.4 危险族登记判据', () => {
  it('真实表 ⇒ 无问题（危险族已全部登记且带 kind）', () => {
    expect(
      findDangerousCoverageProblems(COMMAND_SPECS, [...DANGEROUS_BASE_COMMANDS])
    ).toEqual([]);
  });

  it('未登记 ⇒ 报“未在 COMMAND_SPECS 登记”', () => {
    const specs: CommandSpec[] = [{ token: 'mkfs', kind: 'priv' }];
    const problems = findDangerousCoverageProblems(specs, ['mkfs', 'dd']);
    expect(problems.some((p) => p.includes('未在 COMMAND_SPECS 登记'))).toBe(
      true
    );
    expect(problems.some((p) => p.includes('dd'))).toBe(true);
  });

  it('只登记不写 kind ⇒ 报“缺少 kind”', () => {
    const specs: CommandSpec[] = [{ token: 'dd' }];
    const problems = findDangerousCoverageProblems(specs, ['dd']);
    expect(problems.some((p) => p.includes('缺少 kind'))).toBe(true);
  });

  it('误标为 read ⇒ 报“被误标为 read”', () => {
    const specs: CommandSpec[] = [{ token: 'dd', kind: 'read' }];
    const problems = findDangerousCoverageProblems(specs, ['dd']);
    expect(problems.some((p) => p.includes('被误标为 read'))).toBe(true);
  });

  it('等价写法与尾随空格同样算已登记（trim + 小写）', () => {
    expect(normalizeCommandName(' Fdisk ')).toBe('fdisk');
    const specs: CommandSpec[] = [
      { token: 'FDISK ', equivalents: ['sfdisk'], kind: 'priv' },
    ];
    expect(findDangerousCoverageProblems(specs, ['fdisk', 'sfdisk'])).toEqual(
      []
    );
  });
});
