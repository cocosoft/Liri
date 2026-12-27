/**
 * 文档导出失败 HTTP 映射：仅按结构化 render code 映射，禁止匹配错误文案。
 */
import { describe, expect, it } from 'bun:test';
import { mapDocExportFailureToHttp } from '../../src/modules/doc/api/docExportErrorMapping';

describe('文档导出失败 HTTP 映射', () => {
  it('RENDER_ENCRYPTED 任意文案 ⇒ 422 password_protected', () => {
    expect(
      mapDocExportFailureToHttp({
        code: 'RENDER_ENCRYPTED',
        message: 'file is protected',
      })
    ).toEqual({
      status: 422,
      code: 'password_protected',
      message: 'file is protected',
    });
  });

  it('RENDER_FAILED 文案含「未加密」不误判密码保护 ⇒ 500 export_failed', () => {
    expect(
      mapDocExportFailureToHttp({
        code: 'RENDER_FAILED',
        message: 'LibreOffice 转换失败：请确认文件未加密',
      })
    ).toEqual({
      status: 500,
      code: 'export_failed',
      message: 'LibreOffice 转换失败：请确认文件未加密',
    });
  });

  it('既有结构化错误码映射保持', () => {
    const cases: Array<[string, number, string]> = [
      ['RENDER_BACKEND_UNAVAILABLE', 503, 'engine_unavailable'],
      ['RENDER_TIMEOUT', 504, 'timeout'],
      ['RENDER_UNSUPPORTED_FORMAT', 400, 'unsupported_format'],
      ['RENDER_INVALID_ARGUMENT', 400, 'invalid_argument'],
      ['RENDER_PAGE_RANGE_INVALID', 400, 'invalid_argument'],
      ['RENDER_FILE_NOT_FOUND', 404, 'not_found'],
      ['RENDER_INPUT_TOO_LARGE', 413, 'file_too_large'],
      ['RENDER_OUTPUT_TOO_LARGE', 413, 'file_too_large'],
      ['RENDER_CORRUPT', 422, 'corrupt_file'],
    ];
    for (const [renderCode, status, code] of cases) {
      expect(
        mapDocExportFailureToHttp({ code: renderCode, message: 'msg' })
      ).toEqual({ status, code, message: 'msg' });
    }
    expect(
      mapDocExportFailureToHttp({ code: 'UNKNOWN_CODE', message: 'boom' })
    ).toEqual({ status: 500, code: 'export_failed', message: 'boom' });
  });
});
