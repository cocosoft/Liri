/**
 * Doctor 诊断结果类型与格式化/分析（P2 切片 7 / issue #1382）
 *
 * 自 Doctor.ts 抽出以守健康度 800 行阈值；行为逐字不变。
 */
/**
 * 诊断检查结果
 */
export interface DiagnosisResult {
  check: string;
  status: 'pass' | 'warning' | 'fail';
  message: string;
  suggestion?: string;
  fixCommand?: string;
}

/**
 * 系统诊断数据
 */
export interface SystemDiagnosis {
  overallHealth: 'healthy' | 'warning' | 'critical';
  checks: DiagnosisResult[];
  stats: {
    totalChecks: number;
    passedChecks: number;
    warningChecks: number;
    failedChecks: number;
  };
  recommendations: string[];
}

/**
 * 获取健康状态图标
 */
export function getStatusIcon(status: string): string {
  switch (status) {
    case 'pass':
      return '✅';
    case 'warning':
      return '⚠️';
    case 'fail':
      return '❌';
    default:
      return '❓';
  }
}

/**
 * 获取健康状态文本
 */
export function getHealthStatusText(status: string): string {
  switch (status) {
    case 'healthy':
      return '健康';
    case 'warning':
      return '警告';
    case 'critical':
      return '严重';
    default:
      return '未知';
  }
}

/**
 * 生成状态概览文本
 */
export function formatDiagnosisOverview(diagnosis: SystemDiagnosis): string {
  return [
    `总体健康状态: ${getHealthStatusText(diagnosis.overallHealth)}`,
    `检查项总数: ${diagnosis.stats.totalChecks}`,
    `通过: ${diagnosis.stats.passedChecks} | 警告: ${diagnosis.stats.warningChecks} | 失败: ${diagnosis.stats.failedChecks}`,
  ].join('\n');
}

/**
 * 生成详细结果文本
 */
export function formatDetailedResults(checks: DiagnosisResult[]): string {
  return checks
    .map((check) => {
      const line = `${getStatusIcon(check.status)} ${check.check}: ${check.message}`;
      if (check.suggestion) {
        return line + `\n   建议: ${check.suggestion}`;
      }
      return line;
    })
    .join('\n');
}

/**
 * 分析诊断结果
 */
export function analyzeDiagnosisResults(
  checks: DiagnosisResult[]
): SystemDiagnosis {
  const stats = {
    totalChecks: checks.length,
    passedChecks: checks.filter((c) => c.status === 'pass').length,
    warningChecks: checks.filter((c) => c.status === 'warning').length,
    failedChecks: checks.filter((c) => c.status === 'fail').length,
  };

  let overallHealth: 'healthy' | 'warning' | 'critical' = 'healthy';
  if (stats.failedChecks > 0) {
    overallHealth = 'critical';
  } else if (stats.warningChecks > 0) {
    overallHealth = 'warning';
  }

  const recommendations = checks
    .filter((c) => c.status !== 'pass' && c.suggestion)
    .map((c) => c.suggestion!);

  return { overallHealth, checks, stats, recommendations };
}

/**
 * 基于 DoctorCheck.ts 获取真实系统基础数据
 */
export function getDoctorCheckResults(): DiagnosisResult[] {
  return runDoctorChecks().map((check: DoctorCheck) => ({
    check: check.name,
    status:
      check.status === 'ok'
        ? 'pass'
        : check.status === 'warning'
          ? 'warning'
          : 'fail',
    message: check.message,
    suggestion: check.suggestion,
  }));
}

/**
 * /doctor 命令 - 系统诊断
 */

export interface DoctorCheck {
  name: string;
  status: 'ok' | 'warning' | 'error';
  message: string;
  suggestion?: string;
}

export function runDoctorChecks(): DoctorCheck[] {
  const checks: DoctorCheck[] = [];

  checks.push({
    name: 'Node.js',
    status: process.version ? 'ok' : 'error',
    message: `v${process.version}`,
  });

  checks.push({
    name: 'Platform',
    status: 'ok',
    message: `${process.platform} ${process.arch}`,
  });

  checks.push({
    name: 'CWD',
    status: 'ok',
    message: process.cwd(),
  });

  const memUsage = process.memoryUsage();
  const heapMB = Math.round(memUsage.heapUsed / 1024 / 1024);
  checks.push({
    name: 'Memory',
    status: heapMB > 500 ? 'warning' : 'ok',
    message: `${heapMB} MB heap used`,
    suggestion:
      heapMB > 500 ? 'Consider increasing --max-old-space-size' : undefined,
  });

  const uptimeMin = Math.round(process.uptime() / 60);
  checks.push({
    name: 'Uptime',
    status: 'ok',
    message: `${uptimeMin} min`,
  });

  return checks;
}

export function formatDoctorReport(checks: DoctorCheck[]): string {
  const statusIcon = { ok: '✓', warning: '⚠', error: '✗' };

  return checks
    .map((c) => {
      const line = `${statusIcon[c.status]} ${c.name}: ${c.message}`;
      return c.suggestion ? `${line}\n   → ${c.suggestion}` : line;
    })
    .join('\n');
}
