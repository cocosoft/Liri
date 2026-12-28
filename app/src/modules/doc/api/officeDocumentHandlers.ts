/**
 * Office CLI/文档编辑/远程模板 HTTP 处理器（P2 切片 56 / issue #1811 自 officeHandlers.ts 抽出）
 */
import type http from 'http';
import { isAbsolute as pathIsAbsolute } from 'node:path';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/Tool';
import { handleError } from '@openliri/infra/error/handleError';
import { sendApiError } from '@modules/infrastructure';
import { officeLogger as logger, readBody } from './officeCoreHelpers';

export async function handleOfficeCLIStatus(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { getOfficeCliStatus } =
      await import('@openliri/office/doc/api/docApiService');
    const status = await getOfficeCliStatus();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: status }));
  } catch (err) {
    await handleError(err, {
      module: 'doc:api',
      action: 'officecli_status',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取 OfficeCLI 状态失败',
    });
  }
}

/**
 * 处理 POST /v1/officecli/install — 需要 admin 权限（执行系统安装脚本）
 * 触发 OfficeCLI 异步安装
 */
export async function handleOfficeCLIInstall(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { checkAdminRequest } =
      await import('../../../infrastructure/http/handlers/auth-handlers');
    const adminCheck = checkAdminRequest(req);
    if (adminCheck !== 'ok') {
      res.writeHead(adminCheck === 'unauthorized' ? 401 : 403, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({ error: { message: '安装操作需要 admin 权限' } })
      );
      return;
    }

    const { installOfficeCli } =
      await import('@openliri/office/doc/api/docApiService');
    const status = await installOfficeCli();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: status }));
  } catch (err) {
    await handleError(err, {
      module: 'doc:api',
      action: 'officecli_install',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: 'OfficeCLI 安装失败',
    });
  }
}

/**
 * 处理 POST /v1/officecli/install/cancel — 需要 admin 权限
 * 取消正在进行的 OfficeCLI 安装（未在安装中时为幂等空操作）
 */
export async function handleOfficeCLICancel(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { checkAdminRequest } =
      await import('../../../infrastructure/http/handlers/auth-handlers');
    const adminCheck = checkAdminRequest(req);
    if (adminCheck !== 'ok') {
      res.writeHead(adminCheck === 'unauthorized' ? 401 : 403, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({ error: { message: '取消安装操作需要 admin 权限' } })
      );
      return;
    }

    const { cancelOfficeCliInstall } =
      await import('@openliri/office/doc/api/docApiService');
    const status = await cancelOfficeCliInstall();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: status }));
  } catch (err) {
    await handleError(err, {
      module: 'doc:api',
      action: 'officecli_cancel',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '取消 OfficeCLI 安装失败',
    });
  }
}

/**
 * 处理 GET /v1/doc/status
 * 获取文档模块状态（OfficeCLI 安装情况、连接状态、工具数、模板数）
 */
export async function handleDocStatus(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();

    // 懒加载触发：模块在延迟阶段可能尚未初始化，首次访问时触发 onReady()
    const statusBefore = doc.getStatus();
    if (statusBefore === 'uninitialized') {
      logger.info('DocModule 未初始化，触发延迟加载');
      await doc.onReady();
    }

    // 诊断：输出 MCPServerManager 中所有已注册服务器
    try {
      const { getMCPServerManager } =
        await import('@openliri/mcp/MCPServerManager');
      const mgr = getMCPServerManager();
      const serverNames = mgr.listServers();
      const officecliServer = mgr.getServer('officecli');
      logger.info('DocModule 状态诊断', {
        statusBefore,
        mcpServers: serverNames,
        officecliFound: !!officecliServer,
        officecliServerType: officecliServer ? typeof officecliServer : 'null',
      });
    } catch (diagErr) {
      logger.warn('MCP 诊断失败', { error: String(diagErr) });
    }

    // 动态刷新 MCP 状态：即使用户通过 UI 连接 officecli，也能自动修正状态
    await doc.refreshMCPStatus();

    const capabilities = doc.getCapabilities();
    const statusAfter = capabilities.status;

    logger.info('DocModule 状态返回', {
      statusBefore: statusBefore || doc.getStatus(),
      statusAfter,
      installed: capabilities.officeCliInfo.installed,
    });

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: capabilities }));
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_status' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取状态失败',
    });
  }
}

/**
 * 处理 GET /v1/doc/capabilities
 * 获取可用 Office 能力列表
 */
export async function handleDocCapabilities(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();

    const { getDocCapabilitiesSnapshot } =
      await import('@openliri/office/doc/api/docApiService');
    const capabilities = getDocCapabilitiesSnapshot(doc.getStatus());

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(capabilities));
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_capabilities' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取能力列表失败',
    });
  }
}

/**
 * 处理 POST /v1/doc/detect — 需要 admin 权限（修改 MCP 配置）
 * 手动触发 OfficeCLI 重新检测
 */
export async function handleDocDetect(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // G-21：触发 CLI 检测会修改 MCP 配置，需 admin 权限（复用统一鉴权，无 token 本地回环放行）
    const { checkAdminRequest } =
      await import('../../../infrastructure/http/handlers/auth-handlers');
    const adminCheck = checkAdminRequest(req);
    if (adminCheck !== 'ok') {
      res.writeHead(adminCheck === 'unauthorized' ? 401 : 403, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({ error: { message: '检测操作需要 admin 权限' } })
      );
      return;
    }

    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();

    const { detectOfficeCliState } =
      await import('@openliri/office/doc/api/docApiService');
    const result = await detectOfficeCliState({
      refreshMcpStatus: () => doc.refreshMCPStatus(),
      getCapabilities: () => doc.getCapabilities(),
    });

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_detect' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '检测失败',
    });
  }
}

/**
 * 处理 GET /v1/doc/templates/remote
 * 列出远程模板注册表模板（?refresh=1 强制刷新；?q= 按名称/描述/标签过滤）
 */
export async function handleDocRemoteTemplatesList(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();
    if (doc.getStatus() === 'uninitialized') await doc.onReady();

    const rawUrl = req.url ?? '';
    const queryIndex = rawUrl.indexOf('?');
    const params = new URLSearchParams(
      queryIndex >= 0 ? rawUrl.slice(queryIndex + 1) : ''
    );
    const refresh =
      params.get('refresh') === '1' || params.get('refresh') === 'true';
    const q = params.get('q') ?? undefined;
    const result = await doc.remoteTemplateRegistry.list({
      ...(refresh ? { refresh: true } : {}),
      ...(q ? { query: q } : {}),
    });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: result }));
  } catch (err) {
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_remote_templates_list',
    });
    const code =
      typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : 'doc_template_registry_error';
    const message =
      err instanceof Error ? err.message : '获取远程模板注册表失败';
    sendApiError(res, {
      status: code === 'DOC_TEMPLATE_REGISTRY_FETCH_FAILED' ? 502 : 400,
      code,
      message,
    });
  }
}

/**
 * 处理 POST /v1/doc/templates/remote/install — 需要 admin 权限（下载并安装远程模板）
 * 请求体：{ "name": "<模板名>" }
 */
export async function handleDocRemoteTemplateInstall(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { checkAdminRequest } =
      await import('../../../infrastructure/http/handlers/auth-handlers');
    const adminCheck = checkAdminRequest(req);
    if (adminCheck !== 'ok') {
      res.writeHead(adminCheck === 'unauthorized' ? 401 : 403, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({ error: { message: '安装远程模板需要 admin 权限' } })
      );
      return;
    }
    const raw = await readBody(req);
    let name = '';
    try {
      const body = JSON.parse(raw || '{}') as { name?: unknown };
      if (typeof body.name === 'string') name = body.name.trim();
    } catch {
      // @ignore-catch — 非法 JSON 统一走下方 400 校验错误
    }
    if (!name) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message: '请求体缺少模板名 name',
      });
      return;
    }
    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();
    if (doc.getStatus() === 'uninitialized') await doc.onReady();
    const meta = await doc.remoteTemplateRegistry.install(name);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({ code: 200, message: 'ok', data: { template: meta } })
    );
  } catch (err) {
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_remote_template_install',
    });
    const code =
      typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : 'doc_template_registry_error';
    const message = err instanceof Error ? err.message : '安装远程模板失败';
    sendApiError(res, {
      status: code === 'DOC_TEMPLATE_REGISTRY_FETCH_FAILED' ? 502 : 400,
      code,
      message,
    });
  }
}

/**
 * 处理 POST /v1/doc/templates/remote/uninstall — 需要 admin 权限（卸载已安装的远程模板）
 * 请求体：{ "name": "<模板名>" }
 */
export async function handleDocRemoteTemplateUninstall(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { checkAdminRequest } =
      await import('../../../infrastructure/http/handlers/auth-handlers');
    const adminCheck = checkAdminRequest(req);
    if (adminCheck !== 'ok') {
      res.writeHead(adminCheck === 'unauthorized' ? 401 : 403, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({ error: { message: '卸载远程模板需要 admin 权限' } })
      );
      return;
    }
    const raw = await readBody(req);
    let name = '';
    try {
      const body = JSON.parse(raw || '{}') as { name?: unknown };
      if (typeof body.name === 'string') name = body.name.trim();
    } catch {
      // @ignore-catch — 非法 JSON 统一走下方 400 校验错误
    }
    if (!name) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message: '请求体缺少模板名 name',
      });
      return;
    }
    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();
    if (doc.getStatus() === 'uninitialized') await doc.onReady();
    const result = doc.remoteTemplateRegistry.uninstall(name);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: result }));
  } catch (err) {
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_remote_template_uninstall',
    });
    const code =
      typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : 'doc_template_registry_error';
    const message = err instanceof Error ? err.message : '卸载远程模板失败';
    sendApiError(res, {
      status:
        code === 'DOC_TEMPLATE_REGISTRY_FETCH_FAILED'
          ? 502
          : code === 'DOC_TEMPLATE_NOT_INSTALLED'
            ? 404
            : 400,
      code,
      message,
    });
  }
}

/**
 * 处理 POST /v1/doc/undo
 * 撤销最近一次文档编辑（阶段 2：可选 `version` 按多级历史回滚）
 */
/**
 * 历史目标解析：绝对路径直接使用；相对文件名按 output 目录解析（防遍历）。
 * 返回 null 表示相对路径非法（越界等），由调用方返回 400。
 */
export async function resolveHistoryTarget(
  rawTarget: string
): Promise<string | null> {
  if (pathIsAbsolute(rawTarget)) return rawTarget;
  const { resolveDocPathWithin } =
    await import('@openliri/office/doc/api/docApiService');
  try {
    return await resolveDocPathWithin(rawTarget);
  } catch {
    // @ignore-catch — 相对路径越界/非法 ⇒ 由调用方返回 400（不向上抛 500）
    return null;
  }
}

/**
 * 处理 GET /v1/doc/history?target=...
 * 查询文件的多级历史版本列表（version 索引与 POST /v1/doc/undo 一致）。
 */
export async function handleDocHistory(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const rawTarget = (url.searchParams.get('target') ?? '').trim();
    if (!rawTarget) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'target 必填：待查询历史版本的文件路径或文件名',
      });
      return;
    }
    const target = await resolveHistoryTarget(rawTarget);
    if (!target) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'target 路径非法',
      });
      return;
    }
    const { listDocHistory } =
      await import('@openliri/office/doc/api/docApiService');
    const entries = listDocHistory(target);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, target, entries }));
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_history' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '历史版本查询失败',
    });
  }
}

export async function handleDocUndo(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const raw = await readBody(req);
    const body = JSON.parse(raw) as { target?: unknown; version?: unknown };
    const rawTarget = typeof body.target === 'string' ? body.target.trim() : '';
    if (!rawTarget) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'target 必填：待撤销的文件路径',
      });
      return;
    }
    const target = await resolveHistoryTarget(rawTarget);
    if (!target) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'target 路径非法',
      });
      return;
    }
    let version: number | undefined;
    if (body.version !== undefined && body.version !== null) {
      if (
        typeof body.version !== 'number' ||
        !Number.isInteger(body.version) ||
        body.version < 0
      ) {
        sendApiError(res, {
          status: 400,
          code: 'invalid_argument',
          message: 'version 必须是非负整数（0=最近一次）',
        });
        return;
      }
      version = body.version;
    }

    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();

    const { undoDocEdit } =
      await import('@openliri/office/doc/api/docApiService');
    const result = await undoDocEdit(
      doc.executionGuardian,
      target,
      version === undefined ? undefined : { version }
    );

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, ...result }));
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_undo' });
    const errorCode = (err as { errorCode?: string })?.errorCode;
    if (errorCode === 'DOC_NO_BACKUP') {
      sendApiError(res, {
        status: 404,
        code: 'DOC_NO_BACKUP',
        message: err instanceof Error ? err.message : '无可用备份，无法撤销',
      });
      return;
    }
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '撤销失败',
    });
  }
}

/**
 * 处理 POST /v1/doc/edit
 * 预览工具栏直连 office:edit：显式用户动作，覆盖当前文件前写入多级历史备份。
 */
export async function handleDocEdit(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const raw = await readBody(req);
    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendApiError(res, {
          status: 400,
          code: 'invalid_body',
          message: '请求体必须是 JSON 对象',
        });
        return;
      }
      body = parsed as Record<string, unknown>;
    } catch {
      // @ignore-catch — 非法 JSON 属于客户端输入错误，由下方统一返回 400
      sendApiError(res, {
        status: 400,
        code: 'invalid_json',
        message: '请求体不是合法 JSON',
      });
      return;
    }
    const rawTarget = typeof body.target === 'string' ? body.target.trim() : '';
    if (!rawTarget) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'target 必填：待编辑的文件路径或文件名',
      });
      return;
    }
    const target = await resolveHistoryTarget(rawTarget);
    if (!target) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'target 路径非法',
      });
      return;
    }

    const input: Record<string, unknown> = {
      ...body,
      file_path: target,
      save_mode: 'overwrite',
    };
    delete input.target;
    delete input.output_path;

    const { createOfficeEditTool } =
      await import('@openliri/office/doc/edit/OfficeEditTool');
    const { getEmptyToolUseContext } =
      await import('@openliri/infra/utils/toolContract/ToolUseContext');
    const context = getEmptyToolUseContext() as ToolUseContext;
    context.sessionId = 'office-toolbar';
    context.policyContext = { autoApproved: true };

    const result = await createOfficeEditTool().execute(input, context);
    const data = (result.data ?? {}) as Record<string, unknown>;
    if (result.status !== 'success') {
      const failureKind =
        typeof data.failureKind === 'string' ? data.failureKind : 'tool_error';
      const message =
        result.errorOutput ||
        (typeof data.error === 'string' ? data.error : '') ||
        '编辑失败';
      sendApiError(res, {
        status:
          failureKind === 'permission_denied'
            ? 403
            : failureKind === 'not_found'
              ? 404
              : 400,
        code: failureKind,
        message,
      });
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        success: true,
        filePath: typeof data.filePath === 'string' ? data.filePath : target,
        op: typeof data.op === 'string' ? data.op : '',
        output: result.output ?? '',
        ...(data.changeSummary ? { changeSummary: data.changeSummary } : {}),
        ...(data.fallback ? { fallback: data.fallback } : {}),
        ...(data.diffRef ? { diffRef: data.diffRef } : {}),
      })
    );
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_edit' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '编辑失败',
    });
  }
}

/**
 * 处理 GET /v1/doc/graph?path=budget.xlsx
 * 查询文档引用图
 */
export async function handleDocGraph(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const docPath = url.searchParams.get('path') || '';

    const { getDocumentGraphData } =
      await import('@openliri/office/doc/api/docApiService');
    const result = await getDocumentGraphData(docPath);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_graph' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '查询文档图失败',
    });
  }
}

/**
 * 处理 PATCH /v1/mail/:id/read
 * 标记邮件已读/未读
 */
