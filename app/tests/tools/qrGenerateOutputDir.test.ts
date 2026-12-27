/**
 * Issue #1528：media_qr_generate 必须在调用 qrencode 前创建输出父目录，
 * 支持受管目录下的嵌套输出路径。
 */
import { describe, it, expect } from 'bun:test';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveOutputDir } from '@openliri/infra/environment';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import { createQRGenerateTool } from '../../../packages/tool-media/src/tool-media/QRGenerateTool';
import { qrCodeManager } from '@openliri/infra/media/qr/QRCodeManager';

type GenerateFn = typeof qrCodeManager.generate;

describe('media_qr_generate 输出目录（Issue #1528）', () => {
  it('嵌套受管输出路径在 generate 调用前已创建父目录', async () => {
    const original = qrCodeManager.generate;
    const nestedRoot = join(
      resolveOutputDir(),
      `qr-nested-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    const output = join(nestedRoot, 'sub', 'qr.png');
    let dirExistsAtCall: boolean | null = null;
    (qrCodeManager as unknown as { generate: GenerateFn }).generate = async (
      _text,
      out
    ) => {
      dirExistsAtCall = existsSync(dirname(out));
      writeFileSync(out, 'qr-image');
      return true;
    };
    try {
      const r = await createQRGenerateTool().execute(
        { text: 'hello', output },
        {} as never
      );
      expect(r.status).toBe(ToolExecutionStatus.SUCCESS);
      expect(dirExistsAtCall).toBe(true);
      expect(existsSync(output)).toBe(true);
    } finally {
      (qrCodeManager as unknown as { generate: GenerateFn }).generate =
        original;
      rmSync(nestedRoot, { recursive: true, force: true });
    }
  });

  it('平级输出路径仍正常成功', async () => {
    const original = qrCodeManager.generate;
    const output = join(
      resolveOutputDir(),
      `qr-root-${Date.now()}-${Math.random().toString(36).slice(2)}.png`
    );
    (qrCodeManager as unknown as { generate: GenerateFn }).generate = async (
      _text,
      out
    ) => {
      writeFileSync(out, 'qr-image');
      return true;
    };
    try {
      const r = await createQRGenerateTool().execute(
        { text: 'hello', output },
        {} as never
      );
      expect(r.status).toBe(ToolExecutionStatus.SUCCESS);
      expect(existsSync(output)).toBe(true);
    } finally {
      (qrCodeManager as unknown as { generate: GenerateFn }).generate =
        original;
      rmSync(output, { force: true });
    }
  });
});
