/**
 * Issue #99：知识库 raw 伴侣文件（.meta.json / .locators.json）不应被当成源文件。
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type http from 'node:http';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { isRawCompanionFile } from '@openliri/knowledge/ingestion/ingestionRules';
import { KnowledgeCompiler } from '@openliri/knowledge/KnowledgeCompiler';
import { FileIngestionService } from '@openliri/knowledge/ingestion/FileIngestionService';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import { handleGetRawFiles } from '../../src/infrastructure/http/handlers/knowledge-handlers';

let home: string;
let previousOverride: string | null;
let previousMaxFiles: string | undefined;
let previousMaxBytes: string | undefined;

interface CompilerInternals {
  collectRawFiles(): Promise<string[]>;
  cleanupDeletedRawFiles(
    currentRawFiles: Set<string>,
    compileState: {
      lastCompileAt: number;
      docs: Record<string, { mtime: number; compiledAt: number }>;
    } | null
  ): Promise<number>;
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-raw-companion-'));
  setUserDataDirOverride(home);
  previousMaxFiles = process.env['LIRI_KNOWLEDGE_MAX_RAW_FILES'];
  previousMaxBytes = process.env['LIRI_KNOWLEDGE_MAX_RAW_BYTES'];
});

afterEach(() => {
  if (previousMaxFiles === undefined)
    delete process.env['LIRI_KNOWLEDGE_MAX_RAW_FILES'];
  else process.env['LIRI_KNOWLEDGE_MAX_RAW_FILES'] = previousMaxFiles;
  if (previousMaxBytes === undefined)
    delete process.env['LIRI_KNOWLEDGE_MAX_RAW_BYTES'];
  else process.env['LIRI_KNOWLEDGE_MAX_RAW_BYTES'] = previousMaxBytes;
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('isRawCompanionFile', () => {
  it('识别 .meta.json 与 .locators.json，普通 .json 不算伴侣文件', () => {
    expect(isRawCompanionFile('a.pdf.meta.json')).toBe(true);
    expect(isRawCompanionFile('a.pdf.locators.json')).toBe(true);
    expect(isRawCompanionFile('b.json')).toBe(false);
    expect(isRawCompanionFile('report.md')).toBe(false);
  });
});

describe('KnowledgeCompiler raw 源文件收集', () => {
  it('collectRawFiles 跳过 .meta.json 与 .locators.json，保留真实 raw', async () => {
    const rawDir = join(home, 'knowledge', 'raw');
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(join(rawDir, 'a.pdf'), 'pdf-bytes');
    writeFileSync(join(rawDir, 'a.pdf.meta.json'), '{}');
    writeFileSync(join(rawDir, 'a.pdf.locators.json'), '{}');
    writeFileSync(join(rawDir, 'b.json'), '{}');

    const compiler = new KnowledgeCompiler({} as never);
    const files = await (
      compiler as unknown as CompilerInternals
    ).collectRawFiles();

    expect(files.map((f) => basename(f)).sort()).toEqual(['a.pdf', 'b.json']);
  });

  it('清理已删除 raw 时同步删除 .locators.json sidecar', async () => {
    const knowledgeRoot = join(home, 'knowledge');
    const rawDir = join(knowledgeRoot, 'raw');
    mkdirSync(rawDir, { recursive: true });
    const goneRaw = join(rawDir, 'gone.pdf');
    const sidecar = `${goneRaw}.locators.json`;
    const meta = `${goneRaw}.meta.json`;
    const page = join(knowledgeRoot, 'gone.md');
    writeFileSync(sidecar, '{}');
    writeFileSync(page, '# page');
    writeFileSync(meta, JSON.stringify({ pages: [page], updatedAt: 1 }));

    const compiler = new KnowledgeCompiler({} as never);
    await (compiler as unknown as CompilerInternals).cleanupDeletedRawFiles(
      new Set(),
      {
        lastCompileAt: 1,
        docs: { [goneRaw]: { mtime: 1, compiledAt: 1 } },
      }
    );

    expect(existsSync(sidecar)).toBe(false);
    expect(existsSync(meta)).toBe(false);
    expect(existsSync(page)).toBe(false);
  });
});

describe('FileIngestionService raw 统计与配额', () => {
  it('getStats 不把 .locators.json 计为 raw 文件', async () => {
    const rawDir = join(home, 'knowledge', 'raw');
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(join(rawDir, 'existing.md'), 'hello');
    writeFileSync(join(rawDir, 'existing.md.meta.json'), '{}');
    writeFileSync(join(rawDir, 'existing.pdf.locators.json'), '{}');

    const service = new FileIngestionService();
    const stats = await service.getStats();

    expect(stats.totalFiles).toBe(1);
  });

  it('配额统计不计 .locators.json，真实源文件未达上限时允许摄取', async () => {
    process.env['LIRI_KNOWLEDGE_MAX_RAW_FILES'] = '2';
    process.env['LIRI_KNOWLEDGE_MAX_RAW_BYTES'] = '1048576';
    const rawDir = join(home, 'knowledge', 'raw');
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(join(rawDir, 'existing.md'), 'hello');
    writeFileSync(join(rawDir, 'existing.md.meta.json'), '{}');
    writeFileSync(join(rawDir, 'existing.pdf.locators.json'), '{}');
    const source = join(home, 'source.txt');
    writeFileSync(source, 'new raw content');

    const service = new FileIngestionService();
    const result = await service.ingestFile(source, 'manual', {
      skipClassification: true,
    });

    expect(result.action).toBe('created');
    expect(existsSync(join(rawDir, 'source.txt'))).toBe(true);
  });

  it('GET /v1/knowledge/raw-files 不列出 .locators.json 伴侣文件', async () => {
    const rawDir = join(home, 'knowledge', 'raw');
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(join(rawDir, 'a.pdf'), 'pdf');
    writeFileSync(join(rawDir, 'a.pdf.meta.json'), '{}');
    writeFileSync(join(rawDir, 'a.pdf.locators.json'), '{}');

    const opsSpy = spyOn(
      CoreAPIImpl.prototype,
      'getKnowledgeOpsPort'
    ).mockImplementation(
      async () =>
        ({
          getDefaultKnowledgeRoot: async () => join(home, 'knowledge'),
        }) as never
    );
    try {
      let status = 0;
      let payload = '';
      const res = {
        writeHead: (code: number) => {
          status = code;
          return res;
        },
        end: (chunk?: string) => {
          payload = chunk ?? '';
        },
      } as unknown as http.ServerResponse;
      await handleGetRawFiles({} as http.IncomingMessage, res);

      expect(status).toBe(200);
      const body = JSON.parse(payload) as {
        files: Array<{ fileName: string }>;
        totalCount: number;
      };
      expect(body.files.map((f) => f.fileName)).toEqual(['a.pdf']);
      expect(body.totalCount).toBe(1);
    } finally {
      opsSpy.mockRestore();
    }
  });
});
