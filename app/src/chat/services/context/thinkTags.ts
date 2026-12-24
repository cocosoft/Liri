// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// `<think>/<response>` 标签规整（2026-11-18，从 `MessageContextPipeline` 外移）
//
// 只做**内容级**标签处理：补全、剥离、孤儿工具标签清理。不读会话、不碰消息数组，
// 因而被流式链路、恢复链路、终态判定与包外适配器共用（`@modules/chat` 再导出）。
// 对外符号与实现逐字搬迁，行为不变。

/**
 * Markdown 代码上下文遮蔽（2026-12-23 修复「正文被吞」）
 *
 * 模型在正文里解释协议时，会写 `` `<think>` `` 这类反引号内联代码，或把标签示例
 * 放进 ``` 围栏代码块。这些标签是**举例文本**，不是协议结构。
 * 此前 `stripThinkResponseTags` 的「未闭合 think 块」规则（`<think>` 无配对 `</think>`
 * → 删到文末）会把这类举例当成未闭合 think 块，把其后整段正文删掉
 * （真机 trace req_f8ec85610941：正文 2092 字 → 仅剩 1572 字，尾部 520 字丢失，
 * 用户侧表现就是「回复突然中断」）。
 *
 * 做法：先把代码区域替换成不可被标签正则匹配的占位符，跑完标签规则再还原。
 */
const CODE_MASK_PREFIX = '\u0000code';
const CODE_MASK_SUFFIX = '\u0000';

/** 遮蔽代码区域，返回「遮蔽后的文本 + 原样片段表」 */
function maskCodeRegions(content: string): { text: string; parts: string[] } {
  const parts: string[] = [];
  const stash = (m: string): string => {
    parts.push(m);
    return `${CODE_MASK_PREFIX}${parts.length - 1}${CODE_MASK_SUFFIX}`;
  };

  // 1) 围栏代码块：``` 或 ~~~ 开头，至同长度围栏或文末
  let masked = content.replace(
    /(^|\n)([ \t]{0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?(\n[ \t]{0,3}\3[ \t]*(?=\n|$)|$)/g,
    (m) => stash(m)
  );
  // 2) 行内代码：同长度反引号成对（不跨行）
  masked = masked.replace(/(`+)(?!`)([^\n]*?[^`])\1(?!`)/g, (m) => stash(m));

  return { text: masked, parts };
}

/** 还原被遮蔽的代码区域 */
function unmaskCodeRegions(content: string, parts: string[]): string {
  if (parts.length === 0) return content;
  return content.replace(
    /\u0000code(\d+)\u0000/g,
    (m, idx: string) => parts[Number(idx)] ?? m
  );
}

/**
 * 内容标签兜底处理：当模型未按要求使用 <think>/<response> 标签时，
 * 补全标签结构，保证下游 `stripThinkResponseTags` 能找到并剥离标签。
 *
 * 检测策略：
 * 1. 已有 <think> 或 <response> 标签 → 不作处理；
 * 2. 无标签 → **整体**包裹为 `<response>`，正文零改动。
 *
 * 2026-12-08 修复「正文被折叠」：原实现对"规划语言前缀"（好的/让我/我先…）
 * 按后续 Markdown 标题切分，把前缀包成 `<think>` 后被整体删除 —— 前缀里的
 * 实质正文也被连带删掉（真机 `session_mwimnz3w19d293532a`：
 * 「是的，而且不止是…这比一般的…要深一层。」随前缀消失）。
 * 该启发式属"内容正则猜结构"，不再使用；宁可漏过（前缀可见），不可错杀正文。
 *
 * @param content 原始累积内容
 * @returns 处理后的内容（可能被包裹在标签中）
 */
export function ensureThinkResponseTags(content: string): string {
  if (!content?.trim()) return content;

  // 已有标签 → 不处理
  if (/<think>/i.test(content) || /<response>/i.test(content)) {
    return content;
  }

  return `<response>${content}</response>`;
}

/**
 * 剥离 think/response 标签
 * - think 标签：移除标签及其内容（内部推理，用户不可见）
 * - response 标签：仅移除标签，保留内容（用户可见的最终回答）
 */
export function stripThinkResponseTags(content: string): string {
  if (!content?.trim()) return content;

  // 代码上下文内的标签是举例文本，先遮蔽再跑标签规则（见 maskCodeRegions 注释）
  const masked = maskCodeRegions(content);
  let result = masked.text;

  // 移除 <think>...</think> 及变体标签（连同内容一起删除）
  // \1 反向引用匹配对应的结束标签名
  const thinkPattern =
    /<(think|thinking|reasoning|thought|reflection|analysis|internal)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
  result = result.replace(thinkPattern, '');

  // P3-7d（2026-09-02）：未闭合 think 块——<think> 开标签存在但无配对 </think>
  // （实测模型以 "</parameter>\n\n</tool_calls>" XML 残渣闭合思考内容，配对的 </think>
  // 永不出现），若不处理则整个思考草稿作为最终正文交付。负向前瞻
  // (?![\s\S]*?<\/\1\s*>) 确保仅在无配对闭合时剥离到末尾，已配对的不会被二次误伤。
  const unclosedThinkPattern =
    /<(think|thinking|reasoning|thought|reflection|analysis|internal)\b[^>]*>(?![\s\S]*?<\/\1\s*>)[\s\S]*$/gi;
  result = result.replace(unclosedThinkPattern, '');

  // 移除 <response>...</response> 标签（仅移除标签，保留内容）
  result = result.replace(/<response\b[^>]*>/gi, '');
  result = result.replace(/<\/response\s*>/gi, '');

  // 还原被遮蔽的代码区域（举例标签原样交回用户）
  result = unmaskCodeRegions(result, masked.parts);

  return result.trim();
}

/**
 * 剥离残留的工具调用 XML 标签（兜底清理）
 *
 * 当模型输出残缺工具调用（如仅输出 </parameter></invoke></tool_calls> 闭合标签、
 * 或被 scrubber 拒绝后残留的 <tool_calls> 开标签）时，这些标签不应暴露给用户
 * 或持久化到会话。StreamingToolCallScrubber 只擦除被验证为真实工具调用的块，
 * 孤立的闭合标签（</parameter>、</invoke>、</tool_calls>、</tool_call>）不在其擦除
 * 范围内，此处统一剥离，与前端 stripStructuralTags 行为对齐。
 */
export function stripOrphanToolTags(text: string): string {
  if (!text) return text;
  if (!text.trim()) return '';
  return (
    text
      .replace(/<\/?(?:parameter|invoke|tool_call|tool_calls)\b[^>]*>/gi, '')
      // 2026-11-06：DeepSeek 特殊 token 残渣（模型把工具调用写成正文时出现，
      // 形如 `</｜｜DSML｜｜ parameter>`）。不清掉会随 assistant 消息落盘，
      // 并被后续流程（如 PDCA 任务描述）当成正文继续使用。
      .replace(/<\/?\s*｜｜\s*DSML\s*｜｜[^>]*>/gi, '')
      .replace(/｜｜\s*DSML\s*｜｜/gi, '')
      .trim()
  );
}
