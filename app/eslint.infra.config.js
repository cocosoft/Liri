import { createPackageEslintConfig } from './eslint.package-preset.js';

// 2026-12-27（P1-3 切片 5）：以下文件属合法的控制台输出面（CLI 用户输出 /
// 报告与诊断打印 / Logger 自身实现），使用 Logger 会改变用户可见输出格式。
// 仅按精确路径放行 no-console，不放宽到整个包。
export default createPackageEslintConfig('infra', {
  extraEntries: [
    {
      files: [
        'packages/infra/src/memory/cli/MemoryCLI.ts',
        'packages/infra/src/chronos/cli/ChronosCLI.ts',
        'packages/infra/src/monitoring/performance/PerformanceAnalyzer.ts',
        'packages/infra/src/performance/test-performance.ts',
        'packages/infra/src/performance/StartupReportService.ts',
        'packages/infra/src/performance/analyze-bottlenecks.ts',
        'packages/infra/src/security/audit/DeliveryAuditReport.ts',
        'packages/infra/src/monitoring/logs/Logger.ts',
        'packages/infra/src/monitoring/exporters/ConsoleExporter.ts',
        'packages/infra/src/utils/debug.ts',
        'packages/infra/src/utils/startupProfiler.ts',
        'packages/infra/src/utils/errorHintManager.ts',
      ],
      rules: { 'no-console': 'off' },
    },
  ],
});
