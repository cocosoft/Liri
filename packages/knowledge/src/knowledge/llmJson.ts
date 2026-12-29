/**
 * LLM 输出 JSON 对象文本提取（统一 Graph/Rule/Record 抽取器的重复正则）。
 *
 * 说明：
 * - 模型输出可能包含代码围栏或前后解释文字，这里只截取首个 `{...}` 文本；
 * - 本函数不执行 JSON.parse，也不吞掉非法 JSON 错误；
 * - 调用方保留既有解析/重试语义：无对象文本返回 null，非法 JSON 仍由 parse 抛出；
 * - 共享此入口避免三个抽取器各自维护一份正则而产生行为漂移。
 */
export function extractJsonObjectText(rawOutput: string): string | null {
  const start = rawOutput.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < rawOutput.length; i += 1) {
    const ch = rawOutput[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return rawOutput.slice(start, i + 1);
    }
  }
  return null;
}
