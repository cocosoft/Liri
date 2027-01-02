// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * research-handlers.ts — 研究模式显式入口（Teamwork P0-3，2026-09-06）
 *
 * POST /v1/research/start { description, sessionId }
 *   - 显式触发候选生成 + 对抗批评编排（区别于 ChatManager 的研究型意图自动分流）；
 *   - 幂等：同一 sessionId 仅允许一个进行中的研究任务；
 *   - 异步执行（不阻塞 HTTP）：结果以 pdca:stage:complete/phase 事件推送前端 SSE，
 *     并记日志；本 handler 不直接落盘会话消息（结果落盘由后续消息通道负责）。
 *   - callModel：复用全局 AI 服务工厂（与 LRTO 默认 executor 同源），
 *     不经 ChatManager——端点自包含，无会话上下文依赖。
 *
 * POST /v1/research/stop { sessionId }（2026-12-02）
 *   - 用户可中止：按 sessionId 找到进行中的编排并 abort；幂等（无任务 ⇒ stopped:false）；
 *   - 中止后 `runResearchTask` 发 `pdca:stage:fail { status: cancelled }`，
 *     前端据此把「编排进行中」判为终态并移除停止入口。
 */
import type http from 'http';
import { LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { sendApiError, sendError, readRequestBody } from './handler-utils';
// C1（2026-09-30 D-104，`tasks` 域 P4）：改经服务层端口
// C1（2026-09-30 D-117，`query` 域静态面）：编排器 / 结果 / 回调**类型位**改经服务层端口镜像
// （原具名导入**不在此处复写** —— 门禁不剥离注释，写了会让「对」复活，见台账 D-77）
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import type {
  CompetitiveOrchestrationResultDto,
  ResearchCallModelDto,
} from '@openliri/service/runtime/api/queryOpsPorts';
import { getRuntimeConfig } from '@openliri/infra/config';

const logger = getLogger('infra:research-handlers');

/** 同 sessionId 进行中研究任务（幂等键 + 中止句柄，进程内；重启后自然失效） */
const activeResearch = new Map<
  string,
  { taskId: string; controller: AbortController }
>();

/**
 * GET /v1/research/status?sessionId=... — 查询该会话是否有进行中的研究编排（2026-12-02）
 *
 * 前端刷新后内存事件流为空，仅凭 SSE 无法恢复「进行中」⇒ 停止入口消失但后端仍在跑。
 * 本端点用**进程内的 activeResearch**（同一事实源）补这一次查询；无任务 ⇒ running:false。
 */
export async function handleResearchStatus(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', LOCAL_REQUEST_BASE_URL);
    const sessionId = url.searchParams.get('sessionId');
    if (!sessionId) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: '缺少 sessionId',
      });
      return;
    }
    const active = activeResearch.get(sessionId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify(
        active
          ? { sessionId, running: true, taskId: active.taskId }
          : { sessionId, running: false }
      )
    );
  } catch (err) {
    sendError(res, err, 500);
  }
}

/**
 * POST /v1/research/start — 启动研究模式编排（异步）
 * 请求体: { description, sessionId }
 * 返回: 202 { taskId, status: 'started' }
 */
export async function handleResearchStart(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readRequestBody(req)) as {
      description?: string;
      sessionId?: string;
    };
    const { description, sessionId } = body;
    if (!description || !sessionId) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: '缺少 description 或 sessionId',
      });
      return;
    }
    if (activeResearch.has(sessionId)) {
      sendApiError(res, {
        status: 409,
        code: 'research_in_progress',
        message: '该会话已有进行中的研究任务',
        details: { sessionId },
      });
      return;
    }

    const taskId = `research_${Date.now().toString(36)}`;
    const controller = new AbortController();
    activeResearch.set(sessionId, { taskId, controller });
    void runResearchTask({
      description,
      sessionId,
      taskId,
      signal: controller.signal,
    })
      .catch(() => {
        /* runResearchTask 内部已兜底 */
      })
      .finally(() => {
        // 只清理自己那条：防止任务结束与新一轮 start 竞争时误删新任务
        if (activeResearch.get(sessionId)?.taskId === taskId) {
          activeResearch.delete(sessionId);
        }
      });

    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ taskId, status: 'started' }));
  } catch (err) {
    sendError(res, err, 500);
  }
}

/**
 * POST /v1/research/stop — 中止该会话进行中的研究编排（2026-12-02）
 * 请求体: { sessionId }
 * 返回 200 { sessionId, stopped, taskId? }；无进行中任务 ⇒ stopped:false（幂等）。
 */
export async function handleResearchStop(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readRequestBody(req)) as {
      sessionId?: string;
    };
    const { sessionId } = body;
    if (!sessionId) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: '缺少 sessionId',
      });
      return;
    }
    const active = activeResearch.get(sessionId);
    if (!active) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessionId, stopped: false }));
      return;
    }
    active.controller.abort();
    logger.info('研究任务中止请求', {
      taskId: active.taskId,
      sessionId,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({ sessionId, stopped: true, taskId: active.taskId })
    );
  } catch (err) {
    sendError(res, err, 500);
  }
}

async function runResearchTask(opts: {
  description: string;
  sessionId: string;
  taskId: string;
  signal: AbortSignal;
}): Promise<void> {
  const { description, sessionId, taskId, signal } = opts;
  const taskOps = await getCoreAPI().getTaskOpsPort();
  const emit = (
    event: 'pdca:stage:phase' | 'pdca:stage:complete' | 'pdca:stage:fail',
    data: Record<string, unknown>
  ) =>
    void taskOps.emitPdcaLiveEvent(
      event,
      { sessionId, taskId },
      // 前端阶段胶囊只认 execute/plan/review/decide；研究编排归入 execute 阶段展示
      // （taskId research_* 前缀 + message 内容可区分研究模式）
      { stage: 'execute', ...data }
    );

  emit('pdca:stage:phase', {
    status: 'running',
    message: '研究模式：生成多视角候选方案并逐一对抗评审',
  });
  try {
    // 全局 AI 服务 callModel（AIService.generate 非流式；与 LRTO 默认 executor 同源）
    const { configManager } = await import('@openliri/infra/config');
    const aiOps = await getCoreAPI().getAiOpsPort();
    const service = await aiOps.createAiService({
      defaultModel: '',
      apiKey: getRuntimeConfig<string>('ai.anthropic.apiKey') || '',
    });
    const makeCallModel = (modelId?: string): ResearchCallModelDto =>
      async function* (messages, callSignal) {
        if (callSignal?.aborted)
          throw new DOMException('Aborted', 'AbortError');
        // 走查修复（2026-09-06）：非流 generate 对思考模型（deepseek-v4-flash）
        // 存在正文恒空问题（思考烧尽预算/非流解析路径与主链不一致）——改走与主聊天链
        // 同语义的流式 service.stream（reasoning 分流为 thinking 事件，正文正常聚合）
        const gen = service.stream(messages as never, modelId, {
          max_tokens: 4000,
        });
        for await (const chunk of gen) {
          // 2026-12-02：中止必须能在**流式中途**生效 —— 每收到一个 chunk 检查一次，
          // 抛错会由 for-await 触发 `gen.return()` 关闭底层流（AIService 不接受 signal，
          // 不能只依赖调用前的检查，否则最长要等整段生成/超时才停）。
          if (callSignal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          const content = (chunk as unknown as { content?: unknown })?.content;
          if (typeof content === 'string' && content) yield { content };
        }
      };
    const callModel = makeCallModel(undefined);
    // P3 role 路由（2026-09-06）：批评用 verifier 角色模型——modelRouter.resolveRole
    // 读任务分工配置 role 字段；未配置返回 '' → verifierCallModel 不注入 → 编排器回退
    // callModel（现状路由，验收 #6 默认兼容）
    const verifierModelId = await aiOps.resolveRoleModel('verifier');
    const verifierCallModel = verifierModelId
      ? makeCallModel(verifierModelId)
      : undefined;
    // P3 role 路由（2026-09-07，Teamwork 收尾）：候选生成用 generator 角色模型——
    // 语义同 verifier：未配置返回 '' → 不注入 → 编排器回退 callModel（验收 #6 默认兼容）
    const generatorModelId = await aiOps.resolveRoleModel('generator');
    const generatorCallModel = generatorModelId
      ? makeCallModel(generatorModelId)
      : undefined;

    const result: CompetitiveOrchestrationResultDto = await (
      await getCoreAPI().getQueryOpsPort()
    ).runCompetitiveOrchestration(description, signal, {
      callModel,
      // A7（2026-10-01）：不再声明 `perspectiveCount` —— 默认值（2，成本护栏）的
      // 单一事实源在编排器构造器内，本处只供上下文相关件（callModel + 角色模型 + pitfall 落点）
      // P3 role 路由：候选生成角色模型（未配置回退 callModel）
      generatorCallModel,
      // P3 role 路由：verifier 角色模型（未配置回退 callModel）
      verifierCallModel,
      // Teamwork P2b：REJECT 批评 → pitfall 注册表（P1-2 写点）
      // ⚠️ C1（D-104，**语义差异，已登记**）：`record` 原为**同步**调用，其抛错会被上层
      // `VerifierAgent` 的 catch 捕获 ⇒ 把本次 REJECT **降级为 APPROVE**（旁路写盘故障污染判定）。
      // 改经异步端口后**不再**参与该降级；此处显式交给统一错误入口，避免 unhandled rejection。
      recordPitfall: (rec: {
        description: string;
        error: string;
        contextSig?: string;
      }) => {
        void (async () => {
          try {
            await taskOps.recordPitfall({
              description: rec.description,
              error: rec.error,
              source: 'verifier',
              contextSig: rec.contextSig ?? taskId,
            });
          } catch (err) {
            await handleError(err, {
              module: 'infra:research-handlers',
              action: 'recordPitfall',
            });
          }
        })();
      },
    });

    // 2026-12-02：用户在编排返回前中止 ⇒ 以「已取消」收口（不得当作完成/失败）
    if (signal.aborted) {
      emit('pdca:stage:fail', {
        status: 'cancelled',
        message: '研究任务已取消',
      });
      logger.info('研究任务已取消', { taskId, sessionId });
      return;
    }

    const objectionBlock = result.rejected
      .map((r) => `- 【${r.perspective}】被驳原因：${r.objections.join('；')}`)
      .join('\n');

    if (result.success && result.content.trim()) {
      emit('pdca:stage:complete', {
        status: 'completed',
        message: result.content,
        stats: result.stats,
        rejected: result.rejected.length,
      });
      if (result.rejected.length > 0) {
        emit('pdca:stage:phase', {
          status: 'note',
          message: `对抗评审：${result.approved.length} 份通过 / ${result.rejected.length} 份被驳\n被驳 objection 保留：\n${objectionBlock}`,
        });
      }
    } else if (result.rejected.length > 0) {
      emit('pdca:stage:fail', {
        status: 'failed',
        message: `候选方案均未通过对抗评审。被驳 objection：\n${objectionBlock}`,
      });
    } else {
      emit('pdca:stage:fail', {
        status: 'failed',
        message: '候选生成失败（模型未返回有效候选），未进入对抗评审。',
      });
    }
    logger.info('研究任务完成', {
      taskId,
      sessionId,
      candidateCount: result.stats.candidateCount,
      approvedCount: result.stats.approvedCount,
      rejectedCount: result.stats.rejectedCount,
    });
  } catch (err) {
    // 用户中止不是故障：不发错误日志/失败文案，只发终态（前端据此移除停止入口）
    if (signal.aborted) {
      emit('pdca:stage:fail', {
        status: 'cancelled',
        message: '研究任务已取消',
      });
      logger.info('研究任务已取消', { taskId, sessionId });
      return;
    }
    await handleError(err, {
      module: 'infra:research-handlers',
      action: 'research_run',
      context: { taskId, sessionId },
    });
    emit('pdca:stage:fail', {
      status: 'failed',
      message: `研究任务执行失败：${String(err).slice(0, 200)}`,
    });
  }
}
