import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';
/** 2026-12-26：知识库 raw 摄取配额（根因：file_read/附件持续摄取无上限，raw 达 4600+ 文件 / 331MB） */
export interface KnowledgeRawQuota {
  maxFiles: number;
  maxBytes: number;
}

const DEFAULT_MAX_FILES = 5000;
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveKnowledgeRawQuota(
  env: Record<string, string | undefined> = readUtilEnvSnapshot()
): KnowledgeRawQuota {
  return {
    maxFiles: parsePositiveInt(
      env['LIRI_KNOWLEDGE_MAX_RAW_FILES'],
      DEFAULT_MAX_FILES
    ),
    maxBytes: parsePositiveInt(
      env['LIRI_KNOWLEDGE_MAX_RAW_BYTES'],
      DEFAULT_MAX_BYTES
    ),
  };
}

export type KnowledgeRawQuotaCheck =
  | { ok: true }
  | { ok: false; reason: 'max-files' | 'max-bytes'; message: string };

export function evaluateKnowledgeRawQuota(
  current: { files: number; bytes: number },
  incomingBytes: number,
  quota: KnowledgeRawQuota
): KnowledgeRawQuotaCheck {
  if (current.files + 1 > quota.maxFiles) {
    return {
      ok: false,
      reason: 'max-files',
      message: `知识库 raw 文件数已达上限（${current.files}/${quota.maxFiles}）`,
    };
  }
  // #2119：NaN/Infinity/负数 incomingBytes fail-closed，不能绕过字节配额
  if (!Number.isFinite(incomingBytes) || incomingBytes < 0) {
    return {
      ok: false,
      reason: 'max-bytes',
      message: `无效的字节数（incomingBytes=${String(incomingBytes)}），拒绝写入`,
    };
  }
  if (current.bytes + incomingBytes > quota.maxBytes) {
    return {
      ok: false,
      reason: 'max-bytes',
      message: `知识库 raw 存储已达上限（${current.bytes}+${incomingBytes}/${quota.maxBytes} bytes）`,
    };
  }
  return { ok: true };
}
