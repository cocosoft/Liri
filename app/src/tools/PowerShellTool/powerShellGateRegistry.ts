// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PowerShell 安全门**登记表**（2026-11-28，11-26 盘点 §7.6）
 *
 * ## 为什么需要
 * bash 有 `commandGateRegistry`（门顺序 / reason 码 / 是否可豁免 + 对账测试），
 * powershell 此前只有 `evaluatePowerShellSecurity` 单点判定 ⇒ **新增一道判定不会有任何
 * 机制要求登记**，两类 shell 的治理强度不对称。
 *
 * 本表把 powershell 安全链的**门顺序**与**拦截码**声明化，并由
 * `app/tests/tools/powerShellGateRegistry.test.ts` + `lint:tool-interception-reasons`
 * 双向对账（登记 ⇒ 源码存在；源码出现 ⇒ 必须登记）。
 *
 * ## 边界（如实）
 * **控制流没有改**：`evaluatePowerShellSecurity` 仍按原顺序逐个判定；本表是登记 + 防漂移，
 * 不是"用表执行判定"（与 bash 的边界一致）。`sandbox_safe_delete` 是**放行例外**（无拦截码）。
 */

/** powershell 安全链的拦截码（`PowerShellSecurityDecision.code` 的唯一来源） */
export type PowerShellSecurityCode =
  | 'SECURITY_DENIED'
  | 'USER_CONFIRMATION_REQUIRED'
  | 'COMMAND_NOT_ALLOWED'
  | 'SANDBOX_SECURITY_DENIED';

/** 判定点 → 拦截码常量（赋值侧唯一引用来源，禁止在工具里裸写字面量） */
export const PS_GATE_CODES = {
  securityAnalyzerDeny: 'SECURITY_DENIED',
  securityAnalyzerAsk: 'USER_CONFIRMATION_REQUIRED',
  commandWhitelist: 'COMMAND_NOT_ALLOWED',
  sandboxChecker: 'SANDBOX_SECURITY_DENIED',
} as const satisfies Record<string, PowerShellSecurityCode>;

/** 安全门 id（顺序见 {@link PS_GATE_ORDER}） */
export type PsGateId =
  | 'sandbox_safe_delete'
  | 'security_analyzer'
  | 'command_whitelist'
  | 'sandbox_checker';

export interface PsGateSpec {
  id: PsGateId;
  /** 在 `evaluatePowerShellSecurity` 里的判定次序（1 起） */
  order: number;
  /** 该门可能产出的拦截码（放行例外为空） */
  codes: readonly PowerShellSecurityCode[];
  /**
   * "本会话已批准"能否豁免该门的 **ask**（硬拒一律不可豁免）。
   * 仅分析器的 ask 会被审批放行（`buildPowerShellSecurityBlock` 的 `preApproved`）。
   */
  askExemptable: boolean;
  /** 一句话职责 */
  summary: string;
}

export const PS_GATES: Readonly<Record<PsGateId, PsGateSpec>> = {
  sandbox_safe_delete: {
    id: 'sandbox_safe_delete',
    order: 1,
    codes: [],
    askExemptable: false,
    summary:
      '沙箱内临时文件安全删除例外（`_` / `~$` 前缀且 realpath 在工作目录内）⇒ 直接放行',
  },
  security_analyzer: {
    id: 'security_analyzer',
    order: 2,
    codes: ['SECURITY_DENIED', 'USER_CONFIRMATION_REQUIRED'],
    askExemptable: true,
    summary: 'PowerShellSecurityAnalyzer（危险模式 deny / 高风险 ask）',
  },
  command_whitelist: {
    id: 'command_whitelist',
    order: 3,
    codes: ['COMMAND_NOT_ALLOWED'],
    askExemptable: false,
    summary:
      '语句级动词白名单（未受信工作区未命中 ⇒ 硬拒；受信工作区仅放行非危险）',
  },
  sandbox_checker: {
    id: 'sandbox_checker',
    order: 4,
    codes: ['SANDBOX_SECURITY_DENIED'],
    askExemptable: false,
    summary: 'SandboxSecurityChecker 危险命令二次校验（与 bash 同源判据）',
  },
};

/** 执行顺序（由 `order` 派生，避免再维护一份手写序列） */
export const PS_GATE_ORDER: readonly PsGateId[] = (
  Object.values(PS_GATES) as PsGateSpec[]
)
  .slice()
  .sort((a, b) => a.order - b.order)
  .map((gate) => gate.id);

/** 表内登记的全部拦截码（审计：任何新码必须先登记） */
export function listPowerShellGateCodes(): PowerShellSecurityCode[] {
  return PS_GATE_ORDER.flatMap((id) => [...PS_GATES[id].codes]);
}
