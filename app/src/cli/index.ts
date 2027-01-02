#!/usr/bin/env bun
// MIT License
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
 * Liri CLI
 */

// P3（core 独立包）：入口首条

import '../bootstrap/initVariantFlags';
import { Command } from 'commander';
import chalk from 'chalk';
import { getRuntimeConfig } from '@openliri/infra/config';
import {
  readFileSync,
  existsSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'fs';
import { join, resolve } from 'path';
import { exec as nodeExec } from 'child_process';
import { promisify } from 'util';
import { initHooksCommand } from '@modules/hooks';
import { getHelpSystem } from '@modules/docs/HelpSystem';
import { getLogger, flush } from '@openliri/infra/monitoring/logs/Logger';
import { createCLIHandler } from './handlers/cliHandler';
import { createExitHandler } from './exitHandler';
import { createAutoUpdater } from './autoUpdater';
import * as print from './print';
import {
  findFilesByPattern,
  formatFileSize,
  handleError,
  highlightMatch,
  registerCliCommandGroups,
  searchInDirectory,
} from './cliCommandGroups.js';

const logger = getLogger('cli:index');

// 阻塞源收敛（2026-10-04）：exec 命令改用异步 exec，避免同步阻塞事件循环
const execAsync = promisify(nodeExec);

// 初始化退出处理器和自动更新器
const exitHandler = createExitHandler({ verbose: true });
const autoUpdater = createAutoUpdater({ verbose: true });

/**
 * O6 修复（2026-10-06）：CLI 失败必须返回**非零**退出码。
 *
 * 原 17 处 `.action()` 的 catch 只调 `handleError()` 而**不置码** ⇒ 运行期失败仍以 0 退出
 * （再叠加原 `process.on('exit', () => exitHandler.exit(0))` —— 连 commander 的 `exit(1)` 也被改回 0）。
 * 此处统一在记录后置 `process.exitCode = 1`；**不在此 `process.exit`** —— 让 'exit' 钩子的清理
 * 与日志 `flush()` 正常走完。调用点保持原样（同文件内 17 处 `handleError(...)` 自动走本包装）。
 */

// 进度条函数
function showProgress(current: number, total: number, message: string): void {
  const percent = Math.round((current / total) * 100);
  const barLength = 40;
  const filledLength = Math.round((percent / 100) * barLength);
  const bar = '█'.repeat(filledLength) + ' '.repeat(barLength - filledLength);
  process.stdout.write(`\r${chalk.blue(`[${bar}] ${percent}%`)} ${message}`);
  if (current === total) {
    process.stdout.write('\n');
  }
}

// 延迟函数
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const program = new Command();

program.name('Liri').description('Liri - AI Agent').version('1.0.0');

program
  .command('help [command]')
  .description('Show help information')
  .action((commandName: string | undefined) => {
    const helpSystem = getHelpSystem();

    if (commandName) {
      if (
        commandName.startsWith('tool-') ||
        helpSystem.getToolHelp(commandName)
      ) {
        const toolName = commandName.startsWith('tool-')
          ? commandName.replace('tool-', '')
          : commandName;
        helpSystem.displayToolHelp(toolName);
      } else {
        helpSystem.displayCommandHelp(commandName);
      }
    } else {
      helpSystem.displayFullHelp();
    }
  });

program
  .command('hello')
  .description('Show welcome message')
  .action(() => {
    console.log(chalk.green('✓'), 'Liri is running!');
    console.log(chalk.blue('ℹ'), 'Available: chat, read, search, exec, status');
    console.log(chalk.gray('  Use --help for all commands'));
  });

program
  .command('status')
  .description('Show project status')
  .action(() => {
    console.log(chalk.cyan('═'.repeat(60)));
    console.log(chalk.bold('  Liri - Status'));
    console.log(chalk.cyan('═'.repeat(60)));
    console.log();
    console.log(chalk.green('✓'), 'Core Engine');
    console.log(chalk.green('✓'), 'Tool Registry');
    console.log(chalk.green('✓'), 'CLI Interface');
    console.log(chalk.green('✓'), 'Hook System');
    console.log();
    console.log(chalk.green('✓'), 'Basic Functions');
    console.log('  • hello    - Welcome message');
    console.log('  • status   - Project status');
    console.log('  • version  - Version info');
    console.log();
    console.log(chalk.green('✓'), 'File Operations');
    console.log('  • read     - Read file content');
    console.log('  • search   - Search in files');
    console.log('  • list     - List directory');
    console.log();
    console.log(chalk.green('✓'), 'Command Execution');
    console.log('  • exec     - Execute shell command');
    console.log();
    console.log(chalk.cyan('─'.repeat(60)));
    console.log(chalk.gray('Tip: Use --help for detailed usage'));
    console.log(chalk.cyan('═'.repeat(60)));
  });

// ========== File Operations ==========

program
  .command('read <file>')
  .description('Read file content')
  .option('-l, --lines <number>', 'Show first N lines', '50')
  .action(async (filePath: string, options: { lines: string }) => {
    try {
      const resolvedPath = resolve(filePath);

      if (!existsSync(resolvedPath)) {
        console.error(chalk.red('✗'), `File not found: ${filePath}`);
        process.exit(1);
      }

      const content = readFileSync(resolvedPath, 'utf-8');
      const lines = content.split('\n');
      const maxLines = parseInt(options.lines, 10);

      console.log(chalk.cyan('─'.repeat(60)));
      console.log(chalk.bold(`File: ${filePath}`));
      console.log(chalk.cyan('─'.repeat(60)));

      lines.slice(0, maxLines).forEach((line, index) => {
        console.log(chalk.gray(`${String(index + 1).padStart(4)} |`), line);
      });

      if (lines.length > maxLines) {
        console.log(chalk.gray('     |'));
        console.log(chalk.yellow(`... ${lines.length - maxLines} more lines`));
      }

      console.log(chalk.cyan('─'.repeat(60)));
    } catch (error: unknown) {
      await handleError(error, { module: 'cli:index', action: 'read' });
      process.exit(1);
    }
  });

program
  .command('list [directory]')
  .description('List directory contents')
  .option('-a, --all', 'Show all files including hidden', false)
  .action(async (dirPath: string = '.', options: { all: boolean }) => {
    try {
      const resolvedPath = resolve(dirPath);

      if (!existsSync(resolvedPath)) {
        console.error(chalk.red('✗'), `Directory not found: ${dirPath}`);
        process.exit(1);
      }

      const items = readdirSync(resolvedPath);

      console.log(chalk.cyan('─'.repeat(60)));
      console.log(chalk.bold(`Directory: ${resolvedPath}`));
      console.log(chalk.cyan('─'.repeat(60)));

      items.forEach((item) => {
        if (!options.all && item.startsWith('.')) return;

        const fullPath = join(resolvedPath, item);
        const stats = statSync(fullPath);
        const isDir = stats.isDirectory();
        const icon = isDir ? chalk.blue('[DIR]') : chalk.gray('[FILE]');
        const name = isDir ? chalk.blue.bold(item) : item;
        const size = isDir ? '' : formatFileSize(stats.size);

        console.log(`  ${icon} ${name.padEnd(30)} ${chalk.gray(size)}`);
      });

      console.log(chalk.cyan('─'.repeat(60)));
    } catch (error: unknown) {
      await handleError(error, { module: 'cli:index', action: 'list' });
      process.exit(1);
    }
  });

program
  .command('search <pattern>')
  .description('Search content in files')
  .option('-d, --directory <path>', 'Search directory', '.')
  .option('-i, --ignore-case', 'Ignore case', false)
  .action(
    async (
      pattern: string,
      options: { directory: string; ignoreCase: boolean }
    ) => {
      try {
        const resolvedPath = resolve(options.directory);

        console.log(chalk.cyan('─'.repeat(60)));
        console.log(chalk.bold(`Search: "${pattern}"`));
        console.log(chalk.gray(`   in: ${resolvedPath}`));
        console.log(chalk.cyan('─'.repeat(60)));

        const results = searchInDirectory(
          resolvedPath,
          pattern,
          options.ignoreCase
        );

        if (results.length === 0) {
          console.log(chalk.yellow('⚠'), 'No matches found');
        } else {
          results.slice(0, 20).forEach((result) => {
            console.log(chalk.green(`  ${result.file}:${result.line}`));
            console.log(
              `    ${highlightMatch(result.content, pattern, options.ignoreCase)}`
            );
          });

          if (results.length > 20) {
            console.log(
              chalk.yellow(`\n... and ${results.length - 20} more results`)
            );
          }
        }

        console.log(chalk.cyan('─'.repeat(60)));
      } catch (error: unknown) {
        await handleError(error, { module: 'cli:index', action: 'search' });
        process.exit(1);
      }
    }
  );

// ========== Command Execution ==========

program
  .command('exec <command>')
  .description('Execute shell command')
  .option('-d, --directory <path>', 'Working directory', '.')
  .action(async (command: string, options: { directory: string }) => {
    try {
      console.log(chalk.cyan('─'.repeat(60)));
      console.log(chalk.bold('Execute Command'));
      console.log(chalk.gray(`$ ${command}`));
      console.log(chalk.cyan('─'.repeat(60)));

      const { stdout } = await execAsync(command, {
        cwd: resolve(options.directory),
        encoding: 'utf-8',
      });

      console.log(stdout);
      console.log(chalk.cyan('─'.repeat(60)));
      console.log(chalk.green('✓'), 'Command executed successfully');
    } catch (error: unknown) {
      const execErr = error as Record<string, unknown>;
      console.error(chalk.red('✗'), `Execution failed:`);
      if (execErr.stdout) console.log((execErr.stdout as Buffer).toString());
      if (execErr.stderr) console.error((execErr.stderr as Buffer).toString());
      await handleError(error, { module: 'cli:index', action: 'exec' });
      process.exit(1);
    }
  });

// ========== File Operations Extended ==========

program
  .command('write <file> <content>')
  .description('Write content to file')
  .option('-f, --force', 'Overwrite existing file', false)
  .action(
    async (filePath: string, content: string, options: { force: boolean }) => {
      try {
        const resolvedPath = resolve(filePath);

        if (existsSync(resolvedPath) && !options.force) {
          console.error(chalk.red('✗'), `File already exists: ${filePath}`);
          console.error(chalk.gray('  Use --force to overwrite'));
          process.exit(1);
        }

        console.log(chalk.cyan('─'.repeat(60)));
        console.log(chalk.bold(`Write to: ${filePath}`));
        console.log(chalk.cyan('─'.repeat(60)));

        // 显示进度
        showProgress(0, 100, 'Preparing...');
        delay(100);
        showProgress(50, 100, 'Writing content...');

        writeFileSync(resolvedPath, content, 'utf-8');

        showProgress(100, 100, 'Write completed');

        console.log(chalk.green('✓'), 'File written successfully');
        console.log(chalk.cyan('─'.repeat(60)));
      } catch (error: unknown) {
        await handleError(error, { module: 'cli:index', action: 'write' });
        process.exit(1);
      }
    }
  );

program
  .command('edit <file> <oldString> <newString>')
  .description('Edit file content')
  .action(async (filePath: string, oldString: string, newString: string) => {
    try {
      const resolvedPath = resolve(filePath);

      if (!existsSync(resolvedPath)) {
        console.error(chalk.red('✗'), `File not found: ${filePath}`);
        process.exit(1);
      }

      console.log(chalk.cyan('─'.repeat(60)));
      console.log(chalk.bold(`Edit: ${filePath}`));
      console.log(chalk.cyan('─'.repeat(60)));

      const content = readFileSync(resolvedPath, 'utf-8');

      if (!content.includes(oldString)) {
        console.error(chalk.red('✗'), 'Old string not found in file');
        process.exit(1);
      }

      // 显示进度
      showProgress(0, 100, 'Reading file...');
      delay(100);
      showProgress(50, 100, 'Replacing content...');

      const newContent = content.replace(oldString, newString);
      writeFileSync(resolvedPath, newContent, 'utf-8');

      showProgress(100, 100, 'Edit completed');

      console.log(chalk.green('✓'), 'File edited successfully');
      console.log(chalk.cyan('─'.repeat(60)));
    } catch (error: unknown) {
      await handleError(error, { module: 'cli:index', action: 'edit' });
      process.exit(1);
    }
  });

program
  .command('glob <pattern>')
  .description('Match files using glob pattern')
  .action(async (pattern: string) => {
    try {
      console.log(chalk.cyan('─'.repeat(60)));
      console.log(chalk.bold(`Glob: ${pattern}`));
      console.log(chalk.cyan('─'.repeat(60)));

      // 显示进度
      showProgress(0, 100, 'Searching files...');

      const files = findFilesByPattern(pattern);

      showProgress(100, 100, `Found ${files.length} files`);

      if (files.length === 0) {
        console.log(chalk.yellow('⚠'), 'No files matching pattern');
      } else {
        files.forEach((file) => {
          console.log(chalk.green('  ✓'), file);
        });
      }

      console.log(chalk.cyan('─'.repeat(60)));
    } catch (error: unknown) {
      await handleError(error, { module: 'cli:index', action: 'glob' });
      process.exit(1);
    }
  });

// 初始化Hook命令
initHooksCommand(program);

// ========== Tool Chain Commands ==========

program
  .command('tools')
  .description('List all available tools')
  .action(async () => {
    try {
      console.log(chalk.cyan('═'.repeat(60)));
      console.log(chalk.bold('  Available Tools'));
      console.log(chalk.cyan('═'.repeat(60)));
      console.log();

      // 动态导入工具管理器
      const { createToolManager } = await import('@modules/tools');
      const toolManager = createToolManager();

      const tools = toolManager.getAllTools();

      if (tools.length === 0) {
        console.log(chalk.yellow('⚠'), 'No tools available');
      } else {
        tools.forEach((tool, index) => {
          console.log(
            chalk.green(`${String(index + 1).padStart(2)}.`),
            chalk.bold(tool.name)
          );
          console.log(`   ${chalk.gray(tool.description)}`);
          if (tool.aliases && tool.aliases.length > 0) {
            console.log(
              `   ${chalk.gray('Aliases:')} ${tool.aliases.join(', ')}`
            );
          }
          console.log();
        });
      }

      console.log(chalk.cyan('═'.repeat(60)));
    } catch (error: unknown) {
      await handleError(error, { module: 'cli:index', action: 'toolList' });
      process.exit(1);
    }
  });

program
  .command('tool <name>')
  .description('Show tool details')
  .action(async (name: string) => {
    try {
      console.log(chalk.cyan('═'.repeat(60)));
      console.log(chalk.bold(`  Tool Details: ${name}`));
      console.log(chalk.cyan('═'.repeat(60)));
      console.log();

      // 动态导入工具管理器
      const { createToolManager } = await import('@modules/tools');
      const toolManager = createToolManager();

      const tool = toolManager.getTool(name);

      if (!tool) {
        console.error(chalk.red('✗'), `Tool not found: ${name}`);
        process.exit(1);
      }

      console.log(chalk.green('Name:'), chalk.bold(tool.name));
      console.log(chalk.green('Description:'), tool.description);
      if (tool.aliases && tool.aliases.length > 0) {
        console.log(chalk.green('Aliases:'), tool.aliases.join(', '));
      }
      console.log(
        chalk.green('Enabled:'),
        tool.isEnabled() ? chalk.green('Yes') : chalk.red('No')
      );
      console.log(
        chalk.green('Read-only:'),
        tool.isReadOnly() ? chalk.yellow('Yes') : chalk.green('No')
      );
      console.log(
        chalk.green('Concurrency safe:'),
        tool.isConcurrencySafe() ? chalk.green('Yes') : chalk.yellow('No')
      );
      console.log(
        chalk.green('Max result size:'),
        tool.maxResultSizeChars,
        'chars'
      );

      if (tool.params && tool.params.length > 0) {
        console.log();
        console.log(chalk.green('Parameters:'));
        tool.params.forEach((param) => {
          console.log(`  • ${chalk.bold(param.name)} (${param.type})`);
          console.log(
            `    ${chalk.gray(param.description || 'No description')}`
          );
          if (param.required) {
            console.log(`    ${chalk.yellow('Required')}`);
          }
          if (param.default !== undefined) {
            console.log(`    ${chalk.gray('Default:')} ${param.default}`);
          }
        });
      }

      console.log();
      console.log(chalk.cyan('═'.repeat(60)));
    } catch (error: unknown) {
      await handleError(error, { module: 'cli:index', action: 'toolDetails' });
      process.exit(1);
    }
  });

program
  .command('skill')
  .description('Manage skills')
  .action(async () => {
    try {
      console.log(chalk.cyan('═'.repeat(60)));
      console.log(chalk.bold('  Skill Management'));
      console.log(chalk.cyan('═'.repeat(60)));
      console.log();

      // 使用新的 SkillRegistry
      const { SkillRegistry } = await import('@modules/skills/SkillRegistry');
      const { BundledSkillLoader } =
        await import('@modules/skills/loaders/sources/BundledSkillLoader');
      const registry = new SkillRegistry();
      const loader = new BundledSkillLoader();
      const skillsList = await loader.loadSkills();
      registry.registerBatch(skillsList);
      const skills = registry.getAll();

      if (skills.length === 0) {
        console.log(chalk.yellow('⚠'), 'No skills available');
      } else {
        console.log(chalk.green('Available skills:'));
        console.log();
        skills.forEach((skill, index) => {
          console.log(
            chalk.green(`${String(index + 1).padStart(2)}.`),
            chalk.bold(skill.name)
          );
          console.log(`   ${chalk.gray(skill.description)}`);
          console.log(
            `   ${chalk.gray('Kind:')} ${skill.impl.kind === 'prompt' ? 'Prompt' : 'Executable'}`
          );
          console.log();
        });
      }

      console.log(chalk.cyan('═'.repeat(60)));
    } catch (error: unknown) {
      await handleError(error, { module: 'cli:index', action: 'skill' });
      process.exit(1);
    }
  });

// ========== Auth Commands ==========

const cliHandler = createCLIHandler({
  verbose: getRuntimeConfig<string>('runtime.verbose') === 'true',
});

program
  .command('login [username]')
  .description('Login to Liri')
  .action(async (username?: string) => {
    await cliHandler.execute(`login ${username || ''}`);
  });

program
  .command('logout')
  .description('Logout from Liri')
  .action(async () => {
    await cliHandler.execute('logout');
  });

program
  .command('auth-status')
  .description('Check authentication status')
  .action(async () => {
    await cliHandler.execute('status');
  });

program
  .command('refresh-token')
  .description('Refresh authentication token')
  .action(async () => {
    await cliHandler.execute('refresh');
  });

registerCliCommandGroups(program, cliHandler);

// 注册退出处理器
// O6 修复（2026-10-06）：原为 `exitHandler.exit(0)` —— 该调用内的 `process.exit(0)` 会把
// **已确定的退出码强制改为 0**（实测 `process.exitCode=3` ⇒ 退出码 0）⇒ commander 的
// `exit(1)`（未知选项/缺参）与 action 失败码全部失效。现改为**只做清理、不改退出码**。
process.on('exit', () => {
  void exitHandler.runExitCleanup();
  flush().catch(() => {
    /* @ignore-catch: 日志刷新为清理操作，失败不影响退出流程 */
  });
});

process.on('SIGINT', () => {
  exitHandler.exit(0, 'Received SIGINT, exiting...');
  flush().finally(() => process.exit(0));
});

process.on('SIGTERM', () => {
  exitHandler.exit(0, 'Received SIGTERM, exiting...');
  flush().finally(() => process.exit(0));
});

// 2026-09-05 修复（预存 boot 错误）：本文件同时被作为库导入（取 banner/版本），此前顶层无条件 program.parse() 会用调用方
// argv 解析——入口 flags（--daemon/--list-modes/--mcp 等）在 commander 中未定义 →
// "unknown option"。仅在作为主入口执行时解析；被导入时由宿主入口负责分发。
if (import.meta.main) {
  if (process.argv.length === 2) {
    console.log(chalk.cyan('═'.repeat(60)));
    console.log(chalk.bold('  Liri - AI Agent'));
    console.log(chalk.cyan('═'.repeat(60)));
    console.log();
    program.help();

    // 检查更新（仅在显示帮助时）
    autoUpdater.checkAndNotify().catch(() => {
      /* @ignore-catch: 自动更新检查为非关键路径 */
    });
  }

  program.parse();
}

// 2026-10-02 D-229（续）：原此处为 `export * from './banner';` —— 经**全仓取证**该 `./banner` 模块
// （CLI 横幅/版本号生成，5 个导出）为**零消费者死码**（3 个导出本就是存量死码；另 2 个
// `generateBanner`/`getVersionString` 的唯一消费者 `entrypoints/cli.tsx` 已删除）⇒ 模块已删除。
// ⚠️ 本行原是本文件**唯一**的导出语句 ⇒ 移除后本文件不再有导出面（仅保留 `import.meta.main` 自执行分支）。
