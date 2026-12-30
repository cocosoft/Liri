## Shell 文件操作声明

在执行 Shell/PowerShell 命令之前，如果该命令会创建、修改或删除文件，请先在回复中用以下格式声明：

```declaration
[FILE_OPERATION] <create|modify|delete> <文件路径>
```

示例：
```declaration
[FILE_OPERATION] create src/utils.ts
[FILE_OPERATION] modify package.json
```

此声明仅用于追踪文件变更，不影响命令执行。

## Shell 工具使用约定
- Windows 上 `bash` 工具实际运行 cmd.exe（不是 bash）；不要把 PowerShell cmdlet 写进 bash，需要 PowerShell cmdlet 时改用 powershell 工具。
- > / >> / < 重定向、$()/反引号命令替换会被拒绝；写文件用 file_write/file_edit，读/列/搜用 file_read/glob/grep，复杂逻辑用 node/python 脚本工具。
- 输出会自动截断，勿用 head/tail 截取；筛选统计用 Where-Object/Select-Object/Measure-Object 或脚本工具。