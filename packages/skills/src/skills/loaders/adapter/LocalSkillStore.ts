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
 * LocalSkillStore（泛型版）
 * 通用本地技能存储管理，负责第三方技能的持久化存储与索引维护。
 * 通过泛型参数 T 适配不同市场的内部技能格式。
 * 技能文件存储在 <skillsPath>/ 目录下，通过 index.json 维护元数据索引。
 */

import { join } from 'path';
import {
  copyFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  mkdirSync,
} from 'fs';
import { resolveVendorSkillsDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import type { InstalledThirdPartySkill, LocalSkillSearchResult } from './types';

const logger = getLogger('skills:localStore');

/**
 * 技能索引文件结构
 */
interface SkillIndex {
  version: string;
  updatedAt: number;
  skills: Record<string, InstalledThirdPartySkill>;
}

const INDEX_FILE = 'index.json';
const INDEX_VERSION = '1.0';

/**
 * 搜索字段提取器
 * 各适配器提供此函数，从内部技能格式中提取搜索所需字段。
 */
export type SearchFieldExtractor<
  T extends InstalledThirdPartySkill = InstalledThirdPartySkill,
> = (skill: T) => {
  name: string;
  description: string;
  tags?: string[];
  category?: string;
  id: string;
};

/**
 * 默认搜索字段提取器（直接从 meta 中提取）
 */
function defaultSearchExtractor(
  skill: InstalledThirdPartySkill
): ReturnType<SearchFieldExtractor> {
  return {
    id: skill.meta.id,
    name: skill.meta.name,
    description: skill.meta.description,
    tags: skill.meta.tags,
    category: skill.meta.category,
  };
}

/**
 * LocalSkillStore 配置
 */
export interface LocalSkillStoreConfig {
  /** 技能存储根目录 */
  skillsPath?: string;
}

/**
 * LocalSkillStore
 * 泛型本地技能存储，管理第三方技能目录。
 * 参数 T 为适配器内部技能类型（需满足 InstalledThirdPartySkill 约束）。
 */
export class LocalSkillStore<
  T extends InstalledThirdPartySkill = InstalledThirdPartySkill,
> {
  private skillsPath: string;
  private index: SkillIndex = {
    version: INDEX_VERSION,
    updatedAt: Date.now(),
    skills: {},
  };
  private initialized = false;
  private searchExtractor: SearchFieldExtractor<T>;

  /**
   * 构造函数
   * @param config 存储配置
   * @param searchExtractor 搜索字段提取器（可选，默认从 meta 提取）
   */
  constructor(
    config: LocalSkillStoreConfig = {},
    searchExtractor?: SearchFieldExtractor<T>
  ) {
    // 2026-08-06：第三方技能（ClawHub 等市场安装）默认存 ~/.pyapp/skills/vendor/，
    // 与用户手工创建的技能（~/.pyapp/skills/）物理隔离，避免来源混淆。
    this.skillsPath = config.skillsPath || resolveVendorSkillsDir();
    this.searchExtractor =
      searchExtractor || (defaultSearchExtractor as SearchFieldExtractor<T>);
  }

  /**
   * 初始化存储
   * 确保目录存在，并加载已有索引
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    try {
      this.ensureDirectory();
      this.loadIndex();
      this.initialized = true;
      logger.debug(`LocalSkillStore 初始化完成: ${this.skillsPath}`);
    } catch (error) {
      // §1.9：统一 handleError 后上抛（初始化失败属致命，调用方决定降级）
      await handleError(error, {
        module: 'skills:localStore',
        action: 'initialize',
      }).catch(() => {});
      throw error;
    }
  }

  /**
   * 确保技能目录存在
   */
  private ensureDirectory(): void {
    if (!existsSync(this.skillsPath)) {
      mkdirSync(this.skillsPath, { recursive: true });
    }
  }

  /**
   * 加载索引文件
   */
  private loadIndex(): void {
    const indexPath = join(this.skillsPath, INDEX_FILE);
    if (existsSync(indexPath)) {
      try {
        const content = readFileSync(indexPath, 'utf-8');
        this.index = JSON.parse(content);
        logger.debug(
          `已加载技能索引，共 ${Object.keys(this.index.skills).length} 个技能`
        );
      } catch (error) {
        // #2677：索引损坏先保留原文件备份，再从 vendor 目录重建，禁止空索引覆盖原文件
        handleError(error, {
          module: 'skills:localStore',
          action: 'loadIndex',
        }).catch(() => {});
        try {
          copyFileSync(
            indexPath,
            join(this.skillsPath, `index.corrupt-${Date.now()}.json`)
          );
        } catch {
          // 备份失败仍尝试重建
        }
        const rebuilt = this.rebuildIndexFromDisk();
        this.index = rebuilt;
        try {
          this.saveIndex();
        } catch {
          // 重建落盘失败不覆盖损坏原文件（若 saveIndex 失败则保留现场）
        }
      }
    } else {
      // #2672：index.json 缺失但 vendor 目录已有技能（旁路写入/索引丢失）⇒ 扫盘补登
      const rebuilt = this.rebuildIndexFromDisk();
      this.index = rebuilt;
      if (Object.keys(rebuilt.skills).length > 0) {
        try {
          this.saveIndex();
        } catch {
          // 索引落盘失败不阻断读取（内存中已可见）
        }
      }
    }
  }

  /**
   * #2677：从 vendor 磁盘目录重建索引（扫描含 SKILL.md/claw.json 的子目录）。
   * 保留尽可能多的已安装技能与启用态（默认 enabled=true）。
   */
  private rebuildIndexFromDisk(): SkillIndex {
    const skills: Record<string, InstalledThirdPartySkill> = {};
    try {
      if (existsSync(this.skillsPath)) {
        for (const entry of readdirSync(this.skillsPath, {
          withFileTypes: true,
        })) {
          if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
          if (entry.name === 'audit') continue;
          const installPath = join(this.skillsPath, entry.name);
          const manifestPath = join(installPath, 'claw.json');
          const skillMdPath = join(installPath, 'SKILL.md');
          if (!existsSync(manifestPath) && !existsSync(skillMdPath)) continue;
          let meta: Record<string, unknown> = {};
          if (existsSync(manifestPath)) {
            try {
              meta = JSON.parse(readFileSync(manifestPath, 'utf-8')) as Record<
                string,
                unknown
              >;
            } catch {
              meta = {};
            }
          }
          let name =
            typeof meta.name === 'string' && meta.name.trim()
              ? meta.name.trim()
              : entry.name;
          let description =
            typeof meta.description === 'string' ? meta.description : '';
          if (existsSync(skillMdPath)) {
            try {
              const text = readFileSync(skillMdPath, 'utf-8');
              const nameMatch = text.match(/^name:\s*(.+)$/m);
              if (nameMatch && !meta.name) name = nameMatch[1]!.trim();
              const descMatch = text.match(/^description:\s*(.+)$/m);
              if (descMatch && !description) {
                description = descMatch[1]!.trim();
              }
            } catch {
              // ignore unreadable skill file
            }
          }
          const id =
            typeof meta.id === 'string' && meta.id.trim()
              ? meta.id.trim()
              : entry.name;
          const existsMarker = join(installPath, '.enabled');
          const enabled = existsSync(existsMarker)
            ? readFileSync(existsMarker, 'utf-8').trim() !== 'false'
            : true;
          skills[id] = {
            meta: {
              id,
              name,
              version:
                typeof meta.version === 'string' ? meta.version : '0.0.0',
              description,
            },
            installPath,
            installedAt: Date.now(),
            updatedAt: Date.now(),
            enabled,
            files: [],
            sourceUrl:
              typeof meta.sourceUrl === 'string' ? meta.sourceUrl : '',
          } as unknown as InstalledThirdPartySkill;
        }
      }
    } catch (error) {
      logger.warn('从磁盘重建技能索引失败', { error: String(error) });
    }
    return {
      version: INDEX_VERSION,
      updatedAt: Date.now(),
      skills,
    };
  }

  /**
   * 保存索引文件
   */
  private saveIndex(): void {
    this.index.updatedAt = Date.now();
    const indexPath = join(this.skillsPath, INDEX_FILE);
    writeFileSync(indexPath, JSON.stringify(this.index, null, 2), 'utf-8');
  }

  /**
   * 获取技能存储路径
   */
  getSkillsPath(): string {
    return this.skillsPath;
  }

  /**
   * 获取所有已安装技能
   */
  async getAllSkills(): Promise<T[]> {
    return Object.values(this.index.skills) as T[];
  }

  /**
   * 获取所有已安装技能（同步版本，用于回退加载器）
   */
  getAllSkillsSync(): T[] {
    return Object.values(this.index.skills) as T[];
  }

  /**
   * 根据 ID 获取技能
   * @param skillId 技能 ID
   */
  async getSkill(skillId: string): Promise<T | null> {
    return (this.index.skills[skillId] as T) || null;
  }

  /**
   * 添加技能到索引
   * @param skill 已安装的技能
   */
  async addSkill(skill: T): Promise<void> {
    this.index.skills[skill.meta.id] = skill;
    this.saveIndex();
  }

  /**
   * 更新技能索引
   * @param skillId 技能 ID
   * @param skill 更新后的技能信息
   */
  async updateSkill(skillId: string, skill: T): Promise<void> {
    if (this.index.skills[skillId]) {
      this.index.skills[skillId] = skill;
      this.saveIndex();
    }
  }

  /**
   * 从索引中移除技能
   * @param skillId 技能 ID
   */
  async removeSkill(skillId: string): Promise<void> {
    delete this.index.skills[skillId];
    this.saveIndex();
  }

  /**
   * 设置技能启用/禁用状态
   * @param skillId 技能 ID
   * @param enabled 是否启用
   */
  async setEnabled(skillId: string, enabled: boolean): Promise<void> {
    const skill = this.index.skills[skillId];
    if (skill) {
      skill.enabled = enabled;
      this.saveIndex();
    }
  }

  /**
   * 获取技能的安装目录路径
   * @param skillId 技能 ID
   */
  getSkillInstallPath(skillId: string): string {
    // 4.3：仓库形态 skillId（github:owner/repo 等）含 `:`/`/`，在 Windows 下为非法路径字符，
    // 统一映射为 `_`（如 github:owner/repo → github_owner_repo），保证目录可创建。
    // 2026-08-06 修复（低危 8）：补全 Windows 非法字符 < > " | ? * 及控制字符，防止目录创建失败
    const safeId = skillId.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');
    return join(this.skillsPath, safeId);
  }

  /**
   * 在本地已安装技能中搜索
   * @param query 搜索关键词
   * @param options 搜索选项
   */
  async searchLocal(
    query: string,
    options?: { category?: string; tags?: string[] }
  ): Promise<LocalSkillSearchResult[]> {
    const lowerQuery = query.toLowerCase();
    const skills = Object.values(this.index.skills) as T[];

    return skills
      .filter((skill) => {
        if (!skill.enabled) {
          return false;
        }

        const fields = this.searchExtractor(skill);

        const matchesQuery =
          !query ||
          fields.name.toLowerCase().includes(lowerQuery) ||
          fields.description.toLowerCase().includes(lowerQuery) ||
          fields.tags?.some((tag) => tag.toLowerCase().includes(lowerQuery));

        const matchesCategory =
          !options?.category || fields.category === options.category;

        const matchesTags =
          !options?.tags?.length ||
          options.tags.some((tag) => fields.tags?.includes(tag));

        return matchesQuery && matchesCategory && matchesTags;
      })
      .map((skill) => ({
        skill: skill.meta,
        source: 'builtin',
        installed: true,
      }));
  }

  /**
   * 导出已安装技能数据
   */
  exportData(): string {
    return JSON.stringify(this.index, null, 2);
  }

  /**
   * 导入技能数据
   * @param data JSON 格式的技能数据
   */
  importData(data: string): void {
    try {
      const imported = JSON.parse(data) as SkillIndex;
      if (imported.version && imported.skills) {
        Object.assign(this.index.skills, imported.skills);
        this.saveIndex();
        logger.info(`已导入 ${Object.keys(imported.skills).length} 个技能数据`);
      }
    } catch (error) {
      logger.error('技能数据导入失败', error as Error);
      throw new Error('技能数据格式无效');
    }
  }
}
