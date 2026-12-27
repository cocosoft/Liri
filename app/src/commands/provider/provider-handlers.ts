/**
 * Provider 导出/导入/同步/预置命令（P2 切片 6 自 provider.ts 抽出，保持行为逐字不变）
 */
import type { CommandResult } from '@modules/commands';
import { writeFileSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { DEEPSEEK_API_BASE_URL } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import {
  getProviderManager,
  type ProviderType,
  registerProviderFromDB,
  ProviderSyncService,
  detectUnifiedProviders,
  formatEnvProviderName,
} from '@modules/ai';

const logger = getLogger('commands:provider:provider-handlers');
// ─── 预置供应商 ────────────────────────────────────────

/** 导出所有供应商到 JSON 文件 */
export async function handleExport(
  outputPath?: string
): Promise<CommandResult> {
  await getProviderManager().initialize();

  const providers = await getProviderManager().listProviders();

  if (providers.length === 0) {
    return { success: true, message: '暂无供应商可导出。' };
  }

  // 导出时脱敏 API Key（仅保留前4后4位）
  const exportable = providers.map((p) => ({
    ...p,
    apiKey: p.apiKey
      ? `${p.apiKey.substring(0, 4)}****${p.apiKey.substring(p.apiKey.length - 4)}`
      : undefined,
  }));

  const exportData = {
    exportedAt: new Date().toISOString(),
    version: 1,
    count: exportable.length,
    providers: exportable,
  };

  const json = JSON.stringify(exportData, null, 2);

  if (outputPath) {
    writeFileSync(outputPath, json, 'utf-8');
    return {
      success: true,
      message: `已导出 ${exportable.length} 个供应商到: ${outputPath}`,
    };
  }

  // 兜底：输出到终端
  return {
    success: true,
    message: `已导出 ${exportable.length} 个供应商（JSON 格式）:\n\n${json}`,
  };
}

/** 从 JSON 文件导入供应商 */
export async function handleImport(filePath: string): Promise<CommandResult> {
  if (!filePath) {
    return {
      success: false,
      message:
        '用法: /provider import <文件路径>\n示例: /provider import ~/.pyapp/providers-export.json',
    };
  }

  if (!existsSync(filePath)) {
    return { success: false, message: `文件不存在: ${filePath}` };
  }

  let data: { providers?: Array<Record<string, unknown>>; version?: number };
  try {
    data = JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch (err) {
    return { success: false, message: `文件不是有效的 JSON: ${filePath}` };
  }

  if (!data.providers || !Array.isArray(data.providers)) {
    return {
      success: false,
      message: `无效的导出文件格式（缺少 providers 数组）`,
    };
  }

  await getProviderManager().initialize();
  const existing = await getProviderManager().listProviders();
  const existingBaseUrls = new Set(
    existing.map((p) => `${p.name}:${p.baseUrl}`)
  );

  let imported = 0;
  let skipped = 0;

  for (const item of data.providers) {
    const key = `${item.name || ''}:${item.baseUrl || ''}`;
    if (existingBaseUrls.has(key)) {
      skipped++;
      continue;
    }

    try {
      // 导入时 apiKey 是脱敏的，需要提示用户重新设置
      const created = await getProviderManager().createProvider({
        name: (item.name as string) || 'Imported',
        providerType: (item.providerType as ProviderType) || 'custom',
        baseUrl: (item.baseUrl as string) || 'https://api.example.com',
        // apiKey 导入为脱敏版本，用户需手动修改
        apiKey: undefined,
        modelsUrl: item.modelsUrl as string | undefined,
        notes: item.notes as string | undefined,
        icon: item.icon as string | undefined,
        iconColor: item.iconColor as string | undefined,
      });
      existingBaseUrls.add(`${created.name}:${created.baseUrl}`);
      imported++;
    } catch (err) {
      /* @ignore-catch — 导入失败计入 skipped 并随结果返回给用户 */
      skipped++;
    }
  }

  return {
    success: true,
    message: `导入完成: ${imported} 新增, ${skipped} 跳过（已存在或格式错误）。\n注意: API Key 为脱敏格式，请使用 /provider edit 重新设置。`,
  };
}

// ─── 预置供应商 ────────────────────────────────────────

/** 强制全量同步 DB → ProviderRegistry */
export async function handleSync(): Promise<CommandResult> {
  try {
    const count = await ProviderSyncService.syncDBProvidersToRegistry();

    if (count === 0) {
      const providers = await getProviderManager().listProviders();
      return {
        success: true,
        message: `同步完成: 0 个供应商（数据库中 ${providers.length} 个，可能已全部停用或同步失败）`,
      };
    }

    return {
      success: true,
      message: `已同步 ${count} 个供应商到运行环境。`,
    };
  } catch (err) {
    return {
      success: false,
      message: `同步失败: ${(err as Error).message}`,
    };
  }
}

// ─── 预置供应商 ────────────────────────────────────────

/** 从环境变量检测预置的供应商配置 */
export async function handleSeed(): Promise<CommandResult> {
  const unified = detectUnifiedProviders();

  if (unified.length === 0) {
    return {
      success: true,
      message:
        '未检测到环境变量中的 API Key。\n' +
        '支持两种方式配置环境变量：\n\n' +
        '  方式一（统一格式，支持任意供应商）：\n' +
        '    PROVIDER_DEEPSEEK_KEY=sk-xxx\n' +
        '    PROVIDER_DEEPSEEK_TYPE=deepseek\n' +
        `    PROVIDER_DEEPSEEK_URL=${DEEPSEEK_API_BASE_URL}\n\n` +
        '  方式二（专用变量名，大厂快捷配置）：\n' +
        '    DEEPSEEK_API_KEY=sk-xxx\n' +
        `    DEEPSEEK_BASE_URL=${DEEPSEEK_API_BASE_URL}\n` +
        '    OPENAI_API_KEY=sk-xxx\n' +
        '    ANTHROPIC_API_KEY=sk-xxx\n' +
        '    GOOGLE_API_KEY=xxx\n' +
        '    SILICONFLOW_API_KEY=sk-xxx\n\n' +
        '也可以手动添加: /provider add "My API" <type> <url> <key>',
    };
  }

  const presets = unified.map((p) => ({
    name: formatEnvProviderName(p.name),
    providerType: p.providerType as ProviderType,
    baseUrl: p.baseUrl || '',
    apiKey: p.apiKey,
  }));

  await getProviderManager().initialize();

  // 跳过已存在的供应商（按 name + type 去重）
  const existing = await getProviderManager().listProviders();
  const existingKeys = new Set(
    existing.map((p) => `${p.name}:${p.providerType}`)
  );

  const newPresets = presets.filter(
    (p) => !existingKeys.has(`${p.name}:${p.providerType}`)
  );

  if (newPresets.length === 0) {
    return {
      success: true,
      message: `已检测到 ${presets.length} 个环境变量供应商，但它们都已存在于数据库中。`,
    };
  }

  const added: string[] = [];

  for (const preset of newPresets) {
    try {
      const created = await getProviderManager().createProvider(preset);
      added.push(created.name);

      // 注册到 ProviderRegistry
      try {
        await registerProviderFromDB(created.id);
      } catch (err) {
        logger.warning('添加供应商后注册表同步失败', {
          id: created.id,
          name: created.name,
        });
      }
    } catch (err) {
      // 预置失败不阻塞
      logger.error('预置AI提供商失败', { error: String(err) });
      void handleError(err, {
        module: 'commands:provider',
        action: 'presetProviders',
      });
    }
  }

  return {
    success: true,
    message: `已从环境变量预置 ${added.length} 个供应商:\n${added.map((n) => `  - ${n}`).join('\n')}\n\n使用 /provider list 查看全部。`,
  };
}
