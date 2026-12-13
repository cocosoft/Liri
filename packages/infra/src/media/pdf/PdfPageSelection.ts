// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PdfPageSelection — PDF 页码选择解析（纯函数）。
 *
 * 为什么单独成文件：`media_pdf_extract` 的 `pages` 参数需要**多段**选择
 * （`"1,4,7-9"`），而既有 `FileReadTool.resolvePdfPageRange`（`tool-workspace`）
 * 只表达**单段**（`"3"` / `"3-5"` / `"5-"` / `"-3"`）。两者语法刻意保持兼容：
 * 单段语义与 FileReadTool 完全一致，本函数只是在其之上加了逗号并集与 `all`。
 *
 * 解析失败返回 `{ error }`（面向模型的可行动说明），**不静默截断**：
 * 越界/倒置都必须让调用方看到原因（否则工具会"成功但少了几页"）。
 */

export interface PdfPageSelection {
  /** 解析成功时的升序页码（与 `error` 互斥） */
  pages?: number[];
  /** 解析失败时的可行动说明（与 `pages` 互斥） */
  error?: string;
}

function range(start: number, end: number): number[] {
  const out: number[] = [];
  for (let i = start; i <= end; i++) out.push(i);
  return out;
}

/**
 * 解析页码选择。
 *
 * 支持：`all` / `*` / 空（= 全部）、单页 `"3"`、闭区间 `"3-5"`、
 * 到末页 `"5-"`、从首页 `"-3"`，以及逗号并集 `"1,4,7-9"`。
 * 结果升序去重；任意一段非法或越界 ⇒ 整体报错（不做部分采纳）。
 */
export function parsePdfPageSelection(
  spec: string | undefined,
  totalPages: number
): PdfPageSelection {
  if (!Number.isFinite(totalPages) || totalPages <= 0) {
    return { error: 'PDF 未解析出任何页面，无法按页提取' };
  }
  const raw = (spec ?? 'all').trim().toLowerCase();
  if (raw === '' || raw === 'all' || raw === '*') {
    return { pages: range(1, totalPages) };
  }

  const collected = new Set<number>();
  for (const segment of raw.split(',')) {
    const part = segment.trim();
    if (part === '') continue;

    const single = /^(\d+)$/.exec(part);
    const bounded = /^(\d+)\s*-\s*(\d+)$/.exec(part);
    const tail = /^(\d+)\s*-$/.exec(part);
    const head = /^-\s*(\d+)$/.exec(part);

    let start: number;
    let end: number;
    if (single) {
      start = end = Number(single[1]);
    } else if (bounded) {
      start = Number(bounded[1]);
      end = Number(bounded[2]);
    } else if (tail) {
      start = Number(tail[1]);
      end = totalPages;
    } else if (head) {
      start = 1;
      end = Number(head[1]);
    } else {
      return {
        error: `无法解析页码片段 "${part}"；支持 "all" / "3" / "3-5" / "5-" / "-3" / "1,4,7-9"`,
      };
    }

    if (start < 1 || end < 1 || start > totalPages || end > totalPages) {
      return {
        error: `页码越界：请求第 ${start}-${end} 页，但 PDF 共 ${totalPages} 页`,
      };
    }
    if (end < start) {
      return { error: `页码范围倒置：${start}-${end}` };
    }
    for (let i = start; i <= end; i++) collected.add(i);
  }

  if (collected.size === 0) {
    return { error: `页码选择 "${spec}" 未解析出任何页面` };
  }
  return { pages: [...collected].sort((a, b) => a - b) };
}

/** 把升序页码切成连续区间（供渲染器按段调用，避免逐页起进程） */
export function groupContiguousPages(
  pages: readonly number[]
): Array<{ start: number; end: number }> {
  const groups: Array<{ start: number; end: number }> = [];
  for (const page of pages) {
    const last = groups[groups.length - 1];
    if (last && page === last.end + 1) {
      last.end = page;
    } else {
      groups.push({ start: page, end: page });
    }
  }
  return groups;
}
