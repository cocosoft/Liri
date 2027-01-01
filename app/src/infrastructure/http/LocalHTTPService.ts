/**
 * LocalHTTPService 本地 HTTP API 服务
 * 提供 OpenAI 兼容的 API 接口，允许 Tauri 客户端通过 HTTP 调用 CoreAPI
 *
 * 注意：本文件位于 core/gateway/local/（遗留 Gateway 体系目录），
 * 但实际消费 channels/ 目录下的 IChannelPlugin 接口。
 * 此位置具有误导性，后续应考虑迁移至 modules/ 下的合适位置。
 */
import type { A2ADiscoverySnapshot } from './a2a/discoverySurface';
import {
  DiscoverySidecarSupervisor,
  isDiscoverySidecarEnabled,
} from './a2a/DiscoverySidecarSupervisor';
import {
  hasA2ADelegator,
  runA2ADelegation,
} from './handlers/routes/a2a-routes';
import http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import type { ServerResponse } from 'http';
import { costTracker } from '@openliri/infra/cost';
import {
  analyticsService,
  PerformanceMonitorService,
} from '@openliri/infra/analytics';
import { configManager } from '@openliri/infra/config';
// 3.4/P1-1：流式 STT WebSocket 端点（前端按住说话实时字幕 + 统一转录链路）
import { upgradeSTTStreamConnection } from '@openliri/service/voice/STTStreamServer';
import {
  handleVoiceUpgrade,
  closeAllVoiceSessions,
} from '@openliri/service/voice/VoiceGatewayBridge';
import {
  handleWakeUpgrade,
  closeAllWakeConnections,
} from '@openliri/service/voice/WakeWebSocketServer';
import { stopWakeListening } from '@openliri/service/voice/VoiceWakeManager';
import { setAnalyticsDependencies } from './handlers/analytics-handlers';
import { setupInfrastructureDiagnostics } from '@openliri/infra/diagnostics';
import { DEFAULT_HTTP_PORT, LOCAL_HTTP_HOST } from '@openliri/kernel';
import {
  HandlerCtx,
  createHandlerCtx,
  sendApiError,
  setBroadcastHandler,
} from './handlers/handler-utils';
// 2026-10-01 D-186（子批 C）：`SandboxPermission` **早已是 core 叶子**（`core/sandboxPermission.ts`），
// 原经 `@modules/sandbox`(app) 取值 ⇒ 构成 `infrastructure -> app` 倒挂。改为**相对直连 core 模块根**
// （同 `permission/PermissionService.ts:36` 既有先例；模块根文件不触发 R03-002）。
import { SandboxPermission } from '@openliri/kernel/sandboxPermission.js';
import { dispatchRoute } from './handlers/route-table';
// P3-1（2026-09-29）：A2A 委派后端装配（CoreAPI 对话轮，方案①）
import { installA2ADelegator } from './handlers/routes/a2a-delegator';
import {
  verifyRequestAuth,
  extractBearerToken,
  isMobileDeviceTokenPath,
  isExposedAuthSatisfied,
  isWebSocketUpgradeAuthorized,
  extractWebSocketSessionToken,
  seedKnowledgeBaseIfEmpty,
  startCompileScheduler,
} from './LocalHTTPServiceHelpers';
import { broadcastEvent, stopSSE } from './LocalHTTPServiceSSE';
// 多租户 P0 阶段 2：每请求解析身份 + 建立请求作用域（详见两个模块头注释）
import {
  hasValidBearerSession,
  hasValidSessionToken,
  requiresBearerSession,
  withRequestIdentity,
} from './requestIdentity';
import {
  isApiKeyMethodAllowed,
  verifyApiKeyRequest,
  type VerifiedApiKey,
} from './auth/ApiKeyStore';

const logger = getLogger('http:local');

/**
 * upgrade 事件没有 ServerResponse：构造最小响应对象，把 101/4xx 握手直接写到 socket。
 * 供 /v1/voice/stt、/voice、/wake 三个 WS 端点共用。
 */
export function createUpgradeResponse(socket: {
  write(chunk: string | Buffer): unknown;
}): ServerResponse {
  let wrote = false;
  const res = {
    socket: socket as unknown as import('net').Socket,
    writeHead(
      statusCode: number,
      headers: Record<string, string | number | string[]> = {}
    ) {
      if (wrote) return res;
      wrote = true;
      const lines = [
        `HTTP/1.1 ${statusCode} ${http.STATUS_CODES[statusCode] ?? ''}`,
      ];
      for (const [key, value] of Object.entries(headers)) {
        for (const item of Array.isArray(value) ? value : [value]) {
          lines.push(`${key}: ${item}`);
        }
      }
      socket.write(lines.join('\r\n') + '\r\n\r\n');
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk) socket.write(chunk);
      return res;
    },
  } as unknown as ServerResponse;
  return res;
}

export const VOICE_WS_PATHS = new Set(['/v1/voice/stt', '/voice', '/wake']);

/**
 * LocalHTTPService 配置
 */
export interface LocalHTTPConfig {
  host: string;
  port: number;
}

/**
 * LocalHTTPService 类
 * 提供本地 HTTP API 服务，对接 CoreAPI
 */
export class LocalHTTPService {
  private server: http.Server | null = null;
  private config: LocalHTTPConfig;
  private _isRunning = false;
  /** 应用是否已完全就绪（launch 完成前前端请求返回 503） */
  static _appReady = false;
  private readonly apiSecret: string;
  private compileScheduler: unknown = null;
  /** handler 上下文（提供 sendError, readRequestBody, broadcastEvent 等） */
  private readonly _handlerCtx: HandlerCtx = createHandlerCtx();

  constructor(config: LocalHTTPConfig) {
    this.config = config;
    // 多租户 P5（2026-10-21）：不再注入成本库实例（构造期求值只会拿到宿主那份），
    // 分析面板改为每请求按身份现取（`analytics-handlers#getCostRepository`）。
    setAnalyticsDependencies(
      analyticsService,
      costTracker,
      PerformanceMonitorService
    );
    setupInfrastructureDiagnostics();
    this.apiSecret = configManager.env('LIRI_API_SECRET') || '';

    // P0-1 修复：注入 broadcastEvent 实现——handler-utils 的 broadcastEventFn 默认
    // 是空函数（`() => {}`），此前 setBroadcastHandler 从未被调用，导致 HandlerCtx
    // 路径（session-handlers / message-handlers / config-handlers 等）广播的
    // session:created/deleted/renamed、messages:deleted、config:updated 等事件
    // 全部静默丢失，前端 SSE 收不到（侧栏标题停在"新对话 N"、跨端不同步）。
    // 注入后委托给 LocalHTTPServiceSSE.broadcastEvent，与前端 EventSource 同集合。
    setBroadcastHandler((event, data) =>
      this.broadcastEvent(event, data ?? {})
    );
  }

  /**
   * 检查服务是否正在运行
   */
  isStarted(): boolean {
    return this._isRunning;
  }

  /**
   * 获取服务端口号
   */
  getPort(): number | undefined {
    const addr = this.server?.address();
    if (addr && typeof addr === 'object') {
      return addr.port;
    }
    return undefined;
  }

  /**
   * 校验请求是否携带有效的共享密钥
   * 委托给 LocalHTTPServiceHelpers.verifyRequestAuth
   */
  private verifyRequestAuth(req: http.IncomingMessage): boolean {
    return verifyRequestAuth(req, this.apiSecret);
  }

  /**
   * G6（2026-11-14）：移动端**设备 token** 的传输层受理（仅 `mobile/messages` 一个路径）。
   *
   * 设备 token 既不是共享密钥也不是登录会话 ⇒ 原两道门恒 401，移动端入站与审批动作
   * 实际不可用（真机实测）。这里只做"**是否让请求进入 handler**"的前置判定：
   * 真正的设备鉴权与串号校验仍在 `handleMobileInboundMessage`
   * （`authorizeMobileRequest`，含 401/403 与审计）⇒ 双重校验、fail-closed。
   */
  private async verifyMobileDeviceToken(
    req: http.IncomingMessage,
    url: string
  ): Promise<boolean> {
    if (!isMobileDeviceTokenPath(url)) return false;
    const token = extractBearerToken(req);
    if (!token) return false;
    try {
      const { mobileDeviceTokenStore } =
        await import('@modules/channels/mobile');
      return mobileDeviceTokenStore.verify(token) !== null;
    } catch {
      // 通道模块不可用（如裁剪构建）⇒ 不放行（fail-closed）
      return false;
    }
  }
  /**
   * 启动编译调度器
   * 委托给 LocalHTTPServiceHelpers.startCompileScheduler
   */
  private async startCompileScheduler(): Promise<void> {
    this.compileScheduler = await startCompileScheduler();
  }

  /**
   * 启动 HTTP 服务
   */
  async start(): Promise<void> {
    if (this.server) {
      logger.warning('LocalHTTPService 已经启动，无需重复启动');
      return;
    }

    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err) => {
        void handleError(err, {
          module: 'infra:http',
          action: 'handle_request',
        });
        if (!res.headersSent) {
          sendApiError(res, {
            status: 500,
            code: 'internal_error',
            message: 'Internal server error',
          });
        }
      });
    });

    // 配置长连接超时，支持 SSE 流式请求
    // server.timeout: 0 表示禁用请求超时（SSE 流式请求可能持续很长时间）
    // keepAliveTimeout: 服务器在发送最后一个响应后等待更多数据的时间
    // headersTimeout: 服务器等待客户端发送完整请求头的时间
    this.server.timeout = 0; // 禁用请求超时，支持长时间 SSE 流
    this.server.keepAliveTimeout = 60000 * 5; // 5分钟
    this.server.headersTimeout = 60000 * 6; // 6分钟（必须大于 keepAliveTimeout）

    // 3.4/P1-1：流式 STT WebSocket 升级分发（/v1/voice/stt）
    this.server.on('upgrade', (req, socket, head) => {
      void (async () => {
        try {
          const url = (req.url ?? '').split('?')[0];
          if (!VOICE_WS_PATHS.has(url)) {
            socket.destroy();
            return;
          }

          // WS 握手鉴权：共享密钥（subprotocol liri-auth-<secret> 或标准头）
          // / 登录 session / API Key 任一满足；暴露部署无凭据拒绝。
          const clientProtocols =
            (req.headers['sec-websocket-protocol'] as string | undefined)
              ?.split(',')
              .map((s) => s.trim()) ?? [];
          const viaSubProtocol = this.apiSecret
            ? clientProtocols.includes(`liri-auth-${this.apiSecret}`)
            : false;
          const viaHeader = this.apiSecret
            ? verifyRequestAuth(req, this.apiSecret)
            : false;
          const viaSharedSecret = viaSubProtocol || viaHeader;
          const viaSessionSubProtocol = await hasValidSessionToken(
            extractWebSocketSessionToken(clientProtocols)
          );
          const needsFallback =
            !viaSharedSecret &&
            !viaSessionSubProtocol &&
            (Boolean(this.apiSecret) || requiresBearerSession(url));
          const hasSession =
            viaSessionSubProtocol ||
            (needsFallback ? await hasValidBearerSession(req) : false);
          const hasApiKey =
            needsFallback && !hasSession
              ? verifyApiKeyRequest(req) !== null
              : false;

          if (
            !isWebSocketUpgradeAuthorized(url, {
              apiSecretConfigured: Boolean(this.apiSecret),
              viaSharedSecret,
              hasSession,
              hasApiKey,
            })
          ) {
            logger.warn('WS 升级鉴权失败', { url: req.url });
            socket.write(
              'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'
            );
            socket.destroy();
            return;
          }

          // 将 upgrade 首包放回 socket 缓冲，保证首个 WS 帧不丢失
          if (head && head.length > 0) {
            socket.unshift(head);
          }

          const fakeRes = createUpgradeResponse(socket);

          if (url === '/voice') {
            handleVoiceUpgrade(req, fakeRes);
            return;
          }
          if (url === '/wake') {
            // issue #2086：单客户端 socket 关闭不得停止全局唤醒监听
            handleWakeUpgrade(req, fakeRes);
            return;
          }
          upgradeSTTStreamConnection(req, fakeRes);
        } catch (err) {
          void handleError(err, {
            module: 'infra:http',
            action: 'upgrade_stt_stream',
          });
          socket.destroy();
        }
      })();
    });

    // #2741：记录 socket 最近请求摘要，供空闲超时归因（区分普通 keep-alive/SSE 等）
    type TrackedSocket = import('node:net').Socket & {
      __liriLastRequest?: {
        method?: string;
        path?: string;
        at: number;
      };
    };
    this.server.on('request', (req) => {
      const sock = req.socket as TrackedSocket;
      sock.__liriLastRequest = {
        method: req.method,
        path: (req.url ?? '').split('?')[0],
        at: Date.now(),
      };
    });

    // P3-2: 超时事件监听 — 审计用。虽 server.timeout=0，但 socket 层仍可能触发；
    // #2741：正常 keep-alive 空闲超时降级为 debug，并补充最近请求/空闲时长便于区分异常长连接
    this.server.on('timeout', (socket) => {
      const sock = socket as TrackedSocket;
      const last = sock.__liriLastRequest;
      const idleMs = last ? Date.now() - last.at : undefined;
      const path = last?.path ?? '';
      const connectionKind =
        path.startsWith('/v1/chat') || path.includes('/stream')
          ? 'stream'
          : path.startsWith('/v1/voice') || path.startsWith('/v1/wake')
            ? 'websocket'
            : 'http';
      logger.debug('HTTP socket 空闲超时（正常 keep-alive 回收）', {
        remoteAddress: socket.remoteAddress,
        remotePort: socket.remotePort,
        localPort: (socket as unknown as { localPort?: number }).localPort,
        kind: connectionKind,
        ...(last?.method ? { method: last.method } : {}),
        ...(path ? { path } : {}),
        ...(idleMs !== undefined ? { idleMs } : {}),
      });
      // 不销毁 socket — timeout=0 时不应用，但监听可防止默认销毁行为
    });

    return new Promise((resolve, reject) => {
      this.server!.listen(this.config.port, this.config.host, () => {
        this._isRunning = true;
        logger.info(
          `LocalHTTPService 已启动: http://${this.config.host}:${this.config.port}`
        );
        // 异步初始化知识库种子，不阻塞启动
        seedKnowledgeBaseIfEmpty().catch(
          (err) =>
            void handleError(err, {
              module: 'infrastructure:http:local',
              action: 'seedKnowledge',
            })
        );
        // LLM 预热（2026-09-03）：HTTP 就绪即后台初始化 LLM 客户端（fire-and-forget），
        // 避免启动窗口期首条用户消息串行承担完整 ChatManager.initialize（实测 43s）
        // 导致前端 abort 流——用户感知"才提要求就中断"。预热失败不阻塞，首条消息兜底。
        import('@modules/runtime/api/CoreAPIImpl')
          .then((m) => m.getCoreAPI().warmupLLM())
          .catch(() => {
            // @ignore-catch — 预热失败已有 warmupLLM 内部日志，此处静默（CS03）
          });
        this.startCompileScheduler().catch(
          (err) =>
            void handleError(err, {
              module: 'infrastructure:http:local',
              action: 'startCompileScheduler',
            })
        );
        resolve();
      });

      this.server!.on('error', (err) => {
        logger.error('LocalHTTPService 启动失败', { error: err.message });
        this._isRunning = false;
        // 2026-10-20（动态端口）：listen 失败必须释放 server 引用 ——
        // 否则同一实例再次 `start()` 会被"已经启动"的早返回挡住，端口顺延重试
        // 就只能永远拿到失败实例。未监听的 server 无句柄，close 回调里的
        // ERR_SERVER_NOT_RUNNING 忽略即可。
        this.server?.close(() => {
          /* 未监听时回调带 ERR_SERVER_NOT_RUNNING，忽略 */
        });
        this.server = null;
        reject(err);
      });
    });
  }

  /**
   * 停止 HTTP 服务
   */
  async stop(): Promise<void> {
    // ① P2（2026-10-10）：同步停止发现面 sidecar（开关关闭时为 no-op）
    stopDiscoverySidecar();
    if (this.compileScheduler) {
      (this.compileScheduler as { stop(): void }).stop();
      this.compileScheduler = null;
    }
    stopSSE();
    closeAllVoiceSessions();
    closeAllWakeConnections();
    void stopWakeListening();
    return new Promise((resolve, reject) => {
      if (!this.server) {
        logger.info('LocalHTTPService 未启动，无需停止');
        resolve();
        return;
      }

      this.server.close((err) => {
        if (err) {
          logger.error('LocalHTTPService 停止失败', { error: err.message });
          reject(err);
        } else {
          this.server = null;
          this._isRunning = false;
          logger.info('LocalHTTPService 已停止');
          resolve();
        }
      });
    });
  }

  /**
   * 同步强制关闭（AC-7，2026-08-20）
   *
   * 信号处理专用：closeAllConnections 立即断开存量 keep-alive 连接并
   * 发起 close，不等待回调（server.close 会被 keep-alive 连接拖住）。
   * 用途：进程进入优雅退出流程时第一时间释放监听端口——
   *  ① 新实例可立即绑定端口（避免 EADDRINUSE）；
   *  ② "无监听端口"成为"退出中"的可靠信号，供单实例锁的僵尸检测
   *     （main.ts isProcessListeningOnAnyPort）区分健康实例与退出中僵尸，
   *     防止 bun --watch 重启产生双实例（QQ WS 归属错乱、消息丢失）。
   */
  forceCloseSync(): void {
    if (!this.server) {
      return;
    }
    try {
      stopSSE();
      closeAllVoiceSessions();
      closeAllWakeConnections();
      void stopWakeListening();
      // closeAllConnections: Node 18.2+/Bun 支持，断开活跃连接使 close 立即完成
      this.server.closeAllConnections?.();
      this.server.close(() => {
        /* 回调忽略：同步语义，不等待 */
      });
      this.server = null;
      this._isRunning = false;
      logger.info('LocalHTTPService 已同步强制关闭（信号处理）');
    } catch (err) {
      // @ignore-catch — 强制关闭失败不阻断退出流程；端口随进程终止由 OS 回收
      logger.warn('LocalHTTPService 同步强关异常', { error: String(err) });
    }
  }

  /**
   * 处理 HTTP 请求
   */
  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    // S2-5：CORS 收紧 —— 仅放行 localhost / 127.0.0.1 任意端口（含 Tauri dev 5173/1420）；
    // 无 Origin（Tauri 原生/非浏览器）保持 * 兼容
    const origin = req.headers.origin;
    if (origin) {
      try {
        const { hostname } = new URL(origin);
        if (hostname === 'localhost' || hostname === '127.0.0.1') {
          res.setHeader('Access-Control-Allow-Origin', origin);
        }
      } catch {
        // 非法 Origin：不设置 CORS 头（浏览器将拦截跨域）
      }
    } else {
      res.setHeader('Access-Control-Allow-Origin', '*');
    }
    res.setHeader(
      'Access-Control-Allow-Methods',
      'GET, POST, PUT, PATCH, DELETE, OPTIONS'
    );
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, x-api-key, traceparent, tracestate'
    );

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = req.url?.split('?')[0] || '';

    // ---- 鉴权：两道门共用**一次**登录态判定（W26-19，2026-10-26）----
    // 此前是两套实现：① 共享密钥失败时 inline 解析 Bearer（且每请求 `await import('auth-handlers')`）；
    // ② 暴露面再调 `hasValidBearerSession(req)` 独立判一次 —— 同一 token 被解析两次，
    //    两份逻辑一旦漂移就会出现「第一道放行、第二道拒绝」这类难以排查的状态。
    const sendUnauthorized = (): void => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unauthorized' } }));
    };

    // 惰性记忆化：只在真的需要判登录态时查一次（无 Bearer 时 `hasValidBearerSession` 立即返回 false）
    let sessionOk: boolean | undefined;
    const resolveSession = async (): Promise<boolean> => {
      sessionOk ??= await hasValidBearerSession(req);
      return sessionOk;
    };
    let apiKeyResult: VerifiedApiKey | null | undefined;
    const resolveApiKey = (): VerifiedApiKey | null => {
      if (apiKeyResult === undefined) {
        apiKeyResult = verifyApiKeyRequest(req);
      }
      return apiKeyResult;
    };

    // 共享密钥校验：确保请求来自被授权的 Tauri 客户端；
    // 兼容登录会话：携带有效 Bearer 登录 token 的请求同样放行（M0d）。
    // G6（2026-11-14）：移动端设备 token 仅对 `/v1/channels/mobile/messages` 放行
    // （见 `verifyMobileDeviceToken` 的收窄口径）。
    // 加固部署专项（2026-08-30）：/v1/events SSE 白名单已移除 —— 前端改用 fetch + ReadableStream，
    // 可携带 X-API-Key/Bearer 头 ⇒ 与普通请求走同一鉴权，不再豁免。
    if (
      !this.verifyRequestAuth(req) &&
      !(await resolveSession()) &&
      !(await this.verifyMobileDeviceToken(req, url)) &&
      !resolveApiKey()
    ) {
      sendUnauthorized();
      return;
    }

    // §6-#11（2026-10-24）：**对外暴露部署**（非回环绑定 / headless 变体）必须带登录态。
    // 共享密钥为空时 `verifyRequestAuth` 对任何请求都通过 ⇒ 无本检查则远端调用方
    // 直接以 `LOCAL_PRINCIPAL` 拿到本机特权身份。桌面/CLI（127.0.0.1）不受影响；
    // `/v1/health*`（容器探活）与 `/v1/a2a*`（自带 A2A_API_KEYS）豁免。
    if (requiresBearerSession(url)) {
      const hasSession = await resolveSession();
      const hasApiKey = resolveApiKey() !== null;
      const hasMobileDeviceToken =
        !hasSession && !hasApiKey && isMobileDeviceTokenPath(url)
          ? await this.verifyMobileDeviceToken(req, url)
          : false;
      if (
        !isExposedAuthSatisfied(url, {
          hasSession,
          hasApiKey,
          hasMobileDeviceToken,
        })
      ) {
        logger.warn('暴露面请求缺少有效登录态（fail-closed 401）', { url });
        sendUnauthorized();
        return;
      }
    }

    // API Key 方法级权限：read 仅安全方法，写操作需 write/admin
    const apiKey = resolveApiKey();
    const method = req.method || 'GET';
    if (apiKey && !isApiKeyMethodAllowed(apiKey.permissions, method)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'API Key 权限不足', type: 'permission_error' },
        })
      );
      return;
    }

    // 应用尚未完全就绪时，对业务请求返回 503
    if (!LocalHTTPService._appReady && url !== '/v1/health/report') {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'Service starting, please retry',
      });
      return;
    }

    logger.debug('收到请求', {
      method: req.method,
      url: req.url,
      parsedUrl: url,
    });

    // ---- 所有路由逻辑已提取至 route-table.ts 的 dispatchRoute ----
    // 多租户 P0 阶段 2（2026-10-21）：按**本次请求**解析身份并建立请求作用域。
    // 无登录态（或共享密钥/回环信任）⇒ `LOCAL_PRINCIPAL` ⇒ 与改造前的进程级语义等价；
    // 带有效 Bearer 登录 token ⇒ 该用户身份，下游（会话当前 id / 工具权限角色）按请求取值，
    // 不再写进程级单例 ⇒ 并发用户不互相覆盖。
    const matched = await withRequestIdentity(req, () =>
      dispatchRoute(
        req,
        res,
        url,
        (event: string, data: unknown) =>
          this.broadcastEvent(event, data as Record<string, unknown>),
        this._handlerCtx
      )
    );
    if (matched) return;

    logger.warning('未匹配的路由', {
      method: req.method,
      url: req.url,
      parsedUrl: url,
    });
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: { message: 'Not found', type: 'invalid_request_error' },
      })
    );
  }

  // CPU 使用率跟踪状态（已移至 monitoring-handlers.ts）

  /**
   * 计算当前 CPU 使用率（基于 process.cpuUsage 差值）
   * 返回值为 0~100 的百分比（占系统总 CPU 容量的比例）
   */
  // ========== Monitoring Handlers (extracted to handlers/monitoring-handlers.ts) ==========

  // ---- FAQ Handlers ----

  // ========== Router（智能路由）==========

  /**
   * 广播事件到所有 SSE 客户端 — 委托给 LocalHTTPServiceSSE.broadcastEvent
   * （J-1.6 修复：统一走 LocalHTTPServiceSSE 的 clients 集合，与前端 EventSource 同集合）
   */
  private broadcastEvent(event: string, data: Record<string, unknown>): void {
    // 排查 SSE 送达：记录业务事件广播（inbox:new/inbox:update 等），确认与前端订阅同集合
    logger.info('broadcastEvent: 广播 SSE 事件', {
      event,
      sessionId: (data as { sessionId?: string }).sessionId,
      hasData: !!data && Object.keys(data).length > 0,
    });
    return broadcastEvent(event, data);
  }

  /**
   * 发送错误响应 — 委托给 handler-utils
   */
  private sendError(
    res: http.ServerResponse,
    err: unknown,
    status = 500
  ): void {
    return this._handlerCtx.sendError(res, err, status);
  }

  /**
   * 检查文件路径是否在允许的白名单范围内 — 委托给 handler-utils
   */
  private async checkFilePathPermission(
    filePath: string,
    permission: SandboxPermission
  ): Promise<boolean> {
    return await this._handlerCtx.checkFilePathPermission(filePath, permission);
  }

  /**
   * 读取请求体 — 委托给 handler-utils
   */
  private readRequestBody(req: http.IncomingMessage): Promise<string> {
    return this._handlerCtx.readRequestBody(req);
  }
}

/**
 * LocalHTTPService 全局单例
 */
let _localHTTPService: LocalHTTPService | null = null;

/**
 * 获取 LocalHTTPService 单例
 */
export function getLocalHTTPService(): LocalHTTPService {
  if (!_localHTTPService) {
    _localHTTPService = new LocalHTTPService({
      host: LOCAL_HTTP_HOST,
      port: DEFAULT_HTTP_PORT,
    });
    // P3-1（2026-09-29）：**同步**装配 A2A 委派后端（CoreAPI 对话轮，方案①）。
    // 仅注入端口；端点是否可达仍由 `A2A_ENABLED` 门控（默认关闭）。
    installA2ADelegator();
    // ① P2（2026-10-10）：按开关（默认关闭）拉起**独立进程**的只读发现面 sidecar。
    // 失败不阻断（回退主进程路由）。
    void maybeStartDiscoverySidecar(DEFAULT_HTTP_PORT);
  }
  return _localHTTPService;
}

// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * A2A 发现面 sidecar **生命周期接线**（① P2，2026-10-10）。
 *
 * 由 `LocalHTTPService` 调用：`A2A_DISCOVERY_SIDECAR==='true'` 时拉起独立进程并推送卡片快照；
 * 关闭开关 ⇒ 完全不动作（**默认零行为变更**，发现面仍由主进程路由提供）。
 */

const discoveryLifecycleLogger = getLogger('infra:http:a2a:discoveryLifecycle');

let supervisor: DiscoverySidecarSupervisor | null = null;

/** 卡片对外基址：显式 `A2A_PUBLIC_URL` 优先，否则本机主服务地址（**不硬编码域名**） */
function resolveCardBaseUrl(fallbackPort: number): string {
  const explicit = configManager.env('A2A_PUBLIC_URL')?.trim();
  return explicit || `http://${LOCAL_HTTP_HOST}:${fallbackPort}`;
}

/** 构建只读快照（卡片 + ETag + delegatorReady）；失败 ⇒ null（不启动/不推送假数据） */
async function buildSnapshot(
  baseUrl: string
): Promise<A2ADiscoverySnapshot | null> {
  try {
    const { card, etag } = (await getCoreAPI().getA2APort()).buildCard(baseUrl);
    return { card, etag, delegatorReady: hasA2ADelegator() };
  } catch (err) {
    discoveryLifecycleLogger.warn('A2A 发现面快照构建失败 ⇒ 不推送', {
      error: String(err),
    });
    return null;
  }
}

/**
 * 若开关打开 ⇒ 拉起发现面 sidecar 并推送快照。失败**不阻断**主流程（回退主进程路由）。
 */
export async function maybeStartDiscoverySidecar(
  fallbackPort: number
): Promise<void> {
  if (!isDiscoverySidecarEnabled()) return;
  if (supervisor) return;
  const sup = new DiscoverySidecarSupervisor({
    // ① P3：委派执行器 —— 在**主进程内核**跑（sidecar 不自建 CoreAPI），经 P1 契约回调用
    delegate: (message, agentId, waitMs) =>
      runA2ADelegation(message, agentId, waitMs),
  });
  try {
    const port = await sup.start();
    supervisor = sup;
    const snapshot = await buildSnapshot(resolveCardBaseUrl(fallbackPort));
    if (snapshot) sup.pushSnapshot(snapshot);
    discoveryLifecycleLogger.info('A2A 发现面 sidecar 已接入', { port });
  } catch (err) {
    discoveryLifecycleLogger.warn(
      'A2A 发现面 sidecar 启动失败 ⇒ 回退主进程路由',
      {
        error: String(err),
      }
    );
    sup.stop();
    supervisor = null;
  }
}

/** 停止发现面 sidecar（主进程停止时调用） */
export function stopDiscoverySidecar(): void {
  supervisor?.stop();
  supervisor = null;
}
