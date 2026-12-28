import {
  collectDiagnostics,
  exportDiagnosticsZip,
} from '../runtime/diagnostics.js';
/**
 * 维护类子命令的 argv 分发（C-5 生产入口补齐，2026-10-18）。
 *
 * 背景：`LaunchMode.CLI` 已在 D-229 删除（`entrypoints/cli.tsx` 为死代码），
 * `PromptHandler` 自此**没有生产入口**（仅测试直达）⇒ `liri prompt validate` 会被
 * 当作未知启动模式落入 REPL（连带启动 HTTP 服务与通道），维护命令实际不可用。
 *
 * 本模块只做两件事，不重建通用 CLI 框架：
 *   ① 从 argv 识别维护命令（**白名单**，避免把任意词当命令）；
 *   ② 调用既有单一实现（`PromptHandler`），返回显式退出码。
 *
 * 新增维护命令：在 `MAINTENANCE_COMMANDS` 登记 + `runMaintenanceCommand` 分支即可。
 */

export type MaintenanceCommandName = 'prompt' | 'pairing' | 'diagnostics';

export interface MaintenanceCommand {
  name: MaintenanceCommandName;
  /** 子命令（缺省为空串 —— 由 handler 打印帮助并以非零退出） */
  subcommand: string;
  /** 子命令之后的参数（已剔除启动器内部旗标） */
  args: string[];
}

/** 启动器内部旗标：不属于维护命令语义，识别时剔除 */
const INTERNAL_FLAGS = new Set(['--legacy-repl', '--no-legacy-repl']);

const MAINTENANCE_COMMANDS: readonly MaintenanceCommandName[] = [
  'prompt',
  'pairing',
  // T3/3.3（2026-12-14）：无头诊断包导出（不启动 HTTP / 不初始化会话）
  'diagnostics',
];

/** 版本查询旗标 / 子命令（快速路径，不进入 HTTP / REPL / 通道） */
const VERSION_FLAGS = new Set(['--version', '-v', 'version']);

/**
 * 是否为版本查询（`liri --version` / `-v` / `version`）；仅接受唯一 token，避免误吞其它启动参数。
 */
export function isVersionRequest(argv: readonly string[]): boolean {
  const tokens = argv.filter((arg) => !INTERNAL_FLAGS.has(arg));
  return tokens.length === 1 && VERSION_FLAGS.has(tokens[0] ?? '');
}

/**
 * 从 argv（已剔除 `--project-dir`）识别维护命令；非维护命令返回 `null`。
 */
export function parseMaintenanceCommand(
  argv: readonly string[]
): MaintenanceCommand | null {
  const tokens = argv.filter((arg) => !INTERNAL_FLAGS.has(arg));
  const name = tokens[0];
  if (!name || !(MAINTENANCE_COMMANDS as readonly string[]).includes(name)) {
    return null;
  }
  return {
    name: name as MaintenanceCommandName,
    subcommand: tokens[1] ?? '',
    args: tokens.slice(2),
  };
}

/**
 * 执行维护命令，返回**显式退出码**（0 成功 / 1 未识别子命令或业务失败）。
 * 动态导入 handler：避免把维护面拉进正常启动路径。
 */
export async function runMaintenanceCommand(
  command: MaintenanceCommand
): Promise<number> {
  if (command.name === 'diagnostics') {
    return runDiagnosticsCommand([command.subcommand, ...command.args]);
  }

  if (command.name === 'pairing') {
    const { createPairingHandler } = await import('./handlers/pairingHandler');
    const handler = createPairingHandler();
    const handled = await handler.handle(command.subcommand, command.args);
    if (!handled) {
      handler.showHelp();
      return 1;
    }
    return 0;
  }

  const { createPromptHandler } = await import('./handlers/promptHandler');
  const handler = createPromptHandler();
  const handled = await handler.handle(command.subcommand, command.args);
  if (!handled) {
    handler.showHelp();
    return 1;
  }
  return 0;
}

/**
 * `liri diagnostics [--zip]`（T3/3.3，2026-12-14）
 *
 * 与交互式 `/diagnose`（`cli/handlers/diagnoseHandler.ts`）的分工：
 * - `/diagnose` = REPL 内的网络/健康/会话检查（需已启动）；
 * - 本命令 = **无头**导出最小诊断包（不启动 HTTP、不初始化会话），供用户故障时一键取证。
 *
 * 用法：
 *   liri diagnostics        打印 9 字段 JSON 到 stdout
 *   liri diagnostics --zip  生成 `~/.pyapp/diagnostics/diag-<ISO>.zip` 并打印路径
 */
// 相对导入：`@modules/runtime/*` 被 module-registry/no-direct-module-import 拦截，
// 而诊断模块不是生命周期模块（无 ModuleRegistry 实例），只是一组纯函数。

/**
 * 执行诊断命令
 * @param tokens 子命令+参数（如 `['--zip']`）
 * @returns 进程退出码（0 成功 / 1 失败）
 */
export async function runDiagnosticsCommand(
  tokens: readonly string[]
): Promise<number> {
  if (tokens.includes('help') || tokens.includes('--help')) {
    showHelp();
    return 0;
  }

  try {
    if (tokens.includes('--zip')) {
      const zipPath = await exportDiagnosticsZip();
      // 只打印路径：便于脚本/用户复制，避免把 JSON 与路径混在一行
      console.log(zipPath);
      return 0;
    }

    const bundle = await collectDiagnostics();
    console.log(JSON.stringify(bundle, null, 2));
    return 0;
  } catch (error) {
    console.error(
      `诊断包生成失败：${error instanceof Error ? error.message : String(error)}`
    );
    return 1;
  }
}

function showHelp(): void {
  console.log('用法：');
  console.log('  liri diagnostics        打印诊断 JSON（9 字段）');
  console.log('  liri diagnostics --zip  导出诊断 zip 并打印路径');
  console.log('');
  console.log('诊断包仅含版本/运行时/迁移状态/最近错误/备份路径/功能开关；');
  console.log('不含会话正文、记忆内容、API key 或用户输入。');
}
