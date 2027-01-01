/**
 * 权限管理�?
 * 管理用户权限，控制工具和功能的访�?
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
// B7 解环（2026-11-01）：枚举下沉 common；规则来源改注入（见 ./permissionRuleSource）
import { PermissionBehavior } from '@openliri/infra/common';
import { readMainPermissionRules } from './permissionRuleSource.js';

const logger = getLogger('PermissionManager');

/**
 * 权限类型
 */
export enum PermissionType {
  /**
   * 工具权限
   */
  TOOL = 'tool',
  /**
   * 功能权限
   */
  FEATURE = 'feature',
  /**
   * 资源权限
   */
  RESOURCE = 'resource',
  /**
   * 操作权限
   */
  OPERATION = 'operation',
  /**
   * 自定义权�?
   */
  CUSTOM = 'custom',
}

/**
 * 安全模块权限规则
 *
 * @remarks 这是 security 模块的本地权限规则类型，与 @openliri/infra/permission/types/PermissionRule
 * 中的领域模型不同。本类型专注于安全模块内部的条件判断与权限控制。
 * 模块间数据交换应使用 permission/types/PermissionRule 的规范类型。
 */
export interface PermissionRule {
  /**
   * 规则ID
   */
  id: string;
  /**
   * 权限类型
   */
  type: PermissionType;
  /**
   * 权限名称
   */
  name: string;
  /**
   * 是否允许
   */
  allowed: boolean;
  /**
   * 规则描述
   */
  description?: string;
  /**
   * 条件
   */
  condition?: (context: any) => boolean;
  /**
   * 过期时间
   */
  expiresAt?: Date;
  /**
   * 创建时间
   */
  createdAt: Date;
}

/**
 * 权限上下�?
 */
export interface PermissionContext {
  /**
   * 用户ID
   */
  userId?: string;
  /**
   * 角色
   */
  roles?: string[];
  /**
   * 工具名称
   */
  toolName?: string;
  /**
   * 功能名称
   */
  featureName?: string;
  /**
   * 资源名称
   */
  resourceName?: string;
  /**
   * 操作名称
   */
  operationName?: string;
  /**
   * 自定义数�?
   */
  [key: string]: any;
}

/**
 * 权限管理视图（T-①05 D1 改名消歧）
 *
 * 原名 `PermissionManager`，与 `permission/PermissionManager.ts`（主权限管理器）**同名**易混。
 * 边界（PERM-3，2027-01-02）：本类仅是安全模块的**只读同步视图/兼容查询**
 * （与主模块共用同一规则存储，见 `syncRulesFromMainModule()`），**不是工具执行授权入口**；
 * 工具/文件/MCP 执行授权必须走 `@openliri/infra/permission` 的
 * `authorizeToolCall` / `checkPermissionForTool`。
 */
export class SecurityPermissionView {
  private static instance: SecurityPermissionView;
  private rules: Map<string, PermissionRule> = new Map();
  private defaultAllow: boolean = true;
  /** 主模块 deny 规则是否已同步成功 */
  private rulesSynced = false;
  private rulesSyncAttempted = false;
  private lastSyncAt = 0;
  /** 上一次由主模块同步写入的规则 id（重同步时先移除，避免撤销残留） */
  private syncedRuleIds = new Set<string>();
  private warnedMissingSource = false;
  private readonly resyncIntervalMs: number;

  constructor(defaultAllow: boolean = true, resyncIntervalMs: number = 5000) {
    this.defaultAllow = defaultAllow;
    this.resyncIntervalMs = resyncIntervalMs;
    // P0-3：从主权限模块（permission_rules.json）同步 deny 规则，消除"空壳恒放行"。
    //
    // ⚠️ 历史上这里是**构造期**同步，而 `security ↔ permission` 是循环依赖 ⇒ 成败取决于
    // import 求值顺序（实测过 `Cannot access 'RuleManager' before initialization`，异常被
    // catch 吞掉 ⇒ 静默退回默认放行）。2026-10-20 先改成**首次判定时惰性同步**；
    // 2026-11-01（B7）进一步把规则来源改为**注入端口**（`./permissionRuleSource`，
    // 由 `bootstrap/preflight.wireSecurityDeps` 接 `RuleManager.loadRules`）⇒
    // `security → permission` 的静态依赖被彻底移除，环消失，且"未接入"会显式告警。
  }

  /**
   * 惰性同步主模块 deny 规则（幂等）
   *
   * 所有**读取规则**的入口都先调本方法 ⇒ 判定永远发生在同步之后；
   * 失败时只尝试一次（与改造前的"构造期一次性尝试"同口径），不每次判定都刷 warn。
   */
  private ensureRulesSynced(): void {
    const now = Date.now();
    if (this.rulesSynced && now - this.lastSyncAt < this.resyncIntervalMs) {
      return;
    }
    this.rulesSyncAttempted = true;
    const ok = this.syncRulesFromMainModule();
    if (ok) {
      this.rulesSynced = true;
      this.lastSyncAt = now;
    } else {
      // 失败/缺失源：保留上一次成功同步的 deny 规则，并允许下次检查重试
      this.rulesSynced = false;
    }
  }

  /**
   * P0-3：同步主权限模块的 deny 规则（只读），使本管理器能拒绝已配置禁止的工具。
   * 主模块为异步决策链路（ChatManager 工具执行门禁），本管理器为 SecurityIntegration 的同步补充视图；
   * 两者共用同一规则存储，杜绝双实现规则不一致。
   */
  private syncRulesFromMainModule(): boolean {
    try {
      const mainRules = readMainPermissionRules();
      if (mainRules === null) {
        // 未注入 ⇒ 显式披露（仅首次告警；保留上一次成功同步的 deny 规则）
        if (!this.warnedMissingSource) {
          logger.warn(
            '主权限模块规则源未接入 ⇒ 保持默认行为（请确认 bootstrap 的 wireSecurityDeps 已执行）'
          );
          this.warnedMissingSource = true;
        }
        return false;
      }
      this.warnedMissingSource = false;
      for (const id of this.syncedRuleIds) {
        this.rules.delete(id);
      }
      this.syncedRuleIds.clear();
      for (const [index, rule] of mainRules.entries()) {
        if (rule.behavior !== PermissionBehavior.DENY || !rule.toolName) {
          continue;
        }
        // 指纹/工作区限定规则无法在本补充视图安全求值：跳过而非降级成工具级 deny
        if (rule.inputFingerprint || rule.workspaceRoot) continue;

        const pattern = rule.contentPattern;
        const id = pattern
          ? `deny:${rule.toolName}:pattern:${index}`
          : `deny:${rule.toolName}`;
        const condition = pattern
          ? (context: PermissionContext): boolean => {
              try {
                const regex = new RegExp(pattern);
                const command = (context as { command?: unknown } | undefined)
                  ?.command;
                const text =
                  typeof command === 'string'
                    ? command
                    : JSON.stringify(context ?? {});
                return regex.test(text);
              } catch {
                // fail-closed：本视图同步的均为 deny 规则，非法正则按命中处理
                return true;
              }
            }
          : undefined;
        this.rules.set(id, {
          id,
          type: PermissionType.TOOL,
          name: rule.toolName,
          allowed: false,
          description: pattern
            ? `Deny ${rule.toolName} (pattern: ${pattern})`
            : `Deny ${rule.toolName}`,
          ...(condition ? { condition } : {}),
          createdAt: new Date(),
        });
        this.syncedRuleIds.add(id);
      }
      if (this.rules.size > 0) {
        logger.info(`已从主权限模块同步 ${this.rules.size} 条 deny 规则`);
      }
      return true;
    } catch (error) {
      logger.warn('从主权限模块同步规则失败（保持默认行为）', {
        error: String(error),
      });
      return false;
    }
  }

  public static getInstance(): SecurityPermissionView {
    if (!SecurityPermissionView.instance) {
      SecurityPermissionView.instance = new SecurityPermissionView();
    }
    return SecurityPermissionView.instance;
  }

  /**
   * 初始化权限管理器
   */
  async init(): Promise<void> {
    try {
      logger.info('Initializing permission manager');
      // 可以从配置或数据库加载规�?
      this.loadDefaultRules();
      logger.info('Permission manager initialized');
    } catch (error) {
      void handleError(error, {
        module: 'security:permMgr',
        action: '初始化权限管理器失败',
      });
      throw error;
    }
  }

  /**
   * 加载默认规则
   */
  private loadDefaultRules(): void {
    // 添加默认规则
    this.addRule({
      id: 'default-tool-allow',
      type: PermissionType.TOOL,
      name: '*',
      allowed: this.defaultAllow,
      description: 'Default tool permission',
      createdAt: new Date(),
    });

    this.addRule({
      id: 'default-feature-allow',
      type: PermissionType.FEATURE,
      name: '*',
      allowed: this.defaultAllow,
      description: 'Default feature permission',
      createdAt: new Date(),
    });
  }

  /**
   * 添加权限规则
   * @param rule 权限规则
   */
  addRule(rule: PermissionRule): void {
    this.rules.set(rule.id, rule);
    logger.info(`Added permission rule: ${rule.id}`);
  }

  /**
   * 移除权限规则
   * @param ruleId 规则ID
   */
  removeRule(ruleId: string): void {
    if (this.rules.has(ruleId)) {
      this.rules.delete(ruleId);
      logger.info(`Removed permission rule: ${ruleId}`);
    } else {
      logger.warn(`Permission rule ${ruleId} not found`);
    }
  }

  /**
   * 检查权�?
   * @param type 权限类型
   * @param name 权限名称
   * @param context 权限上下�?
   */
  checkPermission(
    type: PermissionType,
    name: string,
    context: PermissionContext = {}
  ): boolean {
    // 判定前先确保主模块 deny 规则已同步（惰性、幂等；见 `ensureRulesSynced()`）
    this.ensureRulesSynced();
    // 查找匹配的规则（condition 抛异常按 fail-closed 拒绝）
    let conditionError = false;
    const matchingRules = Array.from(this.rules.values()).filter((rule) => {
      if (rule.type !== type) return false;
      if (rule.name !== '*' && rule.name !== name) return false;
      if (rule.expiresAt && rule.expiresAt < new Date()) return false;
      if (rule.condition) {
        try {
          if (!rule.condition(context)) return false;
        } catch (error) {
          conditionError = true;
          logger.warn('权限规则条件执行异常（fail-closed）', {
            ruleId: rule.id,
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        }
      }
      return true;
    });
    if (conditionError) {
      logger.warn(
        `Permission check for ${type}:${name} - denied (condition error, fail-closed)`
      );
      return false;
    }

    // 按ID排序，确保规则的一致�?
    matchingRules.sort((a, b) => a.id.localeCompare(b.id));

    // 如果有匹配的规则，返回最后一个规则的结果
    if (matchingRules.length > 0) {
      const lastRule = matchingRules[matchingRules.length - 1];
      logger.debug(
        `Permission check for ${type}:${name} - ${lastRule.allowed ? 'allowed' : 'denied'} (rule: ${lastRule.id})`
      );
      return lastRule.allowed;
    }

    // 如果没有匹配的规则，返回默认�?
    logger.debug(
      `Permission check for ${type}:${name} - ${this.defaultAllow ? 'allowed' : 'denied'} (default)`
    );
    return this.defaultAllow;
  }

  /**
   * 检查工具权�?
   * @param toolName 工具名称
   * @param context 权限上下�?
   */
  checkToolPermission(
    toolName: string,
    context: PermissionContext = {}
  ): boolean {
    return this.checkPermission(PermissionType.TOOL, toolName, context);
  }

  /**
   * 检查功能权�?
   * @param featureName 功能名称
   * @param context 权限上下�?
   */
  checkFeaturePermission(
    featureName: string,
    context: PermissionContext = {}
  ): boolean {
    return this.checkPermission(PermissionType.FEATURE, featureName, context);
  }

  /**
   * 检查资源权�?
   * @param resourceName 资源名称
   * @param context 权限上下�?
   */
  checkResourcePermission(
    resourceName: string,
    context: PermissionContext = {}
  ): boolean {
    return this.checkPermission(PermissionType.RESOURCE, resourceName, context);
  }

  /**
   * 检查操作权�?
   * @param operationName 操作名称
   * @param context 权限上下�?
   */
  checkOperationPermission(
    operationName: string,
    context: PermissionContext = {}
  ): boolean {
    return this.checkPermission(
      PermissionType.OPERATION,
      operationName,
      context
    );
  }

  /**
   * 检查自定义权限
   * @param customName 自定义权限名�?
   * @param context 权限上下�?
   */
  checkCustomPermission(
    customName: string,
    context: PermissionContext = {}
  ): boolean {
    return this.checkPermission(PermissionType.CUSTOM, customName, context);
  }

  /**
   * 获取所有规�?
   */
  getRules(): PermissionRule[] {
    this.ensureRulesSynced();
    return Array.from(this.rules.values()).map((rule) => ({ ...rule }));
  }

  /**
   * 获取规则数量
   */
  getRuleCount(): number {
    this.ensureRulesSynced();
    return this.rules.size;
  }

  /**
   * 获取规则
   * @param ruleId 规则ID
   */
  getRule(ruleId: string): PermissionRule | undefined {
    this.ensureRulesSynced();
    const rule = this.rules.get(ruleId);
    return rule ? { ...rule } : undefined;
  }

  /**
   * 更新规则
   * @param ruleId 规则ID
   * @param updates 更新内容
   */
  updateRule(ruleId: string, updates: Partial<PermissionRule>): void {
    const rule = this.rules.get(ruleId);
    if (rule) {
      const updatedRule = {
        ...rule,
        ...updates,
      };
      this.rules.set(ruleId, updatedRule);
      logger.info(`Updated permission rule: ${ruleId}`);
    } else {
      logger.warn(`Permission rule ${ruleId} not found`);
    }
  }

  /**
   * 清除所有规�?
   */
  clearRules(): void {
    this.rules.clear();
    logger.info('Cleared all permission rules');
  }

  /**
   * 导出规则
   */
  exportRules(): PermissionRule[] {
    this.ensureRulesSynced();
    return Array.from(this.rules.values()).map((rule) => ({ ...rule }));
  }

  /**
   * 导入规则
   * @param rules 规则列表
   */
  importRules(rules: PermissionRule[]): void {
    for (const rule of rules) {
      this.addRule(rule);
    }
    logger.info(`Imported ${rules.length} permission rules`);
  }

  /**
   * 停止权限管理�?
   */
  async stop(): Promise<void> {
    try {
      logger.info('Stopping permission manager');
      this.clearRules();
      logger.info('Permission manager stopped');
    } catch (error) {
      void handleError(error, {
        module: 'security:permMgr',
        action: '停止权限管理器失败',
      });
      throw error;
    }
  }

  /**
   * 获取默认权限
   */
  getDefaultAllow(): boolean {
    return this.defaultAllow;
  }

  /**
   * 设置默认权限
   * @param defaultAllow 默认是否允许
   */
  setDefaultAllow(defaultAllow: boolean): void {
    this.defaultAllow = defaultAllow;
    logger.info(`Set default allow to ${defaultAllow}`);
  }
}
