/**
 * Issue #1142：ImageSvgTool 的安全扫描必须真正拦截 <script>（且不可被 validate=false 绕过），
 * 事件处理器属性（onclick / onerror 等）必须进入 warnings。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ImageSvgTool } from '@openliri/tool-media';
import { resolveOutputDir } from '@openliri/infra/environment';
import {
  getAiRuntimePort,
  registerAiRuntimePort,
  type AiRuntimePort,
} from '@openliri/infra/utils/aiContract/runtimePort';
import {
  getAiModelCatalogPort,
  registerAiModelCatalogPort,
  type AiModelCatalogPort,
} from '@openliri/infra/utils/aiContract/modelCatalog';

let originalRuntime: AiRuntimePort;
let originalCatalog: AiModelCatalogPort;
const createdFiles: string[] = [];

beforeEach(() => {
  originalRuntime = getAiRuntimePort();
  originalCatalog = getAiModelCatalogPort();
});

afterEach(() => {
  registerAiRuntimePort(originalRuntime);
  registerAiModelCatalogPort(originalCatalog);
  for (const file of createdFiles.splice(0)) {
    rmSync(file, { force: true });
  }
});

function installFakeGenerator(svg: string): void {
  registerAiRuntimePort({
    ...originalRuntime,
    aiService: {
      generate: async () => ({ content: svg, model: 'fake-svg-model' }),
    } as unknown as AiRuntimePort['aiService'],
  });
  registerAiModelCatalogPort({
    ...originalCatalog,
    resolveTaskModel: async () => 'fake-svg-model',
  });
}

async function runSvgTool(
  svg: string,
  input: { validate?: boolean } = {}
): Promise<{
  result: Awaited<ReturnType<ImageSvgTool['execute']>>;
  filePath: string;
}> {
  installFakeGenerator(svg);
  const savePath = `issue1142-${Date.now()}-${Math.random().toString(36).slice(2)}.svg`;
  const filePath = join(resolveOutputDir(), savePath);
  createdFiles.push(filePath);
  const result = await new ImageSvgTool().execute(
    {
      prompt: 'test icon',
      savePath,
      ...(input.validate !== undefined ? { validate: input.validate } : {}),
    },
    {} as never
  );
  return { result, filePath };
}

const SCRIPT_SVG =
  '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';

describe('ImageSvgTool 安全校验（Issue #1142）', () => {
  it('含 <script> 的 SVG 被拒绝且不落盘', async () => {
    const { result, filePath } = await runSvgTool(SCRIPT_SVG);
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('safety_blocked');
    expect(String(result.error ?? '')).toMatch(/script/i);
    expect(existsSync(filePath)).toBe(false);
  });

  it('validate=false 也不能绕过 <script> 拒绝', async () => {
    const { result, filePath } = await runSvgTool(SCRIPT_SVG, {
      validate: false,
    });
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('safety_blocked');
    expect(existsSync(filePath)).toBe(false);
  });

  it('onclick 事件处理器进入 warnings（原条件取反导致漏报）', async () => {
    const svg =
      '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><rect onclick="alert(1)" width="10" height="10"/></svg>';
    const { result } = await runSvgTool(svg);
    expect(result.success).toBe(true);
    const data = result.data as
      | { validation?: { warnings: string[] } }
      | undefined;
    expect(
      (data?.validation?.warnings ?? []).some((w) => w.includes('事件处理器'))
    ).toBe(true);
  });

  it('onerror 事件处理器进入 warnings', async () => {
    const svg =
      '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><image href="x.png" onerror="alert(1)"/></svg>';
    const { result } = await runSvgTool(svg);
    expect(result.success).toBe(true);
    const data = result.data as
      | { validation?: { warnings: string[] } }
      | undefined;
    expect(
      (data?.validation?.warnings ?? []).some((w) => w.includes('事件处理器'))
    ).toBe(true);
  });

  it('合法 SVG 仍成功并落盘', async () => {
    const svg =
      '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="10" height="10" fill="#f00"/></svg>';
    const { result, filePath } = await runSvgTool(svg);
    expect(result.success).toBe(true);
    const data = result.data as { validation?: { valid: boolean } } | undefined;
    expect(data?.validation?.valid).toBe(true);
    expect(existsSync(filePath)).toBe(true);
  });
});
