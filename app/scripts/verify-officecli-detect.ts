/**
 * 验证脚本：确认 OfficeCLI 检测链路已修复
 * 用法：bun run app/scripts/verify-officecli-detect.ts
 */
import {
  detectOfficeCLI,
  resolveNativeBinary,
  buildOfficeCLIMcpConfig,
} from '@openliri/office/doc/detection/OfficeCLIDetector';

const bin = resolveNativeBinary();
console.log('[1] resolveNativeBinary() =>', bin);

const info = await detectOfficeCLI();
console.log('[2] detectOfficeCLI() =>', JSON.stringify(info));

const cfg = buildOfficeCLIMcpConfig(
  info.installed ? info : { installed: true }
);
console.log('[3] mcp command =>', cfg.command, '| args:', cfg.args.join(' '));

const ok =
  bin !== null &&
  info.installed === true &&
  !info.incompatible &&
  cfg.command === bin &&
  !cfg.command.toLowerCase().endsWith('.cmd');

console.log(ok ? '\nRESULT: PASS — 完整模式可进入' : '\nRESULT: FAIL');
process.exit(ok ? 0 : 1);
