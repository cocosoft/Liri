/**
 * CronPage 冒烟（拆子组件前的行为基线）
 *
 * 目的：CronPage 为 1400+ 行单组件（spec `file-size-debt-partition-plan.md` §48 判定 A 类可拆）。
 * 拆分**不得改变行为**，故先钉住四类可观察行为，再动结构：
 * ① 调度器状态栏三态（加载中 / 运行中 / 已停止）；
 * ② 统计卡按 status 计数；
 * ③ 搜索过滤任务列表；
 * ④ 快速模板点击 ⇒ 打开新建弹窗。
 *
 * i18n 用 key 直返（`t(key)=>key`），断言不依赖具体文案。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const storeState = {
  tasks: [] as Array<Record<string, unknown>>,
  isLoading: false,
  saving: false,
  schedulerStatus: null as null | {
    running: boolean;
    activeJobs: number;
    totalJobs: number;
    uptimeMs: number;
    deliveryLimits?: {
      minDeliveryIntervalMs: number;
      newTargetMinDeliveryIntervalMs: number;
      manualRunCooldownMs: number;
    };
  },
  statusLoading: false,
  loadTasks: vi.fn(),
  loadStatus: vi.fn(),
  toggleTask: vi.fn(),
  deleteTask: vi.fn(),
  cleanupEnded: vi.fn().mockResolvedValue(0),
  runTaskNow: vi.fn(),
  createTask: vi.fn(),
  updateTask: vi.fn(),
};

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => undefined },
}));
vi.mock("../stores/cronStore", () => ({
  useCronStore: () => storeState,
}));
vi.mock("../components/RunningTasksCard", () => ({
  default: () => <div data-testid="running-tasks" />,
}));
vi.mock("../components/Cron/CronExecutionHistory", () => ({
  default: () => <div data-testid="history" />,
}));
vi.mock("../components/common/Skeleton", () => ({
  SkeletonCard: () => <div data-testid="skeleton" />,
}));
vi.mock("../services/httpClient", () => ({
  httpLegacy: {
    get: vi.fn().mockResolvedValue({
      entries: [
        {
          agentId: "analyst",
          name: "Analyst",
          description: "分析角色",
          source: "db",
          enabled: true,
          model: null,
          canDelegate: true,
          supportBackground: false,
        },
        {
          agentId: "swarm-verifier",
          name: "Verifier",
          description: "内部编排角色",
          source: "internal",
          kind: "internal",
          enabled: true,
          model: null,
          canDelegate: false,
          supportBackground: false,
        },
      ],
    }),
    post: vi.fn().mockResolvedValue({
      schedule: {},
      nextRunAt: "2030-01-01T00:00:00.000Z",
    }),
    put: vi.fn().mockResolvedValue({}),
  },
}));

import CronPage from "../components/views/CronPage";
import { useConfigStore } from "../stores/configStore";

function task(id: string, name: string, status: string) {
  return {
    id,
    name,
    status,
    enabled: true,
    expression: "0 8 * * *",
    silent: false,
  };
}

beforeEach(() => {
  storeState.tasks = [];
  storeState.schedulerStatus = null;
  storeState.statusLoading = false;
  storeState.isLoading = false;
  storeState.createTask.mockClear();
  storeState.updateTask.mockClear();
});

describe("CronPage 冒烟", () => {
  it("调度器状态：null ⇒ 加载中文案；running ⇒ 运行中文案", () => {
    storeState.schedulerStatus = null;
    const { rerender } = render(<CronPage />);
    expect(screen.getByText("cron.schedulerStatusLoading")).toBeInTheDocument();

    storeState.schedulerStatus = {
      running: true,
      activeJobs: 2,
      totalJobs: 3,
      uptimeMs: 90_000,
    };
    rerender(<CronPage />);
    expect(screen.getByText("cron.schedulerRunning")).toBeInTheDocument();
  });

  it("统计卡按 status 计数（running / idle / error）", () => {
    storeState.tasks = [
      task("a", "alpha", "running"),
      task("b", "beta", "idle"),
      task("c", "gamma", "error"),
      task("d", "delta", "error"),
    ];
    render(<CronPage />);
    // 两张 error 卡 ⇒ 计数为 2；总数 4
    expect(screen.getByText("4")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
  });

  it("搜索框按名称过滤列表", () => {
    storeState.tasks = [task("a", "alpha", "idle"), task("b", "beta", "idle")];
    render(<CronPage />);
    expect(screen.getByText("alpha")).toBeInTheDocument();
    expect(screen.getByText("beta")).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("cron.searchPlaceholder"), {
      target: { value: "alp" },
    });
    expect(screen.getByText("alpha")).toBeInTheDocument();
    expect(screen.queryByText("beta")).toBeNull();
  });

  it("点击快速模板 ⇒ 打开新建任务弹窗", async () => {
    render(<CronPage />);
    expect(screen.queryByText(/cron\.promptLabel/)).toBeNull();

    fireEvent.click(screen.getByText("cron.quickTemplate30min"));
    expect(screen.getByText(/cron\.promptLabel/)).toBeInTheDocument();
    // 目录请求在打开弹窗后异步返回，等待其落地以避免 act 告警
    await screen.findByLabelText("cron.agentMode");
  });

  it("编辑任务：回填表单并提交 expectedUpdatedAt", async () => {
    storeState.tasks = [
      {
        ...task("a", "alpha", "idle"),
        description: "巡检",
        prompt: "巡检",
        scheduleMode: "cron",
        schedule: { kind: "cron", expr: "0 8 * * *", tz: "UTC" },
        target: { kind: "new_once" },
        updatedAt: 12345,
      },
    ];
    render(<CronPage />);

    fireEvent.click(screen.getByTitle("cron.editTask"));
    expect(await screen.findByDisplayValue("alpha")).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("cron.taskNamePlaceholder"), {
      target: { value: "beta" },
    });
    fireEvent.click(screen.getByText("cron.saveChanges"));

    await waitFor(() =>
      expect(storeState.updateTask).toHaveBeenCalledWith(
        "a",
        expect.objectContaining({
          name: "beta",
          expectedUpdatedAt: 12345,
        }),
      ),
    );
  });

  it("编辑已完成任务仅改名称时不提交 enabled", async () => {
    storeState.tasks = [
      {
        ...task("c", "gamma", "idle"),
        description: "done",
        prompt: "done",
        scheduleMode: "cron",
        schedule: { kind: "cron", expr: "0 8 * * *", tz: "UTC" },
        target: { kind: "new_once" },
        updatedAt: 12345,
        enabled: true,
        state: "completed",
      },
    ];
    render(<CronPage />);

    fireEvent.click(screen.getByTitle("cron.editTask"));
    expect(await screen.findByDisplayValue("gamma")).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("cron.taskNamePlaceholder"), {
      target: { value: "gamma-next" },
    });
    fireEvent.click(screen.getByText("cron.saveChanges"));

    await waitFor(() => expect(storeState.updateTask).toHaveBeenCalled());
    const payload = storeState.updateTask.mock.calls[0]?.[1] as Record<
      string,
      unknown
    >;
    expect(payload.name).toBe("gamma-next");
    expect(payload).not.toHaveProperty("enabled");
  });

  it("新建弹窗可选 Agent 角色并随创建提交 agentId（P2-1）", async () => {
    render(<CronPage />);
    fireEvent.click(screen.getByText("cron.quickTemplate30min"));

    const select = await screen.findByLabelText("cron.agentMode");
    // 内部编排角色不可委派 ⇒ 不出现在可选项中
    expect(screen.queryByText("Verifier")).toBeNull();

    fireEvent.change(select, { target: { value: "analyst" } });
    fireEvent.change(screen.getByPlaceholderText("cron.taskNamePlaceholder"), {
      target: { value: "nightly" },
    });
    fireEvent.change(screen.getByPlaceholderText("cron.promptPlaceholder"), {
      target: { value: "do it" },
    });
    fireEvent.click(screen.getByText("cron.create"));

    await waitFor(() =>
      expect(storeState.createTask).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "analyst" }),
      ),
    );
  });

  it("编辑冲突：保留修改草稿并显示冲突提示", async () => {
    storeState.tasks = [
      {
        ...task("a", "alpha", "idle"),
        description: "巡检",
        prompt: "巡检",
        scheduleMode: "cron",
        schedule: { kind: "cron", expr: "0 8 * * *", tz: "UTC" },
        target: { kind: "new_once" },
        updatedAt: 12345,
      },
    ];
    storeState.updateTask.mockRejectedValueOnce(
      new Error("任务已在其他位置被修改（版本冲突），请刷新后重试"),
    );
    render(<CronPage />);

    fireEvent.click(screen.getByTitle("cron.editTask"));
    await screen.findByDisplayValue("alpha");
    fireEvent.change(screen.getByPlaceholderText("cron.taskNamePlaceholder"), {
      target: { value: "beta" },
    });
    fireEvent.click(screen.getByText("cron.saveChanges"));

    await waitFor(() => expect(storeState.updateTask).toHaveBeenCalled());
    const alerts = await screen.findAllByRole("alert");
    expect(
      alerts.some((el) => el.textContent?.includes("cron.conflictKeepDraft")),
    ).toBe(true);
    expect(screen.getByDisplayValue("beta")).toBeInTheDocument();
  });

  it("立即执行在 60s 冷却内禁用并提示", () => {
    storeState.tasks = [
      { ...task("a", "alpha", "idle"), lastRun: Date.now() - 5000 },
    ];
    render(<CronPage />);
    const buttons = screen.getAllByTitle("cron.runCooldown");
    expect(
      buttons.some((button) => (button as HTMLButtonElement).disabled),
    ).toBe(true);
  });

  it("单任务删除失败时保留任务并捕获错误（不产生未处理拒绝）", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    storeState.tasks = [task("a", "alpha", "idle")];
    storeState.deleteTask.mockRejectedValueOnce(new Error("删除失败"));
    render(<CronPage />);
    fireEvent.click(screen.getByTitle("cron.deleteTask"));
    await waitFor(() =>
      expect(storeState.deleteTask).toHaveBeenCalledWith("a"),
    );
    expect(screen.getByText("alpha")).toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it("任务移除后清理失效选中 ID，批量操作栏消失", async () => {
    storeState.tasks = [task("a", "alpha", "idle"), task("b", "beta", "idle")];
    const { rerender } = render(<CronPage />);
    const checkboxes = screen.getAllByRole("checkbox");
    fireEvent.click(checkboxes[1]);
    expect(screen.getByText("cron.batchSelected")).toBeInTheDocument();

    storeState.tasks = [task("b", "beta", "idle")];
    rerender(<CronPage />);
    await waitFor(() =>
      expect(screen.queryByText("cron.batchSelected")).toBeNull(),
    );
  });

  it("已完成任务行不展示启停按钮但保留编辑", () => {
    storeState.tasks = [
      {
        ...task("c", "gamma-completed", "idle"),
        enabled: false,
        state: "completed",
        description: "done",
        prompt: "done",
        scheduleMode: "cron",
        schedule: { kind: "cron", expr: "0 8 * * *", tz: "UTC" },
        target: { kind: "new_once" },
      },
    ];
    render(<CronPage />);
    expect(screen.queryByTitle("cron.enable")).toBeNull();
    expect(screen.queryByTitle("cron.disable")).toBeNull();
    expect(screen.getByTitle("cron.editTask")).toBeInTheDocument();
  });

  it("行内立即执行失败时显示错误通知且不产生未处理拒绝", async () => {
    storeState.tasks = [task("a", "alpha", "idle")];
    storeState.runTaskNow.mockRejectedValueOnce(new Error("run failed"));
    render(<CronPage />);
    fireEvent.click(screen.getByTitle("cron.forceRun"));
    await waitFor(() =>
      expect(storeState.runTaskNow).toHaveBeenCalledWith("a"),
    );
    expect(await screen.findByText("run failed")).toBeInTheDocument();
  });

  it("行内启停失败时显示错误通知", async () => {
    storeState.tasks = [task("a", "alpha", "idle")];
    storeState.toggleTask.mockRejectedValueOnce(new Error("toggle failed"));
    render(<CronPage />);
    fireEvent.click(screen.getByTitle("cron.disable"));
    await waitFor(() =>
      expect(storeState.toggleTask).toHaveBeenCalledWith("a", false),
    );
    expect(await screen.findByText("toggle failed")).toBeInTheDocument();
  });

  it("new 目标冷却按 schedulerStatus.deliveryLimits 生效", () => {
    storeState.schedulerStatus = {
      running: true,
      activeJobs: 0,
      totalJobs: 1,
      uptimeMs: 1000,
      deliveryLimits: {
        minDeliveryIntervalMs: 60_000,
        newTargetMinDeliveryIntervalMs: 300_000,
        manualRunCooldownMs: 60_000,
      },
    };
    storeState.tasks = [
      {
        ...task("a", "alpha", "idle"),
        target: { kind: "new" },
        lastRun: Date.now() - 120_000,
      },
    ];
    render(<CronPage />);
    const buttons = screen.getAllByTitle("cron.runCooldown");
    expect(
      buttons.some((button) => (button as HTMLButtonElement).disabled),
    ).toBe(true);
  });

  it("轻量纯模型目标提交 executionMode=lightweight", async () => {
    render(<CronPage />);
    fireEvent.click(screen.getByText("cron.quickTemplate30min"));
    fireEvent.change(await screen.findByLabelText("cron.targetLabel"), {
      target: { value: "lightweight" },
    });
    fireEvent.change(screen.getByPlaceholderText("cron.taskNamePlaceholder"), {
      target: { value: "lightweight-job" },
    });
    fireEvent.change(screen.getByPlaceholderText("cron.promptPlaceholder"), {
      target: { value: "run lightweight" },
    });
    fireEvent.click(screen.getByText("cron.create"));
    await waitFor(() =>
      expect(storeState.createTask).toHaveBeenCalledWith(
        expect.objectContaining({ executionMode: "lightweight" }),
      ),
    );
  });

  it("任务行展示执行目标与轻量模式标识", () => {
    storeState.tasks = [
      {
        ...task("a", "alpha", "idle"),
        target: { kind: "new_once" },
        executionMode: "lightweight",
      },
    ];
    render(<CronPage />);
    expect(
      screen.getAllByText(/cron\.targetLightweight/).length,
    ).toBeGreaterThan(0);
  });

  it("创建前预览下次运行时间", async () => {
    render(<CronPage />);
    fireEvent.click(screen.getByText("cron.quickTemplate30min"));
    expect(
      await screen.findByText(/cron\.previewNextRun/, {}, { timeout: 2000 }),
    ).toBeInTheDocument();
  });

  it("Once 模式支持日期与秒并随创建提交 atDate/atSecond", async () => {
    render(<CronPage />);
    fireEvent.click(screen.getByText("cron.quickTemplate30min"));
    fireEvent.click(await screen.findByText("cron.scheduleAt"));
    fireEvent.change(screen.getByLabelText("cron.atDateLabel"), {
      target: { value: "2099-01-02" },
    });
    fireEvent.change(screen.getByLabelText("cron.atSecondLabel"), {
      target: { value: "45" },
    });
    fireEvent.change(screen.getByPlaceholderText("cron.taskNamePlaceholder"), {
      target: { value: "once-job" },
    });
    fireEvent.change(screen.getByPlaceholderText("cron.promptPlaceholder"), {
      target: { value: "run once" },
    });
    fireEvent.click(screen.getByText("cron.create"));

    await waitFor(() =>
      expect(storeState.createTask).toHaveBeenCalledWith(
        expect.objectContaining({
          scheduleMode: "at",
          atDate: "2099-01-02",
          atSecond: "45",
        }),
      ),
    );
  });

  it("展示任务时区与应用时区标识", () => {
    storeState.tasks = [
      {
        ...task("a", "alpha", "idle"),
        schedule: { kind: "cron", expr: "0 8 * * *", tz: "Asia/Shanghai" },
        scheduleDisplay: "0 8 * * *",
      },
    ];
    render(<CronPage />);
    expect(screen.getAllByText(/Asia\/Shanghai/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/cron\.appTimezone/).length).toBeGreaterThan(0);
  });

  it("定时任务时区跟随应用设置，不提供任务级时区输入", async () => {
    const prev = useConfigStore.getState().config;
    useConfigStore.setState({
      config: { ...prev, timezone: "America/New_York" },
    });
    try {
      render(<CronPage />);
      expect(screen.getAllByText(/cron\.appTimezone/).length).toBeGreaterThan(
        0,
      );
      expect(screen.getAllByText(/America\/New_York/).length).toBeGreaterThan(
        0,
      );
      fireEvent.click(screen.getByText("cron.quickTemplate30min"));
      expect(
        await screen.findByText("cron.timezoneFollowsApp"),
      ).toBeInTheDocument();
      expect(screen.queryByPlaceholderText("Asia/Shanghai")).toBeNull();
    } finally {
      useConfigStore.setState({ config: prev });
    }
  });

  it("生命周期筛选：ended 只显示已结束任务", () => {
    storeState.tasks = [
      { ...task("a", "alpha", "idle"), enabled: true },
      { ...task("b", "beta", "idle"), enabled: false },
      {
        ...task("c", "gamma", "idle"),
        enabled: false,
        state: ["comp", "leted"].join(""),
      },
    ];
    render(<CronPage />);
    fireEvent.change(screen.getByLabelText("cron.statusFilter"), {
      target: { value: "ended" },
    });
    expect(screen.getByText("gamma")).toBeInTheDocument();
    expect(screen.queryByText("alpha")).toBeNull();
    expect(screen.queryByText("beta")).toBeNull();
  });

  it("生命周期筛选：failed 只显示失败任务且不归入 paused（issue #2331）", () => {
    storeState.tasks = [
      { ...task("a", "alpha", "idle"), enabled: true },
      { ...task("b", "beta", "idle"), enabled: false, status: "error" },
      { ...task("c", "gamma", "idle"), enabled: false },
    ];
    render(<CronPage />);
    fireEvent.change(screen.getByLabelText("cron.statusFilter"), {
      target: { value: "failed" },
    });
    expect(screen.getByText("beta")).toBeInTheDocument();
    expect(screen.queryByText("alpha")).toBeNull();
    expect(screen.queryByText("gamma")).toBeNull();

    fireEvent.change(screen.getByLabelText("cron.statusFilter"), {
      target: { value: "pausedJobs" },
    });
    expect(screen.getByText("gamma")).toBeInTheDocument();
    expect(screen.queryByText("beta")).toBeNull();
  });

  it("清理已结束任务入口调用 cleanupEnded", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    storeState.cleanupEnded.mockResolvedValueOnce(2);
    render(<CronPage />);
    fireEvent.click(screen.getByText("cron.cleanupEnded"));
    await waitFor(() => expect(storeState.cleanupEnded).toHaveBeenCalled());
    confirmSpy.mockRestore();
  });

  it("编辑后点遮罩关闭再点新建，表单重置为空（issue #2277）", async () => {
    storeState.tasks = [
      {
        ...task("a", "alpha", "idle"),
        description: "巡检",
        prompt: "巡检指令",
        scheduleMode: "cron",
        schedule: { kind: "cron", expr: "0 8 * * *", tz: "UTC" },
        target: { kind: "new_once" },
        updatedAt: 12345,
      },
    ];
    render(<CronPage />);
    fireEvent.click(screen.getByTitle("cron.editTask"));
    expect(await screen.findByDisplayValue("alpha")).toBeInTheDocument();

    const overlay = document.querySelector(".fixed.inset-0");
    expect(overlay).not.toBeNull();
    fireEvent.click(overlay!);

    fireEvent.click(screen.getByText("cron.newTask"));
    const nameInput = await screen.findByPlaceholderText(
      "cron.taskNamePlaceholder",
    );
    expect((nameInput as HTMLInputElement).value).toBe("");
    const promptInput = screen.getByPlaceholderText("cron.promptPlaceholder");
    expect((promptInput as HTMLInputElement).value).toBe("");
  });
});
