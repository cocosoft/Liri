/**
 * 运行期工具风险声明桥接（2026-12-13，单一事实源）
 *
 * 背景（真机实证）：`media_*` 既不在 `TOOL_EFFECTS`（只覆盖内建名）也没有实例级
 * `riskClass`，权限层一律判 `undeclared` ⇒ **只读工具每次调用都进 Inbox**：
 * `media_info` / `media_qr_decode` 实测返回「需要用户批准 (risk: undeclared)」。
 *
 * 本用例锁住单一事实源链路：
 * 模块治理表（`MEDIA_TOOL_GOVERNANCE`）→ `runtimeToolMeta` → 桥接 → `resolveRiskClass()`。
 *
 * 边界：`office:*` 不在用例内实例化（`DocModule.onReady()` 会连 MCP，耗时十余秒）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import {
  RiskClass,
  isRuntimeRiskDestructive,
  resolveRiskClass,
} from '@openliri/infra/permission/types/RiskClass';
import { createPdfExtractTool } from '@openliri/tool-media';

import { globalToolManager } from '../../src/tools/core/ToolManager';
import { MediaModule } from '../../src/tools/media/MediaModule';
import { capabilityPackRegistry } from '../../src/tools/packs/CapabilityPackRegistry';
import {
  CALENDAR_TOOL_GOVERNANCE,
  MAIL_TOOL_GOVERNANCE,
  MEDIA_TOOL_GOVERNANCE,
  MEDIA_TOOL_NAMES,
  OFFICE_TOOL_GOVERNANCE,
} from '../../src/tools/moduleToolGovernance';
import {
  getRuntimeToolMeta,
  registerRuntimeToolMeta,
  resetRuntimeToolMetaForTest,
} from '../../src/tools/runtimeToolMeta';
import {
  installRuntimeToolRiskBridge,
  uninstallRuntimeToolRiskBridgeForTest,
} from '../../src/tools/runtimeToolRiskBridge';

const mediaModule = new MediaModule();

beforeAll(async () => {
  installRuntimeToolRiskBridge();
  // T4：media 工具按子包加载；doc_inspect/media_pdf_extract/document_render 归 office-doc
  for (const id of ['media-image', 'media-video', 'office-doc']) {
    capabilityPackRegistry.install(id);
    capabilityPackRegistry.enable(id);
  }
  await mediaModule.onReady();
  await capabilityPackRegistry.load('office-doc');
});

afterAll(async () => {
  await mediaModule.onDestroy();
  await capabilityPackRegistry.unload('office-doc');
  for (const name of MEDIA_TOOL_NAMES) {
    globalToolManager.unregisterTool(name);
  }
  resetRuntimeToolMetaForTest();
  uninstallRuntimeToolRiskBridgeForTest();
});

describe('runtimeToolRiskBridge：声明可达性', () => {
  it('未登记的运行期工具 ⇒ 仍判 UNDECLARED（不猜）', () => {
    expect(resolveRiskClass({ name: 'demo_unregistered_tool' }, {})).toBe(
      RiskClass.UNDECLARED
    );
  });

  it('登记 read ⇒ 权限层解析为 READ（只读免问）', () => {
    const dispose = registerRuntimeToolMeta('demo_read_tool', {
      category: 'media',
      pack: 'test',
      riskClass: 'read',
      readOnly: true,
    });
    expect(resolveRiskClass({ name: 'demo_read_tool' }, {})).toBe(
      RiskClass.READ
    );
    dispose();
  });

  it('登记 write ⇒ 权限层解析为 WRITE_LOCAL（写类仍询问）', () => {
    const dispose = registerRuntimeToolMeta('demo_write_tool', {
      category: 'media',
      pack: 'test',
      riskClass: 'write',
      readOnly: false,
    });
    expect(resolveRiskClass({ name: 'demo_write_tool' }, {})).toBe(
      RiskClass.WRITE_LOCAL
    );
    dispose();
  });

  it('实例动态声明优先于运行期登记（云外传 external 不被降档）', () => {
    const dispose = registerRuntimeToolMeta('demo_dynamic_tool', {
      category: 'media',
      pack: 'test',
      riskClass: 'read',
      readOnly: true,
    });
    const tool = {
      name: 'demo_dynamic_tool',
      riskClassFor: () => 'external' as const,
    };
    expect(resolveRiskClass(tool, {})).toBe(RiskClass.EXTERNAL);
    dispose();
  });

  it('实例动态声明返回 undefined ⇒ 回落到运行期登记', () => {
    const dispose = registerRuntimeToolMeta('demo_defer_tool', {
      category: 'media',
      pack: 'test',
      riskClass: 'read',
      readOnly: true,
    });
    const tool = {
      name: 'demo_defer_tool',
      riskClassFor: () => undefined,
    };
    expect(resolveRiskClass(tool, {})).toBe(RiskClass.READ);
    dispose();
  });

  it('卸载桥接 ⇒ 回到 UNDECLARED（负向对照，证明不是恒绿）', () => {
    uninstallRuntimeToolRiskBridgeForTest();
    expect(resolveRiskClass({ name: 'media_info' }, {})).toBe(
      RiskClass.UNDECLARED
    );
    installRuntimeToolRiskBridge();
    expect(resolveRiskClass({ name: 'media_info' }, {})).toBe(RiskClass.READ);
  });
});

describe('media 族：治理表逐项可达（17 项）', () => {
  for (const gov of MEDIA_TOOL_GOVERNANCE) {
    it(`${gov.name} ⇒ ${gov.riskClass}`, () => {
      const expected =
        gov.riskClass === 'read' ? RiskClass.READ : RiskClass.WRITE_LOCAL;
      expect(resolveRiskClass({ name: gov.name }, {})).toBe(expected);
    });
  }
});

describe('calendar / mail / office 族：治理表逐项可达', () => {
  const EXPECTED: Record<'read' | 'write' | 'external', RiskClass> = {
    read: RiskClass.READ,
    write: RiskClass.WRITE_LOCAL,
    external: RiskClass.EXTERNAL,
  };
  const tables = [
    ...CALENDAR_TOOL_GOVERNANCE,
    ...MAIL_TOOL_GOVERNANCE,
    ...OFFICE_TOOL_GOVERNANCE,
  ];

  // 本用例**只读治理表**、不实例化模块：`CalendarModule` / `MailModule` 的接线由
  // `moduleToolLedger.test.ts` 校验；`DocModule.onReady()` 会连 MCP，禁止在用例内拉起。
  for (const gov of tables) {
    it(`${gov.name} ⇒ ${gov.riskClass}`, () => {
      const dispose = registerRuntimeToolMeta(gov.name, {
        category: gov.category ?? 'doc',
        pack: gov.pack ?? gov.module,
        riskClass: gov.riskClass,
        readOnly: gov.readOnly,
        destructive: gov.destructive,
      });
      expect(resolveRiskClass({ name: gov.name }, {})).toBe(
        EXPECTED[gov.riskClass]
      );
      dispose();
    });
  }

  it('calendar:list 只读免问；calendar:delete 破坏性；mail:send 外发档', () => {
    const disposers = tables.map((gov) =>
      registerRuntimeToolMeta(gov.name, {
        category: gov.category ?? 'doc',
        pack: gov.pack ?? gov.module,
        riskClass: gov.riskClass,
        readOnly: gov.readOnly,
        destructive: gov.destructive,
      })
    );
    expect(resolveRiskClass({ name: 'calendar:list' }, {})).toBe(
      RiskClass.READ
    );
    expect(resolveRiskClass({ name: 'mail:send' }, {})).toBe(
      RiskClass.EXTERNAL
    );
    expect(isRuntimeRiskDestructive('calendar:delete')).toBe(true);
    expect(isRuntimeRiskDestructive('calendar:add')).toBe(false);
    for (const dispose of disposers) dispose();
  });
});

describe('破坏性工具：删除类必须始终询问', () => {
  it('media_delete / media_deleteBatch 带 destructive', () => {
    expect(isRuntimeRiskDestructive('media_delete')).toBe(true);
    expect(isRuntimeRiskDestructive('media_deleteBatch')).toBe(true);
  });

  it('只读与普通写类不带 destructive', () => {
    expect(isRuntimeRiskDestructive('media_info')).toBe(false);
    expect(isRuntimeRiskDestructive('media_image_resize')).toBe(false);
  });
});

describe('media_pdf_extract：只声明例外（云外传）', () => {
  const tool = createPdfExtractTool();

  it('默认档来自治理表 ⇒ READ（实例不再重复声明）', () => {
    expect(resolveRiskClass(tool, { mode: 'text' })).toBe(RiskClass.READ);
    expect(resolveRiskClass(tool, { mode: 'vision' })).toBe(RiskClass.READ);
  });

  it('allowCloudUpload=true ⇒ EXTERNAL（外传需人工确认）', () => {
    expect(resolveRiskClass(tool, { allowCloudUpload: true })).toBe(
      RiskClass.EXTERNAL
    );
  });

  it('治理表 effect.idempotent 广播到运行期元数据（只读 OCR 重试不升级审批）', () => {
    expect(getRuntimeToolMeta('media_pdf_extract')?.idempotent).toBe(true);
  });
});
