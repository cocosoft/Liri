/**
 * worktree 族（P1，2026-10-30）：`enter_worktree` / `exit_worktree` → `worktree`（`op` 分派）
 *
 * 同一状态机（进入/退出工作树）⇒ 合并为一个工具，旧名保留为 alias。
 * 沿用旧行为：`shouldDefer = true`，且**仅在 git 仓库内**启用（`isInsideGitRepo()`）。
 */
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants/toolNameConstants';
import { isInsideGitRepo } from '@modules/workspaces';
import { EnterWorktreeTool } from '../EnterWorktreeTool/EnterWorktreeTool';
import { ExitWorktreeTool } from '../ExitWorktreeTool/ExitWorktreeTool';
// 2026-11-20（U-03 补齐）：族工具按 op 并集下发成员出参结构
import { EnterWorktreeOutputJsonSchema } from '../EnterWorktreeTool/schemas';
import { ExitWorktreeOutputJsonSchema } from '../ExitWorktreeTool/schemas';
import { FamilyTool } from '@openliri/tool-task';

export function createWorktreeFamilyTool(): FamilyTool {
  return new FamilyTool({
    name: TOOL_NAME_CONSTANTS.worktree,
    description:
      '工作树（git worktree）进出统一入口（op 分派）：' +
      'op="enter" 以 slug 创建并进入隔离工作树（可指定基线 branch）；' +
      'op="exit" 移除指定工作树（默认仅干净时可移除；remove=true 强制移除，含未提交/ignored 文件）。',
    discriminator: 'op',
    discriminatorDescription: '操作：enter（进入/创建）| exit（退出）',
    searchTips: ['worktree', 'git', 'branch', 'isolate'],
    shouldDefer: true,
    isEnabled: () => isInsideGitRepo(),
    params: [
      {
        name: 'slug',
        type: 'string',
        description: 'worktree 标识（仅字母/数字/连字符/下划线）',
        required: false,
      },
      {
        name: 'branch',
        type: 'string',
        description: 'op=enter：基于的分支（可选，默认新建 worktree/<slug>）',
        required: false,
      },
      {
        name: 'remove',
        type: 'boolean',
        description:
          'op=exit：是否强制移除（含未提交/ignored 文件，高危）；默认仅在干净时移除',
        required: false,
        default: false,
      },
      {
        name: 'handoff',
        type: 'boolean',
        description:
          'op=exit：先回灌改动到主项目并切回主仓库（保留工作树与分支）',
        required: false,
        default: false,
      },
    ],
    members: [
      {
        key: 'enter',
        legacyName: TOOL_NAME_CONSTANTS.enter_worktree,
        required: ['slug'],
        readOnly: false,
        outputJsonSchema: EnterWorktreeOutputJsonSchema,
        create: () => new EnterWorktreeTool(),
      },
      {
        key: 'exit',
        legacyName: TOOL_NAME_CONSTANTS.exit_worktree,
        required: ['slug'],
        readOnly: false,
        destructive: true,
        outputJsonSchema: ExitWorktreeOutputJsonSchema,
        create: () => new ExitWorktreeTool(),
      },
    ],
    inferKey: (input) => {
      if (typeof input['branch'] === 'string') return 'enter';
      if (typeof input['remove'] === 'boolean') return 'exit';
      if (typeof input['handoff'] === 'boolean') return 'exit';
      return undefined;
    },
  });
}
