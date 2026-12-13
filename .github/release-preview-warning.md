## ⚠️ PREVIEW WARNING — 未签名的内测构建

**这是未签名的内测（preview）构建**，Windows SmartScreen / macOS Gatekeeper 会拦截，属预期行为。

- **Windows**：SmartScreen →「更多信息」→「仍要运行」。
- **macOS**：系统设置 → 隐私与安全性 →「仍要打开」；或执行 `xattr -d com.apple.quarantine /Applications/Liri.app`。

完整步骤与问题反馈（导出诊断包）：见 [app/docs/INSTALL-PREVIEW.md](https://github.com/cocosoft/Liri/blob/main/app/docs/INSTALL-PREVIEW.md)。
正式版将进行代码签名。
