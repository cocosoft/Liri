/**
 * 重启命令实现
 *
 * #2699：当前运行时未提供命令内自我重启的执行链路（无 /v1/system/restart 消费者，
 * 也不应假装已重启）。如未来接入 supervisor/更新器，再在此触发真实重启流程。
 */
import type { CommandContext, CommandResult } from '@modules/commands';

export default {
  /**
   * 执行重启命令
   * @param args 参数
   * @param context 命令上下文
   * @returns 命令结果
   */
  async execute(args: string, context: CommandContext): Promise<CommandResult> {
    void args;
    context.onDone?.('当前版本不支持命令内自我重启', { display: 'system' });
    return {
      success: false,
      type: 'text',
      message:
        '当前版本不支持命令内自我重启。\n' +
        '请退出并重新打开 Liri；开发模式下修改源码会由 dev-watch 自动重启。',
      data: { restarting: false, supported: false },
    };
  },
};
