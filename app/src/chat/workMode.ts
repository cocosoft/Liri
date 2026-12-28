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
 * workMode.ts — Plan/Do 工作模式契约（V-18 ⑤；设计见 `.trae/specs/plan-do-mode.md`）
 *
 * 事实来源：**会话 metadata.workMode**（由 `POST /v1/workspaces/:id/sessions` 写入，见
 * `infrastructure/http/handlers/workspaces-handlers.ts`）。本模块只承担两件事：
 *
 *  ① **HTTP 边界的取值校验**：`isWorkMode()` —— 非法值必须 fail loud（此前 `work_mode`
 *     在后端无任何读取点，客户端发了也无人校验，属"空投"，比未实现更难发现）；
 *  ② **模式 → 系统提示片段**：`plan` 追加"只规划、不产出最终交付物"的要求；
 *     `do` 与未提供时**原样返回**（现行为不变，Spec §5.3）。
 *
 * 2026-11-24（R00-003 下沉）：① 的**取值与校验**唯一事实源已移到
 * `@openliri/infra/utils/contracts/workMode` —— service 层 handler 需要它，而静态 import app 会倒挂
 * （此前只能 `await import('@modules/chat')`）。本模块保留 ②，并从 infra **原样转出**
 * `isWorkMode` / `WorkMode`，使 `chat` 模块出口与既有单测路径不变。
 */
import type { WorkMode } from '@openliri/infra/utils/contracts/workMode';
import type { PlanArtifact } from '@openliri/infra/utils/contracts/planArtifact';
import { PLAN_SURFACE_GUIDANCE } from '@shared/utils/planSurface';

export {
  isWorkMode,
  resolveWorkModeFromMetadata,
} from '@openliri/infra/utils/contracts/workMode';
export type { WorkMode } from '@openliri/infra/utils/contracts/workMode';

/** `plan` 模式追加的系统提示片段 */
export const PLAN_MODE_PROMPT = [
  '【工作模式：Plan（规划）】',
  '当前会话处于只读规划阶段：只允许只读工具；禁止写文件、修改代码或调用任何会产生副作用的变更类工具（写操作会在策略层被拒绝）。',
  '请先调研并产出决策完备的 Markdown 计划，至少包含以下标题章节：目标、范围、关键决策与假设、接口或数据变化、测试与验收（验收标准/验证方式）、风险（中英标题均可）。',
  '计划完成后必须调用 `plan` 工具提交审阅：{"action":"submit","name":"<标题>","plan":"# <标题>\\n..."}（plan 正文需以 # 标题开头并包含上述决策完备章节）。',
  '提交后等待用户批准（用户切换到 do 模式即批准）；在批准前不得声称计划已通过，也不得开始执行。',
  '若用户要求修改，请根据反馈修订计划并再次 submit（revision 会递增；旧版本归档在 plan_artifact.history）；获批后在 do 模式按计划执行。',
  PLAN_SURFACE_GUIDANCE,
].join('\n');

/**
 * 把工作模式应用到系统提示。
 *
 * - `plan` → 在调用方原有 system prompt 之后追加规划要求（原有提示不丢失）；
 *   若当前计划产物带用户修订反馈/拒绝原因，追加可操作的修订指引（#1618）。
 * - `do` / 未提供 → **原样返回**（现行为不变）
 */
export function applyWorkModeToSystemPrompt(
  systemPrompt: string | undefined,
  mode: WorkMode | undefined,
  options?: { planArtifact?: PlanArtifact }
): string | undefined {
  if (mode !== 'plan') {
    return systemPrompt;
  }
  let planPrompt = PLAN_MODE_PROMPT;
  const artifact = options?.planArtifact;
  if (artifact?.status === 'revision_requested' && artifact.feedback) {
    planPrompt +=
      `\n\n【用户修订反馈】${artifact.feedback}\n` +
      '请先基于以上反馈修订当前计划（当前版本见 metadata.planArtifact.markdown），' +
      '完成后再次调用 `plan` 工具 action="submit" 提交审阅；修订后 revision 会递增。';
  } else if (artifact?.status === 'rejected' && artifact.rejectionReason) {
    planPrompt +=
      `\n\n【用户拒绝原因】${artifact.rejectionReason}\n` +
      '请根据拒绝原因调整方案后重新调用 `plan` 工具 action="submit" 提交。';
  }
  return systemPrompt ? `${systemPrompt}\n\n${planPrompt}` : planPrompt;
}
