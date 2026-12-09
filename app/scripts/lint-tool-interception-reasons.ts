/**
 * lint-tool-interception-reasons.ts — 工具拦截 reason 码**双向对账**（P2-2 / G7，2026-11-22）
 *
 * 判据（fail-closed）：
 * 1. 扫描面（由 `INTERCEPTION_REASON_SOURCES` 派生）里出现的 `reason: '<code>'` 必须已登记；
 * 2. 登记表里的每个码必须在扫描面真实存在（防僵尸登记）；
 * 3. 登记来源文件未纳入扫描 ⇒ 失败（防止"登记了但没人扫"）。
 *
 * 边界：bash 域由 `tools/bash/commandGateRegistry.ts` 单独对账，本脚本不重复。
 *
 * 用法：`bun run lint:tool-interception-reasons`（CI 静态检查 job 与 `bun run ci`）
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  INTERCEPTION_REASON_SOURCES,
  validateInterceptionReasons,
} from '../src/tools/governance/interceptionReasons';
// 2026-11-28（11-26 盘点 §7.6）：powershell 安全门登记表 —— 与 bash 的 commandGateRegistry 对称
import {
  PS_GATES,
  PS_GATE_CODES,
  PS_GATE_ORDER,
  listPowerShellGateCodes,
} from '@openliri/tool-runtime/PowerShellTool/powerShellGateRegistry';

const REPO_ROOT = resolve(import.meta.dir, '..', '..');
const PS_TOOL_FILE =
  'packages/tool-runtime/src/tool-runtime/PowerShellTool/PowerShellTool.ts';

/**
 * powershell 域对账（fail-closed）：
 * - 源码里**不得**出现裸 `code: '<码>'`（必须走 `PS_GATE_CODES`）；
 * - 每个 `PS_GATE_CODES` 常量必须有使用点（防僵尸登记）；
 * - 登记码集合 == 常量表值集合；门顺序唯一递增。
 */
function validatePowerShellGates(): string[] {
  const errors: string[] = [];
  let text: string;
  try {
    text = readFileSync(resolve(REPO_ROOT, PS_TOOL_FILE), 'utf8');
  } catch (error) {
    return [
      `读取 ${PS_TOOL_FILE} 失败：${error instanceof Error ? error.message : String(error)}（不得当作通过）`,
    ];
  }

  for (const match of text.matchAll(/\bcode:\s*'([A-Z_]+)'/g)) {
    errors.push(
      `${PS_TOOL_FILE} 出现未登记的字面量 code: '${match[1]}'（拦截码必须走 PS_GATE_CODES）`
    );
  }

  const registered = new Set(listPowerShellGateCodes());
  for (const [key, code] of Object.entries(PS_GATE_CODES)) {
    if (!registered.has(code)) {
      errors.push(`PS_GATE_CODES.${key} 的码 ${code} 未在 PS_GATES 登记`);
    }
    if (!text.includes(`PS_GATE_CODES.${key}`)) {
      errors.push(
        `登记项 PS_GATE_CODES.${key} 在 ${PS_TOOL_FILE} 中无使用点（僵尸登记）`
      );
    }
  }

  const orders = PS_GATE_ORDER.map((id) => PS_GATES[id].order);
  if (
    new Set(orders).size !== orders.length ||
    orders.join(',') !== [...orders].sort((a, b) => a - b).join(',')
  ) {
    errors.push('PS_GATES 的 order 必须唯一递增');
  }
  return errors;
}

function main(): number {
  const sources: Array<{ file: string; text: string }> = [];
  for (const { file } of INTERCEPTION_REASON_SOURCES) {
    try {
      sources.push({
        file,
        text: readFileSync(resolve(REPO_ROOT, file), 'utf8'),
      });
    } catch (error) {
      console.error(
        `❌ [tool-interception-reasons] 读取扫描面失败：${file}（${error instanceof Error ? error.message : String(error)}）`
      );
      return 1;
    }
  }

  const errors = [
    ...validateInterceptionReasons(sources),
    ...validatePowerShellGates(),
  ];
  console.log('=== 工具拦截 reason 码登记（G7） ===');
  console.log(
    `扫描 ${sources.length} 个源文件 · 登记 ${INTERCEPTION_REASON_SOURCES.length} 个来源 · powershell 门 ${PS_GATE_ORDER.length}`
  );
  if (errors.length > 0) {
    console.error(`❌ [tool-interception-reasons] ${errors.length} 项失败：`);
    for (const error of errors) console.error(`  - ${error}`);
    return 1;
  }
  console.log(
    '✅ 拦截 reason 码双向对账通过（shell 域：bash commandGateRegistry + powershell powerShellGateRegistry）'
  );
  return 0;
}

process.exit(main());
