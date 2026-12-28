/**
 * 系统技能/导入 HTTP 处理器与共享辅助（P2 切片 52 / issue #1807 自 skills-handlers.ts 抽出）
 */
import type http from 'http';
import fs from 'fs';
import path from 'path';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import type { ThirdPartySkillAdapterPort } from '@openliri/service/runtime/api/thirdPartySkillPorts';
import { readRequestBody, sendError } from './handler-utils';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('http:skills');

export async function reloadUserSkillsAfterWrite(): Promise<void> {
  try {
    // 2026-09-30（D-126，`R00-003` P6-b/G6-a）：改经**服务层端口**取用
    // （实现已自 `constants` 迁入 `skills`（app），handler 直连将构成 service → app 违规）
    await (await getCoreAPI().getSkillsOpsPort()).reloadUserSkills();
  } catch (err) {
    logger.warning('用户技能重载失败（不影响已落盘文件）', {
      error: String(err),
    });
  }
}

/**
 * B7：启停/切换后刷新技能注入缓存（SkillInjectionService 不订阅 registry 事件，
 * 仅 setEnabled 不会让 `<available_skills>` 立即变化；vendor/内置技能也需刷新）。
 */
export async function refreshSkillInjectionAfterToggle(): Promise<void> {
  try {
    await (await getCoreAPI().getSkillsOpsPort()).refreshSkillInjection();
  } catch (err) {
    logger.warning('技能注入刷新失败（不影响启停落盘）', {
      error: String(err),
    });
  }
}

export async function syncSkillRuntimeAfterToggle(): Promise<void> {
  await reloadUserSkillsAfterWrite();
  await refreshSkillInjectionAfterToggle();
}

/**
 * 取 ClawHub 适配器 —— 自 2026-09-30（台账 D-90，C1「口径 C」站点 7）起**委托服务层门面**。
 *
 * 原编排（registry 查找 → `instanceof` 收窄 → `initialize()` → 单例 fallback）已**内聚到 `CoreAPIImpl`**
 * （`instanceof` 需 app 类，只有那条 sanctioned 缝可持有），本文件不再直接依赖 app 层实现类与注册表。
 * **保留本函数壳** ⇒ 19 处调用点零改动。
 */
export async function getClawHubAdapter(): Promise<ThirdPartySkillAdapterPort> {
  return getCoreAPI().getClawHubSkillAdapter();
}

export async function handleListSystemSkills(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { resolveProjectRoot, resolvePyappHome } =
      await import('@openliri/infra/environment');
    const { readdir, readFile, stat } = await import('fs/promises');
    const { existsSync, readFileSync } = await import('fs');
    const { join } = await import('path');

    // 5.6：status 反映真实启用状态 —— 本地技能（导入审批 .enabled 标记）优先，其次 registry
    const adapter = await getClawHubAdapter();
    const registry = adapter.getSkillRegistry();
    const userSkillsDir = join(resolvePyappHome(), 'skills');
    const resolveStatus = (name: string): string => {
      try {
        // 本地技能：.enabled 文件为导入权限审批标记（true/false）
        const enabledFile = join(userSkillsDir, name, '.enabled');
        if (existsSync(enabledFile)) {
          return readFileSync(enabledFile, 'utf-8').trim() === 'true'
            ? 'enabled'
            : 'disabled';
        }
        // registry 真实状态（内置/市场技能）
        const skill = registry?.get(name, { includeDisabled: true });
        if (skill && skill.isEnabled && !skill.isEnabled()) {
          return 'disabled';
        }
      } catch (statusErr) {
        // KB-SKILL-STATUS（2026-08-29）：状态解析异常默认 enabled → 真实状态不可见
        logger.warn('技能状态解析异常，默认 enabled', {
          name,
          error:
            statusErr instanceof Error ? statusErr.message : String(statusErr),
        });
      }
      return 'enabled';
    };

    const skills: Record<string, unknown>[] = [];
    const seen = new Set<string>();

    const scanDir = async (
      dir: string,
      source: string,
      opts?: {
        /** 排除的子目录名（如 vendor，避免第三方技能被误标为 user） */
        exclude?: string[];
      }
    ) => {
      if (!existsSync(dir)) return;
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (opts?.exclude?.includes(entry.name)) continue;
        // 子目录：查找 SKILL.md
        if (entry.isDirectory()) {
          const skillDir = join(dir, entry.name);
          const skillMdPath = join(skillDir, 'SKILL.md');
          try {
            await stat(skillMdPath); // 检查 SKILL.md 是否存在
            const content = await readFile(skillMdPath, 'utf-8');
            const parsed = await getCoreAPI().parseSkillFrontmatter(content);
            const name = entry.name;
            const description = parsed.frontmatter?.description || '';
            const fm = parsed.frontmatter as
              | Record<string, unknown>
              | undefined;
            const version = fm?.version || '1.0.0';
            const author = fm?.author || '';
            const category = fm?.category || 'general';

            if (seen.has(name)) continue;
            seen.add(name);

            let createdAt = 0;
            let updatedAt = 0;
            try {
              const st = await stat(skillMdPath);
              createdAt = st.birthtimeMs;
              updatedAt = st.mtimeMs;
            } catch (statErr) {
              // KB-SKILL-STAT（2026-08-29）：stat 失败用默认时间戳（多为 ENOENT）
              logger.debug('技能文件 stat 失败，使用默认时间', {
                name,
                error:
                  statErr instanceof Error ? statErr.message : String(statErr),
              });
              /* use defaults */
            }

            skills.push({
              id: name,
              name,
              description,
              status: resolveStatus(name),
              category,
              parameters: [],
              createdAt,
              updatedAt,
              usageCount: 0,
              lastUsedAt: null,
              source,
              version,
              filePath: skillMdPath,
              frontmatter: { author, version, category },
            });
          } catch (_err) {
            // 没有 SKILL.md 的子目录跳过
            continue;
          }
          continue;
        }

        // 根目录下的 .md 文件（兼容旧结构）
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        const filePath = join(dir, entry.name);
        try {
          const content = await readFile(filePath, 'utf-8');
          const parsed = await getCoreAPI().parseSkillFrontmatter(content);
          const name = entry.name.replace(/\.md$/, '');
          const description = parsed.frontmatter?.description || '';
          const fm = parsed.frontmatter as Record<string, unknown> | undefined;
          const version = fm?.version || '1.0.0';
          const author = fm?.author || '';
          const category = fm?.category || 'general';

          if (seen.has(name)) continue;
          seen.add(name);

          let createdAt = 0;
          let updatedAt = 0;
          try {
            const st = await stat(filePath);
            createdAt = st.birthtimeMs;
            updatedAt = st.mtimeMs;
          } catch (statErr) {
            // KB-SKILL-STAT（2026-08-29）：stat 失败用默认时间戳（多为 ENOENT）
            logger.debug('技能文件 stat 失败，使用默认时间', {
              name,
              error:
                statErr instanceof Error ? statErr.message : String(statErr),
            });
            /* use defaults */
          }

          skills.push({
            id: name,
            name,
            description,
            status: resolveStatus(name),
            category,
            parameters: [],
            createdAt,
            updatedAt,
            usageCount: 0,
            lastUsedAt: null,
            source,
            version,
            filePath,
            frontmatter: { author, version, category },
          });
        } catch (fileErr) {
          // KB-SKILL-MALFORMED（2026-08-29）：技能文件解析失败静默跳过 → 技能列表缺失
          logger.warn('技能文件解析失败，跳过', {
            name,
            error: fileErr instanceof Error ? fileErr.message : String(fileErr),
          });
          /* skip malformed files */
        }
      }
    };

    // 扫描内置技能
    const projectRoot = resolveProjectRoot();
    const builtinDir = join(projectRoot, 'app', 'src', 'builtin', 'skills');
    await scanDir(builtinDir, 'builtin');

    // 扫描用户技能（userSkillsDir 已在 resolveStatus 前声明）
    // 2026-08-06：排除 vendor 子目录（第三方技能独立，避免误标为 user）
    await scanDir(userSkillsDir, 'user', { exclude: ['vendor'] });

    // 2026-08-06：扫描第三方技能（~/.pyapp/skills/vendor/），标为 third_party
    const { resolveVendorSkillsDir } =
      await import('@openliri/infra/environment');
    await scanDir(resolveVendorSkillsDir(), 'third_party');

    // 2026-08-06：补充 BundledSkillLoader 注册的内置技能（BUILTIN 源，程序化定义非 SKILL.md 文件）
    // 归一化：按 skill.source 映射真实来源（builtin/official/third_party），不再硬编码 builtin
    try {
      const registrySkills = await (
        await getCoreAPI().getSkillsOpsPort()
      ).getRegistrySkills(true);
      for (const skill of registrySkills) {
        if (seen.has(skill.name)) continue;
        seen.add(skill.name);
        const sourceMap: Record<string, string> = {
          builtin: 'builtin',
          official: 'official',
          third_party: 'third_party',
        };
        skills.push({
          id: skill.name,
          name: skill.name,
          description: skill.description || '',
          status: resolveStatus(skill.name),
          category: 'general',
          parameters: [],
          createdAt: 0,
          updatedAt: 0,
          usageCount: 0,
          lastUsedAt: null,
          source: sourceMap[String(skill.source)] || 'builtin',
          version: skill.version || '1.0.0',
          filePath: `registry:${skill.name}`,
          frontmatter: {
            author: '',
            version: skill.version || '1.0.0',
            category: 'general',
          },
        });
      }
    } catch (_err) {
      // @ignore-catch: 内置技能注册表不可用时跳过（不阻断用户技能列表）
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ skills, total: skills.length }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function validateSkillIdParam(
  rawId: string,
  res: http.ServerResponse
): Promise<string | null> {
  const decoded = decodeURIComponent(rawId);
  const idError = await getCoreAPI().validateSkillId(decoded);
  if (idError) {
    res.writeHead(400, {
      'Content-Type': 'application/json; charset=utf-8',
    });
    res.end(
      JSON.stringify({
        error: { code: 'INVALID_PARAM', message: idError },
      })
    );
    return null;
  }
  return decoded;
}

export async function skillRelError(rel: string): Promise<string | null> {
  if (!rel) return '空路径';
  const normalized = rel.replace(/\\/g, '/');
  if (normalized.includes('..')) return `非法条目路径: ${rel}`;
  if (path.isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized)) {
    return `非法条目路径: ${rel}`;
  }
  for (const seg of normalized.split('/')) {
    if (!seg || seg === '.') continue;
    const err = await getCoreAPI().validateSkillId(seg);
    if (err) return `非法条目路径: ${rel} (${err})`;
  }
  return null;
}

export function sanitizeSkillFrontmatterValue(
  value: string,
  maxLen: number
): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/^---\s*/, '')
    .slice(0, maxLen)
    .trim();
}

export async function handleSystemSkillContent(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  skillId: string
): Promise<void> {
  try {
    const decodedId = decodeURIComponent(skillId);
    const idError = await getCoreAPI().validateSkillId(decodedId);
    if (idError) {
      res.writeHead(400, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({
          error: { code: 'INVALID_PARAM', message: idError },
        })
      );
      return;
    }

    const { readFile } = await import('fs/promises');
    const { existsSync } = await import('fs');
    const { resolveProjectRoot, resolvePyappHome } =
      await import('@openliri/infra/environment');
    const pathMod = await import('path');

    const candidateDirs = [
      pathMod.join(
        resolveProjectRoot(),
        'app',
        'src',
        'builtin',
        'skills',
        decodedId
      ),
      pathMod.join(resolvePyappHome(), 'skills', decodedId),
    ];

    let skillFile = '';
    for (const dir of candidateDirs) {
      const candidate = pathMod.join(dir, 'SKILL.md');
      if (existsSync(candidate)) {
        skillFile = candidate;
        break;
      }
    }

    if (!skillFile) {
      // 2026-08-06：内置技能为程序化定义（BundledSkillLoader），无 SKILL.md 文件；
      // 回退读取 registry 中 BUILTIN 源技能的 prompt 内容
      try {
        const builtin = await (
          await getCoreAPI().getSkillsOpsPort()
        ).getBuiltinSkillPromptContent(decodedId);
        if (builtin) {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
          });
          res.end(
            JSON.stringify({
              content: builtin.content,
              rawContent: builtin.content,
              frontmatter: {
                name: builtin.name,
                description: builtin.description,
                version: builtin.version,
              },
              linkedFiles: [],
            })
          );
          return;
        }
      } catch (_err) {
        // @ignore-catch: 内置技能回退失败则正常 404
      }
      res.writeHead(404, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify({ error: { message: '技能未找到' } }));
      return;
    }

    const rawContent = await readFile(skillFile, 'utf-8');
    let content = rawContent;
    const frontmatter: Record<string, unknown> = {};
    const linkedFiles: string[] = [];

    const fmMatch = rawContent.match(/^---\n([\s\S]*?)\n---\n/);
    if (fmMatch) {
      content = rawContent.slice(fmMatch[0].length);
      const lines = fmMatch[1].split('\n');
      for (const line of lines) {
        const m = line.match(/^(\w[\w-]*):\s*(.+)$/);
        if (m) frontmatter[m[1]] = m[2].trim();
      }
    }

    // 收集关联文件
    const skillDir = pathMod.dirname(skillFile);
    try {
      const entries = await (
        await import('fs/promises')
      ).readdir(skillDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && entry.name !== 'SKILL.md') {
          linkedFiles.push(entry.name);
        }
      }
    } catch (scanErr) {
      // KB-SKILL-SCAN（2026-08-29）：关联文件扫描失败静默 → 链接文件列表缺失
      logger.debug('技能关联文件扫描失败', {
        skillId,
        error: scanErr instanceof Error ? scanErr.message : String(scanErr),
      });
      /* ignore */
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        content,
        rawContent,
        frontmatter,
        linkedFiles,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleExportSkills(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { resolvePyappHome } = await import('@openliri/infra/environment');
    const { default: AdmZipClass } = await import('adm-zip');

    const userSkillsDir = path.join(resolvePyappHome(), 'skills');
    const zip = new AdmZipClass();

    if (fs.existsSync(userSkillsDir)) {
      const entries = fs.readdirSync(userSkillsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (
          entry.name.startsWith('.') ||
          entry.name.endsWith('.tmp') ||
          entry.name.endsWith('.bak')
        ) {
          continue; // 跳过隐藏/过渡目录（v1.5：导出不含 .tmp/.bak）
        }
        const skillDir = path.join(userSkillsDir, entry.name);
        const zipPrefix = `skills/${entry.name}`;
        // skill.json（元数据，从 SKILL.md frontmatter 提取）
        const skillMd = path.join(skillDir, 'SKILL.md');
        if (fs.existsSync(skillMd)) {
          const raw = fs.readFileSync(skillMd, 'utf-8');
          const fm = raw.match(/^---\n([\s\S]*?)\n---\n/);
          const meta: Record<string, unknown> = {};
          if (fm) {
            for (const line of fm[1].split('\n')) {
              const m = line.match(/^(\w[\w-]*):\s*(.+)$/);
              if (m) meta[m[1]] = m[2].trim();
            }
          }
          zip.addFile(
            `${zipPrefix}/skill.json`,
            Buffer.from(
              JSON.stringify(
                { id: entry.name, ...meta, manifestVersion: '1.0' },
                null,
                2
              ),
              'utf-8'
            )
          );
        }
        zip.addLocalFolder(skillDir, zipPrefix);
      }
    }

    const buffer = zip.toBuffer();
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="skills-export-${Date.now()}.zip"`,
    });
    res.end(buffer);
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleImportSkill(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { resolvePyappHome } = await import('@openliri/infra/environment');
    const body = JSON.parse((await readRequestBody(req)) || '{}');

    const userSkillsDir = path.join(resolvePyappHome(), 'skills');
    let skillId = '';
    let files: Record<string, string> = {};

    if (typeof body.zipBase64 === 'string') {
      const { default: AdmZipClass } = await import('adm-zip');
      const zip = new AdmZipClass(Buffer.from(body.zipBase64, 'base64'));
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue;
        const parts = entry.entryName
          .replace(/\\/g, '/')
          .split('/')
          .filter(Boolean);
        // 顶层目录名作为技能 id（skills/<id>/... 或 <id>/...）
        const first = parts[0];
        if (!skillId) skillId = first === 'skills' ? parts[1] || '' : first;
        const rel = (first === 'skills' ? parts.slice(2) : parts.slice(1)).join(
          '/'
        );
        if (!rel) continue;
        // zip-slip 防护（S0-2 强化）：规范化路径必须落在技能目录内
        const relErr = await skillRelError(rel);
        if (relErr) {
          res.writeHead(400, {
            'Content-Type': 'application/json; charset=utf-8',
          });
          res.end(
            JSON.stringify({
              error: {
                code: 'SKILL_IMPORT_REJECTED',
                message: `${relErr}（来源: ${entry.entryName}）`,
              },
            })
          );
          return;
        }
        files[rel] = entry.getData().toString('utf-8');
      }
    } else if (body.skillId && body.files && typeof body.files === 'object') {
      skillId = String(body.skillId);
      files = body.files;
      // S0-2：JSON files 分支 rel 校验（此前遗漏，可写出任意路径）
      for (const rel of Object.keys(files)) {
        const relErr = await skillRelError(rel);
        if (relErr) {
          res.writeHead(400, {
            'Content-Type': 'application/json; charset=utf-8',
          });
          res.end(
            JSON.stringify({
              error: { code: 'SKILL_IMPORT_REJECTED', message: relErr },
            })
          );
          return;
        }
      }
    } else if (Array.isArray(body.skills)) {
      // S2-1 双兼容：{ skills: [{ name, description, category }] } 简易导入
      const imported: string[] = [];
      for (const item of body.skills) {
        if (!item || typeof item.name !== 'string' || !item.name.trim()) {
          continue;
        }
        const name = item.name.trim();
        const safeName =
          (await getCoreAPI().sanitizeSkillId(name)) || 'unnamed-skill';
        const skillDir = path.join(userSkillsDir, safeName);
        fs.mkdirSync(skillDir, { recursive: true });
        const frontmatter = [
          '---',
          `name: ${sanitizeSkillFrontmatterValue(name, 200)}`,
          `description: ${sanitizeSkillFrontmatterValue(
            String(item.description ?? ''),
            1000
          )}`,
          `category: ${sanitizeSkillFrontmatterValue(
            String(item.category ?? 'general'),
            100
          )}`,
          'version: 1.0.0',
          '---',
          '',
        ].join('\n');
        fs.writeFileSync(path.join(skillDir, 'SKILL.md'), frontmatter, 'utf-8');
        imported.push(safeName);
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify({ success: true, imported }));
      // 写盘后重载 registry，使新技能立即可被 SkillTool/注入感知（不阻塞响应）
      void reloadUserSkillsAfterWrite();
      return;
    }

    if (!skillId || Object.keys(files).length === 0) {
      res.writeHead(400, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({
          error: {
            code: 'INVALID_PARAM',
            message: '需要 zipBase64 或 skillId+files',
          },
        })
      );
      return;
    }

    // 基础 id 校验（v1.5 阶段 4：safeSkillId 白名单）
    const idError = await getCoreAPI().validateSkillId(skillId);
    if (idError) {
      res.writeHead(400, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({
          error: { code: 'INVALID_PARAM', message: idError },
        })
      );
      return;
    }

    const target = path.join(userSkillsDir, skillId);
    fs.mkdirSync(target, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const dest = path.join(target, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content, 'utf-8');
    }

    // 导入权限审批（v1.5 阶段 4，P3-13）：解析 SKILL.md permissions，
    // 含敏感权限（file-write/command/host-access）→ 先落盘"未启用"，待用户确认
    let requiresApproval = false;
    const skillMdPath = path.join(target, 'SKILL.md');
    if (fs.existsSync(skillMdPath)) {
      if (
        await getCoreAPI().skillMdRequiresApproval(
          fs.readFileSync(skillMdPath, 'utf-8')
        )
      ) {
        fs.writeFileSync(path.join(target, '.enabled'), 'false', 'utf-8');
        requiresApproval = true;
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, skillId, requiresApproval }));
    // 写盘后重载 registry，使新技能立即可被 SkillTool/注入感知（不阻塞响应）
    void reloadUserSkillsAfterWrite();
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleCloneSkill(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  skillId: string
): Promise<void> {
  try {
    const decoded = await validateSkillIdParam(skillId, res);
    if (decoded === null) return;

    const { resolvePyappHome } = await import('@openliri/infra/environment');
    const userSkillsDir = path.join(resolvePyappHome(), 'skills');
    const src = path.join(userSkillsDir, decoded);

    if (!fs.existsSync(src)) {
      res.writeHead(404, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({
          error: { code: 'SKILL_NOT_FOUND', message: '技能未找到' },
        })
      );
      return;
    }

    let newId = `${skillId}-copy`;
    let counter = 2;
    while (fs.existsSync(path.join(userSkillsDir, newId))) {
      newId = `${skillId}-copy${counter}`;
      counter++;
    }

    fs.cpSync(src, path.join(userSkillsDir, newId), { recursive: true });

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, skillId: newId }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleSkillFiles(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  skillId: string
): Promise<void> {
  try {
    const decoded = await validateSkillIdParam(skillId, res);
    if (decoded === null) return;

    const { resolvePyappHome } = await import('@openliri/infra/environment');
    const userSkillsDir = path.join(resolvePyappHome(), 'skills');
    const skillDir = path.join(userSkillsDir, decoded);

    if (!fs.existsSync(skillDir)) {
      res.writeHead(404, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({
          error: { code: 'SKILL_NOT_FOUND', message: '技能未找到' },
        })
      );
      return;
    }

    const files: Array<{ name: string; size: number }> = [];
    const walk = (dir: string, prefix: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(full, rel);
        } else {
          files.push({ name: rel, size: fs.statSync(full).size });
        }
      }
    };
    walk(skillDir, '');

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ files }));
  } catch (err) {
    sendError(res, err);
  }
}
