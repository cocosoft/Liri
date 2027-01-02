/**
 * 统一路径管理 — 核心基础设施
 *
 * 按文件存储规范（三层分离）集中管理所有路径模板：
 *   第一层：app/docs/       Git 跟踪，系统文档（跟随安装目录）
 *   第二层：~/.pyapp/data/  用户数据目录下的项目数据（部署安全）
 *   第三层：~/.pyapp/       用户级配置、记忆、技能（跨项目）
 *
 * 各模块通过本模块获取路径，不再硬编码路径字符串。
 * 支持运行时通过环境变量切换根目录（测试友好）。
 *
 * 注意：此为规范（canonical）路径注册表，其他模块应统一引用此文件，
 * 不应在 config/ 或其他地方自行定义路径常量。
 */

import {
  basename,
  dirname,
  join,
  resolve,
  normalize,
  sep,
  posix,
  win32,
  isAbsolute,
} from 'path';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'fs';
import * as os from 'os';
// 注意：经 **core 侧日志门面**取值（core/spi 的 Logger SPI），不再直接 import monitoring 层。
// 2026-09-30（台账 D-70）：core/modules 对 monitoring 的 87 对倒挂收口；门面内是**延迟绑定**
// 代理（注册前缓冲、注册后回放），**无静态 monitoring 依赖** ⇒ 原「barrel 拉入
// MonitoringService/BackupManager 触发 paths TDZ」的隐患随之消除。
import { getLogger } from '@openliri/kernel/loggerFacade';
// 多租户 P1：身份化存储根（纯计算在同模块 `storageScope`，本文件只接 env / 请求身份）
import {
  getRequestPrincipal,
  isLocalPrincipal,
} from '@openliri/kernel/identity/requestScope';
import { scopedDataRoot, tenantScopedDataRoot } from './storageScope';
import type { Principal } from '@openliri/kernel/identity/principal';

const pathsLogger = getLogger('core:paths');

// ─── 产品身份（去产品化，Q3） ─────────────────
//
// 定义已抽到零依赖的 `./productIdentity.ts`（`ports.ts` / `featureFlags.ts` 也要用，
// 而它们不能 import 本文件 —— 见该文件头注）。此处只做**转出**，保持
// `@openliri/kernel/paths` 的既有导出面不变。

import {
  DEFAULT_PRODUCT_IDENTITY,
  configureProductIdentity,
  getProductIdentity,
  productEnvKey,
  resetProductIdentity,
  type ProductIdentity,
} from '@openliri/kernel';

export {
  DEFAULT_PRODUCT_IDENTITY,
  configureProductIdentity,
  getProductIdentity,
  resetProductIdentity,
  type ProductIdentity,
};

/** 环境变量键名：`HOME` ⇒ `<envPrefix>HOME` */
const envKey = productEnvKey;

// ─── 全局配置存储 ─────────────────────────────

let userDataDirOverride: string | null = null;

/**
 * 设置用户数据目录覆盖值
 * @param dir 目录路径，设置为 null 则使用默认值
 */
export function setUserDataDirOverride(dir: string | null): void {
  userDataDirOverride = dir;
}

/**
 * 获取用户数据目录覆盖值
 */
export function getUserDataDirOverride(): string | null {
  return userDataDirOverride;
}

// ─── 基础目录解析（可注入 thunk 便于测试） ────

/**
 * 获取用户数据目录（第三层）
 *
 * 优先级（单一确定性来源）：
 * 1. 用户设置中配置的数据目录（setUserDataDirOverride）
 * 2. LIRI_HOME 环境变量（由入口文件在启动时设置）
 * 3. 默认：项目根目录下的 app/data/pyapp（历史既有数据源）
 *
 * 注意：不再有回退链！入口文件（main.ts / pyapp.ts）应负责在启动时设置
 * LIRI_HOME 环境变量，本函数仅读取已有决定。
 */
export function resolvePyappHome(env: NodeJS.ProcessEnv = process.env): string {
  // 1. 优先使用运行时设置的目录
  if (userDataDirOverride) {
    return resolve(userDataDirOverride);
  }
  return resolveBuiltinPyappHome(env);
}

/**
 * **不含运行时 override** 的数据根（纯函数，P3 2026-12-05）。
 *
 * 用途：需要在"用户设置覆盖之外"计算启动默认目录时（如设置页展示默认值），
 * 避免临时清空/恢复 `userDataDirOverride` 这种全局可变状态读写。
 *
 * 优先级：`LIRI_HOME`（env）> `~/.pyapp`。
 */
export function resolveBuiltinPyappHome(
  env: NodeJS.ProcessEnv = process.env
): string {
  const override = env[envKey('HOME')]?.trim();
  if (override) return resolve(override);
  return join(os.homedir(), `.${getProductIdentity().appName}`);
}

/**
 * 宿主运行时的可执行文件名（LRO-D4，2026-10-26）。
 *
 * `resolveProjectRoot()` 的"从 argv[0] 推断应用 exe 所在目录"只对**随包分发的应用 exe**
 * 成立；开发入口 `bun run …` 的 `argv[0]` 是 `bun.exe`，若同样按"exe 所在目录"推断，
 * 项目根会被算成 **bun 的安装目录**（`~/.bun/bin`）⇒ 启动 `chdir` 到那里，随后
 * 工具 cwd / 受信工作区判定 / 相对路径全线偏移。
 */
const RUNTIME_EXE_BASENAMES = new Set([
  'bun.exe',
  'bunx.exe',
  'node.exe',
  'npx.exe',
  'npm.exe',
  'pnpm.exe',
  'yarn.exe',
  'deno.exe',
  'tsx.exe',
  'ts-node.exe',
]);

/** argv[0] 是否指向宿主运行时（而非本应用的可执行文件） */
export function isRuntimeExecutable(argv0: string | undefined): boolean {
  if (!argv0) return false;
  const base = argv0.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  return RUNTIME_EXE_BASENAMES.has(base);
}

/**
 * 获取项目根目录
 * 可通过 LIRI_PROJECT_DIR 环境变量覆盖
 * 默认使用 process.cwd()
 *
 * Bun 编译的独立 exe 中，process.cwd() 可能返回根路径（如 '\' 或 'D:\'），
 * 此时 fallback 链为：
 *   1. LIRI_PROJECT_DIR 环境变量（启动脚本设置）
 *   2. process.argv[0] → 编译 exe 的实际磁盘路径，推断项目根
 *      （**宿主运行时 exe 除外**，见 `isRuntimeExecutable`）
 *   3. INIT_CWD 环境变量
 *   4. process.cwd()（原样返回）
 */
export function resolveProjectRoot(
  env: NodeJS.ProcessEnv = process.env
): string {
  // 1. 环境变量优先（启动脚本设置）
  const override = env[envKey('PROJECT_DIR')]?.trim();
  if (override) {
    return normalizeProjectRoot(resolve(override));
  }

  const cwd = process.cwd() || '';

  const isWindowsRoot = /^[a-zA-Z]:\\$/.test(cwd) || cwd === '\\';
  if (cwd === '' || cwd === '/' || isWindowsRoot) {
    // 2. 从 argv[0] 推断 exe 实际路径（Bun 编译 exe 中指向用户硬盘上的 .exe 文件）
    //    LRO-D4（2026-10-26）：**排除宿主运行时**（bun.exe / node.exe …）——
    //    否则开发入口的"项目根"会被算成 bun 安装目录。
    const argv0 = process.argv[0] || '';
    if (argv0.endsWith('.exe') && !isRuntimeExecutable(argv0)) {
      const exeDir = resolve(argv0, '..');
      // exe 在 dist/ 下，项目根为 dist/ 的父目录
      if (
        exeDir.endsWith('dist') ||
        exeDir.endsWith('dist\\') ||
        exeDir.endsWith('dist/')
      ) {
        return resolve(exeDir, '..');
      }
      return exeDir;
    }

    // 3. INIT_CWD 环境变量兜底
    const initCwd = env['INIT_CWD']?.trim();
    if (initCwd) {
      return resolve(initCwd);
    }
  }

  // 4. 检测：若当前目录末级为 'app'（即 package.json 所在目录），
  //    且父级存在 app/package.json，说明当前是 app 子目录，
  //    应返回父级作为项目根目录，避免下游拼接 'app/' 前缀后出现双重路径
  const resolved = resolve(cwd);
  return normalizeProjectRoot(resolved);
}

/**
 * 归一化"项目根"：传入 `<root>/app`（package.json 所在子目录）时返回 `<root>`。
 *
 * ⚠️ 2026-09-26（CI 实测根因）：`LIRI_PROJECT_DIR` 在**测试运行期**可能被写成 `<root>/app`
 * （本仓多处会写该变量），而下游普遍按 `join(root, 'app/src/…')` 取值 ⇒ 拼出
 * `<root>/app/app/src/…` 的**双 app** 路径。CI 实证：`evals/sourceTask.test.ts` 的
 * `ENOENT …\app\app\src\chat\services\bareExplorationStripper.ts`（本地因 shell 里
 * `LIRI_PROJECT_DIR` 已是正确值而**掩盖**，故 CI 才发现）。
 *
 * 与 cwd 分支采用**同一套口径**（末级为 `app` 且父级存在 `app/package.json` ⇒ 取父级），
 * 且只改"读取侧"——不依赖谁写坏了该变量，凡读到 `…/app` 都按根处理。
 */
function normalizeProjectRoot(dir: string): string {
  if (basename(dir) !== 'app') return dir;
  const parent = resolve(dir, '..');
  const parentAppPackage = join(parent, 'app', 'package.json');
  if (existsSync(parentAppPackage)) {
    // BUG05 修复（保留）：验证 package.json 内容，避免同名 app 目录误匹配
    try {
      const pkg = JSON.parse(readFileSync(parentAppPackage, 'utf-8'));
      if (pkg.name && typeof pkg.name === 'string') return parent;
    } catch {
      // package.json 不可读时仍返回 parent（保持向后兼容）
      return parent;
    }
  }
  return dir;
}

/**
 * 当前进程是否 `--compile` 产物（安装版 / 便携版）。
 *
 * P2-4（2026-10-27）：裸会话的工具 cwd 需要按运行形态分流 —— 编译版的
 * `resolveProjectRoot()` 是 **exe 所在目录**（安装目录，Program Files 下不可写），
 * 开发入口则是代码仓根（便于调试）。判据与 `pyapp.ts` / `utils/externalDeps.ts`
 * 一致：`execPath` 不是 bun 运行时即为编译产物。
 */
export function isCompiledRuntime(
  execPath: string = process.execPath
): boolean {
  return !basename(execPath).toLowerCase().startsWith('bun');
}

/**
 * 会话级工作区目录（编译版**裸会话**的工具 cwd）：
 * `<data>/workspace/sessions/<safeId>`
 *
 * 为什么要独立目录：裸会话（无 `projectId` / `workspacePath`）在安装版里若回落到
 * `resolveProjectRoot()`，工具会往**安装目录**读/写（散落 + 权限失败）。会话级目录
 * 与"项目工作区"（`project.json#sandboxPath`）分开，清理时互不影响。
 *
 * `sessionId` 做**路径安全化**（只留 `[A-Za-z0-9._-]`），防 `../` 逃逸。
 */
export function resolveSessionWorkspaceDir(sessionId: string): string {
  // #2360："." / ".." 会被 join 折叠逃出 sessions 目录，替换为安全目录名
  let safeId = sessionId.replace(/[^A-Za-z0-9._-]/g, '_') || 'session';
  if (safeId === '.' || safeId === '..') {
    safeId = safeId.replace(/\./g, '_');
  }
  return join(resolveWorkspaceDataRoot(), 'sessions', safeId);
}

/**
 * 运行期**工作区根**（`<data>/workspace`）：会话工作区（`sessions/<id>`）、
 * 任务 / 子代理工作区都在其下。
 *
 * 用途（2026-12-13）：判定「产物区」—— `file_write` 只把产物区内的文件登记进
 * `FileRegistry`，避免仓库源码 / 临时探针被写进 `knowledge/raw/inbound/`。
 */
export function resolveWorkspaceDataRoot(): string {
  return join(resolveDataDir(), 'workspace');
}

/**
 * **裸会话**（无 `projectId` / `workspacePath`）的工具 cwd 基准（2026-12-13 下沉）。
 *
 * 口径（与既有行为逐字一致）：编译版 = {@link resolveSessionWorkspaceDir}；
 * 开发版 = {@link resolveProjectRoot}（代码仓根，便于调试）。
 *
 * 为什么下沉到路径注册表：聊天主链（提示词 / 工具 cwd）、HTTP/CoreAPI 直调入口
 * （相对路径基准 + 审批边界）都要用同一个值 —— 此前该判定只存在于 chat 的一个私有函数里，
 * 其它入口只能各自回落（`~/.pyapp/output`），同一会话两条入口写到两个地方。
 *
 * @param sessionId 会话 id（编译版会做路径安全化）
 */
export function resolveBareSessionWorkspace(sessionId: string): string {
  return isCompiledRuntime()
    ? resolveSessionWorkspaceDir(sessionId)
    : resolveProjectRoot();
}

/**
 * 默认**项目工作区根**（P1/P2，2026-11-03）：`~/Documents/LiriProjects`
 *
 * 为什么收敛到本注册表：该默认值原先硬编码在 `workspace/ProjectStore.create()`
 *（`join(homedir(), 'Documents', 'LiriProjects', id)`）—— 属路径注册表之外的**第二处事实源**，
 * 换盘 / 多环境无法覆盖，也无法被"项目存放位置"设置感知。
 *
 * 语义边界（刻意不与 `resolveDataDir()` 合并）：
 * - **项目工作区**是用户可见的代码/产物目录（本函数）；
 * - **数据目录**是配置、会话库、附件等运行数据（`resolveDataDir()`）。
 * 二者生命周期不同（项目目录可被用户移动/删除/放别的盘），混用会让"改数据目录"误搬项目。
 *
 * 优先级（与数据目录同口径，环境变量最高）：`LIRI_PROJECTS_DIR` > 用户设置 > 默认。
 * `configuredDir` 由调用方从用户设置读取后传入 —— 本模块**不**反向依赖 `config`（避免循环）。
 * 子目录仍由调用方拼 `<root>/<projectId>`（沿用既有命名，不迁移存量项目）。
 */
export function resolveDefaultProjectWorkspaceRoot(
  env: NodeJS.ProcessEnv = process.env,
  options: { configuredDir?: string | null } = {}
): string {
  const envOverride = env[envKey('PROJECTS_DIR')]?.trim();
  if (envOverride) {
    return resolve(envOverride);
  }
  const configured = options.configuredDir?.trim();
  if (configured) {
    return resolve(configured);
  }
  return join(os.homedir(), 'Documents', 'LiriProjects');
}

/**
 * `LIRI_PROJECTS_DIR` 的生效值（未设置/空白 ⇒ `null`）。
 *
 * 供设置页显示"环境变量已覆盖"提示用 —— 环境变量优先于用户设置，
 * 否则用户改了设置却看不到效果。
 */
export function getProjectWorkspaceEnvOverride(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const value = env[envKey('PROJECTS_DIR')]?.trim();
  return value ? resolve(value) : null;
}

/**
 * 获取项目数据目录（第二层）
 * 可通过 LIRI_DATA_DIR 环境变量覆盖
 * 默认：用户目录下的 .pyapp/data/（部署安全：Program Files 安装也具备写入权限）
 */
export function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
  // 运行时用户设置（setUserDataDirOverride）优先于 LIRI_DATA_DIR 环境变量：
  // 测试 preload 显式设置临时 LIRI_DATA_DIR 后，仍可被用例自己的 override 临时目录覆盖。
  if (userDataDirOverride) {
    return join(resolve(userDataDirOverride), 'data');
  }
  const override = env[envKey('DATA_DIR')]?.trim();
  if (override) {
    return resolve(override);
  }
  return join(resolvePyappHome(env), 'data');
}

// ─── 第一层：代码文档 ─────────────────────────

export function resolveDocsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveProjectRoot(env), 'app', 'docs');
}

/** 知识库文档目录（app/docs/知识库/） */
export function resolveKnowledgeBaseDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveDocsDir(env), '知识库');
}

/** 项目配置目录（app/config/） */
export function resolveConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveProjectRoot(env), 'app', 'config');
}

/** 项目配置文件路径（config.json） */
export function resolveProjectConfigPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveProjectRoot(env), 'app', 'config.json');
}

/** 项目设置文件路径（settings.json） */
export function resolveProjectSettingsPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveProjectRoot(env), 'app', 'settings.json');
}

/**
 * 项目根下的固定文件路径（如 package.json / tsconfig.json / .env / Liri.md）。
 * 统一经项目根 resolver 解析并拒绝越界路径。
 */
export function resolveProjectFilePath(
  relativePath: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const root = resolveProjectRoot(env);
  const candidate = join(root, relativePath);
  if (!isPathWithin(root, candidate)) {
    throw new Error(`Project file path escapes project root: ${relativePath}`);
  }
  return candidate;
}

// ─── 工作区级路径（用户**项目内**，随项目走） ────

/**
 * 工作区配置目录名（**工作区级** —— 用户**项目内**的 `.liri/`）。
 *
 * ⚠️ **层级区分（勿混淆；硬编码治理 `HD-P1-3` 取证纠正）**：`~/.pyapp` 是**用户级根**
 * （第三层，见 `resolvePyappHome()`），而本常量描述的是**用户项目里**的配置目录
 * （随项目走、可随仓库提交）⇒ **两者不同层，不可合并、不可改名**。
 * 与之同层的历史目录 `~/.liri` 已由「2026-08-18 用户决策」迁入 `~/.pyapp`，**迁移已完成**
 * （代码侧已无残留引用；历史记录见台账 `ROOTCLEAN-REPORTS-SCRIPTS` / `ROOTCLEAN-PROBE-SCRIPT-RETIRED`）。
 *
 * 本常量是工作区级 `.liri` 名的**唯一事实源**：消费方一律引用它，**勿再各自写死字面量**。
 */
export const WORKSPACE_CONFIG_DIR_NAME = '.liri';

// ─── 第二层：项目数据 ─────────────────────────

/** 主数据库 */
export function resolveDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDataDir(env), 'app.db');
}

/** 会话存储 — 按 worktree 隔离 */
export function resolveSessionsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  const worktreeHash = resolveWorktreeHash(env);
  return join(resolveDataDir(env), 'sessions', worktreeHash);
}

/** 会话活动 PID 目录（data/sessions/<worktree>/pid/） */
export function resolveSessionsPidDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveSessionsDir(env), 'pid');
}

// ==========================================
// 多租户 P1（2026-10-21）：按请求身份解析存储根
//
// 本地身份（桌面 / CLI / 后台 / 无请求作用域）⇒ 与上面各函数**完全相同**（零变更）；
// 已认证身份 ⇒ `<data>/tenants/<tenantId>/users/<userId>/…`。
// 纯计算在 `core/identity/storageScope.ts`（含路径段注入防护），此处只负责接 env 与身份。
// ==========================================

/** 该身份的数据根（本地 ⇒ `resolveDataDir()`） */
export function resolveScopedDataDir(
  principal: Principal = getRequestPrincipal(),
  env: NodeJS.ProcessEnv = process.env
): string {
  return scopedDataRoot(resolveDataDir(env), principal);
}

/** 该身份的数据库文件（本地 ⇒ `resolveDbPath()`，即共享 `app.db`） */
export function resolveScopedDbPath(
  principal: Principal = getRequestPrincipal(),
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveScopedDataDir(principal, env), 'app.db');
}

/**
 * 该身份的**租户级**数据根（基础设施专项 §6.1，2026-10-24 拍板）
 *
 * - 本地身份 ⇒ `resolveDataDir()`（与改造前**逐字相同**）；
 * - 已认证身份 ⇒ `<data>/tenants/<tenant>` —— **不含 `users/<user>`**。
 *
 * 用途：租户级 `app.db`（租户内按 `owner_key` 行级隔离）。仍需要**按用户物理隔离**的
 * 资产（工作区等）继续走 `resolveScopedDataDir()` / `resolveScopedWorkspaceRoot()`。
 */
export function resolveTenantDataRoot(
  principal: Principal = getRequestPrincipal(),
  env: NodeJS.ProcessEnv = process.env
): string {
  return tenantScopedDataRoot(resolveDataDir(env), principal);
}

/** 该身份的**租户级**数据库文件（本地 ⇒ `resolveDbPath()`；租户 ⇒ `<data>/tenants/<t>/app.db`） */
export function resolveTenantDbPath(
  principal: Principal = getRequestPrincipal(),
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveTenantDataRoot(principal, env), 'app.db');
}

/**
 * 该身份的日志根（本地 ⇒ `resolveLogsDir()`，即 `data/logs`）
 *
 * 审计等"可按租户导出"的日志按身份分区：租户 ⇒
 * `<data>/tenants/<tenant>/users/<user>/logs`，删除租户时整目录可删。
 */
export function resolveScopedLogsDir(
  principal: Principal = getRequestPrincipal(),
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveScopedDataDir(principal, env), 'logs');
}

/**
 * 该身份的**工具工作区根**（多租户 P3 资源隔离）。
 *
 * - 本地身份（桌面 / CLI / 后台 / 无请求作用域）⇒ `resolveProjectRoot()`，与改造前**逐字相同**；
 * - 已认证身份 ⇒ `<scoped>/workspace` —— 绝不再回落到进程级项目根（那属于宿主机）。
 *
 * 只做路径计算、不建目录：是否创建由调用方决定（工具执行侧按需 `mkdir`，
 * 避免"解析路径"这种纯函数带副作用）。
 */
export function resolveScopedWorkspaceRoot(
  principal: Principal = getRequestPrincipal(),
  env: NodeJS.ProcessEnv = process.env
): string {
  return isLocalPrincipal(principal)
    ? resolveProjectRoot(env)
    : join(resolveScopedDataDir(principal, env), 'workspace');
}

/**
 * 计算当前项目根目录的 worktree hash
 *
 * P3（2026-12-05，报告 §11.7）：hash 源是**应用项目根**（`resolveProjectRoot()`），
 * 不是用户当前项目/会话工作区 —— 同一部署下所有用户项目会话共享同一数据分区；
 * 编译版 hash 为安装目录。名字沿用历史（不要误解为"每个用户项目独立分区"）。
 *
 * 对标 BA_REF sessionStorage.ts 的 worktree 感知存储隔离。
 * P1（2026-09-18）：单一真源 —— 直接复用 resolveProjectRoot()，修复"同文件内
 * 两套命名"根因（resolveProjectRoot 读新名 LIRI_PROJECT_DIR、旧实现读旧名
 * PYAPP_PROJECT_DIR → 分区键与项目根源脱钩，运行时 hash 恒 'default'，历史分区
 * 57971aa3 永不命中）。CFG-3（2027-01-02）：旧名回退分支已删除（仅保留单一真源）；
 * hash 源串归一化（resolve 绝对化 + 去 \\?\ 前缀 + 反斜杠归一
 * + 去尾斜杠），消除 / 与 \、尾斜杠、UNC 前缀差异导致的 hash 漂移。
 */
export function resolveWorktreeHash(
  env: NodeJS.ProcessEnv = process.env
): string {
  // 1. 单一真源：项目根目录（同一真源，避免与 resolveProjectRoot 各读各的 env）
  const root = resolveProjectRoot(env);
  // 2. CFG-3：删除 PYAPP_PROJECT_DIR 历史回退（当前无正式用户，按 §1.3 无兼容策略）
  const source = root;
  if (!source) return 'default';

  // 3. hash 源串归一化：去 \\?\ 前缀 → 反斜杠归一 → 去尾斜杠（保留盘符根 C:\）
  let normalized = source;
  if (normalized.startsWith('\\\\?\\')) {
    normalized = normalized.slice(4);
  }
  normalized = normalized.replace(/\//g, '\\');
  if (normalized.length > 3 && normalized.endsWith('\\')) {
    normalized = normalized.slice(0, -1);
  }

  // 4. SHA256 前 8 位作为 hash（延迟 require：仅在需要 hash 时才求值 crypto）
  const { createHash } = require('node:crypto');
  return createHash('sha256').update(normalized).digest('hex').slice(0, 8);
}

/** 项目记忆 */
export function resolveMemoryDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDataDir(env), 'memory');
}

/** 会话记忆目录（data/memory/sessions/） */
export function resolveSessionMemoriesDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveMemoryDir(env), 'sessions');
}

/** 团队记忆 */
export function resolveTeamMemoryDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveDataDir(env), 'team-memory');
}

/** 全局记忆子目录（app/data/memory/global/） */
export function resolveGlobalMemoryDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveMemoryDir(env), 'global');
}

/**
 * **提示演化覆盖层**目录（T-②06：经验自动演化产物）。
 *
 * 存放 `overlay.md`（当前生效正文）与 `versions/`（历史版本，供回滚）；
 * 经 `promptEvolution` 系统提示词分段自动回灌（见 `utils/promptEvolution.ts`）。
 */
export function resolvePromptEvolutionDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveDataDir(env), 'prompt-evolution');
}

/** 人格/用户身份 */
export function resolveSoulDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDataDir(env), 'soul');
}

/** 缓存 */
export function resolveCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDataDir(env), 'cache');
}

/** 缓存子目录（data/cache/<subDir>/） */
export function resolveCacheSubDir(
  subDir: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveCacheDir(env), subDir);
}

/** 安全数据 */
export function resolveSecurityDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveDataDir(env), 'security');
}

/** OAuth 令牌 */
export function resolveOAuthDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDataDir(env), 'oauth');
}

/** 权限规则 */
export function resolvePermissionsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveDataDir(env), 'permissions');
}

/** 定时任务缓存 */
export function resolveChronosDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveDataDir(env), 'chronos');
}

/** 诊断快照 */
export function resolveSnapshotsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveDataDir(env), 'snapshots');
}

/** 日志目录（app/data/logs/） */
export function resolveLogsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDataDir(env), 'logs');
}

/** 应用日志文件（app/data/logs/app.log） */
export function resolveAppLogPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveLogsDir(env), 'app.log');
}

/** 启动失败日志文件（app/data/logs/startup-error.log） */
export function resolveStartupErrorLogPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveLogsDir(env), 'startup-error.log');
}

/** 会话制品目录（app/data/artifacts/） */
export function resolveArtifactsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveDataDir(env), 'artifacts');
}

/**
 * 任务交付回执落盘路径：`<data>/artifacts/<taskId>/delivery.md`
 *
 * B3（2026-11-09）：demand 会话终态留存的交付回执（与会话回执同源）。
 * `taskId` 做路径安全化（只留 `[A-Za-z0-9._-]`），防 `../` 逃逸。
 */
export function resolveTaskDeliveryPath(taskId: string): string {
  const safeId = taskId.replace(/[^A-Za-z0-9._-]/g, '_') || 'task';
  return join(resolveArtifactsDir(), safeId, 'delivery.md');
}

/** 治理数据目录（app/data/governance/） */
export function resolveGovernanceDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveDataDir(env), 'governance');
}

/** 本地模型存储目录（app/data/models/）
 *  用于存放本地下载的 AI 模型文件（如 faster-whisper 语音识别模型）
 *  这些文件体积大、由 HuggingFace 等源自动下载和缓存
 */
export function resolveModelsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDataDir(env), 'models');
}

/** llama.cpp 集成目录（~/.pyapp/data/models/llama/）
 *  存放 llama-server 二进制（llama-server(.exe)）与用户 GGUF 模型（models/*.gguf）
 */
export function resolveLlamaDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveModelsDir(env), 'llama');
}

/** llama-server 二进制路径（Windows 平台带 .exe 后缀） */
export function resolveLlamaBinaryPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(
    resolveLlamaDir(env),
    `llama-server${process.platform === 'win32' ? '.exe' : ''}`
  );
}

/**
 * 用户 GGUF 模型存放目录
 * 默认路径：~/.pyapp/data/models/llama/models/
 * 可通过 customDir 参数指定自定义目录（用于用户迁移模型目录后的配置）
 */
export function resolveLlamaModelsDir(
  customDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (customDir && typeof customDir === 'string' && customDir.trim()) {
    return customDir.trim();
  }
  return join(resolveLlamaDir(env), 'models');
}

/** 配对存储目录（app/data/pairings/） */
export function resolvePairingsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveDataDir(env), 'pairings');
}

// ─── 第二层：便捷路径构造 ─────────────────────

/**
 * 解析数据目录下的子目录
 * @param subDir 子目录名
 */
export function resolveDataSubDir(
  subDir: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveDataDir(env), subDir);
}

// ─── 第三层：用户数据 ─────────────────────────

/** 用户配置（~/.pyapp/config.json） */
export function resolveUserConfigPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'config.json');
}

/** 用户功能开关文件（~/.pyapp/flags.json） */
export function resolveFeatureFlagsPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'flags.json');
}

/** 用户设置（~/.pyapp/settings.json） */
export function resolveUserSettingsPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'settings.json');
}

/** 用户 provider 配置（~/.pyapp/providers.yaml） */
export function resolveProvidersConfigPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'providers.yaml');
}

/** 用户模型配置（~/.pyapp/models.yaml） */
export function resolveModelsConfigPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'models.yaml');
}

/** 用户定价配置（~/.pyapp/pricing.yaml） */
export function resolvePricingConfigPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'pricing.yaml');
}

/** 用户级 Agent 配置目录（~/.pyapp/agents/） */
export function resolveUserAgentsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'agents');
}

/** 用户级 Profile 配置目录（~/.pyapp/profiles/） */
export function resolveUserProfilesDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'profiles');
}

/** 用户导出目录（~/.pyapp/exports/） */
export function resolveUserExportsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'exports');
}

/** 用户凭据目录（~/.pyapp/credentials/） */
export function resolveUserCredentialsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'credentials');
}

/** 用户级 bundle 配置目录（~/.pyapp/bundles/） */
export function resolveUserBundlesDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'bundles');
}

/**
 * 用户级环境变量文件（`~/.pyapp/.env`）—— `.env` 的**唯一写入目标**
 *
 * 安装到 `Program Files` 等只读目录时，安装目录内不可写 ⇒ 运行期生成的密钥
 * 必须落用户目录（分发前置「写路径不落安装目录」）。
 */
export function resolveUserEnvPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), '.env');
}

/**
 * 安装目录内的 `.env`（随包分发 / 开发检出）—— **只读兼容**
 *
 * 加载顺序：先本文件（旧位置，保证开发态行为不变）→ 再用用户级 `.env` 的
 * **非空值**覆盖。任何新写入**不得**落此路径。
 */
export function resolveBundledEnvPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveProjectRoot(env), 'app', '.env');
}

/** 安装目录内的 `.env.example` 模板（随包分发，只读） */
export function resolveEnvExamplePath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveProjectRoot(env), 'app', '.env.example');
}

/**
 * 安装目录内的**官方插件公钥**目录（`<projectRoot>/app/trusted-keys`，随包分发，只读）
 *
 * 只放 `*.pem` 公钥（厂商签名体系）；私钥**永不入库、不随包**。
 * 与用户级信任锚（`~/.pyapp/plugins/trusted-keys`）是**并集**关系：
 * 用户自建钥不会把随包官方钥挤掉（判定在 `plugins/utils/pluginSignature.ts`）。
 */
export function resolveBundledTrustedKeysDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveProjectRoot(env), 'app', 'trusted-keys');
}

/** AI 人格定义（~/.pyapp/SOUL.md） */
export function resolveSoulPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolvePyappHome(env), 'SOUL.md');
}

/** 用户档案（~/.pyapp/USER.md） */
export function resolveUserProfilePath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'USER.md');
}

/** 用户级记忆目录（~/.pyapp/memory/） */
export function resolveUserMemoryDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'memory');
}

/** 用户级知识库目录（~/.pyapp/knowledge/） */
export function resolveKnowledgeDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'knowledge');
}

/** 知识库 raw 目录（~/.pyapp/knowledge/raw/） */
export function resolveKnowledgeRawDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveKnowledgeDir(env), 'raw');
}

/** 知识库速记目录（~/.pyapp/knowledge/quick-notes/） */
export function resolveQuickNotesDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveKnowledgeDir(env), 'quick-notes');
}

/** 知识库域名根目录（~/.pyapp/knowledge/domains/） */
export function resolveDomainsRoot(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveKnowledgeDir(env), 'domains');
}

/**
 * 获取指定域的目录
 * @param name 域名
 * @param env 环境变量
 * 格式：~/.pyapp/knowledge/domains/{name}/
 */
export function resolveDomainDir(
  name: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveDomainsRoot(env), name);
}

/**
 * 获取指定域的 schema 目录
 * @param name 域名
 * @param env 环境变量
 * 格式：~/.pyapp/knowledge/domains/{name}/.schema/
 */
export function resolveDomainSchemaDir(
  name: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveDomainDir(name), '.schema');
}

/** 入站文件 inbound 基础目录（~/.pyapp/knowledge/raw/inbound/） */
export function resolveInboundBaseDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveKnowledgeRawDir(env), 'inbound');
}

/**
 * 按来源和时间分层的入站文件目录
 *
 * 格式：{inboundBase}/{source}/{YYYY}/{MM}/{DD}/
 * 示例：~/.pyapp/knowledge/raw/inbound/upload/2026/06/11/
 *
 * @param source - 来源标识（如 'upload', 'channel_telegram', 'tool_write'）
 * @param date - 日期（默认当天），用于按天归档
 * @param env - 环境变量
 */
export function resolveInboundDir(
  source: string,
  date?: Date,
  env: NodeJS.ProcessEnv = process.env
): string {
  const d = date ?? new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return join(resolveInboundBaseDir(env), source, String(y), m, day);
}

/** 用户技能目录（~/.pyapp/skills/） */
export function resolveUserSkillsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'skills');
}

/** 内置技能目录（<project>/app/src/builtin/skills/） */
export function resolveBuiltinSkillsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveProjectRoot(env), 'app', 'src', 'builtin', 'skills');
}

/** 用户 Prompt 覆盖目录（~/.pyapp/prompts/） */
export function resolveUserPromptsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'prompts');
}

/** 项目级 Prompt 覆盖目录（<project>/.liri/prompts/） */
export function resolveProjectPromptsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveProjectRoot(env), WORKSPACE_CONFIG_DIR_NAME, 'prompts');
}

/** MCP 全局配置（~/.pyapp/mcp.json） */
export function resolveMcpGlobalConfigPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'mcp.json');
}

/** MCP 用户配置（~/.pyapp/user/mcp.json） */
export function resolveMcpUserConfigPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'user', 'mcp.json');
}

/** MCP 项目配置（<project>/.mcp.json） */
export function resolveMcpProjectConfigPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveProjectRoot(env), '.mcp.json');
}

/**
 * 第三方技能目录（~/.pyapp/skills/vendor/）
 * 2026-08-06：ClawHub 等市场安装的技能独立存放，与用户手工创建的技能物理隔离。
 */
export function resolveVendorSkillsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveUserSkillsDir(env), 'vendor');
}

/**
 * 可执行技能包目录（~/.pyapp/skills-executable/，P2，2026-12-08）
 *
 * 与 prompt 型技能目录（`~/.pyapp/skills/`）**物理隔离**：仅存放 `skill.json` 包，
 * 默认关闭（`EXECUTABLE_SKILLS=false`），不参与 prompt 技能注册。
 */
export function resolveExecutableSkillsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'skills-executable');
}

// ─── 插件系统路径（~/.pyapp/plugins/，2026-08-06 纳入注册表） ────

/**
 * 插件根目录（~/.pyapp/plugins/）
 * 2026-08-06：统一插件系统基目录（原项目根 plugins/ 与 ~/.pyapp/plugins/ 双基地冲突已收敛）。
 */
export function resolvePluginsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'plugins');
}

/** 插件安装目录（~/.pyapp/plugins/installed/）—— npm 安装的插件落盘位置 */
export function resolvePluginsInstalledDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePluginsDir(env), 'installed');
}

/** 插件缓存目录（~/.pyapp/plugins/cache/）—— 插件市场 catalog 等缓存 */
export function resolvePluginsCacheDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePluginsDir(env), 'cache');
}

/** 插件配置目录（~/.pyapp/plugins/config/）—— 插件配置持久化 */
export function resolvePluginsConfigDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePluginsDir(env), 'config');
}

/**
 * 扩展作用域数据目录（~/.pyapp/plugin-data/）。
 * 每个扩展在 <extensionId>/ 下读写自有数据；卸载时宿主可选择保留或 purge。
 */
export function resolvePluginDataDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'plugin-data');
}

/** 扩展反馈收件箱目录（~/.pyapp/extension-feedback/）—— 用户手动保存/删除 */
export function resolveExtensionFeedbackDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'extension-feedback');
}

/** 用户级权限（~/.pyapp/permissions/） */
export function resolveUserPermissionsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'permissions');
}

/** 用户附件目录（~/.pyapp/attachments/） */
export function resolveAttachmentsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'attachments');
}

/**
 * 获取按日期归档的附件子目录
 * @param date 日期（默认当天）
 * 格式：attachments/YYYYMMDD/
 */
export function resolveAttachmentsDateDir(
  date?: Date,
  env: NodeJS.ProcessEnv = process.env
): string {
  const d = date ?? new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return join(resolveAttachmentsDir(env), `${y}${m}${day}`);
}

/** 用户输出目录（~/.pyapp/output/）—— 用户生产文件的默认导出位置 */
export function resolveOutputDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolvePyappHome(env), 'output');
}

/** 输出目录下的笔记本目录（~/.pyapp/output/notebooks/） */
export function resolveOutputNotebooksDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveOutputDir(env), 'notebooks');
}

/** Trace 导出目录（~/.pyapp/output/traces/） */
export function resolveOutputTracesDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveOutputDir(env), 'traces');
}

/** 图片上传/生成根目录（~/.pyapp/output/images/） */
export function resolveOutputImagesDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveOutputDir(env), 'images');
}

/** Trace Viewer 默认输出（~/.pyapp/output/trace-viewer.html） */
export function resolveTraceViewerOutputPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveOutputDir(env), 'trace-viewer.html');
}

/** 诊断包输出目录（~/.pyapp/diagnostics/） */
export function resolveDiagnosticsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'diagnostics');
}

/** 用户临时文件目录（~/.pyapp/temp/）—— 临时文件的统一存放位置，启动时可清理 */
export function resolveTempDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolvePyappHome(env), 'temp');
}

/** PDF 页面渲染临时目录（temp/pdf-pages/） */
export function resolvePdfPagesTempDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveTempDir(env), 'pdf-pages');
}

/**
 * #2675：会话级受管临时目录（诊断/分析脚本/中间 JSON 默认落点，位于 ~/.pyapp/temp/sessions/<safeSessionId>）。
 * 项目内仅保留交付物；临时诊断产物不再直接污染项目 01_work/。
 */
export function resolveSessionTempDir(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  let safeId = String(sessionId ?? '').replace(/[^A-Za-z0-9._-]/g, '_');
  if (!safeId || safeId === '.' || safeId === '..') safeId = 'session';
  return join(resolveTempDir(env), 'sessions', safeId);
}

/**
 * 用户文档模板目录（~/.pyapp/doc-templates/）
 *
 * 存放远程模板注册表安装的 Handlebars 模板与安装索引（不改动随包内置模板）。
 */
export function resolveDocTemplatesDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'doc-templates');
}

/** 用户下载目录（~/.pyapp/downloads/）—— AI 从互联网下载的材料的存放位置 */
export function resolveDownloadsDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolvePyappHome(env), 'downloads');
}

/** 首次运行标记文件路径（app/data/.onboarded） */
export function resolveOnboardedFlagPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveDataDir(env), '.onboarded');
}

/** 用户媒体文件目录（~/.pyapp/media/） */
export function resolveMediaDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolvePyappHome(env), 'media');
}

// ─── 初始化辅助 ───────────────────────────────

/**
 * 确保目录存在，若不存在则创建
 */
export function ensureDir(dirPath: string): void {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true });
  }
}

// ─── 路径工具函数（对标 cc_code/cline-main）───────────

/**
 * 全限定工作区路径判定（参考 DSH `fullyQualifiedWorkspacePath` 口径）。
 *
 * 与 `path.isAbsolute` 的差别：Windows 上拒绝 `C:foo` 盘符相对路径与 `\foo`
 * 裸根路径（没有进程当前盘符就无法确定固定位置）。
 */
export function isFullyQualifiedWorkspacePath(
  input: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform !== 'win32') return posix.isAbsolute(input);
  const root = win32.parse(input).root;
  return win32.isAbsolute(input) && root !== '\\' && root !== '/';
}

/**
 * 工作区路径的唯一规范化入口（参考 DSH `realpathNormalize`）：
 * - 已存在目标 ⇒ `fs.realpath`（解析尾斜杠、`.`/`..` 与符号链接/junction）；
 * - 尚不存在目标 ⇒ 最近存在祖先 realpath + 其余路径段。
 *
 * 所有工作区边界/唯一性/包含判断必须复用此规范化，不得各写一份 `resolve` 前缀比较。
 */
export function canonicalizeWorkspacePath(input: string): string {
  const absolute = resolve(input);
  try {
    return realpathSync.native(absolute);
  } catch {
    // @ignore-catch — 目标尚不存在（ENOENT）时向上规范化最近已存在祖先
    const tail: string[] = [];
    let current = absolute;
    while (true) {
      const parent = dirname(current);
      if (parent === current) return absolute;
      tail.unshift(basename(current));
      current = parent;
      try {
        return join(realpathSync.native(current), ...tail);
      } catch {
        // @ignore-catch — 继续向上查找最近已存在祖先（路径可能整段尚未创建）
      }
    }
  }
}

/**
 * 工作区路径唯一性比较键：规范化 + 去尾分隔符 + Windows 大小写不敏感。
 */
export function workspacePathKey(input: string): string {
  const canonical = canonicalizeWorkspacePath(input);
  const normalized =
    canonical.length > 1 ? canonical.replace(/[\\/]+$/, '') : canonical;
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * 单个路径段是否安全（项目 id / 租户 slug 等）：
 * 拒绝空串、首尾空白、`.`/`..`、任意 `..` 子串、分隔符、NUL 与 Windows 盘符。
 */
export function isSafePathSegment(value: string): boolean {
  if (!value || value !== value.trim()) return false;
  if (value === '.' || value === '..') return false;
  if (/[\\/\0]/.test(value)) return false;
  if (value.includes('..')) return false;
  if (/^[a-zA-Z]:/.test(value)) return false;
  return true;
}

/**
 * 安全的路径包含判断 — 检查 child 是否在 parent 目录内（含边界保护）
 * 解决 startsWith 前缀碰撞：parent="proj" 不会匹配 child="proj2/file"
 *
 * 2026-12-30（issue #1896，参考 DSH Workspace）：先经 {@link workspacePathKey}
 * 做 realpath 规范化 -> 词法前缀不再能证明包含（符号链接/junction 可逃逸）。
 * Windows 大小写不敏感，其他平台大小写敏感。
 */
export function isPathWithin(parent: string, child: string): boolean {
  const parentKey = workspacePathKey(parent);
  const childKey = workspacePathKey(child);
  if (childKey === parentKey) return true;
  const parentWithSep = parentKey.endsWith(sep) ? parentKey : parentKey + sep;
  return childKey.startsWith(parentWithSep);
}

/**
 * 解析"根内真实路径"（#2546）。
 *
 * 上下文加载器（`WorkspaceScanner` / `ProjectFileReader` / `UserContextService`）
 * 直接 `statSync` / `readFileSync` 时，工作区内一个指向根外的符号链接 / junction
 * 就能把外部文件内容读进提示词。这里统一做 realpath 规范化 + 包含校验（单一入口）。
 *
 * @returns 目标真实路径；不存在 / 越出 `rootDir` ⇒ `null`（fail-closed，调用方跳过）
 */
export function resolveContainedRealPath(
  rootDir: string,
  targetPath: string
): string | null {
  if (!rootDir || !targetPath) return null;
  const real = canonicalizeWorkspacePath(targetPath);
  if (!existsSync(real)) return null;
  return isPathWithin(rootDir, real) ? real : null;
}

/**
 * 路径遍历检测 — 禁止 ../ 或 ..\ 模式
 * 覆盖：原始字符串、URL 编码 (%2e)、双编码 (%252e)
 * 对标 BA_REF/cc_code backend/utils/path.ts:133-135
 */
export function containsPathTraversal(inputPath: string): boolean {
  if (!inputPath || typeof inputPath !== 'string') return false;
  // Step 1: 原始字符串中的 ../
  if (/\.\.[/\\]/.test(inputPath)) return true;
  // Step 2: URL 编码形式 (%2e%2e/ / %2e%2e%2f)
  if (/%2e%2e[/\\]?/i.test(inputPath)) return true;
  // Step 3: 双编码形式（绕过手段）
  if (/%252e%252e[/\\]?/i.test(inputPath)) return true;
  return false;
}

/**
 * null byte 安全检查 — 路径中不得含空字节
 * 对标 BA_REF/cc_code backend/utils/path.ts:48
 */
export function containsNullByte(inputPath: string): boolean {
  return inputPath.includes('\0');
}

/**
 * 路径安全验证 — 拒绝危险路径（相对/根/Windows驱动器根/UNC/null byte/traversal）
 * 对标 BA_REF/cc_code backend/memdir/paths.ts:109-150
 */
export function validatePathSafe(
  inputPath: string,
  options?: {
    allowRelative?: boolean;
    allowRoot?: boolean;
  }
): { valid: true; normalized: string } | { valid: false; reason: string } {
  if (!inputPath || typeof inputPath !== 'string') {
    return { valid: false, reason: '路径不能为空' };
  }

  if (containsNullByte(inputPath)) {
    return { valid: false, reason: '路径包含非法空字节' };
  }

  if (containsPathTraversal(inputPath)) {
    return { valid: false, reason: '路径包含非法遍历 (../)' };
  }

  const normalized = normalize(inputPath);

  if (!options?.allowRelative && !isAbsolute(normalized)) {
    return { valid: false, reason: '路径必须是绝对路径' };
  }

  if (!options?.allowRoot) {
    // Windows 驱动器根（如 C:\）
    if (/^[a-zA-Z]:\\$/.test(normalized)) {
      return { valid: false, reason: '不允许使用驱动器根目录' };
    }
    // Unix 根
    if (normalized === '/' || normalized === sep) {
      return { valid: false, reason: '不允许使用系统根目录' };
    }
    // UNC 路径
    if (normalized.startsWith('\\\\')) {
      return { valid: false, reason: '不允许使用 UNC 路径' };
    }
  }

  return { valid: true, normalized };
}

/**
 * 展开 tilde 路径（~ 或 ~/path）
 * 对标 BA_REF/cc_code backend/utils/path.ts:59-73
 */
export function expandTilde(inputPath: string): string {
  if (!inputPath.startsWith('~')) return inputPath;

  const homedir = os.homedir();
  if (inputPath === '~') return homedir;

  if (inputPath.startsWith('~' + sep) || inputPath.startsWith('~/')) {
    return join(homedir, inputPath.slice(2));
  }

  // ~user 格式不支持，回退原值
  return inputPath;
}

/**
 * 跨平台路径比较 — Windows 大小写不敏感
 * 对标 BA_REF/cc_code backend/utils/file.ts:560-583
 * 对标 CJL_REF/cline-main src/utils/path.ts:55-80
 */
export function arePathsEqual(path1: string, path2: string): boolean {
  if (!path1 || !path2) return path1 === path2;

  const n1 = normalize(path1).replace(/[/\\]$/, '');
  const n2 = normalize(path2).replace(/[/\\]$/, '');

  if (process.platform === 'win32') {
    return n1.toLowerCase() === n2.toLowerCase();
  }

  return n1 === n2;
}

/**
 * 路径规范化（用于比较）— Windows 大小写不敏感 + 移除拖尾斜杠
 * 对标 BA_REF/cc_code backend/utils/file.ts:560-568
 */
export function normalizePathForComparison(filePath: string): string {
  let normalized = normalize(filePath);
  if (process.platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  // 移除拖尾斜杠
  return normalized.replace(/[/\\]$/, '');
}

/**
 * 转为 POSIX 风格路径（正斜杠），保留 Windows 长路径前缀
 * 对标 CJL_REF/cline-main src/utils/path.ts:31-40
 */
export function toPosixPath(inputPath: string): string {
  const prefix = inputPath.startsWith('\\\\?\\') ? '\\\\?\\' : '';
  const clean = prefix ? inputPath.slice(4) : inputPath;
  return prefix + clean.replace(/\\/g, '/');
}

/**
 * 获取人类可读的显示路径
 * 优先级：相对路径 > tilde 路径 > 绝对路径
 * 对标 BA_REF/cc_code backend/utils/file.ts:155-166
 */
export function getDisplayPath(filePath: string, cwd?: string): string {
  const absPath = resolve(filePath);
  const currentDir = cwd ?? process.cwd();

  // 在工作目录内 → 相对路径
  const rel = posix.relative(posix.resolve(currentDir), toPosixPath(absPath));
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    return rel;
  }

  // 在 home 目录内 → tilde 路径
  const home = os.homedir();
  const posixAbs = toPosixPath(absPath);
  const posixHome = toPosixPath(home);
  if (posixAbs.startsWith(posixHome + '/')) {
    return '~' + posixAbs.slice(posixHome.length);
  }
  if (posixAbs === posixHome) return '~';

  // fallback：绝对路径
  return posixAbs;
}

/**
 * 路径清洗 — 仅保留安全字符，用于缓存/项目目录名
 * 对标 BA_REF/cc_code backend/utils/cachePaths.ts 的 sanitizePath
 * 对标 BA_REF/agentscope-main _local_workspace.py:61-76 的 _sanitize_dir_name
 */
export function sanitizePath(input: string): string {
  return input
    .replace(/[/\\:*?"<>|]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 128);
}

/**
 * 确保数据目录结构完整（第二层 + 第三层子目录）
 */
export function ensureDataDirectories(
  env: NodeJS.ProcessEnv = process.env
): void {
  const dirs = [
    resolveDataDir(env),
    resolveSessionsDir(env),
    resolveMemoryDir(env),
    resolveTeamMemoryDir(env),
    resolveAttachmentsDir(env),
    resolveCacheDir(env),
    resolveSecurityDir(env),
    resolveOAuthDir(env),
    resolvePermissionsDir(env),
    resolveChronosDir(env),
    resolveSnapshotsDir(env),
    resolveLogsDir(env),
    resolveArtifactsDir(env),
    resolveGovernanceDir(env),
    join(resolveGovernanceDir(env), 'audit'),
    join(resolveGovernanceDir(env), 'strategies'),
    resolvePairingsDir(env),
    resolveModelsDir(env),
    resolvePyappHome(env),
    resolveUserMemoryDir(env),
    resolveKnowledgeDir(env),
    resolveKnowledgeRawDir(env),
    resolveInboundBaseDir(env),
    resolveUserSkillsDir(env),
    resolveVendorSkillsDir(env),
    resolveExecutableSkillsDir(env),
    resolvePluginsDir(env),
    resolvePluginsInstalledDir(env),
    resolvePluginsCacheDir(env),
    resolvePluginsConfigDir(env),
    resolveUserPermissionsDir(env),
    resolveOutputDir(env),
    resolveMediaDir(env),
  ];

  // 临时目录也加入创建列表
  dirs.push(resolveTempDir(env));

  // 下载目录
  dirs.push(resolveDownloadsDir(env));

  for (const dir of dirs) {
    ensureDir(dir);
  }
}

// ─── 常量（默认值） ───────────────────────────
//
// BUG14 风险评估：已确认安全。
//   pyapp.ts 是唯一入口 → 设置 LIRI_PROJECT_DIR + chdir → 动态 import main.ts → 此后才导入 paths.ts。
//   测试/REPL 等非标准入口如需重置，调用 resetPaths() 后再重新 import。
//

/** 重置内部路径缓存（供测试/运行时目录变更后调用） */
export function resetPaths(): void {
  // 目前常量基于环境变量/chdir 实时计算，无需缓存清除。
  // 如需惰性求值迁移，在此处添加 cache.clear()。
}

export const LIRI_HOME = resolvePyappHome();
export const PROJECT_ROOT = resolveProjectRoot();
export const DATA_DIR = resolveDataDir();
export const DB_PATH = resolveDbPath();
export const MEMORY_DIR = resolveMemoryDir();
export const TEAM_MEMORY_DIR = resolveTeamMemoryDir();
export const CACHE_DIR = resolveCacheDir();
export const SECURITY_DIR = resolveSecurityDir();
export const OAUTH_DIR = resolveOAuthDir();
export const PERMISSIONS_DIR = resolvePermissionsDir();
export const CHRONOS_DIR = resolveChronosDir();
export const SNAPSHOTS_DIR = resolveSnapshotsDir();
export const LOGS_DIR = resolveLogsDir();
export const ARTIFACTS_DIR = resolveArtifactsDir();
export const GOVERNANCE_DIR = resolveGovernanceDir();
export const MODELS_DIR = resolveModelsDir();
export const PAIRINGS_DIR = resolvePairingsDir();
export const USER_CONFIG_PATH = resolveUserConfigPath();
export const USER_SETTINGS_PATH = resolveUserSettingsPath();
export const SOUL_PATH = resolveSoulPath();
export const USER_PROFILE_PATH = resolveUserProfilePath();
export const USER_MEMORY_DIR = resolveUserMemoryDir();
export const KNOWLEDGE_DIR = resolveKnowledgeDir();
export const KNOWLEDGE_RAW_DIR = resolveKnowledgeRawDir();
export const INBOUND_DIR = resolveInboundBaseDir();
export const USER_SKILLS_DIR = resolveUserSkillsDir();
export const VENDOR_SKILLS_DIR = resolveVendorSkillsDir();
export const PLUGINS_DIR = resolvePluginsDir();
export const PLUGINS_INSTALLED_DIR = resolvePluginsInstalledDir();
export const PLUGINS_CACHE_DIR = resolvePluginsCacheDir();
export const PLUGINS_CONFIG_DIR = resolvePluginsConfigDir();
export const USER_PERMISSIONS_DIR = resolveUserPermissionsDir();
export const USER_ATTACHMENTS_DIR = resolveAttachmentsDir();
export const ATTACHMENTS_DIR = resolveAttachmentsDir();
export const OUTPUT_DIR = resolveOutputDir();
export const TEMP_DIR = resolveTempDir();
export const SESSION_TEMP_DIRS_ROOT = join(TEMP_DIR, 'sessions');
export const DOWNLOADS_DIR = resolveDownloadsDir();
export const MEDIA_DIR = resolveMediaDir();
export const DOCS_DIR = resolveDocsDir();
export const KNOWLEDGE_BASE_DIR = resolveKnowledgeBaseDir();
export const PROJECT_CONFIG_PATH = resolveProjectConfigPath();
export const PROJECT_SETTINGS_PATH = resolveProjectSettingsPath();

// ─── 路径一致性验证 ────────────────────────

/**
 * 运行时路径一致性验证。
 * 在模块初始化阶段调用，检查关键路径是否与期望一致，避免硬编码路径导致的数据分散。
 *
 * 当前检查项：
 * - LIRI_HOME 环境变量是否已设置（未被意外覆盖）
 * - resolvePyappHome() 是否与 LIRI_HOME 一致
 * - SOUL.md 和 USER.md 是否位于正确位置
 *
 * 仅打印 warning 不抛异常——路径错误不应阻塞启动。
 */
export function validatePathConsistency(logger?: {
  warn: (msg: string) => void;
}): void {
  const log = logger ?? {
    warn: (msg: string) => pathsLogger.warn(`[路径验证] ${msg}`),
  };

  // 1. HOME 环境变量必须已设置（用户显式 override 也算"已确定"，见 P2-12）
  const homeKey = envKey('HOME');
  const liriHome = process.env[homeKey]?.trim();
  const override = getUserDataDirOverride();
  if (!liriHome && !override) {
    log.warn(`环境变量 ${homeKey} 未设置，路径解析将回退到默认值`);
    return;
  }

  // 2. 有 override 时，生效根 = override（此时与 LIRI_HOME 不一致是**预期**，
  //    不得误报"数据分散"）；否则应与 HOME 环境变量一致。
  const effectiveHome = resolvePyappHome();
  if (!override) {
    const resolvedHome = effectiveHome;
    if (resolvedHome !== resolve(liriHome!)) {
      log.warn(
        `resolvePyappHome() 返回 "${resolvedHome}" 与 ${homeKey}="${liriHome}" 不一致。` +
          '可能出现数据分散，请检查 setUserDataDirOverride() 调用栈'
      );
    }
  }

  // 3. SOUL.md / USER.md 应在**生效根**（override 优先）根目录
  const soulExpected = join(effectiveHome, 'SOUL.md');
  const userExpected = join(effectiveHome, 'USER.md');
  if (SOUL_PATH !== soulExpected) {
    log.warn(
      `SOUL_PATH="${SOUL_PATH}" 与预期路径 "${soulExpected}" 不一致。` +
        `SOUL.md 应位于生效数据根（${effectiveHome}）`
    );
  }
  if (USER_PROFILE_PATH !== userExpected) {
    log.warn(
      `USER_PROFILE_PATH="${USER_PROFILE_PATH}" 与预期路径 "${userExpected}" 不一致。` +
        `USER.md 应位于生效数据根（${effectiveHome}）`
    );
  }
}
