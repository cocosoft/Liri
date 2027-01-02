/**
 * 升级命令实现
 *
 * #2699：不再返回硬编码的假版本/假更新日志/假升级进度。
 * 版本信息读取真实 APP_VERSION；更新检查查询 GitHub Releases；未接入命令内安装/重启时如实说明。
 */
import type { CommandContext, CommandResult } from '@modules/commands';
import { APP_VERSION } from '@openliri/infra/constants';
import { getRuntimeConfig } from '@openliri/infra/config';

const RELEASES_API =
  'https://api.github.com/repos/cocosoft/Liri/releases/latest';

interface LatestReleaseInfo {
  latestVersion: string;
  releaseDate?: string;
  changelog: string[];
}

function parseSemverParts(version: string): number[] {
  const core = version.replace(/^v/i, '').split(/[+-]/)[0] ?? '';
  return core.split('.').map((p) => {
    const n = Number.parseInt(p, 10);
    return Number.isFinite(n) ? n : 0;
  });
}

function isNewerVersion(latest: string, current: string): boolean {
  const a = parseSemverParts(latest);
  const b = parseSemverParts(current);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  return false;
}

async function fetchLatestRelease(): Promise<LatestReleaseInfo> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(RELEASES_API, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`GitHub Releases 返回 HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      tag_name?: unknown;
      published_at?: unknown;
      body?: unknown;
    };
    const tag = typeof data.tag_name === 'string' ? data.tag_name : '';
    if (!tag) throw new Error('最新 Release 缺少 tag_name');
    const body = typeof data.body === 'string' ? data.body : '';
    return {
      latestVersion: tag.replace(/^v/i, ''),
      ...(typeof data.published_at === 'string'
        ? { releaseDate: data.published_at.slice(0, 10) }
        : {}),
      changelog: body
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .slice(0, 12),
    };
  } finally {
    clearTimeout(timer);
  }
}

export default {
  /**
   * 执行升级命令
   * @param args 子命令参数
   * @param context 命令上下文
   * @returns 命令结果
   */
  async execute(args: string, context: CommandContext): Promise<CommandResult> {
    const parts = args.trim().split(' ');
    const subcommand = parts[0] || 'check';

    switch (subcommand.toLowerCase()) {
      case 'check':
        return this.handleCheck(context);
      case 'update':
        return this.handleUpdate(context);
      case 'upgrade':
        return this.handleUpgrade(context);
      case 'version':
        return this.handleVersion(context);
      case 'changelog':
        return this.handleChangelog(context);
      case 'help':
        return this.handleHelp();
      default:
        return this.handleHelp();
    }
  },

  /** 检查更新（查询真实 GitHub Release） */
  async handleCheck(context: CommandContext): Promise<CommandResult> {
    const currentVersion = APP_VERSION;
    try {
      const latest = await fetchLatestRelease();
      const updateAvailable = isNewerVersion(
        latest.latestVersion,
        currentVersion
      );
      const updateInfo = {
        currentVersion,
        latestVersion: latest.latestVersion,
        updateAvailable,
        ...(latest.releaseDate ? { releaseDate: latest.releaseDate } : {}),
        changelog: latest.changelog,
      };
      let message = `当前版本: ${updateInfo.currentVersion}\n`;
      if (updateAvailable) {
        message +=
          `最新版本: ${updateInfo.latestVersion}\n` +
          (latest.releaseDate ? `发布日期: ${latest.releaseDate}\n` : '') +
          '\n更新内容:\n' +
          `${latest.changelog.map((c, i) => `${i + 1}. ${c}`).join('\n')}\n\n` +
          '当前版本不支持命令内下载安装，请通过桌面端更新器或下载最新发布包升级。';
      } else {
        message += '已是最新版本';
      }
      return { success: true, type: 'text', message, data: updateInfo };
    } catch (err) {
      return {
        success: false,
        type: 'text',
        message: `无法检查更新：${err instanceof Error ? err.message : String(err)}\n当前版本: ${currentVersion}`,
        data: {
          currentVersion,
          updateAvailable: null,
          error: err instanceof Error ? err.message : String(err),
        },
      };
    }
  },

  /** 更新检查（同check） */
  async handleUpdate(context: CommandContext): Promise<CommandResult> {
    return this.handleCheck(context);
  },

  /** 执行升级：未接入命令内安装链路时如实失败，不伪装 in_progress */
  async handleUpgrade(context: CommandContext): Promise<CommandResult> {
    void context;
    return {
      success: false,
      type: 'text',
      message:
        '当前版本不支持命令内下载安装更新。\n' +
        '请使用桌面端更新器/发布包升级；升级完成后由应用重启流程重新加载。',
      data: { status: 'unsupported' },
    };
  },

  /** 显示真实版本信息 */
  async handleVersion(context: CommandContext): Promise<CommandResult> {
    void context;
    const versionInfo = {
      version: APP_VERSION,
      buildCommit:
        getRuntimeConfig<string>('runtime.buildCommit') ||
        getRuntimeConfig<string>('runtime.gitCommit') ||
        '',
      nodeVersion: process.versions.node ?? '',
      bunVersion: process.versions.bun ?? '',
      platform: process.platform,
      arch: process.arch,
    };
    return {
      success: true,
      type: 'text',
      message:
        `版本信息:\n` +
        `- 应用版本: ${versionInfo.version}\n` +
        (versionInfo.buildCommit
          ? `- 构建提交: ${versionInfo.buildCommit}\n`
          : '') +
        `- Node.js版本: ${versionInfo.nodeVersion}\n` +
        (versionInfo.bunVersion
          ? `- Bun版本: ${versionInfo.bunVersion}\n`
          : '') +
        `- 平台: ${versionInfo.platform} ${versionInfo.arch}`,
      data: versionInfo,
    };
  },

  /** 显示更新日志（查询真实最新 Release） */
  async handleChangelog(context: CommandContext): Promise<CommandResult> {
    void context;
    try {
      const latest = await fetchLatestRelease();
      const changelogText = latest.changelog
        .map((line) => `- ${line}`)
        .join('\n');
      return {
        success: true,
        type: 'text',
        message: `更新日志（v${latest.latestVersion}${latest.releaseDate ? ` · ${latest.releaseDate}` : ''}）:\n${changelogText}`,
        data: latest,
      };
    } catch (err) {
      return {
        success: false,
        type: 'text',
        message: `无法获取更新日志：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  },

  /** 显示帮助信息 */
  async handleHelp(): Promise<CommandResult> {
    const help = `升级命令用法:

/upgrade check      - 检查更新
/upgrade update     - 检查更新（同check）
/upgrade upgrade    - 执行升级（当前版本命令内不支持，需桌面端更新器）
/upgrade version    - 显示真实版本信息
/upgrade changelog  - 显示最新 Release 更新日志
/upgrade help       - 显示此帮助信息

示例:
  /upgrade check
  /upgrade version`;

    return {
      success: true,
      type: 'text',
      message: help,
    };
  },
};
