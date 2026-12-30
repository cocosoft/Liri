/**
 * W5：扩展热键 accelerator 解析/匹配（纯函数）。
 *
 * 支持 `Ctrl+Shift+L` / `Meta+K` / `Alt+F1` 等组合；修饰键需完全一致，
 * 避免扩展热键抢占未声明的组合键。
 */

const MODIFIER_ALIASES: Record<string, "ctrl" | "shift" | "alt" | "meta"> = {
  ctrl: "ctrl",
  control: "ctrl",
  shift: "shift",
  alt: "alt",
  option: "alt",
  meta: "meta",
  cmd: "meta",
  command: "meta",
};

const KEY_ALIASES: Record<string, string> = {
  esc: "escape",
  space: " ",
  spacebar: " ",
  return: "enter",
  del: "delete",
};

export interface ParsedAccelerator {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  key: string;
}

export function parseAccelerator(
  accelerator: string,
): ParsedAccelerator | null {
  const raw = accelerator.trim();
  if (!raw) return null;
  const parts = raw.split("+").map((part) => part.trim());
  if (parts.some((part) => !part)) return null;
  const keyPart = parts[parts.length - 1]!;
  const modifiers = parts.slice(0, -1);
  const parsed: ParsedAccelerator = {
    ctrl: false,
    shift: false,
    alt: false,
    meta: false,
    key: "",
  };
  for (const modifier of modifiers) {
    const normalized = MODIFIER_ALIASES[modifier.toLowerCase()];
    if (!normalized) return null;
    parsed[normalized] = true;
  }
  const lowered = keyPart.toLowerCase();
  parsed.key = KEY_ALIASES[lowered] ?? lowered;
  return parsed;
}

export function matchesAccelerator(
  event: Pick<
    KeyboardEvent,
    "key" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey"
  >,
  accelerator: string,
): boolean {
  const parsed = parseAccelerator(accelerator);
  if (!parsed) return false;
  const eventKey = event.key.toLowerCase();
  const normalizedEventKey = KEY_ALIASES[eventKey] ?? eventKey;
  return (
    parsed.ctrl === event.ctrlKey &&
    parsed.shift === event.shiftKey &&
    parsed.alt === event.altKey &&
    parsed.meta === event.metaKey &&
    parsed.key === normalizedEventKey
  );
}
