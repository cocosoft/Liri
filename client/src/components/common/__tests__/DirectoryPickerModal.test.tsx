import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const listMock = vi.hoisted(() => vi.fn());
const createMock = vi.hoisted(() => vi.fn());
vi.mock("@/services/directoryPickerService", () => ({
  directoryPickerService: { list: listMock, createDirectory: createMock },
}));

import { DirectoryPickerModal } from "../DirectoryPickerModal";

describe("DirectoryPickerModal", () => {
  beforeEach(() => {
    listMock.mockReset();
    createMock.mockReset();
  });

  it("加载初始目录，进入子目录并确认选择", async () => {
    listMock
      .mockResolvedValueOnce({
        path: "/root",
        parent: "/",
        entries: [{ name: "sub", path: "/root/sub" }],
        roots: [],
        truncated: false,
      })
      .mockResolvedValueOnce({
        path: "/root/sub",
        parent: "/root",
        entries: [],
        roots: [],
        truncated: false,
      });
    const onSelect = vi.fn();
    render(
      <DirectoryPickerModal
        open
        initialPath="/root"
        onCancel={() => {}}
        onSelect={onSelect}
      />,
    );
    await waitFor(() => expect(screen.getByText("sub")).toBeTruthy());
    fireEvent.click(screen.getByText("sub"));
    await waitFor(() =>
      expect(listMock).toHaveBeenLastCalledWith("/root/sub"),
    );
    fireEvent.click(screen.getByText("chat.workspaceChip.pickerSelect"));
    expect(onSelect).toHaveBeenCalledWith("/root/sub");
  });

  it("新建目录后重新加载", async () => {
    listMock.mockResolvedValue({
      path: "/root",
      parent: "/",
      entries: [],
      roots: [],
      truncated: false,
    });
    createMock.mockResolvedValue("/root/new");
    render(
      <DirectoryPickerModal
        open
        initialPath="/root"
        onCancel={() => {}}
        onSelect={() => {}}
      />,
    );
    await waitFor(() =>
      expect(screen.getByLabelText("chat.workspaceChip.pickerNewPlaceholder")).toBeTruthy(),
    );
    fireEvent.change(
      screen.getByLabelText("chat.workspaceChip.pickerNewPlaceholder"),
      { target: { value: "new" } },
    );
    fireEvent.click(screen.getByText("chat.workspaceChip.pickerCreate"));
    await waitFor(() =>
      expect(createMock).toHaveBeenCalledWith("/root", "new"),
    );
    await waitFor(() => expect(listMock).toHaveBeenLastCalledWith("/root/new"));
  });
});
