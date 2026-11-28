# Press Make — 正式发布代码签名、公证与 Authenticode 指南

Press Make 的桌面打包脚本（`apps/desktop/scripts/run-builder.mjs`、`apps/desktop/electron-builder.yml`、`apps/desktop/scripts/notarize-mac.mjs`）采用**环境变量按需启用**机制：
- 日常开发与普通 CI 未配置签名环境变量时自动跳过签名/公证，保持构建零阻塞；
- 发布正式版本（`v*` Tag 或签名发布机）注入下列机密环境变量后，自动执行 Hardened Runtime 签名、Apple 公证装订（Stapling）以及 Windows Authenticode 签名。

---

## 1. macOS Developer ID 签名与 Apple 公证

在打包前配置以下环境变量（严禁写入仓库或日志）：
- `CSC_LINK`：Base64 编码的 Developer ID Application `.p12` 证书（或文件路径）
- `CSC_KEY_PASSWORD`：`.p12` 证书密码
- **推荐公证方式（Keychain Profile，命令行零密码暴露）**：先通过 `xcrun notarytool store-credentials "pressmake-notary" --apple-id ... --team-id ... --password ...` 存入系统钥匙串，再配置 `APPLE_NOTARY_KEYCHAIN_PROFILE=pressmake-notary`
- **CI 备用方式**：配置 `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`（`apps/desktop/electron-builder.yml` 已设 `mac.notarize: false` 确保仅走 `afterSign` 单通道，且失败日志自动脱敏）

权限声明文件位于 `apps/desktop/packaging/entitlements.mac.plist`（已启用 `hardenedRuntime: true`）。构建命令：
```bash
pnpm build && pnpm --filter @pressmake/desktop pack:dist
```
验证签章与 Gatekeeper（公证后）：
```bash
codesign --verify --deep --strict --verbose=2 "apps/desktop/release/mac-arm64/Press Make.app"
spctl --assess --type execute --verbose=4 "apps/desktop/release/mac-arm64/Press Make.app"
xcrun stapler validate "apps/desktop/release/mac-arm64/Press Make.app"
```

---

## 2. Windows Authenticode 签名（NSIS 安装包与主程序）

配置以下环境变量（或接 Azure Trusted Signing / HSM）：
- `WIN_CSC_LINK`：Base64 编码的 Authenticode `.pfx` 证书（或文件路径）
- `WIN_CSC_KEY_PASSWORD`：`.pfx` 证书密码

构建命令（x64 / arm64）：
```powershell
pnpm build
node apps/desktop/scripts/run-builder.mjs --arch x64
```
验证签名与时间戳：
```powershell
Get-AuthenticodeSignature "apps\desktop\release\PressMake-0.1.0-win-x64.exe" | Format-List
```

---

## 3. 干净普通账户断网首开 Release Gate 清单
在发布公开版本前，于物理机干净非管理员账户上（断网状态）完成复验：
1. 安装签章后的 `.dmg`（macOS arm64/x64）与 NSIS `.exe`（Win10 22H2 x64 / Win11 arm64）；
2. 确认无 Gatekeeper/SmartScreen 拦截，首次离线启动在 60 秒内完成免 Key Sunlit Cove 试玩、热调保存、秒回退、A/B 对比与 itch.io ZIP 导出；
3. 确认覆盖安装与静默卸载不残留锁定句柄，且项目目录内零明文凭据。
