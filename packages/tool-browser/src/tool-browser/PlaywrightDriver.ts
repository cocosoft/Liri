// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 浏览器驱动（Playwright 真实现，2026-11-21 P2 重写）
 *
 * 历史：本文件曾用 `_browser/_page` 私有字段 + 把 `setDefaultTimeout` 挂到 page 上（猴子补丁），
 * 且全仓零引用；`BrowserTool` 用的是硬编码成功的假实现（违反 CS04）。本次重写要点：
 *
 * 1. **依赖**：`playwright-core` + **系统 Chrome/Edge**（不下载 Chromium，体积小）；
 *    缺失时给出可执行安装指引（不静默失败）。
 * 2. **会话隔离**：每个会话一个 `BrowserContext`（cookie/localStorage 不串），
 *    空闲 `idleCloseMs` 自动关闭；进程退出/供 stop hook 调 `closeAllBrowserSessions()`。
 * 3. **动作集合**（对外见 `BrowserTool`）：navigate / click / fill / screenshot /
 *    get_content / get_tabs / back / reload / close。
 * 4. **安全**：默认只允许 http/https；`data:` / `javascript:` 一律拒绝；
 *    `file:` 默认拒绝，仅当 `allowLocalFiles` 显式开启且位于 `localFileRoots`
 *    （默认工作区根）内时允许（用于自检本地 HTML 交付物，realpath 防符号链接逃逸）；
 *    内网/环回/云元数据/内部域名默认拒绝（`allowPrivateNetwork` 显式放行）；
 *    P1（2026-11-22）：与 `web_fetch` 共用 `checkSsrf`（DNS 解析 / 混淆 IP），
 *    且对**导航请求逐跳**校验（重定向、点击跳转）；`acceptDownloads: false`；
 *    headless 默认 **false**（用户可见，降低"静默操作"风险）。
 * 5. **不开放 `evaluate`**（任意 JS ≈ 代码执行，需单独立项）。
 */

import { realpathSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import type { ToolFailureKind } from '@openliri/infra/utils/toolContract/ToolResult';
import { loadExternal } from '@openliri/infra/utils/externalDeps';
// P1（2026-11-22，G2）：SSRF 判据与 web_fetch 共用（唯一事实源在 infra）
import { checkSsrf, describeSsrfBlock } from '@openliri/infra/security/ssrf';
// 回环主机名的**唯一事实源**（`lint:consts` 的同值 host 棘轮只减不增）
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

const logger = getLogger('tools:playwrightDriver');

/** 对外动作（BrowserTool 负责语义映射） */
export type BrowserDriverAction =
  | 'open_tab'
  | 'navigate'
  | 'click'
  | 'fill'
  | 'screenshot'
  | 'get_content'
  | 'get_tabs'
  | 'back'
  | 'reload'
  | 'close';

export interface BrowserActionRequest {
  action: BrowserDriverAction;
  url?: string;
  selector?: string;
  value?: string;
  /** get_content 的正文截断上限（字符） */
  maxChars?: number;
  /** screenshot 是否整页 */
  fullPage?: boolean;
  /** screenshot 输出格式（默认 png；jpeg 时可用 quality） */
  format?: 'png' | 'jpeg';
  /** jpeg 质量 0-100（format='jpeg' 时生效） */
  quality?: number;
}

export interface BrowserTabInfo {
  index: number;
  url: string;
  title: string;
  active: boolean;
}

export interface BrowserDriverResult {
  success: boolean;
  action: string;
  url?: string;
  title?: string;
  content?: string;
  screenshot?: Buffer;
  tabs?: BrowserTabInfo[];
  error?: string;
  /**
   * §12（2026-12-01）：结构化失败分类（仅失败时有意义）。
   * 由驱动按 `AppError.code` 映射，供 `BrowserTool` 直接透传，避免解析文案（CS02）。
   */
  failureKind?: ToolFailureKind;
  durationMs: number;
}

export interface BrowserDriverConfig {
  headless: boolean;
  timeoutMs: number;
  viewport: { width: number; height: number };
  /** 允许的域名后缀；空数组 = 不限制（仍受 scheme/内网规则约束） */
  allowedDomains: string[];
  /** 是否允许环回/内网地址（默认 false：需要显式放行） */
  allowPrivateNetwork: boolean;
  /** 是否允许 `file://` 本地文件（默认 false；仅用于预览本地交付物） */
  allowLocalFiles: boolean;
  /** `file://` 允许的根目录（空数组 ⇒ 默认 `process.cwd()`） */
  localFileRoots: string[];
  /** 空闲自动关闭（毫秒；0 = 不自动关闭） */
  idleCloseMs: number;
  /** 正文返回上限（字符） */
  maxContentChars: number;
}

const DEFAULT_CONFIG: BrowserDriverConfig = {
  headless: false,
  timeoutMs: 30_000,
  viewport: { width: 1280, height: 800 },
  allowedDomains: [],
  allowPrivateNetwork: false,
  allowLocalFiles: false,
  localFileRoots: [],
  idleCloseMs: 5 * 60_000,
  maxContentChars: 8_000,
};

interface PwRouteRequest {
  url(): string;
  isNavigationRequest?(): boolean;
}

interface PwRoute {
  request(): PwRouteRequest;
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
}

/** 结构化最小接口（避免把 playwright 类型带进编译面） */
interface PwPage {
  goto(url: string, opts?: Record<string, unknown>): Promise<unknown>;
  title(): Promise<string>;
  url(): string;
  click(selector: string, opts?: Record<string, unknown>): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  screenshot(opts?: Record<string, unknown>): Promise<Buffer>;
  content(): Promise<string>;
  innerText(selector: string): Promise<string>;
  goBack(opts?: Record<string, unknown>): Promise<unknown>;
  reload(opts?: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
  waitForLoadState(
    state?: string,
    opts?: Record<string, unknown>
  ): Promise<void>;
  /** P1（G2）：重定向逐跳校验需要路由拦截（真实 Playwright 提供） */
  route?(
    pattern: string,
    handler: (route: PwRoute) => Promise<void> | void
  ): Promise<void>;
}

interface PwContext {
  newPage(): Promise<PwPage>;
  pages(): PwPage[];
  close(): Promise<void>;
  setDefaultTimeout?(ms: number): void;
}

interface PwBrowser {
  newContext(opts?: Record<string, unknown>): Promise<PwContext>;
  close(): Promise<void>;
  isConnected?(): boolean;
}

interface PwModule {
  chromium: { launch(opts: Record<string, unknown>): Promise<PwBrowser> };
}

/** 内网/环回判据（IPv4 私有段 + 回环主机名 + IPv6 环回） */
function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === LOCAL_SERVICE_HOST || host === '::1' || host === '[::1]') {
    return true;
  }
  if (host.endsWith(`.${LOCAL_SERVICE_HOST}`)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/** Windows 路径比较不区分大小写（`path.relative` 本身不保证） */
function comparablePath(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function isPathInside(file: string, root: string): boolean {
  const rel = relative(comparablePath(root), comparablePath(file));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * `file://` 白名单：必须显式开启，且 realpath 后位于 `localFileRoots` 内。
 *
 * 背景（2026-12-07 会话）：模型生成 HTML 交付物后无法用 browser 自检渲染
 * （`file:` 被一律拒绝）。本地预览是常见需求，但必须限定目录，避免浏览任意本地文件。
 */
function assertLocalFileAllowed(
  parsed: URL,
  config: BrowserDriverConfig
): void {
  let filePath: string;
  try {
    filePath = fileURLToPath(parsed);
  } catch {
    throw new AppError(
      `file:// 路径无效：${parsed.toString()}`,
      ErrorCategory.VALIDATION,
      ErrorSeverity.HIGH,
      'INVALID_INPUT'
    );
  }
  let realFile: string;
  try {
    realFile = realpathSync(filePath);
  } catch {
    throw new AppError(
      `本地文件不存在：${filePath}`,
      ErrorCategory.VALIDATION,
      ErrorSeverity.HIGH,
      'INVALID_INPUT'
    );
  }
  const roots =
    config.localFileRoots.length > 0 ? config.localFileRoots : [process.cwd()];
  const inside = roots.some((root) => {
    let realRoot = root;
    try {
      realRoot = realpathSync(root);
    } catch {
      // 根不存在 ⇒ 用字面值比较（最终仍会因不在根内而拒绝）
    }
    return isPathInside(realFile, realRoot);
  });
  if (!inside) {
    throw new AppError(
      `本地文件不在允许目录内：${realFile}（允许根：${roots.join('、')}）`,
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      'PERMISSION_DENIED'
    );
  }
}

/**
 * URL 安全校验（唯一入口）：scheme + 本地文件白名单 + 域名白名单 + 内网规则。
 * @throws AppError（PERMISSION / VALIDATION）
 */
export function assertUrlAllowed(
  url: string,
  config: BrowserDriverConfig
): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new AppError(
      `URL 无效：${url}（需要完整地址：含 http/https 协议与主机名）`,
      ErrorCategory.VALIDATION,
      ErrorSeverity.HIGH,
      'INVALID_INPUT'
    );
  }
  if (parsed.protocol === 'file:') {
    if (!config.allowLocalFiles) {
      throw new AppError(
        '仅允许 http/https，当前为 file:（如需预览本地交付物，请设置 BROWSER_ALLOW_LOCAL_FILES=true，并用 BROWSER_LOCAL_FILE_ROOTS 限定目录）',
        ErrorCategory.PERMISSION,
        ErrorSeverity.HIGH,
        'PERMISSION_DENIED'
      );
    }
    assertLocalFileAllowed(parsed, config);
    return parsed;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError(
      `仅允许 http/https，当前为 ${parsed.protocol}（data:/javascript: 一律拒绝）`,
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      'PERMISSION_DENIED'
    );
  }
  if (!config.allowPrivateNetwork && isPrivateHost(parsed.hostname)) {
    throw new AppError(
      `默认禁止访问环回/内网地址（${parsed.hostname}）。如确需访问，请显式开启 allowPrivateNetwork`,
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      'PERMISSION_DENIED'
    );
  }
  if (config.allowedDomains.length > 0) {
    const ok = config.allowedDomains.some(
      (d) => parsed.hostname === d || parsed.hostname.endsWith(`.${d}`)
    );
    if (!ok) {
      throw new AppError(
        `域名 ${parsed.hostname} 不在白名单中（allowedDomains=${config.allowedDomains.join(',')}）`,
        ErrorCategory.PERMISSION,
        ErrorSeverity.HIGH,
        'PERMISSION_DENIED'
      );
    }
  }
  return parsed;
}

/**
 * P1（2026-11-22，G2）：在同步校验（scheme / 域名白名单 / 字面量内网）之上，
 * 叠加**与 web_fetch 同一份** SSRF 判据（DNS 解析、云元数据、混淆 IP、内部 TLD）。
 *
 * `allowPrivateNetwork === true` ⇒ 显式豁免（本地开发场景）；其余一律阻断。
 *
 * @throws AppError（PERMISSION / VALIDATION）
 */
export async function assertUrlAllowedDeep(
  url: string,
  config: BrowserDriverConfig
): Promise<URL> {
  const parsed = assertUrlAllowed(url, config);
  // 本地文件已由 `assertUrlAllowed` 做目录白名单；不走 SSRF（file: 无主机名）。
  if (parsed.protocol === 'file:') return parsed;
  if (config.allowPrivateNetwork) return parsed;
  const ssrf = await checkSsrf(parsed.toString());
  if (ssrf.blocked) {
    throw new AppError(
      describeSsrfBlock(ssrf, '该地址'),
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      'PERMISSION_DENIED'
    );
  }
  return parsed;
}

/** 读取 env 覆盖（用户/运维可调；不新增配置中心依赖） */
export function resolveBrowserDriverConfig(
  overrides: Partial<BrowserDriverConfig> = {}
): BrowserDriverConfig {
  const env = readUtilEnvSnapshot();
  const domains = (env.BROWSER_ALLOWED_DOMAINS ?? '')
    .split(',')
    .map((d) => d.trim())
    .filter(Boolean);
  return {
    ...DEFAULT_CONFIG,
    headless: env.BROWSER_HEADLESS === 'true',
    allowPrivateNetwork: env.BROWSER_ALLOW_PRIVATE === 'true',
    allowLocalFiles: env.BROWSER_ALLOW_LOCAL_FILES === 'true',
    localFileRoots: (env.BROWSER_LOCAL_FILE_ROOTS ?? '')
      .split(',')
      .map((root) => root.trim())
      .filter(Boolean),
    timeoutMs:
      Number(env.BROWSER_TIMEOUT_MS) > 0
        ? Number(env.BROWSER_TIMEOUT_MS)
        : DEFAULT_CONFIG.timeoutMs,
    ...(domains.length > 0 ? { allowedDomains: domains } : {}),
    ...overrides,
  };
}

/** 一个会话一个驱动实例（持有 context/page；**浏览器进程按进程共享**，避免每会话一个 Chrome） */
export class BrowserSessionDriver {
  private context: PwContext | null = null;
  private pages: PwPage[] = [];
  private activeIndex = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  /** P1（G2）：已装导航守卫的页面（避免重复 route 注册） */
  private readonly guardedPages = new WeakSet<PwPage>();

  constructor(
    private readonly sessionId: string,
    private readonly config: BrowserDriverConfig
  ) {}

  /** 执行一个动作（统一捕获异常 → `{success:false, error}`） */
  async execute(action: BrowserActionRequest): Promise<BrowserDriverResult> {
    const startedAt = Date.now();
    try {
      if (action.action === 'close') {
        await this.close();
        return {
          success: true,
          action: 'close',
          durationMs: Date.now() - startedAt,
        };
      }
      // 执行期间暂停空闲计时：否则长动作（如等待缺失选择器）会被"空闲自动关闭"截断
      this.clearIdleTimer();
      const page = await this.ensurePage(action.url);
      const result = await this.run(page, action);
      this.touchIdle();
      return { ...result, durationMs: Date.now() - startedAt };
    } catch (err) {
      return {
        success: false,
        action: action.action,
        error: err instanceof Error ? err.message : String(err),
        // §12：按结构化错误码归类（依赖缺失 = 环境类；越权/私网拦截 = 安全类）
        failureKind:
          err instanceof AppError && err.code === 'DEPENDENCY_UNAVAILABLE'
            ? 'env_unavailable'
            : err instanceof AppError && err.code === 'PERMISSION_DENIED'
              ? 'safety_blocked'
              : 'tool_error',
        durationMs: Date.now() - startedAt,
      };
    }
  }

  /** 关闭本会话的 context（幂等） */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    try {
      await this.context?.close();
    } catch {
      // context 已失效 ⇒ 忽略
    }
    this.context = null;
    this.pages = [];
    logger.info('浏览器会话已关闭', { sessionId: this.sessionId });
  }

  /** 供管理器的"浏览器进程是否还活着"判定 */
  isBrowserConnected(): boolean {
    return sharedBrowser !== null && (sharedBrowser.isConnected?.() ?? true);
  }

  private async run(
    page: PwPage,
    action: BrowserActionRequest
  ): Promise<BrowserDriverResult> {
    switch (action.action) {
      case 'open_tab': {
        if (!action.url)
          throw new AppError(
            'open_tab 需要 url',
            ErrorCategory.VALIDATION,
            ErrorSeverity.HIGH,
            'INVALID_INPUT'
          );
        const u = (
          await assertUrlAllowedDeep(action.url, this.config)
        ).toString();
        if (!this.context)
          throw new AppError(
            '浏览器上下文未就绪',
            ErrorCategory.EXECUTION,
            ErrorSeverity.HIGH,
            'NO_CONTEXT'
          );
        const newPage = await this.context.newPage();
        await this.guardNavigation(newPage);
        await newPage.goto(u, {
          waitUntil: 'domcontentloaded',
          timeout: this.config.timeoutMs,
        });
        this.pages.push(newPage);
        this.activeIndex = this.pages.length - 1;
        return {
          success: true,
          action: 'open_tab',
          url: newPage.url(),
          title: await newPage.title(),
          durationMs: 0,
        };
      }
      case 'navigate': {
        if (!action.url)
          throw new AppError(
            'navigate 需要 url',
            ErrorCategory.VALIDATION,
            ErrorSeverity.HIGH,
            'INVALID_INPUT'
          );
        const u = (
          await assertUrlAllowedDeep(action.url, this.config)
        ).toString();
        await this.guardNavigation(page);
        await page.goto(u, {
          waitUntil: 'domcontentloaded',
          timeout: this.config.timeoutMs,
        });
        return {
          success: true,
          action: 'navigate',
          url: page.url(),
          title: await page.title(),
          durationMs: 0,
        };
      }
      case 'click': {
        if (!action.selector)
          throw new AppError(
            'click 需要 selector',
            ErrorCategory.VALIDATION,
            ErrorSeverity.HIGH,
            'INVALID_INPUT'
          );
        await page.click(action.selector, { timeout: this.config.timeoutMs });
        return {
          success: true,
          action: 'click',
          url: page.url(),
          title: await page.title(),
          durationMs: 0,
        };
      }
      case 'fill': {
        if (!action.selector)
          throw new AppError(
            'fill 需要 selector',
            ErrorCategory.VALIDATION,
            ErrorSeverity.HIGH,
            'INVALID_INPUT'
          );
        await page.fill(action.selector, action.value ?? '');
        return {
          success: true,
          action: 'fill',
          url: page.url(),
          durationMs: 0,
        };
      }
      case 'screenshot': {
        // 2026-11-21：browser_vision 复用本驱动会话 ⇒ 允许 jpeg + quality
        // （Playwright 的 quality 仅对 jpeg 生效，png 传了会被忽略）
        const format = action.format === 'jpeg' ? 'jpeg' : 'png';
        const fullPage = action.fullPage === true;
        const shot =
          format === 'jpeg'
            ? await page.screenshot({
                fullPage,
                type: 'jpeg',
                quality: Math.min(
                  Math.max(Math.round(action.quality ?? 80), 1),
                  100
                ),
              })
            : await page.screenshot({ fullPage, type: 'png' });
        return {
          success: true,
          action: 'screenshot',
          url: page.url(),
          title: await page.title(),
          screenshot: shot,
          durationMs: 0,
        };
      }
      case 'get_content': {
        const text = await page.innerText('body');
        const limit = action.maxChars ?? this.config.maxContentChars;
        return {
          success: true,
          action: 'get_content',
          url: page.url(),
          title: await page.title(),
          content:
            text.length > limit
              ? `${text.slice(0, limit)}\n…（已截断，原长 ${text.length} 字符）`
              : text,
          durationMs: 0,
        };
      }
      case 'get_tabs': {
        const tabs: BrowserTabInfo[] = [];
        for (let i = 0; i < this.pages.length; i++) {
          const p = this.pages[i];
          tabs.push({
            index: i,
            url: p.url(),
            title: await p.title(),
            active: i === this.activeIndex,
          });
        }
        return { success: true, action: 'get_tabs', tabs, durationMs: 0 };
      }
      case 'back': {
        await page.goBack({ timeout: this.config.timeoutMs });
        return {
          success: true,
          action: 'back',
          url: page.url(),
          title: await page.title(),
          durationMs: 0,
        };
      }
      case 'reload': {
        await page.reload({ timeout: this.config.timeoutMs });
        return {
          success: true,
          action: 'reload',
          url: page.url(),
          title: await page.title(),
          durationMs: 0,
        };
      }
      default:
        throw new AppError(
          `未知动作 ${String(action.action)}`,
          ErrorCategory.VALIDATION,
          ErrorSeverity.HIGH,
          'INVALID_INPUT'
        );
    }
  }

  /** 懒启动（进程级共享）浏览器 + 复用/新建页面 */
  private async ensurePage(url?: string): Promise<PwPage> {
    if (this.closed) this.closed = false;
    const browser = await getSharedBrowser(this.config);
    if (!this.context) {
      this.context = await browser.newContext({
        viewport: this.config.viewport,
        acceptDownloads: false,
      });
      this.context.setDefaultTimeout?.(this.config.timeoutMs);
    }
    if (this.pages.length === 0) {
      const page = await this.context.newPage();
      await this.guardNavigation(page);
      await page.waitForLoadState?.('domcontentloaded').catch(() => {});
      this.pages.push(page);
      this.activeIndex = 0;
    }
    const page = this.pages[this.activeIndex];
    if (url && this.pages.length === 0) {
      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: this.config.timeoutMs,
      });
    }
    return page;
  }

  /**
   * P1（G2）：导航守卫 —— 对**每个导航请求**做 SSRF 校验（含重定向逐跳、点击触发跳转）。
   *
   * 边界（如实）：只校验 `isNavigationRequest()` 为真的请求；页面**子资源**（img/script/fetch）
   * 不在本守卫范围，仍是剩余风险（与 web_fetch 的"单次请求"模型不同，需另行立项）。
   * `allowPrivateNetwork=true` 或运行环境未提供 `route` 时不装守卫（后者记 warn）。
   */
  private async guardNavigation(page: PwPage): Promise<void> {
    if (this.config.allowPrivateNetwork) return;
    if (this.guardedPages.has(page)) return;
    this.guardedPages.add(page);
    if (typeof page.route !== 'function') {
      logger.warn('浏览器驱动未提供 route 拦截 ⇒ 重定向逐跳 SSRF 校验不可用', {
        sessionId: this.sessionId,
      });
      return;
    }
    await page.route('**/*', async (route) => {
      const request = route.request();
      if (request.isNavigationRequest?.() !== true) {
        await route.continue();
        return;
      }
      const ssrf = await checkSsrf(request.url());
      if (!ssrf.blocked) {
        await route.continue();
        return;
      }
      logger.warn('浏览器导航被 SSRF 拦截', {
        sessionId: this.sessionId,
        url: request.url(),
        reason: ssrf.reason,
      });
      await route.abort('blockedbyclient');
    });
  }

  private touchIdle(): void {
    this.clearIdleTimer();
    if (this.config.idleCloseMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      void this.close();
    }, this.config.idleCloseMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}

/** `playwright-core` 加载（不装依赖也能启动应用；调用时才报错） */
async function loadPlaywrightCore(): Promise<PwModule> {
  try {
    // §12（2026-12-01）：复用 externalDeps —— 开发模式按 `app/package.json` 锚点解析，
    // 编译产物走 exe 同级 node_modules。不再用 `new Function('import(...)')`：
    // `main.ts` 启动后 `chdir(仓库根)`，该写法会按仓库根解析，找不到 app/node_modules
    // （真机 `session_mx4v3ldr139883a1e9`：包已安装却报"playwright-core 未安装"）。
    return loadExternal('playwright-core') as unknown as PwModule;
  } catch {
    throw new AppError(
      'playwright-core 未安装。运行：cd app && bun add playwright-core',
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      'DEPENDENCY_UNAVAILABLE'
    );
  }
}

// ─── 进程级共享浏览器 ─────────────────────────────────────────────────────

let sharedBrowser: PwBrowser | null = null;
let launching: Promise<PwBrowser> | null = null;

/** 取（或懒启动）进程级共享浏览器；启动失败给可执行指引 */
async function getSharedBrowser(
  config: BrowserDriverConfig
): Promise<PwBrowser> {
  if (sharedBrowser && (sharedBrowser.isConnected?.() ?? true))
    return sharedBrowser;
  if (launching) return launching;
  launching = (async () => {
    const pw = await loadPlaywrightCore();
    const attempts: Array<Record<string, unknown>> = [
      {
        channel: 'chrome',
        headless: config.headless,
        timeout: config.timeoutMs,
      },
      {
        channel: 'msedge',
        headless: config.headless,
        timeout: config.timeoutMs,
      },
      { headless: config.headless, timeout: config.timeoutMs },
    ];
    const errors: string[] = [];
    for (const opts of attempts) {
      try {
        const browser = await pw.chromium.launch(opts);
        logger.info('浏览器已启动', {
          channel: String(opts.channel ?? 'bundled'),
        });
        return browser;
      } catch (err) {
        errors.push(
          `${String(opts.channel ?? 'bundled')}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    throw new AppError(
      `浏览器启动失败（已尝试系统 Chrome / Edge / 内置 Chromium）。` +
        `请安装 Chrome 或 Edge，或运行：cd app && bun add -d playwright && npx playwright install chromium。详情：${errors.join(' | ')}`,
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      'LAUNCH_FAILED'
    );
  })();
  try {
    sharedBrowser = await launching;
    return sharedBrowser;
  } finally {
    launching = null;
  }
}

/** 关闭进程级浏览器（幂等；进程退出 / stop hook 调用） */
export async function closeBrowserProcess(): Promise<void> {
  const browser = sharedBrowser;
  sharedBrowser = null;
  if (!browser) return;
  try {
    await browser.close();
  } catch {
    // 进程已退出 ⇒ 忽略
  }
}

// ─── 会话级管理（进程内单例） ───────────────────────────────────────────────

const sessions = new Map<string, BrowserSessionDriver>();

/** 取（或建）某会话的驱动 */
export function getBrowserSessionDriver(
  sessionId: string,
  config: BrowserDriverConfig = resolveBrowserDriverConfig()
): BrowserSessionDriver {
  let driver = sessions.get(sessionId);
  if (!driver) {
    driver = new BrowserSessionDriver(sessionId, config);
    sessions.set(sessionId, driver);
  }
  return driver;
}

/** 关闭某会话的浏览器上下文（幂等） */
export async function closeBrowserSession(sessionId: string): Promise<void> {
  const driver = sessions.get(sessionId);
  if (!driver) return;
  await driver.close();
  sessions.delete(sessionId);
}

/** 关闭全部会话（进程退出 / 供 stop hook 调用） */
export async function closeAllBrowserSessions(): Promise<void> {
  const all = [...sessions.values()];
  sessions.clear();
  await Promise.all(all.map((d) => d.close()));
  await closeBrowserProcess();
}
