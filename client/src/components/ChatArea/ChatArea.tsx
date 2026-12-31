import { useMemo, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useChatStore } from "../../stores/chat";
import { selectIsSessionStreaming } from "../../stores/chat/sessionScopedState";
import { useFeatureFlagStore } from "../../stores/featureFlags";
import { useSessionStore } from "../../stores/sessionStore";
import { useBackendStore } from "../../stores/backendStore";
import { useVoiceStore } from "../../stores/voiceStore";
import { useVoiceSettingsBootstrap } from "../../hooks/useVoiceSettingsBootstrap";
import { useConfigStore } from "../../stores/configStore";
import { useModelSwitchStore } from "../../stores/modelSwitchStore";
import { useAutoScroll } from "../../hooks/useAutoScroll";
import { useSessionContextSync } from "../../hooks/useSessionContextSync";
import { useSideChatShortcut } from "../../hooks/useSideChatShortcut";
import { voiceService } from "../../services/voiceService";
// P0-1（2026-11-05）：按需补拉会话详情里的 workspaceStatus（列表接口不返回该字段）
import { sessionService } from "../../services/sessionService";
// 2026-12-02：研究编排可中止（后端 /v1/research/stop；入口在浮动栏）
import { researchService } from "../../services/planService";
import { ErrorBoundary } from "../common/ErrorBoundary";
// T6（D-a/D-b/D-f）：撞限渲染可操作限额卡片（不再是红色错误条）
import DailyLimitNotice, { isDailyLimitErrorCode } from "./DailyLimitNotice";
// P0-1（2026-11-05）：会话工作区失效提示（纯函数决定文案档位与展示路径）
import {
  getWorkspaceStatusNotice,
  shouldOfferWorkspaceRelocate,
} from "../../utils/workspaceStatusNotice";
// P0-1（2026-11-05）：重新定位时打开系统目录选择器（非 Tauri 环境会抛错 ⇒ 明确告知）
// 2026-12-05：选择器统一收敛进头部 `WorkspaceChip`（本文件只负责打开其浮层）
import { toastWarning } from "../../stores/toastStore";
import { usageService } from "../../services/usageService";
import type {
  DailyBudgetUnit,
  BudgetSuspendEntry,
} from "../../services/usageService";
import ChatMessageList from "./ChatMessageList";
import RoundNavigator from "./RoundNavigator";
import StatusFloatBar from "./StatusFloatBar";
import ApprovalDock from "./ApprovalDock";
// N-45：会话级"已让出 / 等待结算"提示条（读会话运行态，不经消息管道）
import YieldNoticeBar from "./YieldNoticeBar";
// 2026-12-21：上次审批已过期（未执行）提示条 + 定位到消息（复用 inspector 高亮跳转）
import ApprovalExpiredNoticeBar, {
  findExpiredApprovalMessageId,
} from "./ApprovalExpiredNoticeBar";
import { useChatInspectorStore } from "@/stores/chatInspectorStore";
import { useRootStore } from "@/stores/root-store";
// PR-3c（2026-10-23）：全局信任级别提示（配置了 defaultTrustLevel 才出现；2026-11-19 起可关闭、按级别记忆）
import GlobalTrustNoticeBar from "./GlobalTrustNoticeBar";
import RuntimeVersionDriftBar from "./RuntimeVersionDriftBar";
// #1618：Plan 模式计划产物展示与批准入口（metadata.planArtifact）
import PlanArtifactBanner from "./PlanArtifactBanner";
// PC-2（2026-10-07）：会话级"被抢占 / 排队中"提示条（后端 SSE `system:resource_governor`）
import ResourceGovernanceNoticeBar from "./ResourceGovernanceNoticeBar";
// X11（2026-10-05）：会话级「目标条」（`task_goals`；与 PDCA `/goal` 分治，见 goal-entity.md §D6）
import GoalBar from "./GoalBar";
// 等待态可见性（2026-09-27 Spec `wait-state-visibility.md` D3）：会话级等待态的单一拉取点
import { useWaitState } from "./useWaitState";
import {
  isRequiresAction,
  resolveAbnormalSessionStatusBar,
} from "../../utils/sessionStatus";
import SessionStatusBar from "./SessionStatusBar";
import { usePdcaAutoAppend } from "./usePdcaAutoAppend";
import ChatPdcaDrawer from "./ChatPdcaDrawer";
import ChatInput from "./ChatInput";
import SessionTabBar from "./SessionTabBar";
import QueuedInputsBar from "./QueuedInputsBar";
// UI 期 UI-2（2026-09-23 修复计划 §十）：PDCA 入口判据（浮动栏徽标 + 展开面板共用同一来源）
import { usePdcaEntry } from "./usePdcaEntry";
// 批次 14（P2-A）：抽屉开合提升为单例 store —— 浮动栏徽标与消息卡「查看详情」共用
import { usePdcaDrawerStore } from "@/stores/pdcaDrawerStore";
// 「用编排推进（启动 PDCA）」入口：未完成 todo + 尚无进行中 PDCA 时的判据与动作
import { usePdcaStartEntry } from "./usePdcaStartEntry";
import { ContextWatermark } from "../chat/ContextWatermark";
import VoiceSubtitleOverlay from "../VoiceSubtitleOverlay";
import VoiceSessionIndicator from "../VoiceSessionIndicator";
import { LiriPresenceSlot } from "../avatar/LiriPresenceSlot";
import { createLogger } from "@/utils/logger";
import { friendlyErrorSummary } from "@/utils/friendlyError";
import { useNavigate } from "react-router-dom";

const logger = createLogger("components:chatArea");

/** #2748：刷新/断线重连后自动接入后台运行流的尝试上限（防止 404/失败时热循环） */
const AUTO_ATTACH_MAX_ATTEMPTS = 2;
/** #2748：自动接入失败后的重试间隔（ms） */
const AUTO_ATTACH_RETRY_DELAY_MS = 1500;

function ChatArea({ fluid = false }: { fluid?: boolean }) {
  useSideChatShortcut();
  const { t } = useTranslation();
  // P0-5 修复：精准 selector 订阅，避免流式 chunk / voice audioLevel 变化导致整树重渲染
  const messages = useChatStore((s) => s.messages);
  const error = useChatStore((s) => s.error);
  const errorCode = useChatStore((s) => s.errorCode);

  // ── T6（D-a/D-b/D-f）：日预算撞限 ⇒ 取一次快照喂给限额卡片 ──
  // 错误通道只带**字符串**（errorSummary/errorDetail），卡片需要结构化数字 ⇒ 命中限额码时
  // 拉一次 `GET /v1/cost/daily-budget`（失败静默：卡片退化为仅展示动作）。
  const isDailyLimitExceeded = isDailyLimitErrorCode(errorCode);
  /**
   * 2026-10-17（台账 `BUDGET-SUSPEND-CONTINUE-ENTRY`，v1.10 遗留项收口）：
   * **挂起态**（会话已封存、进度已保存、等放行后自动续跑）—— 与"撞限当下"的关键区别是
   * 它**跨重启/跨会话切换仍然存在**（服务端协调器登记），而 `errorCode` 是**内存态**。
   * 否则用户"没当场点继续"就再也找不到入口（本机实证：撞日限额后重启，会话一直挂起却无入口）。
   */
  const [suspendNotice, setSuspendNotice] = useState<BudgetSuspendEntry | null>(
    null,
  );
  const isSuspended = suspendNotice !== null;
  const [limitSnapshot, setLimitSnapshot] = useState<{
    /** **主口径**已用（`unit` 决定单位：USD 轨启用 ⇒ 金额） */
    used: number;
    dailyLimit: number;
    unit: DailyBudgetUnit;
    mode: string;
  } | null>(null);
  useEffect(() => {
    if (!isDailyLimitExceeded && !isSuspended) return;
    let cancelled = false;
    void usageService
      .getDailyBudget()
      .then((s) => {
        if (!cancelled) {
          setLimitSnapshot({
            used: s.used,
            dailyLimit: s.dailyLimit,
            unit: s.unit,
            mode: s.mode,
          });
        }
      })
      .catch(() => {
        // 取快照失败不阻断卡片渲染（仅少一组数字）
      });
    return () => {
      cancelled = true;
    };
  }, [isDailyLimitExceeded, isSuspended]);
  const currentSessionIdForScope = useSessionStore((s) => s.currentSession?.id);
  const isStreaming = useChatStore((s) =>
    selectIsSessionStreaming(s, currentSessionIdForScope),
  );
  // 2026-11-24（会话 session_mwurduuh1b0b38db30）：后端续跑启动（session:resumed）时递增 ⇒
  // 立即重拉运行态，浮动栏不再等续跑结束才出现。
  const runtimeProbeNonce = useChatStore((s) => s.runtimeProbeNonce);
  // P1-6a（D8 = 统一到总量 + 尾锚定）：轮次导航器需要分页状态与"加载更早"动作
  // ——与 ChatMessageList 同源（CS01 不另立实现）
  const hasOlder = useChatStore((s) => s.hasOlder);
  const loadOlderMessages = useChatStore((s) => s.loadOlderMessages);
  const recoverySessionId = useChatStore((s) => s.recoverySessionId);
  const dismissRecovery = useChatStore((s) => s.dismissRecovery);
  const resumeRecovery = useChatStore((s) => s.resumeRecovery);
  // 阶段2 断连挂起-恢复
  const pausedStreams = useChatStore((s) => s.pausedStreams);
  const resumeStream = useChatStore((s) => s.resumeStream);
  const abortPausedStream = useChatStore((s) => s.abortPausedStream);
  const currentSession = useSessionStore((s) => s.currentSession);
  const createSession = useSessionStore((s) => s.createSession);
  // 2026-12-21：上次审批已过期时定位到对应消息（最后一条含 expired 审批块的消息）
  const expiredApprovalMessageId = useMemo(
    () =>
      findExpiredApprovalMessageId(messages, currentSession?.approvalExpiredAt),
    [messages, currentSession?.approvalExpiredAt],
  );
  // UI 期 UI-1/UI-2（2026-09-23 修复计划 §十）：零碎信息统一到浮动栏
  // —— 入口徽标在 StatusFloatBar；展开态在此提升（供 ChatPdcaDrawer 使用）
  const pdca = usePdcaEntry();
  // 批次 14（P2-A）：开合状态从本地 state 提升到 store（消息卡「查看详情」也要能打开）
  const pdcaOpen = usePdcaDrawerStore((s) => s.open);
  const togglePdcaDrawer = usePdcaDrawerStore((s) => s.toggle);
  const closePdcaDrawer = usePdcaDrawerStore((s) => s.close);
  // 「用编排推进」入口：未完成 todo 且尚无进行中 PDCA 时可见（点击调用 POST /v1/pdca/start）
  const pdcaStart = usePdcaStartEntry();
  /**
   * 2026-12-02：进行中的**研究**编排（taskId 前缀 research_）。
   * 两个来源：实时事件（SSE）与刷新后的状态查询（事件流为空时恢复停止入口）。
   */
  const eventResearchTaskId =
    pdca.active && pdca.taskId?.startsWith("research_")
      ? pdca.taskId
      : undefined;
  const [remoteResearchTaskId, setRemoteResearchTaskId] = useState<
    string | null
  >(null);
  const researchTaskId =
    eventResearchTaskId ?? remoteResearchTaskId ?? undefined;
  const [stoppingResearch, setStoppingResearch] = useState(false);

  // 刷新/切会话：事件流可能是空的，但后端任务仍在跑 ⇒ 用状态端点补一次判据
  useEffect(() => {
    setRemoteResearchTaskId(null);
    const sessionId = currentSession?.id;
    if (!sessionId) return;
    let cancelled = false;
    void researchService.status(sessionId).then((status) => {
      if (!cancelled && status?.running && status.taskId) {
        setRemoteResearchTaskId(status.taskId);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [currentSession?.id]);

  // 事件流已给出本轮终态 ⇒ 清掉恢复出来的 taskId，避免停止入口常驻
  useEffect(() => {
    if (pdca.taskId && !pdca.active && pdca.taskId === remoteResearchTaskId) {
      setRemoteResearchTaskId(null);
    }
  }, [pdca.taskId, pdca.active, remoteResearchTaskId]);
  const backendRunning = useBackendStore((s) => s.status.running);
  const config = useConfigStore((s) => s.config);
  const isDark = config.theme === "dark";
  // 阶段2：当前会话若存在挂起流则显示断连 Banner
  const currentSid = currentSession?.id;
  // P0-1（2026-11-05）：工作区失效提示（后端详情接口读时派生；发消息前就告知）
  const workspaceNotice = getWorkspaceStatusNotice(
    currentSession?.workspaceStatus,
  );
  /**
   * 2026-11-06：提示条可关闭（按「会话 + 状态」记，切会话/状态变化后自动重新出现）。
   * 背景：`workspaceStatus` 只在切到会话时校验一次，若目录在会话创建后才被建出来，
   * 旧实现会把 `invalid` 一直粘住 —— 既没有关闭入口，也没有重新校验的时机。
   */
  const [dismissedWorkspaceNotice, setDismissedWorkspaceNotice] = useState<
    string | null
  >(null);
  const workspaceNoticeKey = workspaceNotice
    ? `${currentSid ?? ""}|${workspaceNotice.titleKey}|${workspaceNotice.paths.join("|")}`
    : null;
  const showWorkspaceNotice =
    workspaceNotice !== null && dismissedWorkspaceNotice !== workspaceNoticeKey;
  const pausedInfo = currentSid ? pausedStreams[currentSid] : undefined;
  // #30：异常/中断会话在 ChatArea 顶部展示状态条（重试/继续入口复用错误面板动作）
  const abnormalStatusBar =
    currentSession && !isStreaming
      ? resolveAbnormalSessionStatusBar(currentSession)
      : null;

  // P0-1：切到会话时**按需补拉**详情里的 `workspaceStatus` —— 列表接口不返回该字段
  //（逐会话 stat 会拖慢 30s 轮询），而切换会话用的是列表项缓存 ⇒ 此处补一次即可。
  // 2026-11-06：改为**每次切到该会话都校验一次**（原先只在字段缺失时拉）。
  // 只拉一次会把「目录当时还没建出来」的 `invalid` 永久粘住（真机：
  // `proj_1793950268367_d274df` 由 PDCA 在会话创建后才创建，提示条却一直不消失）。
  const workspaceCheckedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!currentSid || workspaceCheckedFor.current === currentSid) return;
    workspaceCheckedFor.current = currentSid;
    let cancelled = false;
    void sessionService
      .get(currentSid)
      .then((detail) => {
        if (cancelled || !detail?.workspaceStatus) return;
        const latest = useSessionStore.getState().currentSession;
        if (latest?.id !== currentSid) return;
        useSessionStore.setState({
          currentSession: {
            ...latest,
            workspaceStatus: detail.workspaceStatus,
          },
        });
      })
      .catch(() => {
        /* @ignore-catch — 提示缺失不影响主流程（工具面仍会 fail-fast） */
        // 校验失败时允许下次再试（否则该会话在本次挂载内永久不再校验）
        workspaceCheckedFor.current = null;
      });
    return () => {
      cancelled = true;
    };
  }, [currentSid]);

  // P0-1（2026-11-05）：工作区失效后的**一键重新定位**。
  // 2026-12-05：选择/落库逻辑统一收敛进头部 `WorkspaceChip`（避免两套实现）；
  // 本提示条只负责把用户带到同一个浮层（跨组件用一次性 DOM 事件，保持零耦合）。
  const canRelocateWorkspace = shouldOfferWorkspaceRelocate(
    currentSession?.workspaceStatus,
  );
  const openWorkspaceChip = () => {
    window.dispatchEvent(new CustomEvent("liri:workspace-chip-open"));
  };

  // 拉取**当前会话**的挂起项（挂载时 + 切换会话时；失败静默 ⇒ 退化为无挂起卡片）。
  // 放这里是因为需要 `currentSession`（声明于上方）：挂起态**跨重启/跨会话切换仍在**
  // （服务端协调器登记），而 `errorCode` 只在内存 —— 这正是"回来还能继续"的入口依据。
  useEffect(() => {
    if (!currentSid) {
      setSuspendNotice(null);
      return;
    }
    let cancelled = false;
    void usageService
      .getDailyBudgetSuspends()
      .then((res) => {
        if (cancelled) return;
        const mine =
          res.sessions.find(
            (e) =>
              e.sessionId === currentSid &&
              e.kind === "budget" &&
              e.expired === false,
          ) ?? null;
        setSuspendNotice(mine);
      })
      .catch(() => {
        // 清单不可达 ⇒ 不显示挂起卡片（不臆造状态）
      });
    return () => {
      cancelled = true;
    };
  }, [currentSid]);

  // P2-A（2026-09-17）：PDCA 自动启动 → 当前轮聊天正文内嵌卡片（实时 append，幂等）
  usePdcaAutoAppend(currentSid);

  // 等待态可见性（2026-09-27 Spec `wait-state-visibility.md` D3/D5）：**单一拉取点** ——
  // 本组件统一订阅会话等待态（含低频轮询）后下传，避免 YieldNoticeBar 与 StatusFloatBar
  // 各自请求同一端点；`waiting` 文案由浮动栏承载，`unresolved` 仍走独立提示条。
  const wait = useWaitState(currentSid, isStreaming, runtimeProbeNonce);
  const switching = useRootStore((s) => s.switching);

  // #2748：页面刷新 / SSE 断线重连后自动接入仍在后台运行的会话流。
  // 此前仅 `switchChatSession` 会自动 attach（sessionSlice）；重载后只显示手动「接入」按钮，
  // 30s 宽限期满服务端就中止本轮 ⇒ 会话随时中断。等待态轮询/重连探测命中
  // `remoteStreaming && attachable` 时自动接入；有界重试，避免 404/失败热循环。
  const attachSessionStream = useChatStore((s) => s.attachSessionStream);
  const autoAttachRef = useRef<{ sid: string; attempts: number }>({
    sid: "",
    attempts: 0,
  });
  useEffect(() => {
    const activeSid = currentSid ?? "";
    const canAutoAttach =
      !!currentSid &&
      !switching &&
      !isStreaming &&
      !!wait?.remoteStreaming &&
      !!wait?.attachable;
    if (!canAutoAttach) {
      // 会话变化 / 已不再可接入 ⇒ 重置尝试预算（attach 进行中 isStreaming=true 时保留计数）
      if (autoAttachRef.current.sid !== activeSid || !wait?.attachable) {
        autoAttachRef.current = { sid: activeSid, attempts: 0 };
      }
      return;
    }
    if (!currentSid) return;
    if (autoAttachRef.current.sid !== currentSid) {
      autoAttachRef.current = { sid: currentSid, attempts: 0 };
    }
    const state = autoAttachRef.current;
    if (state.attempts >= AUTO_ATTACH_MAX_ATTEMPTS) return;
    const attempt = state.attempts;
    const sid = currentSid;
    const timer = window.setTimeout(
      () => {
        if (autoAttachRef.current !== state) return;
        if (selectIsSessionStreaming(useChatStore.getState(), sid)) return;
        state.attempts = attempt + 1;
        logger.info("autoAttach: 自动接入后台运行的会话流（#2748）", {
          sessionId: sid,
          attempt: attempt + 1,
        });
        void attachSessionStream(sid);
      },
      attempt === 0 ? 0 : AUTO_ATTACH_RETRY_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [
    currentSid,
    switching,
    isStreaming,
    wait?.remoteStreaming,
    wait?.attachable,
    attachSessionStream,
  ]);

  // #2748：页面从后台切回前台（visibility 恢复）立即重拉运行态；
  // 若后台流仍在跑且 attachable，上方 autoAttach effect 随即自动接入追平。
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        useChatStore.getState().nudgeRuntimeProbe();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  /**
   * RC-4（2026-12-07）：会话是否**空闲**（无在跑回合 / 无等待 / 非后台运行 / 非待审批）。
   * 任务卡的终态「已结束（x/y，N 项未完成）」只在此前提下成立；其余情形保持原状态。
   */
  const sessionIdle =
    !isStreaming &&
    !wait?.waiting &&
    !wait?.remoteStreaming &&
    !isRequiresAction(wait?.sessionStatus);

  /** 诊断：会话变化时记录 */
  useEffect(() => {
    if (import.meta.env.DEV)
      logger.debug("[Diag:chatArea] 会话变更", {
        sessionId: currentSession?.id,
        title: currentSession?.title,
        msgCount: messages.length,
      });
  }, [currentSession?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  /** P0-5 日志：isStreaming 状态变化边界（每个流式开始/结束记录一次，用于排查重渲染频率异常） */
  const prevIsStreamingRef = useRef(isStreaming);
  useEffect(() => {
    if (prevIsStreamingRef.current !== isStreaming) {
      prevIsStreamingRef.current = isStreaming;
      logger.debug("[P0-5:ChatArea] isStreaming 切换", {
        isStreaming,
        msgCount: messages.length,
        sessionId: currentSession?.id,
        at: new Date().toISOString(),
      });
    }
  }, [isStreaming, messages.length, currentSession?.id]);

  /** P0-5 日志：error / errorCode 变化边界（错误状态切换记录） */
  const prevErrorRef = useRef(error);
  useEffect(() => {
    if (prevErrorRef.current !== error) {
      const prevErr = prevErrorRef.current;
      prevErrorRef.current = error;
      logger.debug("[P0-5:ChatArea] error 状态切换", {
        hadError: !!prevErr,
        hasError: !!error,
        errorCode,
        sessionId: currentSession?.id,
      });
    }
  }, [error, errorCode, currentSession?.id]);

  /**
   * 上下文面板点击消息摘要 → 滚动到对应消息
   * P1-1 修复：已下沉到 ChatMessageList（虚拟列表内用 virtualizer.scrollToIndex，
   * 替代 DOM 查询——离屏消息不在 DOM 中会静默失效）。
   */

  // P0-5 修复：voice store 改精准 selector，audioLevel 30fps 更新不再触发整树重渲染
  useVoiceSettingsBootstrap();
  const interimText = useVoiceStore((s) => s.interimText);
  const finalText = useVoiceStore((s) => s.finalText);
  const audioLevel = useVoiceStore((s) => s.audioLevel);
  const subtitleStatus = useVoiceStore((s) => s.subtitleStatus);
  const translatedText = useVoiceStore((s) => s.translatedText);
  const subtitleTargetLang = useVoiceStore((s) => s.subtitleTargetLang);
  const translationError = useVoiceStore((s) => s.translationError);
  const translationStatus = useVoiceStore((s) => s.translationStatus);

  /** 模块上下文同步：保存/恢复 ChatSessionContext */
  const { scheduleSave } = useSessionContextSync("chat", {
    save: () => ({
      moduleType: "chat" as const,
      modelId: useModelSwitchStore.getState().currentModelId || undefined,
      agentId: undefined,
    }),
    restore: (_ctx) => {
      // model switching is handled by the model switch system
    },
  });

  /** P0-3：modelId 变更时触发保存（Chat 模块的 context 主要是 modelId） */
  const currentModelId = useModelSwitchStore((s) => s.currentModelId);
  const prevModelIdRef = useRef(currentModelId);
  useEffect(() => {
    if (prevModelIdRef.current !== currentModelId) {
      prevModelIdRef.current = currentModelId;
      logger.debug("[P0-3:ChatArea] modelId 变更，触发 scheduleSave", {
        modelId: currentModelId,
        sessionId: currentSession?.id,
      });
      scheduleSave();
    }
  }, [currentModelId, scheduleSave, currentSession?.id]);

  /** 统一滚动状态：isUserScrolledUp 和 scrollToBottom 均由 useAutoScroll 管理 */
  const {
    containerRef,
    contentRef,
    isUserScrolledUp,
    scrollToBottom,
    showScrollButton,
  } = useAutoScroll({
    messageCount: messages.length,
    isStreaming,
    sessionId: currentSession?.id,
  });

  const handleDismissError = () => {
    // 补清 errorCode：仅清 error 会残留错误码，导致 displayError 后续误判后端状态
    useChatStore.setState({ error: null, errorCode: null });
  };

  /**
   * 错误面板重试（2026-08-16 修复）：原实现仅 checkStatus()（探测后端状态），
   * 既不重新发送失败的消息、也不清除 chat store 的 error/errorCode——
   * 后端恢复后面板仍显示错误文本，点击"重试"看似无效。
   * 现改为：探测后端 → 清除聊天错误 → 后端可达时用 retryFromError 重发
   * 最后一条失败的 assistant 消息（内部找前置 user 消息重新发送并截断失败残留）。
   */
  const handleRetryError = async () => {
    await useBackendStore.getState().checkStatus();
    const running = useBackendStore.getState().status.running;
    // 先清掉当前错误显示（无论后端是否恢复）
    useChatStore.setState({ error: null, errorCode: null });
    if (!running) {
      logger.warn("handleRetryError: 后端仍不可达，仅清除错误提示，未重发消息");
      return;
    }
    const { messages } = useChatStore.getState();
    const lastAssistant = [...messages]
      .reverse()
      .find((m) => m.role === "assistant");
    if (!lastAssistant) {
      // 边界：无 assistant 消息（纯后端不可达提示/消息已被清空），无失败消息可重发
      logger.debug("handleRetryError: 无 assistant 消息可重发，仅清除错误", {
        messageCount: messages.length,
      });
      return;
    }
    logger.info("handleRetryError: 后端已恢复，准备重发失败消息", {
      assistantMsgId: lastAssistant.id,
      sessionId: lastAssistant.session_id,
      messageCount: messages.length,
    });
    try {
      await useChatStore
        .getState()
        .retryFromError(lastAssistant.id, lastAssistant.session_id);
      logger.info("handleRetryError: 重发失败消息已触发", {
        assistantMsgId: lastAssistant.id,
      });
    } catch (e) {
      logger.warn("handleRetryError: 重发失败消息异常", {
        error: e instanceof Error ? e.message : String(e),
      });
    }
  };

  /**
   * 错误面板继续（2026-08-29）：异常后基于已落盘上下文续写——
   * ① 先 flush 待保存 blocks（写前持久化：异常时上下文落盘，确保继续基于完整状态）
   * ② 再以最后 assistant 消息（含已生成的部分内容）为引用发送"请继续"，
   *    后端基于整轮上下文接着输出（区别于"重试"从头重新生成）。
   */
  const handleContinueError = async () => {
    // ① 异常时上下文落盘（flushPendingSaves 内置 3s 超时保护）
    try {
      await useChatStore.getState().flushPendingSaves();
      logger.debug("handleContinueError: 上下文已落盘");
    } catch (e) {
      logger.warn("handleContinueError: flushPendingSaves 失败", {
        error: e instanceof Error ? e.message : String(e),
      });
    }
    // ② 清除错误显示（无论是否可继续）
    useChatStore.setState({ error: null, errorCode: null });
    // ③ 找最后 assistant 消息（含已生成的部分内容）继续生成
    const { messages } = useChatStore.getState();
    const lastAssistant = [...messages]
      .reverse()
      .find((m) => m.role === "assistant");
    if (!lastAssistant) {
      // 边界：无已生成内容（纯后端不可达提示），无从继续，提示用户用重试
      logger.warn("handleContinueError: 无 assistant 消息可继续，仅清除错误", {
        messageCount: messages.length,
      });
      return;
    }
    logger.info("handleContinueError: 基于已落盘上下文继续生成", {
      assistantMsgId: lastAssistant.id,
      sessionId: lastAssistant.session_id,
      messageCount: messages.length,
    });
    try {
      await useChatStore
        .getState()
        .continueGeneration(lastAssistant.id, lastAssistant.session_id);
      logger.info("handleContinueError: 继续生成已触发", {
        assistantMsgId: lastAssistant.id,
      });
    } catch (e) {
      logger.warn("handleContinueError: 继续生成异常", {
        error: e instanceof Error ? e.message : String(e),
      });
    }
  };

  const handleCreateSession = () => {
    // W1 修复：失败已在 createChatSession 内 toast + 记录，这里仅防 unhandledRejection
    createSession(t("chat.newSession")).catch(() => {});
  };

  /** UI 期 UI-2（2026-09-23）：PDCA 面板展开/收起（入口徽标在浮动栏，状态在 store）。
   *  保留原走查打点（原实现在折叠态入口的 onClick 内），供"一闪而过"时在日志留证。 */
  const handleTogglePdca = () => {
    logger.info(pdcaOpen ? "PDCA 编排面板收起" : "PDCA 编排面板展开", {
      sessionId: currentSession?.id,
    });
    togglePdcaDrawer();
  };

  /**
   * 2026-12-02：中止当前会话进行中的研究编排。
   * 成功 ⇒ 后端随即下发 `pdca:stage:fail { status: cancelled }`，
   * 事件流把本轮判为终态，浮动栏的停止入口随之消失。
   */
  const handleStopResearch = async () => {
    const sessionId = currentSession?.id;
    if (!sessionId || stoppingResearch) return;
    setStoppingResearch(true);
    try {
      const stopped = await researchService.stop(sessionId);
      if (stopped === true) {
        // 立即收起停止入口（事件终态可能晚一拍到达）
        setRemoteResearchTaskId(null);
      } else if (stopped === null) {
        toastWarning(t("chat.researchStopFailed"));
      } else if (!stopped) {
        // 幂等：任务刚好已经结束 ⇒ 如实说明，不伪装成"已停止"
        toastWarning(t("chat.researchStopNoop"));
      }
    } finally {
      setStoppingResearch(false);
    }
  };

  /** 点击入门提示卡片时发送预设消息 */
  const handleSendMessage = async (text: string) => {
    let sessionId = currentSession?.id;
    if (!sessionId) {
      const newSession = await createSession(t("chat.newSession"));
      sessionId = newSession.id;
    }
    if (!sessionId) return;
    // F9 修复（2026-08-24）：对齐 handleSubmit 守卫——挂起流拦截、流式中入队，
    // 避免绕过守卫直接 streamMessage 触发 F2（同会话双流 controller 竞态）
    // U-06-2（2026-10-19）：入队必须同时满足 ①本会话正在流式 ②排队开关开启；
    // 原实现只要全局 isStreaming 就入队（其他会话流式也会误入队），且开关关闭时
    // 队列永不被消费 ⇒ 消息静默卡死。
    const chatStore = useChatStore.getState();
    if (chatStore.pausedStreams[sessionId]) return;
    const messageQueueEnabled =
      useFeatureFlagStore.getState().flags.message_queue;
    const isSessionStreaming = !!chatStore.streamControllers[sessionId];
    if (isSessionStreaming && messageQueueEnabled) {
      chatStore.enqueueMessage(text, sessionId);
      return;
    }
    await chatStore.streamMessage(text, sessionId);
  };

  // ---- 自动 TTS 播放 ----
  const voiceSettings = useVoiceStore((s) => s.settings);
  const playResponse = useVoiceStore((s) => s.playResponse);
  const lastPlayedMsgRef = useRef<string | null>(null);

  // #13 修复：切会话时重置已播放标记，避免新会话最后一条助手消息被跳过不朗读
  useEffect(() => {
    lastPlayedMsgRef.current = null;
  }, [currentSession?.id]);

  useEffect(() => {
    // 流式传输结束，且最后一条消息是助手消息 → 自动 TTS
    if (
      !isStreaming &&
      messages.length > 0 &&
      voiceSettings?.config?.autoPlayTTS
    ) {
      const lastMsg = messages[messages.length - 1];
      const content =
        typeof lastMsg.content === "string" ? lastMsg.content : "";
      if (
        lastMsg.role === "assistant" &&
        content.trim() &&
        lastMsg.id !== lastPlayedMsgRef.current
      ) {
        lastPlayedMsgRef.current = lastMsg.id;
        voiceService
          .synthesizeSpeech(content, voiceSettings?.config?.voiceId)
          .then((audioUrl) => playResponse(audioUrl))
          .catch((err) => {
            logger.warn("自动 TTS 播放失败:", err);
            useVoiceStore.setState({ error: "自动语音播放失败" });
          });
      }
    }
    // #13 修复：依赖补 messages——原只依赖 messages.length，消息被整体替换
    // （长度不变）时不触发自动朗读；lastPlayedMsgRef 按消息 id 防重，不会重复播
  }, [
    messages,
    isStreaming,
    voiceSettings?.config?.autoPlayTTS,
    voiceSettings?.config?.voiceId,
    playResponse,
  ]);

  // 使用结构化 errorCode 判断后端状态 (CS02)，取代字符串匹配
  const displayError =
    error && !backendRunning && errorCode === "BACKEND_UNREACHABLE"
      ? t("chat.backendNotRunning")
      : error;
  // 友好化（2026-08-26）：主文案用小白可读的映射（friendlyError），
  // 原始技术信息（含 Provider/端点/证书详情）折叠展示，专业用户可展开查看。
  // 后端未启动分支（i18n 文案已友好）不再二次映射。
  const errorSummary =
    displayError && displayError !== error
      ? displayError
      : displayError
        ? friendlyErrorSummary(displayError)
        : null;
  const errorDetail = error;

  // P2-2 修复：流式期间跳过 sessionUsage 计算（O(n) → O(1)），流式结束后一次性计算
  type SessionUsage =
    | {
        inputTokens: number;
        outputTokens: number;
        totalTokens: number;
        estimatedCostUsd: number;
        cacheReadTokens: number;
        cacheCreationTokens: number;
      }
    | undefined;
  const sessionUsageRef = useRef<SessionUsage>(undefined);
  const sessionUsage = useMemo((): SessionUsage => {
    // 流式中复用上次结果，避免每 chunk O(n) 重算
    if (isStreaming && sessionUsageRef.current) {
      return sessionUsageRef.current;
    }
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let estimatedCostUsd = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;
    for (const m of messages) {
      if (m.usage) {
        inputTokens += m.usage.inputTokens || 0;
        outputTokens += m.usage.outputTokens || 0;
        totalTokens += m.usage.totalTokens || 0;
        estimatedCostUsd += m.usage.estimatedCostUsd || 0;
        cacheReadTokens += m.usage.cacheReadTokens || 0;
        cacheCreationTokens += m.usage.cacheCreationTokens || 0;
      }
    }
    const result: SessionUsage =
      totalTokens > 0
        ? {
            inputTokens,
            outputTokens,
            totalTokens,
            estimatedCostUsd,
            cacheReadTokens,
            cacheCreationTokens,
          }
        : undefined;
    // 流式结束后缓存结果供下次流式期间复用
    if (!isStreaming) {
      sessionUsageRef.current = result;
    }
    return result;
  }, [messages, isStreaming]);

  // 自适应导航（P0-F，2026-08-14）：AI 明确调用 create_project 建项目后，
  // 前端自动切换到项目管理页面并打开新项目，无需用户手动点击提示
  const navigate = useNavigate();

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as Record<string, unknown>;
      const target = String(detail.target || "/projects");
      // 跳转时机日志（保留）：记录收到导航建议事件 → 跳转的完整上下文，便于排查
      // create_project 后前端未/重复/错误跳转的问题
      logger.info("自适应导航：create_project 完成，自动跳转项目管理页", {
        target,
        label: String(detail.label || "查看项目"),
        eventAt: new Date().toISOString(),
        location: window.location.pathname + window.location.search,
      });
      // 流式仍在继续（后续 LLM 轮），跳转后 chunk 由 store 层继续处理，消息照常落盘
      navigate(target);
    };
    window.addEventListener("pyapp:navigate-suggest", handler);
    return () => window.removeEventListener("pyapp:navigate-suggest", handler);
  }, [navigate]);

  return (
    <div className="flex-1 relative min-w-0 bg-gray-50 dark:bg-gray-900 flex flex-col min-h-0">
      <SessionTabBar />
      {/* X11：会话级目标条（顶栏下方、消息区上方；无 sessionId 时不渲染） */}
      {/* 矮视口折叠（2026-10-29 巡检 P2 收尾，用户裁定）：569 高时目标条占 41px，
          与输入区叠加后消息区只剩 181px。这里只折叠**目标条展示**（目标数据仍可经
          `/goal` 查看），换取消息区约 222px；正常高度下不受影响。 */}
      {currentSid && (
        <div className="[@media(max-height:700px)]:hidden">
          <GoalBar sessionId={currentSid} />
        </div>
      )}
      {/* P0-1（2026-11-05）：会话工作区已失效 —— 发消息前就提示，不等工具连续失败。
          只提示、不改会话状态（目录可能被用户恢复；下一轮详情刷新即消失）。 */}
      {showWorkspaceNotice && workspaceNotice && (
        <div className="mx-4 mt-3 p-3 rounded-xl bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 flex items-start gap-2">
          <span className="text-red-500 dark:text-red-400 flex-shrink-0">
            ⚠️
          </span>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-red-700 dark:text-red-300">
              {t(workspaceNotice.titleKey)}
            </p>
            <p className="text-xs mt-1 text-red-600 dark:text-red-400 break-all">
              {t(workspaceNotice.descKey, {
                paths: workspaceNotice.paths.join("、"),
              })}
            </p>
            {canRelocateWorkspace && (
              <button
                type="button"
                onClick={openWorkspaceChip}
                className="mt-2 px-3 py-1.5 text-xs rounded-lg bg-red-600 text-white hover:bg-red-700"
              >
                {t("chat.workspaceRelocateAction")}
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => setDismissedWorkspaceNotice(workspaceNoticeKey)}
            aria-label={t("common.close")}
            title={t("common.close")}
            className="flex-shrink-0 w-6 h-6 -mt-1 -mr-1 rounded-md text-red-500 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/40"
          >
            ×
          </button>
        </div>
      )}
      {abnormalStatusBar && (
        <SessionStatusBar
          info={abnormalStatusBar}
          updatedAt={currentSession?.updatedAt}
          onRetry={() => void handleRetryError()}
          onContinue={() => void handleContinueError()}
        />
      )}
      {/*
        2026-11-24：消息区单独包一层 relative 容器，供「回到底部」按钮锚定。
        原实现按钮锚在 ChatArea 根节点（`absolute bottom-28`），而根节点底部还有
        状态浮动栏 / 等待提示 / 输入区等可变高度区块 ⇒ 按钮会压在输入框右上角。
        锚到消息区自身后，与输入区高度解耦。
      */}
      <div className="relative flex flex-1 flex-col min-h-0">
        {/* 状态驱动虚拟人：右下浮动、默认关闭、可折叠/隐藏（不占消息流布局） */}
        <LiriPresenceSlot
          runtime={wait}
          onRetry={() => void handleRetryError()}
        />
        <div ref={containerRef} className="flex-1 min-h-0 overflow-y-auto">
          <div ref={contentRef}>
            {/* 错误提示（1.10-4：删除文档流重复渲染，保留底部绝对定位浮层版本，始终可见） */}

            {/* P2-6: 中止恢复提示 */}
            {recoverySessionId && (
              <div className="m-4 p-4 bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 rounded-xl flex items-start gap-3">
                <span className="text-amber-500 dark:text-amber-400 flex-shrink-0 mt-0.5 text-lg">
                  ⏸
                </span>
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-amber-800 dark:text-amber-200 font-medium">
                    {t("chat.abortRecoveryTitle")}
                  </p>
                  <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">
                    {t("chat.abortRecoveryDesc")}
                  </p>
                  <div className="flex items-center gap-2 mt-3">
                    <button
                      onClick={() => resumeRecovery(recoverySessionId)}
                      className="text-xs px-3 py-1.5 rounded bg-amber-500 text-white hover:bg-amber-600 transition-colors font-medium"
                    >
                      {t("chat.abortRecoveryResume")}
                    </button>
                    <button
                      onClick={dismissRecovery}
                      className="text-xs px-3 py-1.5 rounded bg-amber-100 dark:bg-amber-800/50 text-amber-600 dark:text-amber-300 hover:bg-amber-200 dark:hover:bg-amber-700/50 transition-colors"
                    >
                      {t("chat.abortRecoveryDismiss")}
                    </button>
                  </div>
                </div>
                <button
                  onClick={dismissRecovery}
                  className="text-amber-400 hover:text-amber-600 dark:hover:text-amber-200 flex-shrink-0"
                  title={t("common.close")}
                >
                  ✕
                </button>
              </div>
            )}

            {/* 阶段2: 断连挂起提示 */}
            {currentSid && pausedInfo && (
              <div className="m-4 p-4 bg-sky-50 dark:bg-sky-900/30 border border-sky-200 dark:border-sky-800 rounded-xl flex items-start gap-3">
                <span className="text-sky-500 dark:text-sky-400 flex-shrink-0 mt-0.5 text-lg">
                  📡
                </span>
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-sky-800 dark:text-sky-200 font-medium">
                    {pausedInfo.phase === "recovering"
                      ? t("chat.pausedStreamRecovering")
                      : t("chat.pausedStreamTitle")}
                  </p>
                  <p className="text-xs text-sky-600 dark:text-sky-400 mt-1">
                    {t("chat.pausedStreamDesc")}
                  </p>
                  <div className="flex items-center gap-2 mt-3">
                    <button
                      onClick={() => resumeStream(currentSid)}
                      className="text-xs px-3 py-1.5 rounded bg-sky-500 text-white hover:bg-sky-600 transition-colors font-medium"
                    >
                      {t("chat.pausedStreamResume")}
                    </button>
                    <button
                      onClick={() => abortPausedStream(currentSid)}
                      className="text-xs px-3 py-1.5 rounded bg-sky-100 dark:bg-sky-800/50 text-sky-600 dark:text-sky-300 hover:bg-sky-200 dark:hover:bg-sky-700/50 transition-colors"
                    >
                      {t("chat.pausedStreamAbandon")}
                    </button>
                  </div>
                </div>
              </div>
            )}

            <ErrorBoundary
              fallback={
                <div className="flex items-center justify-center min-h-[400px] p-8">
                  <div className="text-center">
                    <p className="text-gray-500 mb-4">
                      {t("chat.messageListLoadError")}
                    </p>
                    <button
                      onClick={() => window.location.reload()}
                      className="px-4 py-2 text-sm bg-blue-500 text-white rounded hover:bg-blue-600 transition-colors"
                    >
                      {t("chat.refreshPage")}
                    </button>
                  </div>
                </div>
              }
            >
              <ChatMessageList
                messages={messages}
                isStreaming={isStreaming}
                turnEnded={sessionIdle}
                sessionUsage={sessionUsage}
                hasSession={!!currentSession}
                sessionTitle={currentSession?.title}
                // P0-2：渲染层一致性校验用（消息区与侧栏高亮对齐）
                currentSessionId={currentSession?.id}
                // W3：虚拟滚动需要滚动容器引用（滚动容器在 ChatArea，overflow-y-auto）
                scrollRef={containerRef}
                onCreateSession={handleCreateSession}
                onSendMessage={handleSendMessage}
              />
            </ErrorBoundary>
          </div>
        </div>

        {/* 回到底部按钮：锚定消息区（不压输入区），检测 isUserScrolledUp 后渐显 */}
        {isUserScrolledUp && showScrollButton && (
          <button
            onClick={() => scrollToBottom()}
            aria-label={t("chat.scrollToBottom")}
            role="button"
            className="absolute bottom-4 right-6 z-10 w-10 h-10 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-full shadow-lg flex items-center justify-center hover:bg-gray-50 dark:hover:bg-gray-700 transition-all max-md:bottom-6 opacity-80 hover:opacity-100"
            title={t("chat.scrollToBottom")}
          >
            <svg
              className="w-5 h-5 text-gray-500 dark:text-gray-400"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M19 14l-7 7m0 0l-7-7m7 7V3"
              />
            </svg>
          </button>
        )}
      </div>

      {/* 轮次导航器 —— P1-6a：轮数取**后端总量**（与 header 同源），已加载部分按尾锚定编号 */}
      <RoundNavigator
        messages={messages}
        isStreaming={isStreaming}
        containerRef={containerRef}
        totalRounds={currentSession?.roundCount ?? 0}
        hasOlder={hasOlder}
        onLoadOlder={() => void loadOlderMessages()}
        sessionId={currentSession?.id}
      />

      {/* T6：限额码 ⇒ 可操作卡片（非红色语义）；「预算挂起」亦复用同一张卡（挂起态优先） */}
      {(errorSummary && isDailyLimitExceeded) || isSuspended ? (
        <div
          className={`absolute bottom-[140px] left-0 right-0 z-20 ${fluid ? "px-4" : "flex justify-center"}`}
        >
          <div className={fluid ? "w-full" : "w-full max-w-3xl px-4"}>
            <DailyLimitNotice
              used={limitSnapshot?.used ?? 0}
              limit={limitSnapshot?.dailyLimit ?? 0}
              unit={limitSnapshot?.unit ?? "tokens"}
              mode={limitSnapshot?.mode ?? "locked"}
              // 挂起态优先于"撞限当下"：挂起后**放行即自动续跑**，重发反而多余
              suspended={isSuspended}
              t={t}
              onRelief={(kind) => {
                /**
                 * 2026-10-17（用户裁定，spec D5 增补）：**这张卡上的任何放行都只唤醒本会话**
                 * （`sessionId` 即唤醒收窄目标）。额度本身仍是当日全局（日预算是共享资源），
                 * 但"谁被唤醒"收窄到本会话 —— 否则用户在此点放行，当日别的挂起会话会
                 * **自行开跑并花钱**（真机 E2E 实证的落差）。
                 * 「用量中心 → 日限额」的放行仍走全局口径（不带 `sessionId`）。
                 */
                void usageService
                  .setDailyBudgetRelief({
                    ...(kind === "boost"
                      ? { kind, factor: 2, ttlMs: 3_600_000 }
                      : { kind }),
                    ...(currentSid ? { sessionId: currentSid } : {}),
                  })
                  .then(() => {
                    // 放行成功 ⇒ 清错（用户再点「继续」显式重发，不静默自动重发）
                    useChatStore.setState({ error: null, errorCode: null });
                    // 挂起态：放行已释放挂起（后端会续跑）⇒ 立即收起卡片。
                    // 原实现只清 error/errorCode，而挂起卡由 `suspendNotice` 驱动 ⇒
                    // 点「今日解除」后卡片纹丝不动，看起来"按钮没反应"（本次用户反馈）。
                    if (isSuspended) setSuspendNotice(null);
                  })
                  .catch(() => {
                    // 放行失败保留卡片，让用户可改用其它动作
                  });
              }}
              onContinue={() => {
                if (isSuspended) {
                  // 挂起态：主按钮 = **放行**（临时提额，可随时用 `DELETE /relief` 撤销）
                  // ⇒ 后端协调器 `onReliefApplied` 自动从这里续跑（无需重发消息）。
                  // `sessionId` = 只唤醒本会话（与撞限当下的「显式重发」语义不同，见上）。
                  void usageService
                    .setDailyBudgetRelief({
                      kind: "boost",
                      factor: 2,
                      ttlMs: 3_600_000,
                      ...(currentSid ? { sessionId: currentSid } : {}),
                    })
                    .then(() => {
                      useChatStore.setState({ error: null, errorCode: null });
                      setSuspendNotice(null); // 放行成功 ⇒ 挂起已释放，收起卡片
                    })
                    .catch(() => {
                      // 放行失败 ⇒ 保留卡片（可改用其它档位或去限额设置）
                    });
                  return;
                }
                void handleContinueError();
              }}
              onOpenSettings={() => {
                // 原实现仅 `handleDismissError()`（等于"关闭卡片"）⇒ 点「限额设置」
                // 什么也不发生（本次用户反馈）。现直达「用量中心 → 日限额」配置面，
                // 并清掉当前提示（避免返回聊天页时残留旧卡片）。
                void handleDismissError();
                if (isSuspended) setSuspendNotice(null);
                navigate("/usage?tab=dailyLimit");
              }}
              onDismiss={() => {
                // 挂起卡片的"关闭"只收起本次展示（挂起状态仍在服务端；切换会话/重启会再次提示）
                if (isSuspended) setSuspendNotice(null);
                else void handleDismissError();
              }}
            />
          </div>
        </div>
      ) : null}

      {/* 错误提示 */}
      {errorSummary && !isDailyLimitExceeded && (
        <div
          className={`absolute bottom-[140px] left-0 right-0 z-20 pointer-events-none ${fluid ? "px-4" : "flex justify-center"}`}
        >
          <div className={fluid ? "w-full" : "w-full max-w-3xl px-4"}>
            <div className="p-4 bg-red-50 dark:bg-red-900/50 backdrop-blur-xl border border-red-200 dark:border-red-800 rounded-xl flex items-start gap-3 shadow-lg pointer-events-auto">
              <span className="text-red-500 dark:text-red-400 flex-shrink-0 mt-0.5">
                ⚠
              </span>
              <div className="flex-1 min-w-0">
                <span className="text-sm text-red-700 dark:text-red-300 block whitespace-pre-line">
                  {errorSummary}
                </span>
                {/* 技术详情（2026-08-26）：折叠展示原始错误，专业用户可展开 */}
                {errorDetail && errorDetail !== errorSummary && (
                  <details className="mt-1.5">
                    <summary className="text-xs text-red-400 dark:text-red-400/80 cursor-pointer hover:text-red-500 select-none">
                      {t("chat.viewTechDetails")}
                    </summary>
                    <pre className="mt-1.5 text-[11px] text-red-500/90 dark:text-red-400/70 whitespace-pre-wrap break-all max-h-40 overflow-y-auto bg-red-100/40 dark:bg-red-900/30 rounded p-2">
                      {errorDetail}
                    </pre>
                  </details>
                )}
                <div className="flex items-center gap-2 mt-2">
                  <button
                    onClick={() => void handleRetryError()}
                    className="text-xs px-2 py-1 rounded bg-red-100 dark:bg-red-800/50 text-red-600 dark:text-red-300 hover:bg-red-200 dark:hover:bg-red-700/50 transition-colors"
                  >
                    🔄 {t("common.retry")}
                  </button>
                  <button
                    onClick={() => void handleContinueError()}
                    className="text-xs px-2 py-1 rounded bg-red-100 dark:bg-red-800/50 text-red-600 dark:text-red-300 hover:bg-red-200 dark:hover:bg-red-700/50 transition-colors"
                  >
                    ▶ {t("chat.continueGenerate")}
                  </button>
                  <button
                    onClick={() =>
                      navigator.clipboard.writeText(
                        errorDetail ?? errorSummary ?? "",
                      )
                    }
                    className="text-xs px-2 py-1 rounded bg-red-100 dark:bg-red-800/50 text-red-600 dark:text-red-300 hover:bg-red-200 dark:hover:bg-red-700/50 transition-colors"
                  >
                    📋 {t("chat.copyMessage")}
                  </button>
                </div>
              </div>
              <button
                onClick={handleDismissError}
                className="text-red-400 hover:text-red-600 dark:hover:text-red-200 flex-shrink-0"
                title={t("common.close")}
              >
                ✕
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 底部区域：AI 状态栏 + 输入区（flex-col，StatusFloatBar 自然贴着输入区上方） */}
      <div className="shrink-0 flex flex-col bg-gray-50 dark:bg-gray-900">
        {/* PR-3c：全局信任级别提示（仅当配置了 defaultTrustLevel 且未被关闭时显示） */}
        <GlobalTrustNoticeBar fluid={fluid} />
        {/* #2661：运行进程与磁盘代码/构建漂移 ⇒ 非阻断提示重启生效 */}
        <RuntimeVersionDriftBar fluid={fluid} />
        {/* #1618：Plan 模式计划产物（待批准/已批准 + 展开查看 + 批准切 Do） */}
        <PlanArtifactBanner
          fluid={fluid}
          sessionId={currentSession?.id}
          planArtifact={
            currentSession?.planArtifact ??
            currentSession?.metadata?.planArtifact
          }
          onApproved={() => {
            void handleSendMessage(t("chat.planArtifactContinuePrompt"));
          }}
        />
        {/* N-45：会话级"已让出但未能自动恢复"告警（`waiting` 已迁入浮动栏，见 useWaitState） */}
        <YieldNoticeBar fluid={fluid} unresolved={wait.unresolved} />
        {/* 2026-12-21：上次审批过期（未执行）提示 + 可定位到消息（重发消息后后端清除标记） */}
        <ApprovalExpiredNoticeBar
          fluid={fluid}
          expiredAt={currentSession?.approvalExpiredAt}
          messageId={expiredApprovalMessageId}
          onLocate={() => {
            if (expiredApprovalMessageId) {
              useChatInspectorStore
                .getState()
                .setHighlightedRoundId(expiredApprovalMessageId);
            }
          }}
        />
        {/* PC-2：会话级"被更高优先级任务抢占 / 排队等待中"提示（后端 SSE 下发） */}
        <ResourceGovernanceNoticeBar
          fluid={fluid}
          sessionId={currentSession?.id}
        />
        {/* 2026-12-21：当前会话的待审批停靠栏（在浮动状态栏上方；审批操作不再埋在消息流里） */}
        <ApprovalDock fluid={fluid} sessionId={currentSession?.id} />
        {/* UI 期 UI-1/UI-2：浮动栏统一承载 运行状态 / 等待态 / 深度思考等待 / PDCA 入口 / 任务进度 */}
        <StatusFloatBar
          fluid={fluid}
          sessionId={currentSession?.id}
          wait={wait}
          pdca={{
            // 批次 14（P2-A）：徽标只在"进行中"常驻（终态不再谎报运行态）
            visible: pdca.active,
            // 批次 14（P2-B）：终态但仍有 PDCA 可看 ⇒ 徽标降级「查看结果」
            terminal: pdca.available && !pdca.active,
            open: pdcaOpen,
            onToggle: handleTogglePdca,
          }}
          orchestrate={{
            visible: pdcaStart.visible,
            count: pdcaStart.count,
            starting: pdcaStart.starting,
            onStart: pdcaStart.start,
          }}
          research={
            researchTaskId
              ? {
                  taskId: researchTaskId,
                  stopping: stoppingResearch,
                  onStop: () => void handleStopResearch(),
                }
              : undefined
          }
        />
        {/* P2/C3：普通会话就地展开完整编排面板（PdcaPipeline + OrchestrationLivePanel） */}
        <ChatPdcaDrawer
          fluid={fluid}
          open={pdcaOpen}
          onClose={closePdcaDrawer}
        />

        {/* 语音会话状态指示器（录音/转录/播放） */}
        <div className="flex justify-center">
          <VoiceSessionIndicator isDark={isDark} />
        </div>

        {/* 上下文水位指示器 — 紧凑圆点，居中，hover 展开详情 */}
        <div className="flex justify-center">
          <ContextWatermark />
        </div>

        {/* 语音字幕覆盖层 */}
        <VoiceSubtitleOverlay
          interimText={interimText}
          finalText={finalText}
          audioLevel={audioLevel}
          status={subtitleStatus}
          isDark={isDark}
          position="bottom"
          translatedText={translatedText}
          targetLang={subtitleTargetLang ?? undefined}
          translationError={translationError}
          translationStatus={translationStatus}
        />

        {/* UI 期 UI-1/UI-3（2026-09-23 修复计划 §十）：原先各自独占一行的
            「深度思考等待提示」与「临时对话开关」已分别并入
            浮动栏（StatusFloatBar）与输入工具栏行（ChatInput 内的 TemporarySessionToggle）。 */}
        <QueuedInputsBar sessionId={currentSession?.id} />
        <ChatInput fluid={fluid} />
      </div>
    </div>
  );
}

export default ChatArea;
