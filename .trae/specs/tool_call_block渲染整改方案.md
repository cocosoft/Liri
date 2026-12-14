# 工具调用 Block 渲染整改方案

> 状态：**已落地**（2026-12-14 代码核对：`addStatus` 已按结构化 `statusType` 过滤内部过渡状态（`isInternalTransitionStatus`，字符串回退兼容旧后端）+ 连续重复去重，流式派生 / 渲染 / 旧构建器三处共用；契约见 `chat-status-type-contract.md`）。

## 一、问题概述

当前前端聊天界面中，工具调用（tool_call）block 渲染出大量碎片化的状态块（status block）和工具调用块（tool_call block），每工具调用产生 3 个独立 status block，信息冗余严重，UI 杂乱。

## 二、根因分析（4 层叠加）

### 根因 ①：数据源 — 后端发送 3 个粒度级别的 status chunk

每工具调用，后端发 3 个 status chunk：

| 序号 | chunk.content | 含义 |
|------|--------------|------|
| 1 | `🔧 Running tool: file_read` | 开始执行 |
| 2 | `✅ file_read completed` | 执行完成 |
| 3 | `📦 ✅ Tool file_read completed` | 工具完成（带包裹图标） |

8 次 `file_read` → 24 个 status chunk → 24 个 status block

### 根因 ②：Block 构建 — `addStatus()` 去重逻辑太弱

`chatStore.ts` 第 278-291 行，只对「连续且内容完全相同」的 status 去重。因三个 status 内容不同，全部通过。

### 根因 ③：Block 渲染 — `StatusBlock` 每个都渲染为独立 UI 卡片

`StatusBlock.tsx` 每个 status block 渲染为带边框、图标、文本、折叠箭头的完整独立组件。

### 根因 ④：组渲染 — `ToolExecutionGroup.BlockItem` 不做聚合

`ToolExecutionGroup.tsx` 第 228-266 行，`BlockItem()` 对同组内的 status 和 tool_call 逐 block switch 派发，不做聚合。同组内多个 status block 各自独立渲染为 StatusBlock。

## 三、整改方案

### 方案 A：`addStatus()` 层过滤合并（推荐，改动最小、效果最彻底）

**目标**：在 Block 构建阶段，对同一工具调用的多个 status 只保留一个最终状态 block。

**改动文件**：`client/src/stores/chatStore.ts` — `ChronologicalBlockBuilder.addStatus()`

**具体逻辑**：
1. 定义已知的 status 前缀/模式匹配规则：
   - `🔧 Running tool: xxx` → 中间态，应丢弃
   - `✅ xxx completed` → 完成态，保留（精简格式）
   - `📦 ✅ Tool xxx completed` → 完成态，应丢弃（与上一条重复）
2. 如果新 status 是中间态（Running），直接丢弃
3. 如果新 status 是完成态，检查 blocks 末尾是否已有同工具的完成态 status，若有则跳过

**伪代码**：
```typescript
addStatus(status: string): void {
  // 过滤中间态 "Running" — 不产生 block
  if (status.includes("Running tool:")) {
    return;
  }

  // 过滤冗余完成态 — "📦 ✅ Tool xxx completed" 与 "✅ xxx completed" 重复
  if (status.includes("📦") && status.includes("✅ Tool")) {
    return;
  }

  // 去重：连续相同内容的 status 合并
  const lastBlock = this.blocks[this.blocks.length - 1];
  if (lastBlock?.type === "status" && lastBlock.content === status) {
    return;
  }

  this.blocks.push({ ... });
}
```

**效果**：每工具调用 3→1 个 status block，从源头减少 24→8 个。

---

### 方案 B：`ToolExecutionGroup.BlockItem` 层聚合展示（兜底，防止未来新 status 格式再次泄露）

**目标**：在渲染时对同组内的连续 status block 做计数聚合，显示紧凑格式。

**改动文件**：`client/src/components/ChatArea/ToolExecutionGroup.tsx` — `BlockItem()`

**具体逻辑**：
1. 将 `BlockItem` 改为接收整个 blocks 数组，而非单个 block
2. 遍历 blocks，对连续的同类型 status block 做计数：
   - 同组内如果 >1 个连续 status，显示为一条汇总：`📋 status 消息 ×N`
   - 同组内如果只有 1 个 status，直接显示

**伪代码**：
```tsx
function BlockItem({ block, siblingStatusCount, ... }) {
  // 如果是 status 且同组内还有其他 status，用紧凑格式
  if (block.type === "status" && siblingStatusCount > 1) {
    return <CompactStatusLine content={block.content} count={siblingStatusCount} />;
  }
  // ... 原有 switch
}
```

**效果**：即使未来出现新的 status 格式未在 addStatus 层过滤，渲染层也能自动聚合。

---

### 方案 C：去除 `StatusBlock` 在组内的独立卡片样式（视觉优化）

**目标**：组内的 status 不再显示为带边框的独立卡片，而是显示为简洁的行内文本。

**改动文件**：`client/src/components/ChatArea/ToolExecutionGroup.tsx` — `BlockItem`

**具体逻辑**：
1. 在 `ToolExecutionGroup` 内部新增 `GroupStatusLine` 组件（不带边框，纯文本样式）
2. `BlockItem` 对 `type === "status"` 且在组内时，使用 `GroupStatusLine` 而非 `StatusBlock`

**效果**：组内 status 视觉上从「独立卡片」变为「组内状态行」，不产生边框分割。

---

## 四、推荐实施路径

| 步骤 | 方案 | 改动文件 | 风险 | 工作量 |
|------|------|---------|------|--------|
| ① | **A** — addStatus 层过滤 | `chatStore.ts` | 低（纯过滤，不影响现有 block 结构） | ~10 行 |
| ② | **C** — 组内 status 视觉优化 | `ToolExecutionGroup.tsx` | 低（仅样式变更，不涉及数据流） | ~30 行 |
| ③ | **B** — 渲染层聚合兜底 | `ToolExecutionGroup.tsx` | 中（改变 BlockItem 接口签名） | ~40 行 |

**建议优先实施 A + C**，效果已足够。B 作为可选增强，可在 A 实施后观察是否需要。

## 五、验证标准

1. ✅ 流式过程中，每个工具调用只显示 1 个折叠组（而非多个 status card 交替）
2. ✅ 组 header 显示工具名 + 参数摘要 + 状态 badge
3. ✅ 展开后看到工具调用的详细信息，而非一堆碎片化 status
4. ✅ 历史消息加载后，渲染结果与流式结束时一致
5. ✅ 工具执行失败时，错误信息在 header 直接可见
