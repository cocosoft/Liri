/**
 * P2-1i —— S3「本轮工具集选择」任务类型判定 + 裁剪契约测试（2026-10-10）。
 *
 * 依据：`.trae/specs/stream-message-flow-split.md` §5-P2-1i；实现见
 * `src/chat/orchestrator/streamMessageToolSelection.ts`。
 *
 * 锁定（与拆分前逐字等价）：
 * 1. 任务类型优先级：**显式 `metadata.taskType`** > **本地 LLM 端点 ⇒ `local`** > `undefined`；
 * 2. **K4**：`!taskType && projectId && 执行意图` ⇒ 提升 `coding`（并置 `promotedByExecutionIntent`）；
 * 3. **D7/L2**：带图 ⇒ 追加 `image` 额外类别（否则 `image_analysis` 被裁 ⇒ 识图链路不可用）；
 * 4. `trimmed` / `removedNames` 与 `filterToolsByTask` 同口径（`filtered.length !== tools.length`）。
 *
 * 2026-10-11（真机事故修复）：`shell` 已纳入 `default`/`chat` ⇒ 普通会话（`taskType`
 * 未定 ⇒ 保底 `default`）下 `bash` 也可见；仅 `local`（小上下文）与 `quick` 等轻量集仍裁 shell。
 */
import { describe, expect, it } from 'bun:test';

import { selectToolsForTurn } from '../../../src/chat/orchestrator/streamMessageToolSelection.js';
import type { ToolDefinition } from '@modules/ai';

/** 仅构造本函数读取的字段（`function.name`；类别判定只认工具名） */
const def = (name: string): ToolDefinition =>
  ({ type: 'function', function: { name } }) as unknown as ToolDefinition;

const LOCAL_URL = 'http://localhost:11434/v1';
const REMOTE_URL = 'https://api.deepseek.com/v1';

function run(over: Partial<Parameters<typeof selectToolsForTurn>[0]> = {}) {
  return selectToolsForTurn({
    tools: [def('file_read'), def('bash'), def('image_analysis')],
    explicitTaskType: undefined,
    baseUrl: REMOTE_URL,
    projectId: undefined,
    lastUserText: '你好',
    hasImages: false,
    ...over,
  });
}

describe('P2-1i S3 本轮工具集选择 · 任务类型判定 + 裁剪', () => {
  it('显式 `taskType` 优先于本地端点判定', () => {
    const r = run({ explicitTaskType: 'coding', baseUrl: LOCAL_URL });
    expect(r.taskType).toBe('coding');
    expect(r.promotedByExecutionIntent).toBe(false);
    // coding 含 shell ⇒ bash 保留；default 会裁掉（对照见下一条）
    expect(r.tools.map((t) => t.function?.name)).toEqual(['file_read', 'bash']);
  });

  it('无显式 + 本地端点 ⇒ `local`（只读轻量集：shell/image 均被裁）', () => {
    const r = run({ baseUrl: LOCAL_URL });
    expect(r.taskType).toBe('local');
    expect(r.tools.map((t) => t.function?.name)).toEqual(['file_read']);
    expect(r.trimmed).toBe(true);
    expect(r.removedNames).toEqual(['bash', 'image_analysis']);
  });

  it('K4：`projectId` + 执行意图 ⇒ 提升 `coding`（并置留痕标记）', () => {
    const r = run({
      projectId: 'proj-1',
      lastUserText: '帮我写单测并跑 bun test',
    });
    expect(r.taskType).toBe('coding');
    expect(r.promotedByExecutionIntent).toBe(true);
    expect(r.tools.map((t) => t.function?.name)).toContain('bash');
  });

  it('K4 前置不满足 ⇒ **不**提升（无 `projectId` / 非执行意图）', () => {
    const noProject = run({
      projectId: undefined,
      lastUserText: '帮我写单测并跑 bun test',
    });
    expect(noProject.taskType).toBeUndefined();
    expect(noProject.promotedByExecutionIntent).toBe(false);

    const noIntent = run({
      projectId: 'proj-1',
      lastUserText: '什么是 PDCA？',
    });
    expect(noIntent.taskType).toBeUndefined();
    expect(noIntent.promotedByExecutionIntent).toBe(false);
  });

  it('非字符串 `explicitTaskType` 视为未指定（回落端点判定）', () => {
    const r = run({ explicitTaskType: 123, baseUrl: LOCAL_URL });
    expect(r.taskType).toBe('local');
  });

  it('D7/L2：带图 ⇒ `image` 类额外保留（否则 `image_analysis` 被裁）', () => {
    const without = run({ hasImages: false });
    expect(without.tools.map((t) => t.function?.name)).not.toContain(
      'image_analysis'
    );

    const withImages = run({ hasImages: true });
    expect(withImages.tools.map((t) => t.function?.name)).toContain(
      'image_analysis'
    );
  });

  /**
   * P1-1（2026-11-28，真机 `session_mwz477wj251057474e`）：**不带图的造图请求**同样追加
   * `image` 类 —— 否则"画一张 SVG"只能靠 bash 自寻渲染器（38 次调用 / 15 次失败 / 熔断）。
   */
  it('造图意图（无附图）⇒ 保留 `image` 类并留痕 `imageIntentPromoted`', () => {
    const r = run({
      hasImages: false,
      lastUserText: '你画一张鹈鹕骑自行车的图片。SVG的吧。',
    });
    expect(r.imageIntentPromoted).toBe(true);
    expect(r.tools.map((t) => t.function?.name)).toContain('image_analysis');
  });

  it('识图 / 普通提问 ⇒ 不触发造图提升（零行为变更）', () => {
    const r = run({ hasImages: false, lastUserText: '这张图里有啥？' });
    expect(r.imageIntentPromoted).toBe(false);
    expect(r.tools.map((t) => t.function?.name)).not.toContain(
      'image_analysis'
    );
  });

  /**
   * 2026-11-28（真机 `session_mwz5kbqt09a7c334dc`）：`image_generate` 属 `image` 类别、
   * 又不在 `DEFAULT_DISCLOSURE_TOOLS` ⇒ 用户说「并附上图片」时两道收窄同时生效，
   * 模型只能先 `tool_search{select:image_generate}`（该轮实测两次）才拿到生图工具。
   *
   * 本用例锁死**用户可见结果**：造图意图 ⇒ `image_generate` 直接出现在本轮工具面。
   */
  it('「附上图片」式造图 ⇒ `image_generate` 直接下发（无需 tool_search）', () => {
    const tools = [
      def('file_read'),
      def('bash'),
      def('image_generate'),
      def('image_svg_generate'),
    ];
    const before = run({
      tools,
      hasImages: false,
      lastUserText: '这张图里有啥？',
    });
    expect(before.tools.map((t) => t.function?.name)).not.toContain(
      'image_generate'
    );
    expect(before.removedNames).toContain('image_generate');

    const after = run({
      tools,
      hasImages: false,
      lastUserText: '请据此写一段故事，并附上图片。',
    });
    expect(after.imageIntentPromoted).toBe(true);
    expect(after.tools.map((t) => t.function?.name)).toContain(
      'image_generate'
    );
    expect(after.tools.map((t) => t.function?.name)).toContain(
      'image_svg_generate'
    );
  });

  it('无裁剪（全部命中白名单）⇒ `trimmed=false` 且 `removedNames=[]`', () => {
    const r = run({ tools: [def('file_read'), def('grep')] });
    expect(r.trimmed).toBe(false);
    expect(r.removedNames).toEqual([]);
    expect(r.tools).toHaveLength(2);
  });

  it('2026-10-11 修复：普通会话（未定任务类型 ⇒ default）下 `bash` 仍可见', () => {
    // 事故：default 集原不含 shell ⇒ bash/powershell 被裁 ⇒ 模型自述"环境无 shell 工具"。
    const r = run(); // 远端端点、无 projectId、非执行意图 ⇒ default 保底集
    expect(r.taskType).toBeUndefined();
    expect(r.tools.map((t) => t.function?.name)).toContain('bash');
    // 反证：裁剪仍生效（`image_analysis` 不在 default 类别 ⇒ 仍被裁）
    expect(r.trimmed).toBe(true);
    expect(r.removedNames).toEqual(['image_analysis']);
  });

  it('2026-10-11 修复：`local`（小上下文/本地端点）仍为轻量只读集，shell 不进入', () => {
    const r = run({ baseUrl: LOCAL_URL });
    expect(r.taskType).toBe('local');
    expect(r.tools.map((t) => t.function?.name)).toEqual(['file_read']);
  });
});

/**
 * T25-07 可见面收敛（2026-11-10）：渠道入站（不可信来源）会话里，执行层必拒的工具
 * 不得出现在披露面 —— 否则模型反复尝试 ⇒ 连续失败 ⇒ `circuit_breaker` ⇒ 整轮判失败
 * （真机实证：QQ 发消息必回「⚠️ 消息处理失败，请稍后重发重试。」）。
 */
describe('T25-07 可见面收敛 · 不可信来源会话', () => {
  const batch = [def('file_read'), def('grep'), def('bash'), def('agent')];

  it('untrustedOrigin ⇒ 裁掉执行层必拒的副作用工具，只读工具保留', () => {
    const trusted = run({ tools: batch });
    const untrusted = run({ tools: batch, untrustedOrigin: true });

    // 对照：可信会话里 default 集含 shell（2026-10-11 修复）
    expect(trusted.tools.map((t) => t.function?.name)).toContain('bash');
    expect(untrusted.tools.map((t) => t.function?.name)).toEqual([
      'file_read',
      'grep',
    ]);
    expect(untrusted.trimmed).toBe(true);
    expect(untrusted.removedNames).toEqual(['bash', 'agent']);
  });

  it('未标记不可信来源 / 显式 false ⇒ 零行为变更', () => {
    const base = run({ tools: batch });
    const explicitFalse = run({ tools: batch, untrustedOrigin: false });
    expect(explicitFalse.tools.map((t) => t.function?.name)).toEqual(
      base.tools.map((t) => t.function?.name)
    );
    expect(explicitFalse.removedNames).toEqual(base.removedNames);
  });

  it('sideChat ⇒ 同样裁掉副作用工具（只读面）', () => {
    const side = run({ tools: batch, sideChat: true });
    expect(side.tools.map((t) => t.function?.name)).toEqual([
      'file_read',
      'grep',
    ]);
    expect(side.removedNames).toEqual(['bash', 'agent']);
  });

  it('`tool_search` 补回也不得让被禁工具重回披露面', () => {
    const r = run({
      tools: batch,
      untrustedOrigin: true,
      discoveredToolNames: ['bash'],
    });
    expect(r.tools.map((t) => t.function?.name)).not.toContain('bash');
  });
});
