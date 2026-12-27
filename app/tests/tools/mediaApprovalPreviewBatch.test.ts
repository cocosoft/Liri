/**
 * Issue #1417：批量删除审批预检必须与执行期 resolveSafePath 一致，
 * 不能跳过空字符串/非字符串元素导致发出必败审批卡。
 */
import { describe, it, expect } from 'bun:test';
import { join } from 'node:path';
import { resolveMediaDir } from '@openliri/infra/environment';
import { previewMediaDeleteBatchApproval } from '../../../packages/tool-media/src/tool-media/mediaApprovalPreview';

describe('mediaApprovalPreview 批删预检（Issue #1417）', () => {
  it('空字符串元素被预检硬拦截', () => {
    const block = previewMediaDeleteBatchApproval({
      filePaths: JSON.stringify(['']),
    });
    expect(block).not.toBeNull();
    expect(block?.failureKind).toBe('safety_blocked');
    expect(String(block?.message)).toContain('Path rejected');
  });

  it('非字符串元素被预检硬拦截', () => {
    const block = previewMediaDeleteBatchApproval({
      filePaths: JSON.stringify([123]),
    });
    expect(block).not.toBeNull();
    expect(block?.failureKind).toBe('safety_blocked');
    expect(String(block?.message)).toContain('Path rejected');
  });

  it('合法受管路径不拦截', () => {
    const valid = join(resolveMediaDir(), 'a.png');
    expect(
      previewMediaDeleteBatchApproval({
        filePaths: JSON.stringify([valid]),
      })
    ).toBeNull();
  });

  it('非法 JSON 与空数组仍交给执行期报错', () => {
    expect(
      previewMediaDeleteBatchApproval({ filePaths: 'not-json' })
    ).toBeNull();
    expect(
      previewMediaDeleteBatchApproval({ filePaths: JSON.stringify([]) })
    ).toBeNull();
  });
});
