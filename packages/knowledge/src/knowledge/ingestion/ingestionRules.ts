/**
 * 文件摄取过滤/分类纯规则（从 FileIngestionService 拆出）。
 */
import { extname } from 'path';
import { configManager } from '@openliri/infra/config';

/** 需要彻底跳过的文件扩展名（编译产物、压缩包、动态库等） */
const BINARY_SKIP_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.o',
  '.obj',
  '.lib',
  '.zip',
  '.tar',
  '.gz',
  '.rar',
  '.7z',
  '.pyc',
  '.pyo',
  '.class',
  '.jar',
  '.wasm',
]);

/** 仅落库但不进行 AI 分类的媒体文件扩展名 */
const MEDIA_ONLY_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.bmp',
  '.webp',
  '.ico',
  '.mp3',
  '.wav',
  '.mp4',
  '.avi',
  '.mov',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
]);

/** 需要跳过的目录模式 */
const SKIP_DIRECTORIES = [
  'node_modules',
  '.git',
  '.svn',
  '__pycache__',
  '.venv',
  'venv',
  'env',
  '.tox',
  'dist',
  'build',
  '.next',
  '.turbo',
  'target',
  'bin',
  'obj',
];

const SKIP_DIRECTORY_NAMES = new Set(SKIP_DIRECTORIES);

/** 允许读取正文的可编辑文本扩展名 */
const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.rst',
  '.json',
  '.yaml',
  '.yml',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.less',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.rs',
  '.go',
  '.java',
  '.cpp',
  '.c',
  '.h',
  '.hpp',
  '.rb',
  '.php',
  '.swift',
  '.kt',
  '.scala',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.bat',
  '.cmd',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.env',
  '.sql',
  '.graphql',
  '.proto',
  '.vue',
  '.svelte',
  '.astro',
  '.dockerfile',
  '.gitignore',
  '.editorconfig',
  '.svg',
]);

export function isEditableTextFile(ext: string): boolean {
  return TEXT_EXTENSIONS.has(ext);
}

export function shouldSkipFile(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();

  // 用户配置白名单模式：仅落库 include 列表中的类型
  const mergedConfig = configManager.getMergedConfig();
  const includeExts = mergedConfig['knowledge.ingest.include'] as
    | string[]
    | undefined;
  if (includeExts && Array.isArray(includeExts) && includeExts.length > 0) {
    return !includeExts.some((e: string) => e.toLowerCase() === ext);
  }

  // 用户配置黑名单模式：在内置规则基础上额外排除
  const excludeExts = mergedConfig['knowledge.ingest.exclude'] as
    | string[]
    | undefined;
  if (excludeExts && Array.isArray(excludeExts) && excludeExts.length > 0) {
    if (excludeExts.some((e: string) => e.toLowerCase() === ext)) return true;
  }

  // 内置默认规则
  if (BINARY_SKIP_EXTENSIONS.has(ext)) return true;
  const segments = filePath.split(/[\\/]+/).map((seg) => seg.toLowerCase());
  if (segments.some((seg) => SKIP_DIRECTORY_NAMES.has(seg))) return true;

  return false;
}

export function isMediaOnlyFile(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return MEDIA_ONLY_EXTENSIONS.has(ext);
}

/**
 * raw 目录中的伴侣文件（元数据 / 抽取定位缓存）：
 * 不是源文件，不参与编译、配额统计与 raw 列表展示。
 */
export function isRawCompanionFile(fileName: string): boolean {
  return fileName.endsWith('.meta.json') || fileName.endsWith('.locators.json');
}
