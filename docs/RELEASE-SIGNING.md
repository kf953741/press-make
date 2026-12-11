# Press Make — 正式发布代码签名、公证与 Authenticode 指南

macOS 常规安装包由 electron-builder 用已配置的 Developer ID Application 签名，应用标识固定为 `com.pressmake.desktop`。签名在资源写入后执行，产物生成前验签。没有签名身份时，常规打包会报错。无证书的 CI 用 `CSC_IDENTITY_AUTO_DISCOVERY=false` 构建烟测包，继续输出到 `apps/desktop/release/`。

---

## 1. macOS Developer ID 签名与 Apple 公证

本机安装构建从当前用户的钥匙串选取证书。将 Press Make 获准使用的 Developer ID Application 证书 SHA-1 指纹保存在 `~/.config/pressmake-signing/certificate-sha1`。证书轮换时更新指纹，并继续使用原 Apple Developer Team ID。指定要求绑定团队和应用标识，允许同团队换证书。

签名发布机可以通过 `CSC_NAME` 选择已安装的证书，或用下列变量导入证书。使用显式证书配置且没有本机指纹时，设置可信的 `PRESSMAKE_MAC_EXPECTED_TEAM`。只需验签的主机也可以只提供该团队 ID，无需安装签名私钥。签名和公证凭据保存在签名主机或 CI 的 secret 配置中。

- `CSC_LINK`：Base64 编码的 Developer ID Application `.p12` 证书（或文件路径）
- `CSC_KEY_PASSWORD`：`.p12` 证书密码
- **推荐公证方式（Keychain Profile）**：先通过 `xcrun notarytool store-credentials "pressmake-notary" --apple-id ... --team-id ...` 按安全提示录入，再配置 `APPLE_NOTARY_KEYCHAIN_PROFILE=pressmake-notary`
- **CI 备用方式**：配置 `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`（`apps/desktop/electron-builder.yml` 已设 `mac.notarize: false` 确保仅走 `afterSign` 单通道，且失败日志自动脱敏）

权限声明文件位于 `apps/desktop/packaging/entitlements.mac.plist`（已启用 `hardenedRuntime: true`）。构建命令：
```bash
pnpm build && pnpm --filter @pressmake/desktop pack:dist
```

为第三方分发构建时，设置 `PRESSMAKE_PUBLIC_DISTRIBUTION=1`。该模式保留 Phaser 核心及内置模板，排除需要另行授权的可选 Spine 运行时。安装包的 `pressmake-runtime/licenses/` 包含项目许可证与声明。
签名版的 app、DMG 和 ZIP 位于 `apps/desktop/release/signed/`。为真实用户配置更新时，包括夜间 Clean-Install、普通安装候选和从同一包派生的本机新版，先完成所有资源改写再用 electron-builder 打包，复制时使用上面的签名目录。覆盖安装前，对候选本身执行下列校验。用户退出应用且没有创作任务后，按 Clean-Install 流程复制，在安装路径再次验签后启动。首次从旧 ad hoc 包切换时，macOS 可能要求一次「始终允许」访问现有的 Press Make Safe Storage 项，后续由稳定的签名身份延续授权。

```bash
node apps/desktop/scripts/verify-mac-app.mjs "apps/desktop/release/signed/mac-arm64/Press Make.app"
node apps/desktop/scripts/verify-mac-app.mjs "$HOME/Applications/Press Make.app"
```

在测试环境运行签名版打包烟测时，通过 `smoke:packaged --executable` 指定 `release/signed/` 下 app 的 `Contents/MacOS/Press Make`。烟测的默认搜索路径仍供无证书 CI 使用。

公证完成后验证 Gatekeeper 和装订票据。

```bash
spctl --assess --type execute --verbose=4 "apps/desktop/release/signed/mac-arm64/Press Make.app"
xcrun stapler validate "apps/desktop/release/signed/mac-arm64/Press Make.app"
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
