/**
 * NPM 插件分发器
 * 从 npm registry 安装/更新/卸载插件
 * 对齐 OpenClaw 插件分发机制
 */

import { getLogger } from '@openliri/infra/monitoring';
import { resolvePluginsInstalledDir } from '@openliri/infra/environment';
import { NPM_REGISTRY_URL } from '@openliri/kernel';
import { exec } from 'child_process';
import { promisify } from 'util';
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  readdirSync,
} from 'fs';
import { join } from 'path';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('plugins:distribution:npmDistributor');

/**
 * 异步执行（阻塞源收敛 2026-10-04，台账 V-2）：npm install/uninstall/update 原用 `execSync`
 * 同步阻塞事件循环（install 超时 120s）。各方法本就是 async ⇒ 改 `promisify(exec)`，零签名变化。
 */
const execAsync = promisify(exec);

const NPM_PACKAGE_NAME_RE =
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const NPM_VERSION_RE = /^[0-9A-Za-z._^~<>=*+-]+$/;

type NpmExec = (
  command: string,
  options?: { timeout: number }
) => Promise<unknown>;

export interface NpmInstallResult {
  success: boolean;
  name: string;
  version?: string;
  error?: string;
  path?: string;
}

export interface NpmPluginInfo {
  name: string;
  version: string;
  capability?: string;
  description?: string;
  source: 'npm' | 'local' | 'bundled';
  installedAt: number;
}

export interface NpmUpdateResult {
  name: string;
  success: boolean;
  version?: string;
  error?: string;
}

export class NpmDistributor {
  private pluginsDir: string;
  private registry: string;
  private execAsync: NpmExec;

  constructor(pluginsDir?: string, registry?: string, execImpl?: NpmExec) {
    // 2026-08-06 路径收敛：插件安装统一落盘 ~/.pyapp/plugins/installed（原项目根 plugins/ 废弃）
    this.pluginsDir = pluginsDir || resolvePluginsInstalledDir();
    this.registry = registry || `${NPM_REGISTRY_URL}/`;
    this.execAsync = execImpl ?? (execAsync as unknown as NpmExec);
    this.ensurePluginsDir();
  }

  async install(name: string, version?: string): Promise<NpmInstallResult> {
    try {
      if (!NPM_PACKAGE_NAME_RE.test(name)) {
        return { success: false, name, error: `非法插件名: ${name}` };
      }
      if (version !== undefined && !NPM_VERSION_RE.test(version)) {
        return { success: false, name, error: `非法插件版本: ${version}` };
      }
      const spec = version ? `${name}@${version}` : name;
      const targetDir = join(this.pluginsDir, name.replace('/', '-'));

      const metadataPath = join(targetDir, '.plugin-install.json');
      const nodeDir = join(this.pluginsDir, 'node_modules', name);
      const pkgPath = join(nodeDir, 'package.json');
      if (existsSync(metadataPath) && existsSync(pkgPath)) {
        // #2361：已安装且未指定版本/版本一致才拒绝；指定不同版本继续安装/升级
        let installedVersion: string | undefined;
        try {
          const existingPkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
            version?: unknown;
          };
          if (typeof existingPkg.version === 'string') {
            installedVersion = existingPkg.version;
          }
        } catch {
          // @ignore-catch — 已安装插件版本读取失败时按未知版本处理
          installedVersion = undefined;
        }
        if (version === undefined || installedVersion === version) {
          return { success: false, name, error: `插件 ${name} 已安装` };
        }
      }

      logger.info(`安装插件: ${spec}`);
      await this.execAsync(
        `npm install ${spec} --prefix "${this.pluginsDir}" --no-save --registry "${this.registry.replace(/"/g, '')}"`,
        {
          timeout: 120000,
        }
      );

      if (existsSync(pkgPath)) {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(
          join(targetDir, '.plugin-install.json'),
          JSON.stringify(
            { name: pkg.name, version: pkg.version, installedAt: Date.now() },
            null,
            2
          )
        );
        return {
          success: true,
          name: pkg.name,
          version: pkg.version,
          path: nodeDir,
        };
      }
      return { success: false, name, error: 'package.json 未找到' };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.error(`插件安装失败: ${name}`, error as Error);
      return { success: false, name, error: msg };
    }
  }

  async remove(name: string): Promise<boolean> {
    try {
      if (!NPM_PACKAGE_NAME_RE.test(name)) {
        logger.warning(`非法插件名，拒绝卸载: ${name}`);
        return false;
      }
      const nodeDir = join(this.pluginsDir, 'node_modules', name);
      const pluginDir = join(this.pluginsDir, name.replace('/', '-'));
      if (!existsSync(nodeDir)) {
        if (existsSync(pluginDir)) {
          rmSync(pluginDir, { recursive: true, force: true });
          logger.info(`已清理残留插件元数据: ${name}`);
          return true;
        }
        logger.warning(`插件未安装: ${name}`);
        return false;
      }
      await this.execAsync(
        `npm uninstall ${name} --prefix "${this.pluginsDir}"`
      );
      // 清理残留目录
      if (existsSync(pluginDir)) {
        try {
          rmSync(pluginDir, { recursive: true, force: true });
        } catch (err) {
          void handleError(err, {
            module: 'plugins:distribution',
            action: 'catch_error',
          });
        }
      }
      logger.info(`插件已移除: ${name}`);
      return true;
    } catch (error) {
      logger.error(`插件移除失败: ${name}`, error as Error);
      return false;
    }
  }

  async update(name: string): Promise<NpmUpdateResult[]> {
    const results: NpmUpdateResult[] = [];
    if (name !== 'all' && !NPM_PACKAGE_NAME_RE.test(name)) {
      return [{ name, success: false, error: `非法插件名: ${name}` }];
    }
    try {
      const packages = name === 'all' ? [] : [name];
      if (name === 'all') {
        const installed = await this.listInstalled();
        packages.push(...installed.map((p) => p.name));
      }
      for (const pkg of packages) {
        const pkgPath = join(
          this.pluginsDir,
          'node_modules',
          pkg,
          'package.json'
        );
        if (!existsSync(pkgPath)) {
          results.push({
            name: pkg,
            success: false,
            error: `插件未安装: ${pkg}`,
          });
          continue;
        }
        try {
          await this.execAsync(
            `npm update ${pkg} --prefix "${this.pluginsDir}" --registry "${this.registry.replace(/"/g, '')}"`,
            {
              timeout: 60000,
            }
          );
          if (!existsSync(pkgPath)) {
            throw new Error(`插件更新后 package.json 未找到: ${pkg}`);
          }
          const pkgJson = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
            name?: string;
            version?: string;
          };
          const ver = pkgJson.version || '?';
          const targetDir = join(this.pluginsDir, pkg.replace('/', '-'));
          const metadataPath = join(targetDir, '.plugin-install.json');
          let installedAt = Date.now();
          if (existsSync(metadataPath)) {
            try {
              const parsed: unknown = JSON.parse(
                readFileSync(metadataPath, 'utf-8')
              );
              const raw =
                parsed && typeof parsed === 'object'
                  ? (parsed as { installedAt?: unknown }).installedAt
                  : undefined;
              if (typeof raw === 'number' && Number.isFinite(raw)) {
                installedAt = raw;
              }
            } catch {
              // @ignore-catch — 安装元数据解析失败时使用当前时间
              installedAt = Date.now();
            }
          }
          mkdirSync(targetDir, { recursive: true });
          writeFileSync(
            metadataPath,
            JSON.stringify(
              {
                name: pkgJson.name || pkg,
                version: pkgJson.version,
                installedAt,
              },
              null,
              2
            )
          );
          results.push({ name: pkg, success: true, version: ver });
        } catch (e) {
          results.push({ name: pkg, success: false, error: String(e) });
        }
      }
    } catch (error) {
      logger.error('插件更新失败', error as Error);
    }
    return results;
  }

  async listInstalled(): Promise<NpmPluginInfo[]> {
    const info: NpmPluginInfo[] = [];
    this.ensurePluginsDir();

    try {
      const nodeDir = join(this.pluginsDir, 'node_modules');
      if (!existsSync(nodeDir)) return info;

      // 2026-08-06 修复：改用 ESM import（原 require('fs') CJS 混用）
      interface PackageDir {
        dirName: string;
        dirPath: string;
      }
      const packageDirs: PackageDir[] = [];
      const entries = readdirSync(nodeDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        if (entry.name.startsWith('@')) {
          const scopeDir = join(nodeDir, entry.name);
          for (const sub of readdirSync(scopeDir, { withFileTypes: true })) {
            if (!sub.isDirectory() || sub.name.startsWith('.')) continue;
            packageDirs.push({
              dirName: `${entry.name}/${sub.name}`,
              dirPath: join(scopeDir, sub.name),
            });
          }
          continue;
        }
        packageDirs.push({
          dirName: entry.name,
          dirPath: join(nodeDir, entry.name),
        });
      }

      for (const { dirName, dirPath } of packageDirs) {
        const pkgPath = join(dirPath, 'package.json');
        if (!existsSync(pkgPath)) continue;

        try {
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
          const packageName: string = pkg.name || dirName;
          const installPath = join(
            this.pluginsDir,
            packageName.replace('/', '-'),
            '.plugin-install.json'
          );
          if (!existsSync(installPath)) continue;
          let installedAt = 0;
          try {
            if (existsSync(installPath)) {
              const parsed: unknown = JSON.parse(
                readFileSync(installPath, 'utf-8')
              );
              const rawInstalledAt =
                parsed && typeof parsed === 'object'
                  ? (parsed as { installedAt?: unknown }).installedAt
                  : undefined;
              if (
                typeof rawInstalledAt === 'number' &&
                Number.isFinite(rawInstalledAt)
              ) {
                installedAt = rawInstalledAt;
              }
            }
          } catch {
            // @ignore-catch — 安装时间解析失败时按未知时间处理
            installedAt = 0;
          }

          info.push({
            name: packageName,
            version: pkg.version || '?',
            capability: pkg['Liri']?.capability || 'tool',
            description: pkg.description,
            source: 'npm',
            installedAt,
          });
        } catch (err) {
          // @ignore-catch — 跳过无效的插件包
          /* skip invalid */
        }
      }
    } catch (err) {
      // @ignore-catch — 插件目录读取失败时返回已收集结果
      // 目录读取失败
    }

    info.sort((a, b) => b.installedAt - a.installedAt);
    return info;
  }

  private ensurePluginsDir(): void {
    if (!existsSync(this.pluginsDir)) {
      mkdirSync(this.pluginsDir, { recursive: true });
    }
  }
}

export { NpmDistributor as NpmPluginDistributor };
