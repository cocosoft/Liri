/**
 * Notebook管理
 */

// C1（2026-10-09）：notebook id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { dirname, extname, resolve } from 'path';
import { createHash } from 'crypto';
import {
  Notebook,
  NotebookImpl,
  JupyterNotebookConverter,
} from '@openliri/tool-office';
import { getLogger } from '@openliri/infra/monitoring';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { resolveDataSubDir } from '@openliri/infra/environment';
import { sanitizeFileName } from '@openliri/service/services/file/fileNaming';

const logger = getLogger('tools:notebook');

/**
 * Notebook管理器
 */
export class NotebookManager {
  private notebooks: Map<string, Notebook> = new Map();
  private notebookDir: string;
  private loaded = false;

  /**
   * 构造函数
   */
  constructor(notebookDir: string = resolveDataSubDir('notebooks')) {
    this.notebookDir = notebookDir;
    this.ensureNotebookDir();
  }

  /** 懒加载：首次访问时再扫描磁盘，避免模块导入/启动同步读取全部 notebook */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    this.loadNotebooks();
  }

  /** 标准 Jupyter 文件的稳定 id（基于规范化绝对路径，跨进程重启一致） */
  private stableJupyterId(resolvedPath: string): string {
    const hash = createHash('sha1')
      .update(resolvedPath)
      .digest('hex')
      .slice(0, 16);
    return `notebook-${hash}`;
  }

  /**
   * 确保Notebook目录存在
   */
  private ensureNotebookDir(): void {
    if (!existsSync(this.notebookDir)) {
      mkdirSync(this.notebookDir, { recursive: true });
    }
  }

  /** 校验并规范化 Notebook 文件路径（仅允许 .ipynb） */
  private normalizeNotebookPath(path: string): string {
    if (typeof path !== 'string' || path.trim().length === 0) {
      throw new AppError(
        'Notebook path is required',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
    const resolved = resolve(path.trim());
    if (extname(resolved).toLowerCase() !== '.ipynb') {
      throw new AppError(
        `Notebook path must end with .ipynb: ${path}`,
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
    return resolved;
  }

  /** 原子写入：先写同目录临时文件，再 rename 覆盖目标，避免半截文件 */
  private writeNotebookFile(path: string, data: string): void {
    const dir = dirname(path);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const tempPath = `${path}.${process.pid}.${Date.now()}.tmp`;
    let fd: number | undefined;
    try {
      fd = openSync(tempPath, 'w');
      writeFileSync(fd, data, 'utf8');
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(tempPath, path);
    } catch (e) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // @ignore-catch — 关闭失败不覆盖原始写入错误
        }
      }
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath);
      } catch {
        // @ignore-catch — 临时文件清理失败不覆盖原始写入错误
      }
      throw e;
    }
  }

  /** 同一规范化路径已打开时复用其笔记本 id，避免重复条目 */
  private findNotebookIdByPath(resolvedPath: string): string | undefined {
    for (const [id, notebook] of this.notebooks) {
      if (notebook.path && resolve(notebook.path) === resolvedPath) return id;
    }
    return undefined;
  }

  /**
   * 加载Notebook
   */
  private loadNotebooks(): void {
    if (!existsSync(this.notebookDir)) {
      return;
    }

    const files = readdirSync(this.notebookDir);
    for (const file of files) {
      if (file.endsWith('.ipynb')) {
        const path = resolve(this.notebookDir, file);
        try {
          const data = readFileSync(path, 'utf8');
          const notebookData = JSON.parse(data);
          // P1-1: 标准 Jupyter nbformat 与存量自定义格式双兼容
          const isJupyter =
            JupyterNotebookConverter.isJupyterFormat(notebookData);
          const notebook = isJupyter
            ? JupyterNotebookConverter.fromJupyter(notebookData)
            : NotebookImpl.fromJSON(notebookData);
          if (isJupyter) notebook.id = this.stableJupyterId(path);
          notebook.path = path;
          this.notebooks.set(notebook.id, notebook);
        } catch (error) {
          void handleError(error, {
            module: 'tools:notebookMgr',
            action: 'loadNotebook',
          });
        }
      }
    }
  }

  /**
   * 创建Notebook
   */
  createNotebook(name: string): Notebook {
    this.ensureLoaded();
    const id = `notebook-${Date.now()}-${randomIdSuffix(9)}`;
    const notebook = new NotebookImpl(id, name);
    this.notebooks.set(id, notebook);
    return notebook;
  }

  /**
   * 打开Notebook
   */
  openNotebook(path: string): Notebook {
    try {
      this.ensureLoaded();
      const resolvedPath = this.normalizeNotebookPath(path);
      const data = readFileSync(resolvedPath, 'utf8');
      const notebookData = JSON.parse(data);
      // P1-1: 标准 Jupyter nbformat 与存量自定义格式双兼容
      const isJupyter = JupyterNotebookConverter.isJupyterFormat(notebookData);
      const notebook = isJupyter
        ? JupyterNotebookConverter.fromJupyter(notebookData)
        : NotebookImpl.fromJSON(notebookData);
      const existingId = this.findNotebookIdByPath(resolvedPath);
      if (existingId) {
        notebook.id = existingId;
      } else if (isJupyter) {
        notebook.id = this.stableJupyterId(resolvedPath);
      }
      notebook.path = resolvedPath;
      this.notebooks.set(notebook.id, notebook);
      return notebook;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        `Failed to open notebook: ${error}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
  }

  /** 为新笔记分配唯一 .ipynb 路径：优先标题名，冲突时追加随机后缀避免覆盖 */
  private allocateNotebookPath(name: string): string {
    let truncated = '';
    let charCount = 0;
    for (const ch of sanitizeFileName(name)) {
      if (charCount >= 80 || Buffer.byteLength(truncated + ch, 'utf8') > 180) {
        break;
      }
      truncated += ch;
      charCount++;
    }
    truncated = truncated.trim().replace(/[. ]+$/g, '');
    const baseName = truncated || 'notebook';
    const preferred = resolve(this.notebookDir, `${baseName}.ipynb`);
    if (!existsSync(preferred) && !this.findNotebookIdByPath(preferred)) {
      return preferred;
    }
    for (;;) {
      const candidate = resolve(
        this.notebookDir,
        `${baseName}-${randomIdSuffix(6)}.ipynb`
      );
      if (!existsSync(candidate) && !this.findNotebookIdByPath(candidate)) {
        return candidate;
      }
    }
  }

  /**
   * 保存Notebook（P1-1: 写标准 Jupyter nbformat 4.x）
   *
   * 当 notebook.path 未设置时，用 notebook.name 拼接路径；
   * name 可能来自 LLM/用户输入，需调用 sanitizeFileName 清理非法字符（含全角符号）。
   */
  saveNotebook(notebook: Notebook): void {
    try {
      this.ensureLoaded();
      const path = notebook.path
        ? this.normalizeNotebookPath(notebook.path)
        : this.allocateNotebookPath(notebook.name);
      const data = JSON.stringify(
        JupyterNotebookConverter.toJupyter(notebook),
        null,
        2
      );
      this.writeNotebookFile(path, data);
      (notebook as any).path = path;
      this.notebooks.set(notebook.id, notebook);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        `Failed to save notebook: ${error}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
  }

  /**
   * 保存Notebook到指定路径（P1-1: 写标准 Jupyter nbformat 4.x）
   */
  saveNotebookAs(notebook: Notebook, path: string): void {
    try {
      this.ensureLoaded();
      const resolvedPath = this.normalizeNotebookPath(path);
      const data = JSON.stringify(
        JupyterNotebookConverter.toJupyter(notebook),
        null,
        2
      );
      this.writeNotebookFile(resolvedPath, data);
      (notebook as any).path = resolvedPath;
      this.notebooks.set(notebook.id, notebook);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        `Failed to save notebook as: ${error}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
  }

  /**
   * 获取Notebook
   */
  getNotebook(id: string): Notebook | undefined {
    this.ensureLoaded();
    return this.notebooks.get(id);
  }

  /**
   * 从磁盘重新读取 Notebook 并刷新缓存（外部修改感知 / 乐观并发前的现状读取）。
   * 读取失败时保留缓存旧值，由调用方决定是否报错。
   */
  refreshNotebook(id: string): Notebook | undefined {
    this.ensureLoaded();
    const existing = this.notebooks.get(id);
    if (!existing) return undefined;
    if (!existing.path) return existing;
    if (!existsSync(existing.path)) {
      this.notebooks.delete(id);
      return undefined;
    }
    try {
      const fileStat = statSync(existing.path);
      const data = readFileSync(existing.path, 'utf8');
      const notebookData = JSON.parse(data);
      const isJupyter = JupyterNotebookConverter.isJupyterFormat(notebookData);
      const notebook = isJupyter
        ? JupyterNotebookConverter.fromJupyter(notebookData)
        : NotebookImpl.fromJSON(notebookData);
      notebook.id = existing.id;
      notebook.path = existing.path;
      notebook.createdAt = existing.createdAt;
      notebook.updatedAt = fileStat.mtime;
      this.notebooks.set(id, notebook);
      return notebook;
    } catch (error) {
      void handleError(error, {
        module: 'tools:notebookMgr',
        action: 'refreshNotebook',
      });
      return existing;
    }
  }

  /** 切换笔记目录（清空缓存并在下次访问时重扫；测试隔离/运维迁移用） */
  setNotebookDir(notebookDir: string): void {
    this.notebookDir = notebookDir;
    this.notebooks.clear();
    this.loaded = false;
    this.ensureNotebookDir();
  }

  /** 仅移除内存缓存条目（不删除磁盘文件；供回收站删除在移动文件后使用） */
  forgetNotebook(id: string): void {
    this.ensureLoaded();
    this.notebooks.delete(id);
  }

  /** 按规范化路径查找已加载 notebook（供 Adapter/调用方复用，避免路径与 id 双缓存） */
  getNotebookByPath(path: string): Notebook | undefined {
    this.ensureLoaded();
    try {
      const resolvedPath = this.normalizeNotebookPath(path);
      const id = this.findNotebookIdByPath(resolvedPath);
      return id ? this.notebooks.get(id) : undefined;
    } catch {
      // @ignore-catch — 非法路径按未找到处理，由调用方决定是否报错
      return undefined;
    }
  }

  /**
   * 获取所有Notebook
   */
  getNotebooks(): Notebook[] {
    this.ensureLoaded();
    return Array.from(this.notebooks.values());
  }

  /** 逐个刷新已加载 notebook，以磁盘状态为准（缺失文件从缓存移除） */
  getRefreshedNotebooks(): Notebook[] {
    this.ensureLoaded();
    const refreshed: Notebook[] = [];
    for (const id of Array.from(this.notebooks.keys())) {
      const notebook = this.refreshNotebook(id);
      if (notebook) refreshed.push(notebook);
    }
    return refreshed;
  }

  /**
   * 删除Notebook
   */
  deleteNotebook(notebook: Notebook): void {
    this.ensureLoaded();
    if (notebook.path && existsSync(notebook.path)) {
      unlinkSync(notebook.path);
    }
    this.notebooks.delete(notebook.id);
  }

  /**
   * 清理Notebook
   */
  clearNotebooks(): void {
    this.loaded = true;
    this.notebooks.clear();
  }

  /**
   * 获取Notebook数量
   */
  getNotebookCount(): number {
    this.ensureLoaded();
    return this.notebooks.size;
  }
}

/**
 * 全局Notebook管理器实例
 */
export const notebookManager = new NotebookManager();
