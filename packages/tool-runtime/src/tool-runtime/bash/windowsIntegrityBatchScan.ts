/**
 * Windows 完整性标签批量读取（#2785 性能优化）。
 *
 * 逐路径 spawn icacls 在 5000 文件上约 100s；这里用一次 PowerShell 进程调用
 * `GetNamedSecurityInfo(LABEL_SECURITY_INFORMATION)` 批量读取 SDDL，只返回
 * Low/不可读路径。失败/非 Windows 由调用方回退到既有逐路径 icacls 逻辑。
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

export interface WindowsIntegrityBatchScanResult {
  low: string[];
  unreadable: string[];
}

const execFileAsync = promisify(execFile);

const PS_SCRIPT = `param([Parameter(Mandatory=$true)][string]$PathsFile)
$ErrorActionPreference = 'Stop'
$code = @'
using System;
using System.Runtime.InteropServices;
public static class LiriIntegrityBatchRead {
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern uint GetNamedSecurityInfo(string name, int objectType, uint securityInfo, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr sd);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern bool ConvertSecurityDescriptorToStringSecurityDescriptor(IntPtr sd, uint revision, uint securityInfo, out IntPtr stringSd, out uint len);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr h);
  public static string Read(string path) {
    IntPtr o,g,d,s,sd;
    uint res = GetNamedSecurityInfo(path, 1, 0x10, out o, out g, out d, out s, out sd);
    if (res != 0) return "ERR:" + res;
    try {
      IntPtr str; uint len;
      if (!ConvertSecurityDescriptorToStringSecurityDescriptor(sd, 1, 0x10, out str, out len)) return "ERR2:" + Marshal.GetLastWin32Error();
      try { return Marshal.PtrToStringUni(str) ?? ""; } finally { LocalFree(str); }
    } finally { LocalFree(sd); }
  }
}
'@
Add-Type -TypeDefinition $code -Language CSharp | Out-Null
$paths = @(Get-Content -LiteralPath $PathsFile -Raw -Encoding UTF8 | ConvertFrom-Json)
foreach ($p in $paths) {
  $label = [LiriIntegrityBatchRead]::Read([string]$p)
  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$p))
  if ($label.StartsWith('ERR')) {
    [Console]::Out.WriteLine("ERR" + [char]9 + $b64)
  } elseif ($label -match ';;;LW\\)') {
    [Console]::Out.WriteLine("LOW" + [char]9 + $b64)
  }
}
`;

/** 解析批量扫描输出（LOW/ERR + base64 UTF-8 路径；其它行忽略） */
export function parseWindowsIntegrityBatchScanOutput(
  stdout: string
): WindowsIntegrityBatchScanResult {
  const low: string[] = [];
  const unreadable: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    const tag = line.slice(0, tab);
    if (tag !== 'LOW' && tag !== 'ERR') continue;
    const b64 = line.slice(tab + 1).trim();
    if (!b64) continue;
    try {
      const path = Buffer.from(b64, 'base64').toString('utf8');
      if (tag === 'LOW') low.push(path);
      else unreadable.push(path);
    } catch {
      // @ignore-catch 单条输出损坏 ⇒ 忽略该条（调用方仍会回退/后续巡检 fail-closed）
    }
  }
  return { low, unreadable };
}

/**
 * 读取给定路径的完整性标签；返回 null 表示批量通道不可用（调用方应回退逐路径 icacls）。
 */
export async function readWindowsIntegrityLabelsBatch(
  paths: readonly string[],
  options: { timeoutMs?: number } = {}
): Promise<WindowsIntegrityBatchScanResult | null> {
  if (paths.length === 0) return { low: [], unreadable: [] };
  let tempDir: string | null = null;
  try {
    tempDir = mkdtempSync(join(tmpdir(), 'liri-integrity-scan-'));
    const scriptPath = join(tempDir, 'scan.ps1');
    const pathsPath = join(tempDir, 'paths.json');
    writeFileSync(scriptPath, PS_SCRIPT, 'utf8');
    writeFileSync(pathsPath, JSON.stringify(paths), 'utf8');
    for (const executable of ['pwsh', 'powershell.exe']) {
      try {
        const { stdout } = await execFileAsync(
          executable,
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            scriptPath,
            '-PathsFile',
            pathsPath,
          ],
          {
            timeout: options.timeoutMs ?? 60000,
            maxBuffer: 32 * 1024 * 1024,
            windowsHide: true,
          }
        );
        return parseWindowsIntegrityBatchScanOutput(String(stdout));
      } catch {
        // @ignore-catch 尝试下一个 PowerShell 可执行文件；全部失败则回退逐路径
      }
    }
    return null;
  } catch {
    // @ignore-catch 临时文件/进程异常 ⇒ 回退逐路径扫描
    return null;
  } finally {
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // @ignore-catch 临时目录清理失败不影响扫描结果
      }
    }
  }
}
