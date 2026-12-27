import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSyncExternalStore } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";

const tMock = vi.hoisted(() => (key: string) => key);
const toastMock = vi.hoisted(() => ({ addToast: vi.fn() }));
const skillServiceMock = vi.hoisted(() => ({
  getContent: vi.fn(),
  getFileContent: vi.fn(),
}));
const storeMock = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((listener) => listener());
  const state = {
    skills: [] as Array<Record<string, unknown>>,
    total: 0,
    selectedSkill: null as Record<string, unknown> | null,
    categories: ["dev"],
    error: null as string | null,
    loadSkills: vi.fn(async () => {}),
    loadCategories: vi.fn(async () => {}),
    createSkill: vi.fn(async () => false),
    updateSkill: vi.fn(async () => false),
    deleteSkill: vi.fn(async () => false),
    enableSkill: vi.fn(async () => false),
    disableSkill: vi.fn(async () => false),
    setSelectedSkill: vi.fn((skill: Record<string, unknown> | null) => {
      state.selectedSkill = skill;
      emit();
    }),
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const hook = Object.assign(
    () => useSyncExternalStore(subscribe, () => state),
    { getState: () => state },
  );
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
vi.mock("../../Skill/SkillDetail", async () => {
  const React = await import("react");
  return {
    default: (props: { skill: { name: string }; content?: string }) =>
      React.createElement(
        "div",
        null,
        `${props.skill.name}|${props.content ?? ""}`,
      ),
  };
});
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
    storeMock.state.skills = [];
    storeMock.state.selectedSkill = null;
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

  it("快速切换技能时旧内容响应不覆盖当前技能正文", async () => {
    const makeSkill = (id: string, name: string) => ({
      id,
      name,
      description: "",
      category: "dev",
      status: "enabled",
      source: "user",
      parameters: [],
      createdAt: 1,
      updatedAt: 1,
      usageCount: 0,
    });
    storeMock.state.skills = [
      makeSkill("skill-a", "Skill A"),
      makeSkill("skill-b", "Skill B"),
    ];
    let resolveA!: (value: unknown) => void;
    let resolveB!: (value: unknown) => void;
    skillServiceMock.getContent
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveB = resolve;
          }),
      );
    render(<SkillPage />);
    await flush();
    fireEvent.click(screen.getByText("Skill A"));
    fireEvent.click(screen.getByText("Skill B"));
    resolveB({ content: "B content" });
    await flush();
    resolveA({ content: "A content" });
    await flush();
    expect(screen.getByText("Skill B|B content")).toBeTruthy();
    expect(screen.queryByText("Skill B|A content")).toBeNull();
  });
});
