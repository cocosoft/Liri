# Liri 工具帮助文档

本文档介绍 Liri 常用工具及其使用方法；内置工具全集（85 个）见 `STATUS.md` 与 `/v1/tools`，精选说明见 [工具参考](工具参考/index.md)。

---

## 文件操作工具

### file_read - 读取文件内容

**描述**: 读取指定文件的内容。

**输入参数**:
- `file_path` (string, 必需): 要读取的文件路径

**使用示例**:
```javascript
// 读取单个文件
file_read({ file_path: "./src/index.ts" })

// 读取配置文件
file_read({ file_path: "./config.json" })
```

**返回**: 文件的文本内容

---

### file_write - 写入文件内容

**描述**: 将内容写入指定的文件。如果文件不存在则创建，如果存在则覆盖。

**输入参数**:
- `file_path` (string, 必需): 要写入的文件路径
- `content` (string, 必需): 要写入的内容

**使用示例**:
```javascript
// 写入文本文件
file_write({
  file_path: "./output.txt",
  content: "Hello, Liri!"
})

// 写入JSON配置
file_write({
  file_path: "./config.json",
  content: JSON.stringify({ name: "Liri" }, null, 2)
})
```

---

### file_delete - 删除单个文件

**描述**: 删除单个普通文件（与 `file_write` 对称）。绝对路径按原样使用，相对路径解析到会话工作目录；不支持目录删除，受保护路径/越界路径由权限闸与审批控制。

**输入参数**:
- `file_path` (string, 必需): 要删除的文件路径

**使用示例**:
```javascript
file_delete({ file_path: "./tmp-output.txt" })
```

**返回**: 删除回执（含实际删除的绝对路径）；失败为错误说明

---

### FileEditTool - 编辑文件

**描述**: 对文件进行精确编辑，支持搜索替换功能。

**输入参数**:
- `file_path` (string, 必需): 要编辑的文件路径
- `search` (string, 必需): 要搜索的内容
- `replace` (string, 必需): 替换后的内容

**使用示例**:
```javascript
FileEditTool({
  file_path: "./src/index.ts",
  search: "const oldValue = 1;",
  replace: "const newValue = 2;"
})
```

---

### GlobTool - 文件模式匹配

**描述**: 根据 glob 模式查找匹配的文件。

**输入参数**:
- `pattern` (string, 必需): glob 模式（如 `**/*.ts`）
- `options` (object, 可选): 额外的匹配选项

**使用示例**:
```javascript
// 查找所有 TypeScript 文件
GlobTool({ pattern: "**/*.ts" })

// 查找 src 目录下的所有文件
GlobTool({ pattern: "src/**/*" })

// 查找配置文件
GlobTool({ pattern: "**/*.json" })
```

---

### todo_write - 待办事项管理

**描述**: 管理待办事项列表，支持创建、更新和完成待办事项。

**输入参数**:
- `operation` (string, 必需): 操作类型 (`add`, `done`, `remove`, `list`)
- `content` (string, 可选): 待办事项内容（用于 add 操作）
- `index` (number, 可选): 待办事项索引（用于 done, remove 操作）

**使用示例**:
```javascript
// 添加待办
todo_write({ operation: "add", content: "完成项目文档" })

// 标记完成
todo_write({ operation: "done", index: 0 })

// 移除待办
todo_write({ operation: "remove", index: 1 })

// 查看列表
todo_write({ operation: "list" })
```

---

## 系统命令工具

### bash - 执行 Shell 命令

**描述**: 在系统 shell 中执行命令，包含安全检查。

**输入参数**:
- `command` (string, 必需): 要执行的命令
- `timeout` (number, 可选): 超时时间（毫秒）

**使用示例**:
```javascript
// 执行简单命令
bash({ command: "ls -la" })

// 执行 npm 命令
bash({ command: "npm run build" })

// 带超时
bash({ command: "sleep 5", timeout: 10000 })
```

**安全特性**:
- 阻止危险命令
- 环境变量污染检测
- Unicode 零宽字符注入防护

---

## 网络请求工具

### web_fetch - 获取网页内容

**描述**: 从 URL 获取网页内容、API 响应或其他 HTTP 资源。

**输入参数**:
- `url` (string, 必需): 目标 URL
- `options` (object, 可选): 请求选项（method, headers, body 等）

**使用示例**:
```javascript
// 获取网页内容
web_fetch({ url: "https://example.com" })

// 获取 API 数据
web_fetch({
  url: "https://api.github.com/repos/test/repo",
  options: { headers: { "Accept": "application/json" } }
})
```

---

### web_search - 网络搜索

**描述**: 搜索网络信息，用于查找当前事件、事实、文档或任何需要最新互联网资源的主题。

**输入参数**:
- `query` (string, 必需): 搜索查询词
- `count` (number, 可选): 返回结果数量（默认 5）

**使用示例**:
```javascript
// 搜索技术文档
web_search({ query: "TypeScript handbook" })

// 搜索新闻
web_search({ query: "latest AI developments", count: 10 })
```

---

## AI/代理工具

### Agent - 创建子代理

**描述**: 创建一个专门的子代理来执行特定任务。

**输入参数**:
- `task` (string, 必需): 子代理要执行的任务描述
- `prompt` (string, 可选): 给子代理的提示词
- `model` (string, 可选): 使用的 AI 模型

**使用示例**:
```javascript
// 创建代码审查子代理
Agent({
  task: "审查这段代码并找出潜在问题",
  prompt: "使用严格的代码审查标准"
})

// 创建研究子代理
Agent({
  task: "研究 React Server Components",
  model: "your-model-id"
})
```

---

### Skill - 执行技能

**描述**: 执行一个已注册的技能。

**输入参数**:
- `name` (string, 必需): 技能名称
- `args` (object, 可选): 技能参数

**使用示例**:
```javascript
// 执行翻译技能
Skill({
  name: "translate",
  args: { text: "Hello", target: "中文" }
})

// 执行代码生成技能
Skill({
  name: "codegen",
  args: { description: "生成一个 React 组件" }
})
```

---

### distill_repro - 失败会话最小复现

**描述**: 将失败会话转成最小可复现用例：提取失败前最后一条用户消息到首个异常事件的最小窗口，生成离线断言脚本与依赖文件哈希快照；产物写入受管 temp 目录（不修改生产测试）。

**输入参数**:
- `sessionId` (string, 可选): 目标会话 ID（缺省使用当前会话）
- `fromSeq` (number, 可选): 事件范围起点 seq
- `toSeq` (number, 可选): 事件范围终点 seq

**使用示例**:
```javascript
distill_repro({ sessionId: "session_xxx" })
```

**返回**: JSON：`{ ok, reason?, dir?, fixturePath?, assertScriptPath?, failure?, eventCount, dependencyCount }`

---

## 任务管理工具

### task_list - 长任务清单（创建/查询/更新）

**描述**: 长任务清单统一入口（按 `op` 分派；省略 `op` 时按只读 `get` 处理）。后台任务输出/停止见 `task_output` / `task_stop`。

**输入参数**:
- `op` (string, 可选): 操作类型：`create`（建清单）| `get`（查询）| `update`（改状态）
- `tasks` (array, 可选): `op=create` 时的任务项数组（字符串或 `{description}` 对象）
- `task_id` (string, 可选): `op=update` 时要更新的任务 ID
- `status` (string, 可选): `op=update` 时的新状态（合法取值以工具校验为准）

**使用示例**:
```javascript
task_list({ op: "create", tasks: ["完成用户认证模块", "补充集成测试"] })
task_list({ op: "get" })
task_list({ op: "update", task_id: "task_123", status: "completed" })
```

---

### task_output - 读取后台任务输出

**描述**: 读取指定任务的输出内容；可选择阻塞等待任务完成。

**输入参数**:
- `task_id` (string, 必需): 要获取输出的任务 ID
- `block` (boolean, 可选): 是否阻塞等待任务完成（默认 `false`）
- `timeout` (number, 可选): 超时时间（毫秒，默认 30000，最大 300000）

**使用示例**:
```javascript
task_output({ task_id: "task_123", block: true, timeout: 30000 })
```

---

### task_stop - 停止任务

**描述**: 通过任务 ID 停止正在运行的后台任务。

**输入参数**:
- `task_id` (string, 必需): 要停止的任务 ID
- `force` (boolean, 可选): 是否强制停止（立即杀死）

**使用示例**:
```javascript
task_stop({ task_id: "task_123" })
```

---

## 其他工具

### grep - 文本搜索

**描述**: 在文件中搜索匹配特定模式的行。

**输入参数**:
- `pattern` (string, 必需): 要搜索的正则表达式模式
- `files` (string 或 string[], 必需): 要搜索的文件
- `options` (object, 可选): 搜索选项（ignoreCase, wholeWord 等）

**使用示例**:
```javascript
// 搜索函数调用
grep({
  pattern: "console\\.log",
  files: "**/*.ts"
})

// 搜索并忽略大小写
grep({
  pattern: "TODO",
  files: ["./src/index.ts", "./src/utils.ts"],
  options: { ignoreCase: true }
})
```

---

### ask_user_question - 用户问答

**描述**: 向用户提出多项选择题。

**输入参数**:
- `question` (string, 必需): 问题内容
- `options` (string[], 必需): 选项列表
- `multi_select` (boolean, 可选): 是否允许多选（默认 false）

**使用示例**:
```javascript
ask_user_question({
  question: "请选择您的偏好设置：",
  options: ["黑暗模式", "明亮模式", "跟随系统"],
  multi_select: false
})
```

---

### brief - 生成会话摘要

**描述**: 生成当前会话的摘要总结。

**输入参数**: 无

**使用示例**:
```javascript
brief({})
```

**返回**: 会话的简要摘要

---

### SleepTool - 延迟执行

**描述**: 延迟执行指定的时间（毫秒）。

**输入参数**:
- `duration` (number, 必需): 延迟时间（毫秒）

**使用示例**:
```javascript
// 延迟 2 秒
SleepTool({ duration: 2000 })

// 延迟 5 秒
SleepTool({ duration: 5000 })
```

---

### MonitorTool - 系统监控

**描述**: 监控系统状态和性能指标。

**输入参数**: 无

**使用示例**:
```javascript
MonitorTool({})
```

**返回**: 系统监控信息和性能指标

---

### ComputerUseTool - 桌面自动化

**描述**: 控制桌面操作系统执行截图、鼠标操作、键盘输入、剪贴板访问和窗口管理。跨平台支持 Windows、macOS 和 Linux。

**输入参数**:
- `action` (string, 必需): 操作类型，可选值：
  - `screenshot` - 全屏截图
  - `mouseMove` - 移动鼠标（需 x, y）
  - `mouseClick` - 鼠标点击（可选 x, y, button）
  - `mouseDoubleClick` - 鼠标双击（可选 x, y）
  - `mouseRightClick` - 鼠标右键（可选 x, y）
  - `mouseScroll` - 滚轮滚动（需 deltaX, deltaY）
  - `getMousePos` - 获取鼠标位置
  - `keyboardType` - 键盘输入（需 text）
  - `keyPress` - 按键（需 key）
  - `keyCombination` - 组合键（需 key，如 `ctrl+c`）
  - `mouseDown` - 鼠标按下（可选 button）
  - `mouseUp` - 鼠标释放（可选 button）
  - `drag` - 拖拽（需 startX, startY, x, y）
  - `zoom` - 区域截图（需 x, y, deltaX, deltaY）
  - `getClipboard` - 读取剪贴板
  - `setClipboard` - 写入剪贴板（需 text）
  - `getWindows` - 获取窗口列表
  - `getFrontmostWindow` - 获取前台窗口
  - `getDisplaySize` - 获取主显示器尺寸
  - `getAllDisplays` - 获取所有显示器信息
  - `launchApp` - 启动应用（需 text）
  - `keyHold` - 长按按键（需 key, durationMs）
- `x` (number, 可选): X 坐标
- `y` (number, 可选): Y 坐标
- `startX` (number, 可选): 拖拽起始 X
- `startY` (number, 可选): 拖拽起始 Y
- `text` (string, 可选): 文本内容
- `key` (string, 可选): 按键名或组合键表达式
- `button` (string, 可选): 鼠标按钮 `left` / `right` / `middle`（默认 `left`）
- `deltaX` (number, 可选): 水平滚动量或区域宽度
- `deltaY` (number, 可选): 垂直滚动量或区域高度
- `quality` (number, 可选): 截图质量 0-1（默认 0.75）
- `durationMs` (number, 可选): 按键保持时长（毫秒）

**使用示例**:
```javascript
// 截图
computer_use({ action: "screenshot" })

// 移动鼠标并点击
computer_use({ action: "mouseClick", x: 500, y: 300 })

// 键盘输入
computer_use({ action: "keyboardType", text: "Hello, Liri!" })

// 组合键
computer_use({ action: "keyCombination", key: "ctrl+c" })
```

**平台要求与注意事项**:

| 平台 | 依赖 | 备注 |
|------|------|------|
| Windows | PowerShell（内置） | 无需额外安装 |
| macOS | 系统内置工具 | 需授权屏幕录制和辅助功能权限 |
| Linux | xdotool, xclip, imagemagick, wmctrl | 仅支持 X11 会话 |

详细说明请参阅 [工具参考/computer-use.md](工具参考/computer-use.md)。

---

### voice_input - 语音输入

**描述**: 将语音转换为文本（录音、音频文件转写、实时字幕与唤醒词管理）。语音能力配置见 [语音文档](语音/语音生成功.md)。

**输入参数**:
- `action` (string, 必需): 操作类型：`start`、`stop`、`check`、`transcribeFile`、`partial`（录音中实时字幕）、`wakeStatus`、`wakeStart`、`wakeStop`
- `language` (string, 可选): 识别语言
- `inputPath` (string, 可选): 待转写音频文件绝对路径（文件转写场景必填）
- `segment` (boolean, 可选): 是否按静音切段（长音频建议开启，默认 `true`）
- `wakeWords` (string[], 可选): 唤醒词列表（唤醒相关操作可选）

---

## 工具使用技巧

### 1. 组合使用工具

多个工具可以组合使用来完成复杂任务：

```javascript
// 示例：读取文件、搜索内容、创建任务
[
  file_read({ file_path: "./src/index.ts" }),
  grep({ pattern: "TODO", files: "**/*.ts" }),
  TaskCreate({ title: "处理 TODO 事项" })
]
```

### 2. 错误处理

工具执行可能失败，建议进行错误处理：

```javascript
try {
  const content = await file_read({ file_path: "./data.json" });
  // 处理内容
} catch (error) {
  console.error("读取文件失败:", error.message);
}
```

### 3. 异步执行

部分工具支持异步执行和进度回调：

```javascript
bash({
  command: "npm run build",
  onProgress: (data) => console.log("进度:", data)
})
```

---

**文档版本**: v1.0
**最后更新**: 2026-05-04

---

## 其余内置工具速查

> 以下为当前工具注册表中尚未展开到上文详细章节的内置工具，摘要来自 `app/prompts/zh-CN/tool-descriptions.json`（`bun run lint:doc-tools` 要求新增工具必须在此登记标题）；完整参数定义以 `app/prompts/zh-CN/tool-params.json` 为准。

### agents_list - 列出当前活跃的子代理（运行态投影）与 spawn 暂停状态。可按类型/状态过滤并分页；只读，不启动也不停止代理。

列出当前活跃的子代理（运行态投影）与 spawn 暂停状态。可按类型/状态过滤并分页；只读，不启动也不停止代理。

### audio_play - Play audio files directly in the chat conversation.

Play audio files directly in the chat conversation.

### broadcast - 向一个或全部通道发送消息。支持单通道发送、向所有已启用通道广播、主页通道消息，以及话题回复。

向一个或全部通道发送消息。支持单通道发送、向所有已启用通道广播、主页通道消息，以及话题回复。

### browser - 自动化 Chrome 浏览器与网页交互

自动化 Chrome 浏览器与网页交互

### browser_vision - 对当前浏览器页面截图，并使用视觉 AI 分析。返回 AI 分析结果和可选的截图路径。

对当前浏览器页面截图，并使用视觉 AI 分析。返回 AI 分析结果和可选的截图路径。

### camera - 摄像头采集工具：枚举摄像头设备、拍照或限时录像（输出到本地文件，调用前会请求授权）

摄像头采集工具：枚举摄像头设备、拍照或限时录像（输出到本地文件，调用前会请求授权）

### canvas - Create and manipulate visual canvases.

Create and manipulate visual canvases.

### channel - Unified channel management tool.

Unified channel management tool.

### clipboard - Read or write system clipboard content.

Read or write system clipboard content.

### code_analysis - 分析代码结构、质量和依赖关系

分析代码结构、质量和依赖关系

### code_run - 在受限沙箱中执行 TypeScript 编排代码。代码不得包含任何 import/require 语句；能力通过全局 liriRuntime API（callTool/readContext/writeOutput/emitEvent/done）提供。进程 cwd 是临时沙箱目录，访问项目文件请用 liriRun…

在受限沙箱中执行 TypeScript 编排代码。代码不得包含任何 import/require 语句；能力通过全局 liriRuntime API（callTool/readContext/writeOutput/emitEvent/done）提供。进程 cwd 是临时沙箱目录，访问项目文件请用 liriRun…

### config - Manage application configuration

Manage application configuration

### context_compact - 请求压缩当前会话的较早历史并交出一份结构化交接摘要（在下一轮推理前生效）。

请求压缩当前会话的较早历史并交出一份结构化交接摘要（在下一轮推理前生效）。仅当上下文占用较高或需要整理历史时使用。需长期保留的事实先写入文件或 knowledge_save/笔记/todo_write，再把阶段结论交给本工具的 summary（建议包含：目标/约束/已完成/进行中/阻塞/关键决策/下一步/关键上下文）。不传 summary 则由系统生成摘要。

### create_project - 创建一个新项目，用于跟踪复杂任务。当用户明确表达"创建项目/管理任务/追踪进度"意图时调用。

创建一个新项目，用于跟踪复杂任务。当用户明确表达"创建项目/管理任务/追踪进度"意图时调用。

### cron - 定时任务统一入口（op 分派）：op="create" 新建 cron/interval/at 任务；op="list" 列出任务；op="stop" 暂停或恢复（需 action=pauseresume）；op="delete" 删除任务。省略 op 时按只读的 list 处理。

定时任务统一入口（op 分派）：op="create" 新建 cron/interval/at 任务；op="list" 列出任务；op="stop" 暂停或恢复（需 action=pauseresume）；op="delete" 删除任务。省略 op 时按只读的 list 处理。

### doc_generate - 创建并填充 Office 文档（.docx/.xlsx/.pptx）或 HTML 页面（.html）。当用户要求"创建文档"、"生成周报"、"写一份会议纪要"、"导出为 docx"、"导出为 html"时必须调用此工具。传入 Markdown 格式的内容（标题 、列表 -、段落、表格 ），自动生成格式化的文档。内…

创建并填充 Office 文档（.docx/.xlsx/.pptx）或 HTML 页面（.html）。当用户要求"创建文档"、"生成周报"、"写一份会议纪要"、"导出为 docx"、"导出为 html"时必须调用此工具。传入 Markdown 格式的内容（标题 、列表 -、段落、表格 ），自动生成格式化的文档。内…

### file_convert - Convert file to Markdown format, convert locally to .docx/.pdf/.pptx, convert PDF to Office (.docx/.xlsx/.pptx), or recalculate .xlsx formulas (no LLM involv…

Convert file to Markdown format, convert locally to .docx/.pdf/.pptx, convert PDF to Office (.docx/.xlsx/.pptx), or recalculate .xlsx formulas (no LLM involv…

### http_probe - 探测本机/显式允许的开发 HTTP 服务（默认仅回环）。返回状态码、响应头与截断后的响应体；用于自测本地后端 API，替代被安全门拦截的 curl。

探测本机/显式允许的开发 HTTP 服务（默认仅回环）。返回状态码、响应头与截断后的响应体；用于自测本地后端 API，替代被安全门拦截的 curl。

### image - Edit images with operations: resize, crop, rotate, flip, add watermark, adjust brightness/contrast/saturation, convert format, or grayscale.

Edit images with operations: resize, crop, rotate, flip, add watermark, adjust brightness/contrast/saturation, convert format, or grayscale.

### image_analysis - Analyze image content including metadata, colors, OCR text recognition, object detection, visual description (vision), and image similarity.

Analyze image content including metadata, colors, OCR text recognition, object detection, visual description (vision), and image similarity.

### image_display - Display/preview images directly in the chat conversation.

Display/preview images directly in the chat conversation.

### image_generate - Generate AI images from text descriptions (prompts).

Generate AI images from text descriptions (prompts).

### image_svg_generate - Generate SVG vector graphics using LLM.

Generate SVG vector graphics using LLM.

### kanban - Manage Kanban cards (persisted in the local SQLite kanbancards table, shared with the Kanban UI).

Manage Kanban cards (persisted in the local SQLite kanbancards table, shared with the Kanban UI).

### knowledge_delete - Delete a knowledge base document by title or path.

Delete a knowledge base document by title or path.

### knowledge_export - Export all knowledge base documents to a directory.

Export all knowledge base documents to a directory.

### knowledge_import - Import knowledge base documents from a directory (Markdown files) or a JSON export file.

Import knowledge base documents from a directory (Markdown files) or a JSON export file.

### knowledge_restore - Restore a knowledge document to a previous version from its snapshot history.

Restore a knowledge document to a previous version from its snapshot history.

### knowledge_save - 将内容保存到用户知识库。用户要求保存文章/网页资料/知识/归档内容/记住某资料时使用。参数：title（标题）+ content（内容）。保存成功或内容已存在时任务即完成，直接向用户确认结果，不要重复调用本工具。

将内容保存到用户知识库。用户要求保存文章/网页资料/知识/归档内容/记住某资料时使用。参数：title（标题）+ content（内容）。保存成功或内容已存在时任务即完成，直接向用户确认结果，不要重复调用本工具。

### knowledge_search - Search and retrieve documents from the knowledge base.

Search and retrieve documents from the knowledge base.

### knowledge_snapshots - List all saved snapshot versions of a knowledge document.

List all saved snapshot versions of a knowledge document.

### knowledge_write - Create or update a knowledge base document.

Create or update a knowledge base document.

### list_peers - 发现本地peer（UDS socket）或远程会话（bridge）。用于查找可连接的Agent进程。

发现本地peer（UDS socket）或远程会话（bridge）。用于查找可连接的Agent进程。

### lsp - Language Server Protocol 工具，提供代码智能提示/定义跳转/引用/诊断/格式化/重命名等能力。当目标文件在磁盘上时（绝大多数情况），必须优先使用 filepath 而非 document —— 避免模型背诵数千行源码导致 output token 爆炸、JSON 截断与上下文溢出。

Language Server Protocol 工具，提供代码智能提示/定义跳转/引用/诊断/格式化/重命名等能力。当目标文件在磁盘上时（绝大多数情况），必须优先使用 filepath 而非 document —— 避免模型背诵数千行源码导致 output token 爆炸、JSON 截断与上下文溢出。

### mcp_auth - Manage OAuth authentication for registered MCP servers.

Manage OAuth authentication for registered MCP servers.

### mcp_resource - 列出并读取已连接 MCP（Model Context Protocol）服务器的资源和提示词

列出并读取已连接 MCP（Model Context Protocol）服务器的资源和提示词

### mcp_tool - Connect to MCP (Model Context Protocol) servers and use external tools.

Connect to MCP (Model Context Protocol) servers and use external tools.

### music - Edit and manipulate audio/music files.

Edit and manipulate audio/music files.

### notebook - Notebook工具，支持创建、编辑和执行混合代码和文档

Notebook工具，支持创建、编辑和执行混合代码和文档

### pdf - Generate simple PDF documents from text content, or convert a local file directly to PDF, or edit/organize existing PDFs (merge / split / extractpages / rota…

Generate simple PDF documents from text content, or convert a local file directly to PDF, or edit/organize existing PDFs (merge / split / extractpages / rota…

### plan - 创建、管理和执行计划

创建、管理和执行计划

### powershell - Windows 执行 PowerShell。仅支持单条命令或单条管道；控制流（if/foreach/for/while/switch/try）、 重定向、$()/反引号被拒。判断/循环拆成多条命令或用 Where-Object/Select-Object 管道。

Windows 执行 PowerShell。仅支持单条命令或单条管道；控制流（if/foreach/for/while/switch/try）、 重定向、$()/反引号被拒。判断/循环拆成多条命令或用 Where-Object/Select-Object 管道。

### read_project_file - 读取项目文件夹中的文件内容。传入项目 ID 和相对路径，返回文件内容。仅允许读取项目 sandbox 内的文件。

读取项目文件夹中的文件内容。传入项目 ID 和相对路径，返回文件内容。仅允许读取项目 sandbox 内的文件。

### recall_memory - 查询记忆。默认（auto）有会话上下文时查当前会话、否则查全局长期记忆；可用 scope 显式选择 session/team/global/all（global 含梦境沉淀、PDCA 复盘等跨会话结论；team 为团队记忆）。需要回顾用户偏好/历史结论/项目沉淀时使用。

查询记忆。默认（auto）有会话上下文时查当前会话、否则查全局长期记忆；可用 scope 显式选择 session/team/global/all（global 含梦境沉淀、PDCA 复盘等跨会话结论；team 为团队记忆）。需要回顾用户偏好/历史结论/项目沉淀时使用。

### repl - 交互式编程环境，支持多种编程语言

交互式编程环境，支持多种编程语言

### save_conversation - 将对话摘要保存到文件。当用户希望保存或记录当前对话时使用。

将对话摘要保存到文件。当用户希望保存或记录当前对话时使用。

### send_message - 向另一个代理发送消息

向另一个代理发送消息

### sessions - 统一的会话管理工具。可列出会话、查询状态、查看历史、派生会话、发送消息以及删除会话。

统一的会话管理工具。可列出会话、查询状态、查看历史、派生会话、发送消息以及删除会话。

### sessions_yield - 在委派的子代理完成期间，将当前轮次交还给会话，以便等待它们的结果；之后该轮次会带着这些结果继续。这是唯一能交还轮次的工具 —— sessions 工具负责管理会话，不能交还轮次。

在委派的子代理完成期间，将当前轮次交还给会话，以便等待它们的结果；之后该轮次会带着这些结果继续。这是唯一能交还轮次的工具 —— sessions 工具负责管理会话，不能交还轮次。

### skill_run - 在平台沙箱内执行已登记的可执行技能包（~/.pyapp/skills-executable/<name/skill.json）。默认关闭（EXECUTABLESKILLS=false）；启用后每次调用仍需审批。

在平台沙箱内执行已登记的可执行技能包（~/.pyapp/skills-executable/<name/skill.json）。默认关闭（EXECUTABLESKILLS=false）；启用后每次调用仍需审批。

### team_create - 创建一个新的多Agent swarm团队，用于协调多个Agent协作完成任务。

创建一个新的多Agent swarm团队，用于协调多个Agent协作完成任务。

### team_delete - 解散一个swarm团队并清理相关资源。

解散一个swarm团队并清理相关资源。

### tool_search - 搜索工具。当需要使用的工具未出现在当前工具列表中（延迟加载，或因本轮任务裁剪而不可见）时，用此工具按关键词或 "select:<toolname" 查找。命中项附描述与必填参数；未命中时给出原因（notregistered / declaredunregistered / archived / capabilit…

搜索工具。当需要使用的工具未出现在当前工具列表中（延迟加载，或因本轮任务裁剪而不可见）时，用此工具按关键词或 "select:<toolname" 查找。命中项附描述与必填参数；未命中时给出原因（notregistered / declaredunregistered / archived / capabilit…

### trace_recording - 查询 AI API 调用追踪记录和统计信息。可获取录制状态、统计数据、最近调用记录，以及导出追踪数据。

查询 AI API 调用追踪记录和统计信息。可获取录制状态、统计数据、最近调用记录，以及导出追踪数据。

### tts - Convert text to speech using neural voices.

Convert text to speech using neural voices.

### tungsten - Manage terminal sessions (Tungsten).

Manage terminal sessions (Tungsten).

### vfs - AI-VFS 统一命名空间入口（op 分派）：路径形如 <scheme://<authority[/<path]（如 devdocs://配置与安全/sandbox.md）。op="read" 读文件内容（可按行分片）；op="list" 列举目录（<scheme:// 形式列举该 scheme 的挂载点）；op…

AI-VFS 统一命名空间入口（op 分派）：路径形如 <scheme://<authority[/<path]（如 devdocs://配置与安全/sandbox.md）。op="read" 读文件内容（可按行分片）；op="list" 列举目录（<scheme:// 形式列举该 scheme 的挂载点）；op…

### video - Edit and manipulate videos.

Edit and manipulate videos.

### video_analysis - Analyze video content by extracting key frames and performing multi-level analysis (metadata → object detection → AI vision description).

Analyze video content by extracting key frames and performing multi-level analysis (metadata → object detection → AI vision description).

### video_display - Display/preview videos directly in the chat conversation.

Display/preview videos directly in the chat conversation.

### video_generate - Generate videos using AI.

Generate videos using AI.

### worktree - 工作树（git worktree）进出统一入口（op 分派）：op="enter" 以 slug 创建并进入隔离工作树（可指定基线 branch）；op="exit" 移除指定工作树（默认仅干净时可移除；remove=true 强制移除，含未提交/ignored 文件）。

工作树（git worktree）进出统一入口（op 分派）：op="enter" 以 slug 创建并进入隔离工作树（可指定基线 branch）；op="exit" 移除指定工作树（默认仅干净时可移除；remove=true 强制移除，含未提交/ignored 文件）。

### write_project_file - 向项目文件夹写入文件。传入项目 ID、相对路径和文件内容。AI 产出物自动保存到项目文件夹。仅允许写入项目 sandbox 内的文件。当内容已存在于本地文件（如 AI 刚生成的 md/html/docx/方案文档），必须优先传 sourcefile 路径而非复述长内容——0 输出 token，无截断与内存爆炸风险。

向项目文件夹写入文件。传入项目 ID、相对路径和文件内容。AI 产出物自动保存到项目文件夹。仅允许写入项目 sandbox 内的文件。当内容已存在于本地文件（如 AI 刚生成的 md/html/docx/方案文档），必须优先传 sourcefile 路径而非复述长内容——0 输出 token，无截断与内存爆炸风险。
