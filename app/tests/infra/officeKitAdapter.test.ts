/**
 * LibreOffice Kit 适配器回归（K1，2026-12-20）：入口解析 / 参数透传 / 错误码映射。
 * 注入 runner 或假 CLI 脚本，不依赖 194MB 真实引擎。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultOfficeKitRunner,
  kitConvertOfficeDocument,
  kitConvertToPdf,
  kitRecalculateXlsx,
  kitRenderImages,
  resolveOfficeKitCli,
  type OfficeKitCli,
} from '@openliri/infra/media/doc/officeKitAdapter';
import { DocumentRenderError } from '@openliri/infra/media/doc/renderErrors';

const FAKE_ENTRY: OfficeKitCli = {
  runtime: process.execPath,
  cliPath: '/fake/lib/cli.js',
};

describe('officeKitAdapter · 入口解析', () => {
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-kit-resolve-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('环境变量覆盖：CLI 与运行时都存在时解析成功', () => {
    const cli = join(dir, 'cli.js');
    const runtime = join(dir, 'bun.exe');
    writeFileSync(cli, '// fake cli');
    writeFileSync(runtime, 'fake-runtime');
    const entry = resolveOfficeKitCli({
      env: {
        PATH: '',
        LIRI_LIBREOFFICE_KIT_CLI: cli,
        LIRI_LIBREOFFICE_KIT_RUNTIME: runtime,
      },
      platform: 'win32',
      pyappHome: join(dir, 'empty-home'),
      exeDir: join(dir, 'empty-exe'),
      projectRoot: join(dir, 'empty-root'),
    });
    expect(entry).toEqual({ runtime, cliPath: cli });
  });

  it('找不到 CLI 时返回 null（不抛错，由调用方回退）', () => {
    const entry = resolveOfficeKitCli({
      env: { PATH: '' },
      platform: 'linux',
      pyappHome: join(dir, 'empty-home-2'),
      exeDir: join(dir, 'empty-exe-2'),
      projectRoot: join(dir, 'empty-root-2'),
    });
    expect(entry).toBeNull();
  });

  it('sidecar 目录命中：~/.pyapp/tools/libreoffice-kit/node_modules/...', () => {
    const home = join(dir, 'home');
    const cli = join(
      home,
      'tools',
      'libreoffice-kit',
      'node_modules',
      '@deepseek-ai',
      'libreoffice-kit',
      'lib',
      'cli.js'
    );
    mkdirSync(join(cli, '..'), { recursive: true });
    writeFileSync(cli, '// sidecar cli');
    const runtime = join(dir, 'runtime-bin');
    writeFileSync(runtime, 'fake');
    const entry = resolveOfficeKitCli({
      env: { PATH: '', LIRI_LIBREOFFICE_KIT_RUNTIME: runtime },
      platform: 'win32',
      pyappHome: home,
      exeDir: join(dir, 'empty-exe-3'),
      projectRoot: join(dir, 'empty-root-3'),
    });
    expect(entry).toEqual({ runtime, cliPath: cli });
  });
});

describe('officeKitAdapter · 操作参数与错误映射（注入 runner）', () => {
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-kit-op-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('kitConvertToPdf：透传 convert 参数、读取 missingFonts、cleanup 清理工作目录', async () => {
    const input = join(dir, 'a.docx');
    writeFileSync(input, 'docx');
    let captured: string[] = [];
    let workDir = '';
    const res = await kitConvertToPdf(input, {
      entry: FAKE_ENTRY,
      timeoutMs: 5000,
      runner: async (_entry, args) => {
        captured = args;
        const outputPath = args[args.indexOf('--output') + 1]!;
        workDir = join(outputPath, '..');
        writeFileSync(outputPath, '%PDF-1.7\n%%EOF\n');
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            backend: 'native',
            missingFonts: ['SimSun', 123],
            outputPath,
          }),
        };
      },
    });
    expect(captured.slice(0, 4)).toEqual([
      'convert',
      '--input',
      input,
      '--output',
    ]);
    expect(captured).toContain('--timeout-ms');
    expect(captured[captured.indexOf('--timeout-ms') + 1]).toBe('5000');
    expect(res.missingFonts).toEqual(['SimSun']);
    expect(existsSync(res.pdfPath)).toBe(true);
    expect(existsSync(workDir)).toBe(true);
    res.cleanup();
    expect(existsSync(workDir)).toBe(false);
  });

  it('kitConvertOfficeDocument：按目标扩展名输出（doc → docx）并拒绝非法目标格式', async () => {
    const input = join(dir, 'old.doc');
    writeFileSync(input, 'ole-doc');
    let captured: string[] = [];
    const res = await kitConvertOfficeDocument(input, 'docx', {
      entry: FAKE_ENTRY,
      runner: async (_entry, args) => {
        captured = args;
        const outputPath = args[args.indexOf('--output') + 1]!;
        writeFileSync(outputPath, 'converted-docx');
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({ backend: 'native', missingFonts: [] }),
        };
      },
    });
    expect(captured.slice(0, 4)).toEqual([
      'convert',
      '--input',
      input,
      '--output',
    ]);
    expect(res.filePath.endsWith('.docx')).toBe(true);
    expect(readFileSync(res.filePath).toString()).toBe('converted-docx');
    res.cleanup();
    expect(existsSync(res.workDir)).toBe(false);

    await expect(
      kitConvertOfficeDocument(input, 'exe', { entry: FAKE_ENTRY })
    ).rejects.toMatchObject({ code: 'RENDER_UNSUPPORTED_FORMAT' });
  });

  it('kitRecalculateXlsx：透传 recalculate 参数并校验输出存在', async () => {
    const input = join(dir, 'book.xlsx');
    writeFileSync(input, 'xlsx');
    let captured: string[] = [];
    const res = await kitRecalculateXlsx(input, {
      entry: FAKE_ENTRY,
      runner: async (_entry, args) => {
        captured = args;
        const outputPath = args[args.indexOf('--output') + 1]!;
        writeFileSync(outputPath, 'xlsx-recalc');
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({ backend: 'native', missingFonts: [] }),
        };
      },
    });
    expect(captured.slice(0, 4)).toEqual([
      'recalculate',
      '--input',
      input,
      '--output',
    ]);
    expect(res.missingFonts).toEqual([]);
    expect(readFileSync(res.xlsxPath).toString()).toBe('xlsx-recalc');
    res.cleanup();
  });

  it('kitRenderImages：透传 --pages / --sheet / --range / --dpi / --max-pages', async () => {
    const input = join(dir, 'book.xlsx');
    writeFileSync(input, 'xlsx');
    let captured: string[] = [];
    const outputDir = join(dir, 'render-out');
    const res = await kitRenderImages(input, {
      entry: FAKE_ENTRY,
      outputDir,
      sheet: 'Summary',
      range: 'A1:B4',
      dpi: 144,
      maxPages: 20,
      timeoutMs: 3000,
      runner: async (_entry, args) => {
        captured = args;
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            schemaVersion: 1,
            pageCount: 1,
            images: [
              {
                index: 1,
                sheet: 'Summary',
                range: 'A1:B4',
                path: join(outputDir, 'page-0001.png'),
                width: 100,
                height: 60,
                byteLength: 10,
              },
            ],
            missingFonts: ['FontX'],
          }),
        };
      },
    });
    expect(captured.slice(0, 4)).toEqual([
      'render',
      '--input',
      input,
      '--output-dir',
    ]);
    expect(captured).toContain('--sheet');
    expect(captured[captured.indexOf('--sheet') + 1]).toBe('Summary');
    expect(captured).toContain('--range');
    expect(captured[captured.indexOf('--range') + 1]).toBe('A1:B4');
    expect(captured[captured.indexOf('--dpi') + 1]).toBe('144');
    expect(captured[captured.indexOf('--max-pages') + 1]).toBe('20');
    expect(res.pageCount).toBe(1);
    expect(res.images).toHaveLength(1);
    expect(res.missingFonts).toEqual(['FontX']);
  });

  it('错误码映射：timeout / unavailable / encrypted / too-large / corrupt / failed', async () => {
    const input = join(dir, 'x.pdf');
    writeFileSync(input, 'pdf');
    const failWith = async (
      errorCode: string,
      errorMessage: string
    ): Promise<string> => {
      try {
        await kitConvertToPdf(input, {
          entry: FAKE_ENTRY,
          runner: async () => ({
            ok: false,
            code: 1,
            stderr: '',
            stdout: '',
            errorCode,
            errorMessage,
          }),
        });
        return 'no-throw';
      } catch (err) {
        return err instanceof DocumentRenderError ? err.code : 'not-render';
      }
    };
    expect(await failWith('timeout', 'deadline exceeded')).toBe(
      'RENDER_TIMEOUT'
    );
    expect(await failWith('unavailable', 'engine missing')).toBe(
      'RENDER_BACKEND_UNAVAILABLE'
    );
    expect(
      await failWith('invalid-document', 'document is password protected')
    ).toBe('RENDER_ENCRYPTED');
    expect(await failWith('input-too-large', 'too big')).toBe(
      'RENDER_INPUT_TOO_LARGE'
    );
    expect(await failWith('output-too-large', 'too big')).toBe(
      'RENDER_OUTPUT_TOO_LARGE'
    );
    expect(await failWith('unsupported-format', 'nope')).toBe(
      'RENDER_UNSUPPORTED_FORMAT'
    );
    expect(await failWith('invalid-document', 'bad xml')).toBe(
      'RENDER_CORRUPT'
    );
    expect(await failWith('failed', 'boom')).toBe('RENDER_FAILED');
  });

  it('entry=null ⇒ 直接 RENDER_BACKEND_UNAVAILABLE（不启动进程）', async () => {
    const input = join(dir, 'b.docx');
    writeFileSync(input, 'docx');
    let called = false;
    try {
      await kitConvertToPdf(input, {
        entry: null,
        runner: async () => {
          called = true;
          return { ok: true, code: 0, stderr: '', stdout: '{}' };
        },
      });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentRenderError);
      expect((err as DocumentRenderError).code).toBe(
        'RENDER_BACKEND_UNAVAILABLE'
      );
    }
    expect(called).toBe(false);
  });

  it('defaultOfficeKitRunner：解析 stderr JSON 错误并保留 code', async () => {
    const cli = join(dir, 'fake-cli-fail.js');
    writeFileSync(
      cli,
      'process.stderr.write(JSON.stringify({ code: "invalid-document", error: "bad zip" })); process.exitCode = 1;'
    );
    const res = await defaultOfficeKitRunner(
      { runtime: process.execPath, cliPath: cli },
      ['convert', '--input', 'x', '--output', 'y'],
      5000
    );
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('invalid-document');
    expect(res.errorMessage).toBe('bad zip');
  });
});
