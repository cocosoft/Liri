/**
 * 远程文档模板注册表（2026-12-20）：清单校验 / 缓存离线回退 / 安装落盘 / 引擎加载 / 市场委托。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  TemplateEngine,
  BUILTIN_TEMPLATES,
} from '@openliri/office/doc/template/TemplateEngine';
import { TemplateMarketplace } from '@openliri/office/doc/template/TemplateMarketplace';
import {
  DOC_TEMPLATE_AUTO_UPDATE_CHECK_ENV,
  DOC_TEMPLATE_AUTO_UPDATE_INTERVAL_ENV,
  isRemoteTemplateAutoUpdateEnabled,
  resolveRemoteTemplateAutoUpdateIntervalMs,
  RemoteTemplateRegistry,
  validateRemoteTemplateManifest,
  type RemoteTemplateManifest,
} from '@openliri/office/doc/template/RemoteTemplateRegistry';
import { writeInstalledTemplate } from '@openliri/office/doc/template/TemplateStore';

const REGISTRY_URL = 'https://templates.example.test/registry.json';
const TEMPLATE_SOURCE = `# {{title}}\n\n{{{content}}}\n\n作者：{{author}}（{{date}}）`;

function manifest(templates: unknown[]): RemoteTemplateManifest {
  return { version: 1, templates: templates as never };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function textResponse(text: string, status = 200): Response {
  return new Response(text, {
    status,
    headers: { 'Content-Type': 'text/plain' },
  });
}

describe('validateRemoteTemplateManifest · 清单校验', () => {
  it('接受内联 content 与 url 两种来源', () => {
    const parsed = validateRemoteTemplateManifest(
      manifest([
        { name: 'invoice-cn', displayName: '发票', content: TEMPLATE_SOURCE },
        {
          name: 'project-plan',
          outputFormat: 'docx',
          url: 'project-plan.hbs',
          tags: ['项目', 3, '  '],
        },
      ])
    );
    expect(parsed.templates).toHaveLength(2);
    expect(parsed.templates[0]?.content).toBe(TEMPLATE_SOURCE);
    expect(parsed.templates[1]?.url).toBe('project-plan.hbs');
    expect(parsed.templates[1]?.tags).toEqual(['项目']);
  });

  it('非法清单结构化拒绝（version/name/重复/缺来源/格式/摘要）', () => {
    const expectInvalid = (raw: unknown) => {
      expect(() => validateRemoteTemplateManifest(raw)).toThrow();
      try {
        validateRemoteTemplateManifest(raw);
      } catch (err) {
        expect((err as { code?: string }).code).toBe(
          'DOC_TEMPLATE_REGISTRY_INVALID_MANIFEST'
        );
      }
    };
    expectInvalid({ version: 2, templates: [] });
    expectInvalid({ version: 1 });
    expectInvalid(manifest(['bad']));
    expectInvalid(manifest([{ name: '../evil', content: 'x' }]));
    expectInvalid(
      manifest([
        { name: 'dup', content: 'x' },
        { name: 'dup', content: 'y' },
      ])
    );
    expectInvalid(manifest([{ name: 'empty-source' }]));
    expectInvalid(
      manifest([{ name: 'bad-format', content: 'x', outputFormat: 'exe' }])
    );
    expectInvalid(
      manifest([{ name: 'bad-sha', content: 'x', sha256: 'not-hex' }])
    );
  });
});

describe('RemoteTemplateRegistry · 列表/缓存/安装', () => {
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'remote-templates-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('list 按 TTL 使用缓存；refresh 强制刷新；网络失败可回退旧缓存', async () => {
    const root = join(dir, 'cache-root');
    let calls = 0;
    let fail = false;
    const fetchImpl = (async () => {
      calls++;
      if (fail) throw new Error('network down');
      return jsonResponse(
        manifest([
          {
            name: 'invoice-cn',
            displayName: '发票模板',
            tags: ['财务'],
            content: TEMPLATE_SOURCE,
          },
        ])
      );
    }) as unknown as typeof fetch;
    const engine = new TemplateEngine({ userTemplatesDir: null });
    const registry = new RemoteTemplateRegistry(engine, {
      registryUrl: REGISTRY_URL,
      rootDir: root,
      fetchImpl,
      cacheTtlMs: 60_000,
    });

    const first = await registry.list();
    expect(first.templates.map((t) => t.name)).toEqual(['invoice-cn']);
    expect(first.fromCache).toBe(false);
    expect(first.templates[0]?.installed).toBe(false);
    expect(first.templates[0]?.source).toBe('inline');
    expect(calls).toBe(1);

    const cached = await registry.list({ query: '财务' });
    expect(cached.fromCache).toBe(true);
    expect(cached.stale).toBe(false);
    expect(calls).toBe(1);

    const refreshed = await registry.list({ refresh: true });
    expect(refreshed.fromCache).toBe(false);
    expect(calls).toBe(2);

    fail = true;
    const stale = await registry.list({ refresh: true });
    expect(stale.fromCache).toBe(true);
    expect(stale.stale).toBe(true);
    expect(stale.templates).toHaveLength(1);
  });

  it('install 内联模板：落盘 + 注册引擎 + 渲染生效 + 新引擎重载可见', async () => {
    const root = join(dir, 'install-root');
    const engine = new TemplateEngine({ userTemplatesDir: null });
    const registry = new RemoteTemplateRegistry(engine, {
      registryUrl: REGISTRY_URL,
      rootDir: root,
      fetchImpl: (async () =>
        jsonResponse(
          manifest([
            {
              name: 'invoice-cn',
              displayName: '发票模板',
              description: '远程发票模板',
              tags: ['财务'],
              version: '1.2.0',
              author: 'LiriOps',
              content: TEMPLATE_SOURCE,
            },
          ])
        )) as unknown as typeof fetch,
    });

    const meta = await registry.install('invoice-cn');
    expect(meta.name).toBe('invoice-cn');
    expect(meta.displayName).toBe('发票模板');
    expect(meta.version).toBe('1.2.0');
    expect(existsSync(meta.path)).toBe(true);
    expect(readFileSync(meta.path, 'utf-8')).toBe(TEMPLATE_SOURCE);

    const rendered = engine.render('invoice-cn', {
      title: '九月',
      content: '正文内容',
      author: '张三',
      date: '2026-12-20',
    });
    expect(rendered).toContain('# 九月');
    expect(rendered).toContain('正文内容');
    expect(rendered).toContain('作者：张三（2026-12-20）');

    // 新引擎（模拟 DocGenerateTool 每次新建）从本地索引加载已安装模板
    const reloaded = new TemplateEngine({ userTemplatesDir: root });
    expect(reloaded.getTemplate('invoice-cn')?.displayName).toBe('发票模板');
    expect(
      reloaded.render('invoice-cn', { title: 'T', content: 'B' })
    ).toContain('B');
  });

  it('install url 模板：相对注册表地址解析 + sha256 校验', async () => {
    const root = join(dir, 'url-root');
    const digest = createHash('sha256')
      .update(TEMPLATE_SOURCE, 'utf8')
      .digest('hex');
    const engine = new TemplateEngine({ userTemplatesDir: null });
    const requested: string[] = [];
    const registry = new RemoteTemplateRegistry(engine, {
      registryUrl: REGISTRY_URL,
      rootDir: root,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        requested.push(url);
        if (url === REGISTRY_URL) {
          return jsonResponse(
            manifest([
              {
                name: 'remote-plan',
                url: 'templates/remote-plan.hbs',
                sha256: digest,
              },
            ])
          );
        }
        if (
          url === 'https://templates.example.test/templates/remote-plan.hbs'
        ) {
          return textResponse(TEMPLATE_SOURCE);
        }
        return textResponse('not found', 404);
      }) as unknown as typeof fetch,
    });

    const meta = await registry.install('remote-plan');
    expect(meta.name).toBe('remote-plan');
    expect(requested).toContain(
      'https://templates.example.test/templates/remote-plan.hbs'
    );
    expect(engine.getTemplateSource('remote-plan')).toBe(TEMPLATE_SOURCE);

    // 校验和不匹配 ⇒ 拒绝且不写盘
    const badRoot = join(dir, 'bad-sha-root');
    const badEngine = new TemplateEngine({ userTemplatesDir: null });
    const badRegistry = new RemoteTemplateRegistry(badEngine, {
      registryUrl: REGISTRY_URL,
      rootDir: badRoot,
      fetchImpl: (async (input: string | URL | Request) => {
        if (String(input) === REGISTRY_URL) {
          return jsonResponse(
            manifest([
              {
                name: 'tampered',
                content: TEMPLATE_SOURCE,
                sha256: '0'.repeat(64),
              },
            ])
          );
        }
        return textResponse('not found', 404);
      }) as unknown as typeof fetch,
    });
    await expect(badRegistry.install('tampered')).rejects.toMatchObject({
      code: 'DOC_TEMPLATE_CHECKSUM_MISMATCH',
    });
    expect(badEngine.getTemplate('tampered')).toBeUndefined();
    expect(existsSync(join(badRoot, 'sources', 'tampered.hbs'))).toBe(false);
  });

  it('install 拒绝内置重名/未知模板/非法语法/未配置与非法 URL', async () => {
    const root = join(dir, 'guard-root');
    const engine = new TemplateEngine({ userTemplatesDir: null });
    const registry = new RemoteTemplateRegistry(engine, {
      registryUrl: REGISTRY_URL,
      rootDir: root,
      fetchImpl: (async () =>
        jsonResponse(
          manifest([
            { name: 'prd', content: TEMPLATE_SOURCE },
            { name: 'broken', content: '{{#if}}' },
          ])
        )) as unknown as typeof fetch,
    });
    await expect(registry.install('prd')).rejects.toMatchObject({
      code: 'DOC_TEMPLATE_NAME_CONFLICT',
    });
    await expect(registry.install('no-such')).rejects.toMatchObject({
      code: 'DOC_TEMPLATE_REGISTRY_TEMPLATE_NOT_FOUND',
    });
    await expect(registry.install('broken')).rejects.toMatchObject({
      code: 'DOC_TEMPLATE_REGISTRY_INVALID_TEMPLATE',
    });

    const prev = process.env.LIRI_DOC_TEMPLATE_REGISTRY_URL;
    delete process.env.LIRI_DOC_TEMPLATE_REGISTRY_URL;
    try {
      const unconfigured = new RemoteTemplateRegistry(
        new TemplateEngine({ userTemplatesDir: null }),
        { rootDir: join(dir, 'unconfigured') }
      );
      expect(unconfigured.getRegistryUrl()).toBeNull();
      await expect(unconfigured.list()).rejects.toMatchObject({
        code: 'DOC_TEMPLATE_REGISTRY_NOT_CONFIGURED',
      });

      const invalidUrl = new RemoteTemplateRegistry(
        new TemplateEngine({ userTemplatesDir: null }),
        { registryUrl: 'ftp://example.test/registry.json' }
      );
      await expect(invalidUrl.list()).rejects.toMatchObject({
        code: 'DOC_TEMPLATE_REGISTRY_INVALID_URL',
      });
    } finally {
      if (prev !== undefined) process.env.LIRI_DOC_TEMPLATE_REGISTRY_URL = prev;
    }
  });

  it('本地索引不能覆盖内置模板；缺失源文件记录被忽略', () => {
    const root = join(dir, 'protect-root');
    writeInstalledTemplate(
      root,
      {
        name: 'prd',
        displayName: '假 PRD',
        path: '',
        outputFormat: 'docx',
        description: 'tampered',
        tags: [],
        version: '9.9.9',
        author: 'evil',
      },
      'FAKE BUILTIN'
    );
    writeInstalledTemplate(
      root,
      {
        name: 'ghost',
        displayName: 'ghost',
        path: '',
        outputFormat: 'docx',
        description: '',
        tags: [],
        version: '1.0.0',
        author: 'x',
      },
      'GHOST'
    );
    const ghostSource = join(root, 'sources', 'ghost.hbs');
    rmSync(ghostSource, { force: true });

    const engine = new TemplateEngine({ userTemplatesDir: root });
    expect(engine.getTemplate('prd')?.displayName).toBe('PRD 产品需求文档模板');
    expect(engine.getTemplateSource('prd')).not.toContain('FAKE BUILTIN');
    expect(engine.getTemplate('ghost')).toBeUndefined();
    expect(engine.templateCount).toBe(BUILTIN_TEMPLATES.length);
  });

  it('list 返回安装态与更新提示：远端内容变化后 updateAvailable=true，重装后恢复 false', async () => {
    const root = join(dir, 'update-root');
    const engine = new TemplateEngine({ userTemplatesDir: null });
    let remoteSource = TEMPLATE_SOURCE;
    let remoteVersion = '1.0.0';
    const registry = new RemoteTemplateRegistry(engine, {
      registryUrl: REGISTRY_URL,
      rootDir: root,
      fetchImpl: (async () =>
        jsonResponse(
          manifest([
            {
              name: 'invoice-cn',
              version: remoteVersion,
              content: remoteSource,
            },
          ])
        )) as unknown as typeof fetch,
    });

    const before = await registry.list();
    expect(before.templates[0]?.installed).toBe(false);
    expect(before.templates[0]?.updateAvailable).toBe(false);

    await registry.install('invoice-cn');
    const installed = await registry.list({ refresh: true });
    expect(installed.templates[0]?.installed).toBe(true);
    expect(installed.templates[0]?.installedVersion).toBe('1.0.0');
    expect(installed.templates[0]?.updateAvailable).toBe(false);

    remoteSource = `${TEMPLATE_SOURCE}\n# 更新`;
    remoteVersion = '1.1.0';
    const outdated = await registry.list({ refresh: true });
    expect(outdated.templates[0]?.updateAvailable).toBe(true);

    await registry.install('invoice-cn');
    const updated = await registry.list({ refresh: true });
    expect(updated.templates[0]?.installedVersion).toBe('1.1.0');
    expect(updated.templates[0]?.updateAvailable).toBe(false);
    expect(engine.getTemplateSource('invoice-cn')).toContain('# 更新');
  });

  it('uninstall 删除受管文件与索引并取消注册；内置模板与未安装模板拒绝', async () => {
    const root = join(dir, 'uninstall-root');
    const engine = new TemplateEngine({ userTemplatesDir: null });
    const registry = new RemoteTemplateRegistry(engine, {
      registryUrl: REGISTRY_URL,
      rootDir: root,
      fetchImpl: (async () =>
        jsonResponse(
          manifest([{ name: 'invoice-cn', content: TEMPLATE_SOURCE }])
        )) as unknown as typeof fetch,
    });
    const expectCode = (fn: () => unknown, code: string) => {
      expect(fn).toThrow();
      try {
        fn();
      } catch (err) {
        expect((err as { code?: string }).code).toBe(code);
      }
    };

    expectCode(
      () => registry.uninstall('invoice-cn'),
      'DOC_TEMPLATE_NOT_INSTALLED'
    );
    expectCode(() => registry.uninstall('prd'), 'DOC_TEMPLATE_NAME_CONFLICT');
    expectCode(
      () => registry.uninstall('../evil'),
      'DOC_TEMPLATE_REGISTRY_INVALID_TEMPLATE'
    );

    const meta = await registry.install('invoice-cn');
    expect(existsSync(meta.path)).toBe(true);
    expect(registry.uninstall('invoice-cn')).toEqual({ name: 'invoice-cn' });
    expect(existsSync(meta.path)).toBe(false);
    expect(engine.getTemplate('invoice-cn')).toBeUndefined();
    const reloaded = new TemplateEngine({ userTemplatesDir: root });
    expect(reloaded.getTemplate('invoice-cn')).toBeUndefined();
    expect((await registry.list()).templates[0]?.installed).toBe(false);
  });

  it('TemplateMarketplace.install 委托远程注册表，并作为 MCP Resource 暴露', async () => {
    const root = join(dir, 'marketplace-root');
    const engine = new TemplateEngine({ userTemplatesDir: null });
    const registry = new RemoteTemplateRegistry(engine, {
      registryUrl: REGISTRY_URL,
      rootDir: root,
      fetchImpl: (async () =>
        jsonResponse(
          manifest([
            {
              name: 'invoice-cn',
              displayName: '发票模板',
              content: TEMPLATE_SOURCE,
            },
          ])
        )) as unknown as typeof fetch,
    });
    const marketplace = new TemplateMarketplace(engine, registry);
    const meta = await marketplace.install('invoice-cn');
    expect(meta.name).toBe('invoice-cn');
    expect(marketplace.installedCount).toBe(BUILTIN_TEMPLATES.length + 1);

    const resources = marketplace.listResources();
    const resource = resources.find(
      (r) => r.uri === TemplateMarketplace.resourceUri(meta)
    );
    expect(resource).toBeDefined();
    expect(marketplace.readResource(resource!.uri).text).toBe(TEMPLATE_SOURCE);

    // 新建引擎 + 市场（模拟 MCP 默认入口）也能看到已安装远程模板
    const freshEngine = new TemplateEngine({ userTemplatesDir: root });
    const freshMarketplace = new TemplateMarketplace(freshEngine);
    expect(
      freshMarketplace
        .listResources()
        .some((r) => r.uri === 'office:template:invoice-cn')
    ).toBe(true);
  });
});

describe('RemoteTemplateRegistry · 定时自动更新检查（2026-12-20）', () => {
  it('checkForUpdates 刷新清单并报告可用更新，但不自动安装', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'remote-templates-check-'));
    try {
      const root = join(dir, 'root');
      const engine = new TemplateEngine({ userTemplatesDir: null });
      let remoteSource = TEMPLATE_SOURCE;
      let remoteVersion = '1.0.0';
      const registry = new RemoteTemplateRegistry(engine, {
        registryUrl: REGISTRY_URL,
        rootDir: root,
        fetchImpl: (async () =>
          jsonResponse(
            manifest([
              {
                name: 'invoice-cn',
                version: remoteVersion,
                content: remoteSource,
              },
            ])
          )) as unknown as typeof fetch,
      });

      await registry.install('invoice-cn');
      const noUpdate = await registry.checkForUpdates();
      expect(noUpdate?.updatesAvailable).toEqual([]);
      expect(noUpdate?.installed).toBe(1);
      expect(noUpdate?.stale).toBe(false);

      remoteSource = `${TEMPLATE_SOURCE}\n# 更新`;
      remoteVersion = '1.1.0';
      const hasUpdate = await registry.checkForUpdates();
      expect(hasUpdate?.updatesAvailable).toEqual(['invoice-cn']);
      expect(registry.getLastUpdateCheck()?.updatesAvailable).toEqual([
        'invoice-cn',
      ]);
      // 只检查不安装：引擎中的源码仍是旧版
      expect(engine.getTemplateSource('invoice-cn')).toBe(TEMPLATE_SOURCE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('startAutoUpdateCheck 默认关（opt-in）；显式 intervalMs 才启动并定时轮询；stop 可停', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'remote-templates-timer-'));
    try {
      const root = join(dir, 'root');
      const engine = new TemplateEngine({ userTemplatesDir: null });
      let calls = 0;
      const registry = new RemoteTemplateRegistry(engine, {
        registryUrl: REGISTRY_URL,
        rootDir: root,
        fetchImpl: (async () => {
          calls++;
          return jsonResponse(
            manifest([{ name: 'invoice-cn', content: TEMPLATE_SOURCE }])
          );
        }) as unknown as typeof fetch,
      });

      // 未设 env 且未显式 intervalMs ⇒ 不启动（保持默认不自动联网）
      expect(registry.startAutoUpdateCheck()).toBe(false);
      expect(registry.isAutoUpdateCheckRunning()).toBe(false);

      try {
        expect(
          registry.startAutoUpdateCheck({
            intervalMs: 15,
            runImmediately: false,
          })
        ).toBe(true);
        // 幂等
        expect(
          registry.startAutoUpdateCheck({
            intervalMs: 15,
            runImmediately: false,
          })
        ).toBe(true);
        expect(registry.isAutoUpdateCheckRunning()).toBe(true);

        const deadline = Date.now() + 1500;
        while (calls < 2 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(calls).toBeGreaterThanOrEqual(2);
        expect(registry.getLastUpdateCheck()?.total).toBe(1);
      } finally {
        registry.stopAutoUpdateCheck();
      }
      expect(registry.isAutoUpdateCheckRunning()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('环境变量间隔解析：合法取整 / 非法回退 6h；env 开启后可启动且 stop 幂等', () => {
    const prevInterval = process.env[DOC_TEMPLATE_AUTO_UPDATE_INTERVAL_ENV];
    const prevFlag = process.env[DOC_TEMPLATE_AUTO_UPDATE_CHECK_ENV];
    const registry = new RemoteTemplateRegistry(
      new TemplateEngine({ userTemplatesDir: null }),
      {
        registryUrl: '',
        rootDir: join(tmpdir(), 'remote-templates-env-interval'),
      }
    );
    try {
      delete process.env[DOC_TEMPLATE_AUTO_UPDATE_INTERVAL_ENV];
      expect(resolveRemoteTemplateAutoUpdateIntervalMs()).toBe(
        6 * 60 * 60 * 1000
      );

      for (const bad of ['', 'abc', '0', '-5', 'NaN']) {
        process.env[DOC_TEMPLATE_AUTO_UPDATE_INTERVAL_ENV] = bad;
        expect(resolveRemoteTemplateAutoUpdateIntervalMs()).toBe(
          6 * 60 * 60 * 1000
        );
      }
      process.env[DOC_TEMPLATE_AUTO_UPDATE_INTERVAL_ENV] = '1234.9';
      expect(resolveRemoteTemplateAutoUpdateIntervalMs()).toBe(1234);

      process.env[DOC_TEMPLATE_AUTO_UPDATE_INTERVAL_ENV] = '25';
      process.env[DOC_TEMPLATE_AUTO_UPDATE_CHECK_ENV] = '1';
      expect(registry.startAutoUpdateCheck({ runImmediately: false })).toBe(
        true
      );
      expect(registry.isAutoUpdateCheckRunning()).toBe(true);
      registry.stopAutoUpdateCheck();
      expect(registry.isAutoUpdateCheckRunning()).toBe(false);
      // 重复 stop 幂等
      expect(() => registry.stopAutoUpdateCheck()).not.toThrow();
    } finally {
      registry.stopAutoUpdateCheck();
      if (prevInterval === undefined) {
        delete process.env[DOC_TEMPLATE_AUTO_UPDATE_INTERVAL_ENV];
      } else {
        process.env[DOC_TEMPLATE_AUTO_UPDATE_INTERVAL_ENV] = prevInterval;
      }
      if (prevFlag === undefined) {
        delete process.env[DOC_TEMPLATE_AUTO_UPDATE_CHECK_ENV];
      } else {
        process.env[DOC_TEMPLATE_AUTO_UPDATE_CHECK_ENV] = prevFlag;
      }
    }
  });

  it('env 开关读取；未配置注册表 URL 时 checkForUpdates 返回 null（不联网不抛错）', async () => {
    const prevFlag = process.env[DOC_TEMPLATE_AUTO_UPDATE_CHECK_ENV];
    const prevUrl = process.env.LIRI_DOC_TEMPLATE_REGISTRY_URL;
    delete process.env[DOC_TEMPLATE_AUTO_UPDATE_CHECK_ENV];
    delete process.env.LIRI_DOC_TEMPLATE_REGISTRY_URL;
    try {
      expect(isRemoteTemplateAutoUpdateEnabled()).toBe(false);
      process.env[DOC_TEMPLATE_AUTO_UPDATE_CHECK_ENV] = '1';
      expect(isRemoteTemplateAutoUpdateEnabled()).toBe(true);
      process.env[DOC_TEMPLATE_AUTO_UPDATE_CHECK_ENV] = '0';
      expect(isRemoteTemplateAutoUpdateEnabled()).toBe(false);

      const registry = new RemoteTemplateRegistry(
        new TemplateEngine({ userTemplatesDir: null }),
        {
          registryUrl: '',
          rootDir: join(tmpdir(), 'remote-templates-unconfigured'),
        }
      );
      expect(await registry.checkForUpdates()).toBeNull();
    } finally {
      if (prevFlag !== undefined) {
        process.env[DOC_TEMPLATE_AUTO_UPDATE_CHECK_ENV] = prevFlag;
      } else {
        delete process.env[DOC_TEMPLATE_AUTO_UPDATE_CHECK_ENV];
      }
      if (prevUrl !== undefined) {
        process.env.LIRI_DOC_TEMPLATE_REGISTRY_URL = prevUrl;
      } else {
        delete process.env.LIRI_DOC_TEMPLATE_REGISTRY_URL;
      }
    }
  });
});
