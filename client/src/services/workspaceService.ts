/**
 * workspaceService — 工作流模板 API（Phase 1 Task 1-4）
 *
 * `feat-workspace-parity` 已移除旧 workspace 链路调用；这里仅保留 main 上
 * `WorkflowPage` 仍在使用的工作流模板/运行历史接口，避免删除文件造成断引用。
 */
import { httpLegacy as http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";

export const workspaceService = {
  /** 获取工作流模板列表 */
  async getWorkflowTemplates(): Promise<unknown[]> {
    return await http.get(ENDPOINTS.workflow.templates);
  },

  /** 获取工作流模板详情 */
  async getWorkflowTemplate(templateId: string): Promise<unknown> {
    return await http.get(ENDPOINTS.workflow.templateById(templateId));
  },

  /** 创建工作流模板 */
  async createWorkflowTemplate(
    data: Record<string, unknown>,
  ): Promise<unknown> {
    return await http.post(ENDPOINTS.workflow.templates, data);
  },

  /** 更新工作流模板 */
  async updateWorkflowTemplate(
    templateId: string,
    data: Record<string, unknown>,
  ): Promise<unknown> {
    return await http.put(ENDPOINTS.workflow.templateById(templateId), data);
  },

  /** 删除工作流模板 */
  async deleteWorkflowTemplate(
    templateId: string,
  ): Promise<{ success: boolean }> {
    return await http.delete(ENDPOINTS.workflow.templateById(templateId));
  },

  /** 校验工作流模板载荷（不落库） */
  async validateWorkflowTemplate(
    data: Record<string, unknown>,
  ): Promise<{ valid: boolean; errors: string[] }> {
    return await http.post(ENDPOINTS.workflow.validateTemplate, data);
  },

  /** 执行工作流模板（传 sessionId 时新 run 事件落该会话，可进入最近运行历史） */
  async runWorkflowTemplate(
    templateId: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<unknown> {
    return await http.post(ENDPOINTS.workflow.runTemplate(templateId), {
      params,
      ...(sessionId ? { sessionId } : {}),
    });
  },

  /** 查询工作流运行历史 */
  async getWorkflowRuns(
    query: {
      workflow?: string;
      status?: string;
      limit?: number;
      offset?: number;
    } = {},
  ): Promise<unknown> {
    const qs = new URLSearchParams();
    if (query.workflow) qs.set("workflow", query.workflow);
    if (query.status) qs.set("status", query.status);
    if (query.limit !== undefined) qs.set("limit", String(query.limit));
    if (query.offset !== undefined) qs.set("offset", String(query.offset));
    const suffix = qs.toString();
    return await http.get(
      `${ENDPOINTS.workflow.runs}${suffix ? `?${suffix}` : ""}`,
    );
  },
};
