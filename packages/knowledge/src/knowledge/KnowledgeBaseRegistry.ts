/**
 * 知识库注册表 (KnowledgeBaseRegistry)
 *
 * 管理 ~/.pyapp/knowledge/ 下的知识库元数据。
 * 通过 .pyapp-knowledge.json 文件持久化知识库列表、启用状态、图标等信息。
 * 支持自动扫描目录发现未注册的知识库。
 */

import { join, resolve } from 'path';
import {
  readFile,
  writeFile,
  mkdir,
  readdir,
  rename,
  cp,
  rm,
} from 'fs/promises';
import { existsSync } from 'fs';
import { getLogger } from '@openliri/infra/monitoring';
import { isPathWithin, resolveKnowledgeDir } from '@openliri/infra/environment';
import { SimpleMutex } from '@openliri/kernel';
import {
  assertSafeKnowledgeBaseName,
  isReservedKnowledgeDir,
} from './knowledgeBaseNames';
export { assertValidKnowledgeBaseName } from './knowledgeBaseNames';

export interface KnowledgeBaseMeta {
  label: string;
  enabled: boolean;
  icon: string;
  createdAt: number;
  source: 'system' | 'user';
}

export interface KnowledgeBase {
  name: string;
  label: string;
  enabled: boolean;
  docCount: number;
  icon: string;
  createdAt: number;
  source: 'system' | 'user';
}

interface RegistryData {
  version: number;
  bases: Record<string, KnowledgeBaseMeta>;
}

const REGISTRY_VERSION = 1;
const REGISTRY_FILENAME = '.pyapp-knowledge.json';
/**
 * 删除知识库时的目录去向（`.trash-bases/<name>-<ts>`）。
 * 以 `.` 开头 ⇒ `scanAndRegister()` 天然跳过，不会把已删除的知识库重新登记。
 */
const TRASH_DIRNAME = '.trash-bases';

const logger = getLogger('knowledge:knowledgeBaseRegistry');

export class KnowledgeBaseRegistry {
  private knowledgeRoot: string;
  private registryPath: string;
  private data: RegistryData | null = null;
  private writeMutex = new SimpleMutex();

  constructor() {
    this.knowledgeRoot = resolveKnowledgeDir();
    this.registryPath = join(this.knowledgeRoot, REGISTRY_FILENAME);
  }

  /**
   * 获取知识库根目录
   */
  getKnowledgeRoot(): string {
    return this.knowledgeRoot;
  }

  /**
   * 重设知识库根目录（运行时迁移 / 测试沙箱隔离）。
   * 同步重设注册表文件路径并失效缓存。
   */
  setKnowledgeRoot(root: string): void {
    this.knowledgeRoot = root;
    this.registryPath = join(root, REGISTRY_FILENAME);
    this.data = null;
  }

  /**
   * 获取注册表文件路径
   */
  getRegistryPath(): string {
    return this.registryPath;
  }

  /**
   * 初始化注册表，确保知识库根目录存在
   */
  private async ensureRoot(): Promise<void> {
    if (!existsSync(this.knowledgeRoot)) {
      await mkdir(this.knowledgeRoot, { recursive: true });
    }
  }

  /**
   * 加载注册表数据，不存在则创建默认
   */
  private async load(): Promise<RegistryData> {
    if (this.data) return this.data;

    await this.ensureRoot();

    if (existsSync(this.registryPath)) {
      try {
        const content = await readFile(this.registryPath, 'utf-8');
        const parsed = JSON.parse(content) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('注册表结构无效');
        }
        const candidate = parsed as { bases?: unknown };
        if (
          !candidate.bases ||
          typeof candidate.bases !== 'object' ||
          Array.isArray(candidate.bases)
        ) {
          throw new Error('注册表结构无效：bases 必须是对象');
        }
        const bases: Record<string, KnowledgeBaseMeta> = {};
        for (const [name, value] of Object.entries(
          candidate.bases as Record<string, unknown>
        )) {
          if (!value || typeof value !== 'object' || Array.isArray(value)) {
            continue;
          }
          let safeName: string;
          try {
            safeName = assertSafeKnowledgeBaseName(this.knowledgeRoot, name);
          } catch {
            logger.warning('忽略非法知识库注册条目', { name });
            continue;
          }
          const meta = value as Partial<KnowledgeBaseMeta>;
          bases[safeName] = {
            label:
              typeof meta.label === 'string' && meta.label
                ? meta.label
                : safeName,
            enabled: typeof meta.enabled === 'boolean' ? meta.enabled : true,
            icon: typeof meta.icon === 'string' && meta.icon ? meta.icon : '📁',
            createdAt:
              typeof meta.createdAt === 'number' &&
              Number.isFinite(meta.createdAt)
                ? meta.createdAt
                : Date.now(),
            source: meta.source === 'system' ? 'system' : 'user',
          };
        }
        this.data = { version: REGISTRY_VERSION, bases };
        return this.data;
      } catch (err) {
        logger.warning('知识库注册表解析失败，将重建', {
          error: String(err),
        });
      }
    }

    this.data = await this.createDefaultRegistry();
    await this.persist();
    return this.data;
  }

  /**
   * 创建默认注册表
   */
  private async createDefaultRegistry(): Promise<RegistryData> {
    const now = Date.now();
    const data: RegistryData = {
      version: REGISTRY_VERSION,
      bases: {
        default: {
          label: '默认知识库',
          enabled: true,
          icon: '📚',
          createdAt: now,
          source: 'system',
        },
      },
    };

    await mkdir(join(this.knowledgeRoot, 'default'), { recursive: true });
    return data;
  }

  /**
   * 持久化注册表到文件
   */
  private async persist(): Promise<void> {
    if (!this.data) return;
    await this.ensureRoot();
    await this.writeMutex.acquire();
    try {
      // 原子写入：先写 .tmp，再 rename 替换
      const tmpPath = this.registryPath + '.tmp';
      await writeFile(tmpPath, JSON.stringify(this.data, null, 2), 'utf-8');
      await rename(tmpPath, this.registryPath);
    } finally {
      this.writeMutex.release();
    }
  }

  /**
   * 列出所有知识库，自动发现未注册的目录
   */
  async listBases(): Promise<KnowledgeBase[]> {
    const data = await this.load();
    await this.scanAndRegister(data);
    return this.buildBaseList(data);
  }

  /**
   * 获取已启用的知识库列表（用于 AI 搜索过滤）
   */
  async listActiveBases(): Promise<KnowledgeBase[]> {
    const all = await this.listBases();
    return all.filter((b) => b.enabled);
  }

  /**
   * 获取单个知识库
   */
  async getBase(name: string): Promise<KnowledgeBase | null> {
    let safeName: string;
    try {
      safeName = assertSafeKnowledgeBaseName(this.knowledgeRoot, name);
    } catch {
      return null;
    }
    const all = await this.listBases();
    return all.find((b) => b.name === safeName) || null;
  }

  /**
   * 创建新知识库
   */
  async createBase(
    name: string,
    label: string,
    icon?: string
  ): Promise<KnowledgeBase> {
    const safeName = assertSafeKnowledgeBaseName(this.knowledgeRoot, name);
    const data = await this.load();

    if (data.bases[safeName]) {
      throw new Error(`知识库 "${safeName}" 已存在`);
    }

    const baseDir = join(this.knowledgeRoot, safeName);
    if (existsSync(baseDir)) {
      throw new Error(`知识库目录 "${baseDir}" 已存在`);
    }
    const safeLabel =
      typeof label === 'string' && label.trim().length > 0
        ? label.trim()
        : safeName;
    const safeIcon =
      typeof icon === 'string' && icon.trim().length > 0 ? icon.trim() : '📁';
    let createdDir = false;
    try {
      await mkdir(baseDir, { recursive: true });
      createdDir = true;

      data.bases[safeName] = {
        label: safeLabel,
        enabled: true,
        icon: safeIcon,
        createdAt: Date.now(),
        source: 'user',
      };

      await this.persist();
      this.data = data;
    } catch (err) {
      delete data.bases[safeName];
      if (createdDir) {
        await rm(baseDir, { recursive: true, force: true }).catch(() => {});
      }
      throw err;
    }

    const docCount = await this.countDocs(safeName);

    return {
      name: safeName,
      label: safeLabel,
      enabled: true,
      docCount,
      icon: safeIcon,
      createdAt: data.bases[safeName].createdAt,
      source: 'user',
    };
  }

  /**
   * 更新知识库元数据
   */
  async updateBase(
    name: string,
    updates: Partial<Pick<KnowledgeBaseMeta, 'label' | 'enabled' | 'icon'>>
  ): Promise<KnowledgeBase> {
    const safeName = assertSafeKnowledgeBaseName(this.knowledgeRoot, name);
    const data = await this.load();

    if (!data.bases[safeName]) {
      throw new Error(`知识库 "${safeName}" 不存在`);
    }

    if (!updates || typeof updates !== 'object') updates = {};
    const target = data.bases[safeName];
    const nextMeta = { ...target };
    if (typeof updates.label === 'string' && updates.label.trim().length > 0) {
      nextMeta.label = updates.label.trim();
    }
    if (typeof updates.enabled === 'boolean') {
      nextMeta.enabled = updates.enabled;
    }
    if (typeof updates.icon === 'string' && updates.icon.trim().length > 0) {
      nextMeta.icon = updates.icon.trim();
    }

    data.bases[safeName] = nextMeta;
    try {
      await this.persist();
      this.data = data;
    } catch (err) {
      data.bases[safeName] = target;
      throw err;
    }

    const docCount = await this.countDocs(safeName);

    return {
      name: safeName,
      label: data.bases[safeName].label,
      enabled: data.bases[safeName].enabled,
      docCount,
      icon: data.bases[safeName].icon,
      createdAt: data.bases[safeName].createdAt,
      source: data.bases[safeName].source,
    };
  }

  /**
   * 删除知识库
   *
   * BUG-13（2026-10-22）：目录必须与注册表条目一起处置。`listBases()` 每次都会
   * `scanAndRegister()` 自动登记 `knowledgeRoot` 下的未注册目录 ⇒ 只删注册表条目时
   * 目录仍在，下次列表面板就把它"复活"（label 退化成目录名、createdAt 重置）。
   *
   * 处置方式：移入 `.trash-bases/<name>-<ts>`，而不是 `rm -rf` ——
   * ① 目录已离开扫描范围（`.` 开头被跳过）⇒ 不再复活；
   * ② 文档仍可人工恢复。
   * 顺序：先移目录再删注册表条目。移动失败 ⇒ 抛错且注册表不变（不留"删了一半"的状态）。
   */
  async deleteBase(name: string): Promise<void> {
    const safeName = assertSafeKnowledgeBaseName(this.knowledgeRoot, name);
    const data = await this.load();

    if (!data.bases[safeName]) {
      throw new Error(`知识库 "${safeName}" 不存在`);
    }

    const baseDir = join(this.knowledgeRoot, safeName);
    const entry = data.bases[safeName]!;
    let trashPath: string | null = null;
    if (existsSync(baseDir)) {
      const trashDir = join(this.knowledgeRoot, TRASH_DIRNAME);
      await mkdir(trashDir, { recursive: true });
      const baseTrashPath = join(trashDir, `${safeName}-${Date.now()}`);
      let candidate = baseTrashPath;
      let suffix = 1;
      while (existsSync(candidate)) {
        candidate = `${baseTrashPath}-${suffix++}`;
      }
      trashPath = candidate;
      await rename(baseDir, trashPath);
    }

    delete data.bases[safeName];
    try {
      await this.persist();
      this.data = data;
    } catch (err) {
      data.bases[safeName] = entry;
      if (trashPath && existsSync(trashPath)) {
        await rename(trashPath, baseDir).catch(() => {});
      }
      throw err;
    }
  }

  /**
   * 获取知识库下文档数量
   */
  async countDocs(baseName: string): Promise<number> {
    if (typeof baseName !== 'string' || !baseName) return 0;
    const baseDir = resolve(this.knowledgeRoot, baseName);
    if (
      baseDir === resolve(this.knowledgeRoot) ||
      !isPathWithin(this.knowledgeRoot, baseDir) ||
      !existsSync(baseDir)
    ) {
      return 0;
    }

    try {
      let count = 0;
      const walk = async (dir: string): Promise<void> => {
        const entries = await readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name.startsWith('.')) continue;
          if (entry.isDirectory()) {
            if (entry.name.toLowerCase() === 'raw') continue;
            await walk(join(dir, entry.name));
          } else if (entry.isFile() && entry.name.endsWith('.md')) {
            count++;
          }
        }
      };
      await walk(baseDir);
      return count;
    } catch (err) {
      logger.warning('统计知识库文档数量失败，返回 0', {
        baseName,
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  }

  /**
   * 扫描 knowledge/ 目录，自动注册未注册的子目录
   */
  private async scanAndRegister(data: RegistryData): Promise<void> {
    if (!existsSync(this.knowledgeRoot)) return;

    let changed = false;
    for (const key of Object.keys(data.bases)) {
      if (isReservedKnowledgeDir(key)) {
        delete data.bases[key];
        changed = true;
      }
    }
    const entries = await readdir(this.knowledgeRoot, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.')) continue;
      if (isReservedKnowledgeDir(entry.name)) continue;
      // issue #2142：自动登记前先做合法目录名校验，非法目录不再进入注册表
      try {
        assertSafeKnowledgeBaseName(this.knowledgeRoot, entry.name);
      } catch {
        continue;
      }
      if (data.bases[entry.name]) continue;

      data.bases[entry.name] = {
        label: entry.name,
        enabled: true,
        icon: '📁',
        createdAt: Date.now(),
        source: 'user',
      };
      changed = true;

      logger.info('自动发现并注册知识库', { name: entry.name });
    }

    if (changed) {
      this.data = data;
      await this.persist();
    }
  }

  /**
   * 构建返回给前端的知识库列表
   */
  private async buildBaseList(data: RegistryData): Promise<KnowledgeBase[]> {
    const result: KnowledgeBase[] = [];

    for (const [name, meta] of Object.entries(data.bases)) {
      const docCount = await this.countDocs(name);
      result.push({
        name,
        label: meta.label,
        enabled: meta.enabled,
        docCount,
        icon: meta.icon,
        createdAt: meta.createdAt,
        source: meta.source,
      });
    }

    result.sort((a, b) => a.createdAt - b.createdAt);
    return result;
  }

  /**
   * 复制知识库配置（仅元数据，不含文件内容）
   *
   * @param source 源知识库名称
   * @param target 目标知识库名称
   */
  async duplicateConfig(
    source: string,
    target: string
  ): Promise<KnowledgeBase> {
    const safeSource = assertSafeKnowledgeBaseName(this.knowledgeRoot, source);
    const safeTarget = assertSafeKnowledgeBaseName(this.knowledgeRoot, target);
    const data = await this.load();

    if (!data.bases[safeSource]) {
      throw new Error(`源知识库 "${safeSource}" 不存在`);
    }
    if (data.bases[safeTarget]) {
      throw new Error(`目标知识库 "${safeTarget}" 已存在`);
    }
    const targetDir = join(this.knowledgeRoot, safeTarget);
    if (existsSync(targetDir)) {
      throw new Error(`目标知识库目录 "${targetDir}" 已存在`);
    }

    await this.ensureDir(safeTarget);
    const sourceMeta = data.bases[safeSource]!;
    data.bases[safeTarget] = {
      label: `${sourceMeta.label} (副本)`,
      enabled: sourceMeta.enabled,
      icon: sourceMeta.icon,
      createdAt: Date.now(),
      source: 'user',
    };

    try {
      await this.persist();
      this.data = data;
    } catch (err) {
      delete data.bases[safeTarget];
      await rm(targetDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    logger.info('知识库配置复制完成', {
      source: safeSource,
      target: safeTarget,
    });
    return (await this.getBase(safeTarget))!;
  }

  /**
   * 完整克隆知识库（含所有知识文件）
   *
   * @param source 源知识库名称
   * @param target 目标知识库名称
   */
  async cloneBase(source: string, target: string): Promise<KnowledgeBase> {
    const safeSource = assertSafeKnowledgeBaseName(this.knowledgeRoot, source);
    const safeTarget = assertSafeKnowledgeBaseName(this.knowledgeRoot, target);
    const data = await this.load();

    if (!data.bases[safeSource]) {
      throw new Error(`源知识库 "${safeSource}" 不存在`);
    }
    if (data.bases[safeTarget]) {
      throw new Error(`目标知识库 "${safeTarget}" 已存在`);
    }

    const sourceDir = join(this.knowledgeRoot, safeSource);
    const targetDir = join(this.knowledgeRoot, safeTarget);

    if (!existsSync(sourceDir)) {
      throw new Error(`源知识库目录 "${sourceDir}" 不存在`);
    }
    if (existsSync(targetDir)) {
      throw new Error(`目标知识库目录 "${targetDir}" 已存在`);
    }

    try {
      // 复制目录及其全部内容
      await cp(sourceDir, targetDir, { recursive: true });

      // 注册新知识库
      const sourceMeta = data.bases[safeSource]!;
      data.bases[safeTarget] = {
        label: `${sourceMeta.label} (克隆)`,
        enabled: sourceMeta.enabled,
        icon: sourceMeta.icon,
        createdAt: Date.now(),
        source: 'user',
      };

      await this.persist();
      this.data = data;
    } catch (err) {
      delete data.bases[safeTarget];
      await rm(targetDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    logger.info('知识库克隆完成', { source: safeSource, target: safeTarget });
    return (await this.getBase(safeTarget))!;
  }

  /**
   * 确保知识库目录存在
   */
  private async ensureDir(baseName: string): Promise<void> {
    const safeName = assertSafeKnowledgeBaseName(this.knowledgeRoot, baseName);
    const dir = join(this.knowledgeRoot, safeName);
    if (!existsSync(dir)) {
      await mkdir(dir, { recursive: true });
    }
  }
}

let defaultRegistry: KnowledgeBaseRegistry | null = null;

export function getDefaultKnowledgeBaseRegistry(): KnowledgeBaseRegistry {
  if (!defaultRegistry) {
    defaultRegistry = new KnowledgeBaseRegistry();
  }
  return defaultRegistry;
}
