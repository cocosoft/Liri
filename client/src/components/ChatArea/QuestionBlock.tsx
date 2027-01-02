import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { QuestionData } from "../../types";
import { chatService } from "../../services/chatService";
import { useChatStore } from "../../stores/chat";
import { createLogger } from "@/utils/logger";

const logger = createLogger("components:questionBlock");

interface QuestionBlockProps {
  questionData: QuestionData;
  sessionId?: string;
  onResponse?: (content: string) => void;
  /**
   * L4（2026-12-12）：该提问已在事件流里结算（超时/中断 fail-closed）。
   *
   * 锁定不可再答 —— 结算原因由同一事件流的状态块如实展示，这里不另造文案（O4：不猜测）。
   */
  settled?: boolean;
}

// "其他"选项的固定 label
const OTHER_LABEL = "__other__";

// 残余项 2（2026-08-26）：提交失败本地兜底——答案缓存到 localStorage（outbox），
// 刷新/切会话后提供重试，避免网络错误/后端 500 导致答案丢失
const OUTBOX_PREFIX = "pyapp.question_outbox.";

interface OutboxEntry {
  answers: string[];
  sessionId?: string;
  ts: number;
}

function readOutbox(questionId: string): OutboxEntry | null {
  try {
    const raw = localStorage.getItem(OUTBOX_PREFIX + questionId);
    return raw ? (JSON.parse(raw) as OutboxEntry) : null;
  } catch {
    // @ignore-catch — outbox 读取或解析失败时返回 null
    return null;
  }
}

function writeOutbox(questionId: string, entry: OutboxEntry): void {
  try {
    localStorage.setItem(OUTBOX_PREFIX + questionId, JSON.stringify(entry));
  } catch {
    // @ignore-catch — outbox 写入失败时保留组件状态
    // 忽略（隐私模式等存储不可用时），本次尝试仍保留在组件状态
  }
}

function clearOutbox(questionId: string): void {
  try {
    localStorage.removeItem(OUTBOX_PREFIX + questionId);
  } catch {
    // @ignore-catch — outbox 清除失败时忽略
    // 忽略
  }
}

function QuestionBlock({
  questionData,
  sessionId,
  onResponse,
  settled,
}: QuestionBlockProps) {
  const { t } = useTranslation();
  // TDZ 修复（2026-08-27）：questionId 等字段必须在任何 useState 之前解构——
  // 原解构在函数体末尾（92 行），而 answeredFromHistory/pendingOutbox 的惰性
  // 初始化器（64/88 行）先访问 questionId → ReferenceError: Cannot access
  // 'questionId' before initialization → ErrorBoundary 捕获 → 面板显示
  // "消息渲染异常 暂无数据"
  const { question, header, options, multiSelect, questionId } = questionData;

  const [selectedLabels, setSelectedLabels] = useState<string[]>([]);
  const [otherText, setOtherText] = useState<string>("");
  // M5 修复：无选项时的自由文本回答
  const [freeText, setFreeText] = useState<string>("");
  // 问题二-3（2026-08-26）：刷新/回放后恢复已提交态——检查会话消息中是否有
  // metadata.questionId 匹配的回答（后端落盘 user 消息时写入 metadata）
  const [answeredFromHistory] = useState<string | null>(() => {
    if (!sessionId) return null;
    try {
      const match = useChatStore
        .getState()
        .messages.find(
          (m) =>
            m.role === "user" &&
            (m.metadata as Record<string, unknown> | undefined)?.questionId ===
              questionId,
        );
      return match && typeof match.content === "string" ? match.content : null;
    } catch {
      // @ignore-catch — 历史回答查询失败时按无记录处理
      return null;
    }
  });
  const [submitted, setSubmitted] = useState<boolean>(
    () => answeredFromHistory !== null,
  );
  // 会话中断态：后端无对应待处理交互（重启/超时/abort 已清理），锁定且不可重试
  const [interrupted, setInterrupted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [isCollapsed, setIsCollapsed] = useState(false);
  // 残余项 2（2026-08-26）：挂载时读取本地 outbox，存在未提交成功的回答则提供重试
  const [pendingOutbox, setPendingOutbox] = useState<OutboxEntry | null>(() =>
    readOutbox(questionId),
  );

  // 过滤空 label 选项（LLM 调用错误时常见），同时保留原始顺序
  const validOptions = options.filter(
    (opt) => opt.label && opt.label.trim().length > 0,
  );

  /**
   * L4（2026-12-12）：锁定判据 = 已提交 或 已结算（由事件流给出）。
   *
   * 结算后不再接受输入 —— 此时已无等待方可投递答复（fail-closed 已收口）。
   */
  const locked = submitted || settled === true;

  const isOtherSelected = selectedLabels.includes(OTHER_LABEL);
  const otherRequiresText = isOtherSelected && otherText.trim().length === 0;

  const handleToggle = (label: string) => {
    if (locked) return;

    setSelectedLabels((prev) => {
      if (multiSelect) {
        return prev.includes(label)
          ? prev.filter((l) => l !== label)
          : [...prev, label];
      }
      // 单选模式：再次点击同一项取消
      return prev[0] === label ? [] : [label];
    });
  };

  // 残余项 2（2026-08-26）：提交核心逻辑——失败/异常时写入本地 outbox，
  // 成功/404（会话中断）时清除；供初次提交与 outbox 重试复用
  const submitAnswers = async (answers: string[]) => {
    setSubmitting(true);
    try {
      // 提交回答到后端
      const result = await chatService.submitQuestionAnswer(
        questionId,
        answers,
        sessionId,
      );

      // 404 = 后端无对应待处理交互（会话中断/后端重启/交互超时），
      // 锁定并提示"会话已中断"，禁止无限重试（方案 1）
      if (result.notFound) {
        clearOutbox(questionId);
        setPendingOutbox(null);
        setInterrupted(true);
        setSubmitted(true);
        logger.warn("question 块失效：后端无对应交互，锁定", {
          questionId,
          sessionId,
          interruptedAt: new Date().toISOString(),
        });
        return;
      }

      // #9 修复：仅成功才锁定（原失败也 setSubmitted(true)，用户无法重试）
      if (result.success) {
        clearOutbox(questionId);
        setPendingOutbox(null);
        setSubmitted(true);
        // BUG-11 修复（2026-08-23）：提交成功立即清除 hasPendingQuestion——
        // 原实现仅靠 ChatMessage onResponse 回调（依赖后端返回 content，但
        // handleQuestionAnswer 只返回 {success:true} 无 content，回调永不触发），
        // 导致"AI 正在等待您的回答"提示一直显示。
        const sid = sessionId ?? "default";
        useChatStore.setState((s) => ({
          hasPendingQuestion: { ...s.hasPendingQuestion, [sid]: false },
        }));
        logger.info("question 提交成功，等待后端恢复流", {
          questionId,
          sessionId,
          answerCount: answers.length,
        });
        // 非流式路径：后端返回最终响应内容（残余项 1 激活：handleQuestionAnswer
        // 现返回 content 确认文案），通过回调追加到消息列表
        if (result.content && onResponse) {
          onResponse(result.content);
        }
      } else {
        // 提交失败（网络错误/后端 500）：答案缓存到本地 outbox，刷新后仍可重试
        writeOutbox(questionId, { answers, sessionId, ts: Date.now() });
        setPendingOutbox({ answers, sessionId, ts: Date.now() });
        logger.warn("提交回答失败，已缓存到本地 outbox，允许重试", {
          questionId,
        });
      }
    } catch (e) {
      // #9 修复：异常不锁定，保留可重试状态；答案写入 outbox 兜底
      writeOutbox(questionId, { answers, sessionId, ts: Date.now() });
      setPendingOutbox({ answers, sessionId, ts: Date.now() });
      logger.error("提交回答异常，已缓存到本地 outbox", {
        questionId,
        error: String(e),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async () => {
    // #9 修复：提交期间防重（原双击/连点会重复提交）
    if (locked || submitting) return;

    // 构造答案：无选项模式提交自由文本；有选项模式按选中项提交
    let answers: string[];
    if (validOptions.length === 0) {
      // M5 修复：无选项时必须有输入框，自由文本即答案
      const text = freeText.trim();
      if (!text) return;
      answers = [text];
    } else {
      if (selectedLabels.length === 0) return;
      // 选中"其他"但没填文字时，禁用提交
      if (otherRequiresText) return;
      // 选中"其他"时，将用户输入的文字作为答案
      answers = isOtherSelected
        ? selectedLabels.map((l) => (l === OTHER_LABEL ? otherText.trim() : l))
        : selectedLabels;
    }

    await submitAnswers(answers);
  };

  // 重试 outbox 中缓存的回答（不依赖当前 UI 选择状态）
  const handleRetryOutbox = async () => {
    if (!pendingOutbox || submitting) return;
    await submitAnswers(pendingOutbox.answers);
  };

  const canSubmit =
    validOptions.length === 0
      ? freeText.trim().length > 0
      : selectedLabels.length > 0 && !otherRequiresText;

  return (
    <div className="my-3 border border-blue-200 dark:border-blue-800 rounded-lg overflow-hidden bg-blue-50/50 dark:bg-blue-950/30">
      {/* 头部 */}
      <button
        onClick={() => setIsCollapsed(!isCollapsed)}
        className="w-full flex items-center justify-between px-4 py-2.5 bg-blue-100/80 dark:bg-blue-900/40 hover:bg-blue-200/60 dark:hover:bg-blue-800/40 transition-colors"
      >
        <div className="flex items-center gap-2">
          <span className="text-blue-600 dark:text-blue-400 text-sm">💬</span>
          <span className="text-sm font-medium text-blue-800 dark:text-blue-300">
            {header || t("chat.questionDefaultHeader", "请选择一个选项")}
          </span>
        </div>
        <span className="text-blue-400 dark:text-blue-500 text-xs transition-transform duration-200">
          {isCollapsed ? "▶" : "▼"}
        </span>
      </button>

      {/* 内容 */}
      {!isCollapsed && (
        <div className="px-4 py-3 space-y-3">
          {/* 问题描述 */}
          <p className="text-sm text-gray-700 dark:text-gray-300 leading-relaxed">
            {question}
          </p>

          {/* 问题二-3（2026-08-26）：回放/刷新后显示已回答摘要（恢复已提交态） */}
          {submitted && answeredFromHistory && (
            <div className="text-xs text-gray-600 dark:text-gray-400 bg-blue-100/60 dark:bg-blue-900/30 rounded-md px-3 py-2">
              <span className="font-medium text-blue-700 dark:text-blue-300">
                {t("chat.questionAnswered", "您已回答：")}
              </span>
              {answeredFromHistory}
            </div>
          )}

          {/* 选项列表 */}
          {validOptions.length > 0 ? (
            <div className="space-y-2">
              {validOptions.map((option, idx) => {
                const isSelected = selectedLabels.includes(option.label);
                return (
                  <button
                    key={`${questionId}-${idx}`}
                    onClick={() => handleToggle(option.label)}
                    disabled={locked}
                    className={`w-full text-left px-3 py-2.5 rounded-lg border text-sm transition-all ${
                      isSelected
                        ? "border-blue-500 bg-blue-100 dark:bg-blue-900/50 dark:border-blue-500 ring-1 ring-blue-400"
                        : "border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 hover:border-blue-300 dark:hover:border-blue-600"
                    } ${
                      locked ? "opacity-60 cursor-default" : "cursor-pointer"
                    }`}
                  >
                    <div className="flex items-start gap-2">
                      <span
                        className={`flex-shrink-0 w-5 h-5 rounded-full border-2 flex items-center justify-center mt-0.5 ${
                          multiSelect ? "rounded-md" : "rounded-full"
                        } ${
                          isSelected
                            ? "border-blue-500 bg-blue-500 text-white"
                            : "border-gray-300 dark:border-gray-600"
                        }`}
                      >
                        {isSelected && (
                          <span className="text-xs leading-none">✓</span>
                        )}
                      </span>
                      <div className="flex-1 min-w-0">
                        <span
                          className={`font-medium text-sm ${
                            isSelected
                              ? "text-blue-700 dark:text-blue-300"
                              : "text-gray-800 dark:text-gray-200"
                          }`}
                        >
                          {option.label}
                        </span>
                        {option.description && (
                          <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                            {option.description}
                          </p>
                        )}
                      </div>
                    </div>
                  </button>
                );
              })}

              {/* 固定"其他"选项 */}
              <button
                onClick={() => handleToggle(OTHER_LABEL)}
                disabled={locked}
                className={`w-full text-left px-3 py-2.5 rounded-lg border text-sm transition-all ${
                  isOtherSelected
                    ? "border-blue-500 bg-blue-100 dark:bg-blue-900/50 dark:border-blue-500 ring-1 ring-blue-400"
                    : "border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 hover:border-blue-300 dark:hover:border-blue-600"
                } ${locked ? "opacity-60 cursor-default" : "cursor-pointer"}`}
              >
                <div className="flex items-start gap-2">
                  <span
                    className={`flex-shrink-0 w-5 h-5 rounded-full border-2 flex items-center justify-center mt-0.5 ${
                      multiSelect ? "rounded-md" : "rounded-full"
                    } ${
                      isOtherSelected
                        ? "border-blue-500 bg-blue-500 text-white"
                        : "border-gray-300 dark:border-gray-600"
                    }`}
                  >
                    {isOtherSelected && (
                      <span className="text-xs leading-none">✓</span>
                    )}
                  </span>
                  <div className="flex-1 min-w-0">
                    <span
                      className={`font-medium text-sm ${
                        isOtherSelected
                          ? "text-blue-700 dark:text-blue-300"
                          : "text-gray-800 dark:text-gray-200"
                      }`}
                    >
                      {t("chat.questionOther", "其它")}
                    </span>
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                      {t("chat.questionOtherHint", "在下方输入您的具体内容")}
                    </p>
                  </div>
                </div>
              </button>

              {/* "其他"对应的补充输入框 */}
              {isOtherSelected && !locked && (
                <div className="pl-7 pr-1">
                  <textarea
                    value={otherText}
                    onChange={(e) => setOtherText(e.target.value)}
                    placeholder={t(
                      "chat.questionOtherPlaceholder",
                      "请输入您的具体选择（1-200 字）...",
                    )}
                    maxLength={200}
                    rows={2}
                    className="w-full px-2.5 py-2 text-sm border border-gray-200 dark:border-gray-700 rounded-md bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-200 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:border-blue-400 focus:ring-1 focus:ring-blue-400 resize-none"
                  />
                  <div className="flex items-center justify-between mt-1">
                    <span className="text-xs text-gray-400">
                      {otherText.length}/200
                    </span>
                    {otherRequiresText && (
                      <span className="text-xs text-amber-600 dark:text-amber-400">
                        {t(
                          "chat.questionOtherRequired",
                          "选中“其它”时需填写内容",
                        )}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {/* 提交后展示"其他"的内容 */}
              {submitted && isOtherSelected && otherText && (
                <div className="pl-7 pr-1 text-xs text-gray-600 dark:text-gray-400 italic">
                  {t("chat.questionYourInput", "您的输入：")}
                  {otherText.trim()}
                </div>
              )}
            </div>
          ) : (
            // M5 修复：无选项时必须有输入框 + 提交按钮，否则用户无法回应
            <div className="space-y-2">
              <textarea
                value={freeText}
                onChange={(e) => setFreeText(e.target.value)}
                placeholder={t(
                  "chat.questionFreePlaceholder",
                  "该问题未提供可选项，请在此直接输入您的回答（1-200 字）...",
                )}
                maxLength={200}
                rows={3}
                disabled={locked}
                className="w-full px-2.5 py-2 text-sm border border-gray-200 dark:border-gray-700 rounded-md bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-200 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:border-blue-400 focus:ring-1 focus:ring-blue-400 resize-none"
              />
              <div className="flex items-center justify-between">
                <span className="text-xs text-gray-400">
                  {freeText.length}/200
                </span>
                {!locked && (
                  <button
                    onClick={handleSubmit}
                    disabled={!canSubmit || submitting}
                    className="px-4 py-1.5 text-xs bg-blue-600 hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed text-white rounded-md transition-colors"
                  >
                    {submitting
                      ? t("chat.questionSubmitting", "提交中...")
                      : t("chat.questionSubmit", "提交回答")}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* 提交按钮（仅选项模式显示在下方；无选项模式按钮已内联在上方分支） */}
          {!locked && validOptions.length > 0 && (
            <div className="flex items-center gap-2 pt-1">
              <button
                onClick={handleSubmit}
                disabled={!canSubmit || submitting}
                className="px-4 py-1.5 text-xs bg-blue-600 hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed text-white rounded-md transition-colors"
              >
                {submitting
                  ? t("chat.questionSubmitting", "提交中...")
                  : multiSelect
                    ? t("chat.questionConfirmCount", {
                        count: selectedLabels.length,
                        defaultValue: "确认选择（{{count}}项）",
                      })
                    : t("chat.questionConfirm", "确认选择")}
              </button>
              {multiSelect && (
                <span className="text-xs text-gray-400">
                  {t("chat.questionMultiSelect", "可多选")}
                </span>
              )}
            </div>
          )}

          {/* 残余项 2（2026-08-26）：本地 outbox 重试提示——上次提交未成功，
              回答已保留，提供一键重试（不依赖当前 UI 选择状态） */}
          {pendingOutbox && !locked && !interrupted && (
            <div className="flex items-center justify-between gap-2 text-xs text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded px-2.5 py-2">
              <span>
                {t(
                  "chat.questionOutboxPending",
                  "⚠️ 上次提交未成功，您的回答已保留",
                )}
              </span>
              <button
                onClick={handleRetryOutbox}
                disabled={submitting}
                className="shrink-0 px-3 py-1 text-xs bg-amber-600 hover:bg-amber-700 disabled:opacity-40 disabled:cursor-not-allowed text-white rounded-md transition-colors"
              >
                {submitting
                  ? t("chat.questionSubmitting", "提交中...")
                  : t("chat.questionRetrySubmit", "重试提交")}
              </button>
            </div>
          )}

          {/* 会话中断提示（方案 1：后端已无待处理交互，块锁定不可重试） */}
          {interrupted && (
            <div className="flex items-center gap-1.5 text-xs text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded px-2.5 py-2">
              <span>⚠️</span>
              <span>
                {t(
                  "chat.questionInterrupted",
                  "会话已中断，该问题无法继续回答，请重新发起对话。",
                )}
              </span>
            </div>
          )}

          {/* 已提交提示 */}
          {submitted && !interrupted && (
            <div className="flex items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-400">
              <span>✓</span>
              <span>
                {t("chat.questionSelected", "已选择：")}
                {validOptions.length === 0
                  ? freeText.trim() || t("chat.questionEmpty", "（空）")
                  : isOtherSelected
                    ? otherText.trim() || OTHER_LABEL
                    : selectedLabels.join("、")}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default QuestionBlock;
