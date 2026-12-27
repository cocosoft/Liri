/**
 * Issue #1525：media_qr_generate 必须按输出扩展名推断 SVG，
 * 且运行期只接受 png/svg，非法 format 直接失败不写盘。
 */
import { describe, it, expect } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveOutputDir } from '@openliri/infra/environment';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import { createQRGenerateTool } from '../../../packages/tool-media/src/tool-media/QRGenerateTool';
import { qrCodeManager } from '@openliri/infra/media/qr/QRCodeManager';

type GenerateFn = typeof qrCodeManager.generate;
interface GenerateCall {
  text: string;
  output: string;
  options?: Record<string, unknown>;
}

async function withStubbedQrGenerate<T>(
  run: (
    calls: GenerateCall[],
    outputPath: (name: string) => string
  ) => Promise<T>
): Promise<T> {
  const original = qrCodeManager.generate;
  const calls: GenerateCall[] = [];
  const stub: GenerateFn = async (text, output, options) => {
    calls.push({
      text,
      output,
      options: options as Record<string, unknown> | undefined,
    });
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, 'qr-image');
    return true;
  };
  (qrCodeManager as unknown as { generate: GenerateFn }).generate = stub;
  try {
    return await run(calls, (name) =>
      join(resolveOutputDir(), `issue1525-${Date.now()}-${name}`)
    );
  } finally {
    (qrCodeManager as unknown as { generate: GenerateFn }).generate = original;
  }
}

describe('media_qr_generate 格式推断与校验（Issue #1525）', () => {
  it('output 为 .svg 且未传 format 时推断为 svg', async () => {
    await withStubbedQrGenerate(async (calls, outputPath) => {
      const output = outputPath('qr.svg');
      try {
        const tool = createQRGenerateTool();
        const r = await tool.execute({ text: 'hello', output }, {} as never);
        expect(r.status).toBe(ToolExecutionStatus.SUCCESS);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.options?.format).toBe('svg');
      } finally {
        rmSync(output, { force: true });
      }
    });
  });

  it('output 为 .png 且未传 format 时按 png', async () => {
    await withStubbedQrGenerate(async (calls, outputPath) => {
      const output = outputPath('qr.png');
      try {
        const r = await createQRGenerateTool().execute(
          { text: 'hello', output },
          {} as never
        );
        expect(r.status).toBe(ToolExecutionStatus.SUCCESS);
        expect(calls[0]?.options?.format).toBe('png');
      } finally {
        rmSync(output, { force: true });
      }
    });
  });

  it('不支持的 format 直接失败且不调用生成/不写盘', async () => {
    await withStubbedQrGenerate(async (calls, outputPath) => {
      const output = outputPath('qr.jpg');
      try {
        const r = await createQRGenerateTool().execute(
          { text: 'hello', output, format: 'jpg' },
          {} as never
        );
        expect(r.status).toBe(ToolExecutionStatus.FAILURE);
        expect(r.failureKind).toBe('tool_error');
        expect(String(r.error)).toContain('Unsupported format');
        expect(calls).toHaveLength(0);
        expect(existsSync(output)).toBe(false);
      } finally {
        rmSync(output, { force: true });
      }
    });
  });

  it('format 大小写归一化并补齐 schema enum', async () => {
    await withStubbedQrGenerate(async (calls, outputPath) => {
      const output = outputPath('qr.png');
      try {
        const tool = createQRGenerateTool();
        expect(tool.params?.find((p) => p.name === 'format')?.enum).toEqual([
          'png',
          'svg',
        ]);
        expect(
          tool.getInfo?.().params.find((p) => p.name === 'format')?.enum
        ).toEqual(['png', 'svg']);

        const r = await tool.execute(
          { text: 'hello', output, format: 'PNG' },
          {} as never
        );
        expect(r.status).toBe(ToolExecutionStatus.SUCCESS);
        expect(calls[0]?.options?.format).toBe('png');
      } finally {
        rmSync(output, { force: true });
      }
    });
  });
});
