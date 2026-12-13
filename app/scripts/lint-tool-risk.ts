/**
 * lint-tool-risk.ts — 工具**风险声明**门禁（PR-0，2026-10-23）
 *
 * 两道检查（都基于**真实实例化**，与 `gen-tool-names` 同口径）：
 * 1. **一致性**（ERROR）：声明为只读（`riskClass === 'read'` 或 `riskClassFor({})==='read'`）
 *    但 `isReadOnly({}) === false` ⇒ 视为"声明与实际相反"，直接失败；
 * 2. **未声明棘轮**（WARN + 新条目 ERROR）：派生结果为 `undeclared` 的工具必须登记在
 *    基线 `.trae/architecture/tool-risk-baseline.json`；**新增**未声明工具 ⇒ ERROR；
 * 3. **声明可达性**（ERROR，2026-10-23）：**非 `BaseTool`**（无 `getRiskClass()`）的工具若既没有
 *    `riskClass`/`riskClassFor`，`resolveRiskClass()` 在运行期只能判 `undeclared`
 *    （`TOOL_EFFECTS` 派生只存在于 `tools` 侧，infra 不感知）⇒ 与 `lint:tool-risk` 的派生结果
 *    **不一致**（实证：`write_project_file` 沙箱豁免因此永远进不去）。要求显式声明。
 *
 * 用法：
 *   bun run lint:tool-risk                   # 校验
 *   bun run lint:tool-risk --update-baseline # 用当前状态刷新基线（仅在有意识接受时）
 *
 * 边界：本脚本**只读**（不注册工具、不改运行时）；实例化失败的工具跳过并告警（不误杀）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// 变体层必须最先注入（同 gen-tool-names.ts：实例化内置工具会触发顶层 `feature()`
// 时序守卫 ⇒ 未注入即抛 CORE_VARIANT_FLAGS_NOT_INITIALIZED）
import '../src/bootstrap/initVariantFlags';
import { ToolFactory } from '../src/tools/ToolFactory';
import {
  getAllBuiltinToolLoaders,
  loadTools,
} from '../src/tools/utils/ToolManagerUtils';
import { deriveToolRiskClass } from '../src/tools/toolRiskClass';
import {
  CALENDAR_TOOL_GOVERNANCE,
  LOCAL_QUERY_TOOL_GOVERNANCE,
  MAIL_TOOL_GOVERNANCE,
  MEDIA_TOOL_GOVERNANCE,
  OFFICE_TOOL_GOVERNANCE,
} from '../src/tools/moduleToolGovernance';
import {
  WORKFLOW_TEMPLATE_TOOL_GOVERNANCE,
} from '../src/workspace/workflowTemplateToolGovernance';
import { registerRuntimeToolMeta } from '../src/tools/runtimeToolMeta';
import { installRuntimeToolRiskBridge } from '../src/tools/runtimeToolRiskBridge';
import {
  resolveRiskClass,
  isRuntimeRiskDestructive,
  RiskClass,
} from '@openliri/infra/permission/types/RiskClass';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASELINE_PATH = resolve(
  HERE,
  '..',
  '..',
  '.trae',
  'architecture',
  'tool-risk-baseline.json'
);

interface Baseline {
  note?: string;
  undeclared: string[];
}

/** 治理表 `riskClass` 声明 → 权限层应解析出的档位（逐项对拍，缺项即类型错误） */
const EXPECTED_RISK_BY_DECLARATION: Record<
  'read' | 'write' | 'external',
  RiskClass
> = {
  read: RiskClass.READ,
  write: RiskClass.WRITE_LOCAL,
  external: RiskClass.EXTERNAL,
};

function readBaseline(): Baseline {
  if (!existsSync(BASELINE_PATH)) return { undeclared: [] };
  try {
    const raw = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Baseline;
    return { undeclared: Array.isArray(raw.undeclared) ? raw.undeclared : [] };
  } catch {
    return { undeclared: [] };
  }
}

function writeBaseline(undeclared: string[]): void {
  mkdirSync(dirname(BASELINE_PATH), { recursive: true });
  const payload: Baseline = {
    note: 'PR-0 工具风险声明棘轮基线（派生为 undeclared 的工具）。新工具缺风险声明 ⇒ lint:tool-risk ERROR；随声明/下线逐项收敛。由 --update-baseline 生成，勿手改。',
    undeclared: [...undeclared].sort(),
  };
  writeFileSync(BASELINE_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

/**
 * 运行期注册工具（模块治理表）的覆盖检查（2026-12-13）
 *
 * ## 为什么必须加
 * 本脚本原先只 `getAllBuiltinToolLoaders()`（实测 73 个），而真机注册面 80 个 ——
 * `media_*` 等运行期工具**从未进过门禁**。后果：治理表写着 `read`，权限层却因
 * `undeclared` 每次调用都审批（真机实证 `media_info` / `media_qr_decode`）。
 *
 * ## 判据（与内建同口径）
 * ① 治理表声明经「登记 → 桥接 → `resolveRiskClass`」后必须**可达**且与声明同档；
 * ② `riskClass === 'read'` ⇔ `readOnly === true`（声明自相矛盾即红）。
 *
 * ## 覆盖范围（2026-12-13 补齐）
 * `LOCAL_QUERY_TOOL_GOVERNANCE`（会话侧短路工具）已迁入 `tools/moduleToolGovernance.ts`
 * 并纳入本审计：它们虽不经权限判定，但声明登记后仍可由 `resolveRiskClass()` 实测解析
 * ⇒ 与内建 / 其他模块工具同口径对拍（此前因从 chat 侧导入会加载编排大图而未纳入）。
 */
function auditRuntimeGovernance(): { issues: string[]; checked: number } {
  installRuntimeToolRiskBridge();
  const issues: string[] = [];
  const disposers: Array<() => void> = [];
  let checked = 0;

  const tables: Array<{
    rows: readonly (typeof MEDIA_TOOL_GOVERNANCE)[number][];
    defaultCategory: 'media' | 'assist' | 'calendar' | 'mail' | 'doc' | 'session';
  }> = [
    { rows: MEDIA_TOOL_GOVERNANCE, defaultCategory: 'media' },
    {
      rows: [WORKFLOW_TEMPLATE_TOOL_GOVERNANCE],
      defaultCategory: 'assist',
    },
    { rows: CALENDAR_TOOL_GOVERNANCE, defaultCategory: 'calendar' },
    { rows: MAIL_TOOL_GOVERNANCE, defaultCategory: 'mail' },
    { rows: OFFICE_TOOL_GOVERNANCE, defaultCategory: 'doc' },
    { rows: LOCAL_QUERY_TOOL_GOVERNANCE, defaultCategory: 'session' },
  ];

  for (const { rows, defaultCategory } of tables) {
    for (const gov of rows) {
      checked += 1;
      disposers.push(
        registerRuntimeToolMeta(gov.name, {
          category: gov.category ?? defaultCategory,
          pack: gov.pack ?? gov.module,
          riskClass: gov.riskClass,
          readOnly: gov.readOnly,
          destructive: gov.destructive,
        })
      );

      const risk = resolveRiskClass({ name: gov.name }, {});
      const expected = EXPECTED_RISK_BY_DECLARATION[gov.riskClass];
      if (risk !== expected) {
        issues.push(
          `${gov.name}: 治理表 riskClass=${gov.riskClass} ⇒ 权限层解析为 ${risk}（桥接未生效或声明不可达）`
        );
      }
      if ((gov.riskClass === 'read') !== gov.readOnly) {
        issues.push(
          `${gov.name}: riskClass=${gov.riskClass} 与 readOnly=${gov.readOnly} 自相矛盾`
        );
      }
      // 破坏性必须如实透传：删除类若在权限层读不到 destructive，会被「无规则即放行」静默放行。
      if (isRuntimeRiskDestructive(gov.name) !== (gov.destructive === true)) {
        issues.push(
          `${gov.name}: destructive=${gov.destructive === true} 未如实透传到权限层`
        );
      }
    }
  }

  for (const dispose of disposers) dispose();
  return { issues, checked };
}

function main(): number {
  const update = process.argv.includes('--update-baseline');
  const factory = new ToolFactory();
  const tools = loadTools(factory, getAllBuiltinToolLoaders());

  const undeclared: string[] = [];
  const inconsistencies: string[] = [];
  const readOnlyViolations: string[] = [];
  const skipped: string[] = [];

  for (const tool of tools) {
    try {
      const risk = deriveToolRiskClass(tool, {});
      if (risk === 'undeclared') undeclared.push(tool.name);

      const declared = (() => {
        if (tool.riskClass) return tool.riskClass;
        try {
          return tool.riskClassFor?.({});
        } catch {
          return undefined;
        }
      })();
      const declaredRead = declared === 'read';
      const readOnly = (() => {
        try {
          return tool.isReadOnly({});
        } catch {
          return undefined;
        }
      })();
      if (declaredRead && readOnly === false) {
        inconsistencies.push(
          `${tool.name}: 声明 read 但 isReadOnly()===false（声明与实际相反）`
        );
      }

      // 3. 声明可达性（2026-10-23）：非 BaseTool 必须显式声明风险，
      //    否则 `resolveRiskClass()` 在运行期判 `undeclared`（TOOL_EFFECTS 派生 infra 看不见）。
      const hasRuntimeDeclaration =
        Boolean(tool.riskClass) ||
        typeof tool.riskClassFor === 'function' ||
        typeof (tool as { getRiskClass?: unknown }).getRiskClass === 'function';
      if (!hasRuntimeDeclaration && risk !== 'undeclared') {
        inconsistencies.push(
          `${tool.name}: 非 BaseTool 且未声明 riskClass/riskClassFor ⇒ 运行期被判 undeclared（与派生 ${risk} 不一致）`
        );
      }
      // 4. 只读动作声明审计（2026-12-02，方案 §11 P2-3）：
      //    混合工具的 `action` / `op` 枚举里，`isReadOnly({action}) === true`
      //    ⇒ 风险派生必须是 `read`。否则只读动作仍会进审批（实证：browser.get_content）。
      if (typeof tool.isReadOnly === 'function') {
        for (const param of tool.params ?? []) {
          if (param.name !== 'action' && param.name !== 'op') continue;
          const values = param.enum;
          if (!Array.isArray(values)) continue;
          for (const value of values) {
            const input: Record<string, unknown> = { [param.name]: value };
            let readOnly: boolean | undefined;
            try {
              readOnly = tool.isReadOnly(input);
            } catch {
              // @ignore-catch — 自报异常视为未声明（与 deriveToolRiskClass 同口径）
              continue;
            }
            if (readOnly !== true) continue;
            const actionRisk = deriveToolRiskClass(tool, input);
            if (actionRisk !== 'read') {
              readOnlyViolations.push(
                `${tool.name}.${param.name}=${value} ⇒ 派生 ${actionRisk}（应为 read）`
              );
            }
          }
        }
      }
    } catch (e) {
      skipped.push(`${tool.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 5. 运行期注册工具（模块治理表）——扫描面补齐，堵住「内建 73 / 真机 80」盲区
  const runtimeAudit = auditRuntimeGovernance();

  if (update) {
    writeBaseline(undeclared);
    console.log(
      `[lint-tool-risk] 基线已更新：undeclared=${undeclared.length} → ${BASELINE_PATH}`
    );
    return 0;
  }

  const baseline = new Set(readBaseline().undeclared);
  const newUndeclared = undeclared.filter((n) => !baseline.has(n));
  const fixed = [...baseline].filter((n) => !undeclared.includes(n));

  console.log('=== 工具风险声明门禁（PR-0） ===');
  console.log(
    `实测工具 ${tools.length} 个 · undeclared ${undeclared.length} · 基线 ${baseline.size} · 一致性违规 ${inconsistencies.length} · 只读动作违规 ${readOnlyViolations.length}`
  );
  console.log(
    `运行期治理表 ${runtimeAudit.checked} 项 · 违规 ${runtimeAudit.issues.length}（经 runtimeToolMeta → 权限层实测解析）`
  );
  if (skipped.length > 0) {
    console.warn(`[WARN] 实例化失败已跳过 ${skipped.length} 个：\n  ${skipped.join('\n  ')}`);
  }
  if (undeclared.length > 0) {
    console.log(`undeclared: ${undeclared.sort().join(', ')}`);
  }
  if (fixed.length > 0) {
    console.log(
      `ℹ️ 已收敛（可从基线移除）：${fixed.join(', ')} —— 建议 --update-baseline`
    );
  }
  for (const item of inconsistencies) {
    console.error(`[ERROR] ${item}`);
  }
  for (const name of newUndeclared) {
    console.error(
      `[ERROR] 新增未声明风险的工具：${name}（请声明 riskClass / riskClassFor，或加入基线并说明理由）`
    );
  }
  for (const item of readOnlyViolations) {
    console.error(
      `[ERROR] 只读动作未声明为 read：${item}（请在 riskClassFor 中按动作分档）`
    );
  }
  for (const item of runtimeAudit.issues) {
    console.error(`[ERROR] 运行期治理声明不可达：${item}`);
  }

  if (
    inconsistencies.length > 0 ||
    newUndeclared.length > 0 ||
    readOnlyViolations.length > 0 ||
    runtimeAudit.issues.length > 0
  ) {
    console.error('存在 ERROR 级别违规，请修复后重新提交。');
    return 1;
  }
  console.log(
    '✅ 通过（无新增未声明、无声明/实际相反、无只读动作误派生、运行期治理声明可达）'
  );
  return 0;
}

process.exit(main());
