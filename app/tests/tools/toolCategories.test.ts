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
 * toolCategories 回归测试（2026-09-01；P4 披露面收口后更新，2026-10-28）
 *
 * P0 修复：knowledge_save 此前未登记类别（misc）被 default/chat 白名单裁剪，
 * 导致"保存到知识库"在 default 任务下模型无保存工具 → 循环搜索 → 30 轮截断。
 * 修复后 knowledge_save 归 knowledge 类别、技能工具归 search 类别。
 *
 * ⚠️ 2026-10-28（P4 / AC-16）：`default` / `chat` 的**可见面**再收窄为
 * `DEFAULT_DISCLOSURE_TOOLS`（12 个，方案 §9）。因此本文件的口径拆成两条：
 * ① **类别登记**仍必须正确（`getToolCategory`）—— 它决定 `coding`/`agent` 等任务面的裁剪；
 * ② **默认可见**只对 12 个白名单成员成立；未列入者**不是被删除**（注册/执行/`tool_search`
 * 检索都在），只是不再随默认面下发 —— 故其"可见性"断言改用「显式 `extraCategories`
 * 可放开」或「其它任务类型仍可见」来证明映射没坏。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  DEFAULT_DISCLOSURE_TOOLS,
  PLATFORM_DISCLOSURE_TOOLS,
  filterToolsByTask,
  getToolCategory,
  isInDefaultDisclosure,
  TOOL_CATEGORIES,
} from '../../src/tools/toolCategories';
import { toWireToolName } from '@openliri/tool-agent/toolNameCodec';

// 2026-12-02：本文件断言「默认披露面」时必须**显式关闭** BROWSER / COMPUTER_USE。
// 本机用户设置可能已开启这两个开关（env 优先于用户设置），`delete process.env.*`
// 并不等于关闭 ⇒ 本地假红（真机实测：5 项失败，CI 干净环境通过）。
const prevBrowser = process.env.FEATURE_BROWSER;
const prevComputerUse = process.env.FEATURE_COMPUTER_USE;
beforeAll(() => {
  process.env.FEATURE_BROWSER = 'false';
  process.env.FEATURE_COMPUTER_USE = 'false';
});
afterAll(() => {
  if (prevBrowser === undefined) delete process.env.FEATURE_BROWSER;
  else process.env.FEATURE_BROWSER = prevBrowser;
  if (prevComputerUse === undefined) delete process.env.FEATURE_COMPUTER_USE;
  else process.env.FEATURE_COMPUTER_USE = prevComputerUse;
});

const CORE_TOOLS = [
  'knowledge_save',
  'knowledge_search',
  'knowledge_write',
  'skill_view',
  'skills_list',
  'skill',
  'tool_search',
  'web_fetch',
];

describe('toolCategories — P0 工具可见性回归', () => {
  test('knowledge_save 归 knowledge 类别', () => {
    expect(getToolCategory('knowledge_save')).toBe('knowledge');
    expect(getToolCategory('knowledge_search')).toBe('knowledge');
    expect(getToolCategory('knowledge_write')).toBe('knowledge');
  });

  test('技能工具归 search 类别（与 tool_search 同链）', () => {
    // P1（2026-10-30）：`skill_view` / `skills_list` 并入 `skill`（op=view|list）⇒ 只登记真名
    expect(getToolCategory('skill')).toBe('search');
  });

  test('default / chat 只披露白名单 12 个（AC-16）', () => {
    const defs = CORE_TOOLS.map((name) => ({ name }));
    for (const taskType of ['default', 'chat', undefined]) {
      const kept = filterToolsByTask(defs, taskType).map((t) => t.name);
      // 12 个里只有 tool_search / web_fetch 在 CORE_TOOLS 内 ⇒ 其余（knowledge/skill*）被收窄
      expect(kept.sort()).toEqual(['tool_search', 'web_fetch']);
    }
    // 收窄 ≠ 删除：显式声明类别（等价于 profile / 带图等能力追加）即可放开
    const widened = filterToolsByTask(
      // P1（2026-10-30）：技能三件合并为 `skill`（旧名不再单独登记类别）
      [{ name: 'knowledge_save' }, { name: 'skill' }],
      'default',
      ['knowledge', 'search']
    ).map((t) => t.name);
    expect(widened.sort()).toEqual(['knowledge_save', 'skill']);
  });

  test('白名单自洽：15 个名字都已登记类别（拼错/改名 ⇒ 默认面对模型为空）', () => {
    expect(DEFAULT_DISCLOSURE_TOOLS.size).toBe(15);
    expect(DEFAULT_DISCLOSURE_TOOLS.has('glob')).toBe(true);
    for (const name of DEFAULT_DISCLOSURE_TOOLS) {
      expect(getToolCategory(name)).not.toBe('misc');
    }
  });

  test('U-02: alwayson_discovery 只保留只读/搜索类（裁掉写盘/执行/会话/出站）', () => {
    const defs = [
      { name: 'file_read' },
      { name: 'grep' },
      { name: 'file_write' },
      { name: 'bash' },
      { name: 'sessions' },
      { name: 'channel' },
      { name: 'web_fetch' },
    ];
    const kept = filterToolsByTask(defs, 'alwayson_discovery').map(
      (t) => t.name
    );
    expect(kept).toEqual(['file_read', 'grep']);
  });

  test('P3: todo_write 恒保留（mandatory），chat/default 裁剪后仍可见', () => {
    // todo_write 类别为 'task'，chat/default 白名单不含 'task'；
    // 修复后经 MANDATORY_TOOLS 恒保留 → 普通对话 TaskCard 可发起。
    const defs = [
      { name: 'todo_write' },
      { name: 'bash' },
      { name: 'web_search' },
    ];
    for (const taskType of ['chat', 'default', undefined]) {
      const kept = filterToolsByTask(defs, taskType).map((t) => t.name);
      expect(kept).toContain('todo_write');
    }
  });

  test('N-41: Agent 恒保留（mandatory），default 裁剪后仍可见', () => {
    // N-41（2026-09-20）：Agent 类别不在 chat/default 白名单 ⇒ 过去被裁剪
    // （实测 default 裁剪日志 removedNames 含 "Agent"）⇒ 模型只能靠"越清单直接调用"
    // 侥幸可用，表现为"并行子代理在普通对话时好时坏 / 模型自述该工具不可用"。
    // 现纳入 MANDATORY_TOOLS 恒保留。
    // 注：`sessions_yield` 走**类别登记**（N-44 起登记为 'session'，default/chat 可见），
    // 不纳入 mandatory —— 它在 quick/local 等轻量集里仍会被裁。
    const defs = [{ name: 'agent' }, { name: 'bash' }, { name: 'web_search' }];
    for (const taskType of ['chat', 'default', undefined]) {
      const kept = filterToolsByTask(defs, taskType).map((t) => t.name);
      expect(kept).toContain('agent');
    }
  });

  test('N-44: MCP 动态工具名（server__tool）归 mcp 类别；默认面只留 mcp_tool 入口', () => {
    // McpToolWrapper 命名 `${server}__${tool}`；normalizeToolName 命名 `mcp__${server}__${tool}`。
    // 两者都含双下划线 ⇒ getToolCategory 归 'mcp'。
    // AC-16 后：默认面只下发 `mcp_tool` 入口（动态名经它调用/检索），类别映射本身不变
    // ⇒ `coding`（含 mcp 类）仍按类别可见。
    expect(getToolCategory('github__create_issue')).toBe('mcp');
    expect(getToolCategory('mcp__demo__search')).toBe('mcp');
    const defs = [{ name: 'github__create_issue' }, { name: 'bash' }];
    for (const taskType of ['chat', 'default', undefined]) {
      const kept = filterToolsByTask(defs, taskType).map((t) => t.name);
      expect(kept).toEqual(['bash']);
    }
    expect(filterToolsByTask(defs, 'coding').map((t) => t.name)).toContain(
      'github__create_issue'
    );
  });

  test('N-44: plan / clipboard / canvas 归 assist；默认面收窄，coding 仍可见', () => {
    expect(getToolCategory('plan')).toBe('assist');
    expect(getToolCategory('clipboard')).toBe('assist');
    expect(getToolCategory('canvas')).toBe('assist');
    const defs = [
      { name: 'plan' },
      { name: 'clipboard' },
      { name: 'canvas' },
      { name: 'bash' },
    ];
    for (const taskType of ['chat', 'default', undefined]) {
      expect(filterToolsByTask(defs, taskType).map((t) => t.name)).toEqual([
        'bash',
      ]);
    }
    // coding / agent 的类别白名单含 'assist' ⇒ 不受默认披露面收窄影响。
    // 2026-11-05：`clipboard` 属 `system_extra` 能力包，包**默认开** ⇒ 这两个任务面可见；
    // 显式关回到旧口径（下方断言，证明包门控仍生效）。
    for (const taskType of ['coding', 'agent']) {
      const kept = filterToolsByTask(defs, taskType).map((t) => t.name);
      for (const name of ['plan', 'canvas', 'clipboard']) {
        expect(kept).toContain(name);
      }
    }
    process.env['FEATURE_TOOL_PACK_SYSTEM_EXTRA'] = 'false';
    try {
      for (const taskType of ['coding', 'agent']) {
        expect(
          filterToolsByTask(defs, taskType).map((t) => t.name)
        ).not.toContain('clipboard');
      }
    } finally {
      delete process.env['FEATURE_TOOL_PACK_SYSTEM_EXTRA'];
    }
  });

  test('U4（2026-12-16）: tts 归 assist 并进入默认披露面（普通对话可见），仍受能力包门控', () => {
    expect(getToolCategory('tts')).toBe('assist');
    expect(isInDefaultDisclosure('tts')).toBe(true);
    for (const taskType of ['chat', 'default', undefined]) {
      expect(
        filterToolsByTask([{ name: 'tts' }], taskType).map((t) => t.name)
      ).toEqual(['tts']);
    }
    // 能力包关闭 ⇒ 普通对话不再下发（仍注册，可经 tool_search 检索）
    process.env['FEATURE_TOOL_PACK_MEDIA_AUDIO'] = 'false';
    try {
      for (const taskType of ['chat', 'default', 'coding', 'agent']) {
        expect(
          filterToolsByTask([{ name: 'tts' }], taskType).map((t) => t.name)
        ).toEqual([]);
      }
      // tts 任务类型是显式能力声明 ⇒ 不受能力包门控
      expect(
        filterToolsByTask([{ name: 'tts' }], 'tts').map((t) => t.name)
      ).toEqual(['tts']);
    } finally {
      delete process.env['FEATURE_TOOL_PACK_MEDIA_AUDIO'];
    }
  });

  test('N-44: sessions_yield 归 session；默认面收窄，agent 任务集仍可见', () => {
    expect(getToolCategory('sessions_yield')).toBe('session');
    const defs = [{ name: 'sessions_yield' }, { name: 'bash' }];
    for (const taskType of ['chat', 'default', undefined]) {
      expect(filterToolsByTask(defs, taskType).map((t) => t.name)).toEqual([
        'bash',
      ]);
    }
    // 2026-11-05：`sessions_yield` 属 `schedule` 包，包**默认开** ⇒ agent 面可见；
    // 显式关回到旧口径（证明类别映射与包门控都没坏）。
    expect(filterToolsByTask(defs, 'agent').map((t) => t.name)).toContain(
      'sessions_yield'
    );
    process.env['FEATURE_TOOL_PACK_SCHEDULE'] = 'false';
    try {
      expect(filterToolsByTask(defs, 'agent').map((t) => t.name)).not.toContain(
        'sessions_yield'
      );
    } finally {
      delete process.env['FEATURE_TOOL_PACK_SCHEDULE'];
    }
  });

  test('N-44: doc / channel / calendar / mail 四类仍在 default 类别白名单内（仅披露面收窄）', () => {
    const defs = [
      { name: 'doc_generate' },
      { name: 'channel' },
      { name: 'broadcast' },
      { name: 'calendar:add' },
      { name: 'mail:send' },
      { name: 'bash' },
    ];
    // 默认面：只有 bash 在白名单
    expect(filterToolsByTask(defs, 'default').map((t) => t.name)).toEqual([
      'bash',
    ]);
    // 但四类**仍在 default 的类别白名单内** ⇒ 显式追加类别（等价 profile 声明）即恢复可见
    expect(
      filterToolsByTask(defs, 'default', [
        'doc',
        'channel',
        'calendar',
        'mail',
      ]).map((t) => t.name)
    ).toEqual([
      'doc_generate',
      'channel',
      'broadcast',
      'calendar:add',
      'mail:send',
      'bash',
    ]);
  });

  /**
   * 2026-10-11（真机事故修复）：`shell` 已纳入 default/chat。
   *
   * 事故现场：普通会话 `taskType:"default"` ⇒ 裁剪 79→40 且 `removedNames` 含
   * `bash`/`powershell` ⇒ 模型看不到 shell（自述"环境无 shell 工具"），执行类任务
   * 无法跑命令验证产物。shell 属通用执行能力，小上下文已由 `local` 轻量集兜底。
   */
  test('2026-11-07（§6.4）: shell 类的 `bash` 恒在默认披露面；`powershell` 仅 Windows 在默认面内', () => {
    expect(getToolCategory('bash')).toBe('shell');
    expect(getToolCategory('powershell')).toBe('shell');
    const defs = [
      { name: 'bash' },
      { name: 'powershell' },
      { name: 'computer_use' },
    ];
    for (const taskType of ['chat', 'default', undefined]) {
      const kept = filterToolsByTask(defs, taskType).map((t) => t.name);
      expect(kept).toContain('bash');
      // 平台专属项（AC-16 显式评审例外）：Windows 才在默认面内；其余平台仍 12 个
      expect(kept.includes('powershell')).toBe(process.platform === 'win32');
      // 反证：有意归档的 misc 仍被裁（不是全量放行）
      expect(kept).not.toContain('computer_use');
    }
    // 收窄 ≠ 删除：`coding`（含 shell 类）仍可见 `powershell`
    expect(filterToolsByTask(defs, 'coding').map((t) => t.name)).toContain(
      'powershell'
    );
    // `local`（小上下文/本地端点）仍取轻量只读集 ⇒ shell 不因本次修复而进入
    expect(filterToolsByTask(defs, 'local').map((t) => t.name)).toEqual([]);
  });

  test('2026-11-21: browser / computer_use 已解除归档，默认披露面由功能开关控制', () => {
    // 方案：browser-use-and-computer-use-completion.md P1/P2 —— 从 ARCHIVED_MISC_TOOLS 移出，
    // 类别改为 network / desktop；默认可见性由 BROWSER / COMPUTER_USE 开关决定（默认 false）。
    expect(getToolCategory('browser')).toBe('network');
    expect(getToolCategory('computer_use')).toBe('desktop');

    const defs = [{ name: 'browser' }, { name: 'computer_use' }];
    const prevBrowser = process.env.FEATURE_BROWSER;
    const prevComputerUse = process.env.FEATURE_COMPUTER_USE;
    try {
      // 2026-12-02：必须**显式置 false** —— `delete` 会回落到本机用户设置（可能已开启）
      process.env.FEATURE_BROWSER = 'false';
      process.env.FEATURE_COMPUTER_USE = 'false';
      // 开关关闭 ⇒ 默认面不披露（披露预算基线不变）
      expect(filterToolsByTask(defs, 'default')).toHaveLength(0);
      // 开关打开 ⇒ 下一轮即可见（无需重启）
      process.env.FEATURE_BROWSER = 'true';
      process.env.FEATURE_COMPUTER_USE = 'true';
      expect(filterToolsByTask(defs, 'default')).toHaveLength(2);
    } finally {
      if (prevBrowser === undefined) delete process.env.FEATURE_BROWSER;
      else process.env.FEATURE_BROWSER = prevBrowser;
      if (prevComputerUse === undefined)
        delete process.env.FEATURE_COMPUTER_USE;
      else process.env.FEATURE_COMPUTER_USE = prevComputerUse;
    }
  });

  test('N-44 扩展: mcp 类别已纳入 coding / agent 任务集', () => {
    // 上游决策：项目/编码会话与自主代理是 MCP 的典型使用场景，故这两套白名单也补 'mcp'。
    const defs = [{ name: 'github__create_issue' }, { name: 'bash' }];
    for (const taskType of ['coding', 'agent']) {
      const kept = filterToolsByTask(defs, taskType).map((t) => t.name);
      expect(kept).toContain('github__create_issue');
      expect(kept).toContain('bash'); // 反证：该任务集本身有效（非全量放行）
    }
  });

  test('N-45: 冒号命名空间工具的真名与 wire 名两种形态都能解析类别', () => {
    // 根因（2026-10-05 实测）：出站定义用 wire 名（buildToolDefinitions →
    // toWireToolName），而裁剪按定义里的名字查类别 ⇒ 冒号工具全部落 misc 被裁。
    // 注：wire 变换只替换 `:`（`-` 属合法字符）⇒ `office:doc-pipeline` → `office_doc-pipeline`
    expect(getToolCategory('office:workflow')).toBe('doc');
    expect(getToolCategory('office_workflow')).toBe('doc');
    expect(getToolCategory('office:doc-pipeline')).toBe('doc');
    expect(getToolCategory(toWireToolName('office:doc-pipeline'))).toBe('doc');
    expect(getToolCategory('calendar:add')).toBe('calendar');
    expect(getToolCategory('calendar_add')).toBe('calendar');
    expect(getToolCategory('mail:send')).toBe('mail');
    expect(getToolCategory('mail_send')).toBe('mail');
  });

  test('N-45: 生产形态（function.name = wire 名）类别解析正确；默认面收窄，显式类别可放开', () => {
    // 修复前：office_workflow → misc → 被裁 ⇒ 模型函数清单无该工具
    //（现场：模型称"工具不存在"、tool_search 返回空）
    const wfWire = toWireToolName('office:workflow');
    const pipeWire = toWireToolName('office:doc-pipeline');
    const defs = [
      { type: 'function' as const, function: { name: wfWire } },
      { type: 'function' as const, function: { name: pipeWire } },
      // 反证用控制项：2026-10-11 起 `bash` 已在 chat/default 保留 ⇒ 改用仍被裁的
      // 有意归档项 `computer_use`（misc）作"裁剪仍生效"的对照。
      { type: 'function' as const, function: { name: 'computer_use' } },
    ];
    for (const taskType of ['chat', 'default', undefined]) {
      // AC-16：office 类（'doc'）不在默认披露面 ⇒ 三者全被裁
      expect(filterToolsByTask(defs, taskType)).toHaveLength(0);
    }
    // 但 wire 形态的**类别解析**没坏 ⇒ 显式追加 'doc' 两个 office 工具立即恢复
    const kept = filterToolsByTask(defs, 'default', ['doc']).map(
      (t) => t.function.name
    );
    expect(kept).toContain(wfWire);
    expect(kept).toContain(pipeWire);
    expect(kept).not.toContain('computer_use'); // 反证：裁剪仍生效（非全量放行）
  });

  test('N-45: 系统性不变量 —— 登记表每项的 wire 形态都解析到同一类别', () => {
    // 防回归：任何未来新增的冒号命名空间工具，若只登记真名而不支持 wire 形态，
    // 本用例立即失败（这正是 N-45 缺陷长期漏检的原因：原测试只用真名断言）。
    for (const [name, category] of Object.entries(TOOL_CATEGORIES)) {
      if (name.includes('__')) continue; // 动态 MCP 名走双下划线判据
      expect(getToolCategory(toWireToolName(name))).toBe(category);
    }
  });

  test('2026-10-06 订正: 非命名空间键（无 `:`）一律不得使用连字符形态', () => {
    // 根因（N-45 家族，2026-10-06 实测）：`media_video_extract-audio` / `-thumbnail` 曾以
    // **连字符**入表，而工具真名是下划线（`VideoExtractAudioTool.ts:18`）；wire codec 只替换
    // `:`（`-` 属合法 wire 字符 ⇒ 不归一）⇒ 真名与 wire 名**两路都查不到** ⇒ 落 `misc`
    // ⇒ 在 video 类任务下被静默裁剪（同族 `media_video_compress` 正常）。
    // ⚠️ 上一条 N-45 不变量**查不出**该缺陷（连字符键的 wire 形态 = 自身 ⇒ 与自身同类），
    // 故本条补足"键形态合法性"这一维度。
    // 口径：含 `:` 的**命名空间形态**允许 `-`（既有 `office:doc-pipeline`，其 wire 形态
    // `office_doc-pipeline` 仍保留连字符，属合法）；**非命名空间**键则必须与内置工具真名
    // （下划线）同形。
    const suspicious = Object.keys(TOOL_CATEGORIES).filter(
      (k) => !k.includes(':') && k.includes('-')
    );
    expect(suspicious).toEqual([]);
  });

  test('2026-10-06 回归锁: media 视频提取工具的**真名**解析为 video 且不被 video 任务裁剪', () => {
    expect(getToolCategory('media_video_extract_audio')).toBe('video');
    expect(getToolCategory('media_video_extract_thumbnail')).toBe('video');
    expect(getToolCategory('media_video_compress')).toBe('video'); // 同族对照
    const defs = [
      { name: 'media_video_extract_audio' },
      { name: 'media_video_extract_thumbnail' },
      { name: 'bash' },
    ];
    const kept = filterToolsByTask(defs, 'video').map((t) => t.name);
    expect(kept).toContain('media_video_extract_audio');
    expect(kept).toContain('media_video_extract_thumbnail');
  });

  test('N-44 扩展: 睡眠三件合并为 `sleep` 后仍归 system；默认面收窄，coding 面受能力包门控', () => {
    // P1（2026-10-30）：`sleep` / `sleep_for` / `sleep_until` 合并为 `sleep`（mode 分派）⇒ 只登记真名
    expect(getToolCategory('sleep')).toBe('system');
    const defs = [{ name: 'sleep' }, { name: 'bash' }];
    for (const taskType of ['chat', 'default', undefined]) {
      // AC-16：睡眠族不在默认披露面（默认只留 12 个）；类别映射本身不变
      expect(filterToolsByTask(defs, taskType).map((t) => t.name)).toEqual([
        'bash',
      ]);
    }
    const coding = filterToolsByTask(defs, 'coding').map((t) => t.name);
    // 2026-11-05：睡眠族属 `schedule` 包，包**默认开** ⇒ coding 面可见；
    // 显式关回到旧口径（证明类别映射没坏）。
    expect(coding).toContain('sleep');
    process.env['FEATURE_TOOL_PACK_SCHEDULE'] = 'false';
    try {
      expect(
        filterToolsByTask(defs, 'coding').map((t) => t.name)
      ).not.toContain('sleep');
    } finally {
      delete process.env['FEATURE_TOOL_PACK_SCHEDULE'];
    }
  });
});

describe('默认披露面 — 平台专属项（方案 §6.4，2026-11-07）', () => {
  test('powershell 只在 Windows 进入默认披露面；bash 恒在', () => {
    expect(isInDefaultDisclosure('powershell', 'win32')).toBe(true);
    expect(isInDefaultDisclosure('powershell', 'linux')).toBe(false);
    expect(isInDefaultDisclosure('powershell', 'darwin')).toBe(false);
    expect(isInDefaultDisclosure('bash', 'linux')).toBe(true);
    expect(isInDefaultDisclosure('tool_search', 'linux')).toBe(true);
  });

  test('平台专属项不进静态 15 项白名单（非 Windows 面预算不变）', () => {
    // 静态集合是跨平台基线；powershell 由 PLATFORM_DISCLOSURE_TOOLS 按平台叠加
    expect(DEFAULT_DISCLOSURE_TOOLS.has('powershell')).toBe(false);
    expect(DEFAULT_DISCLOSURE_TOOLS.size).toBe(15);
    expect(PLATFORM_DISCLOSURE_TOOLS.has('powershell')).toBe(
      process.platform === 'win32'
    );
  });

  test('未知工具不看平台一律"面外"', () => {
    expect(isInDefaultDisclosure('some_hidden_tool', 'win32')).toBe(false);
    expect(isInDefaultDisclosure('some_hidden_tool', 'linux')).toBe(false);
  });
});
