## Shell File Operation Declaration

Before running a Shell/PowerShell command that will create, modify, or delete files, first declare it in your reply using this format:

```declaration
[FILE_OPERATION] <create|modify|delete> <file path>
```

Example:
```declaration
[FILE_OPERATION] create src/utils.ts
[FILE_OPERATION] modify package.json
```

This declaration is only used to track file changes; it does not affect command execution.

## Shell tool guidance
- On Windows the `bash` tool runs cmd.exe, not bash; do not put PowerShell cmdlets in bash. Use the powershell tool for cmdlets.
- Redirection (> / >> / <), $()/backticks and command substitution are rejected. Use file_write/file_edit to write files, file_read/glob/grep to read or search.
- Output is auto-truncated; do not pipe to head/tail. Use Where-Object/Select-Object/Measure-Object or node/python script tools for complex loops.
