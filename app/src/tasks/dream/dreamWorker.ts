/**
 * @deprecated 2026-11-25（`.trae/specs/dream-buddy-wiring.md` P1-1）：本 worker 由
 * `ForkedDreamExecutor` 按**路径**拉起（静态引用天然稀疏，属 CD01 动态入口盲区），
 * 而该执行器本身无构造点 ⇒ 整条链路未被接线。
 *
 * 真实梦境管线为 `packages/dream/src/dream/DreamEngine`（`UnifiedDreamCycle`）。
 * 按 `code-deletion.md` CD05 先标记观察，暂不删除；观察期后仍无消费者再删。
 */
import { parentPort } from 'worker_threads';
import { getRuntimeConfig } from '@openliri/infra/config';

const prompt = getRuntimeConfig<string>('memory.dreamPrompt') || '默认思考主题';
const maxDuration = parseInt(
  getRuntimeConfig<string>('memory.dreamMaxDurationMs') || '30000',
  10
);

if (!parentPort) {
  process.exit(1);
}

const thoughts: string[] = [];
const startTime = Date.now();

function sendThought(content: string): void {
  thoughts.push(content);
  parentPort!.postMessage({ type: 'thought', content });
}

function complete(success: boolean, error?: string): void {
  parentPort!.postMessage({
    thoughts,
    conclusion: error || `梦境思考完成: ${thoughts.length} 轮推理`,
    timestamp: Date.now(),
    durationMs: Date.now() - startTime,
    success,
    error,
  });
}

async function think(): Promise<void> {
  const steps = [
    `分析问题: ${prompt}`,
    '检索相关上下文信息',
    '识别关键约束条件',
    '生成候选方案',
    '评估各方案可行性',
    '选择最优方案',
    '形成最终结论',
  ];

  const interval = Math.min(800, Math.floor(maxDuration / steps.length));

  for (let i = 0; i < steps.length; i++) {
    if (Date.now() - startTime >= maxDuration) {
      sendThought('梦境时间配额耗尽，基于已有思考形成结论');
      break;
    }

    await sleep(interval);
    sendThought(steps[i]);
  }

  complete(true);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

think().catch((err) => {
  complete(false, err.message);
});
