import { describe, expect, it } from 'bun:test';
import { logRedact } from '../../../packages/infra/src/monitoring/logs/redact/LogRedact';
import { StructuredLogger } from '../../../packages/infra/src/monitoring/logs/StructuredLogger';

describe('结构化日志 JSON 安全脱敏（Codex redaction / 日志可解析性对齐）', () => {
  it('长小数不再被信用卡正则误伤，脱敏后 JSON 可解析', () => {
    const line = JSON.stringify({
      timestamp: '2026-12-25T15:09:43.441Z',
      level: 'info',
      module: 'tokenBudget:calibration',
      message: 'unified:calibration updated',
      meta: { raw: 0.657455123456789, inputTokens: 13808 },
    });
    const redacted = logRedact.redact(line);
    const parsed = JSON.parse(redacted);
    expect(parsed.meta.raw).toBe(0.657455123456789);
    expect(parsed.meta.inputTokens).toBe(13808);
  });

  it('带分隔符卡号仍脱敏；sk- 密钥脱敏', () => {
    const line = JSON.stringify({
      card: '1234-5678-9012-3456',
      key: 'sk-secret123456789',
    });
    const parsed = JSON.parse(logRedact.redact(line));
    expect(parsed.card).toBe('****-****-****');
    expect(parsed.key).toBe('sk-***REDACTED***');
  });

  it('redactJsonValue 递归脱敏字符串并保留数值结构', () => {
    const out = logRedact.redactJsonValue({
      raw: 0.657455123456789,
      nested: {
        api_key: 'api_key: abc123',
        count: 3,
        list: ['sk-abcdefgh1234'],
      },
    });
    expect(out.raw).toBe(0.657455123456789);
    expect(out.nested.count).toBe(3);
    expect(out.nested.api_key).not.toContain('abc123');
    expect(out.nested.list[0]).toBe('sk-***REDACTED***');
    expect(() => JSON.stringify(out)).not.toThrow();
  });

  it('StructuredLogger JSON 输出保持可解析且敏感值已脱敏', () => {
    const written: string[] = [];
    const logger = new StructuredLogger({
      module: 'test:redact',
      traceEnabled: false,
      jsonOutput: true,
      level: 'info' as never,
      fileOutput: false,
      consoleOutput: false,
    });
    const target = logger as unknown as {
      writeToOutputs: (text: string, level: string) => void;
    };
    target.writeToOutputs = (text: string) => {
      written.push(text);
    };
    logger.structured('info' as never, 'unified:calibration updated', {
      raw: 0.657455123456789,
      secret: 'sk-secret123456789',
    });
    expect(written).toHaveLength(1);
    const parsed = JSON.parse(written[0]);
    expect(parsed.data.raw).toBe(0.657455123456789);
    expect(parsed.data.secret).toBe('sk-***REDACTED***');
  });
});
