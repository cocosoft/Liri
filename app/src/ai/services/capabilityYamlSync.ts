/**
 * CapabilityService YAML 配置校验/合并与映射同步（P2 切片 18 / issue #1571 自 CapabilityService.ts 抽出）
 */
import fs from 'fs';
import yaml from 'js-yaml';
import type { Database } from '@openliri/infra/external';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { handleError } from '@openliri/infra/error';
import { APP_VERSION } from '@openliri/infra/constants';
import { getLogger } from '@openliri/infra/monitoring';
import type {
  ModelCapabilityDefinition,
  TaskCapabilityMapping,
} from './capabilityTypes';

const logger = getLogger('ai:capabilities');
const CAPABILITIES_TABLE = 'model_capabilities';
const TASK_MAPPINGS_TABLE = 'task_capability_mappings';

export interface CapabilityYamlDeps {
  getDb(): Database | null;
  yamlConfigPath: string;
  getAllFromDb(): Promise<ModelCapabilityDefinition[]>;
  getTaskMappingsFromDb(): Promise<TaskCapabilityMapping[]>;
  update(
    key: string,
    updates: Partial<Omit<ModelCapabilityDefinition, 'key'>>
  ): Promise<void>;
}
/**
 * 从 YAML 加载配置并合并到数据库（幂等）
 */
export async function mergeYamlToDatabaseImpl(
  deps: CapabilityYamlDeps
): Promise<void> {
  if (!deps.getDb()) {
    throw new AppError(
      '数据库未初始化',
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      'CAPS_002'
    );
  }

  let yamlData: unknown;
  try {
    const content = fs.readFileSync(deps.yamlConfigPath, 'utf-8');
    yamlData = yaml.load(content);
  } catch (err) {
    await handleError(err, {
      module: 'ai:capability',
      action: 'mergeYamlToDatabase:loadYaml',
    });
    // YAML 加载失败不阻塞启动，使用数据库已有数据或空数据
    return;
  }

  // 验证 YAML 结构
  validateYamlSchema(yamlData);

  const data = yamlData as Record<string, unknown>;

  // 合并分类
  if (data.categories) {
    for (const cat of data.categories as Array<unknown>) {
      // 分类存储在能力表中，不需要单独表
      // 这里只记录到日志，实际分类通过能力的 category 字段体现
    }
  }

  // 合并能力定义
  if (data.capabilities) {
    const dbCapabilities = await deps.getAllFromDb();

    for (const yamlCap of data.capabilities as Array<Record<string, unknown>>) {
      const dbCap = dbCapabilities.find((c) => c.key === yamlCap.key);

      if (!dbCap) {
        // 数据库没有 → insert
        await createFromYaml(deps, yamlCap);
      } else {
        // 数据库已有 → 跳过（保留用户覆盖）
        // 如果 YAML 有新增字段但 DB 没有，可选择合并
        continue;
      }
    }

    // 检查废弃能力（YAML 中移除的能力）
    const currentVersion = APP_VERSION;
    for (const dbCap of dbCapabilities) {
      const yamlCap = (
        data.capabilities as Array<Record<string, unknown>>
      ).find((c: Record<string, unknown>) => c.key === dbCap.key);
      if (!yamlCap && !dbCap.deprecatedSince) {
        // YAML 没有但 DB 有 → 标记废弃
        await deps.update(dbCap.key, { deprecatedSince: currentVersion });
      }
    }
  }

  // 合并任务-能力映射
  if (data.taskMappings) {
    const dbMappings = await deps.getTaskMappingsFromDb();

    for (const yamlMapping of data.taskMappings as Array<
      Record<string, unknown>
    >) {
      const dbMapping = dbMappings.find(
        (m) => m.taskType === yamlMapping.taskType
      );

      if (!dbMapping) {
        // 数据库没有 → insert
        await createTaskMappingFromYaml(deps, yamlMapping);
      } else {
        // 数据库已有 → 跳过（保留用户覆盖）
        continue;
      }
    }
  }

  logger.info('YAML 配置合并到数据库完成');
}

/**
 * 验证 YAML 结构
 */
function validateYamlSchema(yamlData: unknown): void {
  if (!yamlData || typeof yamlData !== 'object') {
    void handleError(new Error('YAML 数据格式无效'), {
      module: 'ai:capability',
      action: 'validateYamlSchema:invalidFormat',
    });
    return;
  }

  const data = yamlData as Record<string, unknown>;

  if (data.capabilities) {
    const caps = data.capabilities as Array<unknown>;
    for (let i = 0; i < caps.length; i++) {
      const cap = caps[i] as Record<string, unknown>;
      if (!cap.key || !cap.category || !cap.labelKey) {
        void handleError(new Error(`YAML 能力配置第 ${i + 1} 条缺少必要字段`), {
          module: 'ai:capability',
          action: 'validateYamlSchema:missingCapField',
        });
      }
    }
  }

  if (data.taskMappings) {
    const mappings = data.taskMappings as Array<unknown>;
    for (let i = 0; i < mappings.length; i++) {
      const mapping = mappings[i] as Record<string, unknown>;
      if (!mapping.taskType) {
        void handleError(new Error(`YAML 任务映射第 ${i + 1} 条缺少必要字段`), {
          module: 'ai:capability',
          action: 'validateYamlSchema:missingMappingField',
        });
      }
    }
  }
}

/**
 * 从 YAML 数据创建能力
 */
async function createFromYaml(
  deps: CapabilityYamlDeps,
  yamlCap: Record<string, unknown>
): Promise<void> {
  if (!deps.getDb()) return;

  await new Promise<void>((resolve, reject) => {
    deps.getDb()?.run(
      `INSERT INTO ${CAPABILITIES_TABLE} (
          key, category, label_key, description_key,
          label_fallback, description_fallback, is_default, enabled,
          task_types, sort_order, since_version, deprecated_since, dependencies, version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        yamlCap.key as string,
        yamlCap.category as string,
        (yamlCap.labelKey as string) || `capability.${yamlCap.key as string}`,
        (yamlCap.descriptionKey as string) ||
          `capability.${yamlCap.key as string}.desc`,
        (yamlCap.labelFallback as string) || (yamlCap.key as string),
        (yamlCap.descriptionFallback as string) || '',
        yamlCap.isDefault ? 1 : 0,
        yamlCap.enabled !== false ? 1 : 0,
        JSON.stringify(yamlCap.taskTypes || []),
        (yamlCap.sortOrder as number) || 0,
        yamlCap.sinceVersion as string | undefined,
        yamlCap.deprecatedSince as string | undefined,
        JSON.stringify(yamlCap.dependencies || []),
        1,
      ],
      (err) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

/**
 * 从 YAML 数据创建任务映射
 */
async function createTaskMappingFromYaml(
  deps: CapabilityYamlDeps,
  yamlMapping: Record<string, unknown>
): Promise<void> {
  if (!deps.getDb()) return;

  await new Promise<void>((resolve, reject) => {
    deps.getDb()?.run(
      `INSERT INTO ${TASK_MAPPINGS_TABLE} (
          task_type, required_capabilities, optional_capabilities, sort_order
        ) VALUES (?, ?, ?, ?)`,
      [
        yamlMapping.taskType as string,
        JSON.stringify(yamlMapping.requiredCapabilities || []),
        JSON.stringify(yamlMapping.optionalCapabilities || []),
        (yamlMapping.sortOrder as number) || 0,
      ],
      (err) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

/**
 * 删除任务-能力映射（YAML 已移除时清理 DB 残留）
 */
export async function deleteTaskMapping(
  deps: CapabilityYamlDeps,
  taskType: string
): Promise<void> {
  if (!deps.getDb()) return;

  await new Promise<void>((resolve, reject) => {
    deps
      .getDb()
      ?.run(
        `DELETE FROM ${TASK_MAPPINGS_TABLE} WHERE task_type = ?`,
        [taskType],
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
  });
}
