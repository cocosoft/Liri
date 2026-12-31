/**
 * Chat File Slice — 文件预览与管理
 *
 * 管理会话中的文件列表和预览文件状态。
 * 使用 Zustand StateCreator 模式。
 */
import type { StateCreator } from "zustand";
import type { MessageBlock, ToolCall } from "@/types";
import type { FilePreview } from "@/types";
import { httpLegacy as http } from "@/services/httpClient";
import { resolveFilePath } from "@/services/filePathResolver";
import { handleClientError } from "@/utils/handleError";
import { createLogger } from "@/utils/logger";
import { READ_TOOLS } from "@/utils/processStats";
import { isDeliverableFile } from "@/utils/projectDeliverables";
import {
  fetchProjectFiles,
  type ProjectFilesResult,
} from "@/services/projectArtifactService";
import { useChatInspectorStore } from "@/stores/chatInspectorStore";
import { parseToolResultObject } from "./chat-message-shared";

const logger = createLogger("stores:chat:file");

/** #2739：同一项目并发 syncProjectFiles 共享同一在飞请求，避免重复网络与重复错误上报。 */
const projectFilesInflight = new Map<string, Promise<void>>();

/** #2739：同一 projectId 的项目文件同步请求去重（in-flight 复用同一 Promise） */
const projectFilesSyncInFlight = new Map<
  string,
  { promise: Promise<void>; controller: AbortController }
>();

/**
 * 判断两个会话文件路径是否指向同一文件（2026-12-03）。
 *
 * 历史消息里同一产物常以不同写法出现：`output/a.png`、`output\a.png`、
 * `E:\...\output\a.png`。仅按原字符串比较会留下重复条目。
 * 这里统一分隔符后，用「相等 / 一方是另一方的路径后缀」判定（同会话内足够精确）。
 */
export function isSameSessionFilePath(a: string, b: string): boolean {
  const normalize = (p: string): string =>
    p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
  const na = normalize(a);
  const nb = normalize(b);
  if (!na || !nb) return na === nb;
  return na === nb || na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`);
}

/** 扩展名 → 文件类型映射表 */
export type FileType =
  | "code"
  | "html"
  | "text"
  | "image"
  | "markdown"
  | "json"
  | "yaml"
  | "xlsx"
  | "pdf"
  | "docx"
  | "pptx"
  | "audio"
  | "video"
  | "unsupported";

const EXT_TO_TYPE: Record<string, FileType> = {
  // 文档 / 纯文本
  ".md": "markdown",
  ".markdown": "markdown",
  ".mdx": "markdown",
  ".txt": "text",
  ".text": "text",
  ".csv": "text",
  ".tsv": "text",
  ".log": "text",
  ".rst": "text",
  // Office 文档（预览时需转换）
  ".pdf": "pdf",
  ".docx": "docx",
  ".pptx": "pptx",
  ".xlsx": "xlsx",
  // 旧版 Office：xls 由 SheetJS 直接读取；doc/ppt 由 OfficePreview 给出明确提示
  ".xls": "xlsx",
  ".xlsm": "xlsx",
  ".xltx": "xlsx",
  ".doc": "docx",
  ".docm": "docx",
  ".dotx": "docx",
  ".ppt": "pptx",
  ".pptm": "pptx",
  ".potx": "pptx",
  // 数据 / 配置
  ".json": "json",
  ".jsonc": "json",
  ".json5": "json",
  ".jsonl": "json",
  ".ndjson": "json",
  ".ipynb": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "yaml",
  ".ini": "yaml",
  ".cfg": "yaml",
  ".conf": "yaml",
  ".properties": "yaml",
  ".xml": "code",
  // 前端
  ".ts": "code",
  ".tsx": "code",
  ".mts": "code",
  ".cts": "code",
  ".js": "code",
  ".jsx": "code",
  ".mjs": "code",
  ".cjs": "code",
  ".css": "code",
  ".scss": "code",
  ".sass": "code",
  ".less": "code",
  ".html": "html",
  ".htm": "html",
  ".vue": "code",
  ".svelte": "code",
  ".astro": "code",
  // 后端 / 脚本
  ".py": "code",
  ".pyw": "code",
  ".pyi": "code",
  ".rs": "code",
  ".go": "code",
  ".java": "code",
  ".c": "code",
  ".cc": "code",
  ".cpp": "code",
  ".cxx": "code",
  ".h": "code",
  ".hh": "code",
  ".hpp": "code",
  ".cs": "code",
  ".rb": "code",
  ".php": "code",
  ".swift": "code",
  ".kt": "code",
  ".kts": "code",
  ".scala": "code",
  ".sql": "code",
  ".sh": "code",
  ".bash": "code",
  ".zsh": "code",
  ".fish": "code",
  ".ps1": "code",
  ".psm1": "code",
  ".bat": "code",
  ".cmd": "code",
  ".r": "code",
  ".lua": "code",
  ".dart": "code",
  ".groovy": "code",
  ".gradle": "code",
  ".graphql": "code",
  ".gql": "code",
  ".prisma": "code",
  ".proto": "code",
  ".tf": "code",
  ".tfvars": "code",
  ".hcl": "code",
  ".tex": "code",
  ".latex": "code",
  ".cmake": "code",
  ".mk": "code",
  ".asm": "code",
  ".s": "code",
  ".ex": "code",
  ".exs": "code",
  ".erl": "code",
  ".hs": "code",
  ".ml": "code",
  ".fs": "code",
  ".fsx": "code",
  ".pl": "code",
  ".pm": "code",
  ".clj": "code",
  ".vim": "code",
  // 配置 / 文本补充
  ".env": "text",
  ".gitignore": "text",
  ".dockerignore": "text",
  ".editorconfig": "text",
  ".dockerfile": "code",
  // 图片
  ".svg": "image",
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".gif": "image",
  ".webp": "image",
  ".avif": "image",
  ".ico": "image",
  ".bmp": "image",
  ".tif": "image",
  ".tiff": "image",
  // 音频
  ".mp3": "audio",
  ".wav": "audio",
  ".ogg": "audio",
  ".opus": "audio",
  ".aac": "audio",
  ".m4a": "audio",
  ".flac": "audio",
  ".wma": "audio",
  // 视频
  ".mp4": "video",
  ".m4v": "video",
  ".webm": "video",
  ".mov": "video",
  ".avi": "video",
  ".mkv": "video",
  ".flv": "video",
  ".wmv": "video",
};

/** 无扩展名常见文本文件（文件名 → 类型） */
const NAME_TO_TYPE: Record<string, FileType> = {
  dockerfile: "code",
  makefile: "code",
  cmakelists: "code",
  license: "text",
  readme: "markdown",
  changelog: "markdown",
};

/**
 * 从路径字符串中提取文件名
 */
export function extractFileName(filePath: string): string {
  const parts = filePath.split(/[/\\]/);
  return parts[parts.length - 1] || filePath;
}

/**
 * 根据文件扩展名推断文件类型（S0-5/6）
 * 用于后端返回 type="text" 或前端手工创建文件时的类型补正
 */
export function inferFileType(filePath: string): FileType {
  const lower = filePath.toLowerCase();
  for (const [ext, type] of Object.entries(EXT_TO_TYPE)) {
    if (lower.endsWith(ext)) {
      return type;
    }
  }
  const baseName = (lower.split(/[/\\]/).pop() ?? "").replace(/\.[^.]+$/, "");
  if (baseName && NAME_TO_TYPE[baseName]) {
    return NAME_TO_TYPE[baseName];
  }
  for (const ext of BINARY_EXTS) {
    if (lower.endsWith(ext)) return "unsupported";
  }
  return "unsupported";
}

/** 支持预览的文件扩展名（用于上传/选择文件的 accept 属性；末尾通配允许选择未列出的文本扩展名） */
export const SUPPORTED_FILE_ACCEPT = `${Object.keys(EXT_TO_TYPE).join(",")},*/*`;

/**
 * 按类型构建可预览的 FilePreview（与 chat 文件面板同源，供 chat / 办公模块共用）。
 * - 文本类走 /api/file/read 读内容
 * - 图片给出静态访问 URL；音视频给出静态流 URL
 * - docx/xlsx/pptx/pdf 返回 content=""，由各自的客户端渲染器自行取二进制
 */
export async function buildFilePreview(
  resolvedPath: string,
): Promise<FilePreview> {
  const inferredType = inferFileType(resolvedPath);
  const name = extractFileName(resolvedPath);

  if (inferredType === "image") {
    const { buildBackendFileHtmlUrl } =
      await import("../../services/backendUrl");
    return {
      path: resolvedPath,
      name,
      content: buildBackendFileHtmlUrl(resolvedPath),
      type: "image",
    };
  }

  if (inferredType === "audio" || inferredType === "video") {
    const { getBackendBaseUrl } = await import("../../services/backendUrl");
    return {
      path: resolvedPath,
      name,
      content: "",
      type: inferredType,
      staticUrl: `${getBackendBaseUrl()}/api/file/stream?path=${encodeURIComponent(resolvedPath)}`,
    };
  }

  if (
    inferredType === "docx" ||
    inferredType === "xlsx" ||
    inferredType === "pptx" ||
    inferredType === "pdf"
  ) {
    return { path: resolvedPath, name, content: "", type: inferredType };
  }

  // 已知二进制扩展名直接判不支持，不读取内容
  if (inferredType === "unsupported" && isKnownBinaryPath(resolvedPath)) {
    return { path: resolvedPath, name, content: "", type: "unsupported" };
  }

  // 文本/代码/数据/json/yaml/html 等走 /api/file/read 读取；
  // 未知扩展名也尝试按文本读取（覆盖各种自定义扩展名源码/配置），但二进制内容判为不支持
  try {
    const data = await http.get<{
      content: string;
      type: string;
      language?: string;
      size?: number;
      truncated?: boolean;
      nextOffset?: number | null;
    }>("/api/file/read", { params: { path: resolvedPath } });

    if (
      (inferredType === "unsupported" || data.type === "text") &&
      looksBinaryContent(data.content)
    ) {
      return { path: resolvedPath, name, content: "", type: "unsupported" };
    }

    const type =
      data.type && data.type !== "text"
        ? data.type
        : inferredType === "unsupported"
          ? "text"
          : inferredType;
    return {
      path: resolvedPath,
      name,
      content: data.content,
      type: type as FilePreview["type"],
      language: data.language,
      size: data.size,
      ...(data.truncated && typeof data.nextOffset === "number"
        ? { truncated: true, nextOffset: data.nextOffset }
        : {}),
    };
  } catch (err) {
    if (inferredType === "unsupported") {
      return { path: resolvedPath, name, content: "", type: "unsupported" };
    }
    throw err;
  }
}

/** 二进制/不可预览文件的扩展名（防止误当作文本渲染导致乱码） */
const BINARY_EXTS: string[] = [
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".zip",
  ".tar",
  ".gz",
  ".7z",
  ".rar",
  ".bin",
  ".dat",
  ".wasm",
  ".class",
  ".pyc",
];

/** 扩展名是否属于已知二进制文件 */
function isKnownBinaryPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return BINARY_EXTS.some((ext) => lower.endsWith(ext));
}

/** 内容是否疑似二进制（NUL / 大量控制符或 UTF-8 替换符） */
function looksBinaryContent(content: string): boolean {
  const sample = content.slice(0, 4096);
  if (!sample) return false;
  if (sample.includes("\u0000")) return true;
  let suspicious = 0;
  for (const ch of sample) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      ch === "\uFFFD" ||
      (code < 0x20 && ch !== "\n" && ch !== "\r" && ch !== "\t")
    ) {
      suspicious += 1;
    }
  }
  return suspicious / sample.length > 0.05;
}

/**
 * 从工具调用中提取文件路径
 * 扫描所有工具的 arguments，提取 file_path/path/filePath 参数
 * @returns 文件路径字符串，若无匹配参数则返回 null
 */
export function extractFilePathFromToolCall(toolCall: ToolCall): string | null {
  const args = toolCall.arguments as Record<string, unknown> | undefined;
  if (!args) return null;

  // 语义明确的文件参数（file_path/filePath）直接信任
  const explicit =
    (args.file_path as string) ||
    (args.filePath as string) ||
    (args.outputPath as string) ||
    (args.output_path as string);
  if (explicit && typeof explicit === "string") return explicit;

  // 次要7 修复：泛化 path 参数可能是目录（如 outputDir），
  // 仅当带文件扩展名时才视为文件，避免目录路径进入 sessionFiles 渲染成损坏链接
  const pathArg = args.path as string;
  if (
    pathArg &&
    typeof pathArg === "string" &&
    /\.[a-zA-Z0-9]{1,10}$/.test(pathArg)
  ) {
    return pathArg;
  }

  return null;
}

/** 是否绝对路径（Windows 盘符 / UNC / POSIX 根） */
function isAbsoluteFilePath(filePath: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(filePath) ||
    /^\\\\/.test(filePath) ||
    filePath.startsWith("/")
  );
}

/**
 * 沙箱产物路径补全：`write_project_file` 等工具结果的 `path` 是**相对沙箱**的，
 * 直接交给 `/api/file/resolve-path` 会按项目根解析而找不到文件
 * （真机：沙箱内 HTML/图片/Office 产物预览 403 或空白）。
 * 结果同时带 `sandboxPath` 时先拼成绝对路径，再走既有解析链路。
 */
function joinSandboxPath(sandboxPath: string, filePath: string): string {
  if (isAbsoluteFilePath(filePath)) return filePath;
  const base = sandboxPath.trim().replace(/[\\/]+$/, "");
  if (!base) return filePath;
  const sep = base.includes("\\") ? "\\" : "/";
  const relative = filePath
    .trim()
    .replace(/^\.?[\\/]+/, "")
    .replace(/[\\/]+/g, sep);
  if (!relative) return base;
  return `${base}${sep}${relative}`;
}

/**
 * 从工具调用结果中提取最精确的文件路径
 * 优先取 result 中的路径（含嵌套 data.filePath），fallback 到 arguments 中的路径
 */
export function resolveFilePathFromResult(toolCall: ToolCall): string | null {
  // 先尝试从 result 中提取（支持嵌套 data.filePath / data.path）
  // 2026-12-02：结果落盘为字符串（含截断），统一归一后再读路径字段。
  const result = parseToolResultObject(toolCall.result, toolCall.id);
  if (result) {
    const data = result.data as Record<string, unknown> | undefined;

    const resultPath =
      (result.filePath as string) ||
      (result.path as string) ||
      (result.file_path as string) ||
      (result.outputPath as string) ||
      (result.output_path as string) ||
      (data?.filePath as string) ||
      (data?.path as string) ||
      (data?.file_path as string) ||
      (data?.outputPath as string) ||
      (data?.output_path as string);
    if (resultPath && typeof resultPath === "string") {
      // 2026-12-07：沙箱产物路径是相对 sandboxPath 的，先补全为绝对路径
      const sandboxPath =
        (result.sandboxPath as string) ||
        (result.sandbox_path as string) ||
        (data?.sandboxPath as string) ||
        (data?.sandbox_path as string);
      return typeof sandboxPath === "string" && sandboxPath
        ? joinSandboxPath(sandboxPath, resultPath)
        : resultPath;
    }
  }

  // fallback 到 arguments 中的路径
  return extractFilePathFromToolCall(toolCall);
}

/**
 * 扫描 blocks 中的工具调用，提取文件路径并通过回调添加到文件列表
 * 异步解析文件路径并更新 store
 * @param blocks 消息块列表
 * @param addFile 添加文件的回调函数
 * @param getSessionFiles 获取当前文件列表的回调
 * @param setSessionFiles 设置文件列表的回调（用于异步路径解析）
 */
export function addFilePathsFromBlocks(
  blocks: MessageBlock[],
  addFile: (file: FilePreview) => void,
  getSessionFiles: () => FilePreview[],
  setSessionFiles: (files: FilePreview[]) => void,
): void {
  const pendingResolves: Array<{ filePath: string }> = [];

  for (const block of blocks) {
    if (block.type === "tool_call" && block.toolCall) {
      const filePath = resolveFilePathFromResult(block.toolCall);
      if (filePath) {
        addFile({
          path: filePath,
          name: extractFileName(filePath),
          content: "",
          type: inferFileType(filePath),
          size: undefined,
          // 2026-12-07：按工具语义区分“产物”与“AI 读取过的文件”，文件面板分组展示
          origin: READ_TOOLS.has(block.toolCall.name) ? "read" : "generated",
        });
        pendingResolves.push({ filePath });
      }
    }
  }

  // 批量异步解析，一次性更新 store——避免每个文件的 resolve 回调各触发一次 setState 导致 N 次重渲染
  if (pendingResolves.length > 0) {
    Promise.all(
      pendingResolves.map(({ filePath }) =>
        resolveFilePath(filePath).then((resolvedPath) => ({
          filePath,
          resolvedPath,
        })),
      ),
    )
      .then((results) => {
        const currentFiles = getSessionFiles();
        let changed = false;
        const updated = [...currentFiles];

        for (const { filePath, resolvedPath } of results) {
          if (resolvedPath && resolvedPath !== filePath) {
            const idx = updated.findIndex((f) => f.path === filePath);
            if (idx !== -1) {
              updated[idx] = {
                ...updated[idx],
                path: resolvedPath,
                name: extractFileName(resolvedPath),
              };
              changed = true;
            }
          }
        }

        // 2026-12-03：相对路径与绝对路径解析到同一文件后会出现重复条目 ⇒ 按同文件判定去重
        // （真机：同一产物以 `output/xxx.png` 与 `E:\...\output\xxx.png` 两条记录出现）。
        const deduped: FilePreview[] = [];
        for (const f of updated) {
          if (
            !deduped.some((kept) => isSameSessionFilePath(kept.path, f.path))
          ) {
            deduped.push(f);
          }
        }

        if (changed || deduped.length !== updated.length) {
          setSessionFiles(deduped);
        }
      })
      .catch((e) => {
        handleClientError(
          e,
          { module: "stores:chat:file", action: "addFilePaths:batchResolve" },
          "warn",
        );
      });
  }
}

/**
 * 合并项目 sandbox 文件列表（`GET /v1/projects/:projectId/files`）到会话文件。
 *
 * 2026-12-07：文件面板此前只收 `tool_call` 结果里的路径 ⇒ 沙箱内由 `bash` 等
 * 通用写路径产生、或会话开始前就存在的产物不会出现。这里补上项目目录扫描，
 * 只收录交付类文件（复用 `isDeliverableFile` 口径），避免 `_probe.js` 之类过程文件刷屏。
 */
export function mergeProjectFiles(
  existing: FilePreview[],
  result: Pick<ProjectFilesResult, "files" | "sandboxPath">,
): FilePreview[] {
  const base = result.sandboxPath?.trim();
  if (!base) return existing;
  const merged = [...existing];
  for (const entry of result.files) {
    const relative = (entry.path || entry.name || "").trim();
    if (!relative || !isDeliverableFile(relative)) continue;
    // 只取项目约定产物目录（output/）与根目录产物：避免把 sandbox 指向仓库根时
    // 把既有 docs/ 文档整批带进会话文件面板。
    const normalized = relative.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!normalized.startsWith("output/") && normalized.includes("/")) continue;
    const absolute = joinSandboxPath(base, relative);
    if (merged.some((f) => isSameSessionFilePath(f.path, absolute))) continue;
    merged.push({
      path: absolute,
      name: entry.name || extractFileName(absolute),
      content: "",
      type: inferFileType(absolute),
      size: entry.size,
      origin: "project",
    });
  }
  return merged;
}

/** File Slice 状态和操作 */
export interface FileSlice {
  /** 当前预览的文件 */
  previewFile: FilePreview | null;
  /** 当前会话中生成的文件列表 */
  sessionFiles: FilePreview[];
  /** 是否正在上传文件 */
  isUploading: boolean;
  /** 正在加载预览的文件路径（防止快速点击并发的竞态） */
  pendingPreview: string | undefined;

  /** 设置预览文件 */
  setPreviewFile: (file: FilePreview | null) => void;
  /** 添加生成的文件到列表（去重，单次一个文件） */
  addSessionFile: (file: FilePreview) => void;
  /** 批量设置文件列表（直接替换，不逐个触发渲染） */
  setSessionFiles: (files: FilePreview[]) => void;
  /** 清除会话文件列表 */
  clearSessionFiles: () => void;
  /** 读取文件内容并添加到预览 */
  readFileToPreview: (filePath: string) => Promise<void>;
  /** 拉取项目 sandbox 文件列表并合并进会话文件（fail-soft） */
  syncProjectFiles: (projectId: string) => Promise<void>;
}

/**
 * 创建 File Slice（Zustand StateCreator 模式）
 */
export const createFileSlice: StateCreator<FileSlice, [], [], FileSlice> = (
  set,
  get,
) => ({
  previewFile: null,
  sessionFiles: [],
  isUploading: false,
  pendingPreview: undefined,

  setPreviewFile: (file) => {
    set({ previewFile: file });
  },

  addSessionFile: (file) => {
    const current = get().sessionFiles;
    const exists = current.some((f) =>
      isSameSessionFilePath(f.path, file.path),
    );
    if (!exists) {
      set({ sessionFiles: [...current, file] });
    }
  },

  setSessionFiles: (files) => {
    set({ sessionFiles: files });
  },

  clearSessionFiles: () => {
    set({ sessionFiles: [], previewFile: null, pendingPreview: undefined });
  },

  readFileToPreview: async (filePath: string) => {
    // 竞态防护：同一文件正在加载中则跳过
    const { pendingPreview } = get();
    if (pendingPreview === filePath) return;
    set({ pendingPreview: filePath });

    // 修复：交叉竞态（快速点 A 再点 B，A 响应后到会覆盖 B）——
    // 响应返回时校验 pendingPreview 仍等于本次 filePath 才写入 previewFile，
    // 已被更新请求取代的过期响应直接丢弃。
    const commitPreview = (file: FilePreview) => {
      if (get().pendingPreview !== filePath) {
        // 排查交叉竞态：过期响应（用户已改看其他文件）被丢弃
        logger.warn("readFileToPreview: 过期响应丢弃（交叉竞态防护）", {
          staleFile: filePath,
          currentPending: get().pendingPreview,
        });
        return;
      }
      set({ previewFile: file, pendingPreview: undefined });
    };

    try {
      const resolvedPath = await resolveFilePath(filePath);

      // 如果解析后的路径与传入路径不一致,自动更新 sessionFiles 中的记录
      if (resolvedPath !== filePath) {
        const currentFiles = get().sessionFiles;
        const idx = currentFiles.findIndex((f) => f.path === filePath);
        if (idx !== -1) {
          const updated = [...currentFiles];
          updated[idx] = {
            ...updated[idx],
            path: resolvedPath,
            name: extractFileName(resolvedPath),
          };
          set({ sessionFiles: updated });
        }
      }

      const existing = get().sessionFiles.find((f) => f.path === resolvedPath);
      // 文本类文件：有 content 即可复用缓存
      if (existing && existing.content) {
        commitPreview(existing);
        return;
      }
      // 客户端直渲/流播放类文件：content 始终为空，但有 staticUrl 或已渲染过即可复用
      const clientRenderedTypes = [
        "docx",
        "xlsx",
        "pptx",
        "pdf",
        "audio",
        "video",
      ];
      if (existing && clientRenderedTypes.includes(existing.type)) {
        commitPreview(existing);
        return;
      }

      const filePreview = await buildFilePreview(resolvedPath);

      // 不支持预览 / 图片 / 音视频 / Office / PDF：客户端直渲或静态流，不走文本内容缓存
      const directPreviewTypes: FileType[] = [
        "unsupported",
        "image",
        "audio",
        "video",
        "docx",
        "xlsx",
        "pptx",
        "pdf",
      ];
      if (directPreviewTypes.includes(filePreview.type)) {
        commitPreview(filePreview);
        useChatInspectorStore.getState().setOpen(true);
        useChatInspectorStore.getState().setActiveTab("files");
        return;
      }

      // 文本类文件：如果 sessionFiles 中已有该文件（但 content 为空），替换其内容
      const currentFiles = get().sessionFiles;
      const existingIdx = currentFiles.findIndex(
        (f) => f.path === resolvedPath,
      );
      if (existingIdx !== -1) {
        const updated = [...currentFiles];
        updated[existingIdx] = {
          ...filePreview,
          origin: currentFiles[existingIdx].origin,
        };
        set({ sessionFiles: updated });
      } else if (resolvedPath !== filePath) {
        // 路径被后端纠正（resolvedPath !== filePath）：先尝试用原始路径查找并更新
        const oldIdx = currentFiles.findIndex((f) => f.path === filePath);
        if (oldIdx !== -1) {
          const updated = [...currentFiles];
          updated[oldIdx] = {
            ...filePreview,
            origin: currentFiles[oldIdx].origin,
          };
          set({ sessionFiles: updated });
        } else {
          get().addSessionFile(filePreview);
        }
      } else {
        get().addSessionFile(filePreview);
      }
      commitPreview(filePreview);
      useChatInspectorStore.getState().setOpen(true);
      useChatInspectorStore.getState().setActiveTab("files");
    } catch (err) {
      handleClientError(
        err,
        { module: "stores:chat:file", action: "readFileToPreview" },
        "warn",
      );
      commitPreview({
        path: filePath,
        name:
          filePath.split("/").pop() || filePath.split("\\").pop() || filePath,
        content: `错误: ${err instanceof Error ? err.message : String(err)}`,
        type: inferFileType(filePath),
      });
    }
  },

  syncProjectFiles: async (projectId) => {
    // #2739：in-flight 去重，同一 projectId 并发触发复用同一请求
    const existing = projectFilesSyncInFlight.get(projectId);
    if (existing) return existing.promise;
    const controller = new AbortController();
    const promise = (async (): Promise<void> => {
      try {
        // 竞态防护：会话切换 / 分页会重建 sessionFiles（新数组引用）⇒ 过期响应直接丢弃
        const before = get().sessionFiles;
        const result = await fetchProjectFiles(projectId, controller.signal);
        if (!result || get().sessionFiles !== before) return;
        const merged = mergeProjectFiles(before, result);
        if (merged.length !== before.length) {
          set({ sessionFiles: merged });
        }
      } catch (e) {
        // 预期取消/超时不作为 UNHANDLED_ERROR 重复上报
        const errName = (e as { name?: string } | null)?.name;
        if (controller.signal.aborted || errName === "AbortError") {
          logger.debug("syncProjectFiles: 请求已取消/超时（忽略）", {
            projectId,
          });
          return;
        }
        handleClientError(
          e,
          { module: "stores:chat:file", action: "syncProjectFiles" },
          "warn",
        );
      } finally {
        if (projectFilesSyncInFlight.get(projectId)?.promise === promise) {
          projectFilesSyncInFlight.delete(projectId);
        }
      }
    })();
    projectFilesSyncInFlight.set(projectId, { promise, controller });
    return promise;
  },
});
