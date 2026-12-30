/**
 * 负责插件的发现、加载、验证和生命周期管理
 */

import { EventEmitter } from 'events';
import { isAbsolute, join, relative, resolve } from 'path';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'fs';
import { resolvePluginsInstalledDir } from '@openliri/infra/environment';
import { feature } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';
import {
  isThirdPartyPluginTrusted,
  PLUGIN_TRUST_REMEDY,
} from '../utils/pluginTrust';
// T25-08 P2（2026-10-25）：能力授权（与准入闸正交：能不能跑 / 允许做什么）
import {
  describeCapabilityDenial,
  resolvePluginCapabilities,
} from '../utils/pluginCapabilities';
import { checkPluginSignature } from '../utils/pluginSignature';
import {
  PluginState,
  PluginType,
  PluginMetadata,
  PluginConfig,
  LoadedPlugin,
  PluginLoaderOptions,
  PluginLoadResult,
  PluginValidationResult,
  PluginEventType,
  PluginEvent,
} from '../types/PluginTypes';
// 仅类型（运行时经 `../host/pluginConfigPort.js` 动态解析，避免与 plugins/index 成环）
import type { PluginConfigPort } from '../host/pluginConfigPort';

const logger = getLogger('plugins:core:pluginLoader');

/**
 * 插件加载器
 */
export class PluginLoader extends EventEmitter {
  private plugins: Map<string, LoadedPlugin> = new Map();
  private options: PluginLoaderOptions;
  private isInitialized = false;

  /**
   * 构造函数
   */
  constructor(options: PluginLoaderOptions = {}) {
    super();

    this.options = {
      // 2026-08-06 路径收敛：默认插件目录统一为 ~/.pyapp/plugins/installed（原项目根 plugins/ 双基地已废弃）
      pluginDirectories: [resolvePluginsInstalledDir()],
      autoLoad: true,
      autoActivate: false,
      validationEnabled: true,
      cacheEnabled: true,
      maxConcurrentLoads: 5,
      loadTimeout: 30000,
      ...options,
    };
  }

  /**
   * 初始化插件加载器
   */
  private _initPromise: Promise<void> | null = null;

  async initialize(): Promise<void> {
    if (this.isInitialized) {
      return;
    }
    if (this._initPromise) return this._initPromise;
    const promise = (async () => {
      this.emit('initializing');
      try {
        // 创建插件目录
        await this.createPluginDirectories();

        // 发现插件
        await this.discoverPlugins();

        // 自动加载插件
        if (this.options.autoLoad) {
          await this.loadAllPlugins();
        }

        this.isInitialized = true;
        this.emit('initialized');
      } catch (error) {
        this.emitError({
          type: 'initialization',
          error: error instanceof Error ? error : new Error(String(error)),
        });
        throw error;
      }
    })();
    this._initPromise = promise;
    try {
      await promise;
    } finally {
      if (this._initPromise === promise) this._initPromise = null;
    }
  }

  /** issue #2232：无 error 监听器时不得让 EventEmitter 抛出 ERR_UNHANDLED_ERROR */
  private emitError(payload: unknown): void {
    if (this.listenerCount('error') > 0) {
      this.emit('error', payload);
    } else {
      logger.error('PluginLoader 发生未监听错误', {
        error: payload instanceof Error ? payload.message : String(payload),
      });
    }
  }

  /**
   * 创建插件目录
   * 2026-08-06 修复：真实创建目录（原实现仅打 warning 不建目录）
   */
  private async createPluginDirectories(): Promise<void> {
    for (const dir of this.options.pluginDirectories || []) {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
        logger.info(`Created plugin directory: ${dir}`);
      }
    }
  }

  /**
   * 发现插件
   */
  private async discoverPlugins(): Promise<void> {
    this.emit('discovering');

    for (const dir of this.options.pluginDirectories || []) {
      if (!existsSync(dir)) {
        continue;
      }

      try {
        for (const pluginPath of this.collectPluginPaths(dir)) {
          await this.registerPlugin(pluginPath);
        }
      } catch (error) {
        this.emitError({
          type: 'discovery',
          pluginPath: dir,
          error: error instanceof Error ? error : new Error(String(error)),
        });
      }
    }

    this.emit('discovered', { count: this.plugins.size });
  }

  /**
   * 收集某插件根目录下的插件目录：
   * - 顶层子目录（带 plugin.json）
   * - `<dir>/node_modules` 下普通包与 `@scope/pkg` 包（带 plugin.json）
   */
  private collectPluginPaths(dir: string): string[] {
    const paths: string[] = [];
    const items = readdirSync(dir, { withFileTypes: true });

    for (const item of items) {
      if (!item.isDirectory() || item.name.startsWith('.')) {
        continue;
      }

      if (item.name === 'node_modules') {
        const nodeModules = join(dir, 'node_modules');
        const packages = readdirSync(nodeModules, { withFileTypes: true });
        for (const pkg of packages) {
          if (!pkg.isDirectory() || pkg.name.startsWith('.')) {
            continue;
          }
          const pkgPath = join(nodeModules, pkg.name);
          if (pkg.name.startsWith('@')) {
            const scoped = readdirSync(pkgPath, { withFileTypes: true });
            for (const sub of scoped) {
              if (!sub.isDirectory() || sub.name.startsWith('.')) continue;
              const scopedPath = join(pkgPath, sub.name);
              if (existsSync(join(scopedPath, 'plugin.json'))) {
                paths.push(scopedPath);
              }
            }
            continue;
          }
          if (existsSync(join(pkgPath, 'plugin.json'))) {
            paths.push(pkgPath);
          }
        }
        continue;
      }

      const pluginPath = join(dir, item.name);
      if (existsSync(join(pluginPath, 'plugin.json'))) {
        paths.push(pluginPath);
      }
    }

    return paths;
  }

  /** 清理磁盘路径已不存在的插件条目（卸载/删除目录后避免残留） */
  pruneMissingPlugins(): string[] {
    const removed: string[] = [];
    for (const [id, plugin] of this.plugins) {
      if (!existsSync(plugin.path)) {
        this.plugins.delete(id);
        removed.push(id);
      }
    }
    return removed;
  }

  /** 重新扫描插件目录（清理缺失条目 + 发现新安装包；不覆盖已存在插件） */
  async refreshDiscovery(): Promise<string[]> {
    const removed = this.pruneMissingPlugins();
    await this.discoverPlugins();
    return removed;
  }

  /**
   * 注册插件
   */
  private async registerPlugin(pluginPath: string): Promise<void> {
    try {
      // 读取插件清单
      const manifest = await this.loadManifest(pluginPath);

      // 验证插件
      const validationResult = await this.validatePlugin(manifest, pluginPath);

      if (!validationResult.valid) {
        this.emit('validationFailed', {
          pluginPath,
          errors: validationResult.errors,
        });
        return;
      }

      const existing = this.plugins.get(manifest.id);
      if (existing) {
        if (existsSync(existing.path)) return;
        this.plugins.delete(manifest.id);
      }

      // 创建插件实例
      const plugin: LoadedPlugin = {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        state: PluginState.UNLOADED,
        path: pluginPath,
        source: manifest.id,
        enabled: false,
        config: {},
        // 2026-08-06 修复：发现时即填充 manifest，供展示层（getPluginInfoList）读取
        manifest: manifest as unknown as NonNullable<LoadedPlugin['manifest']>,
        stats: {
          loadCount: 0,
          activateCount: 0,
          errorCount: 0,
        },
      };

      this.plugins.set(manifest.id, plugin);

      this.emit('registered', { plugin });
    } catch (error) {
      this.emitError({
        type: 'registration',
        pluginPath,
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }

  /**
   * 加载插件清单
   * 2026-08-06 修复：真实读取并解析 plugin.json（原实现返回硬编码 Mock 清单，违反 CS04）
   */
  private async loadManifest(pluginPath: string): Promise<PluginMetadata> {
    const manifestPath = join(pluginPath, 'plugin.json');

    if (!existsSync(manifestPath)) {
      throw new Error(`plugin.json not found: ${manifestPath}`);
    }

    const raw = readFileSync(manifestPath, 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    // 2026-08-06 修复（Q2）：兼容 { plugin: {...} } 包裹格式（npm 包/example-plugin），
    // 以及 main 作为 entryPoint 的别名（npm 包通常用 main 字段声明入口）
    const base =
      parsed && typeof parsed.plugin === 'object' && parsed.plugin !== null
        ? (parsed.plugin as Record<string, unknown>)
        : parsed;

    const entryPoint =
      typeof base.entryPoint === 'string'
        ? base.entryPoint
        : typeof base.main === 'string'
          ? base.main
          : undefined;

    // #2325：tags/category 类型归一化，防止畸形 plugin.json 污染 API/搜索
    const rawTags = base.tags;
    const tags = Array.isArray(rawTags)
      ? rawTags
          .filter((t): t is string => typeof t === 'string' && t.trim() !== '')
          .map((t) => t.trim())
      : typeof rawTags === 'string' && rawTags.trim() !== ''
        ? [rawTags.trim()]
        : [];
    const category =
      typeof base.category === 'string' && base.category.trim() !== ''
        ? base.category.trim()
        : 'uncategorized';

    return {
      ...base,
      id: typeof base.id === 'string' ? base.id : '',
      name: typeof base.name === 'string' ? base.name : '',
      version: typeof base.version === 'string' ? base.version : '',
      description: typeof base.description === 'string' ? base.description : '',
      author: typeof base.author === 'string' ? base.author : '',
      type:
        base.type === PluginType.THEME ||
        base.type === PluginType.LANGUAGE ||
        base.type === PluginType.INTEGRATION ||
        base.type === PluginType.UTILITY ||
        base.type === PluginType.CUSTOM
          ? (base.type as PluginType)
          : base.type === 'python'
            ? ('python' as unknown as PluginType)
            : PluginType.TOOL,
      main: typeof base.main === 'string' ? base.main : undefined,
      entryPoint,
      tags,
      category,
    } as PluginMetadata;
  }

  /**
   * 验证插件
   */
  private async validatePlugin(
    manifest: PluginMetadata,
    pluginPath: string
  ): Promise<PluginValidationResult> {
    if (!this.options.validationEnabled) {
      return { valid: true, errors: [], warnings: [] };
    }

    const errors: string[] = [];
    const warnings: string[] = [];

    // 验证必需字段
    if (!manifest.id) {
      errors.push('Plugin ID is required');
    }

    if (!manifest.name) {
      errors.push('Plugin name is required');
    }

    if (!manifest.version) {
      errors.push('Plugin version is required');
    }

    if (!manifest.description) {
      warnings.push('Plugin description is recommended');
    }

    // 验证ID格式（允许 @scope/name）
    if (
      manifest.id &&
      !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(manifest.id)
    ) {
      errors.push(
        'Plugin ID must be lowercase letters, numbers, dots, underscores, hyphens, or @scope/name'
      );
    }

    // 验证入口路径不得越出插件目录
    const entry = manifest.entryPoint || manifest.main;
    if (entry) {
      const resolvedEntry = resolve(pluginPath, entry);
      const rel = relative(pluginPath, resolvedEntry);
      if (
        !entry ||
        isAbsolute(entry) ||
        isAbsolute(rel) ||
        rel === '..' ||
        rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) ||
        rel.startsWith('../')
      ) {
        errors.push(
          'Plugin entryPoint/main must be a relative path inside the plugin directory'
        );
      }
    }

    // 验证版本格式
    if (manifest.version && !/^\d+\.\d+\.\d+$/.test(manifest.version)) {
      warnings.push('Plugin version should follow semantic versioning');
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
    };
  }

  /**
   * 加载所有插件
   */
  async loadAllPlugins(): Promise<PluginLoadResult[]> {
    this.emit('loadingAll');

    const results: PluginLoadResult[] = [];

    for (const plugin of this.plugins.values()) {
      if (plugin.state === PluginState.UNLOADED) {
        const result = await this.loadPlugin(plugin.id);
        results.push(result);
      }
    }

    this.emit('loadedAll', { results });

    return results;
  }

  /**
   * 加载插件
   */
  async loadPlugin(pluginId: string): Promise<PluginLoadResult> {
    const plugin = this.plugins.get(pluginId);

    if (!plugin) {
      return {
        success: false,
        error: `Plugin not found: ${pluginId}`,
      };
    }

    if (
      plugin.state !== PluginState.UNLOADED &&
      plugin.state !== PluginState.FAILED
    ) {
      return {
        success: false,
        error: `Plugin is already in state: ${plugin.state}`,
      };
    }
    if (plugin.state === PluginState.FAILED) {
      plugin.error = undefined;
    }
    const stateBeforeGates = plugin.state;

    // ── 清单必须在**闸门之前**读 ──
    // P0/P2 两道闸判的是"本次要加载的那份清单"：磁盘上的 plugin.json 可能在发现之后被改动，
    // 用发现期的缓存会让能力声明与实际执行的内容错配（少判 = 放行未授权能力）。
    let manifest: PluginMetadata;
    try {
      manifest = await this.loadManifest(plugin.path);
    } catch (error) {
      plugin.state = PluginState.FAILED;
      plugin.error = error instanceof Error ? error.message : String(error);
      if (plugin.stats) plugin.stats.errorCount++;
      this.emitPluginEvent(PluginEventType.ERROR, pluginId, { error });
      return {
        success: false,
        error: plugin.error,
      };
    }
    // issue #2300：重读磁盘清单后必须重新校验（entryPoint 目录边界/id 等），
    // 防止发现期后篡改 plugin.json 绕过加载前校验
    const reloadedValidation = await this.validatePlugin(manifest, plugin.path);
    if (!reloadedValidation.valid) {
      const validationError = `插件清单校验失败: ${reloadedValidation.errors.join('; ')}`;
      plugin.state = PluginState.FAILED;
      plugin.error = validationError;
      if (plugin.stats) plugin.stats.errorCount++;
      this.emitPluginEvent(PluginEventType.ERROR, pluginId, {
        error: validationError,
      });
      return { success: false, error: validationError };
    }
    if (manifest.id !== plugin.id) {
      const mismatchError = `插件清单 id 与加载目标不一致: ${manifest.id} !== ${plugin.id}`;
      plugin.state = PluginState.FAILED;
      plugin.error = mismatchError;
      if (plugin.stats) plugin.stats.errorCount++;
      this.emitPluginEvent(PluginEventType.ERROR, pluginId, {
        error: mismatchError,
      });
      return { success: false, error: mismatchError };
    }
    // #2303：使用最新 manifest 完整替换，已删除字段不再从旧缓存残留
    plugin.manifest = manifest as unknown as NonNullable<
      LoadedPlugin['manifest']
    >;

    // ── T25-08 P0（2026-10-25 用户裁定「默认拒绝 + 白名单」）──
    // 本加载器只处理**文件 / 安装型**插件（第一方 bundled 走 `BundledPluginManager`）⇒
    // 一律按"第三方不可信"处理：未授权**不执行其代码**（下面就是 `import(entryPath)`）。
    // 拒绝时落 warn 并把"如何放行"回给调用方（不静默）。
    const trust = isThirdPartyPluginTrusted(plugin.id);
    if (!trust.trusted) {
      logger.warn('plugins:untrusted_blocked — 第三方插件未授权，已拒绝加载', {
        pluginId: plugin.id,
        path: plugin.path,
        reason: trust.reason,
      });
      const trustError = `插件「${plugin.id}」属第三方代码，默认不在主进程内加载。${PLUGIN_TRUST_REMEDY}`;
      // issue #2107：拒绝分支写入错误原因（保持既有状态约定，重试前错误不丢失）
      plugin.state = stateBeforeGates;
      plugin.error = trustError;
      this.emitPluginEvent(PluginEventType.ERROR, pluginId, {
        error: trustError,
      });
      return { success: false, error: trustError };
    }

    // ── T25-08 P2（2026-10-25）：**能力授权**（安装/加载双闸；未授权 ⇒ 不执行）──
    // 授权表 `LIRI_PLUGIN_CAPABILITY_GRANTS` 未配置 ⇒ 零行为变更（仍受上面的准入闸约束）。
    const capability = resolvePluginCapabilities(
      plugin.id,
      manifest.capabilities
    );
    if (!capability.allowed) {
      logger.warn(
        'plugins:capability_denied — 插件能力校验未通过，已拒绝加载',
        {
          pluginId: plugin.id,
          path: plugin.path,
          declared: capability.declared,
          missing: capability.missing,
          unknown: capability.unknown,
          malformed: capability.malformed,
        }
      );
      const capabilityError = `插件「${plugin.id}」能力校验未通过：${describeCapabilityDenial(capability)}`;
      plugin.state = stateBeforeGates;
      plugin.error = capabilityError;
      this.emitPluginEvent(PluginEventType.ERROR, pluginId, {
        error: capabilityError,
      });
      return { success: false, error: capabilityError };
    }

    // ── T25-08 P2（2026-10-25）：**清单签名**（信任锚即开；显式 false 可关）──
    // 与安装链路同一入口（`checkPluginSignature`），覆盖"手工丢进 installed 目录"绕过安装器的路径。
    const signature = checkPluginSignature({ pluginDir: plugin.path });
    if (!signature.allowed) {
      logger.warn(
        'plugins:signature_denied — 插件清单签名校验未通过，已拒绝加载',
        {
          pluginId: plugin.id,
          path: plugin.path,
          reason: signature.reason,
        }
      );
      const signatureError = `插件「${plugin.id}」签名校验未通过：${signature.reason ?? '未知原因'}`;
      plugin.state = stateBeforeGates;
      plugin.error = signatureError;
      this.emitPluginEvent(PluginEventType.ERROR, pluginId, {
        error: signatureError,
      });
      return { success: false, error: signatureError };
    }

    this.emitPluginEvent(PluginEventType.BEFORE_LOAD, pluginId);

    try {
      // 更新插件状态
      plugin.state = PluginState.LOADING;

      // 清单已在闸门之前解析并合并进 `plugin.manifest`（见上）
      // 同步清单中声明的 paths 字段（Agent/命令/技能）
      const strArray = (v: unknown): string[] | undefined =>
        Array.isArray(v)
          ? v.filter((x): x is string => typeof x === 'string')
          : undefined;
      plugin.agentsPaths = strArray(manifest.agentsPaths);
      plugin.commandsPaths = strArray(manifest.commandsPaths);
      plugin.skillsPaths = strArray(manifest.skillsPaths);
      // 2026-08-06 同步 manifest 声明的外部服务（mcpServers），供 EnhancedMCPConfigManager 接线（J-22）
      plugin.mcpServers = Array.isArray(manifest.mcpServers)
        ? (manifest.mcpServers as Array<Record<string, unknown>>)
        : undefined;

      const entryPoint = manifest.entryPoint || manifest.main;
      if (entryPoint) {
        const entryPath = join(plugin.path, entryPoint);
        // ── T25-08 P1（2026-10-25）：可信第三方插件默认**不在主进程内执行** ──
        // 逃生开关 `FEATURE_PLUGIN_THIRD_PARTY_INPROCESS=true` 明确要求"回到旧行为"⇒ 进程内 import。
        if (
          feature('PLUGIN_HOST_PROCESS') &&
          trust.reason !== 'in-process-optin'
        ) {
          const { PluginHostSupervisor } =
            await import('../host/PluginHostSupervisor.js');
          // `config` 已授权才解析配置端口：未授权时连端口都不取（fail-closed，
          // 子进程也就拿不到快照 ⇒ 保持 no-op 实现）。
          const configPort = capability.granted.includes('config')
            ? await this.resolveConfigPort()
            : null;
          const host = new PluginHostSupervisor(
            {
              pluginId: plugin.id,
              pluginDir: plugin.path,
              entryPath,
            },
            {
              capabilities: capability.granted,
              configPort: configPort ?? undefined,
            }
          );
          await host.start();
          plugin.hostProcess = host;
        } else {
          plugin.instance = await import(entryPath);
        }
      }

      // 更新插件状态和统计信息
      plugin.state = PluginState.LOADED;
      plugin.enabled = true;
      plugin.loadedAt = new Date();
      if (plugin.stats) plugin.stats.loadCount++;

      this.emitPluginEvent(PluginEventType.AFTER_LOAD, pluginId);

      return {
        success: true,
        plugin,
      };
    } catch (error) {
      plugin.state = PluginState.FAILED;
      plugin.error = error instanceof Error ? error.message : String(error);
      if (plugin.stats) plugin.stats.errorCount++;

      this.emitPluginEvent(PluginEventType.ERROR, pluginId, { error });

      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * 配置端口（懒解析）。
   *
   * **禁止 `new PluginConfigManager()`**：第二个实例的 `persistConfigs()` 会用自己那份
   * Map 覆盖同一个 `config.json` ⇒ 抹掉其它插件的配置。必须复用插件系统的单例。
   */
  private async resolveConfigPort(): Promise<PluginConfigPort | null> {
    const { resolvePluginConfigPort } =
      await import('../host/pluginConfigPort.js');
    return resolvePluginConfigPort();
  }

  /**
   * 卸载插件
   */
  async unloadPlugin(pluginId: string): Promise<PluginLoadResult> {
    const plugin = this.plugins.get(pluginId);

    if (!plugin) {
      return {
        success: false,
        error: `Plugin not found: ${pluginId}`,
      };
    }

    if (plugin.state === PluginState.UNLOADED) {
      return {
        success: false,
        error: `Plugin is already unloaded`,
      };
    }

    this.emitPluginEvent(PluginEventType.BEFORE_UNLOAD, pluginId);

    try {
      // 更新插件状态
      plugin.state = PluginState.UNLOADED;
      plugin.enabled = false;
      // T25-08 P1：子进程宿主必须一并停掉（否则进程残留、代理工具继续可调）。
      // 优先**优雅关停**（让插件跑 `destroy`，有超时），不支持则退回强杀。
      const host = plugin.hostProcess;
      if (host) {
        if (host.shutdown) await host.shutdown();
        else host.stop();
      }
      plugin.hostProcess = undefined;
      plugin.instance = undefined;
      plugin.error = undefined;

      this.emitPluginEvent(PluginEventType.AFTER_UNLOAD, pluginId);

      return {
        success: true,
        plugin,
      };
    } catch (error) {
      plugin.state = PluginState.FAILED;
      plugin.error = error instanceof Error ? error.message : String(error);
      if (plugin.stats) plugin.stats.errorCount++;

      this.emitPluginEvent(PluginEventType.ERROR, pluginId, { error });

      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * 激活插件
   */
  async activatePlugin(pluginId: string): Promise<PluginLoadResult> {
    const plugin = this.plugins.get(pluginId);

    if (!plugin) {
      return {
        success: false,
        error: `Plugin not found: ${pluginId}`,
      };
    }

    if (plugin.state !== PluginState.LOADED) {
      return {
        success: false,
        error: `Plugin must be loaded before activation, current state: ${plugin.state}`,
      };
    }

    this.emitPluginEvent(PluginEventType.BEFORE_ACTIVATE, pluginId);

    try {
      // 更新插件状态
      plugin.state = PluginState.ACTIVATED;
      plugin.activatedAt = new Date();
      if (plugin.stats) plugin.stats.activateCount++;

      this.emitPluginEvent(PluginEventType.AFTER_ACTIVATE, pluginId);

      return {
        success: true,
        plugin,
      };
    } catch (error) {
      plugin.state = PluginState.FAILED;
      plugin.error = error instanceof Error ? error.message : String(error);
      if (plugin.stats) plugin.stats.errorCount++;

      this.emitPluginEvent(PluginEventType.ERROR, pluginId, { error });

      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * 停用插件
   */
  async deactivatePlugin(pluginId: string): Promise<PluginLoadResult> {
    const plugin = this.plugins.get(pluginId);

    if (!plugin) {
      return {
        success: false,
        error: `Plugin not found: ${pluginId}`,
      };
    }

    if (plugin.state !== PluginState.ACTIVATED) {
      return {
        success: false,
        error: `Plugin is not activated, current state: ${plugin.state}`,
      };
    }

    this.emitPluginEvent(PluginEventType.BEFORE_DEACTIVATE, pluginId);

    try {
      // 更新插件状态
      plugin.state = PluginState.DEACTIVATED;
      plugin.deactivatedAt = new Date();

      this.emitPluginEvent(PluginEventType.AFTER_DEACTIVATE, pluginId);

      return {
        success: true,
        plugin,
      };
    } catch (error) {
      plugin.state = PluginState.FAILED;
      plugin.error = error instanceof Error ? error.message : String(error);
      if (plugin.stats) plugin.stats.errorCount++;

      this.emitPluginEvent(PluginEventType.ERROR, pluginId, { error });

      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * 获取插件
   */
  getPlugin(pluginId: string): LoadedPlugin | undefined {
    return this.plugins.get(pluginId);
  }

  /**
   * 获取所有插件
   */
  getAllPlugins(): LoadedPlugin[] {
    return Array.from(this.plugins.values());
  }

  /**
   * 获取已加载插件
   */
  getLoadedPlugins(): LoadedPlugin[] {
    return Array.from(this.plugins.values()).filter(
      (plugin) =>
        plugin.state === PluginState.LOADED ||
        plugin.state === PluginState.ACTIVATED
    );
  }

  /**
   * 获取已激活插件
   */
  getActivatedPlugins(): LoadedPlugin[] {
    return Array.from(this.plugins.values()).filter(
      (plugin) => plugin.state === PluginState.ACTIVATED
    );
  }

  /**
   * 获取插件数量
   */
  getPluginCount(): number {
    return this.plugins.size;
  }

  /**
   * 发射插件事件
   */
  private emitPluginEvent(
    type: PluginEventType,
    pluginId: string,
    data?: any
  ): void {
    const event: PluginEvent = {
      type,
      pluginId,
      data,
      timestamp: new Date(),
    };

    this.emit('pluginEvent', event);
    if (type === PluginEventType.ERROR) {
      if (this.listenerCount('error') > 0) {
        this.emit('error', event);
      }
      return;
    }
    this.emit(type, event);
  }

  /**
   * 销毁插件加载器
   */
  async destroy(): Promise<void> {
    this.emit('destroying');

    // 卸载所有插件
    for (const plugin of this.plugins.values()) {
      if (plugin.state !== PluginState.UNLOADED) {
        await this.unloadPlugin(plugin.id);
      }
    }

    this.plugins.clear();
    this.isInitialized = false;

    this.emit('destroyed');
  }
}

export default PluginLoader;
