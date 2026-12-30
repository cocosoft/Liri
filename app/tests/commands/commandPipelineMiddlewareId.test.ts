/**
 * CommandPipeline 中间件 id 全局唯一与防御性拷贝回归（issue #2534）。
 */
import { describe, expect, it } from 'bun:test';
import {
  CommandPipeline,
  PipelineStage,
  type PipelineHandler,
} from '../../src/commands/pipeline/CommandPipeline';

const noop: PipelineHandler = async (_ctx, next) => {
  await next();
};

describe('CommandPipeline 中间件 id 唯一性（issue #2534）', () => {
  it('跨阶段重复 id 拒绝注册，remove 后状态一致', () => {
    const pipeline = new CommandPipeline();
    pipeline.use({
      id: 'dup',
      stage: PipelineStage.PRE_VALIDATE,
      handler: noop,
      priority: 1,
    });

    expect(() =>
      pipeline.use({
        id: 'dup',
        stage: PipelineStage.EXECUTE,
        handler: noop,
        priority: 1,
      })
    ).toThrow(/already registered/i);

    expect(pipeline.getMiddlewares().map((m) => [m.id, m.stage])).toEqual([
      ['dup', PipelineStage.PRE_VALIDATE],
    ]);
    expect(pipeline.remove('dup')).toBe(true);
    expect(pipeline.getMiddlewares()).toEqual([]);
    expect(pipeline.remove('dup')).toBe(false);
  });

  it('同阶段重复 id 仍拒绝；getMiddlewares 返回副本', () => {
    const pipeline = new CommandPipeline();
    pipeline.use({
      id: 'one',
      stage: PipelineStage.PRE_VALIDATE,
      handler: noop,
      priority: 10,
    });
    expect(() =>
      pipeline.use({
        id: 'one',
        stage: PipelineStage.PRE_VALIDATE,
        handler: noop,
        priority: 5,
      })
    ).toThrow(/already registered/i);

    const middlewares = pipeline.getMiddlewares();
    middlewares[0]!.priority = -1;
    expect(pipeline.getMiddlewares()[0]!.priority).toBe(10);

    pipeline.clear();
    expect(pipeline.getMiddlewares()).toEqual([]);
  });
});
