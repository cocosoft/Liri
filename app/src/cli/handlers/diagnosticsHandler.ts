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
import {
  collectDiagnostics,
  exportDiagnosticsZip,
} from '../../runtime/diagnostics.js';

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
