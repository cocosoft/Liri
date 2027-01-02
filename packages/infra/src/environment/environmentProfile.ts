// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 环境能力快照（P1-B，2026-12-06，会话 `session_mxbt7dyl9a56812e89`）。
 *
 * 真机痛点：模型不知道本机有哪些 shell 命令，反复 `where head/grep/wc/...` 现场探测
 * （turn 5 约 25 次），且探测结果不保留。本模块做「启动探测一次 → 落盘 → 注入系统提示
 * → 运行期反向失效」的闭环：
 *
 *  - 探测：`where`/`which` 找路径；shell（bash/sh/pwsh/powershell）额外执行最小探针
 *    （存在 ≠ 可用，如 WSL 的 bash.exe 没有发行版）；
 *  - 落盘：`<data>/state/env.json`，TTL 24h；损坏/过期 ⇒ 重新探测；
 *  - 注入：`PlatformHints.buildEnvironmentHints()` 读取内存快照；
 *  - 反向失效：运行期命中 `not recognized` / `where xxx` 失败时把命令标为不可用。
 *
 * 只记录**命令可用性**，不记录完整 PATH（隐私），也不涉及模型属性（model-usage.md）。
 *
 * **非配置快照（CFG-4）**：本模块产物是环境能力快照（owner: infra/environment，
 * kind: `environment-profile`，role: `capability-snapshot`），**不进入** ConfigManager /
 * RuntimeConfigSnapshot / runtimeConfigRegistry；不要把 `<data>/state/env.json` 当配置源读取。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';

// 2026-12-06：TTL 复用通用时间常量（lint:consts 要求数值常量收敛到 constants/）
import { MS_PER_DAY } from '@openliri/infra/constants';
import { resolveDataSubDir } from './paths';

/** 快照结构版本（字段变更时递增，旧文件视为过期） */
export const ENVIRONMENT_PROFILE_VERSION = 1 as const;

/** 快照 TTL：24h（用户可能中途安装/卸载工具） */
const ENVIRONMENT_PROFILE_TTL_MS = MS_PER_DAY;

/** 单次启动探测的命令清单（保守，覆盖模型最常试探的一组） */
const PROBE_COMMANDS = [
  'git',
  'node',
  'bun',
  'pwsh',
  'powershell',
  'bash',
  'sh',
  'rg',
  'grep',
  'findstr',
  'head',
  'tail',
  'wc',
  'sed',
  'awk',
  'curl',
  'tar',
  'python',
  'python3',
] as const;

/** 需要额外执行探针的 shell（存在 ≠ 可用） */
const SHELL_COMMANDS = new Set(['bash', 'sh', 'pwsh', 'powershell']);

export interface EnvironmentCommand {
  available: boolean;
  /** `where`/`which` 命中的路径（仅排查用，不注入提示词） */
  path?: string;
}

/** 运行期观测到的环境限制类别（P2-1；结构化原因，不解析报错文案） */
export type EnvironmentLimitationKind =
  | 'sandbox-write-denied'
  | 'inline-code-blocked';

export interface EnvironmentLimitation {
  kind: EnvironmentLimitationKind;
  observedAt: string;
}

const ENVIRONMENT_LIMITATION_HINTS: Record<EnvironmentLimitationKind, string> =
  {
    'sandbox-write-denied':
      '命令沙箱拒绝写工作区/未授权路径：产物改写到 cwd 或 ~/.pyapp/{output,temp}；改仓库文件用 file_write。',
    'inline-code-blocked':
      '内联代码（python -c / node -e / 多行 shell）被安全/环境拦截：用 file_write 写脚本文件后运行 `python <file>` / `node <file>`。',
  };

export interface EnvironmentProfile {
  host: NodeJS.Platform;
  arch: string;
  /** `bash` 工具实际执行的执行器；Windows 为 cmd，POSIX 为 sh */
  runner: 'cmd' | 'pwsh' | 'posix' | 'unresolved';
  commands: Record<string, EnvironmentCommand>;
  /** 运行期观测到的限制（可选，兼容旧缓存；同 kind 去重） */
  limitations?: EnvironmentLimitation[];
  probedAt: string;
  probeVersion: typeof ENVIRONMENT_PROFILE_VERSION;
  source: 'startup' | 'cache';
}

/** 快照文件路径（`<data>/state/env.json`） */
export function resolveEnvironmentProfilePath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveDataSubDir('state', env), 'env.json');
}

/** 快照是否仍在 TTL 内且版本匹配 */
export function isProfileFresh(
  profile: Pick<EnvironmentProfile, 'probedAt' | 'probeVersion'>,
  now: number = Date.now()
): boolean {
  if (profile.probeVersion !== ENVIRONMENT_PROFILE_VERSION) return false;
  const probedAt = Date.parse(profile.probedAt);
  if (!Number.isFinite(probedAt)) return false;
  const age = now - probedAt;
  return age >= 0 && age <= ENVIRONMENT_PROFILE_TTL_MS;
}

/** 供系统提示使用的紧凑文本（不含绝对路径） */
export function formatEnvironmentProfileForPrompt(
  profile: EnvironmentProfile
): string {
  const available = Object.entries(profile.commands)
    .filter(([, v]) => v.available)
    .map(([name]) => name);
  const unavailable = Object.entries(profile.commands)
    .filter(([, v]) => !v.available)
    .map(([name]) => name);
  const lines = [
    `--- 平台能力快照（探测于 ${profile.probedAt}，host=${profile.host}-${profile.arch}）---`,
    `执行器：${profile.runner}`,
    `可用命令：${available.length > 0 ? available.join('、') : '（未探测到）'}`,
  ];
  if (unavailable.length > 0) {
    lines.push(`不可用命令：${unavailable.join('、')}`);
    lines.push(
      '不可用命令请改用等价写法（如 Windows 上用 findstr 代替 grep、type 代替 cat）；不要反复现场探测。'
    );
  }
  const limitations = (profile.limitations ?? []).filter(
    (item) => ENVIRONMENT_LIMITATION_HINTS[item.kind] !== undefined
  );
  if (limitations.length > 0) {
    lines.push(
      `已观测限制：${limitations.map((item) => item.kind).join('、')}`
    );
    for (const item of limitations) {
      lines.push(`- ${ENVIRONMENT_LIMITATION_HINTS[item.kind]}`);
    }
  }
  return lines.join('\n');
}

let memoryProfile: EnvironmentProfile | null = null;
let inflightProbe: Promise<EnvironmentProfile | null> | null = null;

/** 读取当前快照：内存优先，其次磁盘缓存（过期不返回） */
export function getEnvironmentProfile(): EnvironmentProfile | null {
  if (memoryProfile) return memoryProfile;
  const cached = readProfileFromDisk();
  if (cached) memoryProfile = cached;
  return memoryProfile;
}

/** 仅测试：注入/清空内存快照（不落盘） */
export function setEnvironmentProfileForTest(
  profile: EnvironmentProfile | null
): void {
  memoryProfile = profile;
}

/** 启动探测（幂等；已有新鲜缓存则直接采用） */
export function startEnvironmentProbe(): Promise<EnvironmentProfile | null> {
  if (inflightProbe) return inflightProbe;

  const cached = readProfileFromDisk();
  if (cached) {
    memoryProfile = cached;
    return Promise.resolve(cached);
  }

  inflightProbe = probeEnvironmentProfile()
    .then((profile) => {
      memoryProfile = profile;
      saveProfileToDisk(profile);
      return profile;
    })
    .catch(() => null)
    .finally(() => {
      inflightProbe = null;
    });
  return inflightProbe;
}

/**
 * 运行期反向失效：命令实测不存在 ⇒ 快照标记为不可用并落盘。
 *
 * 调用点：BashTool 失败归因（`not recognized` / `where xxx` 无命中）。
 */
export function markCommandUnavailable(name: string): void {
  const command = name.trim().toLowerCase();
  if (!command) return;
  const profile = getEnvironmentProfile();
  if (!profile) return;
  const current = profile.commands[command];
  if (current?.available === false) return;
  profile.commands[command] = { available: false };
  saveProfileToDisk(profile);
}

/**
 * 运行期记录环境限制（P2-1）：同一 kind 只记一次。
 *
 * 调用点：BashTool 沙箱写拒绝（`sandbox-write-denied`）、内联代码被拦截
 * （`inline-code-blocked`）。记录后经 `formatEnvironmentProfileForPrompt`
 * 注入下次系统提示，避免模型反复换写法撞同一限制。
 */
export function markEnvironmentLimitation(
  kind: EnvironmentLimitationKind
): void {
  const profile = getEnvironmentProfile();
  if (!profile) return;
  const limitations = profile.limitations ?? [];
  if (limitations.some((item) => item.kind === kind)) return;
  profile.limitations = [
    ...limitations,
    { kind, observedAt: new Date().toISOString() },
  ];
  saveProfileToDisk(profile);
}

/** 探测实现（测试可注入 lookup / shellProbe，避免真实 spawn） */
export async function probeEnvironmentProfile(
  options: {
    platform?: NodeJS.Platform;
    arch?: string;
    now?: number;
    lookup?: (name: string) => EnvironmentCommand;
    shellProbe?: (name: string) => boolean;
  } = {}
): Promise<EnvironmentProfile> {
  const host = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const lookup = options.lookup ?? defaultLookup;
  const shellProbe = options.shellProbe ?? defaultShellProbe;
  const commands: Record<string, EnvironmentCommand> = {};

  for (const name of PROBE_COMMANDS) {
    const found = lookup(name);
    const available =
      found.available && (!SHELL_COMMANDS.has(name) || shellProbe(name));
    commands[name] = available
      ? { available: true, ...(found.path ? { path: found.path } : {}) }
      : { available: false };
  }

  return {
    host,
    arch,
    runner: host === 'win32' ? 'cmd' : 'posix',
    commands,
    probedAt: new Date(options.now ?? Date.now()).toISOString(),
    probeVersion: ENVIRONMENT_PROFILE_VERSION,
    source: 'startup',
  };
}

/** 默认 lookup：Windows 用 `where`，其余用 `which`（同步、短超时） */
function defaultLookup(name: string): EnvironmentCommand {
  try {
    const isWin = process.platform === 'win32';
    const result = spawnSync(isWin ? 'where' : 'which', [name], {
      timeout: 800,
      windowsHide: true,
      encoding: 'utf8',
    });
    const firstLine = (result.stdout ?? '')
      .split(/\r?\n/)
      .find((l) => l.trim());
    return result.status === 0 && firstLine
      ? { available: true, path: firstLine.trim() }
      : { available: false };
  } catch {
    // @ignore-catch — 探测失败按不可用处理（fail-closed）
    return { available: false };
  }
}

/** 默认 shell 探针：执行最小命令确认真的可用（存在 ≠ 可用） */
function defaultShellProbe(name: string): boolean {
  try {
    const args =
      name === 'pwsh' || name === 'powershell'
        ? ['-NoProfile', '-Command', 'exit 0']
        : ['-c', 'exit 0'];
    const result = spawnSync(name, args, {
      timeout: 2000,
      windowsHide: true,
      encoding: 'utf8',
    });
    return result.status === 0;
  } catch {
    // @ignore-catch — 探针失败按不可用处理
    return false;
  }
}

function readProfileFromDisk(): EnvironmentProfile | null {
  try {
    const file = resolveEnvironmentProfilePath();
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as EnvironmentProfile;
    if (!parsed || !isProfileFresh(parsed)) return null;
    return { ...parsed, source: 'cache' };
  } catch {
    // @ignore-catch — 损坏/不可读按无缓存处理（会重新探测）
    return null;
  }
}

function saveProfileToDisk(profile: EnvironmentProfile): void {
  try {
    const file = resolveEnvironmentProfilePath();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(profile, null, 2), 'utf8');
  } catch {
    // @ignore-catch — 落盘失败不影响内存快照（下次启动重探）
  }
}
