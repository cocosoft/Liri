/**
 * LSP 环境阻塞的**可行动提示**（INV-EC-A4 / 台账 B1，2026-12-02）。
 *
 * 背景：本机缺 `typescript-language-server` 时，工具**如实失败**（正确），但错误只回
 * `Could not find a valid TypeScript installation` —— 用户/模型不知道该装什么、怎么验证。
 *
 * 口径（刻意保守）：
 * - **只**对"缺少 language server"特征的消息追加提示；其它错误原样返回（不猜、不掩盖）；
 * - 提示文本只给**可照抄**的安装/检查命令（INV-EC-A4：拦截可行动）。
 *
 * 内置 `LSPToolAdapter` 与侧车 `SidecarLspTool` 共用本函数（实现唯一性，禁两套文案）。
 */
export function lspEnvHint(message: string, language?: string): string {
  const lower = message.toLowerCase();
  const looksLikeMissingServer =
    /could not find|enoent|not found|language[- ]?server|command failed/.test(
      lower
    );
  if (!looksLikeMissingServer) return '';

  const lang = (language ?? '').toLowerCase();
  const isTs = lang === 'typescript' || lang === 'javascript';
  const install = isTs
    ? 'npm i -g typescript-language-server typescript'
    : '按 LSP 文档安装该语言的 language server';
  const check = isTs
    ? 'npx typescript-language-server --version'
    : '（安装后重试同一调用）';

  return (
    '\n\n本机缺少可用的 language server。安装后重试：\n' +
    `  ${install}\n` +
    `检查：${check}`
  );
}
