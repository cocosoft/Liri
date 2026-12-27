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
 * 技能运维 —— **服务层端口**（2026-09-30 台账 D-126，`R00-003` P6-b / G6-a）
 *
 * **为什么需要**：`infrastructure/http/handlers/skills-handlers.ts`（**service**）原先动态导入
 * `constants/systemPromptSections`（**infra**）取 `reloadUserSkills()`；该实现已**迁入 `skills`（app）**
 * ⇒ 若 handler 直连即为 `service -> app` 违规 ⇒ 改经本端口 + `CoreAPI` **单入口**取用
 * （`runtime -> skills` 属**既有 sanctioned 缝 ①**，**不新增对**），编排内聚在 `CoreAPIImpl`。
 *
 * ⚠️ 端口**禁止引用 app 类型**（`R00-001` 连类型导入也计）—— 本端口无 app 类型出参，故无需投影。
 */

import type { ThirdPartySkillAdapterPort } from './thirdPartySkillPorts';

/** 技能辅助能力端口（2026-12-27 P1-2 切片 15，由组合根注入） */
export interface SkillsHelperOps {
  getClawHubSkillAdapter(): Promise<ThirdPartySkillAdapterPort>;
  validateSkillId(id: string): Promise<string | null>;
  sanitizeSkillId(name: string): Promise<string>;
  skillMdRequiresApproval(skillMdText: string): Promise<boolean>;
  parseSkillFrontmatter(content: string): Promise<{
    frontmatter?: { description?: string | undefined } | undefined;
  }>;
}

/** 技能登记项（列表展示所需最小字段） */
export interface SkillRegistryEntryDto {
  name: string;
  description: string;
  version: string;
  source?: string;
}

/** 内置 prompt 技能内容（`handleSystemSkillContent` 回退路径） */
export interface BuiltinSkillPromptContentDto {
  content: string;
  name: string;
  description: string;
  version: string;
}

/** 技能运维端口 */
export interface SkillsOpsPort {
  /** 原 `reloadUserSkills()`（用户技能写盘/导入后，重载到运行时 registry + 刷新注入服务） */
  reloadUserSkills(): Promise<void>;
  /** 启停/切换后刷新技能注入缓存 */
  refreshSkillInjection(): Promise<void>;
  /** 技能质量读数（已按技能汇总的遥测行） */
  getSkillUsageStats(): Promise<unknown[]>;
  /** 单会话技能质量分析 */
  analyzeSkillSessionQuality(
    sessionId: string,
    events: unknown
  ): Promise<unknown>;
  /** 列出可执行技能包（只读登记，不执行） */
  loadExecutableSkillPacks(): Promise<unknown>;
  /** 技能登记表条目（`skillRegistry.getAll` 的最小投影） */
  getRegistrySkills(includeDisabled: boolean): Promise<SkillRegistryEntryDto[]>;
  /** prompt 类内置技能正文；非 prompt / 不存在返回 null */
  getBuiltinSkillPromptContent(
    skillId: string
  ): Promise<BuiltinSkillPromptContentDto | null>;
}
