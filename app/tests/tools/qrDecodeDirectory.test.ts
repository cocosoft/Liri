/**
 * Issue #1534：media_qr_decode 必须拒绝目录/非文件输入，
 * 不应把目录交给 zbarimg 解码。
 */
import { describe, it, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import { createQRDecodeTool } from '../../../packages/tool-media/src/tool-media/QRDecodeTool';
import { qrCodeManager } from '@openliri/infra/media/qr/QRCodeManager';
import type { MediaErrorCode } from '../../../packages/tool-media/src/tool-media/MediaErrorCodes';

type DecodeFn = typeof qrCodeManager.decode;

function stubDecode(decoded: string | null): {
  calls: string[];
  restore: () => void;
} {
  const original = qrCodeManager.decode;
  const calls: string[] = [];
  (qrCodeManager as unknown as { decode: DecodeFn }).decode = async (path) => {
    calls.push(path);
    return decoded;
  };
  return {
    calls,
    restore: () => {
      (qrCodeManager as unknown as { decode: DecodeFn }).decode = original;
    },
  };
}

describe('media_qr_decode 目录/非文件校验（Issue #1534）', () => {
  it('目录输入返回 FILE_NOT_FOUND 且不调用 decode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qr-decode-dir-'));
    const stub = stubDecode('decoded');
    try {
      const r = await createQRDecodeTool().execute({ input: dir }, {} as never);
      expect(r.status).toBe(ToolExecutionStatus.FAILURE);
      expect(r.metadata?.errorCode).toBe(
        'MEDIA_FILE_NOT_FOUND' as MediaErrorCode
      );
      expect(r.failureKind).toBe('not_found');
      expect(String(r.error)).toContain('不是文件');
      expect(stub.calls).toHaveLength(0);
    } finally {
      stub.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('负向对照：常规文件仍调用 decode 并成功返回文本', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qr-decode-file-'));
    const file = join(dir, 'qr.png');
    writeFileSync(file, 'placeholder-image');
    const stub = stubDecode('hello');
    try {
      const r = await createQRDecodeTool().execute(
        { input: file },
        {} as never
      );
      expect(r.status).toBe(ToolExecutionStatus.SUCCESS);
      expect(stub.calls).toHaveLength(1);
      expect(stub.calls[0]).toBe(file);
      expect((r.data as { text?: string }).text).toBe('hello');
    } finally {
      stub.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
