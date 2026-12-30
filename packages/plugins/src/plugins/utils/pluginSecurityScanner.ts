/**
 * 插件安全扫描器
 * 检测插件中的危险模式和潜在安全风险
 * 参考CC源码 cc_code/backend/utils/plugins/validatePlugin.ts 实现
 */

import { readFile, readdir } from 'fs/promises';
import { join, relative } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('plugins:utils:pluginSecurityScanner');

/**
 * 危险模式类型
 */
export type DangerPattern =
  | 'eval'
  | 'child_process_require'
  | 'child_process_exec'
  | 'fs_path_traversal'
  | 'network_request'
  | 'secret_access'
  | 'shell_injection'
  | 'dynamic_import'
  | 'scan_failed';

/**
 * 风险级别
 */
export type RiskLevel = 'high' | 'medium' | 'low' | 'info';

/**
 * 安全问题
 */
export interface SecurityIssue {
  type: DangerPattern;
  riskLevel: RiskLevel;
  file: string;
  line?: number;
  code?: string;
  description: string;
  suggestion?: string;
}

/**
 * 安全扫描结果
 */
export interface SecurityScanResult {
  safe: boolean;
  issues: SecurityIssue[];
  summary: {
    high: number;
    medium: number;
    low: number;
    info: number;
  };
  scannedFiles: number;
  scanDuration: number;
  error?: string;
}

/**
 * 危险模式定义
 */
const DANGER_PATTERNS: Array<{
  pattern: RegExp;
  type: DangerPattern;
  riskLevel: RiskLevel;
  description: string;
  suggestion: string;
}> = [
  {
    pattern: /\beval\s*\(/,
    type: 'eval',
    riskLevel: 'high',
    description: '使用eval()执行动态代码，可能导致代码注入攻击',
    suggestion: '避免使用eval()，考虑使用Function构造函数或JSON.parse()替代',
  },
  {
    pattern: /require\s*\(\s*['"]child_process['"]\s*\)/,
    type: 'child_process_require',
    riskLevel: 'high',
    description: '导入child_process模块，可能执行系统命令',
    suggestion: '如果需要执行命令，确保输入经过严格验证',
  },
  {
    pattern: /(exec|execSync|spawn|spawnSync|execFile|execFileSync)\s*\(/,
    type: 'child_process_exec',
    riskLevel: 'high',
    description: '执行系统命令，可能导致命令注入',
    suggestion: '使用参数数组而非字符串，并验证所有输入',
  },
  {
    pattern: /\.\.\/|\.\.\\\/|path\.join\([^)]+\.\.\/|resolve\([^)]+\.\.\//,
    type: 'fs_path_traversal',
    riskLevel: 'medium',
    description: '检测到路径遍历模式，可能访问插件目录外的文件',
    suggestion: '确保路径在插件目录内，使用路径验证函数',
  },
  {
    pattern: /(fetch|axios|request|http\.request|https\.request)\s*\(/,
    type: 'network_request',
    riskLevel: 'medium',
    description: '发起网络请求，可能泄露数据或下载恶意内容',
    suggestion: '确保请求目标是可信的，验证所有响应数据',
  },
  {
    // issue #2234：process.env.X / process.cwd() 均需识别（原正则要求括号仅命中 cwd()）
    pattern: /process\.(?:env|cwd)\b/,
    type: 'secret_access',
    riskLevel: 'low',
    description: '访问进程环境变量，可能包含敏感信息',
    suggestion: '注意不要将敏感信息记录到日志',
  },
  {
    // issue #2234：仅识别 shell 命令替换 $(...)，模板字符串 `${...}` 不再误判
    pattern: /\$\([^)]*\)/,
    type: 'shell_injection',
    riskLevel: 'high',
    description: '检测到shell命令替换，可能导致shell注入',
    suggestion: '避免将用户输入拼接到shell命令中',
  },
  {
    pattern: /import\s*\(\s*['"`]/,
    type: 'dynamic_import',
    riskLevel: 'medium',
    description: '动态导入模块，路径可能在运行时确定',
    suggestion: '确保导入路径是固定的或经过验证的',
  },
];

/**
 * 需要扫描的文件扩展名
 */
const CODE_EXTENSIONS = ['.ts', '.js', '.tsx', '.jsx', '.mjs', '.cjs'];

/**
 * 可跳过的目录（**插件安全扫描专属**：与搜索工具的 `SKIP_DIRS` 取值/用途不同 ⇒ 独立命名）
 */
const PLUGIN_SCAN_SKIP_DIRS = [
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.cache',
];

/**
 * 插件安全扫描器
 */
export class PluginSecurityScanner {
  /**
   * 扫描插件目录（issue #2234：每次调用使用独立状态，失败 fail-closed）
   */
  async scanPluginDir(pluginDir: string): Promise<SecurityScanResult> {
    const startTime = Date.now();
    const issues: SecurityIssue[] = [];
    const scannedFiles = new Set<string>();
    let scanError: string | undefined;

    try {
      await this.scanDirectory(pluginDir, undefined, issues, scannedFiles);
    } catch (error) {
      scanError = error instanceof Error ? error.message : String(error);
      logger.error('Security scan error:', error);
      issues.push({
        type: 'scan_failed',
        riskLevel: 'high',
        file: pluginDir,
        description: `插件安全扫描失败（fail-closed）: ${scanError}`,
        suggestion: '检查插件目录可读性与扫描器错误后重试',
      });
    }

    return this.createResult(startTime, issues, scannedFiles, scanError);
  }

  /**
   * 扫描单个文件
   */
  async scanFile(filePath: string): Promise<SecurityIssue[]> {
    const issues: SecurityIssue[] = [];
    try {
      await this.scanFileInto(filePath, issues);
    } catch (error) {
      logger.error(`Failed to scan file ${filePath}:`, error);
      throw error;
    }
    return issues;
  }

  private async scanFileInto(
    filePath: string,
    issues: SecurityIssue[]
  ): Promise<void> {
    const content = await readFile(filePath, 'utf-8');
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const dangerPattern of DANGER_PATTERNS) {
        const match = line.match(dangerPattern.pattern);
        if (match) {
          issues.push({
            type: dangerPattern.type,
            riskLevel: dangerPattern.riskLevel,
            file: filePath,
            line: i + 1,
            code: line.trim().substring(0, 100),
            description: dangerPattern.description,
            suggestion: dangerPattern.suggestion,
          });
        }
      }
    }
  }

  /**
   * 递归扫描目录
   */
  private async scanDirectory(
    dir: string,
    baseDir: string | undefined,
    issues: SecurityIssue[],
    scannedFiles: Set<string>
  ): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    void (baseDir ? relative(baseDir, dir) : '');

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        if (
          !PLUGIN_SCAN_SKIP_DIRS.includes(entry.name) &&
          !entry.name.startsWith('.')
        ) {
          await this.scanDirectory(
            fullPath,
            baseDir || dir,
            issues,
            scannedFiles
          );
        }
        continue;
      }

      const ext = entry.name.substring(entry.name.lastIndexOf('.'));
      if (CODE_EXTENSIONS.includes(ext)) {
        if (!scannedFiles.has(fullPath)) {
          scannedFiles.add(fullPath);
          await this.scanFileInto(fullPath, issues);
        }
      }
    }
  }

  /**
   * 创建扫描结果
   */
  private createResult(
    startTime: number,
    issues: SecurityIssue[],
    scannedFiles: Set<string>,
    scanError?: string
  ): SecurityScanResult {
    const summary = {
      high: 0,
      medium: 0,
      low: 0,
      info: 0,
    };

    for (const issue of issues) {
      summary[issue.riskLevel]++;
    }

    return {
      safe: !scanError && summary.high === 0 && summary.medium === 0,
      issues,
      summary,
      scannedFiles: scannedFiles.size,
      scanDuration: Date.now() - startTime,
      ...(scanError ? { error: scanError } : {}),
    };
  }

  /**
   * 生成安全报告
   */
  generateReport(result: SecurityScanResult): string {
    const lines: string[] = [];

    lines.push('# 插件安全扫描报告\n');
    lines.push(`扫描时间: ${new Date().toISOString()}`);
    lines.push(`扫描文件数: ${result.scannedFiles}`);
    lines.push(`扫描耗时: ${result.scanDuration}ms\n`);

    lines.push('## 风险摘要\n');
    lines.push(`- 高风险: ${result.summary.high}`);
    lines.push(`- 中风险: ${result.summary.medium}`);
    lines.push(`- 低风险: ${result.summary.low}`);
    lines.push(`- 信息: ${result.summary.info}\n`);

    if (result.safe) {
      lines.push('✅ 未检测到高风险安全问题\n');
    } else {
      lines.push('⚠️ 检测到安全问题，请查看详情\n');
    }

    if (result.issues.length > 0) {
      lines.push('## 详细问题\n');
      for (const issue of result.issues) {
        lines.push(`### ${issue.type} (${issue.riskLevel})`);
        lines.push(
          `- 文件: ${issue.file}${issue.line ? `:${issue.line}` : ''}`
        );
        if (issue.code) {
          lines.push(`- 代码: \`${issue.code}\``);
        }
        lines.push(`- 描述: ${issue.description}`);
        if (issue.suggestion) {
          lines.push(`- 建议: ${issue.suggestion}`);
        }
        lines.push('');
      }
    }

    return lines.join('\n');
  }
}

/**
 * 导出单例
 */
export const pluginSecurityScanner = new PluginSecurityScanner();
