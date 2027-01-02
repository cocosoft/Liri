/**
 * OfficeCLI 检测器
 * 负责检测本地 OfficeCLI 安装状态、版本校验、中文兼容性检查
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getLogger } from '@openliri/kernel/loggerFacade.js';
// 2026-12-07（R05-012）：环境变量统一经 ConfigManager 读取
import { getRuntimeConfig, configManager } from '@openliri/infra/config';
import type { OfficeCLIInfo, OfficeCLIVersionConstraint } from '../types';

const logger = getLogger('doc:detection');

/**
 * 参数数组直传版本（不经 shell）
 * 检测路径已全部改为 execFile（阻塞源收敛 2026-10-04，台账 V-2 的后续：
 * 原 `execAsync('officecli --version')` 依赖 shell 解析，Windows 下命中 .cmd shim 会失败）。
 * promisify(execFile) 的重载推断不可靠，这里显式收敛签名。
 */
const execFileAsync = promisify(execFile) as unknown as (
  file: string,
  args: readonly string[],
  options?: {
    encoding?: BufferEncoding;
    timeout?: number;
    windowsHide?: boolean;
  }
) => Promise<{ stdout: string; stderr: string }>;

const IS_WIN = process.platform === 'win32';

/**
 * 原生二进制文件名
 * Windows 上必须带 `.exe`：`spawn`/`execFile` 不经过 shell，不会自动补扩展名。
 */
const NATIVE_BIN = IS_WIN ? 'officecli.exe' : 'officecli';
/**
 * PATH 扫描用的**无扩展名**基名：Windows 按 PATHEXT 逐个补扩展，
 * 不能再用 `NATIVE_BIN + ext`（会拼出 `officecli.exe.exe`，见 2026-12-07 修复）。
 */
const NATIVE_BIN_BASE = 'officecli';

/** OfficeCLI 版本兼容约束 */
const OFFICECLI_CONSTRAINT: OfficeCLIVersionConstraint = {
  minVersion: '1.0.0',
  maxVersion: '1.x.x',
  knownIncompatible: [],
  lastTested: '1.0.144',
};

/**
 * 候选原生二进制路径（按优先级）
 *
 * 为什么需要这份清单：npm 全局安装的 `officecli` 命令在 Windows 上是一个
 * `officecli.cmd` shim，而 MCP stdio / execFile 都不经过 shell，直接 spawn
 * 这个 `.cmd` 会 ENOENT。只有拿到 `vendor/officecli.exe` 的绝对路径才能可靠启动。
 */
function nativeBinaryCandidates(): string[] {
  const candidates: string[] = [];

  // 1. 显式覆盖（运维/自定义安装位置）
  //    只接受原生可执行文件：`.cmd`/`.bat`/`.ps1` 在 execFile/spawn 下不可执行，
  //    接受它们会把"未安装"变成"启动时崩溃"。
  const override = getRuntimeConfig<string>('office.cliBin')?.trim();
  if (override) {
    if (/\.(?:cmd|bat|ps1)$/i.test(override)) {
      logger.warn('OFFICECLI_BIN 指向脚本 shim，已忽略', { override });
    } else {
      candidates.push(override);
    }
  }

  // 2. 官方 install.ps1 / install.sh 的安装位置
  const localAppData = configManager.env('LOCALAPPDATA');
  if (IS_WIN && localAppData) {
    candidates.push(path.join(localAppData, 'OfficeCLI', NATIVE_BIN));
  }
  const home = os.homedir();
  candidates.push(path.join(home, '.local', 'bin', NATIVE_BIN));
  candidates.push(path.join(home, '.officecli', NATIVE_BIN));

  // 3. npm 全局包的 vendor 目录（@officecli/officecli 的 postinstall 落点）
  candidates.push(
    path.join(
      configManager.env('APPDATA') ?? path.join(home, 'AppData', 'Roaming'),
      'npm',
      'node_modules',
      '@officecli',
      'officecli',
      'vendor',
      NATIVE_BIN
    )
  );
  // 非 Windows 的 npm 全局前缀
  candidates.push(
    path.join(
      '/usr/local/lib/node_modules',
      '@officecli',
      'officecli',
      'vendor',
      NATIVE_BIN
    )
  );

  return candidates;
}

/**
 * 按 PATH / PATHEXT 生成原生二进制候选路径（**纯函数**，供回归用例断言）。
 *
 * 2026-12-07：基名必须是不带扩展名的 `officecli` —— 旧实现用 `officecli.exe`
 * 再拼 PATHEXT 的 `.exe`，得到 `officecli.exe.exe`，独立安装到 PATH 的场景恒失败。
 */
export function buildPathBinaryCandidates(
  dirs: readonly string[],
  pathExts: readonly string[],
  platform: NodeJS.Platform = process.platform
): string[] {
  const exts = platform === 'win32' ? pathExts : [''];
  const out: string[] = [];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) out.push(path.join(dir, NATIVE_BIN_BASE + ext));
  }
  return out;
}

/**
 * 解析可用的原生二进制绝对路径
 *
 * 返回 null 表示未找到可直接 spawn 的原生可执行文件。
 * 注意：这里刻意**不**返回 `officecli.cmd` —— 它在 execFile/spawn 下不可执行，
 * 返回它只会把"未安装"悄悄变成"启动时崩溃"。
 */
export function resolveNativeBinary(): string | null {
  for (const candidate of nativeBinaryCandidates()) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).size > 0) {
        return candidate;
      }
    } catch {
      /* 权限/瞬时 IO 问题：跳过该候选 */
    }
  }

  // 4. PATH 扫描：只接受原生可执行文件，显式排除 `.cmd`/`.bat`/`.ps1` shim
  const pathExts = IS_WIN
    ? (configManager.env('PATHEXT') ?? '.EXE;.CMD;.BAT')
        .split(';')
        .filter((e) => e && !/\.(CMD|BAT|PS1)$/i.test(e))
        .map((e) => e.toLowerCase())
    : [''];
  if (IS_WIN && !pathExts.includes('.exe')) pathExts.push('.exe');
  const dirs = (configManager.env('PATH') ?? '').split(path.delimiter);
  for (const full of buildPathBinaryCandidates(dirs, pathExts)) {
    try {
      if (fs.existsSync(full) && fs.statSync(full).size > 0) return full;
    } catch {
      /* 忽略 */
    }
  }

  return null;
}

/**
 * 检测 OfficeCLI 是否已安装及其版本
 */
export async function detectOfficeCLI(): Promise<OfficeCLIInfo> {
  const binPath = resolveNativeBinary();
  if (!binPath) {
    logger.info('OfficeCLI 未安装或不在 PATH 中（无可用原生二进制）');
    return { installed: false };
  }

  try {
    // execFile：参数直传、不经 shell，Windows 下对含空格路径安全
    const { stdout } = await execFileAsync(binPath, ['--version'], {
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
    });
    const versionOutput = stdout.trim();

    const version = extractVersion(versionOutput);
    if (!version) {
      logger.warn('无法解析 OfficeCLI 版本号', { output: versionOutput });
      return { installed: false };
    }

    // 版本兼容性校验
    if (!isVersionCompatible(version, OFFICECLI_CONSTRAINT)) {
      logger.warn('OfficeCLI 版本不兼容', {
        version,
        constraint: OFFICECLI_CONSTRAINT,
      });
      // D-3 修复：版本不兼容视为"已安装但不兼容"，由上层按不兼容状态处理（原返回 installed:true 使约束形同虚设）
      return {
        installed: true,
        version,
        path: binPath,
        incompatible: true,
      };
    }

    // 中文兼容性快速检查
    await checkCJKCompatibility(binPath);

    logger.info('OfficeCLI 检测完成', { version, path: binPath });
    return { installed: true, version, path: binPath };
  } catch (error) {
    logger.warn('OfficeCLI 探测失败', { path: binPath, error: String(error) });
    return { installed: false };
  }
}

/**
 * 检查指定版本是否满足兼容性约束
 */
function isVersionCompatible(
  version: string,
  constraint: OfficeCLIVersionConstraint
): boolean {
  const parts = version.split('.').map(Number);
  const minParts = constraint.minVersion.split('.').map(Number);

  // 已知不兼容版本
  if (constraint.knownIncompatible.includes(version)) {
    return false;
  }

  // 语义版本比较（仅比较 major.minor，patch 允许差异）
  if (parts[0] < minParts[0]) return false;
  if (parts[0] === minParts[0] && parts[1] < minParts[1]) return false;

  // maxVersion 为 '1.x.x' 时仅限制 major
  const maxMajor = parseInt(constraint.maxVersion.split('.')[0], 10);
  if (parts[0] > maxMajor) return false;

  return true;
}

/**
 * 从 stdout 中提取语义版本号
 */
function extractVersion(output: string): string | null {
  const match = output.match(/(\d+\.\d+\.\d+)/);
  return match ? match[1] : null;
}

/**
 * 中文兼容性检查
 * 在系统临时目录创建测试文档并验证中文输出（D-3/G-20：避免污染 cwd，失败时清理）
 *
 * 修正记录（2026-11）：原实现用 `officecli create <f> --content "中文测试" --json`，
 * 但 `create` 子命令并不支持 `--content`（仅 --type/--force/--locale/--minimal/--json），
 * 该调用必然以 "Unrecognized command or argument" 失败，随后被 catch 吞掉并降级为
 * `logger.warn('...不影响正常运行')` —— 检查等于从未真正执行过。
 * 现改为官方两步写法：create --locale zh-CN → add /body --type paragraph --prop text=…。
 */
async function checkCJKCompatibility(binPath: string): Promise<void> {
  const tmpFile = path.join(os.tmpdir(), `test-cjk-compat-${process.pid}.docx`);
  const probeText = '中文测试';

  const run = (args: string[], timeout: number) =>
    execFileAsync(binPath, args, {
      encoding: 'utf-8',
      timeout,
      windowsHide: true,
    });

  try {
    await run(
      ['create', tmpFile, '--locale', 'zh-CN', '--force', '--json'],
      10000
    );
    await run(
      [
        'add',
        tmpFile,
        '/body',
        '--type',
        'paragraph',
        '--prop',
        `text=${probeText}`,
      ],
      10000
    );

    const { stdout: viewOutput } = await run(['view', tmpFile, 'text'], 10000);

    if (!viewOutput.includes(probeText)) {
      logger.warn('OfficeCLI 中文输出异常，请检查字体配置', {
        output: viewOutput.trim().slice(0, 200),
      });
    } else {
      logger.info('OfficeCLI 中文兼容性检查通过');
    }
  } catch (error) {
    logger.warn('中文兼容性检查失败，不影响正常运行', { error: String(error) });
  } finally {
    // G-20 修复：无论成功失败都清理临时文件
    // 补充修复：officecli 有常驻进程（resident）会短暂持有文件句柄，Windows 下
    // 立即 unlink 会抛 EBUSY。先尝试 close 释放驻留，再带重试地删除。
    try {
      await run(['close', tmpFile], 5000);
    } catch {
      /* 无驻留进程时 close 失败是正常情况 */
    }
    let removed = false;
    for (let attempt = 0; attempt < 3 && !removed; attempt++) {
      try {
        fs.unlinkSync(tmpFile);
        removed = true;
      } catch {
        // 句柄释放需要一点时间，退避后重试
        if (attempt < 2) await new Promise((r) => setTimeout(r, 150));
      }
    }
    if (!removed) {
      logger.debug('中文兼容性检查临时文件未能删除，留待系统清理', {
        file: tmpFile,
      });
    }
  }
}

/**
 * 获取版本约束配置
 */
export function getVersionConstraint(): OfficeCLIVersionConstraint {
  return { ...OFFICECLI_CONSTRAINT };
}

/**
 * 生成 OfficeCLI MCP Server 配置
 *
 * `command` 必须是可直接 spawn 的原生二进制路径。缺省 `info.path` 时回落到
 * `resolveNativeBinary()`，而不是裸命令名 —— Windows 下裸 `officecli` 只会命中
 * `officecli.cmd` shim，MCP stdio 启动必然 ENOENT。
 * 只剩最后的兜底 `officecli`：保留它仅为兼容 macOS/Linux 的 PATH 直连场景。
 */
export function buildOfficeCLIMcpConfig(info: OfficeCLIInfo) {
  return {
    type: 'stdio' as const,
    name: 'officecli',
    command: info.path || resolveNativeBinary() || 'officecli',
    args: ['mcp'],
    env: {
      OFFICE_OUTPUT_DIR: '~/.pyapp/office/output/',
    },
  };
}
