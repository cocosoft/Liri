/**
 * U-03（2026-10-19）：**模块工具全量注册台账**。
 *
 * 背景：`media_*` / `calendar:*` / `mail:send` / `office:*` 由**模块**在运行期注册
 * （`MediaModule` / `CalendarModule` / `MailModule` / `DocModule`），既不在
 * `TOOL_NAME_CONSTANTS`、也不在 `TOOL_EFFECTS`（唯一事实源只覆盖内建工具）
 * ⇒ 它们此前**没有任何台账**，新增/改名/命名漂移都无人看守。
 *
 * 本用例断言：
 * ① 模块**实际注册**的工具名集合与台账**逐一相等**（多一个/少一个都红）；
 * ② 台账内名字遵循命名约定（`media_*` 或 `<namespace>:<tool>`），例外须显式登记；
 * ③ 台账无重复项。
 *
 * 边界（如实）：`DocModule.onReady()` 会真实连接 MCP（`officecli`）且耗时十余秒，
 * 故 `office:*` 仅**文档登记**、不在用例中实例化断言；变更 `office:*` 时需人工同步本台账。
 */
import { describe, expect, it } from 'bun:test';
import { CalendarModule } from '../../src/modules/calendar/CalendarModule';
import { MailModule } from '../../src/modules/mail/MailModule';
import { globalToolManager } from '../../src/tools/core/ToolManager';
import { MediaModule } from '../../src/tools/media/MediaModule';
import { capabilityPackRegistry } from '../../src/tools/packs/CapabilityPackRegistry';
import {
  CALENDAR_TOOL_GOVERNANCE,
  CALENDAR_TOOL_NAMES,
  MAIL_TOOL_GOVERNANCE,
  MAIL_TOOL_NAMES,
  MEDIA_TOOL_GOVERNANCE,
  MEDIA_TOOL_NAMES,
  OFFICE_TOOL_GOVERNANCE,
  OFFICE_TOOL_NAMES,
} from '../../src/tools/moduleToolGovernance';
import { getRuntimeToolMeta } from '../../src/tools/runtimeToolMeta';

/** 模块工具台账（**运行期注册面**的事实记录，非声明表） */
const MODULE_TOOL_LEDGER = {
  // 2026-11-28（§7.5）：media 名字改由治理声明单源派生（`moduleToolGovernance`），
  // 台账与声明不再各存一份；下面的用例同时校验"声明 == 运行期注册"。
  media: MEDIA_TOOL_NAMES,
  // 2026-12-13：三族同样改由治理声明单源派生（声明 == 运行期注册）
  calendar: CALENDAR_TOOL_NAMES,
  mail: MAIL_TOOL_NAMES,
  /** 仅文档登记：`DocModule` 在测试中不实例化（会连 MCP officecli） */
  doc: OFFICE_TOOL_NAMES,
} as const;

/**
 * 命名约定例外：
 * - `media_deleteBatch` 违反 snake_case（应为 `media_delete_batch`）；
 * - `document_render` 沿用 DSH `document_render` 命名（T-11 Phase A，2026-12-18），
 *   与仓内 `doc_inspect` 同族但保留 DSH 对位名（别名 `doc_render`）。
 * 改名会变更**模型可见的工具名**（影响已存提示词/历史调用），故暂列例外；
 * 若要归正，需按 CD05「先摘入口 → 再改实现」并同步提示词。
 */
const NAMING_EXCEPTIONS = new Set(['media_deleteBatch', 'document_render']);

/** 删除本用例注册进全局的工具，避免污染同进程的其他用例 */
function unregister(names: readonly string[]): void {
  for (const name of names) {
    globalToolManager.unregisterTool(name);
  }
}

async function collectRegistered(
  module: { onReady(): Promise<void> },
  run: () => Promise<void> = () => module.onReady()
): Promise<string[]> {
  const before = new Set(globalToolManager.getAllTools().map((t) => t.name));
  await run();
  const added = globalToolManager
    .getAllTools()
    .map((t) => t.name)
    .filter((n) => !before.has(n));
  unregister(added);
  return added.sort();
}

describe('模块工具注册台账（U-03）', () => {
  it('media 能力包按 enabled pack 注册，运行期元数据随加载/卸载成对', async () => {
    // T4：MediaModule 不再一次性注册 17 个工具；test 显式启用三个 media 子包 + office-doc
    // （doc_inspect / media_pdf_extract / document_render 归 office-doc）。
    for (const id of ['media-image', 'media-video', 'office-doc']) {
      capabilityPackRegistry.install(id);
      capabilityPackRegistry.enable(id);
    }
    const module = new MediaModule();
    await module.onReady();
    await capabilityPackRegistry.load('office-doc');
    for (const gov of MEDIA_TOOL_GOVERNANCE) {
      expect(globalToolManager.getTool(gov.name)).toBeDefined();
      expect(getRuntimeToolMeta(gov.name)?.riskClass).toBe(gov.riskClass);
    }
    await module.onDestroy();
    await capabilityPackRegistry.unload('office-doc');
    for (const gov of MEDIA_TOOL_GOVERNANCE) {
      expect(getRuntimeToolMeta(gov.name)).toBeUndefined();
      expect(globalToolManager.getTool(gov.name)).toBeUndefined();
    }
  });

  it('每个 media 工具都有显式风险声明（禁止回退 undeclared）', () => {
    expect([...MEDIA_TOOL_GOVERNANCE.map((g) => g.name)].sort()).toEqual([
      ...MEDIA_TOOL_NAMES,
    ]);
    for (const gov of MEDIA_TOOL_GOVERNANCE) {
      expect(['read', 'write']).toContain(gov.riskClass);
      expect(['none', 'local', 'external']).toContain(gov.effect.sideEffect);
    }
  });

  it('calendar 模块注册面与台账逐一相等，运行期元数据随注册/销毁成对', async () => {
    const module = new CalendarModule();
    expect(await collectRegistered(module)).toEqual(
      [...MODULE_TOOL_LEDGER.calendar].sort()
    );
    // 2026-12-13：`calendar:list` 免问的依据就在这条登记里（缺登记 ⇒ 落 undeclared）
    for (const gov of CALENDAR_TOOL_GOVERNANCE) {
      expect(getRuntimeToolMeta(gov.name)?.riskClass).toBe(gov.riskClass);
    }
    await module.onDestroy();
    for (const gov of CALENDAR_TOOL_GOVERNANCE) {
      expect(getRuntimeToolMeta(gov.name)).toBeUndefined();
    }
  });

  it('mail 模块注册面与台账逐一相等，运行期元数据随注册/销毁成对', async () => {
    const module = new MailModule();
    expect(await collectRegistered(module)).toEqual(
      [...MODULE_TOOL_LEDGER.mail].sort()
    );
    for (const gov of MAIL_TOOL_GOVERNANCE) {
      expect(getRuntimeToolMeta(gov.name)?.riskClass).toBe(gov.riskClass);
    }
    await module.onDestroy();
    for (const gov of MAIL_TOOL_GOVERNANCE) {
      expect(getRuntimeToolMeta(gov.name)).toBeUndefined();
    }
  });

  it('四族声明齐全且风险档合法（read / write / external）', () => {
    const all = [
      ...MEDIA_TOOL_GOVERNANCE,
      ...CALENDAR_TOOL_GOVERNANCE,
      ...MAIL_TOOL_GOVERNANCE,
      // office 仅静态声明（模块不在用例内实例化）
      ...OFFICE_TOOL_GOVERNANCE,
    ];
    expect(all.length).toBe(new Set(all.map((g) => g.name)).size);
    for (const gov of all) {
      expect(['read', 'write', 'external']).toContain(gov.riskClass);
      // 声明与只读自洽：read ⇔ readOnly
      expect(gov.riskClass === 'read').toBe(gov.readOnly);
    }
  });

  it('台账名字遵循命名约定（例外须显式登记）', () => {
    const offenders: string[] = [];
    for (const names of Object.values(MODULE_TOOL_LEDGER)) {
      for (const name of names) {
        if (NAMING_EXCEPTIONS.has(name)) continue;
        const snakeMedia = /^media_[a-z0-9_]+$/.test(name);
        // 2026-12-13（方案 §8 D-1）：`doc_inspect` 是**跨格式**的文档概览入口
        // （pdf/docx/xlsx/pptx/ofd/wps 都要先过它），语义上不属于 media 域 ⇒
        // `doc_*` 作为独立前缀被承认。它是统一入口的**定名**，不是命名漂移。
        const snakeDoc = /^doc_[a-z0-9_]+$/.test(name);
        const namespaced = /^[a-z][a-z0-9-]*:[a-z0-9-]+$/.test(name);
        if (!snakeMedia && !snakeDoc && !namespaced) offenders.push(name);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('台账无重复项', () => {
    const all = Object.values(MODULE_TOOL_LEDGER).flat();
    expect(all.length).toBe(new Set(all).size);
  });
});
