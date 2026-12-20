/**
 * 远程模板市场入口（Web UI，2026-12-20）
 *
 * 守护：
 *  ① 前端 service / endpoints 指向已登记的三条远程模板接口；
 *  ② 面板接线：列表、安装、更新、卸载与「未配置」分支走结构化错误码（不是文案匹配）；
 *  ③ OfficeDocPage 挂载面板并在变更后刷新 /v1/doc/status；
 *  ④ zh / en 文案键齐全（动态拼键不会编译报错，只能靠契约测试锁）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { zhWorkspaceOffice as zhOffice } from "@/i18n/locales/zh/workspace-office";
import { enWorkspaceOffice as enOffice } from "@/i18n/locales/en/workspace-office";

const readClient = (rel: string): string =>
  readFileSync(resolve(__dirname, rel), "utf-8");

const panelSrc = readClient("../RemoteTemplatePanel.tsx");
const docPageSrc = readClient("../OfficeDocPage.tsx");
const serviceSrc = readClient("../../../../services/officeService.ts");
const endpointsSrc = readClient("../../../../services/endpoints.ts");
const typesSrc = readClient("../../../../types/office.ts");

describe("远程模板市场：接口接线", () => {
  it("service 暴露列表 / 安装 / 卸载并走已登记的 endpoints", () => {
    expect(serviceSrc).toContain("getRemoteTemplates:");
    expect(serviceSrc).toContain("installRemoteTemplate:");
    expect(serviceSrc).toContain("uninstallRemoteTemplate:");
    expect(endpointsSrc).toContain(
      'remoteTemplates: "/v1/doc/templates/remote"',
    );
    expect(endpointsSrc).toContain(
      'remoteTemplateInstall: "/v1/doc/templates/remote/install"',
    );
    expect(endpointsSrc).toContain(
      'remoteTemplateUninstall: "/v1/doc/templates/remote/uninstall"',
    );
  });

  it("类型含安装态、已装版本与可更新标记", () => {
    expect(typesSrc).toContain("RemoteTemplateSummary");
    expect(typesSrc).toContain("RemoteTemplateListData");
    expect(typesSrc).toContain("installedVersion?: string");
    expect(typesSrc).toContain("updateAvailable: boolean");
  });
});

describe("远程模板市场：面板行为契约", () => {
  it("未配置注册表按结构化错误码提示（不靠文案匹配）", () => {
    expect(panelSrc).toContain(
      'code === "DOC_TEMPLATE_REGISTRY_NOT_CONFIGURED"',
    );
    expect(panelSrc).toContain('t("office.remoteTemplatesNotConfigured")');
  });

  it("安装 / 更新（可更新时）/ 卸载按钮覆盖三种状态", () => {
    expect(panelSrc).toContain("officeService.getRemoteTemplates({ refresh })");
    expect(panelSrc).toContain("officeService.installRemoteTemplate(name)");
    expect(panelSrc).toContain("officeService.uninstallRemoteTemplate(name)");
    expect(panelSrc).toContain("tmpl.updateAvailable");
    expect(panelSrc).toContain('t("office.remoteTemplateUpdate")');
    expect(panelSrc).toContain('t("office.remoteTemplateUninstall")');
  });

  it("刷新失败时如实展示离线缓存标记", () => {
    expect(panelSrc).toContain("data.stale");
    expect(panelSrc).toContain('t("office.remoteTemplateStaleCache")');
  });

  it("OfficeDocPage 挂载面板并在变更后刷新文档状态", () => {
    expect(docPageSrc).toContain(
      'import RemoteTemplatePanel from "./RemoteTemplatePanel"',
    );
    expect(docPageSrc).toContain("<RemoteTemplatePanel");
    expect(docPageSrc).toContain("void fetchDocStatus();");
  });
});

describe("远程模板市场：zh / en 文案契约", () => {
  const keys = [
    "remoteTemplatesTitle",
    "remoteTemplatesRefresh",
    "remoteTemplatesLoading",
    "remoteTemplatesNotConfigured",
    "remoteTemplatesLoadFailed",
    "remoteTemplatesEmpty",
    "remoteTemplateInstall",
    "remoteTemplateUpdate",
    "remoteTemplateUninstall",
    "remoteTemplateInstalled",
    "remoteTemplateUpdateAvailable",
    "remoteTemplateInstalledVersion",
    "remoteTemplateStaleCache",
    "remoteTemplateActionFailed",
  ];

  it("两份语言包键齐全且非空", () => {
    for (const locale of [zhOffice, enOffice]) {
      const map = locale as Record<string, unknown>;
      for (const key of keys) {
        expect(typeof map[key]).toBe("string");
        expect((map[key] as string).trim().length).toBeGreaterThan(0);
      }
    }
  });
});
