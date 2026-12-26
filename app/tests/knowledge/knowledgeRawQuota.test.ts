import { describe, expect, it } from 'bun:test';
import {
  evaluateKnowledgeRawQuota,
  resolveKnowledgeRawQuota,
} from '../../../packages/knowledge/src/knowledge/ingestion/rawQuota';

describe('知识库 raw 摄取配额护栏', () => {
  it('默认配额与 env 覆盖；非法值回落默认', () => {
    expect(resolveKnowledgeRawQuota({})).toEqual({
      maxFiles: 5000,
      maxBytes: 512 * 1024 * 1024,
    });
    expect(
      resolveKnowledgeRawQuota({
        LIRI_KNOWLEDGE_MAX_RAW_FILES: '10',
        LIRI_KNOWLEDGE_MAX_RAW_BYTES: '2048',
      })
    ).toEqual({ maxFiles: 10, maxBytes: 2048 });
    expect(
      resolveKnowledgeRawQuota({
        LIRI_KNOWLEDGE_MAX_RAW_FILES: '0',
        LIRI_KNOWLEDGE_MAX_RAW_BYTES: 'bad',
      })
    ).toEqual({ maxFiles: 5000, maxBytes: 512 * 1024 * 1024 });
  });

  it('文件数/字节数超限返回明确原因，边界允许写入', () => {
    const quota = { maxFiles: 2, maxBytes: 100 };
    expect(
      evaluateKnowledgeRawQuota({ files: 1, bytes: 50 }, 50, quota)
    ).toEqual({
      ok: true,
    });
    expect(evaluateKnowledgeRawQuota({ files: 2, bytes: 0 }, 1, quota)).toEqual(
      {
        ok: false,
        reason: 'max-files',
        message: '知识库 raw 文件数已达上限（2/2）',
      }
    );
    expect(
      evaluateKnowledgeRawQuota({ files: 1, bytes: 90 }, 20, quota)
    ).toMatchObject({
      ok: false,
      reason: 'max-bytes',
    });
  });
});
