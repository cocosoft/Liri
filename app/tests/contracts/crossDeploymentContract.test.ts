/**
 * HD-P0-3 —— **跨部署单元契约常量**（硬编码统一治理方案 §4.2 B1/B2 / §7.2）。
 *
 * **为什么是"契约测试"而不是"合成一处"**：后端（`app/`）、前端（`client/`）与 Tauri 外壳是
 * **不同部署单元**，物理上无法共享同一个模块 ⇒ 治理方式只能是
 * **①契约集中 + ②同值测试比对两侧取值**（改任一侧即变红，消除"人工同步"）。
 *
 * 本文件钉两类事实源：
 * - **B1 默认后端端口**：后端**真源** `core/ports.ts` 的 `DEFAULT_HTTP_PORT`
 *   ⟷ 前端 TS 常量 / 构建配置（vite proxy·playwright webServer）/ Tauri Rust 常量与内联字面量 /
 *   后端 `.env.example` 示例值；
 * - **B2 日限额 SSE 事件名**：后端导出的 `DAILY_BUDGET_SSE_EVENT`
 *   ⟷ 前端组件常量（并断言前端**仅一处**定义）。
 *
 * **不纳入（如实）**：仓库根的**开发期一次性调试脚本**（非任何部署单元的契约）；
 * 端口变更时它们会自然失效，属开发期工具，不纳入门禁以免制造噪音。
 */
import { describe, it, expect } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { DEFAULT_HTTP_PORT } from '@openliri/kernel/ports';
import { DAILY_BUDGET_SSE_EVENT } from '../../src/infrastructure/http/handlers/daily-budget-handlers';
// B4：分类键集真源（服务端 taxonomy；客户端不得再枚举一份）
import { CATEGORY_ORDER } from '../../src/ai/services/CapabilityService';

/** 仓库根（`app/tests/contracts/` → 上三级） */
const ROOT = join(import.meta.dir, '..', '..', '..');
const CLIENT_SRC = join(ROOT, 'client', 'src');

/**
 * ⚠️ **为什么用"原文匹配"而不是先剥注释**（实测踩中的坑）：朴素的 `//` 剥离会把
 * `http://127.0.0.1:18990` 里的 `//` 当成注释起点 ⇒ 端口被"剥掉"，反而导致**假红**。
 * 因此 ② 类"包含性"断言直接读**原文**；tightness 由 ③ 的**捕获断言**（`= (\d+)` 恰好相等）保证。
 */
function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf-8');
}

/**
 * 读取前端 locale 文案源码。
 *
 * H-1（2026-10-18）把 `client/src/i18n/locales/<locale>.ts` 拆成
 * `locales/<locale>/*.ts` 分片（base/settings/knowledge/workspace/misc）。
 * 本契约测试用的是「原文正则解析」⇒ 这里按**同一逻辑视图**拼接分片：
 * 单文件存在则读单文件（兼容旧形态），否则递归拼接目录下全部 `.ts`。
 */
function readLocaleSource(locale: 'zh' | 'en'): string {
  const single = join(ROOT, 'client', 'src', 'i18n', 'locales', `${locale}.ts`);
  if (existsSync(single)) return readFileSync(single, 'utf-8');
  const dir = join(ROOT, 'client', 'src', 'i18n', 'locales', locale);
  const files: string[] = [];
  collectTsFiles(dir, files);
  return files
    .sort()
    .map((file) => readFileSync(file, 'utf-8'))
    .join('\n');
}

function relToRoot(abs: string): string {
  return relative(ROOT, abs).split('\\').join('/');
}

function collectTsFiles(dir: string, out: string[]): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (e.name === 'node_modules') continue;
      collectTsFiles(join(dir, e.name), out);
    } else if (/\.(ts|tsx)$/.test(e.name)) {
      out.push(join(dir, e.name));
    }
  }
}

describe('HD-P0-3 · B1 默认后端端口（跨部署单元同值契约）', () => {
  it('① 后端真源取值（改这里 ⇒ 下面各点会连带变红）', () => {
    expect(DEFAULT_HTTP_PORT).toBe(18990);
  });

  it('② 各定义点与真源**同值**（前端 TS / 构建配置 / Tauri Rust / 后端示例 env）', () => {
    const port = String(DEFAULT_HTTP_PORT);
    const points: Array<{ label: string; rel: string }> = [
      { label: '前端 TS 常量', rel: 'client/src/services/backendUrl.ts' },
      { label: 'vite proxy 兜底', rel: 'client/vite.config.ts' },
      {
        label: 'playwright webServer 兜底',
        rel: 'client/playwright.config.ts',
      },
      {
        label: 'Tauri 默认端口常量',
        rel: 'client/src-tauri/src/commands/app_config.rs',
      },
      {
        label: 'Tauri chat 内联字面量',
        rel: 'client/src-tauri/src/commands/chat.rs',
      },
      {
        label: 'Tauri backend_ctrl 内联字面量',
        rel: 'client/src-tauri/src/commands/backend_ctrl.rs',
      },
      { label: '后端示例 env', rel: 'app/.env.example' },
    ];
    const mismatches: string[] = [];
    for (const { label, rel } of points) {
      if (!read(rel).includes(port)) {
        mismatches.push(`${label}（${rel}）未包含真源端口 ${port}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('③ 命名/赋值点：取值**恰好**等于真源（不是"含某个 4-5 位数"）', () => {
    const port = String(DEFAULT_HTTP_PORT);
    const captured: Array<{ label: string; got: string | undefined }> = [
      {
        label: '前端 DEFAULT_BACKEND_PORT',
        got: read('client/src/services/backendUrl.ts').match(
          /DEFAULT_BACKEND_PORT\s*=\s*(\d+)/
        )?.[1],
      },
      {
        label: 'Tauri DEFAULT_HTTP_PORT',
        got: read('client/src-tauri/src/commands/app_config.rs').match(
          /DEFAULT_HTTP_PORT:\s*u16\s*=\s*(\d+)/
        )?.[1],
      },
      {
        label: '.env.example LIRI_HTTP_PORT',
        got: read('app/.env.example').match(
          /^LIRI_HTTP_PORT\s*=\s*(\d+)/m
        )?.[1],
      },
    ];
    const mismatches = captured
      .filter(({ got }) => got !== port)
      .map(({ label, got }) => `${label}: 取到 ${String(got)} ≠ 真源 ${port}`);
    expect(mismatches).toEqual([]);
  });
});

describe('HD-P0-3 · B2 日限额 SSE 事件名（跨部署单元同值契约）', () => {
  it('① 前端组件常量 === 后端导出常量', () => {
    // 前端为独立部署单元 ⇒ 用"同值断言"钉住（若将来把该常量集中到前端共享文件，
    // 改本行断言的读取目标即可，语义不变）。
    const captured = read(
      'client/src/components/usage/DailyBudgetPanel.tsx'
    ).match(/DAILY_BUDGET_SSE_EVENT\s*=\s*"([^"]+)"/)?.[1];
    expect(captured).toBe(DAILY_BUDGET_SSE_EVENT);
  });

  it('② 前端**仅一处**定义该事件名（订阅端应引用同一常量，勿再内联）', () => {
    const files: string[] = [];
    collectTsFiles(CLIENT_SRC, files);
    const defining = files
      .filter(
        (abs) => !abs.includes('__tests__') && !/\.test\.(ts|tsx)$/.test(abs)
      )
      .filter((abs) => {
        const code = readFileSync(abs, 'utf-8');
        return (
          code.includes(`"${DAILY_BUDGET_SSE_EVENT}"`) ||
          code.includes(`'${DAILY_BUDGET_SSE_EVENT}'`)
        );
      })
      .map(relToRoot);
    expect(defining).toEqual([
      'client/src/components/usage/DailyBudgetPanel.tsx',
    ]);
  });
});

/**
 * **B4 日预算错误码**：后端抛点 `preSendContextProtection.ts` 的
 * `AppError('DAILY_BUDGET_EXCEEDED')` ⟷ 前端**收口一处** `client/src/error/errorCodes.ts`。
 * 消费方（`DailyLimitNotice` 的分流判据 / `chatService` 的类型联合）均应**引用**该常量、
 * 不再内联字面量 ⇒ ② 断言前端仅一处定义。
 */
describe('HD-P0-3 · B4 日预算错误码（跨部署单元同值契约）', () => {
  it('① 前端常量取值 === 后端抛点取值（改任一侧即变红）', () => {
    const captured = read('client/src/error/errorCodes.ts').match(
      /DAILY_BUDGET_EXCEEDED\s*=\s*['"]([^'"]+)['"]/
    )?.[1];
    // 真源取值（改这一行 ⇒ ② 会连带变红）
    expect(captured).toBe('DAILY_BUDGET_EXCEEDED');
    expect(
      read('app/src/chat/orchestrator/preSendContextProtection.ts')
    ).toContain(`'${captured}'`);
  });

  it('② 前端**仅一处**定义该错误码（消费方引用常量，勿再内联）', () => {
    const files: string[] = [];
    collectTsFiles(CLIENT_SRC, files);
    const defining = files
      .filter(
        (abs) => !abs.includes('__tests__') && !/\.test\.(ts|tsx)$/.test(abs)
      )
      .filter((abs) => {
        const code = readFileSync(abs, 'utf-8');
        return (
          code.includes(`"${'DAILY_BUDGET_EXCEEDED'}"`) ||
          code.includes(`'${'DAILY_BUDGET_EXCEEDED'}'`)
        );
      })
      .map(relToRoot);
    expect(defining).toEqual(['client/src/error/errorCodes.ts']);
  });
});

/**
 * **B3 模型能力标签集**：前端键集（`client/src/constants/capabilities.ts`，单一事实源）
 * 必须 **⊆ 后端规范集合**（`app/src/ai/config/capabilities.default.yaml` 的 `capabilities[].key`）。
 * 判据是 **⊆**（前端是 UI 退化清单，有意不追平后端 28 键）—— 防"前端写了后端不存在的能力键"。
 */
describe('HD-P0-3 · B3 模型能力标签集（跨部署单元同值契约）', () => {
  function backendCapabilityKeys(): Set<string> {
    const yaml = read('app/src/ai/config/capabilities.default.yaml');
    const keys = new Set<string>();
    // 仅取 `capabilities:` 段内的 `key:`（`categories:` / `taskMappings:` 段的键名不同）
    for (const m of yaml.matchAll(/^\s{2}- key:\s*([A-Za-z_]+)\s*$/gm)) {
      keys.add(m[1] as string);
    }
    return keys;
  }

  function frontCapabilityKeys(): string[] {
    const src = read('client/src/constants/capabilities.ts');
    const body = src.match(
      /export const CAPABILITY = \{([\s\S]*?)\} as const/
    )?.[1];
    if (!body) return [];
    return [...body.matchAll(/^\s*\w+:\s*['"]([^'"]+)['"]/gm)].map(
      (m) => m[1] as string
    );
  }

  it('① 前端键集非空，且**每个**键都在后端规范集合内（⊆）', () => {
    const backend = backendCapabilityKeys();
    const front = frontCapabilityKeys();
    expect(backend.size).toBeGreaterThan(20); // 后端规范集合的规模哨兵
    expect(front.length).toBeGreaterThan(0);
    const unknown = front.filter((k) => !backend.has(k));
    expect(
      unknown,
      '前端存在后端规范集合里没有的能力键（会在后端静默失效）'
    ).toEqual([]);
  });

  it('② 前端**仅一处**定义能力键（消费方引用 `CAPABILITY`，勿再内联）', () => {
    // 键集**从模块自身派生**（自维护：新增键即自动纳入扫描）
    const keys = frontCapabilityKeys();
    expect(keys.length).toBeGreaterThan(0);
    const re = new RegExp(`key:\\s*["'](${keys.join('|')})["']`);
    const files: string[] = [];
    collectTsFiles(CLIENT_SRC, files);
    const defining = files
      .filter(
        (abs) =>
          !abs.includes('__tests__') &&
          !/\.test\.(ts|tsx)$/.test(abs) &&
          !abs.endsWith('constants/capabilities.ts')
      )
      .filter((abs) => re.test(readFileSync(abs, 'utf-8')))
      .map(relToRoot);
    expect(defining).toEqual([]);
  });
});

/**
 * HD-P0-3 · B4 —— **能力/分类标签**跨部署单元契约
 * （台账 `CAPS-CATEGORY-LABEL-SINGLE-SOURCE`、`CAPS-CAPABILITY-LABEL-CONVENTION`）。
 *
 * 事实链（收敛后的**单一来源**与**单一命名约定**）：
 *   服务端 `labelKey = capability.<x>`（能力：来自 `capabilities.default.yaml`，播种进 DB `label_key` 列；
 *     分类：由 `refreshCache()` 运行时生成 `capability.category.<key>`）
 *     → 客户端 `capabilityService.get*DisplayName(..., t)` 只做 `t(labelKey)`（描述拼 `${labelKey}Desc`）
 *     → `client/src/i18n/locales/{zh,en}.ts` 的**顶层** `capability` 块
 *
 * 断言链上**唯一允许**的跨端同步点（改任一侧即变红，消除「人工同步」）：
 *   ① **命名约定**：服务端生成的分类 labelKey 模板必须为 `capability.category.<key>`
 *      —— 2026-10-16 前的能力 labelKey 是 `capability.<x>`，而 locale 把标签放在 `model.capability.*`
 *      下 ⇒ `t()` 恒 miss ⇒ 中文界面显示英文 `labelFallback`，且各调用方各自造本地副本。
 *      收敛方向是**对齐 locale 到既有数据命名**（能力标签是播种进 DB 的列 ⇒ 改数据对存量库无效，
 *      改 locale 才对**所有用户立即生效**且零数据迁移）。
 *   ② **键集**：服务端每个分类 / 每个能力（含 `*Desc`）在 zh 与 en 中都有标签键
 *      （漏一个 ⇒ 该标签在 UI 上退到 fallback 或显示原始键）。
 *
 * 并附**防回流**负向锁：客户端不得再出现「分类键集 / 分类标签」的第二份声明，
 * 也不得再内联**能力降级数据**（`labelFallback: "…"` 字面量 —— 那是生产代码里的假数据，CS04）。
 */
describe('HD-P0-3 · B4 能力/分类标签（跨部署单元契约）', () => {
  /**
   * 抽取 locale 中**顶层** `capability` 块内的键（含嵌套 `category` 的键）。
   *
   * 解析方式（缩进定界，**不引入 TS 解析器**）：定位 `  capability: {`（2 空格 = 顶层），
   * 收集其下 4 空格的键；进入 `    category: {` 后收集 6 空格的键；遇 2 空格的 `},` 结束。
   * 抽不到任何键 ⇒ 返回空数组，由调用方的**非空哨兵**报红（防"扫了个空也绿"）。
   */
  function capabilityLabelKeys(localeSrc: string): string[] {
    const lines = localeSrc.split(/\r?\n/);
    const capIdx = lines.findIndex((l) => /^ {2}capability: \{$/.test(l));
    if (capIdx < 0) return [];
    const keys: string[] = [];
    let inCategory = false;
    for (let i = capIdx + 1; i < lines.length; i++) {
      const line = lines[i] as string;
      if (/^ {2}\},?\s*$/.test(line)) break;
      if (/^ {4}category: \{$/.test(line)) {
        inCategory = true;
        continue;
      }
      if (inCategory && /^ {4}\},?\s*$/.test(line)) {
        inCategory = false;
        continue;
      }
      const m = line.match(
        inCategory ? /^ {6}([A-Za-z_]\w*):/ : /^ {4}([A-Za-z_]\w*):/
      );
      if (m) keys.push(m[1] as string);
    }
    return keys;
  }

  /** `capabilities.default.yaml` 的 labelKey 去前缀后的键（能力侧真源） */
  function capabilityKeysFromYaml(): string[] {
    const yaml = read('app/src/ai/config/capabilities.default.yaml');
    const keys = [...yaml.matchAll(/^\s*labelKey:\s*(\S+)\s*$/gm)].map((m) =>
      (m[1] as string).replace(/^capability\./, '')
    );
    return [...new Set(keys)];
  }

  it('① 服务端生成/声明的 labelKey 走同一命名约定 `capability.*`（防前缀漂移）', () => {
    expect(CATEGORY_ORDER.length).toBeGreaterThan(0);
    // 分类：运行时生成的模板
    expect(read('app/src/ai/services/CapabilityService.ts')).toContain(
      'labelKey: `capability.category.${key}`'
    );
    // 能力：播种源里的 labelKey 本就必须是 `capability.<x>`
    const yaml = read('app/src/ai/config/capabilities.default.yaml');
    const bad = [...yaml.matchAll(/^\s*labelKey:\s*(\S+)\s*$/gm)]
      .map((m) => m[1] as string)
      .filter((k) => !k.startsWith('capability.'));
    expect(bad, '能力的 labelKey 必须形如 capability.<x>').toEqual([]);
  });

  it('② 服务端每个分类在 zh / en 中都有标签键（漏 ⇒ UI 显示原始键）', () => {
    for (const locale of ['zh', 'en'] as const) {
      const keys = capabilityLabelKeys(readLocaleSource(locale));
      // 非空哨兵：解析器失效（缩进/块名变了）必须报红，不得静默"0 缺失"
      expect(
        keys.length,
        `${locale} 未解析到顶层 capability 块`
      ).toBeGreaterThan(0);
      const missing = CATEGORY_ORDER.filter((k) => !keys.includes(k));
      expect(missing, `${locale} 缺少分类标签键`).toEqual([]);
    }
  });

  it('③ 服务端每个能力标签（label + Desc）在 zh / en 中都存在（漏 ⇒ 退回英文 fallback）', () => {
    const caps = capabilityKeysFromYaml();
    expect(caps.length, '未从 YAML 解析到能力 labelKey').toBeGreaterThan(0);
    for (const locale of ['zh', 'en'] as const) {
      const keys = capabilityLabelKeys(readLocaleSource(locale));
      const missing = caps
        .flatMap((k) => [k, `${k}Desc`])
        .filter((k) => !keys.includes(k));
      expect(missing, `${locale} 缺少能力标签键`).toEqual([]);
    }
  });

  it('④ 防回流：客户端不再有分类键集 / 分类标签的第二份声明', () => {
    const files: string[] = [];
    collectTsFiles(CLIENT_SRC, files);
    const scan = files
      .filter(
        (abs) => !abs.includes('__tests__') && !/\.test\.(ts|tsx)$/.test(abs)
      )
      // locale 是分类标签的**唯一正主**，其中的中文标签与 `model.capability.category` 键是合法的
      .filter((abs) => !relToRoot(abs).includes('client/src/i18n/locales/'));

    const offenders: string[] = [];
    for (const abs of scan) {
      const rel = relToRoot(abs);
      const lines = readFileSync(abs, 'utf-8').split(/\r?\n/);
      for (const raw of lines) {
        // 只看代码行：注释里出现这些词（如本片留下的说明、`sessionService` 的「工具能力 profile」）
        // 是**合法**的 —— 否则防回流锁会把注释当违规（实测踩中过一次）
        const line = raw.trim();
        if (
          line.startsWith('//') ||
          line.startsWith('*') ||
          line.startsWith('/*')
        )
          continue;
        // i18n 键必为字符串字面量 ⇒ 用引号定界，避免命中注释/类型名
        if (/["'`]common\.capabilityCat/.test(line))
          offenders.push(`${rel}: 又引用了已删除的 common.capabilityCat* 键`);
        if (/(?:核心能力|视觉能力|媒体能力|工具能力|特殊能力)/.test(line))
          offenders.push(`${rel}: 又内联了分类中文标签（应走 i18n）`);
        // 分类**键集/顺序**字面量：连续列出 ≥3 个分类键（如 `["core","vision","media",…]`）
        if (/["']core["']\s*,\s*["']vision["']\s*,\s*["']media["']/.test(line))
          offenders.push(
            `${rel}: 又内联了分类键集/顺序（应取服务端 categories）`
          );
        if (/\benum\s+CapabilityCategory\b/.test(line))
          offenders.push(`${rel}: 又声明了客户端 CapabilityCategory 枚举`);
        // 能力**降级数据**：`labelFallback: "…"` 字面量（类型声明 `labelFallback: string;` 不匹配）
        // —— 数值型字面量即"生产代码里的假数据"（CS04），能力数据只应来自服务端 `/v1/capabilities`
        if (/labelFallback:\s*["'`]/.test(line))
          offenders.push(
            `${rel}: 又内联了能力降级数据（labelFallback 字面量）—— 应让加载失败如实报错`
          );
      }
    }
    expect(offenders).toEqual([]);
  });

  it('⑤ 能力加载失败必须**如实报错**（两组件引用专用键 + 该键 zh/en 都有）', () => {
    // 为什么钉住：删掉伪造降级数据后，若失败分支什么都不显示，会渲染成"没有能力"（静默空白）；
    // 若复用 `capabilityNone`（「暂无可用能力」），则把**后端故障**读成"确实没有能力"。
    const consumers = [
      'client/src/components/common/CapabilitySelector.tsx',
      'client/src/components/modelAdmin/ModelMetaEditor.tsx',
    ];
    for (const rel of consumers) {
      expect(read(rel), `${rel} 未在加载失败时使用专用文案键`).toContain(
        'common.capabilityLoadFailed'
      );
    }
    for (const locale of ['zh', 'en'] as const) {
      const src = readLocaleSource(locale);
      expect(
        /^ {4}capabilityLoadFailed:/m.test(src),
        `${locale} 缺少 common.capabilityLoadFailed 键`
      ).toBe(true);
    }
  });
});

/**
 * **B5 错误分类/严重程度枚举**（P5，`dev_docs/20261212/错误处理统一治理-方案-20261212.md` §4 P5）。
 *
 * 前端保留自己的 `AppError`（D4 裁定：双部署单元物理隔离，并入共享包会引入打包耦合），
 * 但 `ErrorCategory` / `ErrorSeverity` 的**取值必须逐字相等** —— 后端日志/上报里写的
 * `category: 'filesystem'`，前端按 `ErrorCategory.FILESYSTEM` 分流时必须命中同一个词。
 * 现有 `client/src/error/errorCodes.ts` 只保证**错误码**同值，不保证这两套枚举同值 ⇒ 本契约补上。
 *
 * 解析方式：源码文本正则（与本文件 B1/B4 一致，不引入 TS 解析器）—— 两侧都是
 * `KEY = 'value'` 的简单枚举；解析不到任何键即报红（防"扫了个空也绿"）。
 */
describe('HD-P0-3 · B5 错误分类/严重程度枚举（跨部署单元同值契约）', () => {
  /** 从 `export enum <name> { … }` 块里抽 `[键, 取值]`（保留声明顺序） */
  function enumPairs(rel: string, name: string): Array<[string, string]> {
    const src = read(rel);
    const block = src.match(
      new RegExp(`export enum ${name} \\{([\\s\\S]*?)\\}`)
    )?.[1];
    if (!block) return [];
    return [...block.matchAll(/^\s*(\w+)\s*=\s*(['"])([^'"]*)\2\s*,?$/gm)].map(
      (m) => [m[1] as string, m[3] as string] as [string, string]
    );
  }

  const BACKEND = 'packages/kernel/src/core/errors.ts';
  const CLIENT = 'client/src/error/types.ts';

  it('① ErrorCategory 取值逐字相等（改任一侧即变红）', () => {
    const backend = enumPairs(BACKEND, 'ErrorCategory');
    const client = enumPairs(CLIENT, 'ErrorCategory');
    expect(
      backend.length,
      `未从 ${BACKEND} 解析到 ErrorCategory`
    ).toBeGreaterThan(0);
    expect(
      client.length,
      `未从 ${CLIENT} 解析到 ErrorCategory`
    ).toBeGreaterThan(0);
    expect(client).toEqual(backend);
  });

  it('② ErrorSeverity 取值逐字相等（R14 级别映射依赖同一套词）', () => {
    const backend = enumPairs(BACKEND, 'ErrorSeverity');
    const client = enumPairs(CLIENT, 'ErrorSeverity');
    expect(
      backend.length,
      `未从 ${BACKEND} 解析到 ErrorSeverity`
    ).toBeGreaterThan(0);
    expect(
      client.length,
      `未从 ${CLIENT} 解析到 ErrorSeverity`
    ).toBeGreaterThan(0);
    expect(client).toEqual(backend);
  });
});
