/**
 * 消融评测管理页接线守卫（源码扫描，同 settingsHarnessWiring.test.ts 手法）
 *
 * 锁四件：
 *  ① 路由 `/evals` 懒加载 EvalsPage；
 *  ② 工作台 navRegistry 注册 `wb-evals`（Agent 组，labelKey=workbench.evals）；
 *  ③ 工作台目录页有 `wb-evals` 搜索同义词；
 *  ④ 页面引用的 i18n 根命名空间为 `evals.`。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (rel: string): string =>
  readFileSync(resolve(__dirname, rel), "utf-8");

const routesSrc = read("../routes/index.tsx");
const navSrc = read("../config/navRegistry.ts");
const directorySrc = read("../components/workbench/WorkbenchDirectoryPage.tsx");
const pageSrc = read("../components/views/EvalsPage.tsx");

describe("消融评测管理页接线", () => {
  it("路由 /evals 指向 EvalsPage（AuthGuard 包裹）", () => {
    expect(routesSrc).toContain(
      'lazy(() => import("../components/views/EvalsPage"))',
    );
    expect(routesSrc).toContain('path: "/evals"');
    expect(routesSrc).toContain("<EvalsPage />");
  });

  it("工作台注册 wb-evals 条目与目录页关键词", () => {
    expect(navSrc).toContain('id: "wb-evals"');
    expect(navSrc).toContain('labelKey: "workbench.evals"');
    expect(navSrc).toContain('path: "/evals"');
    expect(directorySrc).toContain('"wb-evals"');
  });

  it("页面使用 evals.* 文案命名空间", () => {
    expect(pageSrc).toContain('t("evals.title")');
    expect(pageSrc).toContain('t("evals.disclaimer")');
  });
});
