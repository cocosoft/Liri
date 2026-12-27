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
  searchResults: [],
  recommended: [],
  marketInstalled: [],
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
