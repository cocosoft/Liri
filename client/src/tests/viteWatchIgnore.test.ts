// @vitest-environment node
/**
 * #2749：用真实 Vite/chokidar watcher 验证监听忽略配置。
 *
 * 说明：Vite 7 / chokidar 3 匹配 `server.watch.ignored` 时默认开启 dot 匹配，
 * 因此 `**\/*.tmpdir/**` 本身即可覆盖点开头 `.xxx.tmpdir`；本测试在独立临时根目录
 * 启动 middlewareMode Vite，创建普通文件（正面对照）与 `.xxx.tmpdir` 文件，
 * 断言后者不触发 `add` 事件（不依赖未声明的 picomatch）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const src = readFileSync(resolve(__dirname, "../../vite.config.ts"), "utf-8");
const blockStart = src.indexOf("ignored: [");
const blockEnd = src.indexOf("]", blockStart);
const ignored = [
  ...src.slice(blockStart, blockEnd).matchAll(/"([^"]+)"/g),
].map((m) => m[1]);

const sleep = (ms: number): Promise<void> =>
  new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(50);
  }
  return false;
}

let server: ViteDevServer | undefined;
let root: string | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("#2749 Vite watch ignore（真实 watcher 冒烟）", () => {
  it("普通文件触发 add；点开头 .xxx.tmpdir 临时文件被忽略", async () => {
    expect(ignored).toContain("**/*.tmpdir/**");
    root = mkdtempSync(join(tmpdir(), "liri-vite-watch-"));
    const seen: string[] = [];
    server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      appType: "custom",
      server: {
        middlewareMode: true,
        watch: { ignored },
      },
    });
    server.watcher.on("add", (filePath: string) => {
      seen.push(filePath);
    });
    // 等待 watcher 初始 ready（chokidar 3 的 ready 事件可能极快或已触发）
    await waitUntil(
      () =>
        Object.keys(server?.watcher.getWatched() ?? {}).length > 0,
      3000,
    );

    writeFileSync(join(root, "normal.ts"), "export const ok = true;\n");
    expect(
      await waitUntil(() =>
        seen.some((p) => p.replace(/\\/g, "/").endsWith("normal.ts")),
      ),
    ).toBe(true);

    const tmpDir = join(
      root,
      ".WorkbenchDirectoryPage.tsx.26856.73f26f8a-b82d-4a1f-a1e5-902e0103a06d.tmpdir",
    );
    mkdirSync(tmpDir);
    writeFileSync(join(tmpDir, "WorkbenchDirectoryPage.tsx.tmp"), "tmp");
    await sleep(700);
    expect(
      seen.some((p) => p.includes(".tmpdir") || p.endsWith(".tmp"))
    ).toBe(false);
  }, 15000);
});
