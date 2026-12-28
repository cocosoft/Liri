/**
 * CLI 命令注册与搜索辅助（P2 切片 40 / issue #1788 自 cli/index.ts 抽出）
 */
import { Command } from 'commander';
import chalk from 'chalk';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, resolve } from 'path';
import { getToolGuideSystem } from '@modules/docs/ToolGuide';
import { getPluginDevGuideSystem } from '@modules/docs/PluginDevGuide';
import { getApiDocSystem } from '@modules/docs/ApiDocs';
import { getPerformanceAnalyzer } from '@openliri/infra/monitoring/performance';
import { handleError as recordError } from '@openliri/infra/error';
import { getThemeManager } from '@openliri/infra/system/theme';
import { registerSkillsCommands } from '@modules/skills';
import { UpdateHandler } from './update';
import * as print from './print';
import type { CommandImplementation, CommandContext } from '@modules/commands';

export interface CliCommandExecutor {
  execute(command: string): Promise<unknown>;
}

export const handleError: typeof recordError = async (error, options) => {
  const result = await recordError(error, options);
  process.exitCode = 1;
  return result;
};

export function registerCliCommandGroups(
  program: Command,
  cliHandler: CliCommandExecutor
): void {
  // ========== Agent Commands ==========

  // 2026-09-05 修复（预存 boot 错误）：commander 不支持 `.command('agent xxx')` 多词命令——
  // 每条都被注册为顶层 'agent'，从第二条起抛 "cannot add command 'agent'"。改为父命令 +
  // 子命令嵌套注册（用户输入不变：agent list / agent start <name> ...）。
  const agentCommand = program.command('agent').description('Agent commands');

  agentCommand
    .command('list')
    .description('List all agents')
    .action(async () => {
      await cliHandler.execute('agents list');
    });

  agentCommand
    .command('start <name>')
    .description('Start an agent')
    .action(async (name: string) => {
      await cliHandler.execute(`agents start ${name}`);
    });

  agentCommand
    .command('stop <name>')
    .description('Stop an agent')
    .action(async (name: string) => {
      await cliHandler.execute(`agents stop ${name}`);
    });

  agentCommand
    .command('restart <name>')
    .description('Restart an agent')
    .action(async (name: string) => {
      await cliHandler.execute(`agents restart ${name}`);
    });

  agentCommand
    .command('create <name> [type]')
    .description('Create a new agent')
    .action(async (name: string, type?: string) => {
      await cliHandler.execute(`agents create ${name} ${type || ''}`);
    });

  // ========== MCP Commands ==========

  // 2026-09-05 修复（预存 boot 错误）：与 agent 块同型——`.command('mcp xxx')` 多词命令
  // 重复注册顶层 'mcp'。改为父命令承载裸 `mcp` 展示 + 子命令 list/connect/disconnect。
  const mcpCommand = program
    .command('mcp')
    .description('Manage MCP connections')
    .action(async () => {
      try {
        console.log(chalk.cyan('═'.repeat(60)));
        console.log(chalk.bold('  MCP Management'));
        console.log(chalk.cyan('═'.repeat(60)));
        console.log();

        console.log(chalk.green('MCP (Model Context Protocol)'));
        console.log(chalk.gray('Connect to external tools and services'));
        console.log();
        console.log(chalk.yellow('Available actions:'));
        console.log('  • list   - List available MCP servers');
        console.log('  • connect - Connect to an MCP server');
        console.log('  • disconnect - Disconnect from an MCP server');
        console.log();

        console.log(chalk.cyan('═'.repeat(60)));
      } catch (error: unknown) {
        await handleError(error, { module: 'cli:index', action: 'mcp' });
        process.exit(1);
      }
    });

  mcpCommand
    .command('list')
    .description('List all MCP servers')
    .action(async () => {
      await cliHandler.execute('mcp list');
    });

  mcpCommand
    .command('connect <name> [url]')
    .description('Connect to an MCP server')
    .action(async (name: string, url?: string) => {
      await cliHandler.execute(`mcp connect ${name} ${url || ''}`);
    });

  mcpCommand
    .command('disconnect <name>')
    .description('Disconnect from an MCP server')
    .action(async (name: string) => {
      await cliHandler.execute(`mcp disconnect ${name}`);
    });

  program
    .command('lsp')
    .description('Manage LSP services')
    .action(async () => {
      try {
        console.log(chalk.cyan('═'.repeat(60)));
        console.log(chalk.bold('  LSP Management'));
        console.log(chalk.cyan('═'.repeat(60)));
        console.log();

        console.log(chalk.green('LSP (Language Server Protocol)'));
        console.log(chalk.gray('Code intelligence and language services'));
        console.log();
        console.log(chalk.yellow('Available features:'));
        console.log('  • code completion');
        console.log('  • go to definition');
        console.log('  • find references');
        console.log('  • diagnostics');
        console.log();

        console.log(chalk.cyan('═'.repeat(60)));
      } catch (error: unknown) {
        await handleError(error, { module: 'cli:index', action: 'lsp' });
        process.exit(1);
      }
    });

  program
    .command('tool-guide [toolName]')
    .description('Show tool usage guide')
    .action((toolName: string | undefined) => {
      const guideSystem = getToolGuideSystem();

      if (toolName) {
        guideSystem.displayToolGuide(toolName);
      } else {
        guideSystem.displayToolList();
      }
    });

  program
    .command('plugin-guide')
    .description('Show plugin development guide')
    .action(() => {
      const guideSystem = getPluginDevGuideSystem();
      guideSystem.displayDevGuide();
    });

  program
    .command('plugin-template [templateName]')
    .description('Show plugin template')
    .action((templateName: string | undefined) => {
      const guideSystem = getPluginDevGuideSystem();

      if (templateName) {
        guideSystem.displayTemplate(templateName);
      } else {
        guideSystem.displayQuickRef();
      }
    });

  program
    .command('api-doc [apiName]')
    .description('Show API documentation')
    .action((apiName: string | undefined) => {
      const docSystem = getApiDocSystem();

      if (apiName) {
        docSystem.displayApiDoc(apiName);
      } else {
        docSystem.displayApiList();
      }
    });

  program
    .command('performance [action]')
    .description('Manage performance analysis')
    .action((action: string | undefined) => {
      const analyzer = getPerformanceAnalyzer();

      if (action === 'report') {
        const report = analyzer.generateReport();
        analyzer.displayReport(report);
      } else if (action === 'snapshot') {
        const snapshot = analyzer.getSnapshot();
        console.log(chalk.green('Performance Snapshot:'));
        console.log(`  Active Operations: ${snapshot.activeOperations}`);
        console.log(`  Completed Operations: ${snapshot.completedOperations}`);
        console.log(
          `  Average Duration: ${Math.round(snapshot.averageDuration)}ms`
        );
        console.log(
          `  Memory RSS: ${Math.round(snapshot.memory.rss / 1024 / 1024)}MB`
        );
        console.log(
          `  Memory Heap: ${Math.round(snapshot.memory.heapUsed / 1024 / 1024)}MB`
        );
      } else if (action === 'clear') {
        analyzer.clearHistory();
        console.log(chalk.green('Performance history cleared'));
      } else {
        console.log(chalk.cyan('═'.repeat(60)));
        console.log(chalk.bold('  Performance Commands'));
        console.log(chalk.cyan('═'.repeat(60)));
        console.log();
        console.log('  performance report    - Generate performance report');
        console.log(
          '  performance snapshot - Get current performance snapshot'
        );
        console.log('  performance clear    - Clear performance history');
        console.log();
        console.log(
          chalk.gray(
            'Tracking ' +
              analyzer.getActiveOperationCount() +
              ' active operations'
          )
        );
        console.log(
          chalk.gray(
            'Total completed: ' + analyzer.getCompletedOperationCount()
          )
        );
        console.log(chalk.cyan('═'.repeat(60)));
      }
    });

  program
    .command('theme [action] [themeName]')
    .description('Manage themes')
    .action((action: string | undefined, themeName: string | undefined) => {
      const themeManager = getThemeManager();

      if (action === 'list') {
        themeManager.displayThemes();
      } else if (action === 'set' && themeName) {
        if (themeManager.setTheme(themeName)) {
          console.log(chalk.green(`Theme set to: ${themeName}`));
        } else {
          console.log(chalk.red(`Failed to set theme: ${themeName}`));
        }
      } else if (action === 'info') {
        themeManager.displayCurrentTheme();
      } else if (action === 'toggle') {
        themeManager.toggleTheme();
        console.log(
          chalk.green(
            `Theme toggled to: ${themeManager.getCurrentTheme().name}`
          )
        );
      } else {
        console.log(chalk.cyan('═'.repeat(60)));
        console.log(chalk.bold('  Theme Commands'));
        console.log(chalk.cyan('═'.repeat(60)));
        console.log();
        console.log('  theme list            - List all available themes');
        console.log('  theme set <name>      - Set theme by name');
        console.log('  theme info            - Show current theme details');
        console.log('  theme toggle          - Toggle between themes');
        console.log();
        console.log(
          chalk.gray(
            'Available themes: light, dark, monokai, solarized, dracula'
          )
        );
        console.log(chalk.cyan('═'.repeat(60)));
      }
    });

  // ========== Skills Commands (Commander) ==========

  registerSkillsCommands(program);

  // ========== Update Commands ==========

  const updateHandler = new UpdateHandler({ verbose: false });

  const updateCommand = program
    .command('update')
    .description('Check for updates and manage application updates')
    .option('-c, --check', 'Check for updates')
    .option('-i, --install', 'Install available updates')
    .option('-f, --force', 'Force update even if no updates available')
    .action(
      async (options: {
        check?: boolean;
        install?: boolean;
        force?: boolean;
      }) => {
        if (options.install || options.force) {
          await updateHandler.handleInstall(options.force ? ['--force'] : []);
        } else {
          await updateHandler.handleCheck();
        }
      }
    );

  // 2026-09-05 修复（预存 boot 错误）：同 agent/mcp——多词命令重复注册顶层 'update'。
  // 挂为父命令 update 的子命令（update check / update install），原裸命令 flags 保留。
  updateCommand
    .command('check')
    .description('Check for available updates')
    .action(async () => {
      await updateHandler.handleCheck();
    });

  updateCommand
    .command('install')
    .description('Install the latest update')
    .option('-f, --force', 'Force installation')
    .action(async (options: { force?: boolean }) => {
      await updateHandler.handleInstall(options.force ? ['--force'] : []);
    });

  // ========== Docs Commands ==========

  program
    .command('docs [topic]')
    .description('View documentation')
    .option('-s, --search <query>', 'Search documentation')
    .option('-l, --list', 'List all documentation sections')
    .action(
      async (
        topic: string | undefined,
        options: { search?: string; list?: boolean }
      ) => {
        try {
          const { docsCommand } =
            await import('../commands/builtin/command-registry.js');

          if (options.search) {
            const result = await docsCommand.load!().then((m) =>
              (m as CommandImplementation).execute!(
                `search ${options.search}`,
                {} as CommandContext
              )
            );
            console.log(result.message);
          } else if (options.list) {
            const result = await docsCommand.load!().then((m) =>
              (m as CommandImplementation).execute!(
                'list',
                {} as CommandContext
              )
            );
            console.log(result.message);
          } else if (topic) {
            const result = await docsCommand.load!().then((m) =>
              (m as CommandImplementation).execute!(topic, {} as CommandContext)
            );
            console.log(result.message);
          } else {
            const result = await docsCommand.load!().then((m) =>
              (m as CommandImplementation).execute!('', {} as CommandContext)
            );
            console.log(result.message);
          }
        } catch (error: unknown) {
          await handleError(error, { module: 'cli:index', action: 'docs' });
        }
      }
    );

  // ========== Uninstall Commands ==========

  program
    .command('uninstall <type> [name]')
    .description('Uninstall plugins, skills, tools, themes, or agents')
    .option('--confirm', 'Confirm uninstallation')
    .option('--force', 'Force uninstallation')
    .action(
      async (
        type: string,
        name: string | undefined,
        options: { confirm?: boolean; force?: boolean }
      ) => {
        try {
          const fullArgs = name
            ? `${type} ${name}${options.force ? ' --force' : options.confirm ? ' --confirm' : ''}`
            : type;

          const { uninstallCommand } =
            await import('../commands/builtin/command-registry.js');
          const result = await uninstallCommand.load!().then((m) =>
            (m as CommandImplementation).execute!(
              fullArgs,
              {} as CommandContext
            )
          );
          console.log(result.message);
        } catch (error: unknown) {
          await handleError(error, {
            module: 'cli:index',
            action: 'uninstall',
          });
        }
      }
    );

  // ========== Onboard Commands ==========

  program
    .command('onboard [action]')
    .description('Application onboarding wizard and quick start guide')
    .action(async (action: string | undefined) => {
      try {
        const { onboardCommand } =
          await import('../commands/builtin/command-registry.js');

        const args = action || '';
        const result = await onboardCommand.load!().then((m) =>
          (m as CommandImplementation).execute!(args, {} as CommandContext)
        );
        console.log(result.message);
      } catch (error: unknown) {
        await handleError(error, { module: 'cli:index', action: 'onboard' });
      }
    });

  // ========== Health Commands ==========

  program
    .command('health [action]')
    .description('System health check and diagnostics')
    .option('--quick', 'Quick health check')
    .action(
      async (action: string | undefined, options: { quick?: boolean }) => {
        try {
          const { healthCommand } =
            await import('../commands/builtin/command-registry.js');

          const args = options.quick ? 'quick' : action || '';
          const result = await healthCommand.load!().then((m) =>
            (m as CommandImplementation).execute!(args, {} as CommandContext)
          );
          console.log(result.message);
        } catch (error: unknown) {
          await handleError(error, { module: 'cli:index', action: 'health' });
        }
      }
    );

  // ========== Tasks Commands ==========

  program
    .command('tasks [action...]')
    .description('Task management (list, add, complete, delete, stats)')
    .action(async (action: string[] | undefined) => {
      try {
        const { tasksCommand } =
          await import('../commands/builtin/command-registry.js');

        const args = action ? action.join(' ') : '';
        const result = await tasksCommand.load!().then((m) =>
          (m as CommandImplementation).execute!(args, {} as CommandContext)
        );
        console.log(result.message);
      } catch (error: unknown) {
        await handleError(error, { module: 'cli:index', action: 'tasks' });
      }
    });
}

// ========== Helper Functions ==========

export function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

export interface SearchResult {
  file: string;
  line: number;
  content: string;
}

export function searchInDirectory(
  dir: string,
  pattern: string,
  ignoreCase: boolean
): SearchResult[] {
  const results: SearchResult[] = [];
  const flags = ignoreCase ? 'i' : '';
  const regex = new RegExp(pattern, flags);

  function searchFile(filePath: string) {
    try {
      const content = readFileSync(filePath, 'utf-8');
      const lines = content.split('\n');

      lines.forEach((line, index) => {
        if (regex.test(line)) {
          results.push({
            file: filePath,
            line: index + 1,
            content: line.trim(),
          });
        }
      });
    } catch (err) {
      /* @ignore-catch: 跳过不可读文件 */
    }
  }

  function traverse(currentDir: string) {
    try {
      const items = readdirSync(currentDir);

      for (const item of items) {
        if (item.startsWith('.') || item === 'node_modules') continue;

        const fullPath = join(currentDir, item);
        const stats = statSync(fullPath);

        if (stats.isDirectory()) {
          traverse(fullPath);
        } else if (stats.isFile() && stats.size < 1024 * 1024) {
          searchFile(fullPath);
        }
      }
    } catch (err) {
      /* @ignore-catch: 跳过不可访问目录 */
    }
  }

  traverse(dir);
  return results;
}

export function highlightMatch(
  content: string,
  pattern: string,
  ignoreCase: boolean
): string {
  const flags = ignoreCase ? 'gi' : 'g';
  const regex = new RegExp(`(${pattern})`, flags);
  return content.replace(regex, chalk.yellow('$1'));
}

export function findFilesByPattern(pattern: string): string[] {
  const files: string[] = [];
  const basePath = pattern.includes('*') ? pattern.split('*')[0] : '.';
  const resolvedBasePath = resolve(basePath || '.');

  function traverse(currentPath: string) {
    try {
      const items = readdirSync(currentPath);

      for (const item of items) {
        if (item.startsWith('.') || item === 'node_modules') continue;

        const fullPath = join(currentPath, item);
        const stats = statSync(fullPath);

        if (stats.isDirectory()) {
          traverse(fullPath);
        } else if (stats.isFile()) {
          // 简单的模式匹配
          if (pattern.includes('*')) {
            const regexPattern = pattern.replace(/\*/g, '.*');
            const regex = new RegExp(regexPattern);
            if (regex.test(fullPath)) {
              files.push(fullPath);
            }
          } else if (fullPath === resolve(pattern)) {
            files.push(fullPath);
          }
        }
      }
    } catch (err) {
      /* @ignore-catch: 跳过不可访问目录 */
    }
  }

  traverse(resolvedBasePath);
  return files;
}
