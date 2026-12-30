/**
 * 远端图片地址准入判定（媒体工具**唯一**判据）
 *
 * #2371（2026-12-30 产品决策）：服务端**不再**为本机 / 内网图片地址发起下载 ——
 * 那会把入参变成 SSRF 通道（回环端口探测、重定向跳板、超限/非图片响应落盘），
 * 而"本机图片服务"完全可以用本地路径参数直接传文件覆盖。
 *
 * 口径：
 *   - 只有 **公网 http(s)** 地址允许交给服务端（或 Provider）访问；
 *   - 回环 / 私网 / 链路本地 / 云元数据 / 内部域名在**发起任何网络请求之前** fail-closed 拒绝，
 *     由调用方补上"本地文件改用路径参数"的可照抄替代写法。
 *
 * 判据此前只存在于 `VideoGenerateTool`（`imageUrl`）内部；图像工具（`image_analysis`）
 * 复用本模块，避免两套实现漂移。
 */
import { checkSsrf } from '@openliri/tool-web';

/**
 * 判断远端图片地址是否必须拒绝。
 *
 * @param url 待判定的地址
 * @param paramName 入参名（用于错误文案，如 `imageUrl` / `inputPath`）
 * @returns `null` ⇒ 可交给服务端/Provider 访问；字符串 ⇒ 拒绝原因（直接给模型/用户看）
 */
export async function describeBlockedRemoteImageUrl(
  url: string,
  paramName: string
): Promise<string | null> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `${paramName} 不是合法 URL`;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `${paramName} 协议不被支持：${parsed.protocol}`;
  }
  // 与 ImageDownloader 同源判据：回环 / 私网 / 链路本地 / 云元数据 / 内部域名一律拒绝
  const ssrf = await checkSsrf(url);
  if (ssrf.blocked) {
    return `${paramName} 指向本机或内网地址（${parsed.hostname}），服务端不允许下载`;
  }
  return null;
}
