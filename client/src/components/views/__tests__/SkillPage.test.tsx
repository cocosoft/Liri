import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const tMock = vi.hoisted(() => (key: string) => key);
const toastMock = vi.hoisted(() => ({ addToast: vi.fn() }));
const skillServiceMock = vi.hoisted(() => ({
  getContent: vi.fn(),
  getFileContent: vi.fn(),
}));
const storeMock = vi.hoisted(() => {
  const state = {
    skills: [],
    total: 0,
    selectedSkill: null,
    categories: ["dev"],
    error: null as string | null,
    loadSkills: vi.fn(async () => {}),
    loadCategories: vi.fn(async () => {}),
    createSkill: vi.fn(async () => false),
    updateSkill: vi.fn(async () => false),
    deleteSkill: vi.fn(async () => false),
    enableSkill: vi.fn(async () => false),
    disableSkill: vi.fn(async () => false),
    setSelectedSkill: vi.fn(),
  };
  const hook = Object.assign(() => state, {
    getState: () => state,
  });
  return { state, hook };
});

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
vi.mock("../../../stores/skillStore", () => ({
  useSkillStore: storeMock.hook,
}));
vi.mock("../../../services/skillService", () => ({
  skillService: skillServiceMock,
}));
vi.mock("../../Skill/SkillDetail", () => ({ default: () => null }));
vi.mock("../SkillMarketModal", () => ({ default: () => null }));

import SkillPage from "../SkillPage";

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

async function openEditorAndSubmit() {
  render(<SkillPage />);
  await flush();
  fireEvent.click(screen.getByRole("button", { name: /skill\.create/ }));
  fireEvent.change(screen.getByPlaceholderText("skill.namePlaceholder"), {
    target: { value: "demo" },
  });
  const selects = screen.getAllByRole("combobox");
  fireEvent.change(selects[selects.length - 1]!, {
    target: { value: "dev" },
  });
  fireEvent.click(screen.getByRole("button", { name: "skill.create" }));
  await flush();
}

describe("SkillPage 本地技能保存失败反馈（Issue #638）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storeMock.state.createSkill.mockResolvedValue(false);
  });

  it("保存失败时保留编辑器与输入内容", async () => {
    await openEditorAndSubmit();
    expect(storeMock.state.createSkill).toHaveBeenCalledTimes(1);
    expect(screen.getByPlaceholderText("skill.namePlaceholder")).toBeTruthy();
    expect(storeMock.state.loadSkills).toHaveBeenCalledTimes(1);
  });

  it("保存成功时关闭编辑器并刷新列表", async () => {
    storeMock.state.createSkill.mockResolvedValue(true);
    await openEditorAndSubmit();
    expect(screen.queryByPlaceholderText("skill.namePlaceholder")).toBeNull();
    expect(storeMock.state.loadSkills.mock.calls.length).toBeGreaterThan(1);
  });
});
