/**
 * Issue #186：获取可用模型搜索清空必须保留空串（不能用 || 回退旧值），
 * 且并发请求必须有序号守卫，避免旧响应乱序覆盖新结果。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const modelPage = readFileSync(
  resolve(__dirname, "../components/views/ModelPage.tsx"),
  "utf-8",
);

function sliceBetween(
  src: string,
  startMarker: string,
  endMarker: string,
): string {
  const start = src.indexOf(startMarker);
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf(endMarker, start + startMarker.length);
  expect(end).toBeGreaterThan(-1);
  return src.slice(start, end);
}

describe("ModelPage 获取模型搜索与并发（Issue #186）", () => {
  it("search 参数使用 ?? 保留空串，不得用 || 回退旧 search 闭包", () => {
    const block = sliceBetween(
      modelPage,
      "const handleFetchModels = useCallback(",
      "const handleSearchChange",
    );
    expect(block).toContain("options?.search ?? modelSearchText");
    expect(block).not.toContain("options?.search || modelSearchText");
    expect(block).toContain("options?.page ?? currentPage");
  });

  it("请求序号守卫：过期响应不落 state/错误，也不提前清 loading", () => {
    expect(modelPage).toContain("const fetchModelsSeqRef = useRef(0)");
    const block = sliceBetween(
      modelPage,
      "const handleFetchModels = useCallback(",
      "const handleSearchChange",
    );
    const staleGuards = block.match(/seq !== fetchModelsSeqRef\.current/g);
    expect(staleGuards?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(block).toContain("seq === fetchModelsSeqRef.current");
  });
});

describe("ModelPage 切换供应商获取模型（Issue #216）", () => {
  it("切换 Provider 时重置搜索词/页码并显式请求第 1 页", () => {
    expect(modelPage).toContain("const handleStartFetchModels = useCallback(");
    const block = sliceBetween(
      modelPage,
      "const handleStartFetchModels = useCallback(",
      "const handleSearchChange",
    );
    expect(block).toContain("fetchingProviderId !== id");
    expect(block).toContain('setModelSearchText("")');
    expect(block).toContain("setCurrentPage(1)");
    expect(block).toContain('handleFetchModels(id, { search: "", page: 1 })');
    expect(modelPage).toContain("onClick={() => handleStartFetchModels(p.id)}");
    expect(modelPage).not.toContain("onClick={() => handleFetchModels(p.id)}");
  });
});
