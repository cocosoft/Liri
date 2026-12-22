// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话模块默认阈值（P2-1 工具调用账本）。
 *
 * 集中声明在 defaults.ts（lint:consts B 类裸字面量规则允许位置），
 * 避免阈值数字散落在业务逻辑中。
 */

/** 同参数只读调用第 N 次可复用已有结果 */
export const TOOL_CALL_REUSE_AT = 2;
/** 同参数调用第 N 次起注入纠偏提示 */
export const TOOL_CALL_CORRECTION_AT = 3;
/** 同参数调用第 N 次触发收敛 */
export const TOOL_CALL_CONVERGE_AT = 5;
