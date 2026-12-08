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
 * 安全模式导出
 */

export {
  DANGEROUS_COMMAND_PATTERNS,
  DANGEROUS_BASE_COMMANDS,
  // U-21（D-3-c 批次⑤，2026-10-17）：统一规则集原仅可从叶子导入 ⇒ 补 barrel 导出
  DELETION_RULES,
  ALL_UNIFIED_RULES,
  // P2-2（2026-11-03）：PowerShell 删除别名单一来源
  POWERSHELL_DELETION_ALIASES,
  // P5（2026-11-11）：auto 模式命令令牌表（硬拦 / 审批两档）迁入危险规则域
  AUTO_MODE_HARD_DENY_TOKENS,
  AUTO_MODE_APPROVAL_TOKENS,
} from './dangerousCommands';
// 2026-11-11：命令等价组归一表（组内任一成员 ⇒ 同组等价写法）
export {
  COMMAND_EQUIVALENCE_GROUPS,
  COMMAND_ALIASES,
  expandTokenAliases,
} from './commandAliases';
// 2026-11-12（P1）：命令语义注册表（单一来源）——审批档令牌与等价组均由它派生
export {
  COMMAND_SPECS,
  approvalTokensFromSpecs,
  denyTokensFromSpecs,
  equivalenceGroupsFromSpecs,
  readonlySubcommandsFor,
} from './commandSpecs';
export type {
  CommandSpec,
  CommandTier,
  OperationKind,
} from './commandSpecs';
// 2026-12-08：git 危险配置面（alias/sshCommand/pager/-c 注入）统一判据
export { isDangerousGitConfigSurface } from './gitCommandPolicy';
export type { UnifiedRulePlatform } from './dangerousCommands';
export {
  INJECTION_PATTERNS,
  IFS_INJECTION_PATTERNS,
  ENV_INJECTION_PATTERNS,
} from './injectionPatterns';
export {
  ZSH_SPECIFIC_PATTERNS,
  ZSH_DANGEROUS_COMMANDS,
  PRIVILEGE_ESCALATION_COMMANDS,
  SPECIAL_CHAR_PATTERNS,
} from './shellSpecific';
export {
  SecurityPatternUpdater,
  getSecurityPatternUpdater,
} from './SecurityPatternUpdater';
export type {
  SecurityPatternEntry,
  PatternUpdateEvent,
  PatternLibraryConfig,
} from './SecurityPatternUpdater';
