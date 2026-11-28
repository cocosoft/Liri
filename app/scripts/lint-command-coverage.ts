/**
 * lint-command-coverage — 命令语义覆盖率棘轮（P4，2026-11-12）
 *
 * 目的：命令治理的"未分类"部分只能**减少**，不能悄悄增加。
 *
 * 断言（fail-closed，任何异常 ⇒ exit 1）：
 *  ① 每条 `CommandSpec` 至少声明 `token` / `equivalents` / `readonlySubcommands` 之一；
 *  ② **未声明 `kind`** 的 spec 数量不得超过基线（新增条目必须带语义分类）；
 *  ③ （§7.4，2026-11-29）**危险族必须在语义表登记**：`DANGEROUS_BASE_COMMANDS` 的每个命令
 *     都要能在 `COMMAND_SPECS`（token / equivalents，按 trim + 小写比对）找到，且声明 `kind`
 *     且不得误标为 `read` —— 否则"新增危险命令族"不会触发任何棘轮，词表外破坏性命令
 *     会被判"沙箱可覆盖"而免审批。
 *
 * 运行：`bun run lint:command-coverage`（CI / 本地）
 */
import { COMMAND_SPECS } from '../../packages/infra/src/security/patterns/commandSpecs';
import { DANGEROUS_BASE_COMMANDS } from '../../packages/infra/src/security/patterns/dangerousCommands';
import { findDangerousCoverageProblems } from './lib/commandCoverage';

/**
 * 基线：P1b 从历史硬拦表迁入的存量条目（当时只按名字分档，没有语义分类）。
 * **只能下调** —— 每给一批条目补上 `kind`，就同步调低此值。
 */
const BASELINE_WITHOUT_KIND = 0;

const total = COMMAND_SPECS.length;
const withoutKind = COMMAND_SPECS.filter((spec) => !spec.kind);
const empty = COMMAND_SPECS.filter(
  (spec) =>
    !spec.token &&
    (spec.equivalents?.length ?? 0) === 0 &&
    !spec.readonlySubcommands
);

const problems: string[] = [];
if (empty.length > 0) {
  problems.push(
    `有 ${empty.length} 条 spec 既无 token、也无 equivalents / readonlySubcommands`
  );
}
if (withoutKind.length > BASELINE_WITHOUT_KIND) {
  problems.push(
    `未声明 kind 的 spec 增至 ${withoutKind.length}（基线 ${BASELINE_WITHOUT_KIND}）`
  );
}

/**
 * §7.4（2026-11-29）：危险族登记棘轮（纯判据见 `lib/commandCoverage.ts`）。
 *
 * 比对口径：命令名 **trim + 小写**（历史表里存在 `'fdisk '` 这类尾随空格写法）。
 */
const dangerousCommands = [...DANGEROUS_BASE_COMMANDS];
const dangerousProblems = findDangerousCoverageProblems(
  COMMAND_SPECS,
  dangerousCommands
);
problems.push(...dangerousProblems);

console.log(
  `[command-coverage] specs=${total} withoutKind=${withoutKind.length} baseline=${BASELINE_WITHOUT_KIND}` +
    ` dangerous=${dangerousCommands.length}`
);

if (problems.length > 0) {
  for (const problem of problems) console.error(`❌ ${problem}`);
  process.exit(1);
}
console.log('✅ [command-coverage] 语义覆盖率未退化');
