// MIT License
// Copyright (c) 2026 190615273@qq.com

import { createRef } from "react";
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { usePreviewFindShortcut } from "../../../../hooks/usePreviewFindShortcut";

function dispatchFind(
  target: EventTarget,
  init: KeyboardEventInit = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "f",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

describe("usePreviewFindShortcut（预览内 Ctrl+F）", () => {
  it("Ctrl+F / Cmd+F 打开搜索并阻止默认行为；Alt 组合与普通按键不触发", () => {
    const input = document.createElement("input");
    const ref = createRef<HTMLInputElement>();
    ref.current = input;
    const onOpen = vi.fn();
    const { unmount } = renderHook(() =>
      usePreviewFindShortcut(true, ref, onOpen),
    );

    const ctrlEvent = dispatchFind(window);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(ctrlEvent.defaultPrevented).toBe(true);

    dispatchFind(window, { ctrlKey: false, metaKey: true });
    expect(onOpen).toHaveBeenCalledTimes(2);

    dispatchFind(window, { ctrlKey: true, altKey: true });
    dispatchFind(window, { key: "g" });
    expect(onOpen).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("焦点在其他输入框时不抢快捷键；在搜索框自身时全选查询词", () => {
    const input = document.createElement("input");
    const external = document.createElement("input");
    document.body.append(input, external);
    const ref = createRef<HTMLInputElement>();
    ref.current = input;
    const selectSpy = vi.spyOn(input, "select");
    const onOpen = vi.fn();
    const { unmount } = renderHook(() =>
      usePreviewFindShortcut(true, ref, onOpen),
    );

    const externalEvent = dispatchFind(external);
    expect(onOpen).not.toHaveBeenCalled();
    expect(externalEvent.defaultPrevented).toBe(false);

    const ownEvent = dispatchFind(input);
    expect(onOpen).not.toHaveBeenCalled();
    expect(ownEvent.defaultPrevented).toBe(true);
    expect(selectSpy).toHaveBeenCalledTimes(1);
    unmount();
    input.remove();
    external.remove();
  });

  it("禁用时不注册快捷键", () => {
    const input = document.createElement("input");
    const ref = createRef<HTMLInputElement>();
    ref.current = input;
    const onOpen = vi.fn();
    const { unmount } = renderHook(() =>
      usePreviewFindShortcut(false, ref, onOpen),
    );
    const event = dispatchFind(window);
    expect(onOpen).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    unmount();
  });
});
