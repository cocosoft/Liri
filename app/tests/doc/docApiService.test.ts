/**
 * A6-1-2c：doc 域领域服务（@openliri/office/doc/api/docApiService）单测
 */
import { describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  cancelOfficeCliInstall,
  createDocFromApi,
  deleteDocumentFile,
  detectOfficeCliState,
  getDocCapabilitiesSnapshot,
  getDocumentGraphData,
  getOfficeCliStatus,
  installOfficeCli,
  listDocHistory,
  prepareDocDownload,
  prepareDocExport,
  renameDocument,
  undoDocEdit,
  uploadDocumentFile,
} from '@openliri/office/doc/api/docApiService';
import { isPathWithin } from '@openliri/infra/environment';
import { ExecutionGuardian } from '@openliri/office/doc/execution/ExecutionGuardian';

describe('A6-1-2c docApiService', () => {
  it('OfficeCLI 状态/安装/取消经注入服务透传', async () => {
    const service = {
      getStatus: async () => ({ state: 'idle' }),
      install: async () => ({ state: 'running' }),
      cancel: async () => ({ state: 'failed' }),
    };
    await expect(
      getOfficeCliStatus({ getInstallService: () => service })
    ).resolves.toEqual({ state: 'idle' });
    await expect(
      installOfficeCli({ getInstallService: () => service })
    ).resolves.toEqual({ state: 'running' });
    await expect(
      cancelOfficeCliInstall({ getInstallService: () => service })
    ).resolves.toEqual({ state: 'failed' });
  });

  it('getDocCapabilitiesSnapshot：full 含读写渲染，degraded 含创建（原生回退）', () => {
    expect(getDocCapabilitiesSnapshot('full')).toEqual({
      status: 'full',
      formats: ['docx', 'xlsx', 'pptx', 'html'],
      operations: ['create', 'read', 'edit', 'render'],
    });
    expect(getDocCapabilitiesSnapshot('degraded')).toEqual({
      status: 'degraded',
      formats: ['docx', 'xlsx', 'pptx', 'html'],
      operations: ['create', 'read'],
    });
    expect(getDocCapabilitiesSnapshot('uninitialized')).toEqual({
      status: 'uninitialized',
      formats: ['docx', 'xlsx', 'pptx', 'html'],
      operations: ['read'],
    });
  });

  it('detectOfficeCliState：先检测、再刷新 MCP、再读能力并组装结果', async () => {
    const order: string[] = [];
    const result = await detectOfficeCliState(
      {
        refreshMcpStatus: async () => {
          order.push('refresh');
        },
        getCapabilities: () => {
          order.push('caps');
          return { status: 'full', officeCliInfo: { installed: true } };
        },
      },
      {
        detectCli: async () => {
          order.push('detect');
          return {
            installed: true,
            version: '1.2.3',
            path: '/bin/officecli',
          } as never;
        },
        buildMcpConfig: () => ({ mcp: true }),
      }
    );
    expect(order).toEqual(['detect', 'refresh', 'caps']);
    expect(result).toEqual({
      detected: true,
      version: '1.2.3',
      path: '/bin/officecli',
      mcpConfig: { mcp: true },
      currentStatus: 'full',
      connected: true,
    });

    const notInstalled = await detectOfficeCliState(
      {
        refreshMcpStatus: async () => {},
        getCapabilities: () => ({
          status: 'degraded',
          officeCliInfo: { installed: false },
        }),
      },
      {
        detectCli: async () => ({ installed: false }) as never,
        buildMcpConfig: () => ({ mcp: true }),
      }
    );
    expect(notInstalled.mcpConfig).toBeNull();
    expect(notInstalled.connected).toBe(false);
  });

  it('undoDocEdit 与 getDocumentGraphData 透传', async () => {
    const targets: string[] = [];
    await undoDocEdit(
      {
        async undo(target: string) {
          targets.push(target);
        },
      },
      'a.docx'
    );
    expect(targets).toEqual(['a.docx']);

    // 阶段 2：按历史版本回滚参数透传 + 结果字段透出
    const versions: Array<number | undefined> = [];
    const undoResult = await undoDocEdit(
      {
        async undo(_target: string, options?: { version?: number }) {
          versions.push(options?.version);
          return {
            historyEntryId: 'h-1',
            operation: 'edit',
            label: 'set /body/p[1]',
            timestamp: 123,
          };
        },
      },
      'a.docx',
      { version: 1 }
    );
    expect(versions).toEqual([1]);
    expect(undoResult).toEqual({
      target: 'a.docx',
      restored: true,
      historyEntryId: 'h-1',
      operation: 'edit',
      label: 'set /body/p[1]',
      timestamp: 123,
    });

    const graph = await getDocumentGraphData('a.docx', {
      loadDocumentGraph: async () => ({
        getRelatedDocuments: (_p: string, depth: number) => [
          { id: 'b.docx', depth },
        ],
        size: 2,
      }),
    });
    expect(graph).toEqual({
      path: 'a.docx',
      relatedDocuments: [{ id: 'b.docx', depth: 2 }],
      totalNodes: 2,
    });
  });

  it('createDocFromApi：类型校验 / degraded 原生可创建 / not-ready / full 路由', async () => {
    let capsCalled = 0;
    const caps = () => {
      capsCalled++;
      return { status: 'full' };
    };
    expect(await createDocFromApi({ type: 'exe' }, caps)).toEqual({
      ok: false,
      reason: 'invalid-type',
      message: '不支持的文档类型：exe。支持：docx, xlsx, pptx, html',
    });
    expect(capsCalled).toBe(0);

    // OFF-20：officecli 缺失（degraded）仍可创建（走内置原生生成）
    expect(
      await createDocFromApi({ type: 'docx' }, () => ({ status: 'degraded' }))
    ).toEqual({ ok: true, type: 'docx', degraded: true });
    expect(
      await createDocFromApi({ type: 'docx' }, () => ({
        status: 'uninitialized',
      }))
    ).toEqual({ ok: false, reason: 'not-ready' });
    expect(
      await createDocFromApi({ template: 'prd' }, () => ({ status: 'full' }))
    ).toEqual({ ok: true, type: 'docx', template: 'prd' });
  });

  it('output 目录文件操作：重命名/删除/上传/下载（含路径穿越拒绝）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-doc-'));
    const deps = {
      resolveOutputDir: () => dir,
      isPathWithin,
    };
    try {
      // 上传
      const uploaded = await uploadDocumentFile(
        { filename: 'a.docx', content: Buffer.from('hello') },
        deps
      );
      expect(uploaded).toEqual({ file: 'a.docx' });
      expect(fs.existsSync(path.join(dir, 'a.docx'))).toBe(true);

      // 重命名：缺参 / 不存在 / 成功
      expect(await renameDocument({}, deps)).toEqual({
        ok: false,
        reason: 'missing-name',
        message: 'name 与 newName 不能为空',
      });
      expect(
        await renameDocument({ name: 'no.docx', newName: 'b.docx' }, deps)
      ).toEqual({ ok: false, reason: 'not-found', message: '文档不存在' });
      expect(
        await renameDocument({ name: 'a.docx', newName: 'b.docx' }, deps)
      ).toEqual({ ok: true });
      expect(fs.existsSync(path.join(dir, 'b.docx'))).toBe(true);

      // 下载：缺参 / 路径穿越 / 不存在 / 成功
      expect(await prepareDocDownload('', deps)).toEqual({
        ok: false,
        reason: 'missing-file',
        message: '缺少 file 参数',
      });
      expect(await prepareDocDownload('../evil.docx', deps)).toEqual({
        ok: false,
        reason: 'forbidden',
        message: '禁止访问',
      });
      expect(await prepareDocDownload('no.docx', deps)).toEqual({
        ok: false,
        reason: 'not-found',
        message: '文件不存在',
      });
      const ok = await prepareDocDownload('b.docx', deps);
      expect(ok.ok).toBe(true);
      if (ok.ok) {
        expect(ok.content.toString()).toBe('hello');
        expect(ok.contentType).toBe(
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        );
      }

      // 删除：缺参 / 不存在 / 成功
      expect(await deleteDocumentFile('', deps)).toEqual({
        ok: false,
        reason: 'missing-file',
        message: '缺少 file 参数',
      });
      expect(await deleteDocumentFile('no.docx', deps)).toEqual({
        ok: false,
        reason: 'not-found',
        message: '文档不存在',
      });
      expect(await deleteDocumentFile('b.docx', deps)).toEqual({ ok: true });
      expect(fs.existsSync(path.join(dir, 'b.docx'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renameDocument：目标已存在时拒绝覆盖并保留双方内容', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-doc-rename-'));
    const deps = {
      resolveOutputDir: () => dir,
      isPathWithin,
    };
    try {
      await uploadDocumentFile(
        { filename: 'a.docx', content: Buffer.from('A') },
        deps
      );
      await uploadDocumentFile(
        { filename: 'b.docx', content: Buffer.from('B') },
        deps
      );

      expect(
        await renameDocument({ name: 'a.docx', newName: 'b.docx' }, deps)
      ).toEqual({
        ok: false,
        reason: 'already-exists',
        message: '目标文件名已存在',
      });
      // 源与目标均保持原内容，未被静默覆盖
      expect(fs.readFileSync(path.join(dir, 'a.docx'), 'utf-8')).toBe('A');
      expect(fs.readFileSync(path.join(dir, 'b.docx'), 'utf-8')).toBe('B');

      // 同名重命名为 no-op 成功
      expect(
        await renameDocument({ name: 'a.docx', newName: 'a.docx' }, deps)
      ).toEqual({ ok: true });
      expect(fs.readFileSync(path.join(dir, 'a.docx'), 'utf-8')).toBe('A');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prepareDocExport：路径校验、同格式导出与不支持格式错误码', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-export-api-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'report.docx'),
        Buffer.from('docx-bytes')
      );
      const deps = { resolveOutputDir: () => dir, isPathWithin };
      expect(await prepareDocExport('', { format: 'pdf' }, deps)).toEqual({
        ok: false,
        reason: 'missing-file',
        message: '缺少 file 参数',
      });
      const forbidden = await prepareDocExport(
        '../evil.docx',
        { format: 'pdf' },
        deps
      );
      expect(forbidden.ok).toBe(false);
      if (!forbidden.ok) expect(forbidden.reason).toBe('forbidden');
      expect(
        await prepareDocExport('nope.docx', { format: 'pdf' }, deps)
      ).toEqual({
        ok: false,
        reason: 'not-found',
        message: '文件不存在',
      });
      const same = await prepareDocExport(
        'report.docx',
        { format: 'docx' },
        deps
      );
      expect(same.ok).toBe(true);
      if (same.ok) {
        expect(same.fileName).toBe('report.docx');
        expect(same.content.toString()).toBe('docx-bytes');
        expect(same.contentType).toContain('wordprocessingml');
      }
      const bad = await prepareDocExport(
        'report.docx',
        { format: 'csv' },
        deps
      );
      expect(bad.ok).toBe(false);
      if (!bad.ok && bad.reason === 'export-failed') {
        expect(bad.code).toBe('RENDER_UNSUPPORTED_FORMAT');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('listDocHistory：按时间倒序返回多级历史，version 与 undo 索引一致且标 restorable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-history-list-'));
    try {
      const target = path.join(dir, 'a.docx');
      const historyRoot = path.join(dir, '.office-history');
      fs.writeFileSync(target, 'v0');
      const guardian = new ExecutionGuardian();
      await guardian.guardedWrite(
        'edit',
        target,
        async (tmp) => {
          fs.writeFileSync(tmp, 'v1');
        },
        { history: { root: historyRoot, sessionId: 's1', label: '第一次编辑' } }
      );
      await guardian.guardedWrite(
        'edit',
        target,
        async (tmp) => {
          fs.writeFileSync(tmp, 'v2');
        },
        { history: { root: historyRoot, sessionId: 's1', label: '第二次编辑' } }
      );

      const entries = listDocHistory(target, { historyRoot });
      expect(entries).toHaveLength(2);
      expect(entries[0]).toMatchObject({
        version: 0,
        label: '第二次编辑',
        fileName: 'a.docx',
        sessionId: 's1',
        restorable: true,
      });
      expect(entries[1]).toMatchObject({
        version: 1,
        label: '第一次编辑',
        restorable: true,
      });
      expect(entries[0]!.timestamp).toBeGreaterThan(entries[1]!.timestamp);

      // version=1 回滚到 v0，并清理该条目及其后的历史（列表随之为空）
      await guardian.undo(target, { version: 1, historyRoot });
      expect(fs.readFileSync(target, 'utf8')).toBe('v0');
      expect(listDocHistory(target, { historyRoot })).toEqual([]);

      // 新建文件首次写入的历史条目无备份 ⇒ restorable=false
      const fresh = path.join(dir, 'new.docx');
      await guardian.guardedWrite(
        'create',
        fresh,
        async (tmp) => {
          fs.writeFileSync(tmp, 'new');
        },
        { history: { root: historyRoot, sessionId: 's2', label: '新建' } }
      );
      const freshEntries = listDocHistory(fresh, { historyRoot });
      expect(freshEntries).toHaveLength(1);
      expect(freshEntries[0]).toMatchObject({
        version: 0,
        label: '新建',
        restorable: false,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
