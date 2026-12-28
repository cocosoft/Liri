/**
 * Onboard 尾段流程（soul / channel 可选步骤；P3-3 #1824/#1829 自 Onboard.ts 抽出）
 */
import { join, dirname } from 'path';
import {
  writeSoulMd,
  readSoulMd,
} from '@openliri/service/services/soul/SoulReader';
import {
  writeUserMd,
  readUserMd,
} from '@openliri/service/services/soul/UserReader';
import {
  OnboardHintKey,
  showHintIfNeeded,
  HINT_SOUL_CUSTOMIZATION,
  HINT_CHANNEL_SETUP,
  PDCA_EXPLICIT_ENTRY,
  resetAllHints,
  getHintStats,
} from './OnboardHints';
import { askQuestion, writeKeyToEnv } from './onboardHelpers';
import { CHANNEL_INFO } from './onboardCatalog';

export function finishQuickOnboard(): void {
  console.log('  💡 AI 人格和用户档案使用默认值。');
  console.log('     手动编辑：~/.pyapp/SOUL.md 和 ~/.pyapp/USER.md');
  console.log('     或运行 /onboard 选择完整配置重新设置');
  console.log('');
  console.log('  现在您可以：');
  console.log('  • 直接输入问题开始 AI 对话');
  console.log('  • /help 查看所有命令');
  console.log('  • /config list 查看配置');
  console.log('  • /onboard 重新运行完整向导');
  console.log('');

  showHintIfNeeded(OnboardHintKey.SOUL_CUSTOMIZATION, HINT_SOUL_CUSTOMIZATION);
}

/**
 * T3（2026-11-17）：Step 5（可选）—— 配置消息通道（原样搬出）。
 */
export async function runOptionalChannelSetup(
  rl: import('readline').Interface,
  totalSteps: number
): Promise<void> {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  步骤 5/${totalSteps}（可选）: 配置消息通道`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('');
  console.log('  Liri 支持连接 QQ/Telegram 等消息平台，');
  console.log('  让您在这些平台上与 AI 对话。');
  console.log('');

  const wantChannel = await askQuestion('  是否要配置消息通道？(y/N): ', rl);

  if (
    wantChannel.toLowerCase() !== 'y' &&
    wantChannel.toLowerCase() !== 'yes'
  ) {
    return;
  }

  const channelKeys = Object.keys(CHANNEL_INFO);

  console.log('');
  for (let i = 0; i < channelKeys.length; i++) {
    const key = channelKeys[i];
    const info = CHANNEL_INFO[key];
    console.log(`  ${i + 1}. ${info.name}`);
    console.log(`     申请: ${info.signupUrl}`);
    console.log('');
  }
  console.log('  s. 跳过');
  console.log('');

  const channelChoice = await askQuestion(
    `  请选择要配置的通道 (1-${channelKeys.length}): `,
    rl
  );

  if (
    channelChoice.toLowerCase() === 'skip' ||
    channelChoice.toLowerCase() === 's' ||
    channelChoice === ''
  ) {
    return;
  }

  const idx = parseInt(channelChoice, 10) - 1;
  // 非数字输入得到 NaN —— 与原实现 `idx >= 0 && idx < len` 同口径（NaN 视为越界）
  if (!(idx >= 0 && idx < channelKeys.length)) return;

  const info = CHANNEL_INFO[channelKeys[idx]];

  console.log(`\n  ✅ 已选择: ${info.name}`);
  console.log(`  🔗 申请地址: ${info.signupUrl}`);
  console.log('');

  const envValues = await promptChannelEnvValues(info, rl);

  if (Object.keys(envValues).length > 0) {
    await saveAndConnectChannel(info, envValues);
  }
}

/**
 * T3（2026-11-17）：逐项收集通道环境变量（原样搬出 Step 5 内层循环）。
 */
export async function promptChannelEnvValues(
  info: (typeof CHANNEL_INFO)[string],
  rl: import('readline').Interface
): Promise<Record<string, string>> {
  const envValues: Record<string, string> = {};

  for (const envVar of info.envVars) {
    const value = await askQuestion(`  请输入 ${envVar.label}: `, rl);
    if (
      value &&
      value.toLowerCase() !== 'skip' &&
      value.toLowerCase() !== 'exit'
    ) {
      envValues[envVar.key] = value;
    }
  }

  return envValues;
}

/**
 * T3（2026-11-17）：写入通道配置并尝试热连接（原样搬出 Step 5 内层逻辑）。
 */
export async function saveAndConnectChannel(
  info: (typeof CHANNEL_INFO)[string],
  envValues: Record<string, string>
): Promise<void> {
  console.log('');
  console.log('  ⏳ 正在保存通道配置...');

  let allWritten = true;
  for (const [key, value] of Object.entries(envValues)) {
    const written = writeKeyToEnv(key, value);
    if (!written) allWritten = false;
  }

  if (allWritten) {
    console.log('  ✅ 通道配置已保存到 .env 文件');
  }

  // 尝试热连接
  console.log('  ⏳ 正在尝试连接...');
  try {
    const { channelBootstrapper } =
      await import('@modules/channels/bootstrap/ChannelBootstrapper');
    const factory = channelBootstrapper.getPluginFactory(info.channelType);
    if (factory) {
      const plugin = factory();
      if (plugin) {
        const connectConfig: Record<string, string> = {};
        for (const envVar of info.envVars) {
          connectConfig[envVar.key.replace(/^[A-Z_]+_/, '').toLowerCase()] =
            envValues[envVar.key];
        }
        await plugin.lifecycle.connect(connectConfig);
        const { channelRegistry } = await import('@modules/channels');
        channelRegistry.register(plugin);
        console.log(`  ✅ ${info.name} 已连接！`);
        console.log('  💡 输入 /channel list 查看通道状态');
      }
    }
  } catch {
    console.log('  ⚠️ 重启后自动连接（或运行 /channel connect 手动连接）');
  }
}

/**
 * T3（2026-11-17）：完整向导收尾（原样搬出）。
 */
export function printOnboardCompletion(): void {
  console.log('');
  console.log('  现在您可以：');
  console.log('  • 直接输入问题开始 AI 对话');
  console.log('  • /channel list — 查看消息通道状态');
  console.log('  • /help 查看所有命令');
  console.log('  • /config list 查看配置');
  console.log('');

  showHintIfNeeded(OnboardHintKey.SOUL_CUSTOMIZATION, HINT_SOUL_CUSTOMIZATION);
}

/**
 * SOUL/USER 身份与人格设置引导
 * 交互式问答收集用户信息和 AI 人格偏好
 */
export async function runSoulSetup(
  rl: import('readline').Interface,
  totalSteps: number
): Promise<void> {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  步骤 4/${totalSteps}: 身份与人格设置`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('');
  console.log('  接下来，让 Liri 了解你 —— 以及你希望它如何与你互动。');
  console.log('  这些信息会保存到 SOUL.md（AI 人格）和 USER.md（用户档案），');
  console.log('  并自动注入到每次对话中。');
  console.log('  输入 "skip" 跳过此步骤，使用默认设置。');
  console.log('');

  // ========== USER.md 配置 ==========
  console.log('  ── 关于你 ──');
  console.log('');

  const userName = await askQuestion(
    '  你的名字或称呼？（如：小明、Tom）> ',
    rl
  );
  if (userName.toLowerCase() === 'exit') return;
  if (userName.toLowerCase() === 'skip') return;

  const userField = await askQuestion(
    '  专业领域？（如：全栈开发、AI 研究、项目管）> ',
    rl
  );
  if (userField.toLowerCase() === 'exit') return;
  if (userField.toLowerCase() === 'skip') return;

  const userTech = await askQuestion(
    '  偏好的技术栈？（如：TypeScript, Rust, Python）> ',
    rl
  );
  if (userTech.toLowerCase() === 'exit') return;
  if (userTech.toLowerCase() === 'skip') return;

  const userScene = await askQuestion(
    '  主要工作场景？（如：个人开发、团队协作、学习研究）> ',
    rl
  );
  if (userScene.toLowerCase() === 'exit') return;
  if (userScene.toLowerCase() === 'skip') return;

  const userLang = await askQuestion(
    '  希望 AI 用什么语言回复？（如：中文、English、混合）> ',
    rl
  );
  if (userLang.toLowerCase() === 'exit') return;

  const userDetail = await askQuestion(
    '  喜欢简洁回答，还是详细解释？（简洁/平衡/详细，默认 平衡）> ',
    rl
  );
  if (userDetail.toLowerCase() === 'exit') return;

  console.log('');

  const userInfo = buildUserInfoLines(userName, userField, userTech, userScene);
  const userPrefs = buildUserPrefLines(userLang, userDetail);

  if (userInfo || userPrefs) {
    const currentUser = readUserMd();
    let newUser = currentUser;
    if (userInfo) newUser = replaceSection(newUser, '基本信息', userInfo);
    if (userPrefs) newUser = replaceSection(newUser, '沟通偏好', userPrefs);
    writeUserMd(newUser);
    console.log('  ✅ 用户档案已保存到 ~/.pyapp/USER.md');
  } else {
    console.log('  ⏭️ 未提供用户信息，使用默认设置。');
  }

  console.log('');

  // ========== SOUL.md 配置 ==========
  console.log('  ── 关于 Liri ──');
  console.log('');

  const aiName = await askQuestion(
    '  你希望 Liri 怎么称呼你？（如：主人、老板、用户）> ',
    rl
  );
  if (aiName.toLowerCase() === 'exit') return;
  if (aiName.toLowerCase() === 'skip') return;

  const aiTone = await askQuestion(
    '  希望 AI 的语气风格是什么？（如：专业严谨/轻松幽默/简洁直接）> ',
    rl
  );
  if (aiTone.toLowerCase() === 'exit') return;
  if (aiTone.toLowerCase() === 'skip') return;

  const aiExtra = await askQuestion(
    '  有什么特别规则或偏好？（如：不要自称 Cluade、不要提出建议，留空跳过）> ',
    rl
  );
  if (aiExtra.toLowerCase() === 'exit') return;

  console.log('');

  if (aiName || aiTone || aiExtra) {
    const currentSoul = readSoulMd();
    let newSoul = currentSoul;

    if (aiName || aiTone || aiExtra) {
      const toneLines: string[] = [];
      if (aiName) toneLines.push(`- 称呼用户为：${aiName}`);
      if (aiTone) toneLines.push(`- 语气风格：${aiTone}`);
      if (aiExtra) toneLines.push(`- 额外规则：${aiExtra}`);
      newSoul = replaceSection(newSoul, '语气', toneLines.join('\n'));
    }

    writeSoulMd(newSoul);
    console.log('  ✅ AI 人格已保存到 ~/.pyapp/SOUL.md');
  } else {
    console.log('  ⏭️ 未提供人格偏好，使用默认设置。');
  }

  console.log('');
  console.log('  💡 文件的初始设置已完成');
  console.log('  💡 此后与 Liri 对话时，AI 会自动感知并更新这些文件');
  console.log('  💡 你也可以手动编辑 ~/.pyapp/SOUL.md 和 USER.md');
  console.log('');
}

export function buildUserInfoLines(
  name: string,
  field: string,
  tech: string,
  scene: string
): string | null {
  const lines: string[] = [];
  if (name) lines.push(`- 称呼：${name}`);
  if (field) lines.push(`- 专业领域：${field}`);
  if (tech) lines.push(`- 技术栈偏好：${tech}`);
  if (scene) lines.push(`- 工作场景：${scene}`);
  return lines.length > 0 ? lines.join('\n') : null;
}

export function buildUserPrefLines(
  lang: string,
  detail: string
): string | null {
  const lines: string[] = [];
  if (lang) lines.push(`- 回复语言：${lang}`);
  if (detail) lines.push(`- 详细程度：${detail}`);
  return lines.length > 0 ? lines.join('\n') : null;
}

export function replaceSection(
  content: string,
  sectionName: string,
  sectionContent: string
): string {
  const escapedName = sectionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(
    `(## ${escapedName}\\n\\n)[\\s\\S]*?(?=\\n## |\\n*$)`,
    'm'
  );
  if (regex.test(content)) {
    return content.replace(regex, `$1${sectionContent}`);
  }
  return (
    content.replace(/\n*$/, '') + `\n\n## ${sectionName}\n\n${sectionContent}\n`
  );
}
