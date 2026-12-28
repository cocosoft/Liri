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
 * skills-handlers.ts — 技能领域 HTTP 处理器（从 LocalHTTPService.ts 迁移）
 */

import type http from 'http';
import fs from 'fs';
import path from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { broadcastEvent, readRequestBody, sendError } from './handler-utils';
import {
  reloadUserSkillsAfterWrite,
  syncSkillRuntimeAfterToggle,
  getClawHubAdapter,
  validateSkillIdParam,
  sanitizeSkillFrontmatterValue,
} from './skillsSystemHandlers';
export {
  handleListSystemSkills,
  handleSystemSkillContent,
  handleExportSkills,
  handleImportSkill,
  handleCloneSkill,
  handleSkillFiles,
} from './skillsSystemHandlers';
export {
  handleSystemSkillFileContent,
  handleSearchSkills,
  handleRecommendedSkills,
  handleSkillCategories,
  handleSkillSources,
  handleAddSkillSource,
  handleRemoveSkillSource,
  handleGetSkillDetail,
  handleInstallSkill,
} from './skillsCatalogHandlers';

const logger = getLogger('http:skills');

// 2026-09-30（台账 D-90，C1「口径 C」站点 7）：原 `SkillRegistryLike`（5.6：system 列表 status 反映
// 真实启用状态）与 `ClawHubAdapterLike`（v1.5 阶段 3：消除 as unknown as 断言）两个**本地最小接口**
// 已**下移为服务层端口** `@modules/runtime/api/thirdPartySkillPorts` —— 它们原先引用了 app 类型
// `SkillSearchEngine` / `LocalSkillStore`（类型 + 行为双重依赖），正是本文件 service → app 跨层引用的组成部分。

export async function handleListSkills(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const adapter = await getClawHubAdapter();
    const skills = await adapter.getInstalledSkills();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ skills }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 2026-12-08（P1-2）：技能质量读数（每技能成功率 / 平均耗时 / 最近失败）。
 * 数据源为本地遥测侧车 `skills-usage.json`，只读查询。
 */
export async function handleSkillUsage(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const skills = await (
      await getCoreAPI().getSkillsOpsPort()
    ).getSkillUsageStats();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ skills }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 2026-12-08（P1-2 续）：单会话技能质量分析（平均工具调用数 / 工具成功率 / 返工）。
 *
 * 数据源为会话事件流（`events.jsonl`，单一事实源），只读派生，不新增状态。
 * 归因窗口：一次 skill 执行 → 下一条 user/message 或会话结束。
 */
export async function handleSkillQuality(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // 只取查询串，不做绝对 URL 解析（避免硬编码主机字面量，lint:endpoints 棘轮）
    const query = (req.url ?? '').split('?')[1] ?? '';
    const sessionId = new URLSearchParams(query).get('sessionId') ?? '';
    if (!sessionId) {
      res.writeHead(400, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({
          error: { code: 'INVALID_PARAM', message: 'sessionId is required' },
        })
      );
      return;
    }

    const { events } = await getCoreAPI().getSessionEvents(sessionId, {
      types: ['user/message', 'assistant/tool_call', 'tool/result'],
    });
    const report = await (
      await getCoreAPI().getSkillsOpsPort()
    ).analyzeSkillSessionQuality(sessionId, events);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(report));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 2026-12-08（P2 阶段 1）：列出可执行技能包（**只读登记，不执行**）。
 *
 * 默认关闭（`EXECUTABLE_SKILLS=false`）⇒ `enabled=false` 且列表为空。
 * 开启后仅返回清单校验结果；入口脚本不会在此被运行。
 */
export async function handleListExecutableSkillPacks(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const result = await (
      await getCoreAPI().getSkillsOpsPort()
    ).loadExecutableSkillPacks();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleUninstallSkill(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  skillId: string
): Promise<void> {
  try {
    const adapter = await getClawHubAdapter();
    await adapter.uninstallSkill(skillId);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleUpdateSkill(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  skillId: string
): Promise<void> {
  try {
    const adapter = await getClawHubAdapter();
    const updated = await adapter.updateSkill(skillId);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, skill: updated }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handlePinSkill(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  skillId: string
): Promise<void> {
  try {
    // 第三方技能 ID 可能是 `owner/repo`（仓库形态），不能用 validateSkillId 的
    // 本地文件名字符集校验；本操作只做索引键查找，不拼路径。
    const decoded = decodeURIComponent(skillId);

    const body = JSON.parse((await readRequestBody(req)) || '{}');
    // P1-3：version 为空字符串 / null / 缺省 ⇒ 解除锁定（跟随远端）
    const version =
      typeof body.version === 'string' && body.version.length > 0
        ? body.version
        : undefined;

    const adapter = await getClawHubAdapter();
    const success = await adapter.setPinnedVersion(decoded, version);

    res.writeHead(success ? 200 : 400, {
      'Content-Type': 'application/json; charset=utf-8',
    });
    res.end(
      JSON.stringify({
        success,
        pinnedVersion: version ?? null,
        ...(success
          ? {}
          : {
              error: {
                code: 'PIN_FAILED',
                message: '技能未安装，或锁定版本与当前已安装版本不一致',
              },
            }),
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleToggleSkill(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  skillId: string
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const parsedBody = body ? JSON.parse(body) : {};
    const enabled = parsedBody.enabled;

    const adapter = await getClawHubAdapter();

    if (enabled === true) {
      await adapter.enableSkill(skillId);
      await applyLocalSkillEnabled(skillId, true);
      await syncSkillRuntimeAfterToggle();
    } else if (enabled === false) {
      await adapter.disableSkill(skillId);
      await applyLocalSkillEnabled(skillId, false);
      await syncSkillRuntimeAfterToggle();
    } else {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'enabled field is required (true/false)' },
        })
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, enabled }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleCreateSkill(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse((await readRequestBody(req)) || '{}');
    const { action } = body;

    if (action === 'install') {
      const { skillId, sourceUrl } = body;
      if (!skillId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { code: 'INVALID_PARAM', message: 'install 需要 skillId' },
          })
        );
        return;
      }
      const adapter = await getClawHubAdapter();
      const skill = await adapter.installSkill(skillId, sourceUrl);
      if (!skill) {
        // 3.6 安装结果如实反馈：失败/已存在 → 409
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 'SKILL_ALREADY_INSTALLED',
              message: `技能安装失败或已存在: ${skillId}`,
            },
          })
        );
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(skill));
      broadcastEvent('skill:created', { skill });
      return;
    }

    if (action === 'create') {
      const { name, description, category } = body;
      if (!name || typeof name !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { code: 'INVALID_PARAM', message: 'create 需要 name' },
          })
        );
        return;
      }
      const skill = await createLocalSkill(
        name,
        description || '',
        category || 'general'
      );
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(skill));
      broadcastEvent('skill:created', { skill });
      return;
    }

    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          code: 'INVALID_PARAM',
          message: 'action 必填，取值 install|create',
        },
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

async function createLocalSkill(
  name: string,
  description: string,
  category: string
): Promise<Record<string, unknown>> {
  const { resolvePyappHome } = await import('@openliri/infra/environment');
  const userSkillsDir = path.join(resolvePyappHome(), 'skills');
  // 目录名清洗（v1.5 阶段 4：safeSkillId）
  const safeName =
    (await getCoreAPI().sanitizeSkillId(name)) || 'unnamed-skill';
  // S0-4：frontmatter 注入防护 —— 拦截 \n / --- 注入，限制长度
  const cleanName = sanitizeSkillFrontmatterValue(name, 200) || safeName;
  const cleanDescription = sanitizeSkillFrontmatterValue(description, 1000);
  const cleanCategory = sanitizeSkillFrontmatterValue(
    category || 'general',
    100
  );
  const skillDir = path.join(userSkillsDir, safeName);

  fs.mkdirSync(skillDir, { recursive: true });
  const frontmatter = [
    '---',
    `name: ${cleanName}`,
    `description: ${cleanDescription}`,
    `category: ${cleanCategory}`,
    'version: 1.0.0',
    '---',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), frontmatter, 'utf-8');

  return {
    id: safeName,
    name: cleanName,
    description: cleanDescription,
    status: 'enabled',
    category: cleanCategory,
    version: '1.0.0',
    source: 'user',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

export async function handleUpdateSkillById(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  skillId: string
): Promise<void> {
  try {
    const decoded = await validateSkillIdParam(skillId, res);
    if (decoded === null) return;

    const body = JSON.parse((await readRequestBody(req)) || '{}');

    // S2-1 ④：PUT 携带本地技能内容更新字段 → 更新本地 SKILL.md（原实现丢弃 body）
    if (body && typeof body === 'object' && Object.keys(body).length > 0) {
      const { resolvePyappHome } = await import('@openliri/infra/environment');
      const skillMdPath = path.join(
        resolvePyappHome(),
        'skills',
        decoded,
        'SKILL.md'
      );
      if (fs.existsSync(skillMdPath)) {
        const updated = await updateLocalSkill(
          decoded,
          body as Record<string, unknown>,
          skillMdPath
        );
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
        });
        res.end(JSON.stringify({ success: true, skill: updated }));
        broadcastEvent('skill:updated', { skill: updated });
        // 内容更新后重载 registry（新技能/改名场景），不阻塞响应
        void reloadUserSkillsAfterWrite();
        return;
      }
    }

    // 市场技能更新（fallback）
    const adapter = await getClawHubAdapter();
    const skill = await adapter.updateSkill(decoded);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, skill }));
    broadcastEvent('skill:updated', { skill });
  } catch (err) {
    sendError(res, err);
  }
}

async function updateLocalSkill(
  skillId: string,
  updates: Record<string, unknown>,
  skillMdPath: string
): Promise<Record<string, unknown>> {
  const raw = fs.readFileSync(skillMdPath, 'utf-8');
  const fmMatch = raw.match(/^---\n([\s\S]*?)\n---\n/);
  const oldBody = fmMatch ? raw.slice(fmMatch[0].length) : raw;
  const oldFm: Record<string, string> = {};
  if (fmMatch) {
    for (const line of fmMatch[1].split('\n')) {
      const m = line.match(/^(\w[\w-]*):\s*(.+)$/);
      if (m) oldFm[m[1]] = m[2].trim();
    }
  }

  const name = sanitizeSkillFrontmatterValue(
    String(updates.name ?? oldFm.name ?? skillId),
    200
  );
  const description = sanitizeSkillFrontmatterValue(
    String(updates.description ?? oldFm.description ?? ''),
    1000
  );
  const category = sanitizeSkillFrontmatterValue(
    String(updates.category ?? oldFm.category ?? 'general'),
    100
  );
  const bodyText =
    typeof updates.content === 'string' ? updates.content : oldBody;
  const version = oldFm.version ?? '1.0.0';

  const frontmatter = [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    `category: ${category}`,
    `version: ${version}`,
    '---',
    '',
  ].join('\n');
  fs.writeFileSync(skillMdPath, `${frontmatter}\n${bodyText}`, 'utf-8');

  return {
    id: skillId,
    name,
    description,
    category,
    status: 'enabled',
    version,
    source: 'user',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

export async function handleDeleteSkill(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  skillId: string
): Promise<void> {
  try {
    // S0-1：%2F 等解码后校验，防路径穿越删除
    const decoded = await validateSkillIdParam(skillId, res);
    if (decoded === null) return;
    const adapter = await getClawHubAdapter();

    // 市场安装技能（索引内）：uninstallSkill（删目录 + 索引 + registry）
    const installed = await adapter.getLocalStore().getSkill(decoded);
    if (installed) {
      await adapter.uninstallSkill(decoded);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify({ success: true }));
      broadcastEvent('skill:deleted', { skillId: decoded });
      return;
    }

    // 本地技能（目录扫描）：删目录
    const { resolvePyappHome } = await import('@openliri/infra/environment');
    const userSkillsDir = path.join(resolvePyappHome(), 'skills');
    const skillDir = path.join(userSkillsDir, decoded);
    if (fs.existsSync(skillDir)) {
      fs.rmSync(skillDir, { recursive: true, force: true });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify({ success: true }));
      broadcastEvent('skill:deleted', { skillId: decoded });
      // 删除后重载 registry，移除已注销用户技能（不阻塞响应）
      void reloadUserSkillsAfterWrite();
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        error: { code: 'SKILL_NOT_FOUND', message: '技能未找到' },
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

async function applyLocalSkillEnabled(
  skillId: string,
  enabled: boolean
): Promise<void> {
  try {
    // S0-1：非法 ID 直接跳过（如 %2F 解码后的路径穿越）
    const idError = await getCoreAPI().validateSkillId(skillId);
    if (idError) {
      logger.warn(`本地技能启用状态落盘跳过（非法 ID）: ${skillId}`, {
        error: idError,
      });
      return;
    }
    const { resolvePyappHome } = await import('@openliri/infra/environment');
    const skillDir = path.join(resolvePyappHome(), 'skills', skillId);
    if (!fs.existsSync(path.join(skillDir, 'SKILL.md'))) return;
    const enabledFile = path.join(skillDir, '.enabled');
    if (enabled) {
      fs.rmSync(enabledFile, { force: true });
    } else {
      fs.writeFileSync(enabledFile, 'false', 'utf-8');
    }
  } catch (error) {
    logger.warn(`本地技能启用状态落盘失败: ${skillId}`, {
      error: String(error),
    });
  }
}

export async function handleEnableSkill(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  skillId: string
): Promise<void> {
  try {
    const adapter = await getClawHubAdapter();
    await adapter.enableSkill(skillId);
    await applyLocalSkillEnabled(skillId, true);
    await syncSkillRuntimeAfterToggle();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ id: skillId, status: 'enabled' }));
    broadcastEvent('skill:enabled', { skillId });
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleDisableSkill(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  skillId: string
): Promise<void> {
  try {
    const adapter = await getClawHubAdapter();
    await adapter.disableSkill(skillId);
    await applyLocalSkillEnabled(skillId, false);
    await syncSkillRuntimeAfterToggle();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ id: skillId, status: 'disabled' }));
    broadcastEvent('skill:disabled', { skillId });
  } catch (err) {
    sendError(res, err);
  }
}
