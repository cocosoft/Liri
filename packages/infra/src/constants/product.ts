/**
 * 产品配置常量
 *
 * @kind-default A
 */

import {
  DEFAULT_LOCAL_OAUTH_APPS_BASE,
  LOCAL_SERVICE_HOST,
} from '@openliri/kernel';

/**
 * 远程会话基础URL
 */
export const APP_BASE_URL = 'https://app.openliri.com';
export const APP_STAGING_BASE_URL = 'https://app-staging.openliri.com';
/** 本地应用前端地址（与本地 OAuth 的 apps 面同址：`http://localhost:4000`） */
export const APP_LOCAL_BASE_URL = DEFAULT_LOCAL_OAUTH_APPS_BASE;

/**
 * 判断是否为预发布环境的远程会话
 * 通过会话ID格式和入口URL判断
 */
export function isRemoteSessionStaging(
  sessionId?: string,
  ingressUrl?: string
): boolean {
  return (
    sessionId?.includes('_staging_') === true ||
    ingressUrl?.includes('staging') === true
  );
}

/**
 * 判断是否为本地开发环境的远程会话
 * 通过会话ID格式（如 session_local_...）和入口URL判断
 */
export function isRemoteSessionLocal(
  sessionId?: string,
  ingressUrl?: string
): boolean {
  return (
    sessionId?.includes('_local_') === true ||
    ingressUrl?.includes(LOCAL_SERVICE_HOST) === true
  );
}

/**
 * 根据环境获取应用基础URL
 */
export function getAppBaseUrl(sessionId?: string, ingressUrl?: string): string {
  if (isRemoteSessionLocal(sessionId, ingressUrl)) {
    return APP_LOCAL_BASE_URL;
  }
  if (isRemoteSessionStaging(sessionId, ingressUrl)) {
    return APP_STAGING_BASE_URL;
  }
  return APP_BASE_URL;
}

/**
 * 获取远程会话的完整URL
 * 根据会话ID和入口URL确定环境，拼接完整会话地址
 */
export function getRemoteSessionUrl(
  sessionId: string,
  ingressUrl?: string
): string {
  const baseUrl = getAppBaseUrl(sessionId, ingressUrl);
  return `${baseUrl}/code/${sessionId}`;
}

/**
 * GitHub 仓库信息
 */
export const GITHUB_OWNER = 'cocosoft';
export const GITHUB_REPO = 'Liri';
export const GITHUB_API_BASE = 'https://api.github.com';
/** GitHub Web 仓库基址（扩展/仓库直连拉取；唯一事实源） */
export const GITHUB_WEB_BASE = 'https://github.com';
/** GitHub raw 文件基址（技能/脚本分发；U-20/B5-2-102） */
export const GITHUB_RAW_BASE = 'https://raw.githubusercontent.com';
export const GITHUB_RELEASES_URL = `${GITHUB_API_BASE}/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases`;

/** Gitee 站点（第三方技能仓镜像；U-20/B5-2-102） */
export const GITEE_SITE_URL = 'https://gitee.com';

/**
 * 更新通道
 */
export type UpdateChannel = 'stable' | 'beta';

/**
 * 获取 GitHub Releases API URL
 * @param channel 更新通道
 * @param perPage 每页数量
 * @returns API URL
 */
export function getGitHubReleasesUrl(
  channel: UpdateChannel = 'stable',
  perPage: number = 5
): string {
  if (channel === 'beta') {
    return `${GITHUB_RELEASES_URL}?per_page=${perPage}`;
  }
  return `${GITHUB_RELEASES_URL}/latest`;
}
