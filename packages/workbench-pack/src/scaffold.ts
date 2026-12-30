/**
 * W6：`liri-extension` 脚手架文件生成（纯函数；CLI 负责落盘）。
 */

import { isNamespacedModuleId } from '@openliri/workbench-sdk';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u;

export type ExtensionScaffoldTemplate = 'iframe' | 'no-code';

export interface ExtensionScaffoldOptions {
  id: string;
  name: string;
  moduleId: string;
  template: ExtensionScaffoldTemplate;
  version?: string;
  description?: string;
  prompt?: string;
}

function assertIdentity(options: ExtensionScaffoldOptions): void {
  if (!ID_RE.test(options.id)) {
    throw new Error(`Invalid extension id: ${options.id}`);
  }
  if (!isNamespacedModuleId(options.moduleId)) {
    throw new Error(
      `moduleId must be publisher-namespaced (ext.<publisher>.<name>): ${options.moduleId}`
    );
  }
  if (!options.name.trim()) throw new Error('Extension name is required');
}

export function buildExtensionScaffold(
  options: ExtensionScaffoldOptions
): Record<string, string> {
  assertIdentity(options);
  const version = options.version ?? '1.0.0';
  const description =
    options.description ?? `${options.name} Workbench extension`;
  const prompt =
    options.prompt ??
    'Review the user request carefully, then use host-approved tools to complete it.';

  if (options.template === 'no-code') {
    return {
      'liri-pack.yaml': [
        `id: ${options.id}`,
        `name: ${options.name}`,
        `version: ${version}`,
        'prompt: |',
        ...prompt.split(/\r?\n/u).map((line) => `  ${line}`),
        'capabilities:',
        '  - workbench.ui',
        '  - tools',
        '',
      ].join('\n'),
      'README.md': [
        `# ${options.name}`,
        '',
        '零代码 Liri Pack 脚手架：Prompt + 能力声明。',
        '安装：`bun run create:extension` 生成后可交给 `ExtensionMarketplace` 校验/安装；',
        '需要 UI 时在同目录增加 `ui/` 与 `workbench.manifest.json` 即可升级。',
        '',
      ].join('\n'),
    };
  }

  const manifest = {
    manifestVersion: 1,
    id: options.id,
    name: options.name,
    version,
    moduleId: options.moduleId,
    workbench: {
      group: 'modules',
      nav: {
        label: { default: options.name, zh: options.name, en: options.name },
        description: { default: description },
      },
      ui: {
        mode: 'iframe',
        entry: '/ui/index.html',
        apiVersion: 1,
      },
    },
    capabilities: ['workbench.ui'],
    permissions: [],
  };

  const html = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${options.name} · Liri Extension</title>
  </head>
  <body>
    <main>
      <h1>${options.name}</h1>
      <p>通过 HostBridge postMessage 与宿主通信，不直接访问宿主 DOM/Store。</p>
      <pre id="output">等待宿主响应…</pre>
    </main>
    <script>
      window.parent.postMessage(
        { kind: "liri-host-bridge-request", version: 1, id: "init-1", method: "listTools" },
        "*",
      );
      window.addEventListener("message", (event) => {
        const data = event.data;
        if (!data || data.kind !== "liri-host-bridge-response") return;
        document.getElementById("output").textContent = JSON.stringify(data, null, 2);
      });
    </script>
  </body>
</html>
`;

  return {
    'workbench.manifest.json': JSON.stringify(manifest, null, 2) + '\n',
    'ui/index.html': html,
    'README.md': [
      `# ${options.name}`,
      '',
      `Workbench UI 扩展脚手架（iframe 模式，id: \`${options.id}\`）。`,
      '本地开发安装时可使用 `installPack(..., { requireSignature: false })`；',
      '生产市场发布前需补 `integrity.signature` / `integrity.publisher` 并完成签名审核。',
      '',
    ].join('\n'),
  };
}
