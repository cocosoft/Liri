/**
 * Onboard 主导引流程（P3-3 #1824/#1829 自 Onboard.ts 抽出）
 */
import { existsSync, writeFileSync, mkdirSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { createInterface } from 'readline';
import { setConfigValue, getConfig } from '@openliri/infra/config';
import {
  askQuestion,
  writeKeyToEnv,
  detectExistingConfig,
  printLocalServiceOptions,
  activateLocalService,
  testApiConnection,
  runModelSection,
  runChannelSection,
} from './onboardHelpers';
import { PROVIDER_INFO, resolveRecommendedProvider } from './onboardCatalog';
import {
  finishQuickOnboard,
  runOptionalChannelSetup,
  printOnboardCompletion,
  runSoulSetup,
} from './onboardTail';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('Onboard');

export async function runOnboard(
  replRl?: import('readline').Interface,
  section?: 'model' | 'soul' | 'channel'
): Promise<string[]> {
  const cwd = process.cwd();

  let rl: import('readline').Interface;
  let ownRl = false;

  if (replRl) {
    rl = replRl;
  } else {
    // 非交互环境检测：无 TTY 时跳过交互式向导
    if (!process.stdin.isTTY) {
      printNonInteractiveGuide();
      return [];
    }

    rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    ownRl = true;
  }

  try {
    printOnboardWelcome();

    // 分段独立重配：直接跳转到指定 section
    const sectionResult = await runSelectedOnboardSection(section, rl, cwd);
    if (sectionResult) return sectionResult;

    // ========== 选择模式: Quick / Full ==========
    // 检测现有配置，提供 "保留/重配" 指引（对标 OpenClaw/Hermes）
    const existingConfig = detectExistingConfig();
    const hasExistingConfig =
      existingConfig.provider !== null || existingConfig.apiKeyConfigured;

    if (hasExistingConfig) {
      printExistingConfigNotice(existingConfig);
    }

    const mode = await promptOnboardMode(rl);
    if (mode.exit) return [];
    const { isQuickMode, totalSteps } = mode;

    // ========== Step 1: 选择 AI 模型 ==========
    const selection = await selectProviderForOnboard(
      rl,
      totalSteps,
      existingConfig.provider
    );
    if (selection.kind !== 'selected') return [];
    const { provider: selectedProvider, info: providerInfo } = selection;

    // ========== Step 2: 输入 API 密钥 ==========
    const keyResult = await promptApiKeyForOnboard(
      rl,
      providerInfo,
      totalSteps
    );
    if (keyResult.kind !== 'ok') return [];
    const apiKey = keyResult.apiKey;

    // ========== Step 3: 验证连接 ==========
    const isValid = await verifyProviderKey(
      selectedProvider,
      apiKey,
      totalSteps
    );

    // 保存配置到运行时和 .env
    await persistProviderConfig({
      provider: selectedProvider,
      providerInfo,
      apiKey,
      isValid,
      cwd,
    });

    // Quick 模式：到此为止，跳过 SOUL/USER 和通道设置
    if (isQuickMode) {
      finishQuickOnboard();
      return [];
    }

    // ========== Step 4: SOUL/USER 身份与人格设置 ==========
    await runSoulSetup(rl, totalSteps);

    // ========== Step 5（可选）: 配置消息通道 ==========
    await runOptionalChannelSetup(rl, totalSteps);

    printOnboardCompletion();
    return [];
  } finally {
    if (ownRl) {
      rl.close();
    }
  }
}

type ProviderInfo = (typeof PROVIDER_INFO)[string];

interface OnboardModeChoice {
  exit: boolean;
  isQuickMode: boolean;
  totalSteps: number;
}

type ProviderSelection =
  | { kind: 'exit' }
  | { kind: 'skip' }
  | { kind: 'activated' }
  | { kind: 'selected'; provider: string; info: ProviderInfo };

type ApiKeyPromptResult =
  | { kind: 'exit' }
  | { kind: 'skip' }
  | { kind: 'ok'; apiKey: string };

/**
 * T3（2026-11-17）：无 TTY 时的手动配置指引（原样搬出 `runOnboard`）。
 */
function printNonInteractiveGuide(): void {
  console.log('');
  console.log('╔════════════════════════════════════════════════╗');
  console.log('║        Liri 配置向导                         ║');
  console.log('╚════════════════════════════════════════════════╝');
  console.log('');
  console.log('检测到非交互环境（无 TTY），无法运行交互式配置向导。');
  console.log('');
  console.log('请通过以下方式完成配置：');
  console.log('  1. 手动编辑 .env 文件，设置 API 密钥（任选一种方式）：');
  console.log('     - 方式一（大厂专用变量名）: DEEPSEEK_API_KEY=sk-xxx');
  console.log(
    '     - 方式二（统一格式，支持任意供应商）: PROVIDER_xxx_KEY=sk-xxx'
  );
  console.log('  2. 手动编辑 ~/.pyapp/SOUL.md 设置 AI 人格');
  console.log('  3. 手动编辑 ~/.pyapp/USER.md 设置用户档案');
  console.log('');
  console.log('快速入门文档：');
  console.log('  /help onboard — 查看配置指引');
  console.log('  /config list  — 查看当前配置');
  console.log('');
}

/**
 * T3（2026-11-17）：向导欢迎页（原样搬出）。
 */
function printOnboardWelcome(): void {
  console.log('');
  console.log('╔════════════════════════════════════════════════╗');
  console.log('║        Liri 配置向导                         ║');
  console.log('╚════════════════════════════════════════════════╝');
  console.log('');
  console.log('本向导帮助您快速完成 AI 模型与个性化配置。');
  console.log('输入 "skip" 跳过当前步骤，"exit" 退出向导。');
  console.log('');
}

/**
 * T3（2026-11-17）：分段独立重配（原样搬出；`undefined` ⇒ 返回 `null` 继续主流程）。
 */
async function runSelectedOnboardSection(
  section: 'model' | 'soul' | 'channel' | undefined,
  rl: import('readline').Interface,
  cwd: string
): Promise<string[] | null> {
  if (section === 'model') {
    return await runModelSection(rl, cwd, 1, 1);
  }
  if (section === 'soul') {
    return await runSoulSection(rl);
  }
  if (section === 'channel') {
    return await runChannelSection(rl, cwd);
  }
  return null;
}

/**
 * T3（2026-11-17）：已有配置提示（原样搬出）。
 */
function printExistingConfigNotice(
  existingConfig: ReturnType<typeof detectExistingConfig>
): void {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  检测到已有配置');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('');
  if (existingConfig.provider) {
    console.log(`  当前 AI 提供商: ${existingConfig.provider}`);
  }
  if (existingConfig.apiKeyConfigured) {
    console.log(`  当前 API 密钥:  ${existingConfig.apiKeyMasked}`);
  }
  console.log('');
  console.log('  每次提示会显示当前值作为默认。');
  console.log('  直接按 Enter 保持当前设置，或输入新值重新配置。');
}

/**
 * T3（2026-11-17）：模式选择（原样搬出；`exit` ⇒ `exit: true`）。
 */
async function promptOnboardMode(
  rl: import('readline').Interface
): Promise<OnboardModeChoice> {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  选择配置模式');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('');
  console.log('  1. 快速配置（推荐）— 只用配置 AI 模型和密钥即可开始');
  console.log('     AI 人格和用户档案使用默认值，稍后可手动调整');
  console.log('  2. 完整配置 — 除 AI 配置外，还会引导设置 AI 人格、');
  console.log('     用户档案和消息通道');
  console.log('');

  const modeChoice = await askQuestion('  请选择 (1/2, 默认 1): ', rl);

  if (modeChoice.toLowerCase() === 'exit') {
    console.log('\n  已退出向导。输入 /onboard 可重新启动。\n');
    return { exit: true, isQuickMode: true, totalSteps: 3 };
  }

  const isQuickMode = modeChoice !== '2';
  const totalSteps = isQuickMode ? 3 : 5;

  if (!isQuickMode) {
    console.log('');
    console.log('╔════════════════════════════════════════════════╗');
    console.log(`║        Liri 配置向导（共 ${totalSteps} 步）         ║`);
    console.log('╚════════════════════════════════════════════════╝');
    console.log('');
  }

  return { exit: false, isQuickMode, totalSteps };
}

/**
 * T3（2026-11-17）：Step 1 —— 选择 AI 模型 / 本地服务（原样搬出）。
 */
async function selectProviderForOnboard(
  rl: import('readline').Interface,
  totalSteps: number,
  currentProvider: string | null
): Promise<ProviderSelection> {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  步骤 1/${totalSteps}: 选择 AI 模型`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('');
  const recommended = resolveRecommendedProvider();
  const recName = recommended ? PROVIDER_INFO[recommended]?.name : '';
  if (recName) {
    console.log(`  Liri 需要 AI 模型来回答问题。${recName} 推荐首选：`);
    if (PROVIDER_INFO[recommended]?.hasFreeTier) {
      console.log('  ✅ 提供免费额度，无需付费即可开始使用');
    }
  } else {
    console.log('  Liri 需要 AI 模型来回答问题。请选择一家 AI 服务商：');
  }
  console.log('');

  // G1：本机已在跑的本地模型服务优先展示（免 Key、开箱即用）
  const localServices = await printLocalServiceOptions();
  const localCount = localServices.length;

  const providerKeys = Object.keys(PROVIDER_INFO);
  for (let i = 0; i < providerKeys.length; i++) {
    const key = providerKeys[i];
    const info = PROVIDER_INFO[key];
    const isRecommended = recommended !== '' && key === recommended;
    const isCurrent = currentProvider === key;
    const badge = isCurrent ? ' ★当前' : isRecommended ? ' ★推荐' : '';
    const freeTag = info.hasFreeTier ? ' ✅ 免费额度' : '';
    console.log(`  ${localCount + i + 1}. ${info.name}${badge}${freeTag}`);
    console.log(`     ├ 价格: ${info.price}`);
    if (info.freeQuota) {
      console.log(`     ├ 免费: ${info.freeQuota}`);
    }
    console.log(`     └ 申请: ${info.signupUrl}`);
    console.log('');
  }
  console.log('  s. 跳过 — 暂不配置，进入离线模式');
  console.log('');

  const maxChoice = localCount + providerKeys.length;
  const providerChoice = await askQuestion(
    `  请选择 (1-${maxChoice}, 默认 1): `,
    rl
  );

  if (providerChoice.toLowerCase() === 'exit') {
    console.log('\n  已退出向导。输入 /onboard 可重新启动。\n');
    return { kind: 'exit' };
  }

  if (
    providerChoice.toLowerCase() === 'skip' ||
    providerChoice.toLowerCase() === 's'
  ) {
    console.log('\n  ⏭️ 已跳过 AI 配置，将进入离线模式。');
    console.log('  稍后可通过 /onboard 重新配置。\n');
    return { kind: 'skip' };
  }

  // 直接回车 = 采用第 1 项（本地优先；无本地时回落首个云端供应商）
  if (providerChoice === '' && localCount > 0) {
    await activateLocalService(localServices[0]);
    return { kind: 'activated' };
  }

  const choiceIdx = Number(providerChoice);

  // 本地服务：一键接入后直接返回（无需 API Key）
  if (!Number.isNaN(choiceIdx) && choiceIdx >= 1 && choiceIdx <= localCount) {
    await activateLocalService(localServices[choiceIdx - 1]);
    return { kind: 'activated' };
  }

  let selectedProvider = providerKeys[0];
  // 按列表序号映射（本地条目占前 localCount 位）
  if (
    !Number.isNaN(choiceIdx) &&
    choiceIdx > localCount &&
    choiceIdx <= maxChoice
  ) {
    selectedProvider = providerKeys[choiceIdx - localCount - 1];
  }

  const providerInfo = PROVIDER_INFO[selectedProvider];
  console.log(`\n  ✅ 已选择: ${providerInfo.name}\n`);

  return { kind: 'selected', provider: selectedProvider, info: providerInfo };
}

/**
 * T3（2026-11-17）：Step 2 —— 输入 API 密钥（原样搬出）。
 */
async function promptApiKeyForOnboard(
  rl: import('readline').Interface,
  providerInfo: ProviderInfo,
  totalSteps: number
): Promise<ApiKeyPromptResult> {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  步骤 2/${totalSteps}: 输入 API 密钥`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('');
  console.log(`  获取 ${providerInfo.name} API 密钥只需 3 步：`);
  console.log(`  1. 打开 ${providerInfo.signupUrl}`);
  console.log(`  2. 注册/登录账号`);
  console.log(`  3. 创建并复制 API 密钥`);
  console.log('');

  const apiKey = await askQuestion(`  请粘贴 API 密钥（留空跳过）:\n  > `, rl);

  if (apiKey.toLowerCase() === 'exit') {
    console.log('\n  已退出向导。输入 /onboard 可重新启动。\n');
    return { kind: 'exit' };
  }

  if (!apiKey) {
    console.log('\n  ⏭️ 未输入 API 密钥，将进入离线模式。');
    console.log('  稍后可通过 /onboard 重新配置。\n');
    return { kind: 'skip' };
  }

  console.log('');

  return { kind: 'ok', apiKey };
}

/**
 * T3（2026-11-17）：Step 3 —— 验证 API 密钥（原样搬出）。
 */
async function verifyProviderKey(
  provider: string,
  apiKey: string,
  totalSteps: number
): Promise<boolean> {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  步骤 3/${totalSteps}: 验证与完成`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('');
  console.log('  ⏳ 正在验证 API 密钥...');
  console.log('');

  const isValid = await testApiConnection(provider, apiKey);

  if (isValid) {
    console.log('  ✅ API 密钥验证通过！');
  } else {
    console.log('  ⚠️ API 密钥验证失败（网络或密钥无效）。');
    console.log('  密钥将保存，您稍后可重试。');
  }
  console.log('');

  return isValid;
}

/**
 * T3（2026-11-17）：保存配置到运行时与 .env，并刷新 Provider 密钥（原样搬出）。
 */
async function persistProviderConfig(options: {
  provider: string;
  providerInfo: ProviderInfo;
  apiKey: string;
  isValid: boolean;
  cwd: string;
}): Promise<void> {
  const { provider, providerInfo, apiKey, isValid, cwd } = options;

  console.log('  ⏳ 正在保存配置...');

  const configKey = `ai.${provider}.apiKey`;
  let saveOk = true;

  try {
    setConfigValue('ai.provider', provider);
    setConfigValue(configKey, apiKey);
    console.log('  ✅ 配置已保存到运行时');
  } catch (e) {
    console.log(
      `  ⚠️ 运行时配置保存失败: ${e instanceof Error ? e.message : String(e)}`
    );
    saveOk = false;
  }

  // 写入 .env 文件
  const envWritten = writeKeyToEnv(providerInfo.envKey, apiKey);
  if (envWritten) {
    console.log('  ✅ API 密钥已写入 .env 文件（重启后自动生效）');
  } else {
    console.log('  ⚠️ .env 文件写入失败，密钥仅在本次会话有效');
    saveOk = false;
  }

  // 刷新 Provider 密钥（立即生效，无需重启）
  try {
    const { providerRegistry } = await import('@modules/ai');
    if (providerRegistry.has(provider)) {
      const entry = providerRegistry.get(provider);
      entry.setApiKey?.(apiKey);
    }
  } catch (e) {
    logger.warn('无法刷新 Provider 密钥，重启后生效', { error: String(e) });
  }

  // 初始化目录（兼容旧版）
  const dirs = ['config', 'data', 'logs'];
  for (const dir of dirs) {
    const dirPath = join(cwd, dir);
    if (!existsSync(dirPath)) {
      mkdirSync(dirPath, { recursive: true });
    }
  }

  console.log('');

  // 完成
  console.log('╔════════════════════════════════════════════════╗');
  if (isValid) {
    console.log('║        ✅ 配置完成！                           ║');
  } else {
    console.log('║        ⚠️ 配置完成（密钥待验证）               ║');
  }
  console.log('╚════════════════════════════════════════════════╝');
  console.log('');
}

/**
 * T3（2026-11-17）：Quick 模式收尾（原样搬出）。
 */

async function runSoulSection(
  rl: import('readline').Interface
): Promise<string[]> {
  await runSoulSetup(rl, 1);
  console.log('  ✅ 身份与人格设置完成！');
  console.log('');
  return [];
}

/**
 * 分段独立重配：仅消息通道设置
 */
