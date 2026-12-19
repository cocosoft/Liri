/**
 * 模板市场 —— 把文档模板作为 MCP Resource 暴露
 *
 * 口径（OFF-20）：
 * - `MCPMarketplace` 管理的是**外部 MCP 服务器**（搜索/安装/卸载 server），不是 MCP Resource；
 *   模板真正适合的落点是 MCP 协议的 `resources/list` + `resources/read`
 *   （由 Liri 自身的 MCP Server 入口 `app/src/entrypoints/mcp.ts` 暴露）。
 * - 本类提供模板资源列表 / 源码读取 / 搜索 / 安装校验的真实实现，不再输出「未接入」告警桩；
 * - 模板文件随包分发（`builtin/*.hbs`），因此「安装」= 校验模板存在且文件可读、并确保已注册到引擎；
 *   未知模板抛 `DOC_TEMPLATE_RESOURCE_NOT_FOUND`，不静默成功。
 */

import { getLogger } from '@openliri/kernel/loggerFacade.js';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import {
  TemplateEngine,
  BUILTIN_TEMPLATES,
  type TemplateMeta,
} from './TemplateEngine';

const logger = getLogger('doc:template');

/** 模板资源 URI 前缀：office:template:<name> */
export const TEMPLATE_RESOURCE_URI_PREFIX = 'office:template:';
/** 模板源（Handlebars 文本）MIME 类型 */
const TEMPLATE_RESOURCE_MIME = 'text/plain';

/** MCP Resource 形状（仅协议字段，可直接作为 resources/list 条目） */
export interface TemplateResource {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

/**
 * 模板市场
 */
export class TemplateMarketplace {
  private templateEngine: TemplateEngine;

  constructor(templateEngine: TemplateEngine) {
    this.templateEngine = templateEngine;
  }

  /** 模板资源 URI（唯一构造点） */
  static resourceUri(meta: Pick<TemplateMeta, 'name'>): string {
    return `${TEMPLATE_RESOURCE_URI_PREFIX}${meta.name}`;
  }

  /**
   * 校验内置模板并登记为可读 MCP Resource（真实校验模板文件可读，不再是告警桩）
   */
  registerBuiltinTemplates(): void {
    let registered = 0;
    for (const tmpl of BUILTIN_TEMPLATES) {
      if (this.templateEngine.getTemplateSource(tmpl.name) === null) {
        logger.warn('模板文件缺失，未暴露为 MCP Resource', {
          template: tmpl.name,
          resource: TemplateMarketplace.resourceUri(tmpl),
        });
        continue;
      }
      registered++;
    }
    logger.info('内置文档模板已登记为 MCP Resource', { count: registered });
  }

  /**
   * 列出可读模板资源（MCP `resources/list` 数据源；跳过文件缺失的模板，不伪造条目）
   */
  listResources(): TemplateResource[] {
    const resources: TemplateResource[] = [];
    for (const meta of this.templateEngine.getTemplates()) {
      if (this.templateEngine.getTemplateSource(meta.name) === null) continue;
      resources.push({
        uri: TemplateMarketplace.resourceUri(meta),
        name: meta.displayName || meta.name,
        description: `${meta.name}（v${meta.version}，${meta.outputFormat}）：${meta.description}`,
        mimeType: TEMPLATE_RESOURCE_MIME,
      });
    }
    return resources;
  }

  /**
   * 按 URI 读取模板源（MCP `resources/read` 数据源）；未知 URI 或模板缺失抛结构化错误
   */
  readResource(uri: string): { uri: string; mimeType: string; text: string } {
    if (!uri.startsWith(TEMPLATE_RESOURCE_URI_PREFIX)) {
      throw new AppError(
        `未知模板资源 URI：${uri}`,
        ErrorCategory.VALIDATION,
        ErrorSeverity.MEDIUM,
        'DOC_TEMPLATE_RESOURCE_NOT_FOUND',
        { uri }
      );
    }
    const name = uri.slice(TEMPLATE_RESOURCE_URI_PREFIX.length);
    const source = this.templateEngine.getTemplateSource(name);
    if (source === null) {
      throw new AppError(
        `模板资源不存在或模板文件缺失：${uri}`,
        ErrorCategory.VALIDATION,
        ErrorSeverity.MEDIUM,
        'DOC_TEMPLATE_RESOURCE_NOT_FOUND',
        { uri }
      );
    }
    return { uri, mimeType: TEMPLATE_RESOURCE_MIME, text: source };
  }

  /**
   * 搜索模板（名称 / 显示名 / 标签）
   */
  static async search(query: string): Promise<TemplateMeta[]> {
    logger.info('模板搜索', { query });
    return BUILTIN_TEMPLATES.filter(
      (t) =>
        t.name.includes(query) ||
        t.displayName.includes(query) ||
        t.tags.some((tag) => tag.includes(query))
    );
  }

  /**
   * 安装（启用）模板：校验模板存在且源文件可读，并确保注册到模板引擎（幂等）。
   * 内置模板随包提供，安装不复制文件；未知模板抛 `DOC_TEMPLATE_RESOURCE_NOT_FOUND`。
   */
  async install(templateName: string): Promise<TemplateMeta> {
    const meta = BUILTIN_TEMPLATES.find((t) => t.name === templateName);
    const source = meta
      ? this.templateEngine.getTemplateSource(templateName)
      : null;
    if (!meta || source === null) {
      throw new AppError(
        `模板不存在或模板文件缺失：${templateName}`,
        ErrorCategory.VALIDATION,
        ErrorSeverity.MEDIUM,
        'DOC_TEMPLATE_RESOURCE_NOT_FOUND',
        { template: templateName }
      );
    }
    this.templateEngine.registerTemplate(meta);
    logger.info('模板已安装（内置随包可用）', { template: templateName });
    return meta;
  }

  /**
   * 获取已安装模板数
   */
  get installedCount(): number {
    return this.templateEngine.templateCount;
  }
}
