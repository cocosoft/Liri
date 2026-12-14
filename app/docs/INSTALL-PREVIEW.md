# 内测版安装说明（未签名构建）

> **这是未签名的内测（preview）构建。** Windows / macOS 会因此弹出安全警告，属**预期行为**，不是安装包损坏。正式版将进行代码签名。

## Windows

1. 运行安装包 **`Liri_<版本>_x64_zh-CN.msi`**（发布流水线 Windows 只出 MSI，见
   `.github/workflows/release.yml` 的 `bundles: msi`；以发布页附件名为准）。
   若附件里另有 `Liri_<版本>_x64-setup.exe`（NSIS 包），同样可直接运行。
2. SmartScreen 弹窗出现时，点击 **「更多信息」**。
3. 点击 **「仍要运行」**，然后按向导完成安装。

## macOS

1. 打开 `.dmg`，把 `Liri.app` 拖入「应用程序」。
2. 首次打开若被拦截：**系统设置 → 隐私与安全性 → 仍要打开**。
3. 或在终端执行一次（解除隔离属性）：

```bash
xattr -d com.apple.quarantine /Applications/Liri.app
```

## Linux

发布流水线同时产出 `.deb` 与 `.AppImage`（以发布页附件名为准），二者均**未签名**：

1. Debian / Ubuntu：`sudo apt install ./<下载的>.deb`（或 `sudo dpkg -i <下载的>.deb`）。
2. 通用发行版：给 `.AppImage` 加执行权限后运行（`chmod +x <下载的>.AppImage`）。

## 遇到问题怎么反馈

内测版**没有自动更新通道**，问题只能靠你提供现场信息定位。请先导出诊断包，再连同现象一起反馈：

1. 打开 **设置 → 后端服务 → 导出诊断包**（或在终端执行 `liri diagnostics --zip`）；
2. 把生成的 `diag-*.zip` 路径（默认在 `~/.pyapp/diagnostics/`）与复现步骤一起提交。

诊断包只含版本 / 运行时 / 迁移状态 / 最近一条错误（已脱敏）/ 备份路径 / 功能开关，
**不含会话正文、记忆内容、API Key 或用户输入**。
