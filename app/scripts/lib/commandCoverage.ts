/**
 * 命令治理门禁的**纯判据**（2026-11-29，§7.4）。
 *
 * 从 `scripts/lint-command-coverage.ts` 抽出，便于单测做负向自证；
 * 脚本与测试共用同一实现，避免"门禁逻辑只存在于脚本里、无法被测试覆盖"。
 */
import type { CommandSpec } from '../../../packages/infra/src/security/patterns/commandSpecs';

/** 命令名归一：trim + 小写（历史表存在 `'fdisk '` 这类尾随空格写法） */
export function normalizeCommandName(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * 危险族登记判据（§7.4）。
 *
 * 返回**问题清单**（空 = 通过）：
 *  ① `DANGEROUS_BASE_COMMANDS` 的每个命令必须在 `COMMAND_SPECS` 登记（token / equivalents）；
 *  ② 登记条目必须声明 `kind`；
 *  ③ 不得把危险族误标为 `read`（否则审批/硬拦被削弱）。
 */
export function findDangerousCoverageProblems(
  specs: readonly CommandSpec[],
  dangerousCommands: readonly string[]
): string[] {
  const specByName = new Map<string, CommandSpec>();
  for (const spec of specs) {
    for (const name of [spec.token, ...(spec.equivalents ?? [])]) {
      if (typeof name !== 'string' || name.trim() === '') continue;
      specByName.set(normalizeCommandName(name), spec);
    }
  }

  const unregistered = dangerousCommands.filter(
    (cmd) => !specByName.has(normalizeCommandName(cmd))
  );
  const withoutKind = dangerousCommands.filter((cmd) => {
    const spec = specByName.get(normalizeCommandName(cmd));
    return spec !== undefined && !spec.kind;
  });
  const markedRead = dangerousCommands.filter(
    (cmd) => specByName.get(normalizeCommandName(cmd))?.kind === 'read'
  );

  const problems: string[] = [];
  if (unregistered.length > 0) {
    problems.push(
      `危险族未在 COMMAND_SPECS 登记：${unregistered.join(', ')}` +
        '（新增危险命令必须同批登记语义 kind）'
    );
  }
  if (withoutKind.length > 0) {
    problems.push(
      `危险族缺少 kind：${withoutKind.join(', ')}（不得只登记 token）`
    );
  }
  if (markedRead.length > 0) {
    problems.push(
      `危险族被误标为 read：${markedRead.join(', ')}（会削弱审批/硬拦）`
    );
  }
  return problems;
}
