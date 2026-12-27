/**
 * StreamingContextScrubber — 流式输出上下文标签剥离
 *
 * P3-7: 对标 hermes-agent StreamingContextScrubber。
 * 跨流式增量剥离 <memory-context>/<project-instructions>/<steering> 等内部标记，
 * 防止用户可见输出中包含系统级 XML 标签。
 */

export type ScrubState = 'normal' | 'inside_tag' | 'closing_tag';

export class StreamingContextScrubber {
  private buffer = '';
  private state: ScrubState = 'normal';
  private tagStack: string[] = [];
  private stripCount = 0;

  /** 需要剥离的标签列表 */
  private static readonly STRIP_TAGS = [
    'memory-context',
    'project-instructions',
    'steering',
    'system-context',
    'system-info',
    'available-commands',
    'available-skills',
    'mcp-instructions',
    'user-context',
    'environment',
    'agent-skills',
  ];

  /**
   * 喂入流式文本 chunk，返回清理后的文本
   */
  feed(chunk: string): string {
    if (!chunk) return '';
    const text = this.buffer + chunk;
    this.buffer = '';
    let output = '';
    let i = 0;
    const tokenRe = new RegExp(
      `<\\s*(\\/)?\\s*(${StreamingContextScrubber.STRIP_TAGS.join('|')})(?:\\s[^>]*?)?\\s*(\\/)?\\s*>`,
      'gi'
    );

    while (i < text.length) {
      tokenRe.lastIndex = i;
      const match = tokenRe.exec(text);

      if (this.state === 'normal') {
        if (!match) {
          const rest = text.slice(i);
          // 疑似跨 chunk 的半截标签：缓存尾部直到补齐或 flush
          const lastLt = rest.lastIndexOf('<');
          if (lastLt >= 0 && !rest.slice(lastLt).includes('>')) {
            output += rest.slice(0, lastLt);
            this.buffer = rest.slice(lastLt);
          } else {
            output += rest;
          }
          break;
        }
        output += text.slice(i, match.index);
        const isClosing = match[1] === '/';
        const selfClosing = !isClosing && /\/\s*>$/.test(match[0]);
        const tagName = match[2].toLowerCase();
        if (isClosing) {
          // 无配对开标签的 stray close tag 只剥标签本身
          this.stripCount++;
        } else if (selfClosing) {
          this.stripCount++;
        } else {
          this.state = 'inside_tag';
          this.tagStack = [tagName];
        }
        i = tokenRe.lastIndex;
        continue;
      }

      // inside_tag：丢弃标签内部内容，只追踪嵌套开/闭标签
      if (!match) {
        const rest = text.slice(i);
        const lastLt = rest.lastIndexOf('<');
        if (lastLt >= 0 && !rest.slice(lastLt).includes('>')) {
          this.buffer = rest.slice(lastLt);
        }
        break;
      }
      const isClosing = match[1] === '/';
      const selfClosing = !isClosing && /\/\s*>$/.test(match[0]);
      const tagName = match[2].toLowerCase();
      if (isClosing) {
        const stackIndex = this.tagStack.lastIndexOf(tagName);
        if (stackIndex >= 0) this.tagStack.length = stackIndex;
        if (this.tagStack.length === 0) {
          this.state = 'normal';
          this.stripCount++;
        }
      } else if (!selfClosing) {
        this.tagStack.push(tagName);
      }
      i = tokenRe.lastIndex;
    }

    return output;
  }

  /** 刷新缓冲区 */
  flush(): string {
    const remaining = this.buffer;
    const wasInside = this.state !== 'normal';
    this.buffer = '';
    this.state = 'normal';
    this.tagStack = [];
    return wasInside ? '' : remaining;
  }

  /** 重置状态 */
  reset(): void {
    this.buffer = '';
    this.state = 'normal';
    this.tagStack = [];
    this.stripCount = 0;
  }

  /** 获取剥离统计 */
  getStripCount(): number {
    return this.stripCount;
  }
}

/**
 * P3-8: memoryFreshnessNote — 记忆新鲜度时效警告
 *
 * 对标 cc_code memoryFreshnessNote（>1 天记忆附加验证警告）。
 */
export function memoryFreshnessNote(
  createdAt: number | Date,
  content: string
): string {
  const created =
    typeof createdAt === 'number' ? createdAt : createdAt.getTime();
  const ageMs = Date.now() - created;
  const ageDays = Math.floor(ageMs / 86_400_000);

  if (ageDays <= 0) return content;

  const ageText = ageDays === 1 ? 'yesterday' : `${ageDays} days ago`;
  return (
    `${content}\n` +
    `<system-reminder>This memory was recorded ${ageText}. ` +
    `It may be outdated — verify before relying on it.</system-reminder>`
  );
}
