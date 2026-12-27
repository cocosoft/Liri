import { createPackageEslintConfig } from './eslint.package-preset.js';

// 2026-12-27（P1-3 切片 5）：MCP CLI 用户输出面使用 console（Logger 会改变 CLI 输出格式）。
// 仅按精确路径放行 no-console，不放宽到整个包。
export default createPackageEslintConfig('service', {
  extraEntries: [
    {
      files: ['packages/service/src/mcp/cli/mcpCommand.ts'],
      rules: { 'no-console': 'off' },
    },
  ],
});
