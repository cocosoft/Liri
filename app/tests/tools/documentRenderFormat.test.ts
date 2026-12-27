/**
 * Issue #1538：document_render 必须拒绝非法 format（如 gif），
 * 不得静默回退默认 jpeg。
 */
import { describe, it, expect } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import { createDocumentRenderTool } from '../../../packages/tool-media/src/tool-media/DocumentRenderTool';

const MISSING = join(
  tmpdir(),
  `doc-render-missing-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`
);

describe('document_render format 运行期校验（Issue #1538）', () => {
  it('不支持的 format 在渲染前返回 FORMAT_UNSUPPORTED', async () => {
    const r = await createDocumentRenderTool().execute(
      { file_path: MISSING, format: 'gif' },
      {} as never
    );
    expect(r.status).toBe(ToolExecutionStatus.FAILURE);
    expect(r.failureKind).toBe('tool_error');
    expect(r.metadata?.errorCode).toBe('MEDIA_FORMAT_UNSUPPORTED');
    expect(String(r.error)).toContain('Unsupported format');
  });

  it('负向对照：合法/缺省 format 继续走正常渲染流程', async () => {
    for (const format of ['png', ' JPEG ', undefined] as const) {
      const r = await createDocumentRenderTool().execute(
        {
          file_path: MISSING,
          ...(format !== undefined ? { format } : {}),
        },
        {} as never
      );
      expect(r.status).toBe(ToolExecutionStatus.FAILURE);
      expect(r.metadata?.errorCode).not.toBe('MEDIA_FORMAT_UNSUPPORTED');
    }
  });
});
