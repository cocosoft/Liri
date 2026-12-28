/**
 * 技能目录/搜索/详情/安装 HTTP 处理器（P2 切片 52 / issue #1807 自 skills-handlers.ts 抽出）
 */
import type http from 'http';
import fs from 'fs';
import path from 'path';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { readRequestBody, sendError } from './handler-utils';
import { getLogger } from '@openliri/infra/monitoring';
import {
  getClawHubAdapter,
  validateSkillIdParam,
  skillRelError,
} from './skillsSystemHandlers';

const logger = getLogger('http:skills');

export async function handleSystemSkillFileContent(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  skillId: string
): Promise<void> {
  try {
    // S0-1：skillId 与 filePath 双重校验
    const decodedId = await validateSkillIdParam(skillId, res);
    if (decodedId === null) return;

    const urlObj = new URL(req.url!, `http://${req.headers.host}`);
    const filePath = urlObj.searchParams.get('path') || '';

    const pathErr = await skillRelError(filePath);
    if (pathErr) {
      res.writeHead(400, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({
          error: { code: 'INVALID_PARAM', message: pathErr },
        })
      );
      return;
    }

    const { resolveProjectRoot, resolvePyappHome } =
      await import('@openliri/infra/environment');
    const candidateDirs = [
      path.join(
        resolveProjectRoot(),
        'app',
        'src',
        'builtin',
        'skills',
        decodedId
      ),
      path.join(resolvePyappHome(), 'skills', decodedId),
    ];

    let target = '';
    for (const dir of candidateDirs) {
      const candidate = path.join(dir, filePath);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        target = candidate;
        break;
      }
    }

    if (!target) {
      res.writeHead(404, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({
          error: { code: 'SKILL_NOT_FOUND', message: '文件未找到' },
        })
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ content: fs.readFileSync(target, 'utf-8') }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleSearchSkills(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const urlObj = new URL(req.url!, `http://${req.headers.host}`);
    const query = urlObj.searchParams.get('q') || '';
    const category = urlObj.searchParams.get('category') || undefined;
    const tagsStr = urlObj.searchParams.get('tags') || undefined;
    const tags = tagsStr ? tagsStr.split(',').map((t) => t.trim()) : undefined;
    const source = urlObj.searchParams.get('source') || undefined;

    const adapter = await getClawHubAdapter();
    const results = await adapter.searchSkills(query, {
      category,
      tags,
      source,
    });

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ results }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleRecommendedSkills(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const urlObj = new URL(req.url!, `http://${req.headers.host}`);
    const limit = parseInt(urlObj.searchParams.get('limit') || '10', 10);

    const adapter = await getClawHubAdapter();
    const installed = await adapter.getInstalledSkills();
    const installedIds = new Set(
      installed.map((s: unknown) => (s as { meta: { id: string } }).meta.id)
    );

    const searchEngine = adapter.getSearchEngine();
    const allResults = await searchEngine.searchRemote('', {});

    const recommended = allResults
      .filter(
        (r: unknown) =>
          !installedIds.has((r as { skill: { id: string } }).skill.id)
      )
      .slice(0, limit)
      .map((r: unknown) => ({
        ...(r as Record<string, unknown>),
        installed: false,
      }));

    const categories = getSkillCategoryMap(installed);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ recommended, categories }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleSkillCategories(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const pluginCategories = await (
      await getCoreAPI().getPluginAdminPort()
    ).getPluginCategories();

    const adapter = await getClawHubAdapter();
    const installed = await adapter.getInstalledSkills();

    const categoryMap = getSkillCategoryMap(installed);

    const categories = Object.entries(pluginCategories).map(([key, cat]) => ({
      id: key,
      capability: cat.capability,
      description: cat.description,
      count: categoryMap[key] || 0,
    }));

    const sourceMap = getSkillSourceMap(installed);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ categories, sourceDistribution: sourceMap }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleSkillSources(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const adapter = await getClawHubAdapter();
    const searchEngine = adapter.getSearchEngine();
    const sources = searchEngine.getSourceNames() as string[];

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ sources }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleAddSkillSource(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const { name, apiBaseUrl } = JSON.parse(body || '{}');

    if (
      !name ||
      !apiBaseUrl ||
      typeof name !== 'string' ||
      typeof apiBaseUrl !== 'string'
    ) {
      res.writeHead(400, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({ error: { message: '需要 name 和 apiBaseUrl 字段' } })
      );
      return;
    }

    const adapter = await getClawHubAdapter();
    const searchEngine = adapter.getSearchEngine();
    searchEngine.addCustomSource(name.trim(), apiBaseUrl.trim());

    const sources = searchEngine.getSourceNames() as string[];
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, sources }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleRemoveSkillSource(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  name: string
): Promise<void> {
  try {
    const adapter = await getClawHubAdapter();
    const searchEngine = adapter.getSearchEngine();
    searchEngine.removeCustomSource(decodeURIComponent(name));

    const sources = searchEngine.getSourceNames() as string[];
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, sources }));
  } catch (err) {
    sendError(res, err);
  }
}

function getSkillCategoryMap(installed: unknown[]): Record<string, number> {
  const map: Record<string, number> = {};

  for (const skill of installed) {
    const s = skill as { meta: { source?: string } };
    const source = s.meta.source || 'third_party';

    if (source === 'builtin') {
      map['builtin'] = (map['builtin'] || 0) + 1;
    } else {
      map['skill'] = (map['skill'] || 0) + 1;
    }
  }

  return map;
}

function getSkillSourceMap(installed: unknown[]): Record<string, number> {
  const map: Record<string, number> = {};

  for (const skill of installed) {
    const s = skill as { meta: { source?: string } };
    const source = s.meta.source || 'unknown';
    map[source] = (map[source] || 0) + 1;
  }

  return map;
}

export async function handleGetSkillDetail(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  skillId: string
): Promise<void> {
  try {
    const adapter = await getClawHubAdapter();
    const skill = await adapter.getSkillDetail(skillId);

    if (!skill) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `技能未找到: ${skillId}` } }));
      return;
    }

    // P3-23: 附带远端最新版本（repo/market 双形态；失败静默降级为 null）
    let remoteVersion: string | null = null;
    try {
      remoteVersion = await adapter.getRemoteVersion(skillId);
    } catch (remoteErr) {
      // KB-SKILL-REMOTE（2026-08-29）：远端不可达降级"未知"，记录便于排查网络/源问题
      logger.debug('技能远端版本获取失败', {
        skillId,
        error:
          remoteErr instanceof Error ? remoteErr.message : String(remoteErr),
      });
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ skill, remoteVersion }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleInstallSkill(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    if (!body) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'request body is required' } })
      );
      return;
    }

    const parsedBody = JSON.parse(body);
    const { skillId, sourceUrl } = parsedBody;

    if (!skillId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'skillId is required' } }));
      return;
    }

    const adapter = await getClawHubAdapter();
    const installed = await adapter.installSkill(skillId, sourceUrl);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, skill: installed }));
  } catch (err) {
    sendError(res, err);
  }
}
