/**
 * Onboard 命令入口（命令对象；辅助/流程已拆至 onboardCatalog/Helpers/Tail/Flow）
 */
import type { CommandContext, CommandResult } from '@modules/commands';
import { join, dirname } from 'path';
import { setConfigValue, getConfig } from '@openliri/infra/config';
import {
  writeSoulMd,
  readSoulMd,
} from '@openliri/service/services/soul/SoulReader';
import {
  writeUserMd,
  readUserMd,
} from '@openliri/service/services/soul/UserReader';
import {
  detectUnifiedProviders,
  detectLocalModelServices,
  ensureLocalModelProviderRegistered,
  type DetectedLocalService,
} from '@modules/ai';
import {
  OnboardHintKey,
  showHintIfNeeded,
  HINT_SOUL_CUSTOMIZATION,
  HINT_CHANNEL_SETUP,
  PDCA_EXPLICIT_ENTRY,
  resetAllHints,
  getHintStats,
} from './OnboardHints';
import { runOnboard } from './onboardFlow';
export { runOnboard } from './onboardFlow';

const onboardCommand = {
  /**
   * 执行 onboard 命令
   */
  async execute(args: string, context: CommandContext): Promise<CommandResult> {
    const cleanArgs = args.trim().toLowerCase();

    if (cleanArgs === 'help' || cleanArgs === '--help' || cleanArgs === '-h') {
      return this.showHelp();
    }

    if (cleanArgs === 'status') {
      return this.showStatus();
    }

    if (cleanArgs === 'reset') {
      return this.resetWizard();
    }

    if (cleanArgs === 'skip') {
      return this.skipWizard();
    }

    if (cleanArgs === 'quick' || cleanArgs === '--quick') {
      return this.quickStart();
    }

    // 分段独立重配（对标 Hermes hermes setup <section>）
    if (cleanArgs === 'model') {
      return this.startSectionWizard('model');
    }

    if (cleanArgs === 'soul') {
      return this.startSectionWizard('soul');
    }

    if (cleanArgs === 'channel') {
      return this.startSectionWizard('channel');
    }

    context.stopLoading?.();
    const results = await runOnboard(context.replReadline);
    return { success: true, type: 'text', message: results.join('\n') };
  },

  /**
   * 显示帮助信息
   */
  showHelp(): CommandResult {
    const help = [
      'Onboard 入手指引命令',
      '',
      '用法:',
      '  /onboard                   - 启动交互式配置向导（含 Quick/Full 模式选择）',
      '  /onboard model             - 单独配置 AI 模型和密钥',
      '  /onboard soul              - 单独设置 AI 人格和用户档案',
      '  /onboard channel           - 单独配置消息通道',
      '  /onboard quick             - 查看快速入门指引',
      '  /onboard status            - 查看配置状态和提示状态',
      '  /onboard reset             - 重置向导状态和所有提示',
      '  /onboard skip              - 跳过向导',
    ].join('\n');

    return { success: true, type: 'text', message: help };
  },

  /**
   * 分段独立重配：启动单个 section 的配置向导
   */
  async startSectionWizard(
    section: 'model' | 'soul' | 'channel'
  ): Promise<CommandResult> {
    const sectionLabels: Record<string, string> = {
      model: 'AI 模型与密钥',
      soul: 'AI 人格与用户档案',
      channel: '消息通道',
    };

    const messages: string[] = [];

    if (section === 'model') {
      messages.push('🔧 正在启动 AI 模型配置向导...');
      messages.push('');
      const results = await runOnboard(undefined, 'model');
      if (results.length > 0) {
        messages.push(...results);
      }
    } else if (section === 'soul') {
      messages.push('🎭 正在启动身份与人格设置向导...');
      messages.push('');
      const results = await runOnboard(undefined, 'soul');
      if (results.length > 0) {
        messages.push(...results);
      }
    } else if (section === 'channel') {
      messages.push('📡 正在启动消息通道配置向导...');
      messages.push('');
      const results = await runOnboard(undefined, 'channel');
      if (results.length > 0) {
        messages.push(...results);
      }
    }

    messages.push('');
    messages.push(`💡 运行 /onboard 进行完整配置`);
    return { success: true, type: 'text', message: messages.join('\n') };
  },

  /**
   * 显示配置状态
   */
  showStatus(): CommandResult {
    let aiProvider = '未配置';
    let aiKeyStatus = '未配置';
    try {
      const config = getConfig();
      const provider = (config as Record<string, unknown>)?.ai
        ? ((config as Record<string, unknown>).ai as Record<string, unknown>)
            .provider
        : undefined;
      if (provider) {
        aiProvider = String(provider);
        const providerConfig = (config as Record<string, unknown>).ai
          ? ((config as Record<string, unknown>).ai as Record<string, unknown>)[
              provider as string
            ]
          : undefined;
        if (
          providerConfig &&
          (providerConfig as Record<string, unknown>).apiKey
        ) {
          aiKeyStatus = '✅ 已配置';
        } else {
          aiKeyStatus = '⚠️ 未配置（需设置 API 密钥）';
        }
      }

      // 检测环境变量中的 API Key
      const envProviders = detectUnifiedProviders();
      if (envProviders.length > 0 && !provider) {
        aiProvider = `${envProviders[0].name}（来自 .env）`;
        aiKeyStatus = '✅ 已配置';
      }
    } catch (err) {
      aiKeyStatus = '未知';
    }

    // 检查 SOUL/USER 自定义状态
    let soulStatus = '使用默认';
    let userStatus = '使用默认';
    try {
      const soulContent = readSoulMd();
      const defaultSoulText = `# SOUL.md — Liri 的人格`;
      if (soulContent && soulContent.length > defaultSoulText.length + 100) {
        soulStatus = '✅ 已自定义';
      }
    } catch (err) {
      // 忽略
    }
    try {
      const userContent = readUserMd();
      const defaultUserText = `# USER.md — 你的档案`;
      if (userContent && userContent.length > defaultUserText.length + 50) {
        userStatus = '✅ 已自定义';
      }
    } catch (err) {
      // 忽略
    }

    const hintStats = getHintStats();

    const lines = [
      '📊 配置状态',
      '',
      `  AI 提供商:   ${aiProvider}`,
      `  API 密钥:    ${aiKeyStatus}`,
      `  AI 人格:     ${soulStatus}`,
      `  用户档案:    ${userStatus}`,
      `  上下文提示:   ${hintStats.seen}/${hintStats.total} 已展示`,
      '',
      '配置指南:',
      '  /onboard              - 启动完整配置向导',
      '  /onboard model        - 单独配置 AI 模型',
      '  /onboard soul         - 单独设置 AI 人格',
      '  /onboard channel      - 单独配置消息通道',
      '  /onboard reset        - 重置向导和提示状态',
      '  /config list          - 查看所有配置',
    ];

    return { success: true, type: 'text', message: lines.join('\n') };
  },

  /**
   * 重置向导
   */
  resetWizard(): CommandResult {
    resetAllHints();

    return {
      success: true,
      type: 'text',
      message: '🔄 向导状态和提示已全部重置。\n\n使用 /onboard 重新开始配置。',
    };
  },

  /**
   * 跳过向导
   */
  skipWizard(): CommandResult {
    return {
      success: true,
      type: 'text',
      message:
        '⏭️  已跳过向导。\n\n你可以随时使用 /onboard 重新开启。\n使用 /help 查看所有可用命令。',
    };
  },

  /**
   * 快速入门
   */
  quickStart(): CommandResult {
    const guide = [
      '🚀 Liri 快速入门',
      '',
      '1. 首次配置 - 设置 AI 模型',
      '   /onboard                                      ← 启动配置向导',
      `   /config set ai.provider <供应商名>              ← 选择 AI 提供商`,
      `   /config set ai.<供应商名>.apiKey sk-你的密钥     ← 设置 API 密钥`,
      '',
      '2. 核心命令',
      '   /chat         开始与 AI 对话',
      '   /help         查看所有命令',
      '   /config       管理配置',
      '   /docs         浏览文档',
      '',
      '3. 实用技巧',
      '   • Tab 键自动补全命令',
      '   • ↑/↓ 键浏览命令历史',
      '   • 输入 /help <命令> 查看特定命令帮助',
      '',
      '4. 复杂任务（S4，2026-09-06）',
      '   • 直接说"帮我做个 XX，要能分步做完再检查"——我会建议按',
      '     计划→执行→检查→总结（PDCA）四阶段推进并自动验收',
      // 文案单一来源（G1，2026-09-25）：命令名不得在此硬编码 —— 历史缺陷是写了
      // 一个不存在的命令（pdca 前缀 + start，空投文案）。见 `.trae/specs/long-task-routing.md` 缺口 B。
      `   • 也可用 ${PDCA_EXPLICIT_ENTRY} 显式启用分步执行`,
      '',
      '💡 首次使用请先运行 /onboard 完成配置。',
    ].join('\n');

    return { success: true, type: 'text', message: guide };
  },

  /**
   * 启动向导
   */
  startWizard(): CommandResult {
    const lines = [
      '📋 Liri 配置向导',
      '',
      '本向导将引导你完成 Liri 的初始配置。',
      '',
      '• 快速配置（推荐）—— 仅需 AI 模型和密钥',
      '• 完整配置 —— 额外包含 AI 人格、用户档案、消息通道',
      '',
      '在交互模式下输入 /onboard 启动交互式配置。',
    ].join('\n');

    return { success: true, type: 'text', message: lines };
  },
};

export default onboardCommand;
