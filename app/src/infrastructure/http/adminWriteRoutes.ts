/**
 * adminWriteRoutes — 「哪些请求必须过 admin 校验」的**唯一事实源**（W26-15，2026-10-26）
 *
 * ## 背景
 * 该判定此前**内联**在 `handlers/route-table.ts` 的 `dispatchRoute` 里，形态是裸
 * `url.startsWith('/v1/skills')`。前缀不是**段边界** ⇒ `/v1/skills` 会连
 * `/v1/skillsets`、`/v1/skills-*` 一起套上 admin 校验（方向偏严但不可预期），
 * 反过来大小写 / 编码变体又可能**静默绕过**；且内联形态无法用单测覆盖。
 *
 * ## 本模块边界
 * 只做**纯判定**（零 IO、零依赖）：`(method, pathname) → boolean`。
 * 段边界口径：`pathname === prefix || pathname.startsWith(prefix + '/')`。
 *
 * ⚠️ **本模块只管"是否属于管理写"，不做鉴权本身**（鉴权仍是 `auth-handlers#checkAdminRequest`），
 * 也不决定状态码。
 *
 * 「校验点与路由定义同址」由此处的**数据声明表**承担：新增管理写路由 = 往
 * `ADMIN_WRITE_PREFIXES` / `PLUGIN_ADMIN_SUFFIXES` 加一条（同文件、紧邻规则），
 * 不再需要回 `route-table.ts` 改内联条件。W26-17（2026-10-26）已裁定：不再为
 * 「adminOnly 声明化」引入 `RouteRegistry` 那一层（该抽象已退役，见该文件删除提交）。
 *
 * 与既有语义的**唯一**差异：`/v1/permissions` **裸路径**此前不匹配（原断言带尾斜杠），
 * 现按段边界匹配会覆盖它。仓内不存在该裸路径的写路由（实测全部为 `/v1/permissions/...`），
 * 且方向偏严（fail-closed），故不构成对真实流量的行为变更。
 */

/** 需要 admin 权限的写方法（`GET`/`HEAD`/`OPTIONS` 不在此列） */
const ADMIN_WRITE_METHODS: ReadonlySet<string> = new Set([
  'POST',
  'PUT',
  'DELETE',
  'PATCH',
]);

/** 需要 admin 权限的**读**方法（当前只有 GET） */
const ADMIN_READ_METHODS: ReadonlySet<string> = new Set(['GET']);

/**
 * 只匹配**自身**、不匹配子路径的读接口。
 *
 * `/v1/channels` 与 `/v1/channels/health`、`/v1/channels/metrics` 同前缀，
 * 但只有列表会回显解密后的渠道凭据 ⇒ 不能用段前缀把可观测读接口一起收窄。
 */
const ADMIN_READ_EXACT_PATHS = new Set([
  // 2026-12-30（issue #2418）：通道列表回显解密后的渠道凭据。
  '/v1/channels',
  // 2026-12-30（issue #2421）：已安装 MCP 配置含 env/headers 凭据。
  '/v1/mcp/marketplace/installed',
  // 2026-12-30（issue #2426）：TTS Provider 配置含 API Key。
  '/v1/settings/tts.providerConfigs',
  // #2462：渠道出站投递 trace/deadletters 含 contentPreview/目标/消息 ID，纳入管理面读
  '/v1/channels/deliveries',
]);

/**
 * 需要 admin 权限的**读**路径（段边界）。
 *
 * 2026-11-11（P1-1）：RBAC 快照会暴露全量 `roles/users/resources/bindings`
 * （即整机权限策略），而此前 GET 完全不受管理面校验 ⇒ 任意登录用户可读。
 *
 * 为什么单列白名单、不卡整棵 `/v1/permissions` 读面：
 * `/v1/permissions/rules` 与 `/metrics` 是设置页/看板的既有读入口（登录用户可见），
 * 一并收窄会改变既有行为；本条目只覆盖真正泄露策略面的 RBAC 快照。
 */
const ADMIN_READ_PATHS = [
  '/v1/permissions/rbac',
  // 2026-12-26：进程日志含全模块/错误堆栈，查询与导出纳入管理面。
  '/v1/monitor/logs',
  // 2026-12-26：Agent 循环运行日志（run-logs）同样纳入管理面只读诊断。
  '/v1/monitor/run-logs',
  // 2026-12-27（issue #144）：API Key 元数据与 OAuth Provider 配置属凭据管理面，
  // 读取权限与写接口（均已 admin-only）对齐，避免普通登录用户枚举。
  '/v1/apikeys',
  '/v1/oauth/providers',
  // 2026-12-29：消融评测报告只读面（本地 dev_docs/evals 报告），纳入管理面读。
  '/v1/evals',
  // W6：扩展诊断快照/已安装状态属管理面只读
  '/v1/extensions/diagnostics',
  // W6：扩展脱敏反馈收件箱列表/内容属管理面只读
  '/v1/extensions/feedback',
  // DSH 兼容面板 URL 含嵌入式 DSH runtime token，属管理面只读
  '/v1/dsh-compat',
] as const;

/**
 * 段边界前缀（**不带**尾斜杠；同时匹配自身与其子路径）。
 *
 * 逐条来源：
 *   - `/v1/permissions`：权限规则 / 用户 / 角色 / 资源 / 授权的写入
 *   - `/v1/apikeys`：API 密钥签发与吊销
 *   - `/v1/oauth/providers`：OAuth 供应商凭据
 *   - `/v1/skills`：skill 的 install/uninstall/delete/import/clone/update/toggle/create（M1，2026-08-06）
 *   - `/v1/system/shutdown`：优雅关闭（2026-11-12；本机无 Bearer 时 `checkAdminRequest` 直接放行，
 *     已登录但非 admin 的会话不得停机）
 *   - `/v1/tenants`：删除租户会清空整租户数据（多租户 P5，2026-10-21）
 */
const ADMIN_WRITE_PREFIXES = [
  '/v1/apikeys',
  // 2026-12-27（issue #323）：全局权限/沙箱策略与数据/项目目录配置写接口需 admin，
  // 避免普通登录用户修改全局安全策略或数据定位。
  '/v1/config/permission',
  '/v1/config/sandbox',

  // 2026-12-30 新审计：管理面写接口补齐 admin 门禁
  '/v1/providers',
  '/v1/models',
  '/v1/router/config',
  '/v1/agent-roles',
  '/v1/channels',
  '/v1/cost/daily-budget',
  '/v1/sandbox/config',
  // #2113：沙箱完整性自愈属安全控制面写操作
  '/v1/sandbox/integrity',
  // #2171：服务器 npm 插件安装/卸载属高权限系统变更
  '/v1/channels/plugins',
  // #2186：本地模型服务控制写接口（重启/终止/下载/迁移/删除模型）
  '/v1/llama',
  '/v1/settings/data-directory',
  '/v1/settings/projects-directory',
  // 2026-12-30（issue #2426）：TTS Provider 配置写含密钥。
  '/v1/settings/tts.providerConfigs',
  '/v1/mcp/servers',
  // 2026-12-27（issue #249）：MCP 工具全局启停（PATCH /v1/mcp/tools/:tool/toggle）。
  '/v1/mcp/tools',
  // 2026-12-27（issue #249）：MCP 市场 install/uninstall/toggle 修改全局 server 配置。
  '/v1/mcp/marketplace/servers',
  '/v1/oauth/providers',
  '/v1/permissions',
  '/v1/skills',
  '/v1/system/shutdown',
  '/v1/tenants',
  // 2026-12-26：日志导出同样属于管理面（POST /v1/monitor/logs/export）。
  '/v1/monitor/logs',
  // W6：官方扩展安装/授权/启停/卸载属于管理面写操作。
  '/v1/extensions',
] as const;

/** 单通道配置路径（`/v1/channels/<id>`；不含 `/mobile/...`、健康检查等子面） */
const CHANNEL_CONFIG_PATH = /^\/v1\/channels\/[^/]+$/;

/** 插件市场前缀（**带**尾斜杠 ⇒ 本身已是段边界） */
const PLUGIN_MARKETPLACE_PREFIX = '/v1/plugins/marketplace/plugins/';

/**
 * 插件市场里**仅**这两个子资源属管理写：
 *   - `/capabilities`：能力授权变更（T25-08 P2）
 *   - `/config`：运行参数变更（2026-10-26）
 *
 * 刻意**不**扩大为整棵子树 —— 安装 / 卸载口径保持不变。
 */
const PLUGIN_ADMIN_SUFFIXES = ['/capabilities', '/config'] as const;

function matchesSegmentPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * 该请求是否属于**管理写 API**（需要 `checkAdminRequest` 校验）。
 *
 * @param method - HTTP 方法（大小写不敏感）
 * @param pathname - 已去查询串的路径（`LocalHTTPService` 传入前已 `split('?')[0]`）
 */
export function isAdminWriteRoute(method: string, pathname: string): boolean {
  if (!ADMIN_WRITE_METHODS.has(method.toUpperCase())) return false;

  if (
    ADMIN_WRITE_PREFIXES.some((prefix) =>
      matchesSegmentPrefix(pathname, prefix)
    )
  ) {
    return true;
  }

  // #2143：敏感全局配置键（features/system.* 及子路径）写操作需要 admin
  if (matchesSegmentPrefix(pathname, '/v1/config')) {
    let key = pathname.slice('/v1/config'.length);
    if (key.startsWith('/')) key = key.slice(1);
    try {
      key = decodeURIComponent(key.split('/')[0] ?? '');
    } catch {
      key = key.split('/')[0] ?? '';
    }
    if (key === 'features' || key === 'system' || key.startsWith('system.')) {
      return true;
    }
  }

  // 2026-12-30（issue #2418）：更新通道会回显解密后的配置，仅 admin 可写。
  const methodUpper = method.toUpperCase();
  if (
    (methodUpper === 'PUT' || methodUpper === 'DELETE') &&
    CHANNEL_CONFIG_PATH.test(pathname)
  ) {
    return true;
  }

  return (
    pathname.startsWith(PLUGIN_MARKETPLACE_PREFIX) &&
    PLUGIN_ADMIN_SUFFIXES.some((suffix) => pathname.endsWith(suffix))
  );
}

/**
 * 该请求是否属于**管理读 API**（RBAC 策略面快照，2026-11-11）。
 *
 * @param method - HTTP 方法（大小写不敏感；当前只认 `GET`）
 * @param pathname - 已去查询串的路径
 */
export function isAdminReadRoute(method: string, pathname: string): boolean {
  if (!ADMIN_READ_METHODS.has(method.toUpperCase())) return false;
  return (
    ADMIN_READ_EXACT_PATHS.has(pathname) ||
    ADMIN_READ_PATHS.some((path) => matchesSegmentPrefix(pathname, path)) ||
    // #2422：插件市场配置读取可能含 API Key/凭据，与写接口一致要求 admin
    (pathname.startsWith(PLUGIN_MARKETPLACE_PREFIX) &&
      pathname.endsWith('/config'))
  );
}

/**
 * **管理面**（读 + 写）统一判定 —— `dispatchRoute` 的唯一调用入口。
 *
 * 读写分开判定的原因见 `ADMIN_READ_PATHS` 注释：收窄范围被刻意控制在
 * 「会泄露整机策略」的读接口上。
 */
export function requiresAdminApi(method: string, pathname: string): boolean {
  return (
    isAdminWriteRoute(method, pathname) || isAdminReadRoute(method, pathname)
  );
}
