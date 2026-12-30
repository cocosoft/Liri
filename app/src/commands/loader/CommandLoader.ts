/**
 * 命令加载器
 * 从不同源加载命令
 */
import type {
  Command,
  CommandLoader,
  LoadResult,
  CommandLoadStatus,
} from '@modules/commands';
import { feature } from '@openliri/kernel';
import { join } from 'path';
import { getLogger } from '@openliri/infra/monitoring';

import { LazyCommand } from './LazyCommand.js';
import { resolveProjectRoot } from '@openliri/infra/environment';
// P3（2026-10-30）：顶层收敛的唯一判定（可见 = 8 个分组父命令 + 16 个独立保留）
import { isVisibleTopLevel } from '../groups/commandGroups.js';

const logger = getLogger('CommandLoader');

// 获取项目根目录（通过统一路径解析）
const projectRoot = resolveProjectRoot();

interface BuiltinModuleEntry {
  path: string;
  name: string;
  aliases?: string[];
  /** P3（2026-10-30）：显式隐藏标记。缺省时由 `isVisibleTopLevel()` 统一判定（见 `loadBuiltInCommands`） */
  isHidden?: boolean;
}

/**
 * 内置命令加载器（懒加载模式）
 * 仅在首次通过 getLoadedCommand() 或 load() 调用时导入模块
 */
export class BuiltinCommandLoader implements CommandLoader {
  private loadedCommands: Map<string, Command> = new Map();
  private loadErrors: Map<string, string> = new Map();
  private moduleEntries: BuiltinModuleEntry[] = [];

  /**
   * 加载命令（首次仅注册元数据，不导入模块）
   */
  async loadCommands(): Promise<Command[]> {
    const result = await this.loadBuiltInCommands();
    return result.commands;
  }

  /**
   * 注册所有内置命令为懒加载代理
   */
  async loadBuiltInCommands(): Promise<LoadResult> {
    // issue #2541：每次加载按本次结果重建状态，避免历史错误/旧实例残留
    this.loadedCommands.clear();
    this.loadErrors.clear();
    this.moduleEntries = [
      { path: '../builtin/help/index.js', name: 'help' },
      { path: '../builtin/command-registry.js', name: 'onboard' },
      // 对话演示
      {
        path: '../builtin/command-registry.js',
        name: 'demo',
        aliases: ['preview', 'example', 'demo-chat'],
      },
      { path: '../builtin/command-registry.js', name: 'status' },
      // P3（2026-10-30）：把"定义了但没接线"的 `health` 接进来（经 `/diagnose health` 到达；
      // 顶层隐藏）。
      { path: '../builtin/command-registry.js', name: 'health' },
      // P3：`gateway` 此前从未注册（`/gateway` 直接 Command not found）—— 现经 `/diagnose gateway` 到达
      { path: '../builtin/gateway/index.js', name: 'gateway', aliases: ['gw'] },
      // 2026-10-31（用户裁定「处理那 8 个未接线的命令」）：把**其余 8 个定义了但从未注册**的
      // 命令全部接线 —— 一律 `isHidden`（不进 `/help` 与补全），但**可经分组到达**：
      // `/usage balance`、`/usage stats`、`/setup provider`、`/setup backup`、`/setup migrate`、
      // `/diagnose logs`、`/diagnose stats`。`channel` 与 `/gateway` 同源重复（同一
      // `channelRegistry`：list/status/connect/disconnect ≡ list/status/start/stop）⇒ 只注册、
      // 不进分组（登记在 `commandGroups.ts` 的 `HIDDEN_ONLY`）。
      // 路径按 `LazyCommand` 的解析顺序选：优先指向**有 default 导出**的文件
      //（`backup/` `logs/` `migrate/` `channel/` 的 index 只做具名再导出，无 default）。
      {
        path: '../balance/index.js',
        name: 'balance',
        aliases: ['bal'],
      },
      {
        path: '../usagestats/index.js',
        name: 'usagestats',
        aliases: ['usagelog', 'stats-usage'],
      },
      { path: '../provider/index.js', name: 'provider', aliases: ['pv'] },
      {
        path: '../backup/BackupCommand.js',
        name: 'backup',
        aliases: ['snapshot'],
      },
      { path: '../logs/LogsCommand.js', name: 'logs' },
      { path: '../stats/index.js', name: 'stats', aliases: ['statistics'] },
      // ⚠️ `migrate` 命令自带 `upgrade` 别名，此处**刻意不登记**（`upgrade` 是另一条已注册命令）
      { path: '../migrate/MigrateCommand.js', name: 'migrate' },
      { path: '../channel/ChannelCommand.js', name: 'channel' },
      { path: '../builtin/clear/index.js', name: 'clear' },
      { path: '../builtin/skill/index.js', name: 'skill' },
      { path: '../builtin/config/index.js', name: 'config' },
      {
        // T14：日预算限额（查看 / 放行 / 改 Token 观测阈值）—— 撞限文案的终端出路
        path: '../builtin/budget/index.js',
        name: 'budget',
        aliases: ['limits', 'quota'],
      },
      { path: '../builtin/history/index.js', name: 'history' },
      { path: '../builtin/tool/index.js', name: 'tool' },
      { path: '../builtin/compact/index.js', name: 'compact' },
      { path: '../builtin/session/index.js', name: 'session' },
      { path: '../builtin/exit/index.js', name: 'exit' },
      { path: '../builtin/advisor/index.js', name: 'advisor' },
      { path: '../builtin/brief/index.js', name: 'brief' },
      { path: '../builtin/cache/index.js', name: 'cache' },
      { path: '../builtin/chat/index.js', name: 'chat' },
      { path: '../builtin/commit/index.js', name: 'commit' },
      { path: '../builtin/git/index.js', name: 'git' },
      { path: '../builtin/complete/index.js', name: 'complete' },
      { path: '../builtin/parallel/index.js', name: 'parallel' },
      // P3（2026-10-30）：原 `permission` 伪条目已删（`command-registry` 只有 `permissionsCommand`，
      // `LazyCommand` 兜底查找使 `/permission` 实际执行 context 命令）⇒ 由 `/permissions` 的别名承担。
      { path: '../builtin/security/index.js', name: 'security' },
      { path: '../builtin/vim/index.js', name: 'vim' },
      { path: '../builtin/voice/index.js', name: 'voice' },
      { path: '../builtin/export/index.js', name: 'export' },
      { path: '../builtin/share/index.js', name: 'share' },
      { path: '../builtin/version/index.js', name: 'version' },
      { path: '../builtin/command-registry.js', name: 'activity' },
      { path: '../builtin/command-registry.js', name: 'cost' },
      { path: '../builtin/command-registry.js', name: 'pricing' },
      { path: '../builtin/command-registry.js', name: 'usage' },
      { path: '../builtin/command-registry.js', name: 'doctor' },
      { path: '../builtin/command-registry.js', name: 'fast' },
      { path: '../builtin/command-registry.js', name: 'memory' },
      // G5（2026-11-14）：用户偏好统一入口（USER.md `## 偏好` + USER_PREFERENCE 记忆）
      {
        path: '../builtin/command-registry.js',
        name: 'preferences',
        aliases: ['profile', 'pref'],
      },
      // D10（2026-11-14）：成功轨迹 → SOP 草案（蒸馏只产草案，批准才写技能）
      { path: '../builtin/command-registry.js', name: 'sop' },
      // M1（2026-11-15）：学习候选（低分轮归因；只读 + 拒绝，不产生行为变更）
      { path: '../builtin/command-registry.js', name: 'learn' },
      // P0（2026-12-07）：教训台账（候选 → 教训草稿；只落库不注入）
      { path: '../builtin/command-registry.js', name: 'lesson' },
      // 2026-11-15：编排模式决策只读统计（判据① 度量）
      { path: '../builtin/command-registry.js', name: 'patterns' },
      { path: '../builtin/command-registry.js', name: 'hooks' },
      { path: '../builtin/command-registry.js', name: 'mcp' },
      { path: '../builtin/command-registry.js', name: 'plugins' },
      // 2026-10-26：插件**配置项**读写（唯一事实源 = PluginConfigManager；
      // 与 HTTP `GET/PUT /v1/plugins/marketplace/plugins/:id/config` 同口径）。
      // 走本目录自带的 default 导出（`commands/plugin-settings/index.ts`）——
      // LazyCommand 先认 `module.default`，可避开 `plugin-settingsCommand` 这种非法标识符查找。
      {
        path: 'plugin-settings/index.js',
        name: 'plugin-settings',
        aliases: ['ps'],
      },
      // P3：`permissions` 的定义里写了 `perm/auth/permission` 别名，但**懒加载命令的别名
      // 来自本表**（`LazyCommand` 只认构造参数）⇒ 在此补齐（否则 `/permission` 无处可去）。
      {
        path: '../builtin/command-registry.js',
        name: 'permissions',
        aliases: ['perm', 'auth', 'permission'],
      },
      { path: '../builtin/command-registry.js', name: 'tokens' },
      { path: '../builtin/command-registry.js', name: 'env' },
      { path: '../builtin/command-registry.js', name: 'debug' },
      {
        path: '../agents/index.js',
        name: 'subagent',
        aliases: ['agent', 'agents'],
      },
      { path: '../bridge/index.js', name: 'bridge' },
      { path: '../ide/index.js', name: 'ide' },
      { path: '../builtin/command-registry.js', name: 'tasks' },
      { path: '../model/index.js', name: 'model' },
      { path: '../tools/file/write.js', name: 'write' },
      { path: '../tools/file/edit.js', name: 'edit' },
      { path: '../tools/file/glob.js', name: 'glob' },
      { path: '../tools/file/convert.js', name: 'convert' },
      { path: '../tools/system/bash.js', name: 'bash' },
      { path: '../tools/system/grep.js', name: 'grep' },
      {
        path: '../tools/ai/agent.js',
        name: 'subagent-run',
        aliases: ['agent_tool'],
      },
      {
        path: '../tools/ai/agents.js',
        name: 'agent-instance',
        aliases: ['agents_tool'],
      },
      { path: '../tools/network/fetch.js', name: 'fetch' },
      { path: '../tools/network/websearch.js', name: 'websearch' },
      { path: '../tools/task/todo.js', name: 'todo' },
      { path: '../tools/task/task.js', name: 'task' },
      { path: '../tools/dev/lsp.js', name: 'lsp' },
      { path: '../tools/dev/notebook.js', name: 'notebook' },
      // 基础命令（从 builtin/index.ts 补充）
      { path: '../builtin/copy/index.js', name: 'copy', aliases: ['cp'] },
      { path: '../builtin/branch/index.js', name: 'branch' },
      {
        path: '../builtin/command-registry.js',
        name: 'add-dir',
        aliases: ['add', 'cd'],
      },
      {
        path: '../builtin/command-registry.js',
        name: 'context',
        aliases: ['ctx'],
      },
      {
        path: '../builtin/command-registry.js',
        name: 'rename',
        aliases: ['rn'],
      },
      {
        path: '../builtin/command-registry.js',
        name: 'rewind',
        aliases: ['undo'],
      },
      {
        path: '../builtin/command-registry.js',
        name: 'init',
        aliases: ['create'],
      },
      { path: '../builtin/command-registry.js', name: 'effort' },
      { path: '../builtin/command-registry.js', name: 'keybindings' },
      {
        path: '../builtin/command-registry.js',
        name: 'privacy-settings',
      },
      { path: '../builtin/command-registry.js', name: 'output-style' },
      { path: '../builtin/command-registry.js', name: 'files' },
      { path: '../builtin/command-registry.js', name: 'sandbox-toggle' },
      { path: '../builtin/command-registry.js', name: 'remote-env' },
      { path: '../builtin/command-registry.js', name: 'insights' },
      { path: '../builtin/command-registry.js', name: 'plan' },
      { path: '../builtin/command-registry.js', name: 'goal' },
      { path: '../builtin/command-registry.js', name: 'upgrade' },
      { path: '../builtin/command-registry.js', name: 'passes' },
      { path: '../builtin/command-registry.js', name: 'reload-plugins' },
      {
        path: '../builtin/command-registry.js',
        name: 'terminalSetup',
        aliases: ['term', 'terminal'],
      },
      { path: '../builtin/command-registry.js', name: 'feedback' },
      { path: '../builtin/command-registry.js', name: 'extra-usage' },
      { path: '../builtin/command-registry.js', name: 'release-notes' },
      { path: '../builtin/command-registry.js', name: 'thinkback' },
      { path: '../builtin/command-registry.js', name: 'statusline' },
      {
        path: '../builtin/command-registry.js',
        name: 'rate-limit-options',
      },
      { path: '../builtin/command-registry.js', name: 'btw' },
      { path: '../builtin/command-registry.js', name: 'tag' },
      { path: '../builtin/command-registry.js', name: 'color' },
      { path: '../builtin/command-registry.js', name: 'desktop' },
      { path: '../builtin/command-registry.js', name: 'mobile' },
      { path: '../builtin/command-registry.js', name: 'login' },
      { path: '../builtin/command-registry.js', name: 'logout' },
      {
        path: '../builtin/command-registry.js',
        name: 'install-github-app',
      },
      {
        path: '../builtin/command-registry.js',
        name: 'install-slack-app',
      },
      { path: '../builtin/command-registry.js', name: 'stickers' },
      { path: '../builtin/command-registry.js', name: 'heapdump' },
      { path: '../builtin/command-registry.js', name: 'pr-comments' },
      { path: '../builtin/command-registry.js', name: 'search' },
      { path: '../builtin/command-registry.js', name: 'restart' },
      { path: '../builtin/command-registry.js', name: 'tutorial' },
      { path: '../builtin/command-registry.js', name: 'theme' },
      { path: '../builtin/command-registry.js', name: 'keyboard' },
      { path: '../builtin/workspace/index.js', name: 'workspace' },
      { path: '../builtin/command-registry.js', name: 'timer' },
      {
        path: '../builtin/command-registry.js',
        name: 'docs',
        aliases: ['doc', 'documentation', 'help-docs'],
      },
      {
        path: '../builtin/command-registry.js',
        name: 'knowledge',
        aliases: ['kb', 'wiki', 'note'],
      },
      // 遗漏命令补充
      { path: '../builtin/diff/index.js', name: 'diff' },
      { path: '../builtin/command-registry.js', name: 'review' },
      { path: '../builtin/resume/index.js', name: 'resume' },
      {
        path: '../builtin/modules/index.js',
        name: 'modules',
        aliases: ['mod', 'module'],
      },
      {
        path: '../builtin/checkpoint/index.js',
        name: 'checkpoint',
        // 2026-10-31：`cp` 已归 `copy`（见上方 copy 条目）；此处再声明会让
        // CommandRegistry 每次装配都报「命令别名冲突（occupiedBy=copy）」并拒绝登记。
      },
      // AI Trace 录制模块命令
      {
        path: '../builtin/trace-recording/index.js',
        name: 'trace',
        aliases: ['ai-trace', 'tracer'],
      },
      // CC 对标补充命令
      {
        path: '../builtin/commit-push-pr/index.js',
        name: 'commit-push-pr',
        aliases: ['pr-create', 'commit-pr'],
      },
      { path: '../builtin/command-registry.js', name: 'thinkback-play' },
      {
        path: '../builtin/security-review/index.js',
        name: 'security-review',
        aliases: ['sec-review'],
      },
      // Cron 定时作业管理命令
      {
        path: '../cron/index.js',
        name: 'cron',
        aliases: ['scheduler', 'scheduled'],
      },
      // P3（2026-10-30）：四个**新增分组父命令**（子命令经 `CommandManager` 的分组改写执行）
      { path: 'groups/groupCommands.js', name: 'setup' },
      { path: 'groups/groupCommands.js', name: 'diagnose' },
      { path: 'groups/groupCommands.js', name: 'work' },
      { path: 'groups/groupCommands.js', name: 'media' },
    ];

    const commands: Command[] = [];
    const errors: { name: string; error: string }[] = [];

    for (const entry of this.moduleEntries) {
      try {
        // 移除路径开头的 ../ 前缀
        const normalizedPath = entry.path.replace(/^\.\.\//, '');
        // 构建完整的绝对路径
        const absolutePath = join(
          projectRoot,
          'app',
          'src',
          'commands',
          normalizedPath
        );
        const lazyCmd = new LazyCommand({
          type: 'prompt',
          name: entry.name,
          description: `${entry.name} command`,
          modulePath: absolutePath,
          aliases: entry.aliases,
          loadedFrom: 'builtin',
          // #1898：显式声明来源与审批元数据（内置命令与代码同源，不额外审批）
          source: 'builtin',
          requiresApproval: false,
          // P3（2026-10-30）：**隐藏 ≠ 删除** —— 未列入顶层清单的命令仍注册、仍可执行
          //（`/budget status` 照旧），只是不出现在 `/help` 与斜杠补全里（`getVisible()`）。
          isHidden: entry.isHidden ?? !isVisibleTopLevel(entry.name),
        });

        commands.push(lazyCmd);
        this.loadedCommands.set(entry.name, lazyCmd);
        this.loadErrors.delete(entry.name);
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        errors.push({ name: entry.name, error: errorMsg });
        this.loadedCommands.delete(entry.name);
        this.loadErrors.set(entry.name, errorMsg);
      }
    }

    return { commands, errors };
  }

  getLoadedCommand(nameOrAlias: string): Command | undefined {
    const direct = this.loadedCommands.get(nameOrAlias);
    if (direct) return direct;
    // issue #2539：别名查询与 CommandRegistry 口径一致
    for (const command of this.loadedCommands.values()) {
      if (command.aliases?.includes(nameOrAlias)) return command;
    }
    return undefined;
  }

  getLoadStatus(): CommandLoadStatus {
    return {
      loaded: Array.from(this.loadedCommands.keys()),
      failed: Array.from(this.loadErrors.entries()).map(([name, error]) => ({
        name,
        error,
      })),
    };
  }

  isCommandLoaded(name: string): boolean {
    return this.getLoadedCommand(name) !== undefined;
  }

  getLoadedCommands(): Command[] {
    return Array.from(this.loadedCommands.values());
  }

  getSource(): string {
    return 'builtin';
  }
}

/**
 * 技能命令加载器
 */
export class SkillCommandLoader implements CommandLoader {
  /**
   * 加载命令
   * @returns 命令列表
   */
  async loadCommands(): Promise<Command[]> {
    if (!feature('ENABLE_SKILLS')) {
      return [];
    }

    const commands: Command[] = [];

    try {
      const { SkillRegistry } =
        await import('@modules/skills/SkillRegistry.js');
      const { BundledSkillLoader } =
        await import('@modules/skills/loaders/sources/BundledSkillLoader.js');
      const registry = new SkillRegistry();
      const loader = new BundledSkillLoader();
      const loadedSkills = await loader.loadSkills();
      registry.registerBatch(loadedSkills);
      const skills = registry.getAll().filter((s) => s.userInvocable !== false);

      // 将技能转换为命令
      for (const skill of skills) {
        const command: Command = {
          type: 'prompt',
          name: skill.name,
          description: skill.description || '',
          hasUserSpecifiedDescription: false,
          aliases: [],
          argumentHint: skill.argumentHint,
          whenToUse: skill.whenToUse,
          version: skill.version,
          disableModelInvocation: skill.disableModelInvocation,
          userInvocable: skill.userInvocable,
          loadedFrom: 'skill',
          // #1898：技能命令显式来源/审批/沙箱元数据与可见性口径
          source: 'builtin',
          requiresApproval: false,
          sandboxLevel: 'readonly',
          isHidden: skill.isHidden ?? !isVisibleTopLevel(skill.name),
          load: async () => ({
            getPromptForCommand:
              skill.impl.kind === 'prompt'
                ? (skill.impl as any).getPromptForCommand?.bind(skill.impl)
                : undefined,
          }),
        };
        commands.push(command);
      }
    } catch (error) {
      // issue #1992：加载失败向上抛出，由 CommandLoaderRegistry 记录失败状态
      logger.error('Failed to load skill commands:', { error });
      throw error;
    }

    return commands;
  }

  /**
   * 获取来源
   * @returns 来源名称
   */
  getSource(): string {
    return 'skill';
  }
}

/**
 * 插件命令加载器
 */
export class PluginCommandLoader implements CommandLoader {
  /**
   * 加载命令
   * @returns 命令列表
   */
  async loadCommands(): Promise<Command[]> {
    if (!feature('ENABLE_PLUGINS')) {
      return [];
    }

    const commands: Command[] = [];

    return commands;
  }

  /**
   * 获取来源
   * @returns 来源名称
   */
  getSource(): string {
    return 'plugin';
  }
}

/**
 * 命令加载器注册表
 *
 * 2026-10-08（MCP 双轨收敛 C-2）：原 `MCPCommandLoader` 已删除 —— 它把增强层
 * `MCPManager.getCommands()` 的产物（`{type:'mcp',...}`，而 `'mcp'` ∉ `CommandType`）经
 * `as Command[]` 强转注入：属类型说谎且从不派发（全仓无 `case 'mcp'` 分支）。其来源类
 * `managers/MCPManager` 为全仓零消费者的 C2 重实现，同批删除。
 */
export class CommandLoaderRegistry {
  private loaders: CommandLoader[] = [];
  private loadErrors: Map<string, string> = new Map();
  private loadedCommandNames: string[] = [];

  registerLoader(loader: CommandLoader): void {
    this.loaders.push(loader);
  }

  async loadAllCommands(): Promise<Command[]> {
    const result = await this.loadAllCommandsWithResult();
    return result.commands;
  }

  async loadAllCommandsWithResult(): Promise<LoadResult> {
    const allCommands: Command[] = [];
    const allErrors: { name: string; error: string }[] = [];

    const loaderPromises = this.loaders.map(async (loader) => {
      try {
        const commands = await loader.loadCommands();
        return { loader: loader.getSource(), commands, error: null };
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        this.loadErrors.set(loader.getSource(), errorMsg);
        return { loader: loader.getSource(), commands: [], error: errorMsg };
      }
    });

    const results = await Promise.all(loaderPromises);

    const failedSources = new Set<string>();
    for (const result of results) {
      allCommands.push(...result.commands);
      if (result.error) {
        allErrors.push({ name: result.loader, error: result.error });
        failedSources.add(result.loader);
      }
    }

    // 成功恢复的加载器清除历史失败记录；本次仍失败的 source 保留
    for (const source of Array.from(this.loadErrors.keys())) {
      if (!failedSources.has(source)) {
        this.loadErrors.delete(source);
      }
    }

    this.loadedCommandNames = allCommands.map((command) => command.name);

    return { commands: allCommands, errors: allErrors };
  }

  getLoaderCount(): number {
    return this.loaders.length;
  }

  getLoadStatus(): CommandLoadStatus {
    return {
      loaded: [...this.loadedCommandNames],
      failed: Array.from(this.loadErrors.entries()).map(([name, error]) => ({
        name,
        error,
      })),
    };
  }
}

/**
 * 命令加载器注册表实例
 */
export const commandLoaderRegistry = new CommandLoaderRegistry();

// 注册加载器
commandLoaderRegistry.registerLoader(new BuiltinCommandLoader());
commandLoaderRegistry.registerLoader(new SkillCommandLoader());
commandLoaderRegistry.registerLoader(new PluginCommandLoader());
