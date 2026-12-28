/**
 * 轮末自动沉淀笔记（Task 5 MVP，默认关闭）
 *
 * 设计目标（对标 Codex memories 的“自动抽取 + 去重 + 不覆盖用户内容”，先做保守版）：
 * - 门禁：`notes.autoCapture.enabled` 默认 false，关闭时直接返回、零写入；
 * - 抽取：仅在用户消息出现显式“记一下/保存为笔记/note this”或“结论/笔记/TODO”行时捕获；
 * - 脱敏：写入前对常见密钥/口令赋值做 [REDACTED] 替换；
 * - 幂等：对候选正文与已有笔记（`.md` / `.ipynb` / 知识库速记）做规范化哈希去重；
 * - 不覆盖：目标文件名带内容哈希，且写入前若已存在则跳过；绝不触碰手写笔记；
 * - 溯源：Markdown frontmatter 写入 source=auto-memory / scope=session / savedFrom；
 * - 失败隔离：`maybeCaptureTurnNotes` 捕获异常并转 handleError，不阻断对话收尾。
 */
import { createHash } from 'crypto';
import { existsSync } from 'fs';
import type { Dirent } from 'fs';
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'fs/promises';
import { basename, extname, join, resolve } from 'path';
import {
  resolveDataSubDir,
  resolveKnowledgeDir,
} from '@openliri/infra/environment';
import { configManager } from '@openliri/infra/config';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('hooks:notes');

const MAX_CAPTURE_CHARS = 4000;
const CAPTURE_CONFIG_KEY = 'notes.autoCapture.enabled';
const MAX_NOTES_CONFIG_KEY = 'notes.autoCapture.maxNotes';
const DEFAULT_MAX_AUTO_NOTES = 50;
const CAPTURE_LOCK_FILE = '.capture.lock';
const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_WAIT_MS = 1000;
const DEFAULT_LOCK_RETRY_MS = 50;
const NOTE_CAPTURE_MAX_SCAN_DEPTH = 6;
const NOTE_SCAN_EXTENSIONS = new Set(['.md', '.markdown', '.ipynb']);
const MARKDOWN_NOTE_EXTENSIONS = new Set(['.md', '.markdown']);

const EXPLICIT_CAPTURE_PATTERN =
  /(?:(?:请|帮我)?记[一下录]*|记录一下|保存为笔记|写成笔记|记到笔记|note this|remember this|write this down|save as (?:a )?note)/i;
const LABELLED_LINE_PATTERN = /^\s*(?:结论|笔记|备忘|Note|TODO)\s*[:：]/im;
const CAPTURE_PREFIX_PATTERN =
  /^(?:(?:请|帮我)?记[一下录]*[:：\s]*|记录一下[:：\s]*|保存为笔记[:：\s]*|写成笔记[:：\s]*|note this[:：\s]*|remember this[:：\s]*)/i;

export interface NoteCaptureInput {
  userContent: string;
  assistantContent: string;
  sessionId: string;
}

export interface NoteExtractorCandidate {
  title?: string;
  content: string;
}

/** 可替换的结构化抽取器（如 LLM）；返回空数组表示本轮无可沉淀内容 */
export type NoteExtractor = (
  input: NoteCaptureInput
) => Promise<NoteExtractorCandidate[] | null>;

export type NoteCaptureReason =
  | 'disabled'
  | 'no-signal'
  | 'duplicate'
  | 'busy'
  | 'write-failed';

export interface NoteCaptureResult {
  captured: boolean;
  reason?: NoteCaptureReason;
  path?: string;
  existingPath?: string;
  title?: string;
  /** 本次内容被整合进该会话既有自动笔记 */
  consolidated?: boolean;
}

export interface NoteCaptureDeps {
  /** 覆盖配置门禁（测试用） */
  enabled?: boolean;
  /** 覆盖笔记目录（测试隔离用） */
  notesDir?: string;
  /** 覆盖速记目录（去重扫描用） */
  quickNotesDir?: string;
  /** 覆盖自动笔记保留上限（测试用） */
  maxAutoNotes?: number;
  /** 可选结构化抽取器（LLM）；缺省使用显式信号规则抽取 */
  extract?: NoteExtractor;
  /** 跨进程锁参数（测试可缩短等待/陈旧时间） */
  lockStaleMs?: number;
  lockWaitMs?: number;
  lockRetryMs?: number;
}

/** 跨进程文件锁：`<notesDir>/.capture.lock`（wx 创建；陈旧锁自动回收） */
async function acquireCaptureLock(
  notesDir: string,
  options: { staleMs?: number; waitMs?: number; retryMs?: number }
): Promise<(() => Promise<void>) | null> {
  await mkdir(notesDir, { recursive: true });
  const lockPath = join(notesDir, CAPTURE_LOCK_FILE);
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const waitMs = options.waitMs ?? DEFAULT_LOCK_WAIT_MS;
  const retryMs = options.retryMs ?? DEFAULT_LOCK_RETRY_MS;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, at: Date.now() }),
          'utf8'
        );
      } finally {
        await handle.close();
      }
      return async () => {
        try {
          await unlink(lockPath);
        } catch {
          // @ignore-catch — 锁文件已被清理时不阻断
        }
      };
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code !== 'EEXIST') throw err;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > staleMs) {
          await unlink(lockPath);
          continue;
        }
      } catch {
        // @ignore-catch — 锁文件刚被释放，立即重试
      }
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}

/** 同目录串行锁：避免并发轮末捕获在 去重→写入→淘汰 之间竞争 */
const dirLocks = new Map<string, Promise<unknown>>();

function withDirLock<T>(dir: string, task: () => Promise<T>): Promise<T> {
  const previous = dirLocks.get(dir) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled = run.then(
    () => undefined,
    () => undefined
  );
  dirLocks.set(dir, settled);
  void settled.then(() => {
    if (dirLocks.get(dir) === settled) dirLocks.delete(dir);
  });
  return run;
}

/** 读取 Markdown frontmatter 中的单个字符串字段 */
function parseFrontmatterValue(text: string, key: string): string | undefined {
  if (!text.startsWith('---')) return undefined;
  const end = text.indexOf('\n---', 3);
  if (end < 0) return undefined;
  for (const line of text.slice(3, end).split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (!match || match[1] !== key) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    return value;
  }
  return undefined;
}

function updateFrontmatterField(
  raw: string,
  key: string,
  value: string
): string {
  if (!raw.startsWith('---')) return raw;
  const end = raw.indexOf('\n---', 3);
  if (end < 0) return raw;
  const escaped = value.replace(/"/g, '\\"');
  const lines = raw
    .slice(3, end)
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  const matcher = new RegExp(`^${key}\\s*:`);
  let found = false;
  const next = lines.map((line) => {
    if (matcher.test(line.trim())) {
      found = true;
      return `${key}: "${escaped}"`;
    }
    return line;
  });
  if (!found) next.push(`${key}: "${escaped}"`);
  return `---\n${next.join('\n')}\n---${raw.slice(end + 4)}`;
}

async function collectNoteFilesRecursively(
  rootDir: string,
  extensions: ReadonlySet<string>,
  maxDepth: number = NOTE_CAPTURE_MAX_SCAN_DEPTH
): Promise<string[]> {
  const files: string[] = [];
  if (!existsSync(rootDir)) return files;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      // @ignore-catch — 目录不可读时跳过
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (extensions.has(extname(entry.name).toLowerCase())) {
        files.push(fullPath);
      }
    }
  };
  await walk(rootDir, 0);
  return files;
}

async function findSessionAutoNote(
  notesDir: string,
  sessionId: string
): Promise<{ path: string; title: string; raw: string } | null> {
  const files = await collectNoteFilesRecursively(
    notesDir,
    MARKDOWN_NOTE_EXTENSIONS
  );
  for (const fullPath of files) {
    try {
      const raw = await readFile(fullPath, 'utf8');
      if (parseFrontmatterValue(raw, 'source') !== 'auto-memory') continue;
      if (parseFrontmatterValue(raw, 'savedFrom') !== sessionId) continue;
      return {
        path: fullPath,
        title:
          parseFrontmatterValue(raw, 'title') ??
          basename(fullPath).replace(/\.(md|markdown)$/i, ''),
        raw,
      };
    } catch {
      // @ignore-catch — 单个文件不可读跳过
    }
  }
  return null;
}

/** 仅淘汰超出上限的最旧自动笔记（source=auto-memory）；手写笔记永不触碰 */
async function pruneAutoNotes(
  notesDir: string,
  maxAutoNotes: number
): Promise<void> {
  const files = await collectNoteFilesRecursively(
    notesDir,
    MARKDOWN_NOTE_EXTENSIONS
  );
  const autoNotes: Array<{ path: string; savedAt: string; name: string }> = [];
  for (const fullPath of files) {
    try {
      const raw = await readFile(fullPath, 'utf8');
      if (parseFrontmatterValue(raw, 'source') !== 'auto-memory') continue;
      autoNotes.push({
        path: fullPath,
        savedAt: parseFrontmatterValue(raw, 'savedAt') ?? '',
        name: basename(fullPath),
      });
    } catch {
      // @ignore-catch — 单个文件不可读跳过
    }
  }
  if (autoNotes.length <= maxAutoNotes) return;
  autoNotes.sort(
    (a, b) => a.savedAt.localeCompare(b.savedAt) || a.path.localeCompare(b.path)
  );
  const excess = autoNotes.length - maxAutoNotes;
  for (let i = 0; i < excess; i++) {
    try {
      await unlink(autoNotes[i].path);
      logger.debug('自动笔记超限淘汰最旧条目', {
        path: autoNotes[i].path,
        maxAutoNotes,
      });
    } catch {
      // @ignore-catch — 单个淘汰失败不阻断其它操作
    }
  }
}

function redactSecrets(text: string): string {
  return text
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----/g,
      '[REDACTED]'
    )
    .replace(/\b(?:set-)?cookie\s*:\s*[^\r\n'"]*=[^\r\n'"]*/gi, '[REDACTED]')
    .replace(/"cookie"\s*:\s*"(?:\\.|[^"\\])*"/gi, '"cookie": "[REDACTED]"')
    .replace(/'cookie'\s*:\s*'(?:\\.|[^'\\])*'/gi, "'cookie': '[REDACTED]'")
    .replace(
      /\b(?:bearer|basic)\s+([A-Za-z0-9._~+/=-]{8,})/gi,
      (match, token: string) => {
        const hasNonLetter = /[0-9._~+/=-]/.test(token);
        const upperCount = (token.match(/[A-Z]/g) ?? []).length;
        const lowerCount = (token.match(/[a-z]/g) ?? []).length;
        return hasNonLetter || (upperCount >= 2 && lowerCount >= 1)
          ? '[REDACTED]'
          : match;
      }
    )
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
      '[REDACTED]'
    )
    .replace(
      /\b((?:[A-Za-z0-9_-]*)?(?:password|passwd|secret[_-]?key|secret|token|api[_-]?key|authorization)["']?\s*[:=]\s*)(?:(?:bearer|basic)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1[REDACTED]'
    );
}

function stripFrontmatter(text: string): string {
  if (!text.startsWith('---')) return text;
  const end = text.indexOf('\n---', 3);
  if (end < 0) return text;
  const after = text.indexOf('\n', end + 4);
  return after < 0 ? '' : text.slice(after + 1);
}

function hasCaptureSignal(
  userContent: string,
  assistantContent: string
): boolean {
  if (EXPLICIT_CAPTURE_PATTERN.test(userContent)) return true;
  return LABELLED_LINE_PATTERN.test(`${userContent}\n${assistantContent}`);
}

function sliceCodePoints(text: string, max: number): string {
  return Array.from(text).slice(0, max).join('');
}

function deriveTitle(userContent: string): string {
  const firstLine =
    userContent
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? '';
  const cleaned = sliceCodePoints(
    firstLine
      .replace(CAPTURE_PREFIX_PATTERN, '')
      .replace(/^#+\s*/, '')
      .replace(/[*_`>]/g, '')
      .trim(),
    60
  );
  return cleaned || '自动笔记';
}

function slugifyTitle(title: string): string {
  const slug = sliceCodePoints(
    title
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, '-')
      .replace(/^-+|-+$/g, ''),
    48
  );
  return slug || 'note';
}

function normalizeForKey(text: string): string {
  return stripFrontmatter(text).replace(/\s+/g, ' ').trim();
}

function hashNormalized(text: string): string {
  return createHash('sha256').update(normalizeForKey(text)).digest('hex');
}

function escapeFrontmatter(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/"/g, '\\"');
}

async function collectExistingNoteTexts(
  notesDir: string,
  quickNotesDir: string
): Promise<Array<{ path: string; text: string; autoMemory: boolean }>> {
  const result: Array<{ path: string; text: string; autoMemory: boolean }> = [];
  const files = [
    ...(await collectNoteFilesRecursively(notesDir, NOTE_SCAN_EXTENSIONS)),
    ...(await collectNoteFilesRecursively(quickNotesDir, NOTE_SCAN_EXTENSIONS)),
  ];
  for (const fullPath of files) {
    const ext = extname(fullPath).toLowerCase();
    try {
      const raw = await readFile(fullPath, 'utf8');
      if (ext === '.ipynb') {
        const parsed = JSON.parse(raw) as {
          cells?: Array<{
            cell_type?: string;
            type?: string;
            source?: string[] | string;
            content?: string;
          }>;
        };
        const text = (parsed.cells ?? [])
          .filter(
            (cell) => cell.cell_type === 'markdown' || cell.type === 'markdown'
          )
          .map((cell) => {
            if (Array.isArray(cell.source)) return cell.source.join('');
            if (typeof cell.source === 'string') return cell.source;
            return typeof cell.content === 'string' ? cell.content : '';
          })
          .join('\n\n');
        result.push({ path: fullPath, text, autoMemory: false });
      } else {
        result.push({
          path: fullPath,
          text: raw,
          autoMemory: parseFrontmatterValue(raw, 'source') === 'auto-memory',
        });
      }
    } catch {
      // @ignore-catch — 单个不可读笔记跳过
    }
  }
  return result;
}

const CAPTURE_SECTION_SEPARATOR = /\n\n---\n\n/;

function normalizeCaptureSections(text: string): string[] {
  return stripFrontmatter(text)
    .split(CAPTURE_SECTION_SEPARATOR)
    .map((section) => section.replace(/\s+/g, ' ').trim())
    .filter((section) => section.length > 0);
}

function existingNoteContainsCapture(
  entry: { text: string; autoMemory: boolean },
  body: string,
  bodyHash: string
): boolean {
  if (hashNormalized(entry.text) === bodyHash) return true;
  if (!entry.autoMemory) return false;
  const bodySections = normalizeCaptureSections(body);
  if (bodySections.length === 0) return false;
  const existingSections = normalizeCaptureSections(entry.text);
  for (
    let start = 0;
    start + bodySections.length <= existingSections.length;
    start++
  ) {
    let matches = true;
    for (let offset = 0; offset < bodySections.length; offset++) {
      if (existingSections[start + offset] !== bodySections[offset]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

/**
 * 尝试将本轮对话沉淀为一条笔记（默认关闭；显式信号才捕获）。
 */
export async function captureTurnNote(
  input: NoteCaptureInput,
  deps: NoteCaptureDeps = {}
): Promise<NoteCaptureResult> {
  const enabled =
    deps.enabled ??
    configManager.getValue<boolean>(CAPTURE_CONFIG_KEY, false) === true;
  if (!enabled) {
    return { captured: false, reason: 'disabled' };
  }
  let title: string;
  let body: string;
  if (deps.extract) {
    const candidates = await deps.extract(input);
    const first = (candidates ?? []).find(
      (candidate) =>
        candidate &&
        typeof candidate.content === 'string' &&
        candidate.content.trim().length > 0
    );
    if (!first) {
      return { captured: false, reason: 'no-signal' };
    }
    const rawTitle = first.title?.trim() || deriveTitle(input.userContent);
    title = redactSecrets(sliceCodePoints(rawTitle, 80)) || '自动笔记';
    body = sliceCodePoints(
      redactSecrets(first.content.trim()),
      MAX_CAPTURE_CHARS
    );
  } else {
    if (!hasCaptureSignal(input.userContent, input.assistantContent)) {
      return { captured: false, reason: 'no-signal' };
    }
    title = redactSecrets(deriveTitle(input.userContent));
    const rawBody = [input.userContent.trim(), input.assistantContent.trim()]
      .filter((part) => part.length > 0)
      .join('\n\n---\n\n');
    body = sliceCodePoints(redactSecrets(rawBody), MAX_CAPTURE_CHARS);
  }

  const notesDir = deps.notesDir ?? resolveDataSubDir('notebooks');
  const quickNotesDir =
    deps.quickNotesDir ?? join(resolveKnowledgeDir(), 'quick-notes');
  const configuredMax: number =
    deps.maxAutoNotes ??
    configManager.getValue<number>(
      MAX_NOTES_CONFIG_KEY,
      DEFAULT_MAX_AUTO_NOTES
    ) ??
    DEFAULT_MAX_AUTO_NOTES;
  const maxAutoNotes =
    Number.isFinite(configuredMax) && configuredMax >= 1
      ? Math.floor(configuredMax)
      : DEFAULT_MAX_AUTO_NOTES;

  return withDirLock(notesDir, async () => {
    const releaseLock = await acquireCaptureLock(notesDir, {
      staleMs: deps.lockStaleMs,
      waitMs: deps.lockWaitMs,
      retryMs: deps.lockRetryMs,
    });
    if (!releaseLock) {
      logger.debug('自动笔记捕获被其它进程占用，跳过', {
        notesDir,
        sessionId: input.sessionId,
      });
      return { captured: false, reason: 'busy' as const };
    }
    try {
      const contentHash = hashNormalized(body);

      const existing = await collectExistingNoteTexts(notesDir, quickNotesDir);
      const duplicate = existing.find((entry) =>
        existingNoteContainsCapture(entry, body, contentHash)
      );
      if (duplicate) {
        logger.debug('自动笔记与现有笔记重复，跳过', {
          title,
          existingPath: duplicate.path,
        });
        return {
          captured: false,
          reason: 'duplicate' as const,
          existingPath: duplicate.path,
          title,
        };
      }

      // 同一会话已有自动笔记 ⇒ 追加整合（等价于轻量 Phase 2 合并，不新增文件）
      const sessionNote = await findSessionAutoNote(notesDir, input.sessionId);
      if (sessionNote) {
        const updatedRaw = updateFrontmatterField(
          sessionNote.raw,
          'savedAt',
          new Date().toISOString()
        ).replace(/\s+$/, '');
        const merged = `${updatedRaw}\n\n---\n\n${body}\n`;
        const tempPath = `${sessionNote.path}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tempPath, merged, 'utf8');
        await rename(tempPath, sessionNote.path);
        await pruneAutoNotes(notesDir, maxAutoNotes);
        logger.info('自动笔记已整合到会话笔记', {
          path: sessionNote.path,
          title: sessionNote.title,
          sessionId: input.sessionId,
        });
        return {
          captured: true,
          path: sessionNote.path,
          title: sessionNote.title,
          consolidated: true,
        };
      }

      const fileName = `${slugifyTitle(title)}-${contentHash.slice(0, 8)}.md`;
      const targetPath = resolve(notesDir, fileName);
      if (existsSync(targetPath)) {
        return {
          captured: false,
          reason: 'duplicate' as const,
          existingPath: targetPath,
          title,
        };
      }

      await mkdir(notesDir, { recursive: true });
      const frontmatter = [
        '---',
        `title: "${escapeFrontmatter(title)}"`,
        'source: "auto-memory"',
        'scope: "session"',
        `savedFrom: "${escapeFrontmatter(input.sessionId)}"`,
        `savedAt: "${new Date().toISOString()}"`,
        '---',
        '',
        body,
        '',
      ].join('\n');
      const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tempPath, frontmatter, 'utf8');
      await rename(tempPath, targetPath);
      await pruneAutoNotes(notesDir, maxAutoNotes);
      logger.info('自动笔记已沉淀', {
        path: targetPath,
        title,
        sessionId: input.sessionId,
      });
      return { captured: true, path: targetPath, title };
    } finally {
      await releaseLock();
    }
  });
}

/** 失败隔离包装：任何异常只记日志，不阻断对话收尾 */
export async function maybeCaptureTurnNotes(
  input: NoteCaptureInput,
  deps: NoteCaptureDeps = {}
): Promise<NoteCaptureResult> {
  try {
    return await captureTurnNote(input, deps);
  } catch (error) {
    await handleError(error, {
      module: 'hooks:notes',
      action: 'maybeCaptureTurnNotes',
    });
    return { captured: false, reason: 'write-failed' };
  }
}
