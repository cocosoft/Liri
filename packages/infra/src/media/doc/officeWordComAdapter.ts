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
 * Windows Microsoft Word COM 文档 → PDF 回退适配器（2026-12-21）。
 *
 * 背景（真机 `session_mxwgk0nxb19b04f959`）：用户机器装有 Microsoft Word，但未安装
 * LibreOffice / LibreOffice Kit ⇒ `document_render` 与 `file_convert(target_format=pdf)`
 * 全部报 `RENDER_BACKEND_UNAVAILABLE`，Word 渲染任务整轮卡死。
 *
 * 约束：
 * - 只在 win32 且本机存在 WINWORD.EXE 时启用，作为 Kit / soffice 之后的最后回退；
 * - 不拼接 shell 字符串：统一 `execFile(powershell.exe, [..., script, -InPath, ...])` 参数数组；
 * - 脚本内容固定（ASCII），输入/输出路径经 argv 传入；错误消息写入 UTF-8 状态文件，
 *   避免 PowerShell 重定向输出按控制台码页编码导致中文乱码；
 * - 临时目录在受管 temp 内，结束清理；超时杀子进程并归因 `RENDER_TIMEOUT`。
 */
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { extname, join } from 'node:path';
import { resolveTempDir } from '@openliri/infra/environment';
import { readUtilEnvSnapshot } from '../../utils/envAccess';
import { getLogger } from '@openliri/infra/monitoring';
import { WORD_COM_DEFAULT_TIMEOUT_MS } from '../../constants/mediaLimits';
import { findExecutableInPath } from './officeRenderAdapter';
import { DocumentRenderError } from './renderErrors';

const logger = getLogger('media:doc:word-com');

const WORD_COM_FORMATS = new Set(['.docx', '.doc']);

/** 脚本固定内容（ASCII only；路径经 argv 传入，不拼接 shell） */
const WORD_COM_SCRIPT = [
  'param(',
  '  [Parameter(Mandatory=$true)][string]$InPath,',
  '  [Parameter(Mandatory=$true)][string]$OutPath,',
  '  [Parameter(Mandatory=$true)][string]$StatusPath,',
  '  [Parameter(Mandatory=$true)][string]$PidPath',
  ')',
  "$ErrorActionPreference = 'Stop'",
  '$word = $null',
  '$doc = $null',
  '$ok = $false',
  '$msg = ""',
  'try {',
  '  $before = @(Get-Process -Name WINWORD -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })',
  '  $word = New-Object -ComObject Word.Application',
  '  $spawned = Get-Process -Name WINWORD -ErrorAction SilentlyContinue | Where-Object { $before -notcontains $_.Id } | Select-Object -First 1',
  '  if ($spawned) { [System.IO.File]::WriteAllText($PidPath, [string]$spawned.Id) }',
  '  $word.Visible = $false',
  '  $word.DisplayAlerts = 0',
  '  $doc = $word.Documents.Open($InPath, $false, $true)',
  '  $doc.ExportAsFixedFormat($OutPath, 17)',
  '  $ok = $true',
  '} catch {',
  '  $msg = $_.Exception.Message',
  '} finally {',
  '  if ($doc) { try { $doc.Close($false) } catch {} }',
  '  if ($word) { try { $word.Quit() } catch {} }',
  '}',
  '$utf8 = New-Object System.Text.UTF8Encoding($false)',
  'if ($ok) { [System.IO.File]::WriteAllText($StatusPath, "OK", $utf8); exit 0 }',
  'if (-not $msg) { $msg = "Word COM export failed" }',
  '[System.IO.File]::WriteAllText($StatusPath, $msg, $utf8)',
  'exit 1',
].join('\n');

export interface WordComExecResult {
  code: number | null;
  stderr?: string;
  killed?: boolean;
}

/** 可注入的 PowerShell 执行器（单测不真启动 Word） */
export type WordComRunner = (
  command: string,
  args: string[],
  timeoutMs: number
) => Promise<WordComExecResult>;

export interface WordComConvertOptions {
  timeoutMs?: number;
  runner?: WordComRunner;
}

export interface WordComConvertResult {
  pdfPath: string;
  cleanup: () => void;
}

/** 仅 Word 可处理的格式走 Word COM 回退（xlsx/pptx 仍依赖 LibreOffice/Kit） */
export function isWordComSupportedFormat(inputPath: string): boolean {
  return WORD_COM_FORMATS.has(extname(inputPath).toLowerCase());
}

/** 探测本机是否安装 Microsoft Word（win32：常见安装路径 + PATH） */
export function isWordComAvailable(
  env: NodeJS.ProcessEnv = readUtilEnvSnapshot(),
  platform: NodeJS.Platform = process.platform,
  pathExists: (path: string) => boolean = existsSync
): boolean {
  if (platform !== 'win32') return false;
  const pf = env.ProgramFiles ?? 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const candidates = [
    join(pf, 'Microsoft Office', 'root', 'Office16', 'WINWORD.EXE'),
    join(pf86, 'Microsoft Office', 'root', 'Office16', 'WINWORD.EXE'),
    join(pf, 'Microsoft Office', 'Office16', 'WINWORD.EXE'),
    join(pf86, 'Microsoft Office', 'Office16', 'WINWORD.EXE'),
  ];
  if (candidates.some((candidate) => pathExists(candidate))) return true;
  return findExecutableInPath('WINWORD', env, platform) !== null;
}

function resolvePowerShellPath(
  env: NodeJS.ProcessEnv = readUtilEnvSnapshot(),
  pathExists: (path: string) => boolean = existsSync
): string {
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows';
  const candidate = join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  return pathExists(candidate) ? candidate : 'powershell.exe';
}

const defaultWordComRunner: WordComRunner = (command, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
      },
      (err, _stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, stderr: String(stderr ?? '') });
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
          resolve({ code: null, killed: true, stderr: '' });
          return;
        }
        resolve({
          code: typeof nodeErr.code === 'number' ? nodeErr.code : 1,
          stderr: String(stderr ?? ''),
        });
      }
    );
  });

function mapWordComError(
  inputPath: string,
  detail: string,
  code: number | null
): DocumentRenderError {
  const lower = detail.toLowerCase();
  if (
    lower.includes('password') ||
    lower.includes('encrypted') ||
    detail.includes('密码') ||
    detail.includes('加密')
  ) {
    return new DocumentRenderError(
      'RENDER_ENCRYPTED',
      `文件受密码保护，无法渲染：${inputPath}`,
      {
        format: 'docx',
        hint: '请先解密文件后重试；也可改用 doc_inspect / file_read 读取文本通道。',
      }
    );
  }
  const backendMissing =
    /activex component can't create object|class not registered|80040154|retrieving the com class factory|creating an instance of the com component|无法创建|未注册类/i.test(
      detail
    );
  if (backendMissing) {
    return new DocumentRenderError(
      'RENDER_BACKEND_UNAVAILABLE',
      `Microsoft Word COM 不可用：${detail}`,
      {
        format: 'docx',
        hint: '请确认本机已正确安装 Microsoft Word（可在桌面正常启动），或安装 LibreOffice / 配置 LibreOffice Kit 后重试；也可改用 doc_inspect / file_read 读取文本通道。',
      }
    );
  }
  return new DocumentRenderError(
    'RENDER_FAILED',
    `Microsoft Word COM 导出失败：${detail || `退出码 ${String(code)}`}`,
    {
      format: 'docx',
      hint: '请确认文件未损坏且 Word 可正常打开（若有卡住的 WINWORD 进程可先关闭）；也可改用 doc_inspect / file_read 读取文本通道。',
    }
  );
}

/**
 * 超时/挂起时回收本次脚本拉起的 WINWORD 进程（2026-12-21）。
 *
 * 背景：`execFile` 超时只杀 powershell.exe，COM 拉起的 `WINWORD.EXE /Automation -Embedding`
 * 不会走脚本 `finally` 里的 `$word.Quit()`（脚本已被杀）⇒ 实测每次超时都留下孤儿 Word 进程。
 * 脚本在创建 Word 后把新进程 PID 写入 `$PidPath`，这里据此精确回收（不误杀其它 Word 窗口）。
 */
async function terminateRecordedWordPid(pidPath: string): Promise<void> {
  let pid = 0;
  try {
    if (!existsSync(pidPath)) return;
    pid = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10);
  } catch (err) {
    // @ignore-catch — PID 文件不可读 ⇒ 无法回收；只留痕，不掩盖原超时错误
    logger.warn('office-word-com:pid_read_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  if (!Number.isInteger(pid) || pid <= 0) return;
  await new Promise<void>((resolve) => {
    execFile(
      'taskkill',
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true },
      (err) => {
        if (err) {
          // @ignore-catch — 进程可能已自行退出，回收失败仅留痕
          logger.warn('office-word-com:orphan_kill_failed', {
            pid,
            error: err.message,
          });
        } else {
          logger.info('office-word-com:orphan_killed', { pid });
        }
        resolve();
      }
    );
  });
}

/**
 * 经 Microsoft Word COM 把 Word 文档（docx/doc）导出为临时 PDF。
 * 产物落在 `resolveTempDir()/office-word-com/<uuid>/out.pdf`；`cleanup()` 删除工作目录。
 */
export async function convertWordToPdfWithCom(
  inputPath: string,
  options: WordComConvertOptions = {}
): Promise<WordComConvertResult> {
  if (!existsSync(inputPath)) {
    throw new DocumentRenderError(
      'RENDER_FILE_NOT_FOUND',
      `待导出文件不存在：${inputPath}`,
      { format: 'docx' }
    );
  }
  const timeoutMs = options.timeoutMs ?? WORD_COM_DEFAULT_TIMEOUT_MS;
  const workDir = join(resolveTempDir(), 'office-word-com', randomUUID());
  mkdirSync(workDir, { recursive: true });
  const cleanup = (): void => {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch (err) {
      logger.warn('office-word-com:cleanup_failed', {
        dir: workDir,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const pdfPath = join(workDir, 'out.pdf');
  const scriptPath = join(workDir, 'convert-word.ps1');
  const statusPath = join(workDir, 'status.txt');
  const pidPath = join(workDir, 'word.pid');
  writeFileSync(scriptPath, WORD_COM_SCRIPT, 'utf8');
  const args = [
    '-NoProfile',
    '-NoLogo',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
    '-InPath',
    inputPath,
    '-OutPath',
    pdfPath,
    '-StatusPath',
    statusPath,
    '-PidPath',
    pidPath,
  ];

  try {
    const runner = options.runner ?? defaultWordComRunner;
    let result: WordComExecResult;
    try {
      result = await runner(resolvePowerShellPath(), args, timeoutMs);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      const message = err instanceof Error ? err.message : String(err);
      if (code === 'ETIMEDOUT' || /timed out|timeout/i.test(message)) {
        await terminateRecordedWordPid(pidPath);
        throw new DocumentRenderError(
          'RENDER_TIMEOUT',
          `Microsoft Word COM 导出超时：${inputPath}`,
          {
            format: 'docx',
            hint: '可关闭卡住的 Word 进程后重试；也可改用 doc_inspect / file_read 读取文本通道。',
          }
        );
      }
      throw new DocumentRenderError(
        'RENDER_FAILED',
        `Microsoft Word COM 导出失败：${message}`,
        {
          format: 'docx',
          hint: '请确认文件未损坏且 Word 可正常打开；也可改用 doc_inspect / file_read 读取文本通道。',
        }
      );
    }
    if (result.killed) {
      await terminateRecordedWordPid(pidPath);
      throw new DocumentRenderError(
        'RENDER_TIMEOUT',
        `Microsoft Word COM 导出超时（${timeoutMs}ms）：${inputPath}`,
        {
          format: 'docx',
          hint: '可关闭卡住的 Word 进程后重试；也可改用 doc_inspect / file_read 读取文本通道。',
        }
      );
    }
    let statusText = '';
    try {
      if (existsSync(statusPath)) {
        statusText = readFileSync(statusPath, 'utf8').trim();
      }
    } catch {
      // @ignore-catch — 状态文件读取失败时退回 stderr/退出码归因
    }
    const ok =
      result.code === 0 && existsSync(pdfPath) && statSync(pdfPath).size > 0;
    if (!ok) {
      const detail =
        statusText || result.stderr?.trim() || `退出码 ${String(result.code)}`;
      throw mapWordComError(inputPath, detail, result.code);
    }
    logger.info('office-word-com: converted', {
      inputPath,
      pdfPath,
      size: statSync(pdfPath).size,
    });
    return { pdfPath, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}
