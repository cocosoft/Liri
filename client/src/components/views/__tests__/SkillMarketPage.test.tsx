import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const tMock = vi.hoisted(() => (key: string) => key);
const toastMock = vi.hoisted(() => ({ addToast: vi.fn() }));
const skillServiceMock = vi.hoisted(() => ({
  getMarketDetail: vi.fn(),
  exportAll: vi.fn(),
  importSkillZip: vi.fn(),
  importSkills: vi.fn(),
  cloneSkill: vi.fn(),
}));
const storeState = vi.hoisted(() => ({
  searchResults: [] as Array<{
    skill: {
      id: string;
      name: string;
      description: string;
      version: string;
      author: string;
      category: string;
    };
    source: string;
  }>,
  recommended: [],
  marketInstalled: [] as unknown[],
  marketCategories: [{ id: "dev", capability: "dev", count: 1 }],
  availableSources: ["clawhub"],
  marketSource: "",
  isLoading: false,
  operatingId: null as string | null,
  error: null as string | null,
  updatingIds: new Set<string>(),
  categoryFilter: "all",
  sourceFilter: "all",
  page: 1,
  pageSize: 12,
  checkingUpdates: false,
  searchMarket: vi.fn(async () => {}),
  loadMarketInstalled: vi.fn(async () => {}),
  loadRecommended: vi.fn(async () => {}),
  loadMarketCategories: vi.fn(async () => {}),
  loadSources: vi.fn(async () => {}),
  installMarketSkill: vi.fn(async () => {}),
  uninstallMarketSkill: vi.fn(async () => {}),
  updateMarketSkill: vi.fn(async () => {}),
  updateAllMarketSkills: vi.fn(async () => {}),
  toggleMarketSkill: vi.fn(async () => {}),
  setSearchQuery: vi.fn(),
  setSourceFilter: vi.fn(),
  setMarketSource: vi.fn(),
  setCategoryFilter: vi.fn(),
  isMarketInstalled: vi.fn(() => false),
  isMarketEnabled: vi.fn(() => false),
  getMarketStats: vi.fn(() => ({
    installedTotal: 0,
    installedEnabled: 0,
    installedDisabled: 0,
    updatableCount: 0,
  })),
  hasMarketUpdates: vi.fn(() => false),
  setPage: vi.fn(),
  addCustomSource: vi.fn(async () => {}),
  removeCustomSource: vi.fn(async () => {}),
  checkUpdates: vi.fn(async () => {}),
  enableSkill: vi.fn(async () => {}),
  clearError: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: tMock }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("../../../stores/configStore", () => ({
  useConfigStore: () => ({ config: { theme: "light" } }),
}));
vi.mock("../../../stores/toastStore", () => ({
  useToastStore: () => toastMock,
}));
vi.mock("../../../services/skillService", () => ({
  skillService: skillServiceMock,
}));
vi.mock("../../../stores/skillStore", () => ({
  useSkillStore: (selector?: (s: typeof storeState) => unknown) =>
    selector ? selector(storeState) : storeState,
}));

import SkillMarketPage from "../SkillMarketPage";

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("SkillMarketPage 浏览分类（Issue #597）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    storeState.categoryFilter = "all";
    storeState.marketSource = "";
    storeState.isLoading = false;
    storeState.availableSources = ["clawhub"];
    storeState.searchResults = [];
    storeState.marketInstalled = [];
    storeState.updatingIds = new Set();
    storeState.isMarketInstalled.mockReturnValue(false);
    storeState.isMarketEnabled.mockReturnValue(false);
    storeState.hasMarketUpdates.mockReturnValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("浏览按钮携带当前分类发起搜索", async () => {
    storeState.categoryFilter = "dev";
    render(<SkillMarketPage />);
    await flush();
    fireEvent.click(screen.getByText("skill.browseMarket"));
    expect(storeState.searchMarket).toHaveBeenCalledWith("", "dev", undefined);
  });

  it("添加自定义源提交中按钮禁用且只请求一次", async () => {
    storeState.availableSources = ["clawhub", "custom-a"];
    let resolveAdd!: () => void;
    storeState.addCustomSource.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveAdd = resolve;
        }),
    );
    render(<SkillMarketPage />);
    await flush();
    fireEvent.click(screen.getByTitle("skill.addCustomSource"));
    fireEvent.change(
      screen.getByPlaceholderText("skill.sourceNamePlaceholder"),
      {
        target: { value: "hub" },
      },
    );
    fireEvent.change(
      screen.getByPlaceholderText("skill.sourceUrlPlaceholder"),
      {
        target: { value: "https://hub.example.com" },
      },
    );
    fireEvent.click(screen.getByText("skill.addSource"));
    const addButton = screen
      .getByText("skill.addSource")
      .closest("button") as HTMLButtonElement | null;
    expect(addButton?.disabled).toBe(true);
    fireEvent.click(screen.getByText("skill.addSource"));
    expect(storeState.addCustomSource).toHaveBeenCalledTimes(1);
    resolveAdd();
    await flush();
  });

  it("删除自定义源提交中按钮禁用且只请求一次", async () => {
    storeState.availableSources = ["clawhub", "custom-a"];
    let resolveRemove!: () => void;
    storeState.removeCustomSource.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveRemove = resolve;
        }),
    );
    render(<SkillMarketPage />);
    await flush();
    const removeButton = screen.getByTitle("skill.removeSource");
    fireEvent.click(removeButton);
    const afterClick = screen.getByTitle(
      "skill.removeSource",
    ) as HTMLButtonElement;
    expect(afterClick.disabled).toBe(true);
    fireEvent.click(afterClick);
    expect(storeState.removeCustomSource).toHaveBeenCalledTimes(1);
    resolveRemove();
    await flush();
  });

  it("克隆请求进行中按钮禁用且只克隆一次", async () => {
    storeState.searchResults = [
      {
        skill: {
          id: "s1",
          name: "Skill S1",
          description: "demo",
          version: "1.0.0",
          author: "tester",
          category: "dev",
        },
        source: "clawhub",
      },
    ];
    storeState.isMarketInstalled.mockReturnValue(true);
    storeState.isMarketEnabled.mockReturnValue(true);
    let resolveClone!: () => void;
    skillServiceMock.cloneSkill.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveClone = resolve;
        }),
    );
    render(<SkillMarketPage />);
    await flush();
    fireEvent.click(screen.getByText("skill.browseMarket"));
    await flush();
    fireEvent.click(screen.getByText("skill.clone"));
    const cloneButton = screen
      .getByText("skill.clone")
      .closest("button") as HTMLButtonElement | null;
    expect(cloneButton?.disabled).toBe(true);
    fireEvent.click(screen.getByText("skill.clone"));
    expect(skillServiceMock.cloneSkill).toHaveBeenCalledTimes(1);
    resolveClone();
    await flush();
    const after = screen
      .getByText("skill.clone")
      .closest("button") as HTMLButtonElement | null;
    expect(after?.disabled).toBe(false);
  });

  it("已安装列表克隆请求进行中按钮禁用且只克隆一次", async () => {
    storeState.marketInstalled = [
      {
        meta: {
          id: "s1",
          name: "Skill S1",
          version: "1.0.0",
          author: "tester",
        },
        enabled: true,
        hasUpdate: false,
      },
    ];
    let resolveClone!: () => void;
    skillServiceMock.cloneSkill.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveClone = resolve;
        }),
    );
    render(<SkillMarketPage />);
    await flush();
    fireEvent.click(screen.getByText("skill.clone"));
    const cloneButton = screen
      .getByText("skill.clone")
      .closest("button") as HTMLButtonElement | null;
    expect(cloneButton?.disabled).toBe(true);
    fireEvent.click(screen.getByText("skill.clone"));
    expect(skillServiceMock.cloneSkill).toHaveBeenCalledTimes(1);
    resolveClone();
    await flush();
    const after = screen
      .getByText("skill.clone")
      .closest("button") as HTMLButtonElement | null;
    expect(after?.disabled).toBe(false);
  });

  it("批量更新进行中禁用全部更新按钮", async () => {
    storeState.hasMarketUpdates.mockReturnValue(true);
    storeState.updatingIds = new Set(["s1"]);
    try {
      render(<SkillMarketPage />);
      await flush();
      const button = screen
        .getByText("skill.updateAll")
        .closest("button") as HTMLButtonElement | null;
      expect(button?.disabled).toBe(true);
    } finally {
      storeState.updatingIds = new Set();
      storeState.hasMarketUpdates.mockReturnValue(false);
    }
  });

  it("浏览态切换分类时重新请求远端", async () => {
    const { rerender } = render(<SkillMarketPage />);
    await flush();
    fireEvent.click(screen.getByText("skill.browseMarket"));
    storeState.searchMarket.mockClear();

    storeState.categoryFilter = "dev";
    rerender(<SkillMarketPage />);
    await flush();
    expect(storeState.searchMarket).toHaveBeenCalledWith("", "dev", undefined);
  });
});
