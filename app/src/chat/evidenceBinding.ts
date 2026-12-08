// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * R5（2026-12-08）：**结论-证据绑定**的轻量自检。
 *
 * 真机 `session_mxene16h360a2fef4b`：模型在实跑后仍给出两处失实表述
 * （"三套版本号并存"实为 8 个文件均 v0.1.4；"写入前没建目录"实为"建 A 写 B"），
 * 最后自述"两次轮次打满……用盘查仓库替代了回答问题"。
 *
 * 本模块只做一件小事：在**终稿**处判断"是否需要对事实性结论补证据" ——
 * 已做过实质取证（≥6 次工具调用）且正文 ≥300 字，却没有任何可追溯依据
 * （文件路径/行号、命令、事件 seq，或"未验证"标注）⇒ 回喂一次结构化要求。
 *
 * 刻意不做幻觉判定（无法静态证明对错）；只要求"结论可追溯"，并允许显式标注未验证。
 */

/** 终稿达到该长度才检查（短回答不打扰） */
export const EVIDENCE_MIN_TEXT_CHARS = 300;
/** 至少完成过该数量的工具调用才检查（纯问答不打扰） */
export const EVIDENCE_MIN_TOOL_CALLS = 6;

/**
 * "可追溯依据"的锚点（任一命中即视为已绑定）：
 * - 文件路径（常见代码/文档扩展名）或 `文件:行`；
 * - 行内代码/命令（≥6 字符的反引号片段）；
 * - 显式的"证据/依据/来源/命令输出/事件 seq"；
 * - 显式的"未验证/无法验证/不确定"（允许如实标注缺口）。
 */
const EVIDENCE_ANCHOR_PATTERNS: readonly RegExp[] = [
  /\b[\w./\\-]+\.(?:ts|tsx|js|jsx|json|md|yaml|yml|py|rs|toml|db)\b/i,
  /\b[\w./\\-]+:\d+/,
  /`[^`\n]{6,}`/,
  /(?:证据|依据|来源|命令输出|事件\s*seq)/i,
  /(?:未验证|无法验证|不确定|未核实)/,
];

/** 终稿是否需要"结论-证据"回喂（纯函数，导出供门禁用例）。 */
export function needsEvidenceBinding(input: {
  text: string;
  completedToolCalls: number;
}): boolean {
  const text = (input.text ?? '').trim();
  if (text.length < EVIDENCE_MIN_TEXT_CHARS) return false;
  if (input.completedToolCalls < EVIDENCE_MIN_TOOL_CALLS) return false;
  return !EVIDENCE_ANCHOR_PATTERNS.some((re) => re.test(text));
}

/** 回喂给模型的结构化要求（模型可见输入；由调用方先落 `validation/injected`）。 */
export function buildEvidenceBindingInstruction(): string {
  return (
    '请按「结论 → 证据」重述最终答复：\n' +
    '1. 每条事实性结论后给出可追溯依据（文件路径:行号 / 命令及其输出 / 事件 seq，任选其一）；\n' +
    '2. 无法核实的内容单独列出并标注【未验证】，不要写成已确认的事实；\n' +
    '3. 已有结论不变，只补依据与缺口标注，不要重新铺开检索。'
  );
}
