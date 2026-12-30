/**
 * 受保护文件路径定义
 */
import os from 'os';
import path from 'path';
import { configManager } from '@openliri/infra/config';
import { handleError } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('security:files:ProtectedPaths');

/**
 * 获取用户主目录
 */
function homeDir(): string {
  return os.homedir();
}

/**
 * 跨平台路径规范化
 *
 * #2510：Windows 文件系统大小写不敏感，比较键必须同样不敏感 —— 否则同一文件换大小写
 * （`.BASHRC`、`.SSH/authorized_keys`）即可绕过 D4 受保护路径 deny 地板（读写闸同时失效）。
 * POSIX 保持精确大小写（同名不同大小写可能是不同文件，不能放宽）。
 *
 * @param p 输入路径
 * @returns 规范化后的比较键
 */
function normalizePath(p: string): string {
  const slashed = p.replace(/\\/g, '/');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

/**
 * 17 个精确受保护文件路径
 * 这些文件的写入操作将被直接拒绝
 */
export const PROTECTED_FILES: string[] = (() => {
  const home = homeDir();

  return [
    path.join(home, '.bashrc'),
    path.join(home, '.bash_profile'),
    path.join(home, '.profile'),
    path.join(home, '.zshrc'),
    path.join(home, '.zprofile'),
    path.join(home, '.zshenv'),
    path.join(home, '.config', 'fish', 'config.fish'),
    '/etc/passwd',
    '/etc/shadow',
    '/etc/group',
    '/etc/sudoers',
    '/etc/hosts',
    '/etc/hostname',
    '/etc/fstab',
    '/etc/crontab',
    path.join(home, '.ssh', 'authorized_keys'),
    path.join(home, '.ssh', 'known_hosts'),
  ];
})();

/**
 * 9 个精确受保护目录前缀
 * 写入这些目录下的文件将被拒绝
 */
export const PROTECTED_DIRECTORY_PREFIXES: string[] = (() => {
  const home = homeDir();

  return [
    '/etc/systemd/system/',
    '/etc/init.d/',
    '/etc/apt/',
    '/etc/ssl/',
    path.join(home, '.ssh/'),
    path.join(home, '.gnupg/'),
    path.join(home, '.aws/'),
    path.join(home, '.config/gcloud/'),
    path.join(home, '.kube/'),
  ];
})();

/**
 * 跨平台的受保护文件路径映射
 * 在 Windows 上使用 Windows 原生关键文件替代 Unix /etc/ 路径
 */
export function getCrossPlatformProtectedFiles(): string[] {
  const isWindows = process.platform === 'win32';

  const baseList = (() => {
    if (!isWindows) {
      return PROTECTED_FILES.map((p) => normalizePath(p));
    }

    const home = homeDir();
    const sysRoot = configManager.env('SystemRoot') || 'C:\\Windows';

    // Windows 受保护文件列表：逐一映射，避免多个 Unix 路径指向同一 Windows 路径
    const windowsProtected: string[] = [
      // 保留跨平台通用的家目录配置文件
      path.join(home, '.bashrc'),
      path.join(home, '.bash_profile'),
      path.join(home, '.profile'),
      path.join(home, '.zshrc'),
      path.join(home, '.zprofile'),
      path.join(home, '.zshenv'),
      path.join(home, '.config', 'fish', 'config.fish'),
      path.join(home, '.ssh', 'authorized_keys'),
      path.join(home, '.ssh', 'known_hosts'),
      // Windows 系统注册表配置单元（替换 /etc/passwd、/etc/shadow、/etc/group）
      path.join(sysRoot, 'System32', 'config', 'SAM'),
      path.join(sysRoot, 'System32', 'config', 'SECURITY'),
      path.join(sysRoot, 'System32', 'config', 'SOFTWARE'),
      // Windows 证书管理（替换 /etc/ssl/）
      path.join(sysRoot, 'System32', 'certlm.msc'),
      // Windows 系统配置（替换 /etc/sudoers）
      path.join(sysRoot, 'System32', 'GroupPolicy', 'Machine', 'Registry.pol'),
      // Windows hosts 文件（替换 /etc/hosts）
      path.join(sysRoot, 'System32', 'drivers', 'etc', 'hosts'),
      // Windows 计算机名/网络配置（替换 /etc/hostname）
      path.join(sysRoot, 'System32', 'drivers', 'etc', 'networks'),
      // Windows 注册表 SYSTEM 配置单元（替换 /etc/fstab）
      path.join(sysRoot, 'System32', 'config', 'SYSTEM'),
      // Windows 计划任务目录（替换 /etc/crontab）
      path.join(sysRoot, 'System32', 'Tasks'),
    ];

    return windowsProtected.map((p) => normalizePath(p));
  })();

  // 合并用户自定义规则（文件）
  try {
    const permission = configManager.getConfigValue<any>('permission');
    const blacklist = permission?.customRules?.directoryRules?.blacklist;
    if (blacklist && blacklist.length > 0) {
      const userPaths = blacklist.map((r: any) => normalizePath(r.path));
      return [...baseList, ...userPaths];
    }
  } catch (err) {
    // config 系统未初始化时静默降级

    handleError(err, { module: 'security:files', action: 'getProtectedDirs' });
  }

  return baseList;
}

/**
 * 跨平台的受保护目录前缀映射
 * 在 Windows 上使用 Windows 原生系统目录替代 Unix /etc/ 前缀
 */
export function getCrossPlatformProtectedDirectoryPrefixes(): string[] {
  const isWindows = process.platform === 'win32';

  const baseList = (() => {
    if (!isWindows) {
      return PROTECTED_DIRECTORY_PREFIXES.map((p) => normalizePath(p));
    }

    const home = homeDir();
    const sysRoot = configManager.env('SystemRoot') || 'C:\\Windows';
    const programData = configManager.env('ProgramData') || 'C:\\ProgramData';

    return [
      // Windows 系统目录（替换 /etc/systemd/system/、/etc/init.d/）
      normalizePath(path.join(sysRoot, 'System32', 'Tasks')) + '/',
      normalizePath(path.join(sysRoot, 'System32', 'GroupPolicy')) + '/',
      normalizePath(path.join(sysRoot, 'System32', 'config')) + '/',
      // Windows 程序数据目录（替换 /etc/apt/）
      normalizePath(path.join(programData)) + '/',
      // Windows 服务配置（替换 /etc/systemd/system/）
      normalizePath(path.join(sysRoot, 'System32', 'drivers', 'etc')) + '/',
      // 保留跨平台通用的家目录前缀
      normalizePath(path.join(home, '.ssh')) + '/',
      normalizePath(path.join(home, '.gnupg')) + '/',
      normalizePath(path.join(home, '.aws')) + '/',
      normalizePath(path.join(home, '.config', 'gcloud')) + '/',
      normalizePath(path.join(home, '.kube')) + '/',
    ];
  })();

  // 合并用户自定义规则
  try {
    const permission = configManager.getConfigValue<any>('permission');
    const blacklist = permission?.customRules?.directoryRules?.blacklist;
    if (blacklist && blacklist.length > 0) {
      const userPaths = blacklist.map((r: any) => {
        const p = normalizePath(r.path);
        return p.endsWith('/') ? p : p + '/';
      });
      return [...baseList, ...userPaths];
    }
  } catch (err) {
    // config 系统未初始化时静默降级

    handleError(err, { module: 'security:files', action: 'getProtectedFiles' });
  }

  return baseList;
}

/**
 * 判断给定路径是否匹配任一受保护文件
 * @param filePath 待检查的文件路径
 * @returns 是否受保护
 */
export function isProtectedFile(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  const protectedFiles = getCrossPlatformProtectedFiles();

  for (const protectedPath of protectedFiles) {
    if (normalized === normalizePath(protectedPath)) {
      return true;
    }
  }

  return false;
}

/**
 * 判断给定路径是否在受保护目录下
 * @param filePath 待检查的文件路径
 * @returns 是否在受保护目录下
 */
export function isProtectedDirectory(filePath: string): boolean {
  const normalized = normalizePath(filePath) + '/';
  const prefixes = getCrossPlatformProtectedDirectoryPrefixes();

  for (const prefix of prefixes) {
    if (normalized.startsWith(normalizePath(prefix))) {
      return true;
    }
  }

  return false;
}

/**
 * 判断给定路径是否受写入保护
 * @param filePath 待检查的文件路径
 * @returns 是否受保护
 */
export function isWriteProtected(filePath: string): boolean {
  return isProtectedFile(filePath) || isProtectedDirectory(filePath);
}

/**
 * 获取拒绝写入的原因描述
 * @param filePath 被拒绝的路径
 * @returns 原因描述
 */
export function getWriteProtectionReason(filePath: string): string {
  if (isProtectedFile(filePath)) {
    return `路径 '${filePath}' 匹配受保护文件列表，写入被拒绝`;
  }

  if (isProtectedDirectory(filePath)) {
    return `路径 '${filePath}' 在受保护目录下，写入被拒绝`;
  }

  return '';
}

/**
 * 读保护的**目录**范围：凭据 / 密钥面（家目录下）。
 *
 * 口径（2026-11-27，D4 读闸）：读取范围**小于**写入范围 —— shell rc、`/etc/hosts`、
 * `/etc/passwd` 等系统配置文件读它们是常见调试动作，只做写保护；读闸只覆盖
 * 「读出来就等于泄露凭据」的位置。
 *
 * 实现上从既有清单**筛选**（CS01：不新建第二份敏感表），新增平台条目只要落在家目录
 * 凭据目录里即自动生效。
 */
const READ_PROTECTED_HOME_DIRS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  path.join('.config', 'gcloud'),
];

/** 读保护的**文件**范围：本地凭据存储（读即泄露） */
const READ_PROTECTED_FILES = ['/etc/shadow', '/etc/sudoers'];

/** Windows 注册表凭据配置单元（对应上面的 /etc 敏感文件） */
const READ_PROTECTED_WINDOWS_HIVES = ['SAM', 'SECURITY', 'SYSTEM'];

/** 读保护目录前缀（从 `getCrossPlatformProtectedDirectoryPrefixes` 筛出凭据目录） */
export function getReadProtectedDirectoryPrefixes(): string[] {
  const home = homeDir();
  const wanted = new Set(
    READ_PROTECTED_HOME_DIRS.map((d) => normalizePath(path.join(home, d)))
  );
  return getCrossPlatformProtectedDirectoryPrefixes()
    .map((p) => normalizePath(p))
    .filter((p) => wanted.has(p.replace(/\/$/, '')));
}

/** 读保护文件（从 `getCrossPlatformProtectedFiles` 筛出凭据存储） */
export function getReadProtectedFiles(): string[] {
  const sysRoot = configManager.env('SystemRoot') || 'C:\\Windows';
  const wanted = new Set<string>(
    READ_PROTECTED_FILES.map((p) => normalizePath(p))
  );
  for (const hive of READ_PROTECTED_WINDOWS_HIVES) {
    wanted.add(normalizePath(path.join(sysRoot, 'System32', 'config', hive)));
  }
  return getCrossPlatformProtectedFiles()
    .map((p) => normalizePath(p))
    .filter((p) => wanted.has(p));
}

/** 判断给定路径是否受读取保护（凭据 / 密钥面） */
export function isReadProtected(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  if (getReadProtectedFiles().includes(normalized)) return true;
  const withSlash = `${normalized}/`;
  return getReadProtectedDirectoryPrefixes().some((prefix) =>
    withSlash.startsWith(normalizePath(prefix))
  );
}

/** 获取拒绝读取的原因描述 */
export function getReadProtectionReason(filePath: string): string {
  if (getReadProtectedFiles().includes(normalizePath(filePath))) {
    return `路径 '${filePath}' 是本地凭据存储，读取被拒绝`;
  }
  return `路径 '${filePath}' 在凭据 / 密钥目录下，读取被拒绝`;
}
