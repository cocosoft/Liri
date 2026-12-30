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
 * Diff命令导出
 */
import type { Command } from '@modules/commands';

/**
 * Diff命令定义
 */
export const diffCommand: Command = {
  type: 'local',
  name: 'diff',
  description: 'View uncommitted changes and per-turn diffs',
  argumentHint: '[--uncommitted|-u] [--turn|-t] [--all|-a]',
  whenToUse: 'Use this command to view git changes and commit history',
  version: '1.0.0',
  userInvocable: true,

  /**
   * 加载命令实现
   */
  async load() {
    const diffModule = await import('./Diff.js');
    return {
      execute: async (args: string, context?: { cwd?: string }) => {
        const parts = args.trim().split(/\s+/).filter(Boolean);
        const subcmd = parts[0] || '';

        if (subcmd === 'help' || subcmd === '-h' || subcmd === '--help') {
          return {
            success: true,
            type: 'text',
            message: [
              '用法: /diff [--cached|-c]',
              '',
              '查看 Git 仓库中的未提交变更。',
              '',
              '选项:',
              '  --cached, -c    查看已暂存（staged）的变更',
              '  --help, -h       显示此帮助信息',
            ].join('\n'),
          };
        }

        const stagedOnly = parts.includes('--cached') || parts.includes('-c');
        // issue #1996：使用当前会话 cwd
        const result = await diffModule.getDiff(stagedOnly, context?.cwd);
        if (result.files.length === 0) {
          return { success: true, type: 'text', message: '没有发现变更。' };
        }
        return {
          success: true,
          type: 'text',
          message: `${result.files.join(', ')}\n+${result.additions} / -${result.deletions}`,
        };
      },
    };
  },

  /**
   * 检查命令是否启用（来自CC源码）
   */
  isEnabled: async () => {
    // 检查是否在Git仓库中（阻塞源收敛 2026-10-04：改异步，`isEnabled` 契约已放宽为 boolean | Promise<boolean>）
    try {
      const { exec } = require('child_process');
      const { promisify } = require('util');
      await promisify(exec)('git rev-parse --is-inside-work-tree');
      return true;
    } catch {
      return false;
    }
  },

  /**
   * 可用性要求（来自CC源码）
   */
  availability: ['console'],

  /**
   * 来源
   */
  source: 'builtin',

  /**
   * 支持非交互模式
   */
  supportsNonInteractive: true,

  /**
   * 允许的工具
   */
  allowedTools: [],

  /**
   * 进度消息
   */
  progressMessage: 'Loading diff information...',
};

export default diffCommand;
