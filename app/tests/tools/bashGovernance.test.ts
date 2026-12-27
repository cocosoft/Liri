import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  BashTool,
  buildBashSpawnEnv,
} from '@openliri/tool-runtime/bash/BashTool';
import { ApprovedCommandRegistry } from '@openliri/infra/permission/ApprovedCommandRegistry';
import {
  REPLACEMENT_CHAR,
  composeShellOutputWithIntegrity,
} from '@openliri/tool-runtime/outputIntegrity';

describe('Phase 41 bash 专项治理', () => {
  it('Windows 默认注入 Python UTF-8 环境，且保留调用方显式覆盖', () => {
    const defaults = buildBashSpawnEnv(undefined, {
      isWindows: true,
      parentEnv: { FOO: '1' },
    });
    expect(defaults.env.PYTHONIOENCODING).toBe('utf-8');
    expect(defaults.env.PYTHONUTF8).toBe('1');

    const explicit = buildBashSpawnEnv(
      { PYTHONIOENCODING: 'gbk', PYTHONUTF8: '0' },
      { isWindows: true, parentEnv: {} }
    );
    expect(explicit.env.PYTHONIOENCODING).toBe('gbk');
    expect(explicit.env.PYTHONUTF8).toBe('0');

    const posix = buildBashSpawnEnv(undefined, {
      isWindows: false,
      parentEnv: {},
    });
    expect(posix.env.PYTHONIOENCODING).toBeUndefined();
    expect(posix.env.PYTHONUTF8).toBeUndefined();
  });

  it('policy_auto_skip_ask 降为 info，script 门日志使用真实 reason', () => {
    const src = readFileSync(
      new URL(
        '../../../packages/tool-runtime/src/tool-runtime/bash/BashTool.ts',
        import.meta.url
      ),
      'utf8'
    );
    expect(src).not.toMatch(
      /logger\.warn\(\s*['"]bash: policy_auto_skip_ask['"]/
    );
    expect(src).toContain("logger.info('bash: policy_auto_skip_ask'");
    // scriptBlock 分支必须读取真实 metadata.reason（probe_script_budget / script_destructive）
    expect(src).toContain("scriptBlock.metadata?.['reason']");
  });

  it('Bash 描述指向写隔离受管 temp，不再误导 %TEMP%', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    try {
      const desc = new BashTool(reg).description;
      expect(desc).not.toContain('%TEMP%');
      expect(desc).toContain('~/.pyapp/temp');
    } finally {
      reg.dispose();
    }
  });

  it('输出编码告警日志携带源数据歧义字段（Bash / PowerShell 同型）', () => {
    const bash = readFileSync(
      new URL(
        '../../../packages/tool-runtime/src/tool-runtime/bash/BashTool.ts',
        import.meta.url
      ),
      'utf8'
    );
    const pwsh = readFileSync(
      new URL(
        '../../../packages/tool-runtime/src/tool-runtime/PowerShellTool/PowerShellTool.ts',
        import.meta.url
      ),
      'utf8'
    );
    expect(bash).toContain(
      'replacementSourceAmbiguous: integrity.replacementSourceAmbiguous'
    );
    expect(pwsh).toContain(
      'replacementSourceAmbiguous: integrity.replacementSourceAmbiguous'
    );
  });

  it('输出完整性提示区分解码损坏与源数据本身含 U+FFFD', () => {
    const { output, integrity } = composeShellOutputWithIntegrity({
      stdout: `日志里本来就有 ${REPLACEMENT_CHAR}`,
      stderr: '',
      truncatedStreams: [],
    });
    expect(integrity.encodingDamaged).toBe(true);
    expect(integrity.replacementSourceAmbiguous).toBe(true);
    expect(output).toContain('源数据');
    expect(output).toContain('可能');
    // 保留既有可操作出路
    expect(output).toContain('chcp 65001');
    expect(output).toContain('file_read');
  });
});
