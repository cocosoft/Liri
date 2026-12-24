// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * OfficeChatPanel 当前文件上下文（Phase A）回归：
 * 上下文栏展示、自动附带引用、本次不附带、无选中文件与切换文件更新。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useOfficeStore, type FileInfo } from "../../../../stores/officeStore";
import { usePendingApprovalsStore } from "../../../../stores/pendingApprovalsStore";
import { contextRefFromFile } from "../officeContext";
import { OfficeChatPanel } from "../OfficeChatPanel";

function file(name: string, mtime = 1000): FileInfo {
  return { id: name, name, size: 2048, mtime, path: `/docs/${name}` };
}

function sendMessage(text: string) {
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: text } });
  fireEvent.submit(input.closest("form")!);
}

describe("OfficeChatPanel 当前文件上下文（Phase A）", () => {
  beforeEach(() => {
    // jsdom 未实现 scrollIntoView，消息更新时自动滚动会调用它
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    localStorage.clear();
    useOfficeStore.setState({
      chatMessages: [],
      pendingMessage: null,
      chatDirty: false,
      fileList: [],
      composerRefs: [],
      selectedFile: null,
      previewAnchor: null,
      pendingFocusAnchor: null,
      generationStatus: { active: false },
    });
  });

  afterEach(() => {
    cleanup();
    delete (Element.prototype as unknown as Record<string, unknown>)
      .scrollIntoView;
  });

  it("选中文件与锚点时展示上下文栏，发送时附带引用并持久化到消息", () => {
    const onSendMessage = vi.fn();
    useOfficeStore.setState({
      selectedFile: file("业务表.xlsx"),
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "汇总",
        range: "B2:D8",
        activeCell: "B2",
      },
    });
    render(<OfficeChatPanel onSendMessage={onSendMessage} />);

    expect(screen.getByTestId("office-context-bar")).toHaveTextContent(
      "业务表.xlsx",
    );
    expect(screen.getByTestId("office-context-anchor")).toHaveTextContent(
      "汇总!B2:D8",
    );
    expect(screen.getByRole("textbox").getAttribute("placeholder")).toContain(
      "业务表.xlsx",
    );

    sendMessage("解释这个公式");

    expect(onSendMessage).toHaveBeenCalledTimes(1);
    const [text, refs] = onSendMessage.mock.calls[0]!;
    expect(text).toBe("解释这个公式");
    expect(refs).toHaveLength(1);
    expect(refs[0].file).toMatchObject({
      name: "业务表.xlsx",
      ext: "xlsx",
      path: "/docs/业务表.xlsx",
      mtime: 1000,
    });
    expect(refs[0].anchor).toMatchObject({
      kind: "xlsx",
      sheetName: "汇总",
      range: "B2:D8",
    });

    const stored = useOfficeStore.getState().chatMessages.at(-1)!;
    expect(stored.role).toBe("user");
    expect(stored.contextRefs).toHaveLength(1);
    expect(screen.getByTestId("office-message-context-ref")).toHaveTextContent(
      "业务表.xlsx · 汇总!B2:D8",
    );
  });

  it("点击「本次不附带」后不携带引用，发送后恢复上下文栏", () => {
    const onSendMessage = vi.fn();
    useOfficeStore.setState({
      selectedFile: file("演示.pptx"),
      previewAnchor: { kind: "pptx", slideIndex: 2, slideCount: 10 },
    });
    render(<OfficeChatPanel onSendMessage={onSendMessage} />);
    expect(screen.getByTestId("office-context-anchor")).toHaveTextContent(
      "第 3 页",
    );

    fireEvent.click(screen.getByRole("button", { name: "本次不附带" }));
    expect(screen.getByTestId("office-context-bar")).toHaveTextContent(
      "已忽略当前文件上下文",
    );
    expect(screen.getByRole("textbox").getAttribute("placeholder")).not.toContain(
      "演示.pptx",
    );

    sendMessage("总结一下");

    expect(onSendMessage).toHaveBeenCalledWith("总结一下", []);
    const stored = useOfficeStore.getState().chatMessages.at(-1)!;
    expect(stored.contextRefs).toBeUndefined();
    // 发送后恢复上下文栏，便于下一条消息继续附带
    expect(screen.getByTestId("office-context-bar")).toHaveTextContent(
      "演示.pptx",
    );
  });

  it("未选中文件时不展示上下文栏，发送不携带引用", () => {
    const onSendMessage = vi.fn();
    render(<OfficeChatPanel onSendMessage={onSendMessage} />);
    expect(screen.queryByTestId("office-context-bar")).not.toBeInTheDocument();

    sendMessage("你好");
    expect(onSendMessage).toHaveBeenCalledWith("你好", []);
    expect(
      useOfficeStore.getState().chatMessages.at(-1)?.contextRefs,
    ).toBeUndefined();
  });

  it("切换文件后上下文栏与发送引用即时更新", () => {
    const onSendMessage = vi.fn();
    useOfficeStore.setState({
      selectedFile: file("旧表.xlsx"),
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "Sheet1",
      },
    });
    render(<OfficeChatPanel onSendMessage={onSendMessage} />);
    expect(screen.getByTestId("office-context-bar")).toHaveTextContent(
      "旧表.xlsx",
    );

    act(() => {
      useOfficeStore.setState({
        selectedFile: file("新文档.docx"),
        previewAnchor: null,
      });
    });
    expect(screen.getByTestId("office-context-bar")).toHaveTextContent(
      "新文档.docx",
    );
    expect(
      screen.queryByTestId("office-context-anchor"),
    ).not.toBeInTheDocument();

    sendMessage("看看这个");
    const [, refs] = onSendMessage.mock.calls[0]!;
    expect(refs[0].file).toMatchObject({
      name: "新文档.docx",
      ext: "docx",
    });
    expect(refs[0].anchor).toBeUndefined();
  });

  it("多文件引用：从文件选择浮层添加，发送时自动当前文件 + 显式引用", () => {
    const onSendMessage = vi.fn();
    const fileA = file("业务表.xlsx");
    const fileB = file("报告.docx");
    const fileC = file("演示.pptx");
    useOfficeStore.setState({
      fileList: [fileA, fileB, fileC],
      selectedFile: fileA,
      previewAnchor: null,
      composerRefs: [],
    });
    render(<OfficeChatPanel onSendMessage={onSendMessage} />);

    fireEvent.click(screen.getByTestId("office-context-add"));
    expect(screen.getByTestId("office-context-picker")).toHaveTextContent(
      "报告.docx",
    );
    const item = screen
      .getAllByTestId("office-context-picker-item")
      .find((el) => el.textContent?.includes("报告.docx"))!;
    fireEvent.click(item);

    expect(useOfficeStore.getState().composerRefs).toHaveLength(1);
    expect(screen.getByTestId("office-composer-ref")).toHaveTextContent(
      "报告.docx",
    );
    expect(screen.queryByTestId("office-context-picker")).toBeNull();

    sendMessage("对比两个文件");
    const [, refs] = onSendMessage.mock.calls[0]!;
    expect(refs.map((ref: { file: { name: string } }) => ref.file.name)).toEqual(
      ["业务表.xlsx", "报告.docx"],
    );
    expect(refs[0].source).toBe("current-file");
    expect(refs[1].source).toBe("file-picker");
    expect(useOfficeStore.getState().composerRefs).toEqual([]);
  });

  it("输入 @ 打开文件选择浮层并过滤，选中后移除 @query", () => {
    const onSendMessage = vi.fn();
    const fileA = file("业务表.xlsx");
    const fileB = file("报告.docx");
    const fileC = file("演示.pptx");
    useOfficeStore.setState({
      fileList: [fileA, fileB, fileC],
      selectedFile: fileA,
      previewAnchor: null,
      composerRefs: [],
    });
    render(<OfficeChatPanel onSendMessage={onSendMessage} />);
    const input = screen.getByRole("textbox");

    fireEvent.change(input, { target: { value: "看看@报" } });
    expect(screen.getByTestId("office-context-picker")).toHaveTextContent(
      "报告.docx",
    );
    expect(screen.getByTestId("office-context-picker")).not.toHaveTextContent(
      "演示.pptx",
    );

    fireEvent.click(screen.getByTestId("office-context-picker-item"));
    expect(input).toHaveValue("看看");
    expect(screen.getByTestId("office-composer-ref")).toHaveTextContent(
      "报告.docx",
    );
  });

  it("助手回答定位标记：可用文件渲染为 chip，点击切换文件并写入定位请求；失效/非法降级文本", () => {
    const fileA = file("业务表.xlsx");
    const fileB = file("演示.pptx");
    const content =
      '请看 [[office:业务表.xlsx#xlsx:汇总!B2:D8]]、[[office:演示.pptx#pptx:3]]、[[office:不存在.xlsx#xlsx:汇总!A1]] 和 [[office:业务表.xlsx#xlsx:汇总!bad]]';
    useOfficeStore.setState({
      fileList: [fileA, fileB],
      selectedFile: fileA,
      previewState: "success",
      pendingFocusAnchor: null,
      chatMessages: [
        { id: "a1", role: "assistant", content, timestamp: 1 },
      ],
    });
    render(<OfficeChatPanel />);

    const chips = screen.getAllByTestId("office-locator-chip");
    expect(chips).toHaveLength(2);
    expect(chips[0]).toHaveTextContent("业务表.xlsx · 汇总!B2:D8");
    expect(chips[1]).toHaveTextContent("演示.pptx · 第 3 页");
    expect(document.body).toHaveTextContent(
      "[[office:不存在.xlsx#xlsx:汇总!A1]]",
    );
    expect(document.body).toHaveTextContent(
      "[[office:业务表.xlsx#xlsx:汇总!bad]]",
    );

    fireEvent.click(chips[1]!);
    expect(useOfficeStore.getState().selectedFile?.id).toBe("演示.pptx");
    expect(useOfficeStore.getState().previewState).toBe("loading");
    expect(useOfficeStore.getState().pendingFocusAnchor).toEqual({
      fileId: "演示.pptx",
      target: { kind: "pptx", slideIndex: 2 },
    });

    fireEvent.click(screen.getAllByTestId("office-locator-chip")[0]!);
    expect(useOfficeStore.getState().selectedFile?.id).toBe("业务表.xlsx");
    expect(useOfficeStore.getState().pendingFocusAnchor).toEqual({
      fileId: "业务表.xlsx",
      target: {
        kind: "xlsx",
        sheetName: "汇总",
        range: "B2:D8",
        activeCell: "B2",
      },
    });
  });

  it("传入办公会话 ID 时在面板内联展示该会话的待审批停靠栏", () => {
    usePendingApprovalsStore.setState({
      items: [
        {
          id: "inbox-dock-1",
          title: "工具审批: officecli__officecli",
          message: 'view "C:\\test.xlsx" text',
          sessionId: "sess-dock",
          createdAt: 1,
        },
      ],
      total: 1,
      load: vi.fn().mockResolvedValue(undefined),
      reply: vi.fn().mockResolvedValue({ ok: true }),
    });
    try {
      render(<OfficeChatPanel sessionId="sess-dock" />);
      expect(screen.getByText(/待你审批/)).toHaveTextContent("待你审批（1 项）");
      expect(
        screen.getByText("工具审批: officecli__officecli"),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "仅这次执行" }),
      ).toBeInTheDocument();
    } finally {
      usePendingApprovalsStore.setState({ items: [], total: 0 });
    }
  });

  it("助手消息 updatedFiles 展示「已更新（点击查看）」并打开对应文件", () => {
    const fileA = file("业务表.xlsx");
    const fileB = file("报告.docx");
    useOfficeStore.setState({
      fileList: [fileA, fileB],
      selectedFile: fileB,
      previewState: "success",
      chatMessages: [
        {
          id: "a2",
          role: "assistant",
          content: "已更新",
          timestamp: 2,
          updatedFiles: ["业务表.xlsx"],
        },
      ],
    });
    render(<OfficeChatPanel />);

    const updated = screen.getByTestId("office-updated-file");
    expect(updated).toHaveTextContent("已更新 业务表.xlsx（点击查看）");
    fireEvent.click(updated);
    expect(useOfficeStore.getState().selectedFile?.id).toBe("业务表.xlsx");
    expect(useOfficeStore.getState().previewState).toBe("loading");
  });

  it("助手消息 updatedFiles 文件不可用时点击提示且不切换预览", () => {
    const fileB = file("报告.docx");
    useOfficeStore.setState({
      fileList: [fileB],
      selectedFile: fileB,
      previewState: "success",
      chatMessages: [
        {
          id: "a3",
          role: "assistant",
          content: "已更新",
          timestamp: 3,
          updatedFiles: ["已删除.xlsx"],
        },
      ],
    });
    render(<OfficeChatPanel />);

    fireEvent.click(screen.getByTestId("office-updated-file"));
    expect(useOfficeStore.getState().selectedFile?.id).toBe("报告.docx");
    expect(screen.getByTestId("office-updated-file-missing")).toHaveTextContent(
      "文件「已删除.xlsx」不可用（可能已删除或重命名）",
    );
  });

  it("动态快捷指令按文件类型/选区裁剪：点击设置引用并预填提示词", () => {
    const fileA = file("业务表.xlsx");
    useOfficeStore.setState({
      fileList: [fileA],
      composerRefs: [],
      selectedFile: fileA,
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "汇总",
        range: "B2:D8",
        activeCell: "B2",
      },
    });
    render(<OfficeChatPanel />);

    expect(
      screen.getAllByTestId("office-quick-action").map((el) => el.textContent),
    ).toEqual(["总结当前文件", "解释当前选区", "生成图表建议"]);
    fireEvent.click(screen.getByRole("button", { name: "解释当前选区" }));
    expect(useOfficeStore.getState().composerRefs[0]).toMatchObject({
      source: "selection",
      anchor: { kind: "xlsx", sheetName: "汇总", range: "B2:D8" },
    });
    expect(screen.getByRole("textbox")).toHaveValue(
      "请帮我解释选区「汇总!B2:D8」：",
    );

    act(() => {
      useOfficeStore.setState({
        selectedFile: fileA,
        previewAnchor: { kind: "xlsx", sheetIndex: 0, sheetName: "汇总" },
        composerRefs: [],
      });
    });
    expect(screen.queryByRole("button", { name: "解释当前选区" })).toBeNull();

    act(() => {
      useOfficeStore.setState({
        selectedFile: file("演示.pptx"),
        previewAnchor: { kind: "pptx", slideIndex: 2, slideCount: 10 },
        composerRefs: [],
      });
    });
    expect(
      screen.getByRole("button", { name: "检查当前页问题" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "检查当前页问题" }));
    expect(screen.getByRole("textbox")).toHaveValue(
      "请帮我检查第 3 页存在的问题：",
    );
    expect(useOfficeStore.getState().composerRefs[0]).toMatchObject({
      source: "selection",
      anchor: { kind: "pptx", slideIndex: 2, slideCount: 10 },
    });
  });

  it("生成中禁用引用编辑（快捷指令/引用芯片/文件选择），结束后恢复", () => {
    const fileA = file("业务表.xlsx");
    const refB = contextRefFromFile(file("报告.docx"));
    useOfficeStore.setState({
      fileList: [fileA, file("报告.docx")],
      selectedFile: fileA,
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "汇总",
        range: "B2:D8",
        activeCell: "B2",
      },
      composerRefs: [refB],
      generationStatus: { active: true },
    });
    render(<OfficeChatPanel />);

    const quick = screen.getByRole("button", { name: "解释当前选区" });
    const add = screen.getByTestId("office-context-add");
    const remove = screen.getByRole("button", { name: /移除引用 报告\.docx/ });
    expect(quick).toBeDisabled();
    expect(add).toBeDisabled();
    expect(remove).toBeDisabled();
    expect(screen.getByTestId("office-ai-thinking")).toBeInTheDocument();

    fireEvent.click(quick);
    expect(useOfficeStore.getState().composerRefs).toHaveLength(1);
    fireEvent.click(remove);
    expect(useOfficeStore.getState().composerRefs).toHaveLength(1);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "测试@" },
    });
    expect(screen.queryByTestId("office-context-picker")).toBeNull();

    act(() => {
      useOfficeStore.setState({ generationStatus: { active: false } });
    });
    expect(quick).not.toBeDisabled();
    expect(add).not.toBeDisabled();
    expect(remove).not.toBeDisabled();
    expect(screen.queryByTestId("office-ai-thinking")).toBeNull();
  });

  it("单条消息最多 5 个引用：超出展示提示，移除后恢复可添加", () => {
    const files = Array.from({ length: 6 }, (_, i) => file(`f${i}.docx`));
    const refs = files.slice(0, 5).map((item) => contextRefFromFile(item));
    useOfficeStore.setState({
      fileList: files,
      selectedFile: files[0]!,
      previewAnchor: null,
      composerRefs: refs,
    });
    render(<OfficeChatPanel />);

    expect(screen.getByTestId("office-context-limit")).toHaveTextContent(
      "单条消息最多引用 5 个文件",
    );
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "@f5" } });
    fireEvent.click(screen.getByTestId("office-context-picker-item"));
    expect(useOfficeStore.getState().composerRefs).toHaveLength(5);
    expect(screen.getByTestId("office-context-limit")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "移除引用 f0.docx" }));
    expect(useOfficeStore.getState().composerRefs).toHaveLength(4);
    expect(screen.queryByTestId("office-context-limit")).toBeNull();
  });

  it("助手消息按 Markdown 渲染并保留定位 chip 交互", () => {
    const fileA = file("业务表.xlsx");
    useOfficeStore.setState({
      fileList: [fileA],
      selectedFile: fileA,
      previewState: "success",
      chatMessages: [
        {
          id: "md1",
          role: "assistant",
          content:
            "## 表格概览\n\n**重点**：共 3 行\n\n- 条目一\n\n[[office:业务表.xlsx#xlsx:汇总!B2]]\n\n[[office:不存在.xlsx#xlsx:汇总!A1]]",
          timestamp: 1,
        },
      ],
    });
    render(<OfficeChatPanel />);

    expect(screen.getByText("表格概览")).toBeInTheDocument();
    expect(screen.queryByText(/## 表格概览/)).toBeNull();
    expect(screen.queryByText(/\*\*重点\*\*/)).toBeNull();
    expect(screen.getByText("重点").tagName).toBe("STRONG");
    expect(screen.getByText("条目一")).toBeInTheDocument();

    const chip = screen.getByTestId("office-locator-chip");
    expect(chip).toHaveTextContent("业务表.xlsx · 汇总!B2");
    fireEvent.click(chip);
    expect(useOfficeStore.getState().pendingFocusAnchor).toEqual({
      fileId: "业务表.xlsx",
      target: { kind: "xlsx", sheetName: "汇总", range: "B2", activeCell: "B2" },
    });
    expect(document.body).toHaveTextContent(
      "[[office:不存在.xlsx#xlsx:汇总!A1]]",
    );
  });
});
