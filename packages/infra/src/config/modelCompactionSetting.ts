/**
 * 模型主动压缩开关（P0-2，2026-12-28 / issue #1817）
 *
 * **持久化**：`settings.modelCompaction`（与 `settings.contextMeter` / `settings.toolSurface`
 * 同一命名空间，由通用 `GET/PUT /v1/settings/{ns}` 端点读写）。
 *
 * **口径**：缺省 = **关**（合入零行为变更）；只有显式 `true` 才启用：
 * - `context_compact` 工具在加载期按本开关决定是否注册（关 ⇒ 工具不注册/不披露）；
 * - 执行期兜底：开关关闭时工具拒绝登记、`beforeReasoning` 不消费请求。
 */
import { getLogger } from '@openliri/kernel/loggerFacade';
import { configManager } from './ConfigManager.js';

const logger = getLogger('config:modelCompaction');

/** 配置键（`~/.pyapp/config.json` 的 `settings.modelCompaction`） */
export const MODEL_COMPACTION_SETTINGS_KEY = 'settings.modelCompaction';

/** 已告警的非法值（一次性，避免重复刷屏） */
const warnedInvalid = new Set<string>();

/** 归一化任意入参为布尔开关（默认 `false`；非法值一次性告警并回落 `false`） */
export function normalizeModelCompactionSetting(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'object' && raw !== null) {
    const enabled = (raw as { enabled?: unknown }).enabled;
    if (typeof enabled === 'boolean') return enabled;
  }
  const rendered = String(raw);
  if (!warnedInvalid.has(rendered)) {
    warnedInvalid.add(rendered);
    logger.warn('settings.modelCompaction 取值非法 ⇒ 回退 false', {
      value: rendered,
    });
  }
  return false;
}

/** 读取当前开关（每轮现读 `ConfigManager` 内存缓存 ⇒ 无 IO） */
export function isModelCompactionEnabled(): boolean {
  return normalizeModelCompactionSetting(
    configManager.getConfigValue(MODEL_COMPACTION_SETTINGS_KEY)
  );
}

/** 测试辅助：重置一次性告警缓存 */
export function resetModelCompactionSettingWarningForTest(): void {
  warnedInvalid.clear();
}
