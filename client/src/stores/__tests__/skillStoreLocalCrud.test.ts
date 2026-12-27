import { beforeEach, describe, expect, it, vi } from "vitest";

const skillServiceMock = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  enable: vi.fn(),
  disable: vi.fn(),
  getCategories: vi.fn(),
}));

vi.mock("../../services/skillService", () => ({
  skillService: skillServiceMock,
}));

vi.mock("@/utils/handleError", () => ({
  handleClientError: vi.fn(),
  extractApiErrorMessage: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
}));

import { useSkillStore } from "../skillStore";

describe("skillStore 本地 CRUD 返回值（Issue #638）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSkillStore.setState({ error: null });
  });

  it("失败返回 false 并写入 error，成功返回 true", async () => {
    const store = useSkillStore.getState();
    const cases: Array<{
      name: string;
      service: ReturnType<typeof vi.fn>;
      call: () => Promise<boolean>;
    }> = [
      {
        name: "createSkill",
        service: skillServiceMock.create,
        call: () => store.createSkill({ name: "demo" } as never),
      },
      {
        name: "updateSkill",
        service: skillServiceMock.update,
        call: () => store.updateSkill("s1", { name: "demo" } as never),
      },
      {
        name: "deleteSkill",
        service: skillServiceMock.delete,
        call: () => store.deleteSkill("s1"),
      },
      {
        name: "enableSkill",
        service: skillServiceMock.enable,
        call: () => store.enableSkill("s1"),
      },
      {
        name: "disableSkill",
        service: skillServiceMock.disable,
        call: () => store.disableSkill("s1"),
      },
    ];
    for (const item of cases) {
      item.service.mockRejectedValueOnce(new Error(`${item.name} boom`));
      await expect(item.call()).resolves.toBe(false);
      expect(useSkillStore.getState().error).toBe(`${item.name} boom`);

      item.service.mockResolvedValueOnce(undefined);
      await expect(item.call()).resolves.toBe(true);
    }
  });
});
