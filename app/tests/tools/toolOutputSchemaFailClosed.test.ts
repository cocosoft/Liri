import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import {
  buildOutputSchemaFailureResult,
  getOutputSchemaViolationMetrics,
  resetOutputSchemaViolationMetrics,
  setOutputSchemaObservationMode,
  TOOL_OUTPUT_SCHEMA_ERROR_CODE,
} from '@openliri/infra/utils/toolContract/outputSchemaValidation';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import type { Tool } from '../../src/tools/types/Tool';

describe('buildOutputSchemaFailureResult', () => {
  it('将违规结果转为结构化失败：保留身份/元数据、清空 data、带错误码', () => {
    const original = {
      success: true,
      data: { count: 'bad' },
      output: 'original-output',
      content: 'original-content',
      executionId: 'exec-1',
      toolName: 'demo_tool',
      executionTime: 12,
      metadata: { traceId: 'trace-1' },
    } as unknown as ToolResult;

    const failed = buildOutputSchemaFailureResult(
      'demo_tool',
      'count: expected number',
      original
    );

    expect(failed.success).toBe(false);
    expect(failed.failureKind).toBe('tool_error');
    expect(failed.status).toBe(ToolExecutionStatus.FAILURE);
    expect(failed.data).toBeNull();
    expect(failed.executionId).toBe('exec-1');
    expect(failed.toolName).toBe('demo_tool');
    expect(failed.executionTime).toBe(12);
    expect(failed.error).toContain('demo_tool');
    expect(failed.error).toContain('count: expected number');
    expect(failed.errorOutput).toBe(failed.error);
    expect(failed.output).toBe(failed.error);
    expect(failed.metadata).toMatchObject({
      traceId: 'trace-1',
      outputSchemaError: 'count: expected number',
      errorCode: TOOL_OUTPUT_SCHEMA_ERROR_CODE,
    });
  });
});

function outputProbeTool(
  data: unknown,
  calls: { count: number }
): Tool {
  return {
    name: 'output_probe_tool',
    description: 'output schema probe',
    params: [],
    outputSchema: z.object({ count: z.number() }),
    isReadOnly: () => true,
    isDestructive: () => false,
    isConcurrencySafe: () => false,
    execute: async () => {
      calls.count += 1;
      return { success: true, data };
    },
    getInfo: () => ({
      name: 'output_probe_tool',
      description: 'output schema probe',
      params: [],
      enabled: true,
      readOnly: true,
      destructive: false,
      concurrencySafe: false,
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'block',
    }),
  } as unknown as Tool;
}

function executeProbe(data: unknown): Promise<ToolResult> {
  const calls = { count: 0 };
  const registry = new ToolRegistry();
  registry.registerTool(outputProbeTool(data, calls));
  return registry.executeTool(
    { toolName: 'output_probe_tool', input: {} },
    {
      sessionId: 'sess-output',
      policyContext: {
        userId: 'user-1',
        userRole: 'owner',
        sessionId: 'sess-output',
      },
    } as never
  );
}

describe('ToolRegistry 出参契约 fail-closed', () => {
  it('合规出参 ⇒ 成功且保留 data', async () => {
    const result = await executeProbe({ count: 3 });
    expect(result.success).not.toBe(false);
    expect(result.data).toEqual({ count: 3 });
    expect(result.failureKind).toBeUndefined();
  });

  it('违规出参 ⇒ success:false + failureKind=tool_error + 结构化错误码', async () => {
    const result = await executeProbe({ count: 'bad' });
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('tool_error');
    expect(result.status).toBe(ToolExecutionStatus.FAILURE);
    expect(result.data).toBeNull();
    expect(String(result.error)).toContain('outputSchema');
    expect(result.metadata).toMatchObject({
      errorCode: TOOL_OUTPUT_SCHEMA_ERROR_CODE,
    });
    expect(typeof result.metadata?.outputSchemaError).toBe('string');
  });

  it('观测模式：违规只记录 metadata/计数，不改变成功结果（可回退 fail-closed）', async () => {
    setOutputSchemaObservationMode(true);
    resetOutputSchemaViolationMetrics();
    try {
      const result = await executeProbe({ count: 'bad' });
      expect(result.success).not.toBe(false);
      expect(result.data).toEqual({ count: 'bad' });
      expect(result.failureKind).toBeUndefined();
      expect(result.metadata?.outputSchemaObserved).toBe(true);
      expect(typeof result.metadata?.outputSchemaError).toBe('string');
      expect(getOutputSchemaViolationMetrics().output_probe_tool).toBe(1);
    } finally {
      setOutputSchemaObservationMode(undefined);
      resetOutputSchemaViolationMetrics();
    }
    // 退出观测模式后恢复 fail-closed
    const strict = await executeProbe({ count: 'bad' });
    expect(strict.success).toBe(false);
    expect(strict.failureKind).toBe('tool_error');
  });

  it('已失败结果携带不合规 data 时保留原失败归因，不被 schema 校验覆盖', async () => {
    const calls = { count: 0 };
    const failedTool = {
      ...(outputProbeTool({ count: 3 }, calls) as unknown as Record<
        string,
        unknown
      >),
      execute: async () => ({
        success: false,
        failureKind: 'permission_denied',
        error: 'original deny',
        data: { count: 'bad' },
      }),
    } as unknown as Tool;
    const registry = new ToolRegistry();
    registry.registerTool(failedTool);
    const result = await registry.executeTool(
      { toolName: 'output_probe_tool', input: {} },
      {
        sessionId: 'sess-output-failed',
        policyContext: {
          userId: 'user-1',
          userRole: 'owner',
          sessionId: 'sess-output-failed',
        },
      } as never
    );
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('permission_denied');
    expect(result.error).toBe('original deny');
  });
});
