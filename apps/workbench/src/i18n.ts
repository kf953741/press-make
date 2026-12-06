export type WorkbenchLocale = "zh-CN" | "en-US";

export const DEFAULT_WORKBENCH_LOCALE: WorkbenchLocale = "zh-CN";
export const SUPPORTED_WORKBENCH_LOCALES: readonly WorkbenchLocale[] = ["zh-CN", "en-US"];
export const I18N_STORAGE_KEY = "pressmake.workbench.locale";

const ZH_CN_DICTIONARY = {
  // Titlebar & Global Chrome
  "app.ready": "准备就绪",
  "titlebar.themeToLight": "暖白",
  "titlebar.themeToDark": "暗夜",
  "titlebar.themeToggleTitle": "切换暗色 / 暖白主题",
  "titlebar.export": "导出 ▾",
  "titlebar.exportTitle": "导出游戏（itch.io ZIP / 单文件 HTML / 源码 ZIP）",
  "titlebar.sharePublish": "发布",
  "titlebar.sharePublishTitle": "分享在线试玩链接、手机扫码或导出游戏",
  "titlebar.manageProjectsTitle": "管理与切换全部项目",
  "titlebar.versionHistoryTitle": "版本历史与一键撤销",

  // Creation Stream & Composer
  "stream.title": "创作流",
  "stream.compact": "整理记忆",
  "stream.compactPressure": "整理记忆 · {tokens}",
  "stream.compactPressureTip":
    "当前对话上下文已达约 {tokens} tokens，继续对话会明显变慢。建议先整理压缩早期记忆，保留当前游戏与关键决策。",
  "stream.compactPressureAction": "立即整理记忆",
  "stream.newChat": "新对话",
  "stream.turnRunning": "正在准备更新，当前版本仍可继续试玩…",
  "stream.cancel": "取消",
  "composer.placeholderExecute": "说说想怎么改玩法或画面…",
  "composer.placeholderPlan":
    "规划模式：说出你想加的玩法或改法，AI 会先出方案并向你确认，不会直接改动当前游戏…",
  "composer.planBanner":
    "规划模式：AI 会先整理修改方案并向你确认，批准前不会改动当前游戏",
  "composer.modeExecute": "执行",
  "composer.modePlan": "规划",
  "composer.effortAuto": "⚡ 智能",
  "composer.effortFast": "⚡ 快速",
  "composer.effortDeep": "🧠 深度",
  "composer.effortTitle":
    "点击切换推理深度：智能（首版深度建游、后续微调提速） / 快速（极速迭代） / 深度（复杂重构与首版）",
  "composer.effortSwitchedAuto": "已切换为「智能」模式：首次建游深度思考，后续微调自动提速",
  "composer.effortSwitchedFast": "已切换为「快速」模式：降低推理延迟，适合小改与微调",
  "composer.effortSwitchedDeep": "已切换为「深度」模式：完整推理深度，适合复杂玩法与大改",
  "composer.skills": "技能",
  "composer.enhance": "扩写",
  "composer.enhancing": "取消扩写",
  "composer.enhanceCancel": "取消扩写",
  "composer.enhanceStreaming": "取消扩写 · {chars} 字",
  "composer.enhanceCancelled": "已取消扩写，已还原原始文本",
  "composer.autoEnhance": "首轮自动扩写",
  "composer.autoEnhanceTitle":
    "开启后，在空白项目首轮发送简短想法时自动扩写为导演级 Prompt；后续微调或长 Prompt 自动跳过",
  "composer.autoEnhanceOn": "已开启「首轮短句自动扩写」",
  "composer.autoEnhanceOff": "已关闭「首轮短句自动扩写」",
  "composer.autoEnhanceRunning": "正在将短句自动扩写为导演级 Prompt…（可随时点击取消）",
  "composer.autoEnhanceFallback": "自动扩写未完成，已改用原始创意继续",
  "composer.enhanceTitle":
    "AI 扩写导演级 Prompt：将简短想法扩写为含首帧镜头、配色光影、地标生机、角色轮廓、物理手感与自检清单的完整制作规格（无字数限制）",
  "composer.enhanceUndo": "撤销扩写",
  "composer.enhanceUndoTitle": "一键还原扩写前的原始文本",
  "composer.enhanceEmpty": "请先输入简短的游戏想法，再点击扩写",
  "composer.enhanceSuccess": "已扩写为导演级 Prompt（可直接编辑或一键撤销）",
  "composer.enhanceUndone": "已还原为扩写前的原始文本",
  "composer.enhanceUnavailable": "当前宿主暂不支持 AI 扩写 Prompt",
  "composer.enhanceNeedAi": "请先连接 AI 引擎（Codex / Claude Code / Antigravity / API Key）再使用 AI 扩写",
  "newProj.ideaLabel": "你的游戏创意（可选）",
  "newProj.autoEnhance": "首轮短句自动扩写",
  "newProj.enhance": "AI 扩写导演级 Prompt",
  "newProj.enhancing": "取消扩写",
  "newProj.enhanceCancel": "取消扩写",
  "newProj.enhanceStreaming": "取消扩写 · {chars} 字",
  "newProj.enhanceTitle":
    "把一句话创意扩写为可直接生成的完整导演级 Prompt（首帧镜头、配色、地标、角色、手感与自检清单），生成前可自由修改",
  "newProj.enhanceUndo": "撤销",
  "plan.directorSpecTitle": "导演级规格书 (Director Spec)",
  "plan.specOpeningShot": "首帧镜头与活世界开场",
  "plan.specPaletteLighting": "配色与光影配方",
  "plan.specLandmarksLife": "世界地标与动态生机",
  "plan.specSilhouettes": "角色轮廓与背面细节",
  "plan.specFeelMotion": "物理手感与二级动态",
  "plan.specModuleContract": "模块与状态契约",
  "plan.specVerificationChecklist": "交付前专项自检清单",
  "composer.sendTitle": "发送",
  "composer.clearSelection": "清除",
  "composer.queueCount": "待发送队列 ({count})",
  "composer.retryAfterCountdown": "限流冷却中，{seconds}s 后自动重试",

  // AI Connection & Repair Actions (Protected E2E strings)
  "ai.disconnected": "尚未连接 AI 引擎",
  "ai.connectEngine": "连接 AI 引擎",
  "ai.saveUseLocalCodex": "保存并使用本机 Codex",
  "turn.repairWithError": "带上报错让 AI 定向续修",
  "turn.retryFromRevision": "基于当前 v{version} 重新修改",

  // Stage Tabs & Toolbar (Protected E2E strings)
  "stage.tabGame": "试玩",
  "stage.tabTuning": "手感",
  "stage.tabAssets": "素材",
  "stage.tabCode": "代码",
  "stage.tabDiff": "变更",
  "stage.pickMode": "选元素",
  "stage.titleScreen": "开始界面",
  "stage.abToggle": "对比",
  "stage.more": "更多 ▾",
  "stage.lanPreview": "手机扫码",
  "stage.captureCover": "抓拍封面",
  "stage.recordClip": "录制",
  "stage.console": "控制台",
  "stage.diagnostics": "诊断",
  "stage.selTune": "调手感",
  "stage.selAsset": "换素材",
  "stage.selectedObject": "已选中：{label}",
  "stage.draftPreviewUnsaved": "草稿预览 · 未保存",
  "stage.exitPreview": "退出预览",
  "stage.exitFullscreen": "退出全屏 · Esc",

  // A/B Compare, Revisions & Tuning (Protected E2E strings)
  "ab.compareTitle": "同起点对比",
  "ab.sideA": "A · v{version}",
  "ab.sideB": "B · v{version}",
  "ab.exit": "退出对比",
  "ab.exportTarget": "导出目标：{side} 侧 · v{version}",
  "revision.readyBanner": "v{version} 已可试玩，当前这局正在继续。",
  "revision.playVersion": "试玩 v{version}",
  "revision.undo": "撤回",
  "revision.saveAsVersion": "保存为 v{version}",
  "tuning.turnRate": "舵向灵敏度",
  "tuning.reset": "还原",
  "tuning.saveVersion": "保存版本",

  // Welcome & Templates (Protected E2E strings)
  "welcome.headline": "先玩一分钟，亲手改一处",
  "welcome.browseTemplates": "浏览全部可玩模板",
  "welcome.browseTemplatesCount": "浏览全部 {count} 套可玩模板",
  "welcome.newBlank": "+ 新建空白项目",
  "welcome.openFolder": "打开文件夹…",
  "welcome.allProjects": "全部项目",
  "welcome.createAndStart": "创建并开始",
  "template.runeVault3d": "符文密室 3D",
  "template.healingCourtyard": "疗愈庭院",
  "template.sunlitCoveFull": "阳光海湾 · Sunlit Cove",

  // Settings & Productization
  "settings.language": "界面语言",
  "settings.languageZh": "简体中文 (zh-CN)",
  "settings.languageEn": "English (en-US)",
  "settings.updates": "版本更新",
  "settings.checkUpdates": "检查更新",
  "settings.plugins": "插件扩展",
  "composer.retryCancel": "取消自动重试",
  "composer.queueClear": "清空队列",
  "composer.queueAria": "待发送提示队列",
  "export.menuTitle": "多渠道导出工坊（15 平台 & Godot 桌面）…",
  "export.menuDetail": "9 大试玩广告网络 · 小游戏 · 双击启动包 · Godot 原生桌面",
  "cloud.menuTitle": "一键发布在线试玩链接",
  "cloud.menuDetail": "直传静态托管或打包 BYO ZIP，并自动验证线上可玩状态",
  "export.title": "多渠道导出工坊（15 平台 & Godot 桌面）",
  "export.intro": "选择投放渠道或小游戏平台，自动执行体积与合规检查并输出可交付包",
  "export.packaging": "网页 / 试玩广告 / 小游戏多渠道打包",
  "export.target": "目标导出渠道（15 套内置规范）",
  "export.orientation": "画面方向（Orientation）",
  "export.landscape": "横屏 (landscape)",
  "export.portrait": "竖屏 (portrait)",
  "export.appid": "应用 ID（App ID，小游戏 / Discord / Telegram 可选）",
  "export.cta": "商店跳转链接（CTA URL，试玩广告可选）",
  "export.run": "打包导出",
  "export.godotTitle": "Godot 4 原生桌面导出",
  "export.godotOnly": "仅 Godot 4 项目",
  "export.godotPlatform": "目标桌面平台",
  "export.godotArchitecture": "CPU 架构",
  "export.godotAppName": "应用显示名称（可选）",
  "export.godotBundle": "Bundle Identifier（macOS 可选）",
  "export.godotCheck": "检查桌面模板状态",
  "export.godotExport": "打包导出 Godot 桌面包",
  "export.foot": "所有导出均基于已验收的不可变构建快照，自动校验路径与合规项",
  "export.close": "关闭",
  "export.option.mraid": "MRAID 3.0 试玩广告 (.html · ≤5 MB)",
  "export.option.applovin": "AppLovin 试玩广告 (.html · ≤5 MB)",
  "export.option.unity": "Unity Ads 试玩广告 (.html · ≤5 MB)",
  "export.option.pangle": "TikTok / Pangle 试玩广告 (.zip · ≤5 MB)",
  "export.option.mintegral": "Mintegral 试玩广告 (.html · ≤5 MB)",
  "export.option.moloco": "Moloco 严格无 XHR 试玩广告 (.html · ≤5 MB)",
  "export.option.liftoff": "Liftoff / Vungle 试玩广告 (.html · ≤5 MB)",
  "export.option.itch": "itch.io / 独立站 HTML5 ZIP (.zip)",
  "export.option.wechat": "微信小游戏脚手架 (.zip · ≤20 MB)",
  "export.option.douyin": "抖音小游戏脚手架 (.zip · ≤20 MB)",
  "export.option.telegram": "Telegram Mini App 脚手架 (.zip · ≤50 MB)",
  "export.option.discord": "Discord Activity 脚手架 (.zip · ≤50 MB)",
  "export.option.launcher": "桌面双击离线启动包 (.zip · macOS/Win/Linux)",
  "export.adGroup": "试玩广告网络 (Ad Networks)",
  "export.webGroup": "小游戏、网页门户与桌面分发 (Mini-Games & Web)",
  "export.appidHint": "例如：wx1234567890abcdef 或 Discord App ID",
  "export.ctaHint": "https://apps.apple.com/... 或 https://play.google.com/...",
  "export.godotAppNameHint": "默认使用当前项目名",
  "cloud.accountHint": "32 位 Account ID",
  "cloud.projectNameHint": "小写字母/数字/短横线，如 sunlit-cove",
  "cloud.regionHint": "auto 或 us-east-1",
  "cloud.prefixHint": "例如：games/sunlit-cove",
  "cloud.accessKeyHint": "AKIA... 或 R2 Access Key ID",
  "cloud.title": "一键云端发布",
  "cloud.intro": "发布已保存的可试玩版本。建议先在目标设备上亲自检查画面、操作和性能。",
  "cloud.provider": "发布目标服务商",
  "cloud.cf": "Cloudflare Pages（Direct Upload）",
  "cloud.s3": "Amazon S3 / Cloudflare R2（SigV4 静态托管）",
  "cloud.github": "GitHub Pages（Git Data API）",
  "cloud.byo": "离线发布包 ZIP（BYO 自带托管）",
  "cloud.deployBranch": "部署分支（可选）",
  "cloud.customUrl": "自定义域名 URL（可选）",
  "cloud.bucket": "Bucket 名称",
  "cloud.region": "Region（Cloudflare R2 填 auto）",
  "cloud.prefix": "对象目录前缀 Prefix（可选）",
  "cloud.publicUrl": "公开访问基址 Public Base URL",
  "cloud.owner": "GitHub Owner（用户名或组织）",
  "cloud.repo": "Repository 仓库名",
  "cloud.branch": "发布分支 Branch",
  "cloud.cname": "自定义域名 CNAME（可选，仅域名）",
  "cloud.launchers": "附带双击离线启动脚本（Launch-macOS / Windows / Linux）",
  "cloud.plannedUrl": "计划托管 HTTPS 域名（可选，用于生成分享二维码）",
  "cloud.save": "保存到保险箱",
  "cloud.delete": "清除",
  "cloud.notConfigured": "未配置",
  "cloud.publishVerify": "发布并验证线上可玩",
  "cloud.verify": "发布后验证线上入口页、关键资源及版本标记",
  "studio.localeHint": "选择工作台显示语言（默认简体中文，即时切换并记忆到本地偏好）",
  "studio.gameTitle": "联机与云存档本地服务（默认关闭）",
  "studio.gameHelp": "开启后仅为当前项目开放本机回环（127.0.0.1）联机房间与云存档测试代理，不访问任何公网服务；切换或关闭项目后自动撤销授权。",
  "studio.gameToggle": "为当前项目启用本地联机与云存档服务",
  "studio.gameOff": "默认关闭",
  "studio.enginePluginsTitle": "引擎扩展插件",
  "studio.enginePluginsHelp": "Phaser 2D 与 Three.js 3D 已内置开箱即用。如需本机 Godot 4 原生引擎，可按需开启此扩展。",
  "studio.pluginGodot4Toggle": "Godot 4 原生引擎插件",
  "studio.pluginEnabled": "已启用",
  "studio.pluginDisabled": "未启用",
  "studio.pluginsHelp": "扫描项目 .pressmake/plugins 与用户插件目录，展示声明式插件的权限与校验结果。",
  "studio.pluginsRefresh": "刷新插件列表",
  "studio.updateHelp": "仅在手动触发或允许检查时以只读方式查询官方发布版本元数据，不自动下载或静默覆盖可执行文件。",
  "studio.updateCheck": "检查新版本",
  "studio.nav": "工坊设置 / 扩展",
  "studio.done": "完成",
  "studio.footer": "语言偏好与联机服务开关即时生效。",
  "studio.panelTitle": "工坊设置与扩展",
  "studio.navDetail": "语言 · 联机服务 · 插件 · 更新",
  "studio.panelDetail": "管理界面语言、按项目开启的本地联机与云存档测试服务、声明式插件扩展以及应用版本更新检查。",
  "composer.queueImages": "附图 {count} 张",
  "composer.queueMove": "上移优先级",
  "composer.queueRemove": "移出队列",
  "composer.queueAdded": "已加入待发送队列（当前 {count} 条），本轮完成后自动执行",
  "composer.queueCleared": "已清空 {count} 条待发送提示",
  "composer.retryCancelled": "已取消自动重试",
  "composer.retryDetail": "触发限流冷却，{seconds}s 后自动重试（第 {attempt}/{max} 次）",
  "export.targetLabel": "导出目标：{target} · {engine}",
  "export.noRevision": "当前项目尚无已验收版本，请先保存版本后再导出",
  "export.godotIncompatible": "（Godot 4 项目请使用 itch.io、Telegram、Discord、双击启动包或原生桌面导出）",
  "export.godotReady": "Godot 4 已启用",
  "export.godotHint": "检测本机桌面导出模板并打包 macOS、Windows Desktop 或 Linux 原生桌面包。",
  "export.godotOtherHint": "当前项目可使用上方「桌面双击离线启动包」。",
  "export.unavailable": "当前桌面桥接暂不支持多渠道导出工坊",
  "export.invalidCta": "请输入有效的 HTTP 或 HTTPS 商店链接",
  "export.packagingNow": "正在打包并执行渠道合规检查…",
  "export.pass": "通过检查",
  "export.warn": "请查看检查结果",
  "export.scaffold": "平台接入脚手架 · 需完成平台配置",
  "export.extensionUnverified": "高级扩展 · 平台验收待验证",
  "export.scaffoldCheck": "按 README-PLATFORM.txt 完成宿主平台接入后，再提交平台审核。",
  "export.stats": "原始 {bytes} · Gzip / ZIP {compressed} · {count} 个文件 · SHA-256 {digest}…",
  "export.output": "输出文件：{path}",
  "export.completed": "打包完成并通过合规检查",
  "export.completedWarn": "打包完成（含待关注检查项）",
  "export.error": "导出失败：{error}",
  "export.done": "导出完成：{profile}",
  "export.godotUnsupportedCheck": "当前桌面桥接暂不支持 Godot 桌面模板检测",
  "export.godotChecking": "正在检测 {platform} ({arch}) 导出模板…",
  "export.godotTemplatesReady": "{platform} ({arch}) 桌面导出模板已就绪。",
  "export.godotTemplatesMissing": "{platform} ({arch}) 缺少桌面导出模板{detail}",
  "export.godotMissingFiles": "缺失文件：{files}",
  "export.godotDownload": "打开官方模板下载页",
  "export.godotBuiltOnly": "仅已构建版本的 Godot 4 项目支持桌面导出",
  "export.godotUnsupportedExport": "当前桌面桥接暂不支持 Godot 原生桌面导出",
  "export.godotExporting": "正在导出 {platform} ({arch}) 桌面包…",
  "export.godotDone": "{platform} ({arch}) 导出成功 · {bytes} · 用时 {seconds}s · {path}",
  "export.godotToast": "Godot 桌面包导出成功（{platform}）",
  "export.godotError": "Godot 桌面导出失败：{error}",
  "cloud.targetLabel": "发布目标：{target} · {engine}",
  "cloud.noRevision": "当前项目尚无已验收版本，请先保存版本后再发布",
  "cloud.notSupported": "当前桌面桥接暂不支持一键云端发布",
  "cloud.cfSecretLabel": "Cloudflare API Token（加密保存）",
  "cloud.cfSecretPlaceholder": "粘贴具有 Cloudflare Pages Edit 权限的 API Token",
  "cloud.cfSecretHint": "令牌保存在本机系统保险箱，仅发送至 Cloudflare API。",
  "cloud.s3SecretLabel": "S3 / R2 Secret Access Key（加密保存）",
  "cloud.s3SecretPlaceholder": "填写 Access Key ID 后粘贴 Secret Access Key",
  "cloud.s3SecretHint": "凭据与当前 HTTPS Endpoint 绑定。更换 Endpoint 后请重新保存凭据。",
  "cloud.githubSecretLabel": "GitHub Personal Access Token（加密保存）",
  "cloud.githubSecretPlaceholder": "粘贴具备目标仓库 Contents 读写权限的 Fine-grained PAT",
  "cloud.githubSecretHint": "令牌保存在本机系统保险箱，仅发送至 GitHub API。",
  "cloud.credentialSaved": "已加密保存",
  "cloud.package": "打包导出离线发布 ZIP",
  "cloud.publish": "上传发布",
  "cloud.s3CredentialFields": "请填写 S3 / R2 HTTPS Endpoint 与 Access Key ID",
  "cloud.enterSecret": "请先粘贴 API Token 或密钥",
  "cloud.savedSecret": "已加密保存 {provider} 凭据到本机保险箱",
  "cloud.saveError": "保存凭据失败：{error}",
  "cloud.deletedSecret": "已清除 {provider} 凭据",
  "cloud.deleteError": "清除凭据失败：{error}",
  "cloud.cfFields": "请填写 Cloudflare Account ID 与 Project Name",
  "cloud.s3Fields": "请填写 S3 / R2 Bucket、HTTPS Endpoint 与 Public Base URL",
  "cloud.githubFields": "请填写 GitHub Owner 与 Repository 名称",
  "cloud.packageNow": "正在打包离线发布包…",
  "cloud.verifyNow": "正在上传并验证线上可玩状态…",
  "cloud.uploadNow": "正在上传文件…",
  "cloud.verifiedTitle": "发布成功并已验证线上可玩（{provider}）",
  "cloud.packagedTitle": "离线发布包已生成",
  "cloud.pendingTitle": "已上传，等待线上验证（{provider}）",
  "cloud.fileStats": "文件数 {count} · 总大小 {bytes}",
  "cloud.deployment": " · 部署 ID {id}",
  "cloud.liveUrl": "线上地址：{url}",
  "cloud.copyLink": "复制线上链接",
  "cloud.shareReadyTitle": "游戏已上线，发给朋友点开就能玩",
  "cloud.copyShareLink": "复制分享链接",
  "cloud.copyShareCopy": "复制分享文案",
  "cloud.shareCopyLabel": "分享文案",
  "cloud.link": "线上试玩链接",
  "cloud.openGame": "打开线上游戏",
  "cloud.zipPath": "本地发布包：{path}",
  "cloud.verifiedDetail": "线上入口页、关键资源和版本标记均与发布构建一致。",
  "cloud.zipDetail": "离线发布包已生成，包含发布校验标记。",
  "cloud.pendingDetail": "文件已上传。此版本尚未完成线上验证。",
  "cloud.verified": "已上线并验证通过",
  "cloud.pending": "已上传，线上验证待完成",
  "cloud.error": "发布失败：{error}",
  "studio.localeChanged": "界面语言已切换为简体中文 (zh-CN)",
  "studio.copy": "复制",
  "studio.copyRow": "{label}：{value}",
  "studio.noProject": "未打开项目",
  "studio.openProject": "请先打开一个项目，再按需启用本地联机与云存档测试服务。",
  "studio.gameOn": "已开启",
  "studio.gameOffHint": "当前项目未开启本地联机服务，试玩保持离线隔离。",
  "studio.gameHttp": "HTTP 回环地址",
  "studio.gameWs": "WebSocket 地址",
  "studio.gameOrigin": "授权 Origin",
  "studio.gameReady": "本地联机与云存档测试服务已开启（127.0.0.1）。",
  "studio.gameUnavailable": "当前桌面桥接暂未启用本地联机与云存档服务代理。",
  "studio.gameReadError": "读取联机服务状态失败：{error}",
  "studio.gameEnableToast": "已为当前项目启用本地联机与云存档服务",
  "studio.gameDisableToast": "已关闭当前项目的本地联机服务",
  "studio.gameToggleError": "切换本地联机服务失败：{error}",
  "studio.gameReloadFailed": "试玩画面未重新加载，请刷新当前试玩。",
  "studio.pluginsLoaded": "{count} 个已加载",
  "studio.pluginsUnavailable": "当前桌面桥接暂未启用插件扫描",
  "studio.pluginsScanning": "正在扫描已安装的 Schema v1 插件…",
  "studio.pluginsFound": "共发现 {count} 个有效插件",
  "studio.pluginsIssues": "发现 {count} 个有效插件，{issues} 条清单校验问题",
  "studio.pluginReadonly": "只读",
  "studio.pluginsNone": "暂未在项目 .pressmake/plugins 或用户插件目录发现已安装插件。",
  "studio.pluginsError": "扫描失败：{error}",
  "studio.updatesUnavailable": "当前桌面桥接暂不支持版本更新检查",
  "studio.updatesChecking": "正在查询最新发布版本…",
  "studio.up_to_date": "当前已是最新版本",
  "studio.update_available": "发现新版本 v{version}",
  "studio.disabled": "更新检查已禁用",
  "studio.error": "版本检查失败",
  "studio.updateVersions": "当前版本 v{current} · 最新版本 v{latest}",
  "studio.updateCurrent": "当前版本 v{current}",
  "studio.updateTime": "检查时间：{timestamp}",
  "studio.updateRelease": "查看发布说明",
  "studio.updateError": "检查失败：{error}",
  "export.profile.mraid": "标准 MRAID 3.0 单文件试玩广告（注入 mraid.js + mraid.open）",
  "export.profile.applovin": "AppLovin 试玩广告单文件（head 顶部 mraid.js + mraid.open）",
  "export.profile.unity-ads": "Unity Ads 试玩广告单文件（使用宿主 MRAID 的可见性事件）",
  "export.profile.google-ads": "Google App Campaigns 试玩广告 ZIP（ExitApi.exit + ad.orientation）",
  "export.profile.meta": "Meta / Facebook 试玩广告单文件（≤2 MB，FbPlayableAd.onCTAClick）",
  "export.profile.tiktok-pangle": "TikTok / Pangle 试玩广告 ZIP（含 config.json 与官方 SDK）",
  "export.profile.mintegral": "Mintegral 试玩广告单文件（含 gameReady/gameEnd/window.install）",
  "export.profile.moloco": "Moloco 零浏览器 XHR 单文件试玩广告，按原始 HTML 大小校验",
  "export.profile.liftoff": "Liftoff / Vungle 试玩广告单文件（mraid.js + mraid.open）",
  "export.profile.itch-zip": "itch.io 与独立游戏门户标准相对路径 HTML5 ZIP",
  "export.profile.wechat-minigame": "微信小游戏脚手架，需要完成小游戏运行时适配",
  "export.profile.douyin-minigame": "抖音小游戏脚手架，需要完成小游戏运行时适配",
  "export.profile.telegram-miniapp": "Telegram Mini App 脚手架，需要 HTTPS 托管与 BotFather 配置",
  "export.profile.discord-activity": "Discord Activity 脚手架，需要 Embedded App SDK 与 URL 映射",
  "export.profile.desktop-launcher-zip": "跨平台桌面双击启动包（内置 macOS/Windows/Linux 127.0.0.1 启动脚本）",
  "help.title": "快捷键与快速上手指南",
  "help.subtitle": "常用桌面快捷键与 4 步创作指南，随时按 ⌘/ 或 ? 呼出",
  "help.quickstartTitle": "4 步快速上手",
  "help.step1": "说出玩法想法",
  "help.step2": "右侧实时试玩",
  "help.step3": "调手感 / 生成 2D·3D·音效",
  "help.step4": "一键分享试玩",
  "help.shortcutsTitle": "桌面快捷键",
  "help.scSettings": "打开设置中心",
  "help.scTabs": "切换试玩 / 手感 / 素材",
  "help.scDevTabs": "切换代码 / 变更（开发者模式）",
  "help.scRestart": "重开当前试玩",
  "help.scUndoRedo": "回退 / 恢复版本",
  "help.scNewProject": "新建项目",
  "help.scUiMode": "切换创作者 / 开发者模式",
  "help.scHelp": "打开快捷键帮助",
  "help.scEsc": "逐层关闭窗口 / 退出全屏",
  "help.or": "或",
  "help.footerHint": "Windows / Linux 请将 ⌘ 替换为 Ctrl，恢复版本亦支持 Ctrl+Y",
  "help.done": "知道了",
  "shortcut.undoToast": "已回退到 v{parent}（按 ⌘⇧Z 可立即恢复 v{prev}）",
  "shortcut.redoToast": "已恢复到 v{version}",
  "shortcut.restartToast": "已重开当前试玩",

  // PressMake Cloud Public Publish & Release Manager
  "pmCloud.rootAria": "PressMake Cloud 公网发布与作品管理",
  "pmCloud.mode.aria": "选择发布方式",
  "pmCloud.mode.cloud": "公网永久链接 & 社区广场",
  "pmCloud.mode.cloudDesc": "PressMake Cloud · 永久可玩",
  "pmCloud.mode.lan": "局域网扫码（同 Wi-Fi）",
  "pmCloud.mode.lanDesc": "免账号 · 手机即扫即玩",
  "pmCloud.mode.selfHost": "自托管 / 离线导出",
  "pmCloud.mode.selfHostDesc": "CF Pages / GitHub / S3 / ZIP",
  "pmCloud.lan.title": "局域网扫码试玩（同 Wi-Fi）",
  "pmCloud.lan.desc": "手机与电脑连接同一个 Wi-Fi，扫码即可零等待在手机浏览器中试玩当前版本，无需登录账号。",
  "pmCloud.lan.hint": "适合快速自测手机手感；若需要发给异地朋友或长期分享，请切回「公网永久链接 & 社区广场」。",
  "pmCloud.lan.openBtn": "立即打开手机扫码",
  "pmCloud.lan.backToCloud": "返回公网发布",
  "pmCloud.selfHost.hint": "自托管 / 离线导出模式：可将当前版本上传到你自己的静态托管空间，或打包离线压缩包自行部署。",
  "pmCloud.bridgeUnavailable": "当前桌面版本暂未接入 PressMake Cloud 公网发布服务，可先使用局域网扫码或自托管导出。",
  "pmCloud.auth.loading": "正在检查登录状态…",
  "pmCloud.auth.signedOutTitle": "登录 PressMake Cloud",
  "pmCloud.auth.signedOutDesc": "登录后可生成公网永久试玩链接，选择仅链接可见或发布到社区广场，并随时管理或撤回作品。",
  "pmCloud.auth.loginGithub": "GitHub 登录",
  "pmCloud.auth.loginEmail": "邮箱验证码登录",
  "pmCloud.auth.startingLogin": "正在打开浏览器…",
  "pmCloud.auth.pendingTitle": "已在系统浏览器打开登录页面，请在浏览器中完成登录。",
  "pmCloud.auth.pendingLoopback": "完成后桌面端将自动同步状态，也可点击右侧刷新检测。",
  "pmCloud.auth.pendingManualOnly": "完成登录后，请复制页面上的一次性授权码并粘贴到下方完成绑定。",
  "pmCloud.auth.reopenBrowser": "重新打开浏览器",
  "pmCloud.auth.checkStatus": "刷新登录状态",
  "pmCloud.auth.cancelLogin": "取消",
  "pmCloud.auth.manualSummary": "浏览器未自动回传？手动粘贴一次性授权码",
  "pmCloud.auth.manualHint": "在浏览器完成登录后，将页面显示的一次性授权码粘贴到下方即可完成登录。",
  "pmCloud.auth.manualPlaceholder": "粘贴一次性授权码",
  "pmCloud.auth.manualSubmit": "确认登录",
  "pmCloud.auth.manualNeedStart": "请先点击上方的「GitHub 登录」或「邮箱验证码登录」，再粘贴授权码。",
  "pmCloud.auth.manualCodeEmpty": "请先粘贴浏览器页面显示的一次性授权码。",
  "pmCloud.auth.completing": "正在完成登录…",
  "pmCloud.auth.signedInToast": "已登录 PressMake Cloud",
  "pmCloud.auth.logout": "退出登录",
  "pmCloud.auth.loggedOutToast": "已退出 PressMake Cloud 登录",
  "pmCloud.auth.refresh": "刷新",
  "pmCloud.auth.providerGithub": "GitHub",
  "pmCloud.auth.providerEmail": "邮箱",
  "pmCloud.auth.quotaSummary": "今日发布 {dailyUsed}/{dailyLimit} · 在线作品 {activeUsed}/{activeLimit} · 已用空间 {storageUsed}/{storageLimit}",
  "pmCloud.auth.error": "登录状态异常：{error}",
  "pmCloud.preflight.noRevision": "当前项目还没有已保存的可玩版本，请先保存一个版本后再发布。",
  "pmCloud.preflight.godotUnsupported": "Godot 4 项目暂不支持公网在线托管，请改用网页压缩包（ZIP）或 Godot 原生桌面导出。",
  "pmCloud.preflight.engineUnsupported": "当前项目运行环境（{engine}）暂不支持公网在线托管，请改用离线 ZIP 或桌面导出。",
  "pmCloud.preflight.openExportFallback": "前往 ZIP / 桌面导出",
  "pmCloud.form.sectionTitle": "发布当前版本",
  "pmCloud.form.visibilityLabel": "可见范围",
  "pmCloud.form.unlistedTitle": "仅链接可见",
  "pmCloud.form.unlistedBadge": "Unlisted",
  "pmCloud.form.unlistedDesc": "不上社区广场，禁止搜索引擎收录，只发给拿到链接的人试玩。",
  "pmCloud.form.publicTitle": "公开到社区广场",
  "pmCloud.form.publicBadge": "Public",
  "pmCloud.form.publicDesc": "展示在社区广场，所有人均可在线试玩与发现。",
  "pmCloud.form.titleLabel": "作品标题",
  "pmCloud.form.titlePlaceholder": "输入作品名称（1–80 字）",
  "pmCloud.form.descLabel": "作品简介（可选）",
  "pmCloud.form.descPlaceholder": "简要介绍玩法、操作方式或创作灵感（最多 500 字）",
  "pmCloud.form.tagsLabel": "标签（最多 6 个）",
  "pmCloud.form.tagsPlaceholder": "输入标签后按回车添加，例如：动作、像素、3D",
  "pmCloud.form.tagsAdd": "添加",
  "pmCloud.form.tagsCount": "{count} / {max}",
  "pmCloud.form.tagRemoveAria": "移除标签 {tag}",
  "pmCloud.form.tagMaxError": "最多添加 {max} 个标签。",
  "pmCloud.form.tagInvalidError": "标签仅支持 1–24 位中英文、数字、空格、短横线或下划线。",
  "pmCloud.form.tagDuplicateError": "该标签已存在。",
  "pmCloud.form.coverToggle": "附带作品封面图",
  "pmCloud.form.coverAttachedHint": "发布时将自动附带当前项目封面。",
  "pmCloud.form.coverMissingHint": "会自动附带项目已有封面；若尚未抓拍，建议先在试玩舞台截取一帧封面画面。",
  "pmCloud.form.coverCaptureBtn": "去抓拍封面",
  "pmCloud.form.publishBtn": "发布并生成永久链接",
  "pmCloud.form.publishingBtn": "正在发布…",
  "pmCloud.form.signInFirstHint": "请先登录上方账号后再发布。",
  "pmCloud.form.validationTitle": "作品标题需为 1–80 个字符。",
  "pmCloud.form.validationDesc": "作品简介不能超过 {max} 个字符。",
  "pmCloud.form.validationGeneric": "请检查填写内容：{error}",
  "pmCloud.progress.cancel": "取消发布",
  "pmCloud.progress.canceling": "正在取消…",
  "pmCloud.progress.canceledToast": "已取消本次发布",
  "pmCloud.progress.filesCount": "{completed} / {total} 个文件",
  "pmCloud.progress.stepCheck": "检查",
  "pmCloud.progress.stepPrepare": "准备",
  "pmCloud.progress.stepCover": "封面",
  "pmCloud.progress.stepUpload": "上传",
  "pmCloud.progress.stepCommit": "生效",
  "pmCloud.stage.preflight": "正在检查版本文件…",
  "pmCloud.stage.scanning_secrets": "正在进行安全与隐私检查…",
  "pmCloud.stage.creating_session": "正在准备上传会话…",
  "pmCloud.stage.uploading_cover": "正在上传作品封面…",
  "pmCloud.stage.uploading_files": "正在逐文件上传游戏资源…",
  "pmCloud.stage.committing": "正在提交生效…",
  "pmCloud.stage.verifying": "正在确认在线可玩…",
  "pmCloud.stage.done": "发布完成",
  "pmCloud.stage.canceled": "已取消发布",
  "pmCloud.stage.error": "发布未完成",
  "pmCloud.result.title": "发布成功，链接立即可玩",
  "pmCloud.result.immutableNote": "已锁定不可变版本 v{version}（编号 #{releaseId}）；后续修改可再发新版本链接，历史版本内容保持不变。",
  "pmCloud.result.qrAlt": "在线试玩二维码",
  "pmCloud.result.playUrlLabel": "在线试玩链接",
  "pmCloud.result.copyLink": "复制链接",
  "pmCloud.result.copyShare": "复制分享文案",
  "pmCloud.result.shareCopyLabel": "分享文案",
  "pmCloud.result.shareCopyTemplate": "我用 Press Make 做了一款可玩游戏「{title}」，打开链接就能直接玩：{url}",
  "pmCloud.result.openPlay": "浏览器打开试玩",
  "pmCloud.result.stats": "共 {files} 个文件 · 总大小 {bytes}",
  "pmCloud.result.publishedToast": "作品已发布上线，永久链接已生成",
  "pmCloud.result.error": "发布失败：{error}",
  "pmCloud.badge.unlisted": "仅链接可见 · Unlisted",
  "pmCloud.badge.public": "社区广场公开 · Public",
  "pmCloud.badge.localOnly": "本机记录",
  "pmCloud.status.active": "在线中",
  "pmCloud.status.hidden_under_review": "审核隐藏",
  "pmCloud.status.unpublished_by_author": "已撤回",
  "pmCloud.status.taken_down": "已下架",
  "pmCloud.releases.title": "已发布作品管理",
  "pmCloud.releases.filterProject": "当前项目",
  "pmCloud.releases.filterAll": "账号全部",
  "pmCloud.releases.refresh": "刷新",
  "pmCloud.releases.loading": "正在加载已发布作品…",
  "pmCloud.releases.emptyProject": "当前项目还没有发布过公网版本。",
  "pmCloud.releases.emptyAll": "当前账号还没有已发布的公网作品。",
  "pmCloud.releases.signInForSync": "登录后可同步全部云端作品，并切换可见范围、编辑信息或撤回下架。",
  "pmCloud.releases.loadError": "加载作品列表失败：{error}",
  "pmCloud.releases.copyLink": "复制链接",
  "pmCloud.releases.openPlay": "打开试玩",
  "pmCloud.releases.makePublic": "公开到广场",
  "pmCloud.releases.makeUnlisted": "改为仅链接可见",
  "pmCloud.releases.edit": "编辑信息",
  "pmCloud.releases.unpublish": "撤回下架",
  "pmCloud.releases.editTitleLabel": "作品标题",
  "pmCloud.releases.editDescLabel": "作品简介",
  "pmCloud.releases.editSave": "保存修改",
  "pmCloud.releases.editCancel": "取消",
  "pmCloud.releases.unpublishConfirmText": "撤回后该链接将立即无法访问且不可恢复，确认下架此版本吗？",
  "pmCloud.releases.unpublishConfirmBtn": "确认撤回下架",
  "pmCloud.releases.unpublishCancelBtn": "先保留",
  "pmCloud.releases.updatedToast": "已更新作品信息",
  "pmCloud.releases.visibilityUpdatedToast": "已更新作品可见范围",
  "pmCloud.releases.unpublishedToast": "已撤回并下架该版本",
  "pmCloud.releases.actionError": "操作失败：{error}",

  // PressMake Cloud Phase 1.5 — Plan A Titlebar Switch & Apple Craft Community Gallery
  "titlebar.workspaceModeAria": "主工作区切换",
  "titlebar.modeCreate": "创作",
  "titlebar.modeCommunity": "社区",
  "pmCommunity.overlayAria": "PressMake 社区游戏画廊",
  "pmCommunity.title": "社区",
  "pmCommunity.subtitle": "发现并即点即玩 PressMake 创作者作品",
  "pmCommunity.filter.mine": "我的发布",
  "pmCommunity.filter.mineChip": "仅看我的发布",
  "pmCommunity.filter.allGames": "全部社区作品",
  "pmCommunity.filter.clearTag": "清除标签筛选",
  "pmCommunity.auth.signInBtn": "登录",
  "pmCommunity.auth.accountAria": "账号与我的发布",
  "pmCommunity.auth.connectedSub": "已连接 · {host}",
  "pmCommunity.auth.signOut": "退出登录",
  "pmCommunity.auth.signedOutToast": "已退出 PressMake Cloud 登录",
  "pmCommunity.auth.bannerDesc": "登录 PressMake Cloud 后可给喜欢的作品点赞，并随时查看你发布的全部游戏。",
  "pmCommunity.action.refresh": "刷新列表",
  "pmCommunity.action.back": "返回",
  "pmCommunity.action.retry": "重试",
  "pmCommunity.action.clearFilters": "清空筛选",
  "pmCommunity.action.loadMore": "加载更多",
  "pmCommunity.action.loadingMore": "正在加载…",
  "pmCommunity.sort.aria": "社区排序方式",
  "pmCommunity.sort.latest": "最新",
  "pmCommunity.sort.views": "最多浏览",
  "pmCommunity.sort.likes": "最多点赞",
  "pmCommunity.range.aria": "时间范围筛选",
  "pmCommunity.range.all": "全部时间",
  "pmCommunity.range.week": "本周",
  "pmCommunity.range.month": "本月",
  "pmCommunity.engine.aria": "作品类型筛选",
  "pmCommunity.engine.all": "全部类型",
  "pmCommunity.engine.2d": "仅看 2D",
  "pmCommunity.engine.3d": "仅看 3D",
  "pmCommunity.search.placeholder": "搜索作品或创作者",
  "pmCommunity.search.aria": "搜索作品或创作者",
  "pmCommunity.search.clear": "清空搜索",
  "pmCommunity.mine.signedOutTitle": "登录 PressMake Cloud 查看我的发布",
  "pmCommunity.mine.signedOutDesc": "登录后即可查看你已发布的所有公开与仅链接可见作品，并同步点赞记录。",
  "pmCommunity.mine.browsePublic": "浏览全部社区作品",
  "pmCommunity.bridgeUnavailable": "当前桌面版本暂未接入 PressMake Cloud 社区服务。",
  "pmCommunity.error.title": "无法加载社区作品",
  "pmCommunity.error.loadFailed": "加载社区列表失败：{error}",
  "pmCommunity.empty.title": "社区暂无作品",
  "pmCommunity.empty.desc": "发布你的第一个 PressMake 游戏并选择公开到社区，即可在这里展示。",
  "pmCommunity.empty.mineTitle": "你还没有发布过作品",
  "pmCommunity.empty.mineDesc": "切回「创作」打开任意项目后点击右上角「发布」，即可生成永久试玩链接并出现在这里。",
  "pmCommunity.empty.filteredTitle": "没有找到符合条件的作品",
  "pmCommunity.empty.filteredDesc": "换一个关键词、时间范围或清空筛选再试试。",
  "pmCommunity.card.playBadge": "▶ 试玩",
  "pmCommunity.metrics.viewsTitle": "{count} 次浏览",
  "pmCommunity.like.likeTitle": "点赞",
  "pmCommunity.like.unlikeTitle": "取消点赞",
  "pmCommunity.like.signInRequired": "请先登录 PressMake Cloud 后再点赞",
  "pmCommunity.like.failed": "点赞操作失败，请稍后重试",
  "pmCommunity.player.loading": "正在启动隔离沙箱试玩…",
  "pmCommunity.player.invalidRelease": "该作品标识无效，无法在安全沙箱中加载。",
  "pmCommunity.player.byAuthor": "by {author} · {engine}",
  "pmCommunity.player.close": "关闭试玩窗口",
  "pmCommunity.player.likeLabel": "点赞",
  "pmCommunity.player.likedLabel": "已赞",
  "pmCommunity.player.copyLink": "复制链接",
  "pmCommunity.player.copiedShort": "已复制 ✓",
  "pmCommunity.player.playUrlLabel": "试玩链接",
  "pmCommunity.player.copiedToast": "已复制试玩链接",
  "pmCommunity.player.qrBtn": "二维码",
  "pmCommunity.player.qrTitle": "手机扫码试玩",
  "pmCommunity.player.qrAlt": "作品试玩二维码",
  "pmCommunity.player.qrHint": "使用手机相机扫码即可在浏览器直接开玩",
  "pmCommunity.player.openBrowser": "浏览器打开",
  "pmCommunity.player.report": "举报",
} as const;

export type I18nKey = keyof typeof ZH_CN_DICTIONARY;

const EN_US_DICTIONARY: Readonly<Record<I18nKey, string>> = {
  // Titlebar & Global Chrome
  "app.ready": "Ready",
  "titlebar.themeToLight": "Warm Light",
  "titlebar.themeToDark": "Dark",
  "titlebar.themeToggleTitle": "Switch Dark / Warm Light theme",
  "titlebar.export": "Export ▾",
  "titlebar.exportTitle": "Export game (itch.io ZIP / Single HTML / Source ZIP)",
  "titlebar.sharePublish": "Publish",
  "titlebar.sharePublishTitle": "Share live playable link, scan on phone, or export",
  "titlebar.manageProjectsTitle": "Manage and switch all projects",
  "titlebar.versionHistoryTitle": "Version history and quick undo",

  // Creation Stream & Composer
  "stream.title": "Creation Stream",
  "stream.compact": "Compact",
  "stream.compactPressure": "Compact · {tokens}",
  "stream.compactPressureTip":
    "Conversation context reached ~{tokens} tokens, which slows down edits. Compact early memory to keep iterations fast while preserving key decisions.",
  "stream.compactPressureAction": "Compact Memory",
  "stream.newChat": "New Chat",
  "stream.turnRunning": "Preparing update — you can keep playing the current version…",
  "stream.cancel": "Cancel",
  "composer.placeholderExecute": "Describe how to change the game or visuals…",
  "composer.placeholderPlan":
    "Plan mode: describe your idea and AI will propose a plan for approval before editing…",
  "composer.planBanner":
    "Plan Mode: AI will draft a plan for your approval before modifying the game",
  "composer.modeExecute": "Build",
  "composer.modePlan": "Plan",
  "composer.effortAuto": "⚡ Auto",
  "composer.effortFast": "⚡ Fast",
  "composer.effortDeep": "🧠 Deep",
  "composer.effortTitle":
    "Click to cycle reasoning effort: Auto (Deep on v1 create, Fast on follow-up edits) / Fast (low latency) / Deep (full reasoning)",
  "composer.effortSwitchedAuto": "Switched to Auto effort: Deep for v1 creation, Fast for follow-up edits",
  "composer.effortSwitchedFast": "Switched to Fast effort: lower latency for quick tweaks",
  "composer.effortSwitchedDeep": "Switched to Deep effort: full reasoning for complex changes",
  "composer.skills": "Skills",
  "composer.enhance": "Enhance",
  "composer.enhancing": "Cancel",
  "composer.enhanceCancel": "Cancel",
  "composer.enhanceStreaming": "Cancel · {chars} chars",
  "composer.enhanceCancelled": "Enhancement cancelled; original prompt restored",
  "composer.autoEnhance": "Auto-Enhance",
  "composer.autoEnhanceTitle":
    "When enabled, brief ideas on a blank project's first turn auto-expand into a Director Prompt; follow-up edits and detailed prompts are skipped",
  "composer.autoEnhanceOn": "First-turn auto-enhance enabled",
  "composer.autoEnhanceOff": "First-turn auto-enhance disabled",
  "composer.autoEnhanceRunning": "Auto-expanding brief idea into a Director Prompt… (click to cancel anytime)",
  "composer.autoEnhanceFallback": "Auto-enhance skipped; continuing with your original prompt",
  "composer.enhanceTitle":
    "AI Enhance Prompt: expand a short idea into a full Game Director Prompt with opening shot, palette & lighting, landmarks, silhouettes, physics feel & QA checklist (no length limit)",
  "composer.enhanceUndo": "Undo Enhance",
  "composer.enhanceUndoTitle": "Restore your original prompt before enhancement",
  "composer.enhanceEmpty": "Enter a brief game idea first before enhancing",
  "composer.enhanceSuccess": "Expanded into a Game Director Prompt (editable, or click Undo to revert)",
  "composer.enhanceUndone": "Restored original prompt",
  "composer.enhanceUnavailable": "AI Prompt Enhancement is unavailable in this build",
  "composer.enhanceNeedAi": "Connect an AI engine (Codex / Claude Code / Antigravity / API Key) before enhancing prompts",
  "newProj.ideaLabel": "Your Game Idea (Optional)",
  "newProj.autoEnhance": "Auto-enhance short idea",
  "newProj.enhance": "AI Enhance Director Prompt",
  "newProj.enhancing": "Cancel",
  "newProj.enhanceCancel": "Cancel",
  "newProj.enhanceStreaming": "Cancel · {chars} chars",
  "newProj.enhanceTitle":
    "Expand a short idea into a complete Game Director Prompt (opening shot, palette, landmarks, silhouettes, feel & QA checklist) editable before creation",
  "newProj.enhanceUndo": "Undo",
  "plan.directorSpecTitle": "Director Production Spec",
  "plan.specOpeningShot": "Opening Shot",
  "plan.specPaletteLighting": "Palette & Lighting",
  "plan.specLandmarksLife": "Landmarks & Life",
  "plan.specSilhouettes": "Distinct Silhouettes",
  "plan.specFeelMotion": "Feel & Secondary Motion",
  "plan.specModuleContract": "Module Contract",
  "plan.specVerificationChecklist": "Verification Checklist",
  "composer.sendTitle": "Send",
  "composer.clearSelection": "Clear",
  "composer.queueCount": "Queued Prompts ({count})",
  "composer.retryAfterCountdown": "Rate limited, auto-retrying in {seconds}s",

  // AI Connection & Repair Actions
  "ai.disconnected": "AI engine not connected",
  "ai.connectEngine": "Connect AI Engine",
  "ai.saveUseLocalCodex": "Save & Use Local Codex",
  "turn.repairWithError": "Send Error to AI for Targeted Fix",
  "turn.retryFromRevision": "Retry Edit from Current v{version}",

  // Stage Tabs & Toolbar
  "stage.tabGame": "Play",
  "stage.tabTuning": "Tuning",
  "stage.tabAssets": "Assets",
  "stage.tabCode": "Code",
  "stage.tabDiff": "Diff",
  "stage.pickMode": "Pick",
  "stage.titleScreen": "Title",
  "stage.abToggle": "Compare",
  "stage.more": "More ▾",
  "stage.lanPreview": "Mobile QR",
  "stage.captureCover": "Capture Cover",
  "stage.recordClip": "Record",
  "stage.console": "Console",
  "stage.diagnostics": "Diagnostics",
  "stage.selTune": "Tune",
  "stage.selAsset": "Swap Asset",
  "stage.selectedObject": "Selected: {label}",
  "stage.draftPreviewUnsaved": "Draft Preview · Unsaved",
  "stage.exitPreview": "Exit Preview",
  "stage.exitFullscreen": "Exit Fullscreen · Esc",

  // A/B Compare, Revisions & Tuning
  "ab.compareTitle": "Same-Seed Compare",
  "ab.sideA": "A · v{version}",
  "ab.sideB": "B · v{version}",
  "ab.exit": "Exit Compare",
  "ab.exportTarget": "Export Target: Side {side} · v{version}",
  "revision.readyBanner": "v{version} is ready to play — your current run continues.",
  "revision.playVersion": "Play v{version}",
  "revision.undo": "Undo",
  "revision.saveAsVersion": "Save as v{version}",
  "tuning.turnRate": "Turn Rate",
  "tuning.reset": "Reset",
  "tuning.saveVersion": "Save Version",

  // Welcome & Templates
  "welcome.headline": "Play for a minute, tweak one thing",
  "welcome.browseTemplates": "Browse all playable templates",
  "welcome.browseTemplatesCount": "Browse all {count} playable templates",
  "welcome.newBlank": "+ New Blank Project",
  "welcome.openFolder": "Open Folder…",
  "welcome.allProjects": "All Projects",
  "welcome.createAndStart": "Create & Start",
  "template.runeVault3d": "Rune Vault 3D",
  "template.healingCourtyard": "Healing Courtyard",
  "template.sunlitCoveFull": "Sunlit Cove",

  // Settings & Productization
  "settings.language": "Interface Language",
  "settings.languageZh": "Simplified Chinese (zh-CN)",
  "settings.languageEn": "English (en-US)",
  "settings.updates": "App Updates",
  "settings.checkUpdates": "Check for Updates",
  "settings.plugins": "Plugins",
  "composer.retryCancel": "Cancel auto-retry",
  "composer.queueClear": "Clear queue",
  "composer.queueAria": "Queued prompts",
  "export.menuTitle": "Export Factory (15 targets and Godot desktop)…",
  "export.menuDetail": "Playable ad networks, mini-game scaffolds, desktop launchers, and native Godot builds",
  "cloud.menuTitle": "Cloud Publish (Cloudflare, S3/R2, or GitHub)…",
  "cloud.menuDetail": "Upload to static hosting with live verification or export a deployment ZIP",
  "export.title": "Export Factory",
  "export.intro": "Choose a target to check and package the current revision.",
  "export.packaging": "Web, playable ads, and mini-games",
  "export.target": "Export target",
  "export.orientation": "Orientation",
  "export.landscape": "Landscape",
  "export.portrait": "Portrait",
  "export.appid": "App ID (optional for platform setup)",
  "export.cta": "App store URL (optional for playable ads)",
  "export.run": "Export package",
  "export.godotTitle": "Godot 4 native desktop export",
  "export.godotOnly": "Godot 4 projects only",
  "export.godotPlatform": "Desktop platform",
  "export.godotArchitecture": "CPU architecture",
  "export.godotAppName": "App display name (optional)",
  "export.godotBundle": "Bundle identifier (optional for macOS)",
  "export.godotCheck": "Check desktop templates",
  "export.godotExport": "Export Godot desktop package",
  "export.foot": "Exports use the accepted build and check its paths and target requirements.",
  "export.close": "Close",
  "export.option.mraid": "MRAID 3.0 playable ad (.html · ≤5 MB)",
  "export.option.applovin": "AppLovin playable ad (.html · ≤5 MB)",
  "export.option.unity": "Unity Ads playable ad (.html · ≤5 MB)",
  "export.option.pangle": "TikTok / Pangle playable ad (.zip · ≤5 MB)",
  "export.option.mintegral": "Mintegral playable ad (.html · ≤5 MB)",
  "export.option.moloco": "Moloco playable ad (no XHR) (.html · ≤5 MB)",
  "export.option.liftoff": "Liftoff / Vungle playable ad (.html · ≤5 MB)",
  "export.option.itch": "itch.io / web portal HTML5 ZIP (.zip)",
  "export.option.wechat": "WeChat mini-game scaffold (.zip · ≤20 MB)",
  "export.option.douyin": "Douyin mini-game scaffold (.zip · ≤20 MB)",
  "export.option.telegram": "Telegram Mini App scaffold (.zip · ≤50 MB)",
  "export.option.discord": "Discord Activity scaffold (.zip · ≤50 MB)",
  "export.option.launcher": "Desktop launcher ZIP (.zip · macOS/Win/Linux)",
  "export.adGroup": "Ad networks",
  "export.webGroup": "Mini-games, web portals, and desktop",
  "export.appidHint": "For example, wx1234567890abcdef or a Discord application ID",
  "export.ctaHint": "https://apps.apple.com/... or https://play.google.com/...",
  "export.godotAppNameHint": "Uses the current project name by default",
  "cloud.accountHint": "32-character account ID",
  "cloud.projectNameHint": "Lowercase letters, numbers, and hyphens, e.g. sunlit-cove",
  "cloud.regionHint": "auto or us-east-1",
  "cloud.prefixHint": "For example, games/sunlit-cove",
  "cloud.accessKeyHint": "AKIA... or R2 Access Key ID",
  "cloud.title": "Cloud Publish",
  "cloud.intro": "Publish a saved playable revision. First try the visuals, controls, and performance on your target devices.",
  "cloud.provider": "Hosting provider",
  "cloud.cf": "Cloudflare Pages (Direct Upload)",
  "cloud.s3": "Amazon S3 / Cloudflare R2 (SigV4)",
  "cloud.github": "GitHub Pages (Git Data API)",
  "cloud.byo": "Deployment ZIP (bring your own hosting)",
  "cloud.deployBranch": "Deployment branch (optional)",
  "cloud.customUrl": "Custom domain URL (optional)",
  "cloud.bucket": "Bucket name",
  "cloud.region": "Region (use auto for Cloudflare R2)",
  "cloud.prefix": "Object key prefix (optional)",
  "cloud.publicUrl": "Public base URL",
  "cloud.owner": "GitHub owner (user or organization)",
  "cloud.repo": "Repository name",
  "cloud.branch": "Publish branch",
  "cloud.cname": "Custom CNAME (hostname only, optional)",
  "cloud.launchers": "Include offline launchers for macOS, Windows, and Linux",
  "cloud.plannedUrl": "Planned HTTPS URL (optional, for a share QR code)",
  "cloud.save": "Save credential",
  "cloud.delete": "Delete credential",
  "cloud.notConfigured": "No saved credential",
  "cloud.publishVerify": "Publish and verify",
  "cloud.verify": "Verify the live entry page, critical assets, and release marker",
  "studio.localeHint": "Choose the Workbench language. Your preference is saved on this device.",
  "studio.gameTitle": "Local multiplayer and cloud saves",
  "studio.gameHelp": "Enable local multiplayer rooms and save testing on 127.0.0.1 for this project's preview. Access is revoked when you switch or close the project.",
  "studio.gameToggle": "Enable local game services for this project",
  "studio.gameOff": "Off",
  "studio.enginePluginsTitle": "Engine plugins",
  "studio.enginePluginsHelp": "Phaser 2D and Three.js 3D are built in and ready out of the box. Enable Godot 4 only when working with native Godot projects.",
  "studio.pluginGodot4Toggle": "Godot 4 native engine plugin",
  "studio.pluginEnabled": "Enabled",
  "studio.pluginDisabled": "Disabled",
  "studio.pluginsHelp": "Scan .pressmake/plugins and the user plugin directory. Review permissions and validation results for declarative plugins.",
  "studio.pluginsRefresh": "Refresh plugins",
  "studio.updateHelp": "Check the official release metadata on request. Download and install updates separately.",
  "studio.updateCheck": "Check for updates",
  "studio.nav": "Studio settings",
  "studio.done": "Done",
  "studio.footer": "Language and local service settings apply immediately.",
  "studio.panelTitle": "Studio settings and extensions",
  "studio.navDetail": "Language, local services, plugins, and updates",
  "studio.panelDetail": "Manage the Workbench language, local game services, plugins, and updates.",
  "composer.queueImages": "Images: {count}",
  "composer.queueMove": "Move up",
  "composer.queueRemove": "Remove from queue",
  "composer.queueAdded": "Added to the queue ({count} waiting).",
  "composer.queueCleared": "Cleared {count} queued prompts.",
  "composer.retryCancelled": "Auto-retry cancelled",
  "composer.retryDetail": "Rate limited. Retrying in {seconds}s (attempt {attempt}/{max}).",
  "export.targetLabel": "Exporting {target} · {engine}",
  "export.noRevision": "Save an accepted revision before exporting.",
  "export.godotIncompatible": " For Godot 4, choose itch.io, Telegram, Discord, the desktop launcher, or a native build.",
  "export.godotReady": "Godot 4 project",
  "export.godotHint": "Check local desktop templates and package a native build for macOS, Windows, or Linux.",
  "export.godotOtherHint": "Use the desktop launcher package for this engine.",
  "export.unavailable": "Export Factory is unavailable in this build.",
  "export.invalidCta": "Enter a valid HTTP or HTTPS app store URL.",
  "export.packagingNow": "Packaging and checking target requirements…",
  "export.pass": "Checks passed",
  "export.warn": "Review check results",
  "export.scaffold": "Scaffold · platform setup required",
  "export.extensionUnverified": "Advanced export · platform acceptance unverified",
  "export.scaffoldCheck": "Complete the integration in README-PLATFORM.txt before submitting to the platform.",
  "export.stats": "Raw {bytes} · Gzip / ZIP {compressed} · {count} files · SHA-256 {digest}…",
  "export.output": "Output file: {path}",
  "export.completed": "Package exported. Checks passed.",
  "export.completedWarn": "Package exported with items to review.",
  "export.error": "Export failed: {error}",
  "export.done": "Exported {profile}",
  "export.godotUnsupportedCheck": "Godot desktop template checks are unavailable in this build.",
  "export.godotChecking": "Checking {platform} ({arch}) export templates…",
  "export.godotTemplatesReady": "{platform} ({arch}) export templates are ready.",
  "export.godotTemplatesMissing": "{platform} ({arch}) export templates are missing{detail}",
  "export.godotMissingFiles": "Missing files: {files}",
  "export.godotDownload": "Open the official template download page",
  "export.godotBuiltOnly": "Choose a built Godot 4 revision for desktop export.",
  "export.godotUnsupportedExport": "Native Godot export is unavailable in this build.",
  "export.godotExporting": "Exporting the {platform} ({arch}) desktop package…",
  "export.godotDone": "Exported {platform} ({arch}) · {bytes} · {seconds}s · {path}",
  "export.godotToast": "Godot desktop package exported ({platform})",
  "export.godotError": "Godot desktop export failed: {error}",
  "cloud.targetLabel": "Publishing {target} · {engine}",
  "cloud.noRevision": "Save an accepted revision before publishing.",
  "cloud.notSupported": "Cloud Publish is unavailable in this build.",
  "cloud.cfSecretLabel": "Cloudflare API token (encrypted)",
  "cloud.cfSecretPlaceholder": "Paste a token with Cloudflare Pages Edit permission",
  "cloud.cfSecretHint": "The token is encrypted locally and used only with the Cloudflare API.",
  "cloud.s3SecretLabel": "S3/R2 secret access key (encrypted)",
  "cloud.s3SecretPlaceholder": "Enter the access key ID, then paste the secret access key",
  "cloud.s3SecretHint": "Credentials are bound to this HTTPS endpoint. Save credentials again if you change it.",
  "cloud.githubSecretLabel": "GitHub personal access token (encrypted)",
  "cloud.githubSecretPlaceholder": "Paste a fine-grained token with read/write Contents access to the repository",
  "cloud.githubSecretHint": "The token is encrypted locally and used only with the GitHub API.",
  "cloud.credentialSaved": "Credential saved",
  "cloud.package": "Export deployment ZIP",
  "cloud.publish": "Upload",
  "cloud.s3CredentialFields": "Enter the S3/R2 HTTPS endpoint and access key ID.",
  "cloud.enterSecret": "Paste a token or secret key first.",
  "cloud.savedSecret": "Saved the {provider} credential securely.",
  "cloud.saveError": "Could not save the credential: {error}",
  "cloud.deletedSecret": "Deleted the {provider} credential.",
  "cloud.deleteError": "Could not delete the credential: {error}",
  "cloud.cfFields": "Enter the Cloudflare account ID and project name.",
  "cloud.s3Fields": "Enter the S3/R2 bucket, HTTPS endpoint, and public base URL.",
  "cloud.githubFields": "Enter the GitHub owner and repository.",
  "cloud.packageNow": "Building the deployment ZIP…",
  "cloud.verifyNow": "Uploading and verifying the live release…",
  "cloud.uploadNow": "Uploading files…",
  "cloud.verifiedTitle": "Live release verified ({provider})",
  "cloud.packagedTitle": "Deployment ZIP exported",
  "cloud.pendingTitle": "Uploaded, live verification pending ({provider})",
  "cloud.fileStats": "{count} files · {bytes}",
  "cloud.deployment": " · Deployment ID {id}",
  "cloud.liveUrl": "Live URL: {url}",
  "cloud.copyLink": "Copy live link",
  "cloud.shareReadyTitle": "Live and ready to share — friends can play right away",
  "cloud.copyShareLink": "Copy share link",
  "cloud.copyShareCopy": "Copy share message",
  "cloud.shareCopyLabel": "Share message",
  "cloud.link": "Live game link",
  "cloud.openGame": "Open live game",
  "cloud.zipPath": "Deployment ZIP: {path}",
  "cloud.verifiedDetail": "The live entry page, critical assets, and release marker match the published build.",
  "cloud.zipDetail": "The deployment ZIP includes the release marker.",
  "cloud.pendingDetail": "Files uploaded. Live verification is pending for this revision.",
  "cloud.verified": "Published and verified",
  "cloud.pending": "Uploaded, live verification pending",
  "cloud.error": "Publish failed: {error}",
  "studio.localeChanged": "Interface language changed to English (en-US)",
  "studio.copy": "Copy",
  "studio.copyRow": "{label}: {value}",
  "studio.noProject": "No project open",
  "studio.openProject": "Open a project to enable local multiplayer and save testing.",
  "studio.gameOn": "On",
  "studio.gameOffHint": "Local game services are off. The preview runs offline.",
  "studio.gameHttp": "HTTP loopback URL",
  "studio.gameWs": "WebSocket URL",
  "studio.gameOrigin": "Allowed origin",
  "studio.gameReady": "Local multiplayer and save testing is enabled on 127.0.0.1.",
  "studio.gameUnavailable": "Local game services are unavailable in this build.",
  "studio.gameReadError": "Could not read local game services status: {error}",
  "studio.gameEnableToast": "Local game services enabled for this project.",
  "studio.gameDisableToast": "Local game services disabled for this project.",
  "studio.gameToggleError": "Could not change local game services: {error}",
  "studio.gameReloadFailed": "The preview could not reload. Refresh it to apply the new settings.",
  "studio.pluginsLoaded": "{count} loaded",
  "studio.pluginsUnavailable": "Plugin scanning is unavailable in this build.",
  "studio.pluginsScanning": "Scanning installed Schema v1 plugins…",
  "studio.pluginsFound": "Found {count} valid plugins",
  "studio.pluginsIssues": "Found {count} valid plugins and {issues} validation issues",
  "studio.pluginReadonly": "Read only",
  "studio.pluginsNone": "No installed plugins found in .pressmake/plugins or the user plugin directory.",
  "studio.pluginsError": "Plugin scan failed: {error}",
  "studio.updatesUnavailable": "Update checks are unavailable in this build.",
  "studio.updatesChecking": "Checking for the latest release…",
  "studio.up_to_date": "This app is up to date",
  "studio.update_available": "Version {version} is available",
  "studio.disabled": "Update checks are disabled",
  "studio.error": "Update check failed",
  "studio.updateVersions": "Current v{current} · Latest v{latest}",
  "studio.updateCurrent": "Current version v{current}",
  "studio.updateTime": "Checked: {timestamp}",
  "studio.updateRelease": "View release notes",
  "studio.updateError": "Update check failed: {error}",
  "export.profile.mraid": "Single-file MRAID 3.0 playable with mraid.open.",
  "export.profile.applovin": "Single-file AppLovin playable with MRAID first in the head.",
  "export.profile.unity-ads": "Single-file Unity Ads playable using host MRAID viewability events.",
  "export.profile.google-ads": "Google App Campaigns ZIP with ExitApi and orientation metadata.",
  "export.profile.meta": "Meta playable HTML with FbPlayableAd.onCTAClick.",
  "export.profile.tiktok-pangle": "TikTok / Pangle ZIP with the official SDK and orientation config.",
  "export.profile.mintegral": "Mintegral playable HTML with the game lifecycle and install hooks.",
  "export.profile.moloco": "Moloco playable HTML with offline assets and a raw HTML size limit.",
  "export.profile.liftoff": "Single-file Liftoff / Vungle playable with MRAID.",
  "export.profile.itch-zip": "Relative-path HTML5 ZIP for itch.io and other web portals.",
  "export.profile.wechat-minigame": "WeChat mini-game scaffold requiring a native runtime adapter.",
  "export.profile.douyin-minigame": "Douyin mini-game scaffold requiring a native runtime adapter.",
  "export.profile.telegram-miniapp": "Telegram Mini App scaffold requiring HTTPS hosting and BotFather setup.",
  "export.profile.discord-activity": "Discord Activity scaffold requiring the Embedded App SDK and URL mappings.",
  "export.profile.desktop-launcher-zip": "Offline loopback launchers for macOS, Windows, and Linux.",
  "help.title": "Keyboard Shortcuts & Quick Start",
  "help.subtitle": "Desktop accelerators and a 4-step creator guide — press ⌘/ or ? anytime",
  "help.quickstartTitle": "4-Step Creator Quickstart",
  "help.step1": "Describe your game idea",
  "help.step2": "Play live on the right",
  "help.step3": "Tune feel & generate 2D/3D/SFX",
  "help.step4": "Share playable link",
  "help.shortcutsTitle": "Keyboard Shortcuts",
  "help.scSettings": "Open Settings",
  "help.scTabs": "Switch Play / Tuning / Assets",
  "help.scDevTabs": "Switch Code / Diff (Developer Mode)",
  "help.scRestart": "Restart Current Playtest",
  "help.scUndoRedo": "Undo / Redo Revision",
  "help.scNewProject": "New Project",
  "help.scUiMode": "Toggle Creator / Developer Mode",
  "help.scHelp": "Open Shortcuts Help",
  "help.scEsc": "Close Modal / Exit Fullscreen",
  "help.or": "or",
  "help.footerHint": "Use Ctrl instead of ⌘ on Windows/Linux; Ctrl+Y also redoes revisions",
  "help.done": "Got it",
  "shortcut.undoToast": "Rolled back to v{parent} (press ⌘⇧Z to restore v{prev})",
  "shortcut.redoToast": "Restored v{version}",
  "shortcut.restartToast": "Restarted current playtest",

  // PressMake Cloud Public Publish & Release Manager
  "pmCloud.rootAria": "PressMake Cloud publish and release management",
  "pmCloud.mode.aria": "Choose publishing mode",
  "pmCloud.mode.cloud": "Public Link & Showcase",
  "pmCloud.mode.cloudDesc": "PressMake Cloud · Permanent URL",
  "pmCloud.mode.lan": "Local Wi-Fi QR",
  "pmCloud.mode.lanDesc": "No sign-in · Play on phone",
  "pmCloud.mode.selfHost": "Self-Host / Export",
  "pmCloud.mode.selfHostDesc": "CF Pages / GitHub / S3 / ZIP",
  "pmCloud.lan.title": "Play on Phone via Same Wi-Fi QR",
  "pmCloud.lan.desc": "Connect your phone to the same Wi-Fi and scan to test this build instantly in mobile browsers with no sign-in.",
  "pmCloud.lan.hint": "Great for quick hands-on playtesting; switch back to Public Link & Showcase to share with friends anywhere.",
  "pmCloud.lan.openBtn": "Open Mobile QR Now",
  "pmCloud.lan.backToCloud": "Back to Public Link",
  "pmCloud.selfHost.hint": "Self-Host / Offline Export: deploy to your own static host or export a standalone deployment ZIP.",
  "pmCloud.bridgeUnavailable": "PressMake Cloud publishing is not available in this desktop build yet. You can still use Local Wi-Fi QR or Self-Host Export.",
  "pmCloud.auth.loading": "Checking sign-in status…",
  "pmCloud.auth.signedOutTitle": "Sign in to PressMake Cloud",
  "pmCloud.auth.signedOutDesc": "Sign in to publish permanent playable links, choose Unlisted or Community Showcase, and manage or unpublish anytime.",
  "pmCloud.auth.loginGithub": "Sign in with GitHub",
  "pmCloud.auth.loginEmail": "Sign in with Email Code",
  "pmCloud.auth.startingLogin": "Opening browser…",
  "pmCloud.auth.pendingTitle": "Opened sign-in in your browser. Complete sign-in there to continue.",
  "pmCloud.auth.pendingLoopback": "Desktop will sync automatically once done, or click Refresh Status.",
  "pmCloud.auth.pendingManualOnly": "After signing in, copy the one-time code from the page and paste it below.",
  "pmCloud.auth.reopenBrowser": "Reopen Browser",
  "pmCloud.auth.checkStatus": "Refresh Status",
  "pmCloud.auth.cancelLogin": "Cancel",
  "pmCloud.auth.manualSummary": "Didn't sync automatically? Paste one-time code",
  "pmCloud.auth.manualHint": "Paste the one-time authorization code shown in your browser after signing in.",
  "pmCloud.auth.manualPlaceholder": "Paste one-time authorization code",
  "pmCloud.auth.manualSubmit": "Complete Sign-In",
  "pmCloud.auth.manualNeedStart": "Start GitHub or Email sign-in above before pasting a code.",
  "pmCloud.auth.manualCodeEmpty": "Paste the one-time authorization code shown in your browser.",
  "pmCloud.auth.completing": "Completing sign-in…",
  "pmCloud.auth.signedInToast": "Signed in to PressMake Cloud",
  "pmCloud.auth.logout": "Sign Out",
  "pmCloud.auth.loggedOutToast": "Signed out of PressMake Cloud",
  "pmCloud.auth.refresh": "Refresh",
  "pmCloud.auth.providerGithub": "GitHub",
  "pmCloud.auth.providerEmail": "Email",
  "pmCloud.auth.quotaSummary": "Today {dailyUsed}/{dailyLimit} · Active {activeUsed}/{activeLimit} · Storage {storageUsed}/{storageLimit}",
  "pmCloud.auth.error": "Sign-in error: {error}",
  "pmCloud.preflight.noRevision": "No saved playable revision yet. Save a revision before publishing.",
  "pmCloud.preflight.godotUnsupported": "Godot 4 projects are not supported for web cloud hosting yet. Use ZIP or native Godot desktop export instead.",
  "pmCloud.preflight.engineUnsupported": "This project runtime ({engine}) is not supported for cloud hosting yet. Use ZIP or desktop export instead.",
  "pmCloud.preflight.openExportFallback": "Open ZIP / Desktop Export",
  "pmCloud.form.sectionTitle": "Publish Current Version",
  "pmCloud.form.visibilityLabel": "Visibility",
  "pmCloud.form.unlistedTitle": "Link Only",
  "pmCloud.form.unlistedBadge": "Unlisted",
  "pmCloud.form.unlistedDesc": "Hidden from the community showcase and search engines; playable only with the link.",
  "pmCloud.form.publicTitle": "Community Showcase",
  "pmCloud.form.publicBadge": "Public",
  "pmCloud.form.publicDesc": "Listed in the community showcase so anyone can discover and play online.",
  "pmCloud.form.titleLabel": "Game Title",
  "pmCloud.form.titlePlaceholder": "Enter a game title (1–80 chars)",
  "pmCloud.form.descLabel": "Description (Optional)",
  "pmCloud.form.descPlaceholder": "Briefly describe gameplay, controls, or inspiration (up to 500 chars)",
  "pmCloud.form.tagsLabel": "Tags (up to 6)",
  "pmCloud.form.tagsPlaceholder": "Type a tag and press Enter (e.g. action, pixel, 3D)",
  "pmCloud.form.tagsAdd": "Add",
  "pmCloud.form.tagsCount": "{count} / {max}",
  "pmCloud.form.tagRemoveAria": "Remove tag {tag}",
  "pmCloud.form.tagMaxError": "You can add at most {max} tags.",
  "pmCloud.form.tagInvalidError": "Tags must be 1–24 letters, numbers, spaces, hyphens, or underscores.",
  "pmCloud.form.tagDuplicateError": "This tag is already added.",
  "pmCloud.form.coverToggle": "Include project cover image",
  "pmCloud.form.coverAttachedHint": "Your current project cover will be attached automatically.",
  "pmCloud.form.coverMissingHint": "Attaches your project cover if present; capture a stage frame first for a nicer preview card.",
  "pmCloud.form.coverCaptureBtn": "Capture Cover",
  "pmCloud.form.publishBtn": "Publish Permanent Link",
  "pmCloud.form.publishingBtn": "Publishing…",
  "pmCloud.form.signInFirstHint": "Sign in above before publishing.",
  "pmCloud.form.validationTitle": "Title must be 1–80 characters.",
  "pmCloud.form.validationDesc": "Description cannot exceed {max} characters.",
  "pmCloud.form.validationGeneric": "Please check your inputs: {error}",
  "pmCloud.progress.cancel": "Cancel",
  "pmCloud.progress.canceling": "Canceling…",
  "pmCloud.progress.canceledToast": "Publish canceled",
  "pmCloud.progress.filesCount": "{completed} / {total} files",
  "pmCloud.progress.stepCheck": "Check",
  "pmCloud.progress.stepPrepare": "Prepare",
  "pmCloud.progress.stepCover": "Cover",
  "pmCloud.progress.stepUpload": "Upload",
  "pmCloud.progress.stepCommit": "Finalize",
  "pmCloud.stage.preflight": "Checking build files…",
  "pmCloud.stage.scanning_secrets": "Running safety and privacy checks…",
  "pmCloud.stage.creating_session": "Preparing upload…",
  "pmCloud.stage.uploading_cover": "Uploading cover image…",
  "pmCloud.stage.uploading_files": "Uploading game files…",
  "pmCloud.stage.committing": "Finalizing release…",
  "pmCloud.stage.verifying": "Verifying live play link…",
  "pmCloud.stage.done": "Published",
  "pmCloud.stage.canceled": "Publish canceled",
  "pmCloud.stage.error": "Publish failed",
  "pmCloud.result.title": "Published and Ready to Play",
  "pmCloud.result.immutableNote": "Locked immutable version v{version} (#{releaseId}); future updates publish a new link while keeping past versions intact.",
  "pmCloud.result.qrAlt": "Playable link QR code",
  "pmCloud.result.playUrlLabel": "Playable link",
  "pmCloud.result.copyLink": "Copy Link",
  "pmCloud.result.copyShare": "Copy Share Text",
  "pmCloud.result.shareCopyLabel": "Share text",
  "pmCloud.result.shareCopyTemplate": "I made a playable game \"{title}\" with Press Make — play it directly here: {url}",
  "pmCloud.result.openPlay": "Open in Browser",
  "pmCloud.result.stats": "{files} files · {bytes}",
  "pmCloud.result.publishedToast": "Game published with a permanent link",
  "pmCloud.result.error": "Publish failed: {error}",
  "pmCloud.badge.unlisted": "Link Only · Unlisted",
  "pmCloud.badge.public": "Showcase · Public",
  "pmCloud.badge.localOnly": "Local Record",
  "pmCloud.status.active": "Live",
  "pmCloud.status.hidden_under_review": "Under Review",
  "pmCloud.status.unpublished_by_author": "Unpublished",
  "pmCloud.status.taken_down": "Removed",
  "pmCloud.releases.title": "Published Releases",
  "pmCloud.releases.filterProject": "This Project",
  "pmCloud.releases.filterAll": "All Account",
  "pmCloud.releases.refresh": "Refresh",
  "pmCloud.releases.loading": "Loading published releases…",
  "pmCloud.releases.emptyProject": "No public releases published for this project yet.",
  "pmCloud.releases.emptyAll": "No public releases published under this account yet.",
  "pmCloud.releases.signInForSync": "Sign in to sync cloud releases, switch visibility, edit details, or unpublish.",
  "pmCloud.releases.loadError": "Could not load releases: {error}",
  "pmCloud.releases.copyLink": "Copy Link",
  "pmCloud.releases.openPlay": "Play",
  "pmCloud.releases.makePublic": "Publish to Showcase",
  "pmCloud.releases.makeUnlisted": "Set Link Only",
  "pmCloud.releases.edit": "Edit",
  "pmCloud.releases.unpublish": "Unpublish",
  "pmCloud.releases.editTitleLabel": "Title",
  "pmCloud.releases.editDescLabel": "Description",
  "pmCloud.releases.editSave": "Save Changes",
  "pmCloud.releases.editCancel": "Cancel",
  "pmCloud.releases.unpublishConfirmText": "Unpublishing disables this link immediately and cannot be undone. Continue?",
  "pmCloud.releases.unpublishConfirmBtn": "Confirm Unpublish",
  "pmCloud.releases.unpublishCancelBtn": "Keep Live",
  "pmCloud.releases.updatedToast": "Release details updated",
  "pmCloud.releases.visibilityUpdatedToast": "Release visibility updated",
  "pmCloud.releases.unpublishedToast": "Release unpublished",
  "pmCloud.releases.actionError": "Action failed: {error}",

  // PressMake Cloud Phase 1.5 — Plan A Titlebar Switch & Apple Craft Community Gallery
  "titlebar.workspaceModeAria": "Main workspace switch",
  "titlebar.modeCreate": "Create",
  "titlebar.modeCommunity": "Community",
  "pmCommunity.overlayAria": "PressMake Community Gallery",
  "pmCommunity.title": "Community",
  "pmCommunity.subtitle": "Discover and play PressMake creator games instantly",
  "pmCommunity.filter.mine": "My Releases",
  "pmCommunity.filter.mineChip": "My Releases",
  "pmCommunity.filter.allGames": "All Community",
  "pmCommunity.filter.clearTag": "Clear tag filter",
  "pmCommunity.auth.signInBtn": "Sign In",
  "pmCommunity.auth.accountAria": "Account & My Releases",
  "pmCommunity.auth.connectedSub": "Connected · {host}",
  "pmCommunity.auth.signOut": "Sign Out",
  "pmCommunity.auth.signedOutToast": "Signed out of PressMake Cloud",
  "pmCommunity.auth.bannerDesc": "Sign in to PressMake Cloud to like games and browse all releases you have published.",
  "pmCommunity.action.refresh": "Refresh",
  "pmCommunity.action.back": "Back",
  "pmCommunity.action.retry": "Retry",
  "pmCommunity.action.clearFilters": "Clear Filters",
  "pmCommunity.action.loadMore": "Load More",
  "pmCommunity.action.loadingMore": "Loading…",
  "pmCommunity.sort.aria": "Sort community games",
  "pmCommunity.sort.latest": "Latest",
  "pmCommunity.sort.views": "Most Viewed",
  "pmCommunity.sort.likes": "Most Liked",
  "pmCommunity.range.aria": "Filter by time range",
  "pmCommunity.range.all": "All Time",
  "pmCommunity.range.week": "This Week",
  "pmCommunity.range.month": "This Month",
  "pmCommunity.engine.aria": "Filter by game type",
  "pmCommunity.engine.all": "All Types",
  "pmCommunity.engine.2d": "2D Only",
  "pmCommunity.engine.3d": "3D Only",
  "pmCommunity.search.placeholder": "Search games or creators",
  "pmCommunity.search.aria": "Search games or creators",
  "pmCommunity.search.clear": "Clear search",
  "pmCommunity.mine.signedOutTitle": "Sign in to PressMake Cloud to view your releases",
  "pmCommunity.mine.signedOutDesc": "View every public and unlisted game you published and keep your likes in sync.",
  "pmCommunity.mine.browsePublic": "Browse All Community",
  "pmCommunity.bridgeUnavailable": "PressMake Cloud Community is not available in this desktop build.",
  "pmCommunity.error.title": "Could not load community games",
  "pmCommunity.error.loadFailed": "Failed to load community feed: {error}",
  "pmCommunity.empty.title": "No community games yet",
  "pmCommunity.empty.desc": "Publish your first PressMake game as Public to showcase it here.",
  "pmCommunity.empty.mineTitle": "You have not published any games yet",
  "pmCommunity.empty.mineDesc": "Switch back to Create, open a project, and click Publish in the top-right bar to share your first game.",
  "pmCommunity.empty.filteredTitle": "No matching games found",
  "pmCommunity.empty.filteredDesc": "Try a different keyword, time range, or clear active filters.",
  "pmCommunity.card.playBadge": "▶ Play",
  "pmCommunity.metrics.viewsTitle": "{count} views",
  "pmCommunity.like.likeTitle": "Like",
  "pmCommunity.like.unlikeTitle": "Unlike",
  "pmCommunity.like.signInRequired": "Sign in to PressMake Cloud to like games",
  "pmCommunity.like.failed": "Could not update like. Please try again.",
  "pmCommunity.player.loading": "Launching isolated sandbox…",
  "pmCommunity.player.invalidRelease": "Invalid release identifier; cannot launch sandbox.",
  "pmCommunity.player.byAuthor": "by {author} · {engine}",
  "pmCommunity.player.close": "Close player",
  "pmCommunity.player.likeLabel": "Like",
  "pmCommunity.player.likedLabel": "Liked",
  "pmCommunity.player.copyLink": "Copy Link",
  "pmCommunity.player.copiedShort": "Copied ✓",
  "pmCommunity.player.playUrlLabel": "Play link",
  "pmCommunity.player.copiedToast": "Play link copied",
  "pmCommunity.player.qrBtn": "QR Code",
  "pmCommunity.player.qrTitle": "Scan to Play on Mobile",
  "pmCommunity.player.qrAlt": "Game play link QR code",
  "pmCommunity.player.qrHint": "Scan with your phone camera to play in mobile browser",
  "pmCommunity.player.openBrowser": "Open in Browser",
  "pmCommunity.player.report": "Report",
};

export const I18N_DICTIONARIES: Readonly<Record<WorkbenchLocale, Readonly<Record<I18nKey, string>>>> = {
  "zh-CN": ZH_CN_DICTIONARY,
  "en-US": EN_US_DICTIONARY,
};

export type I18nParams = Readonly<Record<string, string | number>>;

export interface I18nStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface I18nElementLike {
  textContent: string | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
}

export interface I18nDomRoot {
  querySelectorAll(selector: string): Iterable<I18nElementLike>;
  documentElement?: { lang: string };
}

export interface DetectPreferredLocaleOptions {
  storage?: Pick<I18nStorageLike, "getItem"> | null;
  storageKey?: string;
  navigatorLanguage?: string | null;
  /** Keep false by default so zh-CN stays deterministic across English CI/OS hosts unless opted in. */
  useNavigatorFallback?: boolean;
  defaultLocale?: WorkbenchLocale;
}

export interface CreateWorkbenchI18nOptions {
  initialLocale?: WorkbenchLocale;
  storage?: I18nStorageLike | null;
  storageKey?: string;
  navigatorLanguage?: string | null;
  useNavigatorFallback?: boolean;
}

export interface WorkbenchI18n {
  getLocale(): WorkbenchLocale;
  setLocale(locale: WorkbenchLocale, root?: I18nDomRoot | null): WorkbenchLocale;
  t(key: I18nKey, params?: I18nParams): string;
  applyToDom(root: I18nDomRoot): number;
  subscribe(listener: (locale: WorkbenchLocale) => void): () => void;
}

export function isSupportedLocale(value: unknown): value is WorkbenchLocale {
  return value === "zh-CN" || value === "en-US";
}

export function normalizeLocaleTag(tag: string | null | undefined): WorkbenchLocale | null {
  if (!tag) return null;
  const lower = tag.trim().toLowerCase();
  if (!lower) return null;
  if (lower === "zh-cn" || lower === "zh" || lower.startsWith("zh-")) return "zh-CN";
  if (lower === "en-us" || lower === "en" || lower.startsWith("en-")) return "en-US";
  return null;
}

function getDefaultBrowserStorage(): I18nStorageLike | null {
  try {
    const candidate = (globalThis as { localStorage?: I18nStorageLike }).localStorage;
    if (
      candidate &&
      typeof candidate.getItem === "function" &&
      typeof candidate.setItem === "function"
    ) {
      return candidate;
    }
  } catch {
    // Sandboxed environments may throw on localStorage getter.
  }
  return null;
}

function safeStorageGet(
  storage: Pick<I18nStorageLike, "getItem"> | null | undefined,
  key: string,
): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(
  storage: I18nStorageLike | null | undefined,
  key: string,
  value: string,
): void {
  if (!storage) return;
  try {
    storage.setItem(key, value);
  } catch {
    // Ignore storage write errors in restricted modes.
  }
}

export function detectPreferredLocale(options?: DetectPreferredLocaleOptions): WorkbenchLocale {
  const storageKey = options?.storageKey ?? I18N_STORAGE_KEY;
  const storage = options?.storage !== undefined ? options.storage : getDefaultBrowserStorage();
  const persisted = normalizeLocaleTag(safeStorageGet(storage, storageKey));
  if (persisted) return persisted;

  if (options?.useNavigatorFallback === true) {
    const navLang =
      options.navigatorLanguage !== undefined
        ? options.navigatorLanguage
        : (globalThis as { navigator?: { language?: string } }).navigator?.language;
    const fromNav = normalizeLocaleTag(navLang);
    if (fromNav) return fromNav;
  }

  return options?.defaultLocale ?? DEFAULT_WORKBENCH_LOCALE;
}

function isKnownKey(key: string): key is I18nKey {
  return Object.prototype.hasOwnProperty.call(ZH_CN_DICTIONARY, key);
}

function interpolate(template: string, params: I18nParams | undefined): string {
  if (!params) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) return match;
    return String(params[name]);
  });
}

function parseParamsAttribute(raw: string | null): I18nParams | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const out: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" || typeof v === "number") {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return undefined;
  }
}

export function createWorkbenchI18n(options?: CreateWorkbenchI18nOptions): WorkbenchI18n {
  const storageKey = options?.storageKey ?? I18N_STORAGE_KEY;
  const storage = options?.storage !== undefined ? options.storage : getDefaultBrowserStorage();
  let currentLocale: WorkbenchLocale =
    options?.initialLocale && isSupportedLocale(options.initialLocale)
      ? options.initialLocale
      : detectPreferredLocale({
          storage,
          storageKey,
          ...(options?.navigatorLanguage !== undefined
            ? { navigatorLanguage: options.navigatorLanguage }
            : {}),
          ...(options?.useNavigatorFallback !== undefined
            ? { useNavigatorFallback: options.useNavigatorFallback }
            : {}),
        });

  const listeners = new Set<(locale: WorkbenchLocale) => void>();

  function t(key: I18nKey, params?: I18nParams): string {
    const dict = I18N_DICTIONARIES[currentLocale] ?? ZH_CN_DICTIONARY;
    const template = dict[key] ?? ZH_CN_DICTIONARY[key];
    return interpolate(template, params);
  }

  /**
   * Translates [data-i18n], [data-i18n-title], [data-i18n-placeholder], and [data-i18n-aria-label]
   * using safe textContent / setAttribute ONLY (no raw HTML injection, never mutates id or data-testid).
   */
  function applyToDom(root: I18nDomRoot): number {
    let applied = 0;
    if (root.documentElement) {
      root.documentElement.lang = currentLocale;
    }

    for (const el of root.querySelectorAll("[data-i18n]")) {
      const key = el.getAttribute("data-i18n");
      if (!key || !isKnownKey(key)) continue;
      const params = parseParamsAttribute(el.getAttribute("data-i18n-params"));
      el.textContent = t(key, params);
      applied++;
    }

    for (const el of root.querySelectorAll("[data-i18n-title]")) {
      const key = el.getAttribute("data-i18n-title");
      if (!key || !isKnownKey(key)) continue;
      const params = parseParamsAttribute(el.getAttribute("data-i18n-params"));
      el.setAttribute("title", t(key, params));
      applied++;
    }

    for (const el of root.querySelectorAll("[data-i18n-placeholder]")) {
      const key = el.getAttribute("data-i18n-placeholder");
      if (!key || !isKnownKey(key)) continue;
      const params = parseParamsAttribute(el.getAttribute("data-i18n-params"));
      el.setAttribute("placeholder", t(key, params));
      applied++;
    }

    for (const el of root.querySelectorAll("[data-i18n-aria-label]")) {
      const key = el.getAttribute("data-i18n-aria-label");
      if (!key || !isKnownKey(key)) continue;
      const params = parseParamsAttribute(el.getAttribute("data-i18n-params"));
      el.setAttribute("aria-label", t(key, params));
      applied++;
    }

    for (const el of root.querySelectorAll("[data-i18n-label]")) {
      const key = el.getAttribute("data-i18n-label");
      if (key && isKnownKey(key)) {
        el.setAttribute("label", t(key));
        applied++;
      }
    }

    return applied;
  }

  function setLocale(locale: WorkbenchLocale, root?: I18nDomRoot | null): WorkbenchLocale {
    const normalized = isSupportedLocale(locale) ? locale : DEFAULT_WORKBENCH_LOCALE;
    currentLocale = normalized;
    safeStorageSet(storage, storageKey, normalized);
    if (root) {
      applyToDom(root);
    }
    for (const listener of [...listeners]) {
      listener(currentLocale);
    }
    return currentLocale;
  }

  return {
    getLocale: () => currentLocale,
    setLocale,
    t,
    applyToDom,
    subscribe(listener: (locale: WorkbenchLocale) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** Mark dynamic copy for retranslating in place without replaying its request. */
export function setLocalizedText(
  element: HTMLElement,
  t: WorkbenchI18n["t"],
  key?: I18nKey,
  params?: I18nParams,
): void {
  if (key) element.setAttribute("data-i18n", key);
  else element.removeAttribute("data-i18n");
  if (params) element.setAttribute("data-i18n-params", JSON.stringify(params));
  else element.removeAttribute("data-i18n-params");
  element.textContent = key ? t(key, params) : "";
}
