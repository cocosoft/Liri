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
 * 用户技能安装服务（2026-12-15，P0）
 *
 * 统一入口：校验来源 → 解析/校验 frontmatter → 写入 `~/.pyapp/skills/<name>/` →
 * 热重载 registry + 刷新注入。`skill(op="install")` 与 HTTP 导入写盘后走同一条
 * 重载链（`reloadUserSkills`），不再让模型手写文件或查源码找重载。
 */

import { existsSync } from 'fs';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'fs/promises';
import { homedir } from 'os';
import { basename, dirname, extname, isAbsolute, join } from 'path';
import {
  resolveUserSkillsDir,
  resolveVendorSkillsDir,
} from '@openliri/infra/environment';
import { ErrorSeverity, ValidationError } from '@openliri/infra/error';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { checkSsrf } from '@openliri/infra/security/ssrf';
import { getLogger } from '@openliri/infra/monitoring';
import { reloadUserSkills } from './BuiltinSkillBootstrap';
import type { SkillFrontmatter } from './types';
import { skillRegistry } from './skillSingletons';
import { parseSkillFrontmatter } from './utils/skillParser';
import { validateSkillFrontmatter } from './utils/skillValidator';
import { skillMdRequiresApproval } from './loaders/adapter/SkillPermission';
import {
  sanitizeSkillId,
  validateSkillId,
} from './loaders/adapter/safeSkillId';
import { BUNDLED_SKILL_NAMES } from './loaders/sources/BundledSkillLoader';

const logger = getLogger('skills:installer');

/** 单个技能包允许的最大文件数 / 总体积（防误装与 zip 炸弹） */
const MAX_FILES = 200;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
/** 下载/压缩包本体的上限 */
const MAX_SOURCE_BYTES = 10 * 1024 * 1024;

export interface SkillInstallInput {
  /** 显式技能名（可选；缺省取 frontmatter.name 或来源名） */
  name?: string;
  /** SKILL.md 原文（Markdown + YAML frontmatter） */
  content?: string;
  /** 本地路径：目录 / .md 文件 / .zip 压缩包 */
  path?: string;
  /** http(s) URL：返回 SKILL.md 文本或 zip 压缩包 */
  url?: string;
  /** 同名技能已存在时是否覆盖更新（默认 false） */
  overwrite?: boolean;
}

export interface SkillInstallResult {
  name: string;
  description: string;
  path: string;
  enabled: boolean;
  requiresApproval: boolean;
  updated: boolean;
  message: string;
}

interface SourcePayload {
  files: Map<string, Buffer>;
  derivedName?: string;
}

function invalid(message: string): ValidationError {
  return new ValidationError(
    message,
    ErrorSeverity.MEDIUM,
    'SKILL_INSTALL_INVALID'
  );
}

function expandHome(inputPath: string): string {
  if (inputPath === '~') return homedir();
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return join(homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function isZipBuffer(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b;
}

function assertSafeRel(rel: string): void {
  if (!rel) throw invalid('技能包包含空路径条目');
  if (rel.includes('\\')) throw invalid(`技能包路径含反斜杠：${rel}`);
  if (isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) {
    throw invalid(`技能包包含绝对路径：${rel}`);
  }
  for (const seg of rel.split('/')) {
    if (seg === '..' || seg === '.') {
      throw invalid(`技能包包含非法路径：${rel}`);
    }
  }
}

/** 目录来源：定位 SKILL.md 所在根目录并收集全部文件 */
async function collectFromDirectory(inputDir: string): Promise<SourcePayload> {
  const root = await resolveSkillDir(inputDir);
  const files = await readDirectoryFiles(root);
  return { files, derivedName: basename(root) };
}

async function resolveSkillDir(inputDir: string): Promise<string> {
  if (existsSync(join(inputDir, 'SKILL.md'))) return inputDir;
  const entries = await readdir(inputDir, { withFileTypes: true });
  const candidates = entries
    .filter(
      (e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== '__MACOSX'
    )
    .map((e) => join(inputDir, e.name))
    .filter((dir) => existsSync(join(dir, 'SKILL.md')));
  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length === 0) {
    throw invalid(`目录中未找到 SKILL.md：${inputDir}`);
  }
  throw invalid(
    `目录中发现多个技能（${candidates.map((d) => basename(d)).join('、')}），请指定具体技能目录`
  );
}

async function readDirectoryFiles(root: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  let count = 0;
  let totalBytes = 0;

  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (
        entry.name === '__MACOSX' ||
        entry.name === '.DS_Store' ||
        entry.name === '.enabled'
      ) {
        continue;
      }
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, rel);
        continue;
      }
      if (!entry.isFile()) continue; // 跳过符号链接/设备等非常规条目
      assertSafeRel(rel);
      if (++count > MAX_FILES) {
        throw invalid(`技能包文件数超过上限（${MAX_FILES}）`);
      }
      const buf = await readFile(full);
      totalBytes += buf.length;
      if (totalBytes > MAX_TOTAL_BYTES) {
        throw invalid('技能包总体积超过上限（10MB）');
      }
      files.set(rel, buf);
    }
  };

  await walk(root, '');
  return files;
}

function collectFromZip(buf: Buffer): SourcePayload {
  if (buf.length > MAX_SOURCE_BYTES) {
    throw invalid('zip 文件超过上限（10MB）');
  }
  const archive = ZipArchive.open(buf);
  const entries = archive.list();
  if (entries.length > MAX_FILES) {
    throw invalid(`zip 条目数超过上限（${MAX_FILES}）`);
  }
  let declaredTotal = 0;
  for (const entry of entries) declaredTotal += entry.uncompressedSize;
  if (declaredTotal > MAX_TOTAL_BYTES) {
    throw invalid('zip 解压后总体积超过上限（10MB）');
  }

  const normalized: Array<{ rawName: string; rel: string }> = [];
  for (const entry of entries) {
    const rel = entry.name.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel || rel.endsWith('/')) continue;
    if (rel.startsWith('__MACOSX/') || rel.endsWith('/.DS_Store')) continue;
    assertSafeRel(rel);
    normalized.push({ rawName: entry.name, rel });
  }

  const mdEntries = normalized.filter(
    (e) => e.rel === 'SKILL.md' || e.rel.toLowerCase().endsWith('/skill.md')
  );
  if (mdEntries.length === 0) throw invalid('zip 中未找到 SKILL.md');
  mdEntries.sort((a, b) => a.rel.split('/').length - b.rel.split('/').length);
  const chosen = mdEntries[0]!;
  const rootPrefix = chosen.rel.includes('/')
    ? chosen.rel.slice(0, chosen.rel.lastIndexOf('/') + 1)
    : '';

  const files = new Map<string, Buffer>();
  let totalBytes = 0;
  for (const entry of normalized) {
    if (!entry.rel.startsWith(rootPrefix)) continue;
    const rel = entry.rel.slice(rootPrefix.length);
    if (!rel || rel === '.enabled') continue;
    assertSafeRel(rel);
    const content = archive.read(entry.rawName);
    totalBytes += content.length;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw invalid('zip 解压后总体积超过上限（10MB）');
    }
    files.set(rel, content);
  }
  const folder = rootPrefix.split('/').filter(Boolean).pop();
  return { files, derivedName: folder };
}

async function collectFromPath(rawPath: string): Promise<SourcePayload> {
  const fsPath = expandHome(rawPath);
  if (!existsSync(fsPath)) throw invalid(`路径不存在：${rawPath}`);
  const st = await stat(fsPath);
  if (st.isDirectory()) return collectFromDirectory(fsPath);
  if (!st.isFile()) throw invalid(`不支持的路径类型：${rawPath}`);
  const buf = await readFile(fsPath);
  if (isZipBuffer(buf)) return collectFromZip(buf);
  const ext = extname(fsPath).toLowerCase();
  if (ext === '.md' || ext === '.markdown') {
    return {
      files: new Map([['SKILL.md', buf]]),
      derivedName: basename(fsPath, ext),
    };
  }
  throw invalid(
    `不支持的文件类型：${ext || '无扩展名'}（支持 SKILL.md / .md / .zip / 目录）`
  );
}

async function collectFromUrl(rawUrl: string): Promise<SourcePayload> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    // @ignore-catch: URL 解析失败转为可行动校验错误
    throw invalid(`URL 不合法：${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalid('仅支持 http/https URL');
  }
  // 复用 infra 唯一 SSRF 判据（内网/回环/元数据/混淆 IP/DNS 解析到内网）
  const ssrf = await checkSsrf(parsed.toString());
  if (ssrf.blocked || !ssrf.safe) {
    throw invalid('不允许从本机或内网地址安装技能');
  }
  const res = await fetch(parsed, {
    signal: AbortSignal.timeout(30_000),
    redirect: 'follow',
  });
  if (!res.ok) throw invalid(`下载技能失败：HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_SOURCE_BYTES) {
    throw invalid('下载内容超过上限（10MB）');
  }
  if (isZipBuffer(buf)) return collectFromZip(buf);
  const derivedName =
    basename(parsed.pathname).replace(/\.(md|markdown)$/i, '') || undefined;
  return { files: new Map([['SKILL.md', buf]]), derivedName };
}

async function resolvePayload(
  input: SkillInstallInput
): Promise<SourcePayload> {
  const rawPath = typeof input.path === 'string' ? input.path.trim() : '';
  const rawUrl = typeof input.url === 'string' ? input.url.trim() : '';
  const rawContent =
    typeof input.content === 'string' ? input.content.trim() : '';
  const provided = [rawPath, rawUrl, rawContent].filter(Boolean);
  if (provided.length === 0) {
    throw invalid('缺少安装来源：请提供 path / url / content 之一');
  }
  if (provided.length > 1) {
    throw invalid('一次只能提供一个安装来源（path / url / content）');
  }
  if (rawPath) return collectFromPath(rawPath);
  if (rawUrl) return collectFromUrl(rawUrl);
  return { files: new Map([['SKILL.md', Buffer.from(rawContent, 'utf8')]]) };
}

function resolveSkillName(
  payload: SourcePayload,
  frontmatterName: string | undefined,
  explicitName: string | undefined
): string {
  const explicit = explicitName?.trim() ?? '';
  const fm = frontmatterName?.trim() ?? '';
  if (explicit && fm && explicit !== fm) {
    throw invalid(
      `显式 name「${explicit}」与 SKILL.md frontmatter.name「${fm}」不一致`
    );
  }
  const raw = explicit || fm || payload.derivedName || '';
  if (!raw) {
    throw invalid(
      '无法确定技能名：请在 SKILL.md frontmatter 写 name 或传 name 参数'
    );
  }
  const safeName = sanitizeSkillId(raw);
  const idError = validateSkillId(safeName);
  if (idError) throw invalid(`技能名不合法：${idError}`);
  if ((BUNDLED_SKILL_NAMES as readonly string[]).includes(safeName)) {
    throw invalid(`技能名「${safeName}」与内置技能冲突，请换一个名称`);
  }
  const registered = skillRegistry.get(safeName, { includeDisabled: true });
  if (registered && registered.loadedFrom !== 'user') {
    throw invalid(`技能名「${safeName}」已被内置/第三方技能占用`);
  }
  return safeName;
}

async function writeSkillDir(
  targetDir: string,
  files: Map<string, Buffer>,
  requiresApproval: boolean
): Promise<void> {
  const skillsDir = dirname(targetDir);
  await mkdir(skillsDir, { recursive: true });
  const stagingDir = join(
    skillsDir,
    `.${basename(targetDir)}.install-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  try {
    for (const [rel, content] of files) {
      assertSafeRel(rel);
      const dest = join(stagingDir, rel);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, content);
    }
    if (!files.has('SKILL.md')) {
      throw invalid('技能包缺少根目录 SKILL.md');
    }
    if (requiresApproval) {
      await writeFile(join(stagingDir, '.enabled'), 'false', 'utf8');
    }
    if (existsSync(targetDir)) {
      await rm(targetDir, { recursive: true, force: true });
    }
    await rename(stagingDir, targetDir);
  } catch (err) {
    try {
      await rm(stagingDir, { recursive: true, force: true });
    } catch {
      // @ignore-catch: 清理暂存目录失败不能覆盖原始安装错误
    }
    throw err;
  }
}

/**
 * 安装/更新用户技能。
 * 成功后 registry 与注入列表已刷新（可立即 `skill(op="list")` / `skill(op="run")`）。
 */
export async function installSkill(
  input: SkillInstallInput
): Promise<SkillInstallResult> {
  const payload = await resolvePayload(input);
  const skillMd = payload.files.get('SKILL.md');
  if (!skillMd) throw invalid('技能包缺少根目录 SKILL.md');
  const skillMdText = skillMd.toString('utf8');

  const parsed = parseSkillFrontmatter(skillMdText);
  const frontmatter = parsed.frontmatter as SkillFrontmatter;
  if (!parsed.content.trim()) {
    throw invalid('SKILL.md 正文为空');
  }
  if (!frontmatter.description || !frontmatter.description.trim()) {
    throw invalid('SKILL.md frontmatter 缺少 description（技能触发依据）');
  }
  const name = resolveSkillName(
    payload,
    typeof frontmatter.name === 'string' ? frontmatter.name : undefined,
    typeof input.name === 'string' ? input.name : undefined
  );
  const validation = validateSkillFrontmatter(frontmatter, name);
  if (!validation.valid) {
    throw invalid(
      `SKILL.md frontmatter 校验失败：${validation.errors.join('；')}`
    );
  }

  const targetDir = join(resolveUserSkillsDir(), name);
  // #2673：跨目录查重——同名第三方技能即使未进 registry 也不得静默双装
  const vendorDir = join(resolveVendorSkillsDir(), name);
  if (existsSync(vendorDir)) {
    throw invalid(
      `技能名「${name}」已被第三方市场技能占用（${vendorDir}），请先卸载或使用其他名称`
    );
  }
  const existed = existsSync(targetDir);
  if (existed && input.overwrite !== true) {
    throw invalid(`技能「${name}」已存在；如需覆盖更新请传 overwrite=true`);
  }
  const requiresApproval = skillMdRequiresApproval(skillMdText);
  await writeSkillDir(targetDir, payload.files, requiresApproval);

  await reloadUserSkills();
  const registered = skillRegistry.get(name, { includeDisabled: true });
  if (!registered) {
    throw invalid(`已写入 ${targetDir}，但热重载后注册表未包含技能「${name}」`);
  }
  const enabled = skillRegistry.has(name);
  const action = existed ? '已更新' : '已安装';
  const message = requiresApproval
    ? `${action}技能「${name}」到 ${targetDir}；因声明了敏感权限，已标记为待审批（.enabled=false），需用户启用后生效`
    : `${action}技能「${name}」，已热重载并生效（可在 skill(op="list") 看到）`;
  logger.info('installSkill', {
    name,
    updated: existed,
    requiresApproval,
    enabled,
  });
  return {
    name,
    description: registered.description,
    path: targetDir,
    enabled,
    requiresApproval,
    updated: existed,
    message,
  };
}
