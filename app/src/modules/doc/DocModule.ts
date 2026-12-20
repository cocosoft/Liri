/**
 * doc 模块主类（app 薄 facade，A6-1-2c）
 *
 * 生命周期 / MCP 直连与降级 / 健康检查 / 重连 / 工具同步已迁至
 * `@openliri/office/doc/DocLifecycleService`；本文件只保留单例持有、
 * app 端口装配与既有公开方法的转发。
 */

import type {
  DocModuleStatus,
  DocCapabilityReport,
} from '@openliri/office/doc/types';
import { DocLifecycleService } from '@openliri/office/doc/DocLifecycleService';
import type { Tool } from '@modules/tools/types/Tool';
import { createDocLifecyclePorts } from './docLifecyclePorts';

export { shouldReconnectOfficeCli } from '@openliri/office/doc/DocLifecycleService';

/** doc 模块单例 */
let docModuleInstance: DocModule | null = null;

export class DocModule {
  private readonly lifecycle: DocLifecycleService;

  /** 核心组件（读转发到服务，保持既有只读访问面） */
  get executionGuardian() {
    return this.lifecycle.executionGuardian;
  }
  get requestQueue() {
    return this.lifecycle.requestQueue;
  }
  get channelHandler() {
    return this.lifecycle.channelHandler;
  }

  /** 模板引擎 */
  get templateEngine() {
    return this.lifecycle.templateEngine;
  }
  get templateMarketplace() {
    return this.lifecycle.templateMarketplace;
  }
  get remoteTemplateRegistry() {
    return this.lifecycle.remoteTemplateRegistry;
  }

  /** 文档编排器（P0：由 setupOrchestrator 注入执行器后激活） */
  get orchestrator() {
    return this.lifecycle.orchestrator;
  }

  constructor(lifecycle?: DocLifecycleService) {
    this.lifecycle =
      lifecycle ?? new DocLifecycleService(createDocLifecyclePorts());
  }

  /**
   * 获取模块单例
   */
  static getInstance(): DocModule {
    if (!docModuleInstance) {
      docModuleInstance = new DocModule();
    }
    return docModuleInstance;
  }

  /**
   * 模块加载阶段：依赖注入完成，服务已注册但未初始化
   */
  async onLoad(): Promise<void> {
    await this.lifecycle.onLoad();
  }

  /**
   * 就绪阶段：所有依赖模块已就绪，执行业务初始化
   */
  async onReady(): Promise<void> {
    await this.lifecycle.onReady();
  }

  /**
   * 销毁阶段：释放资源，逆序调用
   */
  async onDestroy(): Promise<void> {
    await this.lifecycle.onDestroy();
  }

  /**
   * 获取当前模块状态
   */
  getStatus(): DocModuleStatus {
    return this.lifecycle.getStatus();
  }

  /**
   * 获取能力报告（前端 /v1/doc/status 的数据来源）
   */
  getCapabilities(): DocCapabilityReport {
    return this.lifecycle.getCapabilities();
  }

  /**
   * 动态刷新 MCP 连接状态
   */
  async refreshMCPStatus(): Promise<void> {
    await this.lifecycle.refreshMCPStatus();
  }

  /**
   * 处理 OfficeCLI 崩溃后的重连与降级
   */
  async handleOfficeCLICrash(): Promise<void> {
    await this.lifecycle.handleOfficeCLICrash();
  }

  /**
   * 创建 `office:doc-pipeline` 工具（转发到服务，保持测试可达的私有工厂）
   */
  private createPipelineTool(): Tool {
    return this.lifecycle.createPipelineTool();
  }
}
