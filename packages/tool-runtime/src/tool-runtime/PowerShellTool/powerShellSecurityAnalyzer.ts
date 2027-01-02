// PowerShell 安全分析器（Task 4 文件拆分：从 PowerShellTool.ts 抽出，保留原导出路径兼容）
import { configManager } from '@openliri/infra/config';
import type { PermissionConfig } from '@openliri/infra/config/types';
import { POWERSHELL_DELETION_ALIASES } from '@openliri/infra/security';

/**
 * PowerShell 安全分析器
 *
 * 提供多层次的 PowerShell 命令安全检查
 */
export class PowerShellSecurityAnalyzer {
  private dangerousPatterns: Array<{
    pattern: RegExp;
    riskLevel: 'low' | 'medium' | 'high' | 'critical';
    behavior: 'allow' | 'ask' | 'deny';
    message: string;
    name: string;
  }>;

  constructor() {
    // 从用户配置加载自定义黑名单，合并到危险模式列表
    const customBlacklistPatterns = this.loadCustomBlacklistPatterns();

    this.dangerousPatterns = [
      // P0 紧急新增：Remove-Item 别名全覆盖
      {
        name: 'recursive_deletion',
        pattern: new RegExp(
          `\\b(?:${POWERSHELL_DELETION_ALIASES.join('|')})\\s+.*(?:-recurse|/s|-r|recurse)`,
          'i'
        ),
        riskLevel: 'high',
        behavior: 'ask',
        message: '检测到递归删除操作，请确认目标和范围',
      },
      {
        name: 'bulk_deletion',
        pattern: new RegExp(
          `\\b(?:${POWERSHELL_DELETION_ALIASES.join('|')})\\s+.*(?:-recurse|/s|-r|/f|-force|force|recurse)`,
          'i'
        ),
        riskLevel: 'high',
        behavior: 'ask',
        message: '检测到批量删除操作，请确认目标和范围',
      },
      {
        name: 'remove_item_generic',
        pattern: new RegExp(
          `\\b(?:${POWERSHELL_DELETION_ALIASES.join('|')})\\s+`,
          'i'
        ),
        riskLevel: 'medium',
        behavior: 'ask',
        message: '检测到文件删除操作，请确认目标和范围',
      },
      {
        name: 'registry_deletion',
        pattern: /remove-item\s+[-/]?(?:path|literalpath)\s+['"]?hklm:/i,
        riskLevel: 'high',
        behavior: 'deny',
        message: '禁止删除注册表项',
      },
      {
        name: 'system_file_deletion',
        pattern:
          /remove-item\s+[-/]?([cC]:\\windows|[cC]:\\program\s*files|\/var|\/usr)/i,
        riskLevel: 'critical',
        behavior: 'deny',
        message: '禁止删除系统文件',
      },
      {
        name: 'format_command',
        pattern: /format-(?:volume|drive)\s+/i,
        riskLevel: 'critical',
        behavior: 'deny',
        message: '禁止格式化操作',
      },
      {
        name: 'stop_critical_service',
        pattern:
          /stop-service\s+[-/]?(?:name|displayname)\s+['"]?(?:windows\s*update|bits|event\s*log|wuauserv)/i,
        riskLevel: 'high',
        behavior: 'deny',
        message: '禁止停止关键服务',
      },
      {
        name: 'firewall_modification',
        pattern: /(?:set|remove)-netfirewall(?:rule|profile)/i,
        riskLevel: 'high',
        behavior: 'ask',
        message: '防火墙修改需要确认',
      },
      {
        name: 'user_creation',
        pattern: /new-localuser|net\s+user\s+\/add/i,
        riskLevel: 'high',
        behavior: 'ask',
        message: '创建用户账户需要确认',
      },
      {
        name: 'password_reset',
        pattern: /net\s+user\s+.*\s+\/setpassword/i,
        riskLevel: 'high',
        behavior: 'ask',
        message: '密码重置需要确认',
      },
      {
        name: 'scheduled_task_creation',
        pattern: /register-scheduledtask|schtasks\s+\/create/i,
        riskLevel: 'medium',
        behavior: 'ask',
        message: '创建计划任务需要确认',
      },
      {
        name: 'service_creation',
        pattern: /new-service\s+[-/]?name/i,
        riskLevel: 'medium',
        behavior: 'ask',
        message: '创建服务需要确认',
      },
      {
        name: 'remote_connection',
        pattern:
          /(?:new-pssession|enter-pssession|invoke-command).*-(?:computername|sessionname)/i,
        riskLevel: 'medium',
        behavior: 'ask',
        message: '远程连接需要确认',
      },
      {
        name: 'download_execution',
        // 2026-10-30（外部建议 #3 取证）：补 `irm` / `iwr` 官方短别名 —— 原模式只认长名与
        // curl/wget，实测 `iwr https://… -OutFile a.ps1` 这类最常见写法**零命中**。
        pattern:
          /\b(?:irm|iwr|invoke-webrequest|invoke-restmethod|curl|wget)\b.*[-/]?(?:outfile|saveas)/i,
        riskLevel: 'medium',
        behavior: 'ask',
        message: '下载并执行需要确认',
      },
      {
        name: 'registry_modification',
        pattern: /set-itemproperty\s+[-/]?path\s+['"]?hklm:/i,
        riskLevel: 'medium',
        behavior: 'ask',
        message: '注册表修改需要确认',
      },
      {
        name: 'process_kill',
        pattern:
          /stop-process\s+[-/]?(?:name|id)\s+['"]?(?:system|csrss|lsass|smss|winlogon)/i,
        riskLevel: 'critical',
        behavior: 'deny',
        message: '禁止终止系统关键进程',
      },
      {
        name: 'disk_partition',
        pattern: /(?:clear|rescan|update|repair)-disk/i,
        riskLevel: 'high',
        behavior: 'ask',
        message: '磁盘操作需要确认',
      },
      {
        name: 'boot_modification',
        pattern: /bcdedit|bootrec/i,
        riskLevel: 'high',
        behavior: 'ask',
        message: '启动配置修改需要确认',
      },
      // V7 修复：补充 PowerShell 危险命令（安全审计发现）
      {
        name: 'invoke_expression',
        // 2026-10-30（外部建议 #3 取证）：原为 `invoke-expression\s+|iex\s+`，要求**尾随空白**
        // ⇒ 最常见的下载执行形态 `irm https://… | iex`（`iex` 在串尾）漏判。改为词边界匹配。
        pattern: /\binvoke-expression\b|\biex\b/i,
        riskLevel: 'critical',
        behavior: 'deny',
        message: '禁止 Invoke-Expression（iex），可执行任意代码',
      },
      {
        name: 'invoke_command',
        pattern: /invoke-command\s+|icm\s+/i,
        riskLevel: 'critical',
        behavior: 'deny',
        message: '禁止 Invoke-Command（icm），可远程执行任意代码',
      },
      {
        name: 'start_process',
        pattern: /start-process\s+|saps\s+/i,
        riskLevel: 'high',
        behavior: 'deny',
        message: '禁止 Start-Process，可启动任意进程',
      },
      {
        name: 'wmi_manipulation',
        pattern:
          /(?:set-wmiinstance|invoke-wmimethod|remove-wmiobject|set-ciminstance|invoke-cimmethod|new-ciminstance|remove-ciminstance)\s+/i,
        riskLevel: 'high',
        behavior: 'deny',
        message: '禁止 WMI/CIM 写操作或方法调用，可修改系统配置',
      },
      {
        name: 'add_type',
        pattern: /add-type\s+/i,
        riskLevel: 'critical',
        behavior: 'deny',
        message: '禁止 Add-Type，可加载任意 .NET 程序集',
      },
      {
        name: 'net_assembly_load',
        pattern: /\[system\.reflection\.assembly\]::load/i,
        riskLevel: 'critical',
        behavior: 'deny',
        message: '禁止反射加载 .NET 程序集',
      },
      // 用户自定义黑名单规则
      ...customBlacklistPatterns,
    ];
  }

  /**
   * 从用户配置加载自定义命令黑名单，转换为危险模式列表
   * @returns 自定义黑名单模式列表
   */
  private loadCustomBlacklistPatterns(): Array<{
    pattern: RegExp;
    riskLevel: 'low' | 'medium' | 'high' | 'critical';
    behavior: 'allow' | 'ask' | 'deny';
    message: string;
    name: string;
  }> {
    try {
      const permission =
        configManager.getConfigValue<PermissionConfig>('permission');
      const blacklist = permission?.customRules?.commandRules?.blacklist;
      if (!blacklist || blacklist.length === 0) return [];

      return blacklist.map((rule, idx) => ({
        name: `custom_blacklist_${idx}`,
        pattern: new RegExp(
          rule.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
          'i'
        ),
        riskLevel: 'high' as const,
        behavior: 'deny' as const,
        message: `用户自定义黑名单拦截: ${rule.pattern}`,
      }));
    } catch {
      return [];
    }
  }

  /**
   * 白名单前置检查：当配置了 whitelist 模式时，只放行匹配白名单的指令
   * @param command 命令字符串
   * @returns 非 null 表示白名单检查结果（null 表示未启用白名单模式）
   */
  private checkWhitelistPreCheck(command: string): {
    safe: boolean;
    behavior: 'allow' | 'ask' | 'deny';
    riskLevel: 'low' | 'medium' | 'high' | 'critical';
    message?: string;
    matchedPatterns: string[];
  } | null {
    try {
      const permission =
        configManager.getConfigValue<PermissionConfig>('permission');
      const rules = permission?.customRules?.commandRules;
      if (!rules || rules.mode !== 'whitelist') return null;

      const whitelistPatterns = rules.whitelist || [];
      const matched = whitelistPatterns.some((r) =>
        command.toLowerCase().includes(r.pattern.toLowerCase())
      );

      if (matched) {
        return {
          safe: true,
          behavior: 'allow',
          riskLevel: 'low',
          matchedPatterns: [],
        };
      }

      return {
        safe: false,
        behavior: 'deny',
        riskLevel: 'high',
        matchedPatterns: [`未匹配白名单规则: ${command}`],
      };
    } catch {
      return {
        safe: false,
        behavior: 'deny',
        riskLevel: 'high',
        matchedPatterns: ['白名单检查异常，已熔断拒绝'],
      };
    }
  }

  /**
   * 分析命令安全性
   */
  analyze(command: string): {
    safe: boolean;
    behavior: 'allow' | 'ask' | 'deny';
    riskLevel: 'low' | 'medium' | 'high' | 'critical';
    message?: string;
    matchedPatterns: string[];
  } {
    if (!command) {
      return {
        safe: true,
        behavior: 'allow',
        riskLevel: 'low',
        matchedPatterns: [],
      };
    }

    const trimmedCommand = command.trim();

    if (!trimmedCommand) {
      return {
        safe: true,
        behavior: 'allow',
        riskLevel: 'low',
        matchedPatterns: [],
      };
    }

    // 前置检查：白名单模式 — 配置了 whitelist 时，只放行匹配的指令
    {
      const preCheck = this.checkWhitelistPreCheck(trimmedCommand);
      if (preCheck) return preCheck;
    }

    const matchedPatterns: string[] = [];
    let highestRiskLevel: 'low' | 'medium' | 'high' | 'critical' = 'low';
    let finalBehavior: 'allow' | 'ask' | 'deny' = 'allow';
    const messages: string[] = [];

    for (const danger of this.dangerousPatterns) {
      if (danger.pattern.test(trimmedCommand)) {
        matchedPatterns.push(danger.name);

        if (this.isHigherRisk(danger.riskLevel, highestRiskLevel)) {
          highestRiskLevel = danger.riskLevel;
        }

        if (danger.behavior === 'deny') {
          finalBehavior = 'deny';
        } else if (danger.behavior === 'ask' && finalBehavior !== 'deny') {
          finalBehavior = 'ask';
        }

        if (danger.message) {
          messages.push(danger.message);
        }
      }
    }

    const safe = finalBehavior === 'allow';

    return {
      safe,
      behavior: finalBehavior,
      riskLevel: highestRiskLevel,
      message: messages.length > 0 ? messages.join('; ') : undefined,
      matchedPatterns,
    };
  }

  /**
   * 比较风险等级
   */
  private isHigherRisk(a: string, b: string): boolean {
    const order = ['low', 'medium', 'high', 'critical'];
    return order.indexOf(a) > order.indexOf(b);
  }
}
