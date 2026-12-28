// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * P1「可解释性」报表测试（2026-10-16，方案 `dev_docs/20261016/工具可见性治理方案-20261016.md`）
 *
 * 四个目标：
 *   ① **覆盖面**：90 个常量名全覆盖、无重复、稳定排序（可 diff）
 *   ② **自洽**：`hidden` 必带原因；`visible` 的原因或为空、或仅 `mandatory`
 *   ③ **与真实裁剪同口径**：对**全部生效工具名**逐一交叉断言
 *      `report.visibleByDefault === (filterToolsByTask([{name}], taskType).length === 1)`
 *      —— 这条是本模块的**防漂移主闸**：报表一旦与 `filterToolsByTask` 分家即红
 *   ④ **判词可归因**：归档 / 未登记类别 / 不在白名单 / 未进生成物 / 恒保留 五类各自命中
 *
 * ⚠️ 本测试**不手写**任何工具名单（除 `ARCHIVED_MISC_TOOLS` / `MANDATORY_TOOLS` 这两个真源），
 * 一律从常量表 / 生成物 / 报表自身派生（CS01）。
 */

import { describe, expect, it } from 'bun:test';
import {
  ARCHIVED_MISC_TOOLS,
  CAPABILITY_PACKS,
  getMandatoryTools,
  filterToolsByTask,
} from '../../src/tools/toolCategories';
import {
  registerRuntimeToolMeta,
  resetRuntimeToolMetaForTest,
} from '../../src/tools/runtimeToolMeta';
import { isToolEnabledByGate } from '@openliri/tool-runtime';
import {
  LEGACY_ALIAS_TOOL_NAMES,
  TOOL_NAME_CONSTANTS,
} from '../../src/tools/toolNameConstants';
import { TOOL_EFFECTS, resolveToolEffect } from '../../src/tools/toolEffects';
import { TOOL_RISK_CLASSES } from '../../src/tools/toolRiskClass.generated';
import { TOOL_RISK_PER_ACTION } from '../../src/tools/toolRiskClass.generated';
import { TOOL_NAMES } from '@openliri/infra/constants/toolNames.generated';
import {
  attachToolDescriptions,
  isKnownToolCategory,
  resolveToolVisibilityReport,
} from '../../src/tools/toolVisibilityReport';
import type { ToolVisibilityReport } from '../../src/tools/toolVisibilityReport';
import type { SharedToolVisibilityEntry } from '@shared/types';

// P1（2026-10-30）：alias-only 旧名（合并工具的旧名）不进报表 ⇒ 期望名字域同步排除
const ALL_NAMES = Object.values(TOOL_NAME_CONSTANTS).filter(
  (n) => !(LEGACY_ALIAS_TOOL_NAMES as readonly string[]).includes(n)
);
// 避免其他测试文件遗留的运行期工具登记污染本文件的静态口径断言。
resetRuntimeToolMetaForTest();
const report = resolveToolVisibilityReport();
const byName = new Map<string, ToolVisibilityReport>(
  report.map((r) => [r.name, r])
);

describe('P1 工具可见性报表', () => {
  it('覆盖全部常量名（排除 alias-only 旧名）· 名字唯一 · 升序稳定', () => {
    expect(report.length).toBe(ALL_NAMES.length);
    expect(new Set(report.map((r) => r.name)).size).toBe(ALL_NAMES.length);
    const sorted = [...report.map((r) => r.name)].sort();
    expect(report.map((r) => r.name)).toEqual(sorted);
  });

  it('自洽：hidden 必带原因；visible 的原因或为空、或仅 mandatory', () => {
    for (const r of report) {
      if (r.effective === 'hidden') {
        expect(r.visibleByDefault).toBe(false);
        expect(r.reasons.length).toBeGreaterThan(0);
      } else {
        expect(r.visibleByDefault).toBe(true);
        const nonMandatory = r.reasons.filter((x) => x !== 'mandatory');
        expect(nonMandatory).toEqual([]);
      }
    }
  });

  it('与 filterToolsByTask 全量交叉一致（防口径漂移的主闸）', () => {
    // 只对**生效面**（生成物 75）交叉：它们才可能真的进工具清单
    for (const name of TOOL_NAMES) {
      const entry = byName.get(name);
      expect(entry).toBeDefined();
      const kept = filterToolsByTask([{ name }], 'default').length === 1;
      expect(entry!.visibleByDefault).toBe(kept);
    }
  });

  /**
   * #541：编码 / 代理面默认开启严格披露预算（25 项）⇒ 报表必须按**完整候选集**做同一裁剪，
   * 不能逐工具单测（单工具永远不会触发预算截断，导致被截断的工具被谎报为可见）。
   */
  it('严格披露预算：coding / agent 下与完整候选集 filterToolsByTask 全量一致', () => {
    const candidates = TOOL_NAMES.filter((n) => isToolEnabledByGate(n)).map(
      (name) => ({ name })
    );
    for (const taskType of ['coding', 'agent']) {
      const kept = new Set(
        filterToolsByTask(candidates, taskType).map((t) => t.name)
      );
      const taskReport = resolveToolVisibilityReport({ taskType });
      for (const name of TOOL_NAMES) {
        if (!isToolEnabledByGate(name)) continue;
        const entry = taskReport.find((r) => r.name === name);
        expect(entry).toBeDefined();
        expect({ taskType, name, visible: entry!.visibleByDefault }).toEqual({
          taskType,
          name,
          visible: kept.has(name),
        });
        if (!kept.has(name)) {
          expect(entry!.effective).toBe('hidden');
          expect(entry!.reasons.length).toBeGreaterThan(0);
        }
      }
      const droppedByBudget = taskReport.filter((r) =>
        r.reasons.includes('not-in-disclosure-budget')
      );
      expect(droppedByBudget.length).toBeGreaterThan(0);
      for (const r of droppedByBudget) {
        expect(r.visibleByDefault).toBe(false);
        expect(r.effective).toBe('hidden');
      }
    }
  });

  /**
   * #817：严格披露预算必须按本进程实际加载（runtimeLoaded）的候选集计算；
   * 未加载静态工具（如 MCP 关闭时的 mcp_tool）不应占用预算名额。
   */
  it('runtimeLoaded 参与严格预算：未加载静态工具不占名额', () => {
    const loaded = TOOL_NAMES.filter(
      (n) => isToolEnabledByGate(n) && n !== 'mcp_tool'
    );
    const runtimeLoaded = new Set(loaded);
    for (const taskType of ['coding', 'agent']) {
      const actualKept = new Set(
        filterToolsByTask(
          loaded.map((name) => ({ name })),
          taskType
        ).map((t) => t.name ?? '')
      );
      const taskReport = resolveToolVisibilityReport({
        taskType,
        runtimeLoaded,
      });
      for (const name of loaded) {
        const entry = taskReport.find((r) => r.name === name);
        expect(entry).toBeDefined();
        expect({ taskType, name, visible: entry!.visibleByDefault }).toEqual({
          taskType,
          name,
          visible: actualKept.has(name),
        });
      }
      if (taskType === 'coding') {
        expect(
          taskReport.find((r) => r.name === 'config')?.visibleByDefault
        ).toBe(actualKept.has('config'));
        expect(actualKept.has('config')).toBe(true);
      }
      if (taskType === 'agent') {
        expect(
          taskReport.find((r) => r.name === 'code_run')?.visibleByDefault
        ).toBe(actualKept.has('code_run'));
        expect(actualKept.has('code_run')).toBe(true);
      }
      // 未加载条目仍保留静态口径 + runtimeLoaded:false
      const mcp = taskReport.find((r) => r.name === 'mcp_tool');
      expect(mcp?.runtimeLoaded).toBe(false);
    }
  });

  /** #541：能力包关闭造成 hidden 时必须给出结构化原因（hidden 不得为空原因）。 */
  it('能力包关闭 ⇒ hidden 且原因为 capability-pack-off（不再空原因）', () => {
    const prev = process.env.FEATURE_TOOL_PACK_KNOWLEDGE;
    process.env.FEATURE_TOOL_PACK_KNOWLEDGE = 'false';
    try {
      const entry = resolveToolVisibilityReport({ taskType: 'coding' }).find(
        (r) => r.name === 'knowledge_save'
      );
      expect(entry).toBeDefined();
      expect(entry!.visibleByDefault).toBe(false);
      expect(entry!.effective).toBe('hidden');
      expect(entry!.reasons).toContain('capability-pack-off');
      expect(entry!.reasons.length).toBeGreaterThan(0);
    } finally {
      if (prev === undefined) delete process.env.FEATURE_TOOL_PACK_KNOWLEDGE;
      else process.env.FEATURE_TOOL_PACK_KNOWLEDGE = prev;
    }
  });

  it('恒保留集 ⇒ 可见且原因为 mandatory（即便类别不在白名单）', () => {
    for (const name of getMandatoryTools()) {
      const entry = byName.get(name);
      expect(entry).toBeDefined();
      expect(entry!.effective).toBe('visible');
      expect(entry!.reasons).toEqual(['mandatory']);
    }
  });

  it('未进生成物者 ⇒ conditional 且**恒不可见**（差集从生成物派生，不手写）', () => {
    const registered = new Set<string>(TOOL_NAMES);
    const notGenerated = ALL_NAMES.filter((n) => !registered.has(n));
    expect(notGenerated.length).toBeGreaterThan(0); // 现状 15 个
    for (const name of notGenerated) {
      const entry = byName.get(name);
      expect(entry!.registration).toBe('conditional');
      expect(entry!.reasons).toContain('conditional');
      expect(entry!.effective).toBe('hidden');
    }
    // 反向：生成物内的名字都不得被判 conditional
    for (const name of TOOL_NAMES) {
      expect(byName.get(name)!.registration).toBe('registered');
    }
  });

  it('未登记类别 ⇒ unregistered-category（且非归档）', () => {
    const unregistered = report.filter((r) =>
      r.reasons.includes('unregistered-category')
    );
    for (const r of unregistered) {
      expect(r.category).toBe('misc');
      expect(ARCHIVED_MISC_TOOLS.has(r.name)).toBe(false);
    }
  });

  it('任务白名单会改判：code 类在 coding 可见、在 default 不可见（类别从报表自取）', () => {
    // #541：coding 面受严格披露预算截断，须选一个预算内保留的 code 类工具作样本
    const codingKept = new Set<string>(
      filterToolsByTask(
        TOOL_NAMES.filter((n) => isToolEnabledByGate(n)).map((name) => ({
          name,
        })),
        'coding'
      ).map((t) => t.name ?? '')
    );
    const codeTool = resolveToolVisibilityReport().find(
      (r) =>
        r.category === 'code' &&
        r.registration === 'registered' &&
        codingKept.has(r.name)
    );
    expect(codeTool).toBeDefined();
    expect(codeTool!.effective).toBe('hidden'); // default 白名单无 'code'
    expect(codeTool!.reasons).toContain('not-in-task-whitelist');

    const inCoding = resolveToolVisibilityReport({ taskType: 'coding' }).find(
      (r) => r.name === codeTool!.name
    );
    expect(inCoding!.effective).toBe('visible');
  });

  it('extraCategories 会改判：追加 image 后 image 类工具转为可见', () => {
    const imgTool = report.find(
      (r) => r.category === 'image' && r.registration === 'registered'
    );
    expect(imgTool).toBeDefined();
    expect(imgTool!.effective).toBe('hidden'); // default 白名单无 'image'

    const withImage = resolveToolVisibilityReport({
      extraCategories: ['image'],
    }).find((r) => r.name === imgTool!.name);
    expect(withImage!.effective).toBe('visible');
  });

  it('纯函数：同参两次结果深相等（确定性）', () => {
    expect(resolveToolVisibilityReport()).toEqual(report);
    expect(
      resolveToolVisibilityReport({
        taskType: 'agent',
        extraCategories: ['not-a-category' as never],
      })
    ).toEqual(
      resolveToolVisibilityReport({
        taskType: 'agent',
        extraCategories: ['not-a-category' as never],
      })
    );
  });

  it('isKnownToolCategory：只放行派生自 TASK_TOOL_CATEGORIES 的类别', () => {
    expect(isKnownToolCategory('image')).toBe(true);
    // `misc` 是 `getToolCategory()` 的**兜底类别**、从不出现在任何任务白名单里
    // ⇒ 不作为合法入参放行（否则等于给"未登记/归档"工具开一条旁路）
    expect(isKnownToolCategory('misc')).toBe(false);
    expect(isKnownToolCategory('not-a-category')).toBe(false);
    expect(isKnownToolCategory('')).toBe(false);
  });
});

/**
 * P3（2026-10-16）：设置页需要**风险分级**做二次确认 —— 报表的 `risk` 必须**派生**
 * （`TOOL_EFFECTS` × 既有 D5 纯函数 `deriveFromLegacyEffects`），不得新写一张风险表（CS01）。
 * 本块即"派生口径"的守卫：一旦有人在报表里手写风险映射即红。
 */
describe('P3 报表 risk：显式声明优先，其余派生自 TOOL_EFFECTS（D5）', () => {
  const EXPECTED: Record<string, 'low' | 'medium' | 'high'> = {
    none: 'low',
    local: 'medium',
    external: 'high',
  };
  /** 显式 `riskClass` → 展示档位（与报表 `RISK_LEVEL_OF_CLASS` 同口径） */
  const EXPECTED_BY_CLASS: Record<
    string,
    'low' | 'medium' | 'high' | 'unknown'
  > = {
    read: 'low',
    discuss: 'low',
    write: 'medium',
    shell: 'high',
    external: 'high',
    undeclared: 'unknown',
  };

  it('已声明效果的工具 ⇒ risk 与显式声明 / sideEffect 一一对应（全量交叉，不手写名单）', () => {
    let checked = 0;
    for (const [name, effect] of Object.entries(TOOL_EFFECTS)) {
      const entry = byName.get(name);
      if (!entry) continue; // 不在常量表者（如 tool_search）不属本报表名字域
      const explicit = TOOL_RISK_CLASSES[name];
      expect({ name, risk: entry.risk }).toEqual({
        name,
        risk: explicit
          ? EXPECTED_BY_CLASS[explicit]
          : EXPECTED[effect.sideEffect],
      });
      checked++;
    }
    expect(checked).toBeGreaterThan(50); // 防空转
  });

  it('ask_user_question 显式 discuss ⇒ 低风险（不再因 external effects 误标高风险）', () => {
    expect(TOOL_RISK_CLASSES.ask_user_question).toBe('discuss');
    expect(byName.get('ask_user_question')?.risk).toBe('low');
  });

  it('未声明效果者（conditional 影子工具）⇒ 判 unknown（未评估），不再兜底 high（PR-4）', () => {
    const undeclared = report.filter(
      (r) => resolveToolEffect(r.name) === undefined
    );
    expect(undeclared.length).toBeGreaterThan(0);
    for (const r of undeclared) {
      expect(r.risk).toBe('unknown');
      // 且必须带出"未接线原因 + 处置方向"（来自 shadowToolDispositions 登记表）
      expect(r.registration).toBe('conditional');
      expect(r.conditionalReason).toBeDefined();
      expect(r.disposition).toBeDefined();
    }
  });

  /**
   * **双端契约同源锁**（2026-10-16）：报表条目必须可赋给 `shared/types/tool-visibility.ts` 的
   * `SharedToolVisibilityEntry`（前端设置页即消费该类型）。若后端擅自改枚举/删字段/改语义，
   * **本行 typecheck 即红**（比运行时断言更早、更硬）。
   */
  it('契约同源：每条报表可赋给 shared 契约（类型不兼容 ⇒ 编译期失败）', () => {
    for (const r of report) {
      const asShared: SharedToolVisibilityEntry = r;
      expect(asShared.name).toBe(r.name);
      expect(asShared.reasons).toEqual(r.reasons);
    }
  });

  /**
   * 2026-12-02：**按操作分档**标记与生成物同源。
   *
   * `browser` / `computer_use` 的整工具 `risk=high` 只是最坏档（读动作实际按 `read` 放行）；
   * 报表必须带 `riskPerAction`，设置页才能显示「按操作」而非误导成"整工具都危险"。
   */
  it('按操作分档：browser / computer_use 带 riskPerAction，且与生成物一致', () => {
    for (const name of ['browser', 'computer_use']) {
      expect(byName.get(name)?.riskPerAction).toBe(true);
    }
    for (const r of report) {
      expect(r.riskPerAction === true).toBe(TOOL_RISK_PER_ACTION.has(r.name));
    }
  });

  /**
   * 2026-12-02：**运行期实况**与生成物口径分离 —— `registration` 只说明"在不在
   * `TOOL_NAMES`"，`runtimeLoaded` 说明"本进程是否真的注册"（flag / Provider 门控）。
   */
  it('runtimeLoaded：区分生成物有名字与本进程已注册；未传集合则不断言', () => {
    const withRuntime = resolveToolVisibilityReport({
      taskType: 'chat',
      runtimeLoaded: new Set(['bash']),
    });
    const by = new Map(withRuntime.map((r) => [r.name, r]));
    expect(by.get('bash')?.runtimeLoaded).toBe(true);
    // mcp_tool 在生成物里但当前进程未注册（MCP 未连接）⇒ false（设置页标"当前未加载"）
    expect(by.get('mcp_tool')?.runtimeLoaded).toBe(false);
    // 不传集合 ⇒ 报表不声称"已/未加载"
    expect(byName.get('bash')?.runtimeLoaded).toBeUndefined();
  });
  it('运行期工具声明 riskPerAction ⇒ 报表带出（不依赖生成物）', () => {
    const name = 'test_runtime_per_action_tool';
    const dispose = registerRuntimeToolMeta(name, {
      category: 'plugin',
      pack: 'test-plugin',
      riskClass: 'write',
      riskPerAction: true,
    });
    try {
      const entry = resolveToolVisibilityReport({ taskType: 'chat' }).find(
        (r) => r.name === name
      );
      expect(entry?.risk).toBe('medium');
      expect(entry?.riskPerAction).toBe(true);
    } finally {
      dispose();
    }
  });
});

describe('C-3b T3：工具描述附加（设置页展示半边）', () => {
  it('按名字附加描述；未命中项保持原样；空表返回原引用', () => {
    const base = resolveToolVisibilityReport();
    const descriptions = new Map<string, string>([
      ['file_read', '读取文件内容'],
    ]);
    const enriched = attachToolDescriptions(base, descriptions);

    expect(enriched.find((e) => e.name === 'file_read')?.description).toBe(
      '读取文件内容'
    );
    expect(
      enriched.find((e) => e.name === 'bash')?.description
    ).toBeUndefined();
    // 空表 ⇒ 原引用（零拷贝；调用方无需担心无谓 map）
    expect(attachToolDescriptions(base, new Map())).toBe(base);
  });

  it('不改变任何判定字段（描述只做展示 ⇒ 零行为变更）', () => {
    const base = resolveToolVisibilityReport({ taskType: 'coding' });
    const enriched = attachToolDescriptions(
      base,
      new Map<string, string>([['file_read', '读取文件内容']])
    );
    const withoutDescription = (r: ToolVisibilityReport) => ({
      ...r,
      description: undefined,
    });
    expect(enriched.map(withoutDescription)).toEqual(
      base.map(withoutDescription)
    );
  });
});

/**
 * P2（2026-11-21）：报表供设置页做**包分组 / 档位徽标** —— `pack` / `inProfiles` 必须与
 * `CAPABILITY_PACKS` **同源派生**（不另写映射），且不参与任何可见性判定。
 */
describe('P2 报表：能力包与档位归属', () => {
  it('包内工具的 pack / inProfiles 与 CAPABILITY_PACKS 逐条一致', () => {
    let checked = 0;
    for (const [pack, spec] of Object.entries(CAPABILITY_PACKS)) {
      for (const toolName of spec.tools) {
        const entry = byName.get(toolName);
        if (!entry) continue; // 运行期注册的 knowledge_* 不在常量表（名字域外）
        expect({ tool: toolName, pack: entry.pack }).toEqual({
          tool: toolName,
          pack,
        });
        expect({ tool: toolName, inProfiles: entry.inProfiles }).toEqual({
          tool: toolName,
          inProfiles: [...spec.defaultIn],
        });
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(10); // 防空转
  });

  it('不属任何包的工具 ⇒ 无 pack 且 inProfiles 为空（前端不渲染档位徽标）', () => {
    for (const name of ['file_read', 'bash', 'grep']) {
      const entry = byName.get(name)!;
      expect(entry.pack).toBeUndefined();
      expect(entry.inProfiles).toEqual([]);
    }
  });

  it('运行期插件工具 ⇒ pack = 插件 id、档位 = standard/full', () => {
    const dispose = registerRuntimeToolMeta('test_plugin_report_tool', {
      category: 'plugin',
      pack: 'my-plugin',
    });
    try {
      const entry = resolveToolVisibilityReport({ taskType: 'chat' }).find(
        (e) => e.name === 'test_plugin_report_tool'
      );
      expect(entry?.pack).toBe('my-plugin');
      expect(entry?.inProfiles).toEqual(['standard', 'full']);
    } finally {
      dispose();
    }
  });
});
