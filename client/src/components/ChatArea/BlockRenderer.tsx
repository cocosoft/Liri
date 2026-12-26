/**
 * BlockRenderer 组件
 *
 * 根据 MessageBlock 的 type 分发渲染：
 * - thinking → ThinkingBlock
 * - status → StatusBlock
 * - tool_call → ToolCallBlock
 * - question → QuestionBlock
 * - task_decomposition / todo → TaskCard
 * - progress → 不再渲染（ProgressCard 已下线，2026-11-24）
 * - deliverable → DeliverableCard
 * - diff → DiffBlock
 * - text / default → MarkdownRenderer
 */
import type { MessageBlock, DeliverableData } from "../../types";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import MarkdownRenderer from "./MarkdownRenderer";
import ThinkingBlock from "./ThinkingBlock";
import StatusBlock from "./StatusBlock";
import ToolCallGroup from "./ToolCallGroup";
import QuestionBlock from "./QuestionBlock";
import TaskCard from "./TaskCard";
import DeliverableCard from "./DeliverableCard";
import DiffBlock from "./DiffBlock";
import DiagnosticBlock from "./DiagnosticBlock";
import InboxBlock from "./InboxBlock";
import { DocWorkflowProgress } from "./DocWorkflowProgress";
import PdcaWorkflowCard from "./PdcaWorkflowCard";
import WorkflowRunCard from "./WorkflowRunCard";
import CodeRunCard from "./CodeRunCard";
import { useChatStore } from "../../stores/chat";
import { useRootStore } from "../../stores/root-store";
import { createLogger } from "@/utils/logger";

const logger = createLogger("BlockRenderer");

/** P3-8：各 block 类型数据缺失时的统一兜底文案（键映射；未登记类型回退原 type） */
const MISSING_DATA_LABEL_KEYS: Record<string, string> = {
  tool_call: "chat.toolCall",
  question: "chat.blockTypeQuestion",
  task: "chat.blockTypeTask",
  deliverable: "chat.blockTypeDeliverable",
  diff: "chat.blockTypeDiff",
  inbox: "chat.blockTypeInbox",
  doc_workflow: "chat.blockTypeDocWorkflow",
};

/** P3-8：数据缺失兜底（8 处重复模式抽组件）：DEV 记录日志 + 统一样式展示 */
function MissingDataFallback({
  type,
  block,
}: {
  type: string;
  block: MessageBlock;
}) {
  const { t } = useTranslation();
  if (import.meta.env.DEV) {
    logger.warn(`[BlockRenderer] ${type} block 数据缺失`, block);
  }
  const labelKey = MISSING_DATA_LABEL_KEYS[type];
  const label = labelKey ? t(labelKey) : type;
  return (
    <div className="text-xs text-gray-400 italic px-2 py-1">
      {t("chat.blockDataMissing", { type: label })}
    </div>
  );
}

/**
 * 交付物块 +「进入工作模式」接线（Spec: `.trae/specs/plan-do-mode.md` B3-b/B3-c）
 *
 * 点击 → 以**交付物标题**在当前项目工作空间登记工作项（`root-store.createWorkItem`
 * → `POST /v1/workspaces/:id/items`）→ 新建 `mode:'do'` 的工作空间会话并切过去
 * （`work_mode` 只存在于**会话 metadata**，而 `resolveWorkMode()` 按当前会话派生）
 * → 跳转工作区 `/work`。
 *
 * 闸门：工作项在后端只属于**项目工作空间**（`workspaceSource === "user"`）⇒ 非项目时
 * `workModeReady=false` 由卡片禁用按钮（不造"点了必然失败"的入口）。
 */
function DeliverableBlock({ data }: { data: DeliverableData }) {
  const navigate = useNavigate();
  const readFileToPreview = useChatStore((s) => s.readFileToPreview);
  const isProjectWorkspace = useRootStore(
    (s) => s.worktrees[s.currentWorkspaceId ?? ""]?.workspaceSource === "user",
  );

  const handleEnterWorkMode = async (): Promise<void> => {
    try {
      const { currentWorkspaceId } = useRootStore.getState();
      if (!currentWorkspaceId) return;

      // ① 以交付物标题登记工作项（归属当前项目工作空间）
      await useRootStore.getState().createWorkItem(data.summary);

      // ② 新建 `mode:'do'` 的工作空间会话并切过去
      const { workspaceService } = await import("@/services/workspaceService");
      // currentWorkspaceId 是**项目 id**，需换成后端**工作空间 id**（V-24 方案 B）
      const backendWsId =
        await workspaceService.resolveBackendWorkspaceId(currentWorkspaceId);
      if (!backendWsId) {
        throw new Error(
          `无法解析项目所属工作空间（projectId=${currentWorkspaceId}），未创建执行会话`,
        );
      }
      const workSession = await workspaceService.createSession(backendWsId, {
        title: data.summary,
        mode: "do",
      });
      const { useSessionStore } = await import("@/stores/sessionStore");
      await useSessionStore.getState().switchSession(workSession.id);

      // ③ 进入工作区
      navigate("/work");
    } catch (err) {
      // 失败：界面错误态由 root-store.error 承载，此处只留可排查日志
      logger.error(`进入工作模式失败: ${String(err)}`);
    }
  };

  return (
    <DeliverableCard
      data={data}
      onFileOpen={readFileToPreview}
      onEnterWorkMode={handleEnterWorkMode}
      workModeReady={isProjectWorkspace}
    />
  );
}

interface BlockRendererProps {
  block: MessageBlock;
  sessionId?: string;
  knownFilePaths?: string[];
  onQuestionResponse?: (content: string) => void;
  /** RC-4（2026-12-07）：承载该块的消息所属回合是否已结束（任务卡据此显示终态） */
  turnEnded?: boolean;
  /** D3（2026-12-07）：本回合是否有成功完成的工具调用（任务卡「待验证」判定） */
  hasToolEvidence?: boolean;
}

function BlockRenderer({
  block,
  sessionId,
  knownFilePaths,
  onQuestionResponse,
  turnEnded,
  hasToolEvidence,
}: BlockRendererProps) {
  const readFileToPreview = useChatStore((s) => s.readFileToPreview);

  switch (block.type) {
    case "diagnostic":
      if (block.diagnosticData) {
        return <DiagnosticBlock data={block.diagnosticData} />;
      }
      return <MissingDataFallback type="diagnostic" block={block} />;
    case "thinking":
      return (
        <ThinkingBlock
          content={block.content}
          isStreaming={block.isStreaming ?? false}
        />
      );
    case "status":
      return (
        <StatusBlock
          content={block.content}
          isStreaming={block.isStreaming ?? false}
          status={block.status}
          phase={block.phase}
          imageOffloadData={block.imageOffloadData}
        />
      );
    case "tool_call":
      if (block.toolCall) {
        return (
          <ToolCallGroup
            toolCall={block.toolCall}
            isStreaming={block.isStreaming ?? false}
            variant="card"
          />
        );
      }
      return <MissingDataFallback type="tool_call" block={block} />;
    case "question":
      if (block.questionData) {
        return (
          <QuestionBlock
            questionData={block.questionData}
            sessionId={sessionId}
            onResponse={onQuestionResponse}
            settled={block.settled === true}
          />
        );
      }
      return <MissingDataFallback type="question" block={block} />;
    case "task_decomposition":
    case "todo":
      if (block.taskCard) {
        return (
          <TaskCard
            data={block.taskCard}
            turnEnded={turnEnded}
            hasToolEvidence={hasToolEvidence}
          />
        );
      }
      return <MissingDataFallback type="task" block={block} />;
    case "progress":
      /**
       * 2026-11-24（删除 ProgressCard，用户裁定「简化前端显示内容」）：`progress` 块不再渲染。
       *
       * ⚠️ **必须保留 case 并显式返回 null** —— 落到 `default` 会渲染 `block.content`
       * （旧投影里的 `progressData.description`），等于把下线的面板换成一行裸文本。
       * 数据层（流式 `addProgress` / 事件派生）与后端事件契约已于同批批次 20 移除；
       * 本 case 只兜底**历史投影**中已存在的 `progress` 块（`code-deletion.md` CD05）。
       */
      return null;
    case "deliverable":
      if (block.deliverableData) {
        return <DeliverableBlock data={block.deliverableData} />;
      }
      return <MissingDataFallback type="deliverable" block={block} />;
    case "diff":
      if (block.diffData) {
        return <DiffBlock data={block.diffData} />;
      }
      return <MissingDataFallback type="diff" block={block} />;
    case "inbox":
      if (block.inboxData) {
        return (
          <InboxBlock
            data={block.inboxData}
            sessionId={sessionId}
            variant="anchor"
          />
        );
      }
      return <MissingDataFallback type="inbox" block={block} />;
    case "doc_workflow":
      if (block.docWorkflowData) {
        return (
          <DocWorkflowProgress
            data={block.docWorkflowData}
            isStreaming={block.isStreaming}
          />
        );
      }
      return <MissingDataFallback type="doc_workflow" block={block} />;
    case "pdca_workflow":
      if (block.pdcaWorkflowData) {
        return (
          <PdcaWorkflowCard
            blockId={block.id}
            sessionId={sessionId}
            data={block.pdcaWorkflowData}
          />
        );
      }
      return <MissingDataFallback type="pdca_workflow" block={block} />;
    case "workflow_run":
      if (block.workflowData) {
        return <WorkflowRunCard data={block.workflowData} />;
      }
      return <MissingDataFallback type="workflow_run" block={block} />;
    case "code_run":
      if (block.codeRunData) {
        return <CodeRunCard data={block.codeRunData} />;
      }
      return <MissingDataFallback type="code_run" block={block} />;
    case "text":
    default:
      return (
        <MarkdownRenderer
          content={block.content}
          isStreaming={block.isStreaming ?? false}
          onPreviewFile={readFileToPreview}
          knownFilePaths={knownFilePaths}
        />
      );
  }
}

export default BlockRenderer;
