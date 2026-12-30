/**
 * W5/W6：官方 UI 扩展包目录与“未安装引导”元数据。
 *
 * 精简内核只展示轻量元数据，不加载扩展 UI/代码；用户确认后由包管理器安装并授权。
 * 包体积在安装前由安装器测量（这里不写猜测数字，避免漂移）。
 */

export interface OfficialPackCatalogEntry {
  id: string;
  label: string;
  dir: string;
  capabilities: readonly string[];
  permissions: readonly string[];
  uiMode: 'iframe' | 'declarative';
  stage: 'pilot' | 'ready' | 'later';
}

export interface OfficialPackPrompt {
  id: string;
  label: string;
  capabilities: readonly string[];
  permissions: readonly string[];
  sizeLabel: string;
}

const CATALOG: readonly OfficialPackCatalogEntry[] = [
  {
    id: 'openliri.wb-evals',
    label: '消融评测',
    dir: 'extensions/wb-evals',
    capabilities: ['workbench.ui'],
    permissions: [],
    uiMode: 'iframe',
    stage: 'pilot',
  },
  {
    id: 'openliri.wb-tts',
    label: '语音合成',
    dir: 'extensions/wb-tts',
    capabilities: ['workbench.ui', 'tools', 'mcp.client'],
    permissions: [],
    uiMode: 'iframe',
    stage: 'ready',
  },
  {
    id: 'openliri.wb-image',
    label: '图像工坊',
    dir: 'extensions/wb-image',
    capabilities: ['workbench.ui', 'tools', 'mcp.client'],
    permissions: [],
    uiMode: 'iframe',
    stage: 'ready',
  },
  {
    id: 'openliri.wb-office',
    label: '办公套件',
    dir: 'extensions/wb-office',
    capabilities: ['workbench.ui', 'tools', 'mcp.client'],
    permissions: [],
    uiMode: 'iframe',
    stage: 'later',
  },
  {
    id: 'openliri.wb-media',
    label: '媒体工坊',
    dir: 'extensions/wb-media',
    capabilities: ['workbench.ui', 'tools', 'mcp.client'],
    permissions: [],
    uiMode: 'iframe',
    stage: 'later',
  },
  {
    id: 'openliri.wb-voice',
    label: '语音输入',
    dir: 'extensions/wb-voice',
    capabilities: ['workbench.ui', 'tools', 'mcp.client'],
    permissions: [],
    uiMode: 'iframe',
    stage: 'later',
  },
];

export function getOfficialPackCatalog(): OfficialPackCatalogEntry[] {
  return CATALOG.map((entry) => ({
    ...entry,
    capabilities: [...entry.capabilities],
    permissions: [...entry.permissions],
  }));
}

export function getOfficialPackPrompt(id: string): OfficialPackPrompt | null {
  const entry = CATALOG.find((candidate) => candidate.id === id);
  if (!entry) return null;
  return {
    id: entry.id,
    label: entry.label,
    capabilities: [...entry.capabilities],
    permissions: [...entry.permissions],
    sizeLabel: '安装时测量',
  };
}
