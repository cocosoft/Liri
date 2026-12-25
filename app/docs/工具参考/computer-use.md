# computer_use — 桌面自动化

> 工具名：`computer_use`（安全等级按 `docs/TOOLS.md` 与实际风险声明为准）

## 功能

截屏、鼠标/键盘操作与窗口管理，用于桌面场景自动化。

## 常用参数

| 参数 | 类型 | 说明 |
|---|---|---|
| `action` | string | 操作类型，如 `screenshot`、`mouseClick`、`keyboardType`、`keyCombination` |
| `x` / `y` | number | 鼠标坐标（点击类操作） |
| `text` | string | 键入文本（键盘类操作） |
| `key` | string | 组合键（如 `ctrl+c`） |

## 示例

```javascript
computer_use({ action: "screenshot" })
computer_use({ action: "mouseClick", x: 500, y: 300 })
computer_use({ action: "keyboardType", text: "Hello, Liri!" })
computer_use({ action: "keyCombination", key: "ctrl+c" })
```

## 相关文档

- 工具总览：[../TOOLS.md](../TOOLS.md)
- 工具参考索引：[index.md](index.md)
