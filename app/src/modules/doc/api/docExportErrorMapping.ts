/**
 * 文档导出失败结果 → HTTP 错误映射。
 * 仅依据结构化 render code 决策，禁止通过错误文案正则判断（CS02）。
 */

interface RenderErrorMapping {
  status: number;
  code: string;
}

const RENDER_ERROR_MAPPING: Record<string, RenderErrorMapping> = {
  RENDER_BACKEND_UNAVAILABLE: { status: 503, code: 'engine_unavailable' },
  RENDER_TIMEOUT: { status: 504, code: 'timeout' },
  RENDER_UNSUPPORTED_FORMAT: { status: 400, code: 'unsupported_format' },
  RENDER_INVALID_ARGUMENT: { status: 400, code: 'invalid_argument' },
  RENDER_PAGE_RANGE_INVALID: { status: 400, code: 'invalid_argument' },
  RENDER_FILE_NOT_FOUND: { status: 404, code: 'not_found' },
  RENDER_INPUT_TOO_LARGE: { status: 413, code: 'file_too_large' },
  RENDER_OUTPUT_TOO_LARGE: { status: 413, code: 'file_too_large' },
  RENDER_CORRUPT: { status: 422, code: 'corrupt_file' },
  RENDER_ENCRYPTED: { status: 422, code: 'password_protected' },
};

const FALLBACK_MAPPING: RenderErrorMapping = {
  status: 500,
  code: 'export_failed',
};

export interface DocExportFailureOutcome {
  code: string;
  message: string;
}

export interface DocExportHttpError {
  status: number;
  code: string;
  message: string;
}

/** 将 prepareDocExport 的 export-failed 结果映射为 HTTP 错误载荷 */
export function mapDocExportFailureToHttp(
  outcome: DocExportFailureOutcome
): DocExportHttpError {
  const mapped = RENDER_ERROR_MAPPING[outcome.code] ?? FALLBACK_MAPPING;
  return {
    status: mapped.status,
    code: mapped.code,
    message: outcome.message,
  };
}
