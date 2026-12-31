/**
 * #2749：Vite FSWatcher 必须忽略编辑器/工具原子写临时目录。
 * 真机日志路径为点开头目录：`.WorkbenchDirectoryPage.tsx.<pid>.<uuid>.tmpdir/...tmp`；
 * 默认 glob 通配段不匹配点开头段，故必须显式包含点开头 tmpdir 的递归忽略模式。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const picomatch = createRequire(import.meta.url)("picomatch") as (
  patterns: string[],
) => (input: string) => boolean;

const src = readFileSync(resolve(__dirname, "../../vite.config.ts"), "utf-8");
const blockStart = src.indexOf("ignored: [");
const blockEnd = src.indexOf("]", blockStart);
const ignored = [
  ...src.slice(blockStart, blockEnd).matchAll(/"([^"]+)"/g),
].map((m) => m[1]);
const isIgnored = picomatch(ignored);

describe("#2749 Vite watch ignore", () => {
  it("忽略普通与点开头原子写 tmpdir，且不误伤业务源码", () => {
    expect(ignored).toContain("**/*.tmpdir/**");
    expect(ignored).toContain("**/.*.tmpdir/**");

    expect(
      isIgnored(
        "src/components/workbench/.WorkbenchDirectoryPage.tsx.26856.73f26f8a-b82d-4a1f-a1e5-902e0103a06d.tmpdir/WorkbenchDirectoryPage.tsx.tmp",
      ),
    ).toBe(true);
    expect(
      isIgnored("src/components/workbench/foo.tmpdir/foo.ts.tmp"),
    ).toBe(true);
    expect(isIgnored("src/components/ChatArea/ChatArea.tsx")).toBe(false);
  });
});
