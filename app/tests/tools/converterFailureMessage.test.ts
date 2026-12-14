/**
 * 转换器失败文案必须**可行动**（2026-12-14，会话 `session_mxmvk5wz36185d0a62`）。
 *
 * 真机：`file_read(.docx)` 只拿到 `转换失败`（错误码文案），真实原因
 *（`Cannot find module 'mammoth'`）只留在 warning 日志里 ⇒ 模型无法据此修正，
 * 改为 `bash + python` 自行解析，触发一串审批（file_write / bash ×2）。
 *
 * 本组钉住 `describeConverterFailure` 的取值优先级与 Registry 的最终文案：
 *  - 缺可选依赖（唯一能自助修复）> 转换器 `note` > 底层 `cause.message` > 自身 message；
 *  - 最终 error 的 message 必须带上具体原因，并保留 CONVERSION_FAILED 错误码。
 */
import { describe, expect, it } from 'bun:test';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  ErrorCodes,
} from '@openliri/infra/error';
import {
  ConverterRegistry,
  describeConverterFailure,
} from '@openliri/tool-office/converter/engine/ConverterRegistry';
import type { BaseConverter } from '@openliri/tool-office/converter/engine/BaseConverter';

/** 只实现 Registry 需要的接口（accepts/convert/name/priority/…） */
function stubConverter(
  name: string,
  onConvert: () => Promise<never>
): BaseConverter {
  return {
    name,
    priority: 0,
    supportedExtensions: ['.docx'],
    supportedMimeTypes: [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ],
    accepts: () => true,
    convert: onConvert,
  } as unknown as BaseConverter;
}

const CONTEXT = {
  fileInfo: {
    path: 'C:/tmp/论文.docx',
    extension: '.docx',
    mimeType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: 1024,
  },
  content: Buffer.from(''),
};

describe('describeConverterFailure', () => {
  it('缺可选依赖优先：给出「缺什么 + 怎么装」', () => {
    const err = AppError.fromCode(ErrorCodes.MISSING_DEPENDENCY, {
      context: { dependency: 'mammoth', note: '运行：npm install mammoth' },
    });
    const text = describeConverterFailure(err);
    expect(text).toContain('缺少可选依赖 mammoth');
    expect(text).toContain('npm install mammoth');
  });

  it('无依赖信息时回落到底层 cause.message', () => {
    const err = new AppError(
      '转换失败',
      ErrorCategory.DATA,
      ErrorSeverity.HIGH
    );
    err.cause = new Error("Cannot find module 'mammoth'");
    expect(describeConverterFailure(err)).toContain(
      "Cannot find module 'mammoth'"
    );
  });

  it('既无 context 也无 cause 时回落到自身 message', () => {
    expect(describeConverterFailure(new Error('docx 解析 超时（30s）'))).toBe(
      'docx 解析 超时（30s）'
    );
  });
});

describe('ConverterRegistry 最终失败文案', () => {
  it('把每个转换器的具体原因并入 message，不再只报「转换失败」', async () => {
    const registry = new ConverterRegistry();
    registry.register(
      stubConverter('docx', () =>
        Promise.reject(
          AppError.fromCode(ErrorCodes.MISSING_DEPENDENCY, {
            context: {
              dependency: 'mammoth',
              note: '运行：npm install mammoth',
            },
          })
        )
      )
    );

    let caught: unknown;
    try {
      await registry.findAndConvert(CONTEXT);
    } catch (e) {
      caught = e;
    }

    const err = caught as AppError;
    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe(String(ErrorCodes.CONVERSION_FAILED.code));
    expect(err.message).toContain('转换失败（.docx）');
    expect(err.message).toContain('docx: 缺少可选依赖 mammoth');
    // 结构化上下文保留，供审计与日志
    expect(err.context?.attemptedConverters).toEqual(['docx']);
  });

  it('多转换器全部失败时逐个列出原因', async () => {
    const registry = new ConverterRegistry();
    registry.register(
      stubConverter('docx', () => Promise.reject(new Error('坏文件')))
    );
    registry.register(
      stubConverter('fallback', () => Promise.reject(new Error('无法识别')))
    );

    let caught: unknown;
    try {
      await registry.findAndConvert(CONTEXT);
    } catch (e) {
      caught = e;
    }

    const message = (caught as AppError).message;
    expect(message).toContain('docx: 坏文件');
    expect(message).toContain('fallback: 无法识别');
  });
});
