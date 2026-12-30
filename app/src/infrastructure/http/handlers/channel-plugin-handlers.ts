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

import type http from 'http';
import { sendApiError, sendError, readRequestBody } from './handler-utils';
// C1（2026-09-30 D-92）：插件管理改经服务层端口（消除 service → app 跨层引用）
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';

// ========== ChannelPlugin Handlers ==========

/**
 * 列出所有已安装的渠道插件
 */
export async function handleListChannelPlugins(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const installed = await (
      await getCoreAPI().getPluginAdminPort()
    ).listInstalledPackages();

    const result = installed.map((p) => ({
      name: p.name,
      version: p.version,
      installed: true,
      installedAt: p.installedAt,
    }));

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 安装渠道插件（通过 npm）
 */
export async function handleInstallChannelPlugin(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    let parsed: unknown;
    try {
      parsed = body.trim() ? JSON.parse(body) : {};
    } catch {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: 'invalid JSON body',
      });
      return;
    }
    // #2173：校验 JSON body 为普通对象
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: 'JSON body must be an object',
      });
      return;
    }
    const packageName = (parsed as { package?: unknown }).package;

    if (!packageName || typeof packageName !== 'string') {
      // 2026-12-12（P2 收尾）：走唯一构造点（canonical 信封要求 `code` 必填）
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: '"package" field is required',
      });
      return;
    }

    const result = await (
      await getCoreAPI().getPluginAdminPort()
    ).installPackage(packageName);

    if (result.success) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          name: result.name,
          version: result.version,
          path: result.path,
        })
      );
    } else {
      // 2026-12-12（P2 收尾）：5xx 走唯一构造点；`success:false` 由 HTTP 状态码表达，
      // 业务位（name/version/path）移入 details（客户端在该分支只读 `success`，从不读它们）。
      sendApiError(res, {
        status: 500,
        code: 'plugin_install_failed',
        message: result.error || '插件安装失败',
        details: {
          package: packageName,
          ...(result.name ? { name: result.name } : {}),
          ...(result.version ? { version: result.version } : {}),
          ...(result.path ? { path: result.path } : {}),
        },
      });
    }
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 卸载渠道插件
 */
export async function handleUninstallChannelPlugin(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  pluginName: string
): Promise<void> {
  try {
    const port = await getCoreAPI().getPluginAdminPort();
    // #2163：先停止/卸载已加载插件，再删除包；删除失败返回 409 而非 200 success
    try {
      await port.stopAndUnloadPlugin(pluginName);
    } catch {
      // 未加载插件属预期场景，忽略卸载错误
    }
    const removed = await port.removePackage(pluginName);
    if (!removed) {
      sendApiError(res, {
        status: 409,
        code: 'PLUGIN_UNINSTALL_FAILED',
        message: `渠道插件卸载失败: ${pluginName}`,
      });
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    sendError(res, err);
  }
}
