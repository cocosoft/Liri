/**
 * OfficeMailPage — 邮件管理子页面
 * 全宽两栏布局：左侧邮箱操作区 + 右侧邮件列表/详情
 */

import { useCallback, useState, useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { MailIcon } from "../../../assets/icons/navigation";
import { officeService } from "../../../services/officeService";
import { useOfficeStore } from "../../../stores/officeStore";
import { handleClientError } from "../../../utils/handleError";
import type { MailItem } from "../../../types/office";
import { isMailConfiguredFromStatus } from "./officeStatus";

export default function OfficeMailPage() {
  const { t } = useTranslation();
  const {
    mailConfigured,
    setMailConfigured,
    mailList,
    setMailList,
    mailSentList,
    setMailSentList,
  } = useOfficeStore();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 中性提示（如"删除实为标记已读"）——与 error 分开，不冒充错误 */
  const [notice, setNotice] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"inbox" | "sent">("inbox");
  const [showCompose, setShowCompose] = useState(false);
  /** 已配置邮箱时展开配置表单（用于修改配置） */
  const [showConfigForm, setShowConfigForm] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  /** 防抖后的搜索词（避免每次按键都发请求） */
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [selectedMail, setSelectedMail] = useState<MailItem | null>(null);
  /** issue #682：详情完整正文/附件加载状态 */
  const [mailDetail, setMailDetail] = useState<MailItem | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [attachmentDownloading, setAttachmentDownloading] = useState<
    string | null
  >(null);
  const [attachmentDownloadError, setAttachmentDownloadError] = useState<
    string | null
  >(null);
  /** 请求序号：丢弃过期的邮件列表/搜索响应 */
  const fetchSeqRef = useRef(0);

  // 配置表单
  const [provider, setProvider] = useState("gmail");
  const [authMethod, setAuthMethod] = useState("password");
  const [emailAddress, setEmailAddress] = useState("");
  const [password, setPassword] = useState("");
  const [smtpHost, setSmtpHost] = useState("");
  const [smtpPort, setSmtpPort] = useState("");
  const [imapHost, setImapHost] = useState("");
  const [imapPort, setImapPort] = useState("");

  // 写邮件表单（issue #632 / #683）
  const [mailTo, setMailTo] = useState("");
  const [mailCc, setMailCc] = useState("");
  const [mailSubject, setMailSubject] = useState("");
  const [mailBody, setMailBody] = useState("");
  const [mailMode, setMailMode] = useState<"text" | "html">("text");
  const [mailAttachments, setMailAttachments] = useState<
    { path: string; filename?: string }[]
  >([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const composeRef = useRef<HTMLDivElement>(null);
  const bodyInputRef = useRef<HTMLTextAreaElement>(null);
  /** issue #633：多邮箱账户列表 / 当前编辑账户 / 发件账户 */
  const [mailAccounts, setMailAccounts] = useState<
    Array<{
      id: string;
      provider: string;
      user: string;
      authMethod: string;
      smtpHost?: string;
      smtpPort?: number;
      imapHost?: string;
      imapPort?: number;
    }>
  >([]);
  const [editingAccountId, setEditingAccountId] = useState<string | null>(null);
  const [senderAccountId, setSenderAccountId] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    initMailPage().finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, []);

  async function initMailPage() {
    try {
      const statusRes = await officeService.getMailStatus();
      const configured = isMailConfiguredFromStatus(statusRes);
      setMailConfigured(configured);
      if (configured) {
        let configLoadError: string | null = null;
        try {
          const configRes = await officeService.getMailConfig();
          const configWrapped = configRes as
            { ok?: boolean; error?: { message?: string } } | null | undefined;
          if (!configWrapped || configWrapped.ok === false) {
            configLoadError =
              configWrapped?.error?.message ||
              t("office.mailConfigLoadError", "读取邮箱配置失败");
          }
          const data = (configRes as unknown as Record<string, unknown>)
            ?.data as Record<string, unknown>;
          const accounts = (data?.data as Record<string, unknown>)?.accounts as
            Array<Record<string, unknown>> | undefined;
          if (accounts?.length) {
            const normalizedAccounts = accounts.map((account, index) => ({
              id:
                (typeof account.id === "string" && account.id) ||
                (typeof account.user === "string" && account.user) ||
                `account-${index + 1}`,
              provider: (account.provider as string) || "gmail",
              user: (account.user as string) || "",
              authMethod: (account.authMethod as string) || "password",
              ...(typeof account.smtpHost === "string"
                ? { smtpHost: account.smtpHost }
                : {}),
              ...(typeof account.smtpPort === "number"
                ? { smtpPort: account.smtpPort }
                : {}),
              ...(typeof account.imapHost === "string"
                ? { imapHost: account.imapHost }
                : {}),
              ...(typeof account.imapPort === "number"
                ? { imapPort: account.imapPort }
                : {}),
            }));
            setMailAccounts(normalizedAccounts);
            setSenderAccountId((prev) =>
              normalizedAccounts.some((account) => account.id === prev)
                ? prev
                : normalizedAccounts[0].id,
            );
            const first = normalizedAccounts[0];
            setProvider(first.provider || "gmail");
            setAuthMethod(first.authMethod || "password");
            setEmailAddress(first.user || "");
            // 自定义邮箱重新配置需要回填非敏感连接字段，否则保存会丢失主机/端口
            setSmtpHost(first.smtpHost ?? "");
            setSmtpPort(
              typeof first.smtpPort === "number" ? String(first.smtpPort) : "",
            );
            setImapHost(first.imapHost ?? "");
            setImapPort(
              typeof first.imapPort === "number" ? String(first.imapPort) : "",
            );
          } else {
            setMailAccounts([]);
            setSenderAccountId("");
          }
        } catch (err) {
          handleClientError(err, {
            module: "views:office:OfficeMailPage",
            action: "getMailConfig",
          });
        }
        const listOk = await fetchMailList();
        if (configLoadError && listOk) setError(configLoadError);
      }
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeMailPage",
        action: "initMailPage",
      });
      setError(t("office.mailStatusError", "获取邮件状态失败"));
    }
  }

  async function fetchMailList(): Promise<boolean> {
    const seq = ++fetchSeqRef.current;
    try {
      let res: unknown;
      if (debouncedSearch) {
        res = await officeService.searchMail(debouncedSearch);
      } else if (activeTab === "inbox") {
        res = await officeService.getMailInbox();
      } else {
        res = await officeService.getMailSent();
      }
      if (seq !== fetchSeqRef.current) return false;
      const wrapped = res as
        | {
            ok?: boolean;
            error?: { message?: string };
            data?: { data?: { mails?: MailItem[] } };
          }
        | null
        | undefined;
      // httpClient 对非 2xx 返回 { ok:false, error } 而非抛错，必须显式判断
      if (!wrapped || wrapped.ok === false) {
        setError(
          wrapped?.error?.message || t("office.mailFetchError", "获取邮件失败"),
        );
        return false;
      }
      setError(null);
      const mails = wrapped.data?.data?.mails ?? [];
      if (debouncedSearch || activeTab === "inbox") setMailList(mails);
      else setMailSentList(mails);
      return true;
    } catch (err) {
      if (seq !== fetchSeqRef.current) return false;
      setError(t("office.mailFetchError", "获取邮件失败"));
      handleClientError(err, {
        module: "views:office:OfficeMailPage",
        action: "fetchMailList",
      });
      return false;
    }
  }

  /** 搜索输入防抖：300ms 后同步到 debouncedSearch */
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchQuery.trim());
    }, 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    if (mailConfigured && !loading) fetchMailList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, debouncedSearch, mailConfigured]);

  async function handleSaveConfig() {
    if (!emailAddress || !password) {
      setError(t("office.mailFieldsRequired", "邮箱地址和密码不能为空"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await officeService.saveMailConfig({
        provider,
        authMethod,
        emailAddress,
        password,
        smtpHost: smtpHost || undefined,
        smtpPort: smtpPort ? Number(smtpPort) : undefined,
        imapHost: imapHost || undefined,
        imapPort: imapPort ? Number(imapPort) : undefined,
        ...(editingAccountId ? { accountId: editingAccountId } : {}),
      });
      if ((res as unknown as Record<string, unknown>)?.ok === false) {
        const message = (res as unknown as { error?: { message?: string } })
          ?.error?.message;
        setError(message || t("office.mailConfigSaveError", "配置失败"));
      } else {
        setMailConfigured(true);
        setShowConfigForm(false);
        setEditingAccountId(null);
        setPassword("");
        setError(null);
        initMailPage();
      }
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeMailPage",
        action: "saveMailConfig",
      });
      setError(t("office.mailNetworkError", "网络错误"));
    } finally {
      setSaving(false);
    }
  }

  /** issue #633：新增邮箱账户（生成新 accountId 以保留既有账户） */
  function handleAddAccount() {
    setEditingAccountId(`acct-${Date.now()}`);
    setProvider("gmail");
    setAuthMethod("password");
    setEmailAddress("");
    setPassword("");
    setSmtpHost("");
    setSmtpPort("");
    setImapHost("");
    setImapPort("");
    setShowConfigForm(true);
    setError(null);
  }

  /** issue #633：编辑指定账户，回填非敏感字段 */
  function handleEditAccount(account: {
    id: string;
    provider: string;
    user: string;
    authMethod: string;
    smtpHost?: string;
    smtpPort?: number;
    imapHost?: string;
    imapPort?: number;
  }) {
    setEditingAccountId(account.id);
    setProvider(account.provider || "gmail");
    setAuthMethod(account.authMethod || "password");
    setEmailAddress(account.user || "");
    setPassword("");
    setSmtpHost(account.smtpHost ?? "");
    setSmtpPort(
      typeof account.smtpPort === "number" ? String(account.smtpPort) : "",
    );
    setImapHost(account.imapHost ?? "");
    setImapPort(
      typeof account.imapPort === "number" ? String(account.imapPort) : "",
    );
    setShowConfigForm(true);
    setError(null);
  }

  /** issue #633：删除指定账户（保留其它账户；删除唯一账户走后端全量清除） */
  async function handleDeleteAccount(accountId: string) {
    setSaving(true);
    setError(null);
    try {
      const res = await officeService.deleteMailConfig(accountId);
      if ((res as unknown as { ok?: boolean })?.ok === false) {
        setError(
          (res as unknown as { error?: { message?: string } })?.error
            ?.message || t("office.mailConfigDeleteError", "删除账户失败"),
        );
        return;
      }
      const remaining = (
        res as unknown as { data?: { data?: { remaining?: number } } }
      )?.data?.data?.remaining;
      if (editingAccountId === accountId) {
        setEditingAccountId(null);
        setShowConfigForm(false);
      }
      if (typeof remaining === "number" && remaining === 0) {
        setMailConfigured(false);
        setMailAccounts([]);
        setSenderAccountId("");
        setMailList([]);
        setMailSentList([]);
        setSelectedMail(null);
        setShowConfigForm(false);
        setEmailAddress("");
        setPassword("");
      } else {
        await initMailPage();
      }
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeMailPage",
        action: "deleteMailAccount",
      });
      setError(t("office.mailConfigDeleteError", "删除账户失败"));
    } finally {
      setSaving(false);
    }
  }

  /** 取消/解绑邮箱配置 */
  async function handleDeleteConfig() {
    if (
      !window.confirm(
        t("office.mailCancelConfigConfirm", "确认取消邮箱配置？此操作不可撤销"),
      )
    ) {
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await officeService.deleteMailConfig();
      if ((res as unknown as { ok?: boolean })?.ok === false) {
        setError(
          (res as unknown as { error?: { message?: string } })?.error
            ?.message || t("office.mailConfigSaveError", "配置失败"),
        );
        return;
      }
      setMailConfigured(false);
      setShowConfigForm(false);
      setMailList([]);
      setMailSentList([]);
      setSelectedMail(null);
      setEmailAddress("");
      setPassword("");
      setSmtpHost("");
      setSmtpPort("");
      setImapHost("");
      setImapPort("");
      setNotice(null);
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeMailPage",
        action: "deleteMailConfig",
      });
      setError(t("office.mailNetworkError", "网络错误"));
    } finally {
      setSaving(false);
    }
  }

  const resetCompose = useCallback(() => {
    setMailTo("");
    setMailCc("");
    setMailSubject("");
    setMailBody("");
    setMailMode("text");
    setMailAttachments([]);
    setAttachmentError(null);
  }, []);

  const closeCompose = useCallback(() => {
    setShowCompose(false);
    resetCompose();
  }, [resetCompose]);

  /** issue #683：详情页回复/转发，自动回填收件人/主题/引用原文 */
  const openReplyOrForward = useCallback(
    (mail: MailItem, mode: "reply" | "forward") => {
      const plainBody = mail.body || mail.snippet || mail.subject || "";
      const quote = `\n\n--- 原邮件 ---\n${plainBody}`;
      const originalSubject = mail.subject || "";
      if (mode === "reply") {
        const emailMatch = mail.from.match(/<([^>]+)>/);
        setMailTo((emailMatch?.[1] ?? mail.from).trim());
        setMailSubject(
          /^re:\s*/i.test(originalSubject)
            ? originalSubject
            : `Re: ${originalSubject}`,
        );
      } else {
        setMailTo("");
        setMailSubject(
          /^fwd?:\s*/i.test(originalSubject)
            ? originalSubject
            : `Fwd: ${originalSubject}`,
        );
      }
      setMailCc("");
      setMailMode("text");
      setMailBody(quote);
      setMailAttachments([]);
      setAttachmentError(null);
      setSelectedMail(null);
      setShowCompose(true);
      setTimeout(() => {
        composeRef.current?.scrollIntoView?.({
          behavior: "smooth",
          block: "nearest",
        });
        bodyInputRef.current?.focus();
      }, 0);
    },
    [],
  );

  async function handleSendMail() {
    const content = mailBody.trim();
    if (!mailTo.trim() || !mailSubject.trim() || !content) {
      setError(t("office.mailMissingFields", "收件人、主题、正文不能为空"));
      return;
    }
    setSaving(true);
    setError(null);
    const cc = mailCc
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const plainBody =
      mailMode === "html"
        ? content
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
            .replace(/<[^>]+>/g, "")
            .trim() || content
        : content;
    try {
      // G-6 修复：检查响应 ok，避免发送失败（如 400 密文 AUTH 失败）仍被当作成功
      const payload: {
        to: string;
        subject: string;
        body: string;
        cc?: string[];
        htmlBody?: string;
        attachments?: { path: string; filename?: string }[];
        accountId?: string;
      } = {
        to: mailTo.trim(),
        subject: mailSubject.trim(),
        body: plainBody,
      };
      if (cc.length > 0) payload.cc = cc;
      if (mailMode === "html") payload.htmlBody = content;
      if (mailAttachments.length > 0) payload.attachments = mailAttachments;
      if (senderAccountId) payload.accountId = senderAccountId;
      const res = await officeService.sendMail(payload);
      if (res?.ok === false) {
        setError(
          (res.error as unknown as { message?: string })?.message ||
            t("office.mailSendError", "发送失败"),
        );
        return;
      }
      setShowCompose(false);
      resetCompose();
      initMailPage();
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeMailPage",
        action: "sendMail",
      });
      setError(t("office.mailSendError", "发送失败"));
    } finally {
      setSaving(false);
    }
  }

  /** issue #632：从本机选择附件（优先使用 Tauri/桌面端提供的真实路径） */
  const handleAttachmentSelect = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      if (files.length === 0) return;
      const invalid: string[] = [];
      const next = files
        .map((file) => {
          const path = (file as File & { path?: string }).path || file.name;
          if (!path) {
            invalid.push(file.name);
            return null;
          }
          return { path, filename: file.name };
        })
        .filter(
          (item): item is { path: string; filename: string } => item !== null,
        );
      if (invalid.length > 0) {
        setAttachmentError(
          t("office.mailAttachmentInvalid", "无法读取附件路径：{{files}}", {
            files: invalid.join(", "),
          }),
        );
      } else {
        setAttachmentError(null);
      }
      if (next.length > 0) {
        setMailAttachments((prev) => {
          const seen = new Set(prev.map((item) => item.path));
          return [...prev, ...next.filter((item) => !seen.has(item.path))];
        });
      }
      e.target.value = "";
    },
    [t],
  );

  /** issue #682：加载单封邮件完整正文与附件元数据 */
  async function loadMailDetail(uid: number) {
    if (typeof officeService.getMailDetail !== "function") return;
    setDetailLoading(true);
    setDetailError(null);
    setAttachmentDownloadError(null);
    try {
      const res = await officeService.getMailDetail(String(uid));
      const wrapped = res as unknown as {
        ok?: boolean;
        error?: { message?: string };
        data?: {
          data?: { mail?: MailItem };
          mail?: MailItem;
        };
      };
      if (!wrapped || wrapped.ok === false) {
        throw new Error(
          wrapped?.error?.message ||
            t("office.mailDetailError", "读取邮件详情失败"),
        );
      }
      const detail = wrapped.data?.data?.mail ?? wrapped.data?.mail ?? null;
      if (detail) setMailDetail(detail);
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeMailPage",
        action: "loadMailDetail",
      });
      setDetailError(t("office.mailDetailError", "读取邮件详情失败"));
    } finally {
      setDetailLoading(false);
    }
  }

  function closeMailDetail() {
    setSelectedMail(null);
    setMailDetail(null);
    setDetailError(null);
    setAttachmentDownloadError(null);
    setAttachmentDownloading(null);
  }

  /** issue #682：按需下载附件并触发浏览器保存 */
  async function handleDownloadAttachment(att: {
    filename: string;
    part: string;
  }) {
    if (typeof selectedMail?.uid !== "number") return;
    setAttachmentDownloading(att.part);
    setAttachmentDownloadError(null);
    try {
      const res = await officeService.downloadMailAttachment(
        String(selectedMail.uid),
        att.part,
      );
      const wrapped = res as unknown as {
        ok?: boolean;
        error?: { message?: string };
        data?: Blob;
      };
      if (wrapped?.ok === false) {
        throw new Error(wrapped.error?.message || "download attachment failed");
      }
      const blob =
        wrapped?.data instanceof Blob ? wrapped.data : (res as unknown as Blob);
      if (
        typeof URL !== "undefined" &&
        typeof URL.createObjectURL === "function"
      ) {
        const downloadBlob =
          blob instanceof Blob ? blob : new Blob([blob as unknown as BlobPart]);
        const objectUrl = URL.createObjectURL(downloadBlob);
        const anchor = document.createElement("a");
        anchor.href = objectUrl;
        anchor.download = att.filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
      }
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeMailPage",
        action: "downloadMailAttachment",
      });
      setAttachmentDownloadError(
        t("office.mailAttachmentDownloadError", "附件下载失败"),
      );
    } finally {
      setAttachmentDownloading(null);
    }
  }

  /** 打开邮件详情，并在收件箱中标记为已读（失败仅上报，不阻塞阅读） */
  async function handleOpenMail(mail: MailItem) {
    setSelectedMail(mail);
    setMailDetail(null);
    setDetailError(null);
    setAttachmentDownloadError(null);
    if (!isInboxResult || typeof mail.uid !== "number") return;
    void loadMailDetail(mail.uid);
    try {
      const res = await officeService.patchMailRead(String(mail.uid), true);
      if ((res as { ok?: boolean })?.ok === false) {
        handleClientError(new Error("mark mail read failed"), {
          module: "views:office:OfficeMailPage",
          action: "markRead",
        });
      }
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeMailPage",
        action: "markRead",
      });
    }
  }

  async function handleDeleteMail(id: string) {
    setNotice(null);
    try {
      const res = await officeService.deleteMail(id);
      if (res?.ok === false) {
        setError(
          (res.error as unknown as { message?: string })?.message ||
            t("office.mailDeleteError", "删除失败"),
        );
        return;
      }
      // 兼容旧服务端：若 data.note 说明「未真正删除（仅标记已读）」，如实提示用户，
      // 避免只刷新列表导致用户误以为已删除、下次同步又出现。
      const note = (res as unknown as { data?: { note?: string } } | undefined)
        ?.data?.note;
      if (note) {
        setNotice(
          t("office.mailDeletedAsRead", "邮件未被真正删除（当前仅标记为已读）"),
        );
      }
      fetchMailList();
      closeMailDetail();
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeMailPage",
        action: "deleteMail",
      });
      setError(t("office.mailDeleteError", "删除失败"));
    }
  }

  /** 搜索接口只查收件箱，因此搜索结果按收件箱邮件处理动作 */
  const isInboxResult = activeTab === "inbox" || Boolean(debouncedSearch);
  /** 已发送列表（非搜索态）：展示收件人与发送时间 */
  const isSentList = activeTab === "sent" && !debouncedSearch;

  const currentMails = debouncedSearch
    ? mailList
    : activeTab === "sent"
      ? mailSentList
      : mailList;

  return (
    <div className="h-full w-full min-h-0 flex bg-white dark:bg-gray-950">
      {/* 左侧操作区 */}
      <div className="w-[280px] flex-shrink-0 border-r border-gray-200 dark:border-gray-700 flex flex-col bg-gray-50 dark:bg-gray-950">
        {/* 返回按钮 */}
        <div className="flex items-center gap-2 px-3 py-2.5 border-b border-gray-200 dark:border-gray-700">
          <Link
            to="/office"
            className="text-sm text-gray-500 dark:text-gray-400 hover:text-blue-600 dark:hover:text-blue-400 transition-colors flex items-center gap-1"
          >
            <svg
              className="w-4 h-4"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              viewBox="0 0 24 24"
            >
              <polyline points="15 18 9 12 15 6" />
            </svg>
            {t("office.backToHome", "返回")}
          </Link>
        </div>

        {/* 标题 */}
        <div className="flex items-center gap-2 px-3 py-3">
          <MailIcon className="text-blue-600 dark:text-blue-400" size={20} />
          <span className="text-sm font-semibold text-gray-900 dark:text-white">
            {t("office.mail", "邮件")}
          </span>
          <span
            className={`w-2 h-2 rounded-full flex-shrink-0 ${mailConfigured ? "bg-green-500" : "bg-red-500"}`}
            title={
              mailConfigured
                ? t("office.configured", "已配置")
                : t("office.notConfigured", "未配置")
            }
          />
        </div>

        {/* issue #633：已配置账户列表 / 新增 / 编辑 / 删除 */}
        {mailConfigured && mailAccounts.length > 0 && (
          <div className="px-2 py-2 border-b border-gray-200 dark:border-gray-700 space-y-1">
            <div className="flex items-center justify-between px-1">
              <span className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">
                {t("office.mailAccounts", "邮箱账户")}
              </span>
              <button
                type="button"
                onClick={handleAddAccount}
                className="text-xs text-blue-600 dark:text-blue-400 hover:underline"
              >
                {t("office.mailAddAccount", "添加账户")}
              </button>
            </div>
            <ul className="space-y-1">
              {mailAccounts.map((account) => (
                <li
                  key={account.id}
                  className="flex items-center justify-between gap-1 px-1 py-1 rounded border border-gray-200 dark:border-gray-700 text-xs"
                >
                  <span className="truncate" title={account.user}>
                    {account.user || account.id}
                    {account.id === senderAccountId && (
                      <span className="ml-1 text-[10px] text-blue-600 dark:text-blue-400">
                        {t("office.mailDefaultAccount", "默认")}
                      </span>
                    )}
                  </span>
                  <span className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      aria-label={`${t("office.mailEditAccount", "编辑")} ${account.user || account.id}`}
                      onClick={() => handleEditAccount(account)}
                      className="text-blue-600 dark:text-blue-400 hover:underline"
                    >
                      {t("office.mailEditAccount", "编辑")}
                    </button>
                    <button
                      type="button"
                      aria-label={`${t("office.mailDeleteAccount", "删除")} ${account.user || account.id}`}
                      onClick={() => void handleDeleteAccount(account.id)}
                      className="text-red-500 hover:underline"
                    >
                      {t("office.mailDeleteAccount", "删除")}
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* 配置区域（未配置时或已配置后点击「配置邮箱」展开时显示） */}
        {(!mailConfigured || showConfigForm) && (
          <div className="px-3 py-2 space-y-2 flex-1 overflow-y-auto">
            <h3 className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide">
              {t("office.mailConfig", "邮箱配置")}
            </h3>
            <select
              value={provider}
              onChange={(e) => setProvider(e.target.value)}
              className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-xs bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
            >
              <option value="gmail">Gmail</option>
              <option value="outlook">Outlook</option>
              <option value="custom">
                {t("office.mailProviderCustom", "SMTP/IMAP 自定义")}
              </option>
            </select>
            <input
              type="email"
              value={emailAddress}
              onChange={(e) => setEmailAddress(e.target.value)}
              placeholder={t("office.emailAddress", "邮箱地址")}
              className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-xs bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
            />
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t("office.mailPasswordPlaceholder", "密码或授权码")}
              className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-xs bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
            />
            {provider === "custom" && (
              <div className="grid grid-cols-2 gap-2">
                <input
                  value={smtpHost}
                  onChange={(e) => setSmtpHost(e.target.value)}
                  placeholder={t("office.mailSmtpHost", "SMTP 主机")}
                  className="border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-xs bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
                />
                <input
                  value={smtpPort}
                  onChange={(e) => setSmtpPort(e.target.value)}
                  placeholder="587"
                  className="border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-xs bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
                />
                <input
                  value={imapHost}
                  onChange={(e) => setImapHost(e.target.value)}
                  placeholder={t("office.mailImapHost", "IMAP 主机")}
                  className="border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-xs bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
                />
                <input
                  value={imapPort}
                  onChange={(e) => setImapPort(e.target.value)}
                  placeholder="993"
                  className="border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-xs bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
                />
              </div>
            )}
            <button
              onClick={handleSaveConfig}
              disabled={saving}
              className="w-full px-3 py-1.5 text-xs bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors"
            >
              {saving
                ? t("office.mailSaving", "保存中...")
                : t("office.mailSaveConfig", "配置邮箱")}
            </button>
            {mailConfigured && (
              <button
                onClick={() => setShowConfigForm(false)}
                className="w-full px-3 py-1.5 text-xs border border-gray-200 dark:border-gray-700 rounded-lg text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800"
              >
                {t("office.cancel", "取消")}
              </button>
            )}
          </div>
        )}

        {/* 已配置：操作按钮 */}
        {mailConfigured && (
          <div className="px-2 py-2 space-y-1">
            <button
              onClick={() => {
                setActiveTab("inbox");
                setSelectedMail(null);
              }}
              className={`w-full text-left px-2 py-1.5 text-sm rounded-lg transition-colors ${activeTab === "inbox" ? "bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-300 font-medium" : "text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"}`}
            >
              📥 {t("office.inbox", "收件箱")}
            </button>
            <button
              onClick={() => {
                setActiveTab("sent");
                setSelectedMail(null);
              }}
              className={`w-full text-left px-2 py-1.5 text-sm rounded-lg transition-colors ${activeTab === "sent" ? "bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-300 font-medium" : "text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"}`}
            >
              📤 {t("office.mailSentTab", "已发送")}
            </button>
            <div className="border-t border-gray-200 dark:border-gray-700 my-1" />
            <button
              onClick={() => {
                if (showCompose) {
                  closeCompose();
                } else {
                  resetCompose();
                  setShowCompose(true);
                  setTimeout(() => bodyInputRef.current?.focus(), 0);
                }
              }}
              className="w-full px-2 py-1.5 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
            >
              ✏️ {t("office.mailCompose", "写邮件")}
            </button>
            <button
              onClick={() => {
                fetchMailList();
              }}
              className="w-full px-2 py-1.5 text-sm text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-lg transition-colors"
            >
              🔄 {t("office.mailRefresh", "刷新")}
            </button>
            <button
              onClick={() => setShowConfigForm((v) => !v)}
              className="w-full px-2 py-1.5 text-sm text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-lg transition-colors"
              aria-expanded={showConfigForm}
            >
              ⚙️ {t("office.mailConfigLink", "配置邮箱")}
            </button>
            <button
              onClick={() => void handleDeleteConfig()}
              disabled={saving}
              className="w-full px-2 py-1.5 text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950 rounded-lg transition-colors disabled:opacity-50"
            >
              {t("office.mailCancelConfig", "取消邮箱配置")}
            </button>
          </div>
        )}

        {/* 搜索框（已配置时显示） */}
        {mailConfigured && (
          <div className="px-2 pb-2">
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t("office.mailSearchPlaceholder", "搜索邮件...")}
              className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-xs bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
            />
          </div>
        )}
      </div>

      {/* 右侧内容区 */}
      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
        {/* 错误提示 */}
        {error && (
          <div className="mx-4 mt-3 p-2 bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-700 dark:text-red-300 flex items-center justify-between">
            <span>{error}</span>
            <button onClick={() => setError(null)} className="ml-2 underline">
              {t("office.close", "关闭")}
            </button>
          </div>
        )}

        {/* 中性提示（如"删除实为标记已读"——不冒充成功/失败） */}
        {notice && (
          <div className="mx-4 mt-3 p-2 bg-amber-50 dark:bg-amber-950 border border-amber-200 dark:border-amber-800 rounded-lg text-xs text-amber-800 dark:text-amber-200 flex items-center justify-between">
            <span>{notice}</span>
            <button onClick={() => setNotice(null)} className="ml-2 underline">
              {t("office.close", "关闭")}
            </button>
          </div>
        )}

        {/* 写邮件表单（issue #632 / #683） */}
        {showCompose && (
          <div
            ref={composeRef}
            className="border-b border-gray-200 dark:border-gray-700 p-4 bg-white dark:bg-gray-900"
          >
            <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300 mb-3">
              {t("office.mailCompose", "写邮件")}
            </h3>
            <div className="space-y-2">
              {mailAccounts.length > 0 && (
                <select
                  value={senderAccountId}
                  onChange={(e) => setSenderAccountId(e.target.value)}
                  aria-label={t("office.mailFromAccount", "发件账户")}
                  className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-sm bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
                >
                  {mailAccounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.user || account.id}
                    </option>
                  ))}
                </select>
              )}
              <input
                value={mailTo}
                onChange={(e) => setMailTo(e.target.value)}
                placeholder={t("office.mailTo", "收件人")}
                type="email"
                className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-sm bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
              />
              <input
                value={mailCc}
                onChange={(e) => setMailCc(e.target.value)}
                placeholder={t("office.mailCc", "抄送（逗号分隔）")}
                aria-label={t("office.mailCc", "抄送（逗号分隔）")}
                className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-sm bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
              />
              <input
                value={mailSubject}
                onChange={(e) => setMailSubject(e.target.value)}
                placeholder={t("office.mailSubject", "主题")}
                className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-sm bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
              />
              <div className="flex items-center gap-2 text-xs">
                <span className="text-gray-500 dark:text-gray-400">
                  {t("office.mailBodyMode", "正文格式")}
                </span>
                <button
                  type="button"
                  aria-pressed={mailMode === "text"}
                  onClick={() => setMailMode("text")}
                  className={`px-2 py-0.5 rounded border ${
                    mailMode === "text"
                      ? "bg-blue-600 text-white border-blue-600"
                      : "border-gray-300 dark:border-gray-600"
                  }`}
                >
                  {t("office.mailBodyText", "纯文本")}
                </button>
                <button
                  type="button"
                  aria-pressed={mailMode === "html"}
                  onClick={() => setMailMode("html")}
                  className={`px-2 py-0.5 rounded border ${
                    mailMode === "html"
                      ? "bg-blue-600 text-white border-blue-600"
                      : "border-gray-300 dark:border-gray-600"
                  }`}
                >
                  {t("office.mailBodyHtml", "HTML")}
                </button>
              </div>
              <textarea
                ref={bodyInputRef}
                value={mailBody}
                onChange={(e) => setMailBody(e.target.value)}
                placeholder={
                  mailMode === "html"
                    ? t("office.mailHtmlPlaceholder", "HTML 正文")
                    : t("office.mailBody", "正文")
                }
                rows={4}
                className="w-full border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-sm bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
              />
              <div className="space-y-1">
                <label className="block text-xs text-gray-500 dark:text-gray-400">
                  {t("office.mailAttachments", "附件")}
                </label>
                <input
                  type="file"
                  multiple
                  aria-label={t("office.mailAttachments", "附件")}
                  onChange={handleAttachmentSelect}
                  className="block text-xs"
                />
                {attachmentError && (
                  <p className="text-xs text-red-600 dark:text-red-400">
                    {attachmentError}
                  </p>
                )}
                {mailAttachments.length > 0 && (
                  <ul className="text-xs space-y-1">
                    {mailAttachments.map((att) => (
                      <li
                        key={att.path}
                        className="flex items-center justify-between gap-2 px-2 py-1 rounded border border-gray-200 dark:border-gray-700"
                      >
                        <span className="truncate">
                          {att.filename || att.path}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setMailAttachments((prev) =>
                              prev.filter((item) => item.path !== att.path),
                            )
                          }
                          className="text-red-500 hover:underline shrink-0"
                        >
                          {t("office.mailAttachmentRemove", "移除")}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="flex gap-2">
                <button
                  onClick={handleSendMail}
                  disabled={saving}
                  className="px-3 py-1.5 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50"
                >
                  {saving
                    ? t("office.mailSending", "发送中...")
                    : t("office.mailSend", "发送")}
                </button>
                <button
                  onClick={closeCompose}
                  className="px-3 py-1.5 text-sm border border-gray-200 dark:border-gray-700 rounded-lg text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800"
                >
                  {t("office.cancel", "取消")}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 邮件列表或空状态 */}
        {!mailConfigured ? (
          <div className="flex-1 flex items-center justify-center">
            <div className="text-center text-gray-400">
              <MailIcon
                className="mx-auto mb-3 text-gray-300 dark:text-gray-600"
                size={48}
              />
              <p className="text-sm">
                {t("office.mailConfigPrompt", "请先配置邮箱以查看邮件")}
              </p>
            </div>
          </div>
        ) : selectedMail ? (
          /* 邮件详情 */
          <div className="flex-1 overflow-y-auto p-4">
            <button
              onClick={closeMailDetail}
              className="text-sm text-blue-600 dark:text-blue-400 hover:underline mb-3 inline-flex items-center gap-1"
            >
              <svg
                className="w-4 h-4"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                viewBox="0 0 24 24"
              >
                <polyline points="15 18 9 12 15 6" />
              </svg>
              {t("office.backToList", "返回列表")}
            </button>
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-1">
              {selectedMail.subject}
            </h2>
            <p className="text-sm text-gray-500 dark:text-gray-400 mb-3">
              {isSentList
                ? t("office.mailTo", "收件人")
                : t("office.mailFrom", "发件人")}
              :{" "}
              {isSentList
                ? (selectedMail.to ?? selectedMail.from)
                : selectedMail.from}{" "}
              ·{" "}
              {isSentList
                ? (selectedMail.sentAt ?? selectedMail.date)
                : selectedMail.date}
            </p>
            {detailLoading && (
              <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">
                {t("office.mailDetailLoading", "加载完整正文...")}
              </p>
            )}
            {detailError && (
              <div className="mb-2 text-xs text-red-600 dark:text-red-400 flex items-center gap-2">
                <span>{detailError}</span>
                {typeof selectedMail.uid === "number" && (
                  <button
                    type="button"
                    onClick={() => void loadMailDetail(selectedMail.uid!)}
                    className="underline"
                  >
                    {t("office.retry", "重试")}
                  </button>
                )}
              </div>
            )}
            <div className="border-t border-gray-200 dark:border-gray-700 pt-3 text-sm text-gray-800 dark:text-gray-200 whitespace-pre-wrap max-h-[60vh] overflow-y-auto">
              {mailDetail?.body ?? selectedMail.snippet ?? selectedMail.subject}
            </div>
            {(mailDetail?.attachments ?? selectedMail.attachments ?? [])
              .length > 0 && (
              <div className="mt-4 space-y-1">
                <h4 className="text-xs font-semibold text-gray-500 dark:text-gray-400">
                  {t("office.mailAttachments", "附件")}
                </h4>
                <ul className="space-y-1">
                  {(
                    mailDetail?.attachments ??
                    selectedMail.attachments ??
                    []
                  ).map((att, index) => (
                    <li
                      key={`${att.part ?? index}-${att.filename}`}
                      className="flex items-center justify-between gap-2 px-2 py-1 rounded border border-gray-200 dark:border-gray-700 text-xs"
                    >
                      <span className="truncate">
                        {att.filename}
                        {typeof att.sizeBytes === "number" && (
                          <span className="ml-1 text-gray-400">
                            ({Math.max(1, Math.round(att.sizeBytes / 1024))} KB)
                          </span>
                        )}
                      </span>
                      {att.part && (
                        <button
                          type="button"
                          disabled={attachmentDownloading === att.part}
                          onClick={() =>
                            void handleDownloadAttachment({
                              filename: att.filename,
                              part: att.part!,
                            })
                          }
                          className="text-blue-600 dark:text-blue-400 hover:underline shrink-0 disabled:opacity-50"
                        >
                          {attachmentDownloading === att.part
                            ? t("office.mailDownloading", "下载中...")
                            : t("office.mailDownload", "下载")}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
                {attachmentDownloadError && (
                  <p className="text-xs text-red-600 dark:text-red-400">
                    {attachmentDownloadError}
                  </p>
                )}
              </div>
            )}
            {/* issue #683：回复 / 转发 */}
            <div className="flex gap-2 mt-4">
              <button
                type="button"
                onClick={() =>
                  openReplyOrForward(mailDetail ?? selectedMail, "reply")
                }
                className="px-3 py-1.5 text-xs rounded-lg border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800"
              >
                {t("office.mailReply", "回复")}
              </button>
              <button
                type="button"
                onClick={() =>
                  openReplyOrForward(mailDetail ?? selectedMail, "forward")
                }
                className="px-3 py-1.5 text-xs rounded-lg border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800"
              >
                {t("office.mailForward", "转发")}
              </button>
            </div>
            {isInboxResult && (
              <button
                onClick={() =>
                  handleDeleteMail(
                    ((selectedMail as unknown as Record<string, unknown>)
                      .uid as string) || selectedMail.subject,
                  )
                }
                className="mt-4 text-xs text-red-500 hover:text-red-700"
              >
                {t("office.mailDelete", "删除")}
              </button>
            )}
          </div>
        ) : currentMails.length > 0 ? (
          /* 邮件列表 */
          <div className="flex-1 overflow-y-auto">
            <div className="divide-y divide-gray-100 dark:divide-gray-800">
              {currentMails.map((mail, i) => (
                <button
                  key={i}
                  onClick={() => void handleOpenMail(mail)}
                  className="w-full text-left flex items-center gap-3 p-3 hover:bg-gray-50 dark:hover:bg-gray-900 transition-colors"
                >
                  <MailIcon className="text-blue-500 shrink-0" size={18} />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-gray-900 dark:text-white truncate">
                      {mail.subject}
                    </div>
                    <div className="text-xs text-gray-500 dark:text-gray-400">
                      {isSentList ? (mail.to ?? mail.from) : mail.from} ·{" "}
                      {isSentList ? (mail.sentAt ?? mail.date) : mail.date}
                    </div>
                  </div>
                  {isInboxResult && (
                    <span
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDeleteMail(
                          ((mail as unknown as Record<string, unknown>)
                            .uid as string) || mail.subject,
                        );
                      }}
                      className="text-xs text-red-400 hover:text-red-600 shrink-0 px-1"
                    >
                      🗑️
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex-1 flex items-center justify-center">
            <p className="text-sm text-gray-400">
              {activeTab === "inbox" || debouncedSearch
                ? t("office.mailNoInbox", "暂无邮件")
                : t("office.mailNoSent", "暂无已发送邮件")}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
