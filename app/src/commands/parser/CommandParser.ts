//
/**
 * 命令解析器
 * 使用Commander.js实现命令解析和子命令系统
 */
import { Command as CommanderCommand, Option } from 'commander';
import type { CommandContext, CommandResult } from '@modules/commands';
import { getCommandManager } from '@modules/commands';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('CommandParser');

/**
 * 命令解析器类
 */
export class CommandParser {
  /**
   * Commander.js实例
   */
  private program: CommanderCommand;

  /**
   * 命令管理器（懒加载，避免循环依赖）
   */
  private get commandManager() {
    return getCommandManager();
  }

  /**
   * 构造函数
   */
  constructor() {
    this.program = this.createProgram();
  }

  /**
   * 创建干净 Commander 程序实例（保留全局元信息）
   */
  private createProgram(): CommanderCommand {
    return new CommanderCommand()
      .name('Liri')
      .description('基于TypeScript + Rust架构的AI Agent项目')
      .version('1.0.0');
  }

  /**
   * 清空已注册命令（重建 program）
   */
  clearCommands(): void {
    this.program = this.createProgram();
  }

  /**
   * 将命令选项声明注册到 Commander（顶层命令与子命令共用）
   */
  /**
   * 按 CommandOption 契约推导 Commander flags（#1909）。
   *
   * 显式 `flags` 原样使用；否则由 `name`/`shortName`/`type` 生成合法声明，避免
   * `new Option(undefined, …)` 在 Commander 内部抛裸 TypeError。无可用名称时返回 null
   * 由调用方记录告警并跳过。
   */
  private resolveOptionFlags(option: any): string | null {
    const explicit =
      typeof option?.flags === 'string' ? option.flags.trim() : '';
    if (explicit) return explicit;
    const rawName = typeof option?.name === 'string' ? option.name.trim() : '';
    const name = rawName.replace(/^-+/, '');
    if (!name) return null;
    const rawShort =
      typeof option?.shortName === 'string' ? option.shortName.trim() : '';
    const short = rawShort.replace(/^-+/, '');
    const defaultValue =
      option.defaultValue !== undefined ? option.defaultValue : option.default;
    const type =
      option.type ??
      (typeof defaultValue === 'boolean'
        ? 'boolean'
        : typeof defaultValue === 'number'
          ? 'number'
          : typeof defaultValue === 'string'
            ? 'string'
            : 'boolean');
    const valueSuffix = type === 'boolean' ? '' : ' <value>';
    const long = `--${name}`;
    return `${short ? `-${short}, ` : ''}${long}${valueSuffix}`;
  }

  private addCommandOptions(cmd: CommanderCommand, options: any[] = []): void {
    for (const option of options) {
      const flags = this.resolveOptionFlags(option);
      if (!flags) {
        logger.warn('跳过缺少 flags 且无有效 name 的命令选项', {
          optionName: option?.name,
          hasFlags: typeof option?.flags === 'string',
        });
        continue;
      }
      const opt = new Option(flags, option.description || '');
      if (option.required) {
        opt.makeOptionMandatory(true);
      }
      const defaultValue =
        option.defaultValue !== undefined
          ? option.defaultValue
          : option.default;
      if (defaultValue !== undefined) {
        opt.default(defaultValue);
      }
      cmd.addOption(opt);
    }
  }

  /**
   * 注册命令到Commander.js
   * @param command 命令对象
   */
  registerCommand(command: any): void {
    const cmd = this.program
      .command(command.name)
      .description(command.description || '')
      .allowExcessArguments(true)
      .action(async (options: any, actionCommand: CommanderCommand) => {
        await this.executeCommand(
          command.name,
          actionCommand.args.join(' '),
          options
        );
      });

    // 添加命令选项
    this.addCommandOptions(cmd, command.options);

    // 添加子命令
    if (command.subcommands) {
      for (const subcommand of command.subcommands) {
        this.registerSubcommand(cmd, subcommand, command.name);
      }
    }
  }

  /**
   * 注册子命令
   * @param parentCommand 父命令
   * @param subcommand 子命令
   * @param parentPath 完整父路径（含祖先命令名，#1926）
   */
  private registerSubcommand(
    parentCommand: CommanderCommand,
    subcommand: any,
    parentPath: string
  ): void {
    const fullCommandName = `${parentPath} ${subcommand.name}`;
    const cmd = parentCommand
      .command(subcommand.name)
      .description(subcommand.description || '')
      .allowExcessArguments(true)
      .action(async (options: any, actionCommand: CommanderCommand) => {
        await this.executeCommand(
          fullCommandName,
          actionCommand.args.join(' '),
          options
        );
      });

    // 添加子命令选项
    this.addCommandOptions(cmd, subcommand.options);

    // 递归添加子命令（传递完整路径，避免二层以上丢失祖先）
    if (subcommand.subcommands) {
      for (const subsubcommand of subcommand.subcommands) {
        this.registerSubcommand(cmd, subsubcommand, fullCommandName);
      }
    }
  }

  /**
   * 执行命令
   * @param commandName 命令名
   * @param args 命令参数
   * @param options 命令选项
   */
  private async executeCommand(
    commandName: string,
    args: string,
    options: any
  ): Promise<void> {
    const context: CommandContext = {
      options,
    };

    const result = await this.commandManager.executeCommand(
      commandName,
      args,
      context
    );
    if (!result.success && result.error) {
      logger.error(`Error: ${result.error}`);
    }
  }

  /**
   * 解析命令行参数
   * @param args 命令行参数
   */
  parse(args: string[]): void {
    try {
      this.program.parse(args);
    } catch (error) {
      logger.error(
        `Error parsing command`,
        error instanceof Error ? error : new Error(String(error))
      );
    }
  }

  /**
   * 生成命令帮助文本
   * @returns 帮助文本
   */
  generateHelp(): string {
    return this.program.helpInformation();
  }

  /**
   * 获取Commander.js实例
   * @returns Commander.js实例
   */
  getProgram(): CommanderCommand {
    return this.program;
  }
}

/**
 * 命令解析器实例
 */
let commandParser: CommandParser | undefined;

/**
 * 获取命令解析器实例
 * @returns 命令解析器实例
 */
export function getCommandParser(): CommandParser {
  if (!commandParser) {
    commandParser = new CommandParser();
  }
  return commandParser;
}

/**
 * 初始化命令解析器
 * @returns 命令解析器实例
 */
export async function initializeCommandParser(): Promise<CommandParser> {
  const parser = getCommandParser();
  const commands = getCommandManager().getAllCommands();

  // 注册所有命令
  for (const command of commands) {
    parser.registerCommand(command);
  }

  return parser;
}
