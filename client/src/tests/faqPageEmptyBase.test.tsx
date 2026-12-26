import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { FAQPage } from "../components/Knowledge/FAQ/FAQPage";

const mocks = vi.hoisted(() => ({
  categories: vi.fn(),
  list: vi.fn(),
  search: vi.fn(),
}));

vi.mock("../services/faqService", () => ({
  faqService: {
    categories: mocks.categories,
    list: mocks.list,
    search: mocks.search,
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.categories.mockResolvedValue([]);
  mocks.list.mockResolvedValue({
    entries: [],
    total: 0,
    offset: 0,
    limit: 20,
  });
});

describe("FAQPage 空知识库 base 保护", () => {
  it("base 为空时不发起知识库 FAQ 请求，base 就绪后再加载", async () => {
    const view = render(<FAQPage base="" isDark={false} />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.categories).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();

    view.rerender(<FAQPage base="kb1" isDark={false} />);
    await waitFor(() =>
      expect(mocks.categories).toHaveBeenCalledWith("kb1"),
    );
    expect(mocks.list).toHaveBeenCalledWith("kb1", { category: undefined });
  });
});
