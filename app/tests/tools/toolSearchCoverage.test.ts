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
 * `tool_search` 检索覆盖面回归（2026-10-11 真机事故修复）。
 *
 * 事故：普通会话 `taskType:"default"` 的任务裁剪把 `bash`/`powershell` 从模型函数清单移除，
 * 而 `tool_search` 的**关键词分支只搜「延迟加载」工具** ⇒ 模型查 "execute shell command
 * bash …" 返回空 ⇒ 自述"环境无 shell 工具"，执行类任务无法验证产物（导出会话实证）。
 *
 * 锁定两条契约：
 *  1. 关键词分支覆盖**全量已注册工具**（含 alwaysLoad / 非延迟的内置工具）；
 *  2. 检索面**排除有意归档**工具（`ARCHIVED_MISC_TOOLS`，如 `computer_use`）——
 *     归档语义是"对模型永久不可见"，放宽检索不得成为绕过归档的旁路。
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { configManager } from '@openliri/infra/config';
import { ToolSearchTool } from '../../src/tools/ToolSearchTool/ToolSearchTool';
import { searchToolsWithKeywords } from '../../src/tools/ToolSearchTool/ToolSearchTool';
import { describeHiddenReasons } from '../../src/tools/ToolSearchTool/ToolSearchTool';
import { truncateToolDescription } from '../../src/tools/ToolSearchTool/ToolSearchTool';
import { stripNegatedSentences } from '../../src/tools/ToolSearchTool/ToolSearchTool';
import { createVfsFamilyTool } from '@openliri/tool-workspace';
import { createWorktreeFamilyTool } from '@openliri/tool-workspace';
import { createSkillFamilyTool } from '@openliri/tool-agent';
import { WriteProjectFileTool } from '@openliri/tool-workspace';
import { TodoWriteTool } from '@openliri/tool-task/TodoWriteTool/TodoWriteTool';
import { getToolRegistry } from '../../src/tools/ToolRegistry';
import { ARCHIVED_MISC_TOOLS } from '../../src/tools/toolCategories';
import { BUILTIN_TOOL_FACTORIES } from '../../src/tools/factories/builtinToolRegistry';
import { getBuiltinToolFactoryKeys } from '../../src/tools/utils/ToolManagerUtils';
import type { Tool } from '../../src/tools/types/Tool';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';
import type { ToolSearchOutput } from '../../src/tools/ToolSearchTool/schemas';

/** 单 token 名 ⇒ 关键词命中 `parsed.parts.includes(term)`（最高权重路径） */
const PROBE_NAME = 'zzzprobetool';
/** 有意归档工具名（须被检索面排除） */
const ARCHIVED_NAME = 'computer_use';

const registry = getToolRegistry();
let prevArchived: Tool | undefined;

function fakeTool(name: string, description: string): Tool {
  return {
    name,
    description,
    params: [],
    searchHint: description,
    isMcp: false,
    // 关键：**非延迟**（alwaysLoad）—— 修复前关键词分支只搜延迟工具 ⇒ 不可命中
    shouldDefer: false,
    alwaysLoad: true,
    isEnabled: () => true,
    isReadOnly: () => true,
    // 2026-11-23：`tool_search` 详情改从 `getInfo()` 读元数据（懒加载包装器同源口径）
    getInfo: () =>
      ({
        name,
        description,
        params: [],
        enabled: true,
        readOnly: true,
        destructive: false,
        concurrencySafe: true,
        deferred: false,
        alwaysLoad: true,
        interruptBehavior: 'block' as const,
      }) as unknown as ReturnType<Tool['getInfo']>,
    execute: async () => ({ data: 'ok' }),
  } as unknown as Tool;
}

const ctx = {} as unknown as ToolUseContext;

async function search(query: string): Promise<string[]> {
  const r = await new ToolSearchTool().execute({ query }, ctx);
  return (r.data as { matches: string[] }).matches;
}

beforeAll(() => {
  prevArchived = registry.getTool(ARCHIVED_NAME);
  registry.registerTool(fakeTool(PROBE_NAME, 'execute shell command probe'));
  registry.registerTool(fakeTool(ARCHIVED_NAME, 'control desktop computer'));
});

afterAll(() => {
  registry.unregisterTool(PROBE_NAME);
  registry.unregisterTool(ARCHIVED_NAME);
  // 若真实 `computer_use` 原本已注册，测试覆盖后需还原（避免污染同进程其它用例）
  if (prevArchived) registry.registerTool(prevArchived);
});

describe('tool_search 检索覆盖面（2026-10-11）', () => {
  it('非延迟的内置工具可被关键词命中（修复前只搜延迟工具 ⇒ 永远搜不到）', async () => {
    expect(await search(PROBE_NAME)).toContain(PROBE_NAME);
  });

  it('有意归档工具被排除在检索面外（归档机制仍生效）', async () => {
    // 2026-11-21：`computer_use` 已解除归档（改为功能开关控制）⇒ 此处**临时注入**一个
    // 归档名来锁定"归档 ⇒ 检索面排除"的机制本身，不再依赖某个具体工具是否归档。
    const archivedSet = ARCHIVED_MISC_TOOLS as unknown as Set<string>;
    archivedSet.add(ARCHIVED_NAME);
    try {
      expect(await search('computer')).not.toContain(ARCHIVED_NAME);
    } finally {
      archivedSet.delete(ARCHIVED_NAME);
    }
  });
});

/**
 * 2026-11-23：会话 `session_mwrf18pu00456e0f2b` 的回归清单（1/2/3/7/8 + 两条遗留项）。
 *
 * 现场痛点：`tool_search` 只回名字、空结果零诊断、旧名与裁剪对模型不可见。
 */
async function run(query: string): Promise<ToolSearchOutput> {
  const r = await new ToolSearchTool().execute({ query }, ctx);
  return r.data as ToolSearchOutput;
}

/**
 * 多组多词查询（清单 1：3 组）。
 *
 * 探针描述刻意**不含工具名** ⇒ 命中只能来自「完整工具名下划线归一」这条判据，
 * 防止用例被 `description` 里恰好写了工具名而"假通过"。
 */
const MULTI_WORD_GROUPS: readonly (readonly string[])[] = [
  ['doc_generate', 'pdf', 'image_generate'],
  ['web_fetch', 'web_search'],
  ['bash', 'powershell'],
];
const injectedProbes: string[] = [];

beforeAll(() => {
  for (const name of MULTI_WORD_GROUPS.flat()) {
    if (!registry.getTool(name)) {
      registry.registerTool(fakeTool(name, 'probe tool'));
      injectedProbes.push(name);
    }
  }
});

afterAll(() => {
  for (const name of injectedProbes) registry.unregisterTool(name);
});

describe('tool_search 可解释性（2026-11-23 回归清单）', () => {
  it('清单 1：多组多词查询全部命中（含 snake_case 全名归一）', async () => {
    for (const group of MULTI_WORD_GROUPS) {
      const out = await run(group.join(' '));
      for (const name of group) {
        expect(out.matches).toContain(name);
      }
    }
  });

  it('清单 2：命中项带 description + 必填参数（details）', async () => {
    const out = await run(PROBE_NAME);
    const detail = out.details?.find((d) => d.name === PROBE_NAME);
    expect(detail).toBeDefined();
    expect(typeof detail!.description).toBe('string');
    expect(Array.isArray(detail!.requiredParams)).toBe(true);
    expect(typeof detail!.autoDisclosed).toBe('boolean');
    expect(Array.isArray(detail!.notAutoDisclosedReasons)).toBe(true);
  });

  it('清单 3：未注册名返回结构化 reason（不再只有空数组）', async () => {
    const out = await run('select:zzz_no_such_tool_xyz');
    expect(out.matches).toEqual([]);
    expect(out.reason).toBe('not_registered');
    expect(out.diagnostics?.[0]?.reason).toBe('not_registered');
    expect(out.diagnostics?.[0]?.hint?.length ?? 0).toBeGreaterThan(0);
  });

  it('清单 8：旧名（alias-only）不返回可用结果，但解释为 alias', async () => {
    const out = await run('select:read_vfs');
    expect(out.matches).toEqual([]);
    expect(out.reason).toBe('alias');
    expect(out.hint).toContain('vfs');
  });

  it('P1（2026-11-23）：关键词空结果也给出结构化诊断（旧名词）', async () => {
    const out = await run('read_vfs');
    const diag = out.diagnostics?.find((d) => d.name === 'read_vfs');
    expect(diag?.reason).toBe('alias');
  });

  it('P1（2026-11-23）：诊断名字大小写归一（Music_Generate ⇒ declared_unregistered）', async () => {
    const out = await run('select:Music_Generate');
    expect(out.matches).toEqual([]);
    expect(out.reason).toBe('declared_unregistered');
  });

  /**
   * 会话复测（2026-11-23 13:49）：`TOOL_NAMES` 是生成物（不含运行期 flag），旧诊断把
   * `vfs`（VFS_ENABLED=false 未注册）误判为 task_filtered，并承诺"select 选中后可直接调用"。
   * 现已改为以真实注册表为准 ⇒ 必须落到 declared_unregistered，且不再承诺可调用。
   */
  it('P1（2026-11-23）：未注册的声明工具 ⇒ declared_unregistered（不再假承诺）', async () => {
    const out = await run('select:vfs');
    expect(out.matches).toEqual([]);
    expect(out.reason).toBe('declared_unregistered');
    expect(out.hint ?? '').not.toContain('可直接调用');
  });

  /** 会话复测：族工具的判别字段（op）在 schema 里 required=false ⇒ requiredParams 为空 */
  it('P1（2026-11-23）：族工具详情带出判别字段（op + 合法值）', async () => {
    const existing = registry.getTool('vfs');
    if (!existing) registry.registerTool(createVfsFamilyTool());
    try {
      const out = await run('select:vfs');
      const detail = out.details?.[0];
      expect(detail?.opParam?.name).toBe('op');
      expect(detail?.opParam?.values).toEqual(
        expect.arrayContaining(['read', 'list', 'stat', 'write'])
      );
    } finally {
      if (!existing) registry.unregisterTool('vfs');
    }
  });

  /** 会话复测：中文泛词（查看/生成）零权重 ⇒ 泛词不能单独决定命中 */
  it('P1（2026-11-23）：泛词抑制 —— 只命中泛词的工具被排除（覆盖率优先）', async () => {
    const common = Array.from({ length: 8 }, (_, i) =>
      fakeTool(`zzzcommon${i}`, 'commonword helper')
    );
    const target = fakeTool('zzztarget', 'specificword tool');
    const matches = await searchToolsWithKeywords(
      'commonword specificword',
      [...common, target],
      5
    );
    expect(matches).toContain('zzztarget');
    expect(matches.some((n) => n.startsWith('zzzcommon'))).toBe(false);
  });

  /** 会话复测：`requiredParams` 只报无条件必填 ⇒ 条件必填必须单独声明并透出 */
  it('P1（2026-11-23）：条件必填元数据（write_project_file / todo_write）', () => {
    expect(
      (WriteProjectFileTool.create().getInfo() as { requiredAnyOf?: unknown })
        .requiredAnyOf
    ).toEqual([['content'], ['source_file']]);
    expect(new TodoWriteTool().getInfo().requiredAnyOfByOp?.write).toEqual([
      ['todos'],
    ]);
  });

  /** 会话复测：两类 hiddenReason 观感不同 ⇒ 给出可读解释 */
  it('P1（2026-11-23）：hiddenReasons 两类原因可读化且可区分', () => {
    const taskFiltered = describeHiddenReasons(['not-in-task-whitelist']);
    const disclosure = describeHiddenReasons(['not-in-default-disclosure']);
    expect(taskFiltered).toContain('任务类别');
    expect(disclosure).toContain('默认披露白名单');
    expect(taskFiltered).not.toBe(disclosure);
  });

  /**
   * 会话复测（P3，2026-11-23）：字段 `visible` 被模型读成"能不能用"，与
   * "直接按名调用"的提示自相矛盾 ⇒ 已正名为 `autoDisclosed`，并由提示语显式区分
   * 「仅不自动下发（仍可按名调用）」与「按名也不可用」。
   */
  it('P3（2026-11-23）：未自动下发提示区分「仍可按名调用」与「按名也不可用」', () => {
    const stillCallable = describeHiddenReasons(['not-in-default-disclosure'], {
      callableByName: true,
    });
    expect(stillCallable).toContain('仍可按名');

    const blocked = describeHiddenReasons(['user-off'], {
      callableByName: false,
    });
    expect(blocked).toContain('按名调用同样不可用');
  });

  /**
   * 会话复测（P1，2026-11-23）：中文自然语言查询 `生成一张图片` 曾返回空
   * （工具名/描述以英文为主）⇒ 中文意图词桥接后应命中 `image_generate`
   * （探针名含 image/generate 词元，description 刻意不含中文，避免假通过）。
   */
  it('P1（2026-11-23）：中文意图词桥接 —— 生成一张图片 命中 image_generate', async () => {
    const out = await run('生成一张图片');
    expect(out.matches).toContain('image_generate');
  });

  /** 会话复测（P2，2026-11-23）：关键词裸空不再是"零诊断" */
  it('P2（2026-11-23）：关键词无命中 ⇒ reason=no_keyword_match + hint', async () => {
    const out = await run('xyz_abc_zzz');
    expect(out.matches).toEqual([]);
    expect(out.reason).toBe('no_keyword_match');
    expect((out.hint ?? '').length).toBeGreaterThan(0);
    expect(out.hint).toContain('select:');
  });

  /**
   * 会话复测（P4，2026-11-23）：族工具成员的单组必填须透出为「按 op 条件必填」，
   * 否则 `requiredParams: []` 会让模型漏传 `name`/`slug`/`path`。
   */
  it('P4（2026-11-23）：族工具按 op 的必填透出（vfs / worktree / skill）', () => {
    expect(createVfsFamilyTool().getInfo().requiredAnyOfByOp?.read).toEqual([
      ['path'],
    ]);
    expect(
      createWorktreeFamilyTool().getInfo().requiredAnyOfByOp?.enter
    ).toEqual([['slug']]);
    expect(createSkillFamilyTool().getInfo().requiredAnyOfByOp?.run).toEqual([
      ['name'],
    ]);
  });

  /** 会话打磨项：描述截断 200 → 360，且优先在句/分句边界收口 */
  it('P3（2026-11-23）：描述截断 360，优先边界收口，短文本原样', () => {
    expect(truncateToolDescription('短描述')).toBe('短描述');

    const withBoundary = 'A'.repeat(250) + '。' + 'B'.repeat(300);
    const cut = truncateToolDescription(withBoundary);
    expect(cut.length).toBeLessThanOrEqual(361);
    expect(cut.endsWith('。…')).toBe(true);

    const withoutBoundary = 'C'.repeat(500);
    const hard = truncateToolDescription(withoutBoundary);
    expect(hard.length).toBe(361);
    expect(hard.endsWith('…')).toBe(true);
  });

  it('清单 7：命中项带本轮可见性与不可见原因（裁剪可解释）', async () => {
    const out = await run('select:' + PROBE_NAME);
    const detail = out.details?.[0];
    expect(detail?.name).toBe(PROBE_NAME);
    // 探针是运行期注入名（不在声明面）⇒ 可见性按"已注册即可见"处理，原因为空
    expect(detail?.autoDisclosed).toBe(true);
    expect(detail?.notAutoDisclosedReasons).toEqual([]);
  });

  /**
   * #542：`tool_search` 的可见性解释必须与真实下发面同源读取 `settings.toolSurface`。
   * full 档下 `read_project_file` 实际会下发；minimal 档下它不在 L0 核心面。
   */
  it('#542：tool_search 可见性解释遵循 settings.toolSurface（full / minimal）', async () => {
    const prev = configManager.getConfigValue('settings.toolSurface');
    const existed = registry.getTool('read_project_file');
    if (!existed) {
      registry.registerTool(
        fakeTool('read_project_file', 'read project file probe')
      );
    }
    try {
      configManager.setConfigValue('settings.toolSurface', { profile: 'full' });
      const fullDetail = (await run('select:read_project_file')).details?.find(
        (d) => d.name === 'read_project_file'
      );
      expect(fullDetail?.autoDisclosed).toBe(true);
      expect(fullDetail?.notAutoDisclosedReasons).toEqual([]);

      configManager.setConfigValue('settings.toolSurface', {
        profile: 'minimal',
      });
      const minimalDetail = (
        await run('select:read_project_file')
      ).details?.find((d) => d.name === 'read_project_file');
      expect(minimalDetail?.autoDisclosed).toBe(false);
      expect(minimalDetail?.notAutoDisclosedReasons).toContain(
        'not-in-minimal-surface'
      );
    } finally {
      configManager.setConfigValue('settings.toolSurface', prev);
      if (!existed) registry.unregisterTool('read_project_file');
    }
  });

  /**
   * #650：执行上下文已提供本轮真实可见工具面（`visibleToolNames`）时，
   * `autoDisclosed` 必须以其为准，而不是默认 taskType 的可见性报表。
   */
  it('#650：可见性解释优先使用 context.visibleToolNames', async () => {
    const visibleCtx = {
      visibleToolNames: ['image_generate'],
    } as unknown as ToolUseContext;
    const visibleDetail = (
      await new ToolSearchTool().execute(
        { query: 'select:image_generate' },
        visibleCtx
      )
    ).data?.details?.find((d) => d.name === 'image_generate');
    expect(visibleDetail?.autoDisclosed).toBe(true);
    expect(visibleDetail?.notAutoDisclosedReasons).toEqual([]);

    const emptyCtx = {
      visibleToolNames: [],
    } as unknown as ToolUseContext;
    const hiddenDetail = (
      await new ToolSearchTool().execute(
        { query: `select:${PROBE_NAME}` },
        emptyCtx
      )
    ).data?.details?.find((d) => d.name === PROBE_NAME);
    expect(hiddenDetail?.autoDisclosed).toBe(false);
    // 运行期探针不在报表名字域 ⇒ 报表原因为空，但必须给出非空兜底提示
    expect(hiddenDetail?.notAutoDisclosedReasons).toEqual([]);
    expect(hiddenDetail?.notAutoDisclosedHint?.length ?? 0).toBeGreaterThan(0);

    // visibleToolNames 是 wire-safe 名（冒号命名空间被转下划线）⇒ 比较时须做同一归一
    const colonName = 'workflow:run-template';
    const colonExisted = registry.getTool(colonName);
    if (!colonExisted) registry.registerTool(fakeTool(colonName, 'probe'));
    try {
      const wireCtx = {
        visibleToolNames: ['workflow_run-template'],
      } as unknown as ToolUseContext;
      const colonDetail = (
        await new ToolSearchTool().execute(
          { query: `select:${colonName}` },
          wireCtx
        )
      ).data?.details?.find((d) => d.name === colonName);
      expect(colonDetail?.autoDisclosed).toBe(true);
      expect(colonDetail?.notAutoDisclosedReasons).toEqual([]);
    } finally {
      if (!colonExisted) registry.unregisterTool(colonName);
    }
  });

  /**
   * #704：模型看到的是 wire 安全名（`calendar_add`），select 必须能经注册表别名解析回真名。
   */
  it('#704：select 支持冒号命名空间的 wire 安全名', async () => {
    const colonName = 'calendar:add';
    const existed = registry.getTool(colonName);
    if (!existed) registry.registerTool(fakeTool(colonName, 'probe'));
    try {
      const out = await run('select:calendar_add');
      expect(out.matches).toEqual([colonName]);
      expect(out.details?.[0]?.name).toBe(colonName);
    } finally {
      if (!existed) registry.unregisterTool(colonName);
    }
  });

  it('#724：关键词检索支持冒号工具的 wire 安全名', async () => {
    const tools = [fakeTool('calendar:add', 'Add a calendar event')];
    expect(await searchToolsWithKeywords('calendar_add', tools, 5)).toEqual([
      'calendar:add',
    ]);
    expect(await searchToolsWithKeywords('calendar add', tools, 5)).toContain(
      'calendar:add'
    );
  });

  it('#774：关键词检索支持工具声明别名（排除 legacy alias-only）', async () => {
    const readTool = Object.assign(fakeTool('file_read', 'Read a file'), {
      aliases: ['read_file', 'cat'],
    });
    expect(await searchToolsWithKeywords('read_file', [readTool], 5)).toEqual([
      'file_read',
    ]);
    expect(await searchToolsWithKeywords('cat', [readTool], 5)).toEqual([
      'file_read',
    ]);

    const calendarTool = Object.assign(
      fakeTool('calendar:add', 'Add a calendar event'),
      { aliases: ['cal_add', '查看日程'] }
    );
    expect(
      await searchToolsWithKeywords('查看日程', [calendarTool], 5)
    ).toEqual(['calendar:add']);

    // legacy alias-only 旧名仍不得作为可用工具返回
    const vfsTool = Object.assign(fakeTool('vfs', 'vfs operations'), {
      aliases: ['read_vfs'],
    });
    expect(await searchToolsWithKeywords('read_vfs', [vfsTool], 5)).toEqual([]);
  });

  it('#789：关键词精确匹配真实名优先于别名（与 findToolByName 同口径）', async () => {
    const aliasHolder = Object.assign(fakeTool('alias_holder', 'holds alias'), {
      aliases: ['shared_name'],
    });
    const realTool = fakeTool('shared_name', 'real tool');
    expect(
      await searchToolsWithKeywords('shared_name', [aliasHolder, realTool], 5)
    ).toEqual(['shared_name']);
  });

  it('#804：冲突别名不参与关键词评分（注册表已跳过该别名）', async () => {
    const aliasHolder = Object.assign(fakeTool('alias_holder', 'x'), {
      aliases: ['shared_name'],
    });
    const realTool = fakeTool('shared_name', 'real tool');
    const filler1 = fakeTool('filler_one', 'unrelated');
    const filler2 = fakeTool('filler_two', 'unrelated');
    // 4 个候选使 shared_name 不成为泛词（df=2/4），检验冲突别名不会参与评分
    const matches = await searchToolsWithKeywords(
      'shared_name zzz',
      [aliasHolder, realTool, filler1, filler2],
      5
    );
    expect(matches).toEqual(['shared_name']);
  });

  it('#775：功能开关关闭诊断提示无需重启、下一轮生效', async () => {
    const prev = process.env.FEATURE_BROWSER;
    process.env.FEATURE_BROWSER = 'false';
    const existed = registry.getTool('browser');
    if (existed) registry.unregisterTool('browser');
    try {
      const out = await run('select:browser');
      expect(out.matches).toEqual([]);
      expect(out.reason).toBe('feature_gate_off');
      expect(out.hint ?? '').toContain('下一轮');
      expect(out.hint ?? '').toContain('无需重启');
      expect(out.hint ?? '').not.toContain('开启并重启');
    } finally {
      if (prev === undefined) delete process.env.FEATURE_BROWSER;
      else process.env.FEATURE_BROWSER = prev;
      if (existed) registry.registerTool(existed);
    }
  });

  it('遗留项：项目/图像工具在工厂表与 loader 清单中真实登记', () => {
    const keys = new Set<string>(getBuiltinToolFactoryKeys());
    const factories = BUILTIN_TOOL_FACTORIES as Record<string, unknown>;
    for (const key of [
      'createProjectTool',
      'createReadProjectFileTool',
      'createWriteProjectFileTool',
      'createImageTool',
      'createRecallMemoryTool',
    ]) {
      expect(typeof factories[key]).toBe('function');
      expect(keys.has(key)).toBe(true);
    }
  });
});

// 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：读取 PDF 的工具查不到。
// 现场 `tool_search "pdf 读取 解析 提取文本"` 只回 `pdf`（生成型，描述里还写着
// "Reading ... NOT supported"）⇒ 模型以为没有读取工具，退回 bash+python。
describe('2026-12-06：PDF 读取工具可被检索到（否定句不计正向）', () => {
  it('查询 pdf 读取 解析 提取文本 ⇒ 读取/渲染工具排在生成型 pdf 之前', async () => {
    const tools = [
      fakeTool(
        'pdf',
        'Generate simple PDF documents from text content. Reading an existing PDF is NOT supported here: use file_read.'
      ),
      fakeTool(
        'media_pdf_extract',
        'Render PDF pages to images (not text extraction; use file_read for PDF text/markdown)'
      ),
      fakeTool(
        'file_read',
        '读取文件内容（PDF/二进制自动转 Markdown；可用 offset/limit 分页读取）'
      ),
    ];
    const matches = await searchToolsWithKeywords(
      'pdf 读取 解析 提取文本',
      tools,
      3
    );
    expect(matches).toContain('media_pdf_extract');
    expect(matches[0]).toBe('media_pdf_extract');
  });

  it('stripNegatedSentences：否定句整句丢弃（不贡献正向命中）', () => {
    const text = stripNegatedSentences(
      'Generate PDF. Reading an existing PDF is NOT supported here: use file_read.'
    );
    expect(text).toContain('Generate PDF');
    expect(text).not.toContain('Reading');
  });
});
