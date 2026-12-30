/**
 * doc 模块主类（app 薄 facade，A6-1-2c）
 *
 * 生命周期 / MCP 直连与降级 / 健康检查 / 重连 / 工具同步已迁至
 * `@openliri/office/doc/DocLifecycleService`；本文件只保留单例持有、
 * app 端口装配与既有公开方法的转发。
 *
 * T1：默认 core 静态图不得含 `@openliri/office` 运行时静态依赖 ⇒ 生命周期服务在
 * `onLoad/onReady` 通过动态 `import()` 加载；仅历史同步 getter/私有测试入口走惰性加载器。
 */

import { feature as buildFeature } from 'bun:bundle';
import type {
  DocModuleStatus,
  DocCapabilityReport,
} from '@openliri/office/doc/types';
import type { DocLifecycleService } from '@openliri/office/doc/DocLifecycleService';
import type { Tool } from '@modules/tools/types/Tool';
import { getOfficeDocLifecycleModule } from '../../tools/factories/domainToolModule';
import { createDocLifecyclePorts } from './docLifecyclePorts';

/** doc 模块单例 */
let docModuleInstance: DocModule | null = null;

export class DocModule {
  private lifecycle: DocLifecycleService | null = null;

  /** 核心组件（读转发到服务，保持既有只读访问面） */
  get executionGuardian() {
    return this.getLifecycleSync().executionGuardian;
  }
  get requestQueue() {
    return this.getLifecycleSync().requestQueue;
  }
  get channelHandler() {
    return this.getLifecycleSync().channelHandler;
  }

  /** 模板引擎 */
  get templateEngine() {
    return this.getLifecycleSync().templateEngine;
  }
  get templateMarketplace() {
    return this.getLifecycleSync().templateMarketplace;
  }
  get remoteTemplateRegistry() {
    return this.getLifecycleSync().remoteTemplateRegistry;
  }

  /** 文档编排器（P0：由 setupOrchestrator 注入执行器后激活） */
  get orchestrator() {
    return this.getLifecycleSync().orchestrator;
  }

  constructor(lifecycle?: DocLifecycleService) {
    this.lifecycle = lifecycle ?? null;
  }

  /** 同步取生命周期服务（历史 getter / 单测路径）；首次调用才加载领域包 */
  private getLifecycleSync(): DocLifecycleService {
    if (!this.lifecycle) {
      if (buildFeature('DROP_OFFICE')) {
        throw new Error('office-doc pack is not included in this build');
      }
      const { DocLifecycleService: LifecycleService } =
        getOfficeDocLifecycleModule();
      this.lifecycle = new LifecycleService(createDocLifecyclePorts());
    }
    return this.lifecycle;
  }

  /** 异步加载生命周期服务（onLoad/onReady/onDestroy 主路径） */
  private async ensureLifecycle(): Promise<DocLifecycleService> {
    if (!this.lifecycle) {
      const mod = buildFeature('DROP_OFFICE')
        ? null
        : await import('@openliri/office/doc/DocLifecycleService');
      if (!mod) {
        throw new Error('office-doc pack is not included in this build');
      }
      this.lifecycle = new mod.DocLifecycleService(createDocLifecyclePorts());
    }
    return this.lifecycle;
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
    const lifecycle = await this.ensureLifecycle();
    await lifecycle.onLoad();
  }

  /**
   * 就绪阶段：所有依赖模块已就绪，执行业务初始化
   */
  async onReady(): Promise<void> {
    const lifecycle = await this.ensureLifecycle();
    await lifecycle.onReady();
  }

  /**
   * 销毁阶段：释放资源，逆序调用
   */
  async onDestroy(): Promise<void> {
    const lifecycle = await this.ensureLifecycle();
    await lifecycle.onDestroy();
  }

  /**
   * 获取当前模块状态
   */
  getStatus(): DocModuleStatus {
    return this.getLifecycleSync().getStatus();
  }

  /**
   * 获取能力报告（前端 /v1/doc/status 的数据来源）
   */
  getCapabilities(): DocCapabilityReport {
    return this.getLifecycleSync().getCapabilities();
  }

  /**
   * 动态刷新 MCP 连接状态
   */
  async refreshMCPStatus(): Promise<void> {
    const lifecycle = await this.ensureLifecycle();
    await lifecycle.refreshMCPStatus();
  }

  /**
   * 处理 OfficeCLI 崩溃后的重连与降级
   */
  async handleOfficeCLICrash(): Promise<void> {
    const lifecycle = await this.ensureLifecycle();
    await lifecycle.handleOfficeCLICrash();
  }

  /**
   * 创建 `office:doc-pipeline` 工具（转发到服务，保持测试可达的私有工厂）
   */
  private createPipelineTool(): Tool {
    return this.getLifecycleSync().createPipelineTool();
  }
}

/**
 * 健康检查触发判据（历史静态再导出改为惰性转发，避免静态依赖 `@openliri/office`）。
 */
export function shouldReconnectOfficeCli(input: {
  moduleStatus: DocModuleStatus;
  connStatus: string | undefined;
  aliveStatuses: readonly string[];
  inFlight: boolean;
}): boolean {
  return getOfficeDocLifecycleModule().shouldReconnectOfficeCli(input);
}
