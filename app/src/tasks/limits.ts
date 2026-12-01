/**
 * 任务编排并发/规模护栏上限 —— **转发出口**（2026-12-01，packages 独立化 P2）
 *
 * 实现已从 app 下沉到 `@openliri/infra/constants/taskLimits`（零依赖 leaf）：
 * `packages/subagent` / `tool-agent` / `tool-task` 都读同一份上限，留在 app 会让各包
 * 反向依赖 `app/src` ⇒ 无法独立编译。本文件仅保留原路径，app 内消费者零改动。
 *
 * 单一事实源 / 环境变量口径见 infra 侧文件头注。
 */

export {
  getTaskConcurrencyLimits,
  type TaskConcurrencyLimits,
} from '@openliri/infra/constants/taskLimits';
