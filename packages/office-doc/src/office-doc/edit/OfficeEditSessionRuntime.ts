/**
 * 共享编辑草稿会话进程内单例（host 装配/工具/HTTP 共用，测试可注入）。
 *
 * 放在领域包以便 host（office:edit 工具、doc 生命周期）与 app HTTP handlers
 * 访问同一实例，避免跨模块/跨包重复创建导致会话不共享。
 */
import { OfficeEditSessionService } from './OfficeEditSessionService';

let instance: OfficeEditSessionService | null = null;

export function getOfficeEditSessionService(): OfficeEditSessionService {
  instance ??= new OfficeEditSessionService();
  return instance;
}

export function setOfficeEditSessionServiceForTest(
  service: OfficeEditSessionService | null
): void {
  instance = service;
}

export function resetOfficeEditSessionServiceForTest(): void {
  instance = null;
}
