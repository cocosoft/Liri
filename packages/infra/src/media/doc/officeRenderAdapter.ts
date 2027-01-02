// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * Office 页面渲染适配器（T-11 Phase A，2026-12-18）
 *
 * 职责单一：把 Office 文档（pptx/docx/xlsx）通过本机 LibreOffice headless 转成临时 PDF，
 * 供 `renderService` 复用既有 PDF 渲染器输出页面图片。
 *
 * 约束：
 * - 不拼接 shell 字符串，一律用 `spawn` 参数数组（防路径含引号/特殊字符注入）；
 * - 输出目录与 LibreOffice profile 都在受管 temp 内，输入只读、不写工作区；
 * - 超时杀进程；失败返回结构化错误（`DocumentRenderError`），由工具层给可行动提示；
 * - 不自动安装/下载 LibreOffice；缺失时如实报 `RENDER_BACKEND_UNAVAILABLE`。
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolveTempDir } from '@openliri/infra/environment';
import { readUtilEnvSnapshot } from '../../utils/envAccess';
import { getLogger } from '@openliri/infra/monitoring';
import { DEFAULT_OFFICE_CONVERT_TIMEOUT_MS } from '../../constants/mediaLimits';
import { DocumentRenderError } from './renderErrors';

const logger = getLogger('media:doc:office-render');

export interface OfficeConvertExecResult {
  code: number | null;
  stderr: string;
}

/** 可注入的进程执行器（单测验证参数数组/超时，不真的启动 LibreOffice） */
export type OfficeConvertRunner = (
  command: string,
  args: string[],
  timeoutMs: number
) => Promise<OfficeConvertExecResult>;

export interface ConvertOfficeToPdfOptions {
  sofficePath: string;
  timeoutMs?: number;
  runner?: OfficeConvertRunner;
}

export interface ConvertOfficeToPdfResult {
  pdfPath: string;
  /** 本次转换的临时工作目录（含 profile/out；调用方渲染完成后可 cleanup） */
  workDir: string;
  cleanup: () => void;
}

/** 在 PATH 中查找可执行文件（按平台补 PATHEXT） */
export function findExecutableInPath(
  name: string,
  env: NodeJS.ProcessEnv = readUtilEnvSnapshot(),
  platform: NodeJS.Platform = process.platform
): string | null {
  const pathEnv = env.PATH ?? env.Path ?? '';
  if (!pathEnv) return null;
  const dirs = pathEnv.split(platform === 'win32' ? ';' : ':');
  const exts =
    platform === 'win32'
      ? (env.PATHEXT ?? '.EXE;.CMD;.BAT')
          .split(';')
          .filter(Boolean)
          .map((e) => e.toLowerCase())
      : [''];
  for (const dir of dirs) {
    const trimmed = dir.trim().replace(/^"|"$/g, '');
    if (!trimmed) continue;
    for (const ext of exts) {
      const candidate = join(
        trimmed,
        platform === 'win32' ? `${name}${ext}` : name
      );
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * 解析本机 LibreOffice（soffice）可执行路径。
 *
 * 顺序：平台常见安装路径 → PATH。找不到返回 `null`（不抛错，由调用方给结构化不可用）。
 */
export function resolveSofficePath(
  env: NodeJS.ProcessEnv = readUtilEnvSnapshot(),
  platform: NodeJS.Platform = process.platform
): string | null {
  const candidates: string[] = [];
  if (platform === 'win32') {
    const pf = env.ProgramFiles ?? 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    candidates.push(
      join(pf, 'LibreOffice', 'program', 'soffice.exe'),
      join(pf86, 'LibreOffice', 'program', 'soffice.exe')
    );
  } else if (platform === 'darwin') {
    candidates.push('/Applications/LibreOffice.app/Contents/MacOS/soffice');
  } else {
    candidates.push('/usr/bin/soffice', '/usr/local/bin/soffice');
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return findExecutableInPath('soffice', env, platform);
}

/** 默认 LibreOffice 执行器（execFile 参数数组；供导出/重算等复用）。 */
export function defaultOfficeConvertRunner(
  command: string,
  args: string[],
  timeoutMs: number
): Promise<OfficeConvertExecResult> {
  return new Promise((resolve, reject) => {
    // execFile 参数数组：不经过 shell；timeout 到点由 Node 杀子进程
    execFile(
      command,
      args,
      {
        windowsHide: true,
        timeout: timeoutMs,
        encoding: 'utf8',
        maxBuffer: 256 * 1024,
      },
      (err, _stdout, stderr) => {
        const stderrText = String(stderr ?? '').trim();
        if (!err) {
          resolve({ code: 0, stderr: stderrText });
          return;
        }
        const nodeErr = err as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: string;
        };
        if (
          nodeErr.killed ||
          nodeErr.signal ||
          /timed out|ETIMEDOUT/i.test(nodeErr.message)
        ) {
          reject(
            Object.assign(new Error('LibreOffice conversion timed out'), {
              code: 'ETIMEDOUT',
            })
          );
          return;
        }
        if (nodeErr.code === 'ENOENT') {
          reject(err);
          return;
        }
        resolve({
          code: typeof nodeErr.code === 'number' ? nodeErr.code : 1,
          stderr: stderrText,
        });
      }
    );
  });
}

function mapConvertError(err: unknown, inputPath: string): DocumentRenderError {
  if (err instanceof DocumentRenderError) return err;
  const code = (err as { code?: string })?.code;
  const message = err instanceof Error ? err.message : String(err);
  if (code === 'ETIMEDOUT' || /timed out|timeout/i.test(message)) {
    return new DocumentRenderError(
      'RENDER_TIMEOUT',
      `LibreOffice 转换超时：${inputPath}`,
      {
        format: 'office',
        hint: '可减少页数或降低 dpi 后重试；也可改用 doc_inspect / file_read 读取文本。',
      }
    );
  }
  if (code === 'ENOENT') {
    return new DocumentRenderError(
      'RENDER_BACKEND_UNAVAILABLE',
      `未找到 LibreOffice（soffice）：${inputPath}`,
      {
        format: 'office',
        hint: '请安装 LibreOffice 后重试；也可改用 doc_inspect / file_read 读取文本与备注。',
      }
    );
  }
  return new DocumentRenderError(
    'RENDER_FAILED',
    `LibreOffice 转换失败：${message}`,
    {
      format: 'office',
      hint: '请确认文件未损坏/未加密；也可改用 doc_inspect / file_read 读取文本通道。',
    }
  );
}

function classifyConvertFailure(
  stderr: string,
  inputPath: string
): DocumentRenderError {
  const lower = stderr.toLowerCase();
  if (
    lower.includes('password') ||
    lower.includes('encrypted') ||
    lower.includes('加密')
  ) {
    return new DocumentRenderError(
      'RENDER_ENCRYPTED',
      `文件受密码保护，无法渲染：${inputPath}`,
      {
        format: 'office',
        hint: '请先解密文件后重试；也可改用文本通道（如文件未加密部分）。',
      }
    );
  }
  return new DocumentRenderError(
    'RENDER_FAILED',
    `LibreOffice 转换失败：${stderr || '未生成 PDF 输出'}`,
    {
      format: 'office',
      hint: '请确认文件未损坏/格式受支持；也可改用 doc_inspect / file_read 读取文本通道。',
    }
  );
}

/** 清理临时目录（失败仅记日志，不掩盖主错误） */
function cleanupDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    logger.warn('office-render:cleanup_failed', {
      dir,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Office → 临时 PDF。
 *
 * 产物落在 `resolveTempDir()/document-render/<uuid>/out`；`cleanup()` 删除整个工作目录。
 */
export async function convertOfficeToPdf(
  inputPath: string,
  options: ConvertOfficeToPdfOptions
): Promise<ConvertOfficeToPdfResult> {
  const { sofficePath, timeoutMs = DEFAULT_OFFICE_CONVERT_TIMEOUT_MS } =
    options;
  if (!sofficePath || !existsSync(sofficePath)) {
    throw new DocumentRenderError(
      'RENDER_BACKEND_UNAVAILABLE',
      `未找到 LibreOffice（soffice）：${sofficePath || '(未安装)'}`,
      {
        format: 'office',
        hint: '请安装 LibreOffice 后重试；也可改用 doc_inspect / file_read 读取文本与备注。',
      }
    );
  }

  const workDir = join(resolveTempDir(), 'document-render', randomUUID());
  const outDir = join(workDir, 'out');
  const profileDir = join(workDir, 'profile');
  mkdirSync(outDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });
  const cleanup = (): void => cleanupDir(workDir);

  const args = [
    '--headless',
    '--norestore',
    '--nologo',
    '--nolockcheck',
    `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
    '--convert-to',
    'pdf',
    '--outdir',
    outDir,
    inputPath,
  ];
  const runner = options.runner ?? defaultOfficeConvertRunner;

  try {
    let result: OfficeConvertExecResult;
    try {
      result = await runner(sofficePath, args, timeoutMs);
    } catch (err) {
      throw mapConvertError(err, inputPath);
    }
    if (result.code !== 0) {
      throw classifyConvertFailure(
        result.stderr || `退出码 ${String(result.code)}`,
        inputPath
      );
    }
    const pdfs = readdirSync(outDir).filter((name) =>
      name.toLowerCase().endsWith('.pdf')
    );
    if (pdfs.length === 0) {
      throw classifyConvertFailure(result.stderr, inputPath);
    }
    const pdfPath = join(outDir, pdfs[0]!);
    const size = statSync(pdfPath).size;
    if (size <= 0) {
      throw new DocumentRenderError(
        'RENDER_FAILED',
        `LibreOffice 输出为空文件：${inputPath}`,
        {
          format: 'office',
          hint: '请确认文件未损坏；也可改用 doc_inspect / file_read 读取文本通道。',
        }
      );
    }
    return { pdfPath, workDir, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}
