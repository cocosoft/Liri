import { create } from "zustand";
import {
  skillService,
  type Skill,
  type SkillCreateData,
  type SkillListParams,
  type SkillSearchResult,
  type InstalledSkill,
  type SkillCategory,
} from "../services/skillService";
import { extractApiErrorMessage } from "../utils/handleError";

// ─── 技能市场筛选类型 ──────────────────────────────────

type SourceFilter = string;

// ─── 技能市场统计类型 ──────────────────────────────────

interface SkillMarketStats {
  installedTotal: number;
  installedEnabled: number;
  installedDisabled: number;
  updatableCount: number;
}

// ─── Unified SkillStore 接口 ──────────────────────────

interface UnifiedSkillStore {
  // ── 本地技能状态 ──
  skills: Skill[];
  total: number;
  selectedSkill: Skill | null;
  categories: string[];
  isLoading: boolean;
  error: string | null;

  // ── 技能市场状态 ──
  searchResults: SkillSearchResult[];
  recommended: SkillSearchResult[];
  marketInstalled: InstalledSkill[];
  marketCategories: SkillCategory[];
  availableSources: string[];
  marketSource: string;
  searchQuery: string;
  categoryFilter: string;
  sourceFilter: SourceFilter;
  hasSearched: boolean;
  page: number;
  pageSize: number;
  operatingId: string | null;
  updatingIds: Set<string>;
  /** 版本比对进行中 */
  checkingUpdates: boolean;

  // ── 本地技能操作 ──
  loadSkills: (params?: SkillListParams) => Promise<void>;
  getSkill: (id: string) => Promise<void>;
  createSkill: (data: SkillCreateData) => Promise<boolean>;
  updateSkill: (id: string, updates: Partial<Skill>) => Promise<boolean>;
  deleteSkill: (id: string) => Promise<boolean>;
  enableSkill: (id: string) => Promise<boolean>;
  disableSkill: (id: string) => Promise<boolean>;
  loadCategories: () => Promise<void>;
  setSelectedSkill: (skill: Skill | null) => void;

  // ── 技能市场操作 ──
  searchMarket: (
    query: string,
    category?: string,
    source?: string,
  ) => Promise<void>;
  loadMarketInstalled: () => Promise<void>;
  loadRecommended: () => Promise<void>;
  loadMarketCategories: () => Promise<void>;
  loadSources: () => Promise<void>;
  addCustomSource: (name: string, apiBaseUrl: string) => Promise<void>;
  removeCustomSource: (name: string) => Promise<void>;
  installMarketSkill: (skillId: string) => Promise<void>;
  uninstallMarketSkill: (skillId: string) => Promise<void>;
  updateMarketSkill: (skillId: string) => Promise<void>;
  updateAllMarketSkills: () => Promise<void>;
  toggleMarketSkill: (skillId: string, enabled: boolean) => Promise<void>;
  /** 手动检查更新（force=true 绕过 24h 缓存） */
  checkUpdates: (force?: boolean) => Promise<void>;
  setSearchQuery: (query: string) => void;
  setCategoryFilter: (category: string) => void;
  setSourceFilter: (source: SourceFilter) => void;
  setMarketSource: (source: string) => void;
  setPage: (page: number) => void;

  // ── 通用 ──
  clearError: () => void;

  // ── 查询方法 ──
  isMarketInstalled: (id: string) => boolean;
  isMarketEnabled: (id: string) => boolean;
  getMarketStats: () => SkillMarketStats;
  hasMarketUpdates: () => boolean;
}

// ─── 统计计算 ──────────────────────────────────────────

function computeStats(installed: InstalledSkill[]): SkillMarketStats {
  const updatable = installed.filter((s) => s.hasUpdate);
  return {
    installedTotal: installed.length,
    installedEnabled: installed.filter((s) => s.enabled).length,
    installedDisabled: installed.filter((s) => !s.enabled).length,
    updatableCount: updatable.length,
  };
}

// ─── 版本比对缓存（P3-3：真实版本比对替代 7 天时间戳推断） ──

const VERSION_CHECK_KEY = "liri-skill-version-check";
/** 版本检查缓存时长：24h */
const VERSION_CHECK_MS = 24 * 60 * 60 * 1000;

interface VersionCheckEntry {
  checkedAt: number;
  /** 远端最新版本；null = 查询失败（降级"未知"） */
  remoteVersion: string | null;
}

function loadVersionChecks(): Map<string, VersionCheckEntry> {
  try {
    const raw = localStorage.getItem(VERSION_CHECK_KEY);
    if (raw) {
      return new Map(JSON.parse(raw));
    }
  } catch {
    // @ignore-catch — 版本检查缓存解析失败时重新开始
  }
  return new Map();
}

function saveVersionChecks(checks: Map<string, VersionCheckEntry>): void {
  try {
    localStorage.setItem(
      VERSION_CHECK_KEY,
      JSON.stringify([...checks.entries()]),
    );
  } catch {
    // @ignore-catch — localStorage 不可用时静默降级
  }
}

const versionChecks = loadVersionChecks();

/** repo 形态（github:/hermes:/gitee:）技能 ID */
function isRepoSkillId(id: string): boolean {
  return /^(github|hermes|gitee):/.test(id);
}

/** 本地技能（无来源且非 repo 形态）→ 隐藏"更新" */
function isRemoteSkill(skill: InstalledSkill): boolean {
  return Boolean(skill.sourceUrl) || isRepoSkillId(skill.meta.id);
}

/** 语义化版本比较：返回 >0 表示 a 较新 */
function compareVersions(a: string, b: string): number {
  const pa = a
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const pb = b
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

/** 真实版本比对：查询远端最新版本并与本地版本比较（P3-3/P3-11/P3-23） */
async function resolveHasUpdate(
  skill: InstalledSkill,
  force: boolean,
): Promise<boolean> {
  // 本地新建技能：无来源，隐藏"更新"
  if (!isRemoteSkill(skill)) return false;

  const id = skill.meta.id;
  const cached = versionChecks.get(id);
  if (!force && cached && Date.now() - cached.checkedAt < VERSION_CHECK_MS) {
    return (
      cached.remoteVersion !== null &&
      compareVersions(cached.remoteVersion, skill.meta.version) > 0
    );
  }

  // 远端查询失败/超时 → 缓存 null，降级为"未知"（不显示"有更新"）
  const detail = await skillService.getMarketDetail(id);
  const remote = detail?.remoteVersion ?? null;
  versionChecks.set(id, { checkedAt: Date.now(), remoteVersion: remote });
  saveVersionChecks(versionChecks);

  return remote !== null && compareVersions(remote, skill.meta.version) > 0;
}

// ─── Store 实现 ────────────────────────────────────────

let searchMarketRequestSeq = 0;

export const useSkillStore = create<UnifiedSkillStore>((set, get) => ({
  // ── 本地技能初始状态 ──
  skills: [],
  total: 0,
  selectedSkill: null,
  categories: [],
  isLoading: false,
  error: null,

  // ── 技能市场初始状态 ──
  searchResults: [],
  recommended: [],
  marketInstalled: [],
  marketCategories: [],
  availableSources: [],
  marketSource: "",
  searchQuery: "",
  categoryFilter: "all",
  sourceFilter: "all",
  hasSearched: false,
  page: 1,
  pageSize: 12,
  operatingId: null,
  updatingIds: new Set(),
  checkingUpdates: false,

  // ── 本地技能操作 ──

  loadSkills: async (params) => {
    set({ isLoading: true, error: null });
    try {
      const result = await skillService.list(params);
      set({ skills: result.skills, total: result.total });
    } catch (e) {
      set({ error: extractApiErrorMessage(e) });
    } finally {
      set({ isLoading: false });
    }
  },

  getSkill: async (id) => {
    set({ isLoading: true, error: null });
    try {
      const skill = await skillService.get(id);
      set({ selectedSkill: skill });
    } catch (e) {
      set({ error: extractApiErrorMessage(e) });
    } finally {
      set({ isLoading: false });
    }
  },

  createSkill: async (data) => {
    set({ isLoading: true, error: null });
    try {
      await skillService.create(data);
      return true;
    } catch (e) {
      set({ error: extractApiErrorMessage(e) });
      return false;
    } finally {
      set({ isLoading: false });
    }
  },

  updateSkill: async (id, updates) => {
    set({ isLoading: true, error: null });
    try {
      await skillService.update(id, updates);
      return true;
    } catch (e) {
      set({ error: extractApiErrorMessage(e) });
      return false;
    } finally {
      set({ isLoading: false });
    }
  },

  deleteSkill: async (id) => {
    set({ isLoading: true, error: null });
    try {
      await skillService.delete(id);
      return true;
    } catch (e) {
      set({ error: extractApiErrorMessage(e) });
      return false;
    } finally {
      set({ isLoading: false });
    }
  },

  enableSkill: async (id) => {
    set({ isLoading: true, error: null });
    try {
      await skillService.enable(id);
      return true;
    } catch (e) {
      set({ error: extractApiErrorMessage(e) });
      return false;
    } finally {
      set({ isLoading: false });
    }
  },

  disableSkill: async (id) => {
    set({ isLoading: true, error: null });
    try {
      await skillService.disable(id);
      return true;
    } catch (e) {
      set({ error: extractApiErrorMessage(e) });
      return false;
    } finally {
      set({ isLoading: false });
    }
  },

  loadCategories: async () => {
    try {
      const categories = await skillService.getCategories();
      set({ categories });
    } catch (e) {
      set({ error: extractApiErrorMessage(e) });
    }
  },

  setSelectedSkill: (skill) => set({ selectedSkill: skill }),

  // ── 技能市场操作 ──

  searchMarket: async (query, category, source) => {
    const requestId = ++searchMarketRequestSeq;
    set({ isLoading: true, error: null, hasSearched: true });
    try {
      const cat = category && category !== "all" ? category : undefined;
      const src = source || get().marketSource || undefined;
      const results = await skillService.searchMarket(
        query,
        cat,
        undefined,
        src,
      );
      if (requestId !== searchMarketRequestSeq) return;
      set({ searchResults: results, page: 1 });
    } catch (e) {
      if (requestId !== searchMarketRequestSeq) return;
      set({
        error: extractApiErrorMessage(e),
        searchResults: [],
      });
    } finally {
      if (requestId === searchMarketRequestSeq) {
        set({ isLoading: false });
      }
    }
  },

  loadMarketInstalled: async () => {
    set({ error: null });
    try {
      const skills = await skillService.getMarketInstalled();
      set({ marketInstalled: skills });
      // 真实版本比对（P3-3）：24h 缓存内不重复请求远端
      void get().checkUpdates(false);
    } catch {
      // @ignore-catch — 已安装技能列表加载失败时保留上次数据
    }
  },

  loadRecommended: async () => {
    try {
      const res = await skillService.getRecommended(6);
      set({ recommended: res.recommended });
    } catch {
      // @ignore-catch — 推荐技能加载失败时保持原列表
    }
  },

  loadMarketCategories: async () => {
    try {
      const res = await skillService.getMarketCategories();
      set({ marketCategories: res.categories });
    } catch {
      // @ignore-catch — 市场分类加载失败时保持原列表
    }
  },

  loadSources: async () => {
    try {
      const sources = await skillService.getSources();
      set({ availableSources: sources });
    } catch {
      // @ignore-catch — 来源列表加载失败时保持原列表
    }
  },

  addCustomSource: async (name, apiBaseUrl) => {
    set({ error: null });
    try {
      const sources = await skillService.addSource(name, apiBaseUrl);
      set({ availableSources: sources });
    } catch (e) {
      set({ error: extractApiErrorMessage(e) });
      throw e;
    }
  },

  removeCustomSource: async (name) => {
    set({ error: null });
    try {
      const sources = await skillService.removeSource(name);
      set({ availableSources: sources, marketSource: "" });
    } catch (e) {
      set({ error: extractApiErrorMessage(e) });
      throw e;
    }
  },

  installMarketSkill: async (skillId) => {
    if (get().operatingId) {
      const message = "已有技能操作进行中";
      set({ error: message });
      throw new Error(message);
    }
    set({ operatingId: skillId, error: null });
    try {
      await skillService.installMarket(skillId);
      await get().loadMarketInstalled();
    } catch (e) {
      set({ error: extractApiErrorMessage(e) });
      throw e;
    } finally {
      set({ operatingId: null });
    }
  },

  uninstallMarketSkill: async (skillId) => {
    if (get().operatingId) {
      const message = "已有技能操作进行中";
      set({ error: message });
      throw new Error(message);
    }
    set({ operatingId: skillId, error: null });
    try {
      await skillService.uninstallMarket(skillId);
      await get().loadMarketInstalled();
    } catch (e) {
      set({ error: extractApiErrorMessage(e) });
      throw e;
    } finally {
      set({ operatingId: null });
    }
  },

  updateMarketSkill: async (skillId) => {
    const { updatingIds } = get();
    set({ updatingIds: new Set([...updatingIds, skillId]), error: null });
    try {
      await skillService.updateMarket(skillId);
      // 更新成功后清除版本缓存，下次 load 重新比对
      versionChecks.delete(skillId);
      saveVersionChecks(versionChecks);
      await get().loadMarketInstalled();
    } catch (e) {
      set({ error: extractApiErrorMessage(e) });
      throw e;
    } finally {
      const next = new Set(get().updatingIds);
      next.delete(skillId);
      set({ updatingIds: next });
    }
  },

  updateAllMarketSkills: async () => {
    if (get().updatingIds.size > 0) return;
    const { marketInstalled } = get();
    const updatable = marketInstalled.filter((s) => s.hasUpdate);
    if (updatable.length === 0) return;

    const ids = new Set(updatable.map((s) => s.meta.id));
    set({ updatingIds: ids, error: null });

    try {
      const results = await Promise.allSettled(
        updatable.map((s) => skillService.updateMarket(s.meta.id)),
      );
      const failed = results.filter((r) => r.status === "rejected").length;
      updatable.forEach((s, index) => {
        if (results[index]?.status === "fulfilled") {
          versionChecks.delete(s.meta.id);
        }
      });
      saveVersionChecks(versionChecks);
      await get().loadMarketInstalled();
      if (failed > 0) {
        const message = `${failed} 个技能更新失败`;
        set({ error: message });
        throw new Error(message);
      }
    } finally {
      set({ updatingIds: new Set() });
    }
  },

  toggleMarketSkill: async (skillId, enabled) => {
    if (get().operatingId) {
      const message = "已有技能操作进行中";
      set({ error: message });
      throw new Error(message);
    }
    set({ operatingId: skillId, error: null });
    try {
      await skillService.toggleMarketEnabled(skillId, enabled);
      await get().loadMarketInstalled();
    } catch (e) {
      set({ error: extractApiErrorMessage(e) });
      throw e;
    } finally {
      set({ operatingId: null });
    }
  },

  checkUpdates: async (force = false) => {
    const { marketInstalled } = get();
    if (marketInstalled.length === 0) return;
    set({ checkingUpdates: true, error: null });
    try {
      // 逐技能查询远端版本（带 24h 缓存），并行执行
      const enriched = await Promise.all(
        marketInstalled.map(async (s) => ({
          ...s,
          hasUpdate: await resolveHasUpdate(s, force),
        })),
      );
      set({ marketInstalled: enriched });
    } catch (e) {
      set({ error: extractApiErrorMessage(e) });
    } finally {
      set({ checkingUpdates: false });
    }
  },

  // ── 筛选设置 ──

  setSearchQuery: (query) => set({ searchQuery: query, page: 1 }),

  setCategoryFilter: (category) => set({ categoryFilter: category, page: 1 }),

  setSourceFilter: (source) => set({ sourceFilter: source, page: 1 }),

  setMarketSource: (source) => set({ marketSource: source, page: 1 }),

  setPage: (page) =>
    set({
      page: Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1,
    }),

  // ── 通用 ──

  clearError: () => set({ error: null }),

  // ── 查询方法 ──

  isMarketInstalled: (id) =>
    get().marketInstalled.some((s) => s.meta.id === id),

  isMarketEnabled: (id) => {
    const skill = get().marketInstalled.find((s) => s.meta.id === id);
    return skill ? skill.enabled : false;
  },

  getMarketStats: () => computeStats(get().marketInstalled),

  hasMarketUpdates: () => get().marketInstalled.some((s) => s.hasUpdate),
}));

export { skillService } from "../services/skillService";
