import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const officeServiceMock = vi.hoisted(() => ({
  getMailStatus: vi.fn(),
  getMailConfig: vi.fn(),
  getMailInbox: vi.fn(),
  getMailSent: vi.fn(),
  searchMail: vi.fn(),
  saveMailConfig: vi.fn(),
  deleteMailConfig: vi.fn(),
  sendMail: vi.fn(),
  patchMailRead: vi.fn(),
  deleteMail: vi.fn(),
}));

vi.mock("react-router-dom", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));

vi.mock("../../../../services/officeService", () => ({
  officeService: officeServiceMock,
}));

import { useOfficeStore } from "../../../../stores/officeStore";
import OfficeMailPage from "../OfficeMailPage";

function statusEnvelope(accountCount: number) {
  return {
    ok: true,
    data: {
      code: 200,
      message: "ok",
      data: { status: "ready", accountCount, imapEnabled: true },
    },
  };
}

describe("OfficeMailPage 已配置状态判定与错误提示", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useOfficeStore.setState({
      mailConfigured: false,
      mailList: [],
      mailSentList: [],
    });
    officeServiceMock.getMailConfig.mockResolvedValue({
      ok: true,
      data: { code: 200, message: "ok", data: { accounts: [] } },
    });
    officeServiceMock.getMailInbox.mockResolvedValue({
      ok: true,
      data: { code: 200, message: "ok", data: { mails: [] } },
    });
    officeServiceMock.getMailSent.mockResolvedValue({
      ok: true,
      data: { code: 200, message: "ok", data: { mails: [] } },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("accountCount=0：显示配置表单与提示，不拉取收件箱", async () => {
    officeServiceMock.getMailStatus.mockResolvedValue(statusEnvelope(0));
    render(<OfficeMailPage />);

    await waitFor(() =>
      expect(screen.getByPlaceholderText("邮箱地址")).toBeInTheDocument(),
    );
    expect(screen.getByText("请先配置邮箱以查看邮件")).toBeInTheDocument();
    expect(officeServiceMock.getMailConfig).not.toHaveBeenCalled();
    expect(officeServiceMock.getMailInbox).not.toHaveBeenCalled();
  });

  it("accountCount=1：判定已配置并拉取收件箱", async () => {
    officeServiceMock.getMailStatus.mockResolvedValue(statusEnvelope(1));
    officeServiceMock.getMailConfig.mockResolvedValue({
      ok: true,
      data: {
        code: 200,
        message: "ok",
        data: {
          accounts: [
            { provider: "gmail", user: "a@x.com", authMethod: "password" },
          ],
        },
      },
    });
    render(<OfficeMailPage />);

    await waitFor(() =>
      expect(officeServiceMock.getMailInbox).toHaveBeenCalled(),
    );
    expect(
      screen.queryByText("请先配置邮箱以查看邮件"),
    ).not.toBeInTheDocument();
  });

  it("已发送标签页搜索：展示搜索结果而非停留在已发送列表", async () => {
    officeServiceMock.getMailStatus.mockResolvedValue(statusEnvelope(1));
    officeServiceMock.getMailInbox.mockResolvedValue({
      ok: true,
      data: { code: 200, message: "ok", data: { mails: [] } },
    });
    officeServiceMock.getMailSent.mockResolvedValue({
      ok: true,
      data: {
        code: 200,
        message: "ok",
        data: {
          mails: [
            {
              messageId: "m-sent",
              to: "b@y.com",
              subject: "旧已发送",
              sentAt: "2026-12-27T08:00:00.000Z",
            },
          ],
        },
      },
    });
    officeServiceMock.searchMail.mockResolvedValue({
      ok: true,
      data: {
        code: 200,
        message: "ok",
        data: {
          mails: [
            {
              uid: 42,
              subject: "匹配邮件",
              from: "a@x.com",
              date: "2026-12-27",
            },
          ],
        },
      },
    });
    officeServiceMock.patchMailRead.mockResolvedValue({ ok: true });
    render(<OfficeMailPage />);

    await waitFor(() =>
      expect(officeServiceMock.getMailInbox).toHaveBeenCalled(),
    );
    fireEvent.click(screen.getByRole("button", { name: /已发送/ }));
    await waitFor(() =>
      expect(officeServiceMock.getMailSent).toHaveBeenCalled(),
    );
    await waitFor(() =>
      expect(screen.getByText("旧已发送")).toBeInTheDocument(),
    );
    expect(screen.getByText(/b@y\.com/)).toBeInTheDocument();
    expect(screen.getByText(/2026-12-27T08:00:00\.000Z/)).toBeInTheDocument();

    fireEvent.click(screen.getByText("旧已发送"));
    await waitFor(() =>
      expect(screen.getByText(/收件人:/)).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: /返回列表/ }));

    fireEvent.change(screen.getByPlaceholderText("搜索邮件..."), {
      target: { value: "匹配" },
    });
    await waitFor(() =>
      expect(officeServiceMock.searchMail).toHaveBeenCalledWith("匹配"),
    );
    await waitFor(() =>
      expect(screen.getByText("匹配邮件")).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByText("匹配邮件"));
    await waitFor(() =>
      expect(officeServiceMock.patchMailRead).toHaveBeenCalledWith("42", true),
    );
    expect(screen.getByRole("button", { name: "删除" })).toBeInTheDocument();
  });

  it("读取邮箱配置失败：展示后端错误且仍拉取邮件列表", async () => {
    officeServiceMock.getMailStatus.mockResolvedValue(statusEnvelope(1));
    officeServiceMock.getMailConfig.mockResolvedValue({
      ok: false,
      error: { code: 500, message: "读取配置失败" },
    });
    render(<OfficeMailPage />);

    await waitFor(() =>
      expect(officeServiceMock.getMailInbox).toHaveBeenCalled(),
    );
    await waitFor(() =>
      expect(screen.getByText("读取配置失败")).toBeInTheDocument(),
    );
  });

  it("列表拉取失败：展示后端错误信息而非仅显示空列表", async () => {
    officeServiceMock.getMailStatus.mockResolvedValue(statusEnvelope(1));
    officeServiceMock.getMailConfig.mockResolvedValue({
      ok: true,
      data: {
        code: 200,
        message: "ok",
        data: {
          accounts: [
            { provider: "gmail", user: "a@x.com", authMethod: "password" },
          ],
        },
      },
    });
    officeServiceMock.getMailInbox.mockResolvedValue({
      ok: false,
      error: { code: 500, message: "IMAP 连接失败" },
    });
    render(<OfficeMailPage />);

    await waitFor(() =>
      expect(screen.getByText("IMAP 连接失败")).toBeInTheDocument(),
    );
  });

  it("列表拉取失败且无 message：回退通用错误文案", async () => {
    officeServiceMock.getMailStatus.mockResolvedValue(statusEnvelope(1));
    officeServiceMock.getMailConfig.mockResolvedValue({
      ok: true,
      data: {
        code: 200,
        message: "ok",
        data: {
          accounts: [
            { provider: "gmail", user: "a@x.com", authMethod: "password" },
          ],
        },
      },
    });
    officeServiceMock.getMailInbox.mockResolvedValue({
      ok: false,
      error: { code: 0 },
    });
    render(<OfficeMailPage />);

    await waitFor(() =>
      expect(screen.getByText("获取邮件失败")).toBeInTheDocument(),
    );
  });

  it("自定义邮箱重新配置：回填 SMTP/IMAP 主机端口并随保存提交", async () => {
    officeServiceMock.getMailStatus.mockResolvedValue(statusEnvelope(1));
    officeServiceMock.getMailConfig.mockResolvedValue({
      ok: true,
      data: {
        code: 200,
        message: "ok",
        data: {
          accounts: [
            {
              provider: "custom",
              user: "c@x.com",
              authMethod: "password",
              smtpHost: "smtp.c.com",
              smtpPort: 2525,
              imapHost: "imap.c.com",
              imapPort: 143,
            },
          ],
        },
      },
    });
    officeServiceMock.saveMailConfig.mockResolvedValue({
      ok: true,
      data: { code: 200, message: "ok", data: { accountCount: 1 } },
    });
    render(<OfficeMailPage />);

    await waitFor(() =>
      expect(officeServiceMock.getMailInbox).toHaveBeenCalled(),
    );
    fireEvent.click(screen.getByRole("button", { name: /配置邮箱/ }));

    await waitFor(() =>
      expect(screen.getByPlaceholderText("SMTP 主机")).toHaveValue(
        "smtp.c.com",
      ),
    );
    expect(screen.getByPlaceholderText("IMAP 主机")).toHaveValue("imap.c.com");
    expect(screen.getByPlaceholderText("587")).toHaveValue("2525");
    expect(screen.getByPlaceholderText("993")).toHaveValue("143");

    fireEvent.change(screen.getByPlaceholderText("输入邮箱密码或应用授权码"), {
      target: { value: "newpass" },
    });
    const saveButton = screen
      .getAllByRole("button")
      .find((button) => button.textContent?.trim() === "配置邮箱");
    expect(saveButton).toBeTruthy();
    fireEvent.click(saveButton!);

    await waitFor(() =>
      expect(officeServiceMock.saveMailConfig).toHaveBeenCalled(),
    );
    expect(officeServiceMock.saveMailConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "custom",
        emailAddress: "c@x.com",
        password: "newpass",
        smtpHost: "smtp.c.com",
        smtpPort: 2525,
        imapHost: "imap.c.com",
        imapPort: 143,
      }),
    );
  });

  it("保存配置失败：展示后端具体错误原因而非通用文案", async () => {
    officeServiceMock.getMailStatus.mockResolvedValue(statusEnvelope(0));
    officeServiceMock.saveMailConfig.mockResolvedValue({
      ok: false,
      error: { code: 400, message: "连接测试失败：login refused" },
    });
    render(<OfficeMailPage />);

    await waitFor(() =>
      expect(screen.getByPlaceholderText("邮箱地址")).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByPlaceholderText("邮箱地址"), {
      target: { value: "a@x.com" },
    });
    fireEvent.change(screen.getByPlaceholderText("输入邮箱密码或应用授权码"), {
      target: { value: "secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "配置邮箱" }));

    await waitFor(() =>
      expect(
        screen.getByText("连接测试失败：login refused"),
      ).toBeInTheDocument(),
    );
  });
});
