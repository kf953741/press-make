/**
 * Server-rendered HTML templates for PressMake Cloud Portal:
 *   - `/` OhMyGame-aligned dark 4-column 16:9 Community Gallery
 *   - `/g/{releaseId}` Game Play Shell (strict sandbox iframe + engagement bar + always-on report modal)
 *   - `/g/{releaseId}?embed=1` Chromeless 100vw×100vh Desktop Embed Shell
 *   - `/auth/desktop` Desktop PKCE Sign-In Landing Page (GitHub OAuth + Email 6-Digit OTP + Turnstile)
 *   - Unavailable / Hidden / Taken Down status views
 *
 * SECURITY INVARIANT: Every user-controlled string passes through `escapeHtmlText()`.
 * Zero inline `<script>` tags so CSP remains strictly `script-src 'self'`.
 */

import {
  CLOUD_API_ROUTES,
  CLOUD_REPORT_REASONS,
  escapeHtmlText,
  isAllowedDesktopCloudCoverUrl,
  isSafeCloudAvatarUrl,
  normalizeCloudFeedSort,
  type CloudCommunityReleaseCard,
  type CloudFeedQuery,
  type CloudPublishedRelease,
  type CloudReleaseStatus,
  type CloudUserProfile,
  type GameIframeAttributes,
  type NormalizedCloudOriginConfig,
} from "@pressmake/cloud-contract";

const SHARED_STYLES = `
:root{
  --bg:#080a0f;
  --bg-elev:#0e121b;
  --panel:#131825;
  --panel-2:#1a2133;
  --panel-hover:#202940;
  --line:rgba(255,255,255,.08);
  --line-strong:rgba(255,255,255,.16);
  --text:#f3f6ff;
  --muted:#8f9db9;
  --accent:#6b7cff;
  --accent-soft:rgba(107,124,255,.18);
  --accent-2:#39d0a4;
  --like:#ff5b84;
  --like-soft:rgba(255,91,132,.16);
  --danger:#ff647c;
  --radius-lg:16px;
  --radius-md:12px;
  --radius-sm:9px;
}
*{box-sizing:border-box}
html{color-scheme:dark}
body{margin:0;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB",sans-serif;background:radial-gradient(circle at 18% -10%,rgba(107,124,255,.14),transparent 42%),radial-gradient(circle at 86% 0%,rgba(57,208,164,.08),transparent 36%),var(--bg);color:var(--text);min-height:100vh;-webkit-font-smoothing:antialiased}
a{color:inherit;text-decoration:none}
button,input,select,textarea{font:inherit}
.pm-wrap{max-width:1360px;margin:0 auto;padding:0 24px}

/* Top Navigation */
.pm-nav{border-bottom:1px solid var(--line);background:rgba(8,10,15,.84);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);position:sticky;top:0;z-index:30}
.pm-nav-in{display:flex;align-items:center;justify-content:space-between;gap:16px;height:62px}
.pm-brand{font-weight:800;letter-spacing:-.02em;font-size:17px;display:inline-flex;align-items:center;gap:10px}
.pm-brand-mark{width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg,#6b7cff,#39d0a4);display:inline-flex;align-items:center;justify-content:center;font-size:14px;font-weight:900;color:#080a0f;box-shadow:0 4px 14px rgba(107,124,255,.35)}
.pm-nav-actions{display:flex;align-items:center;gap:8px}
.pm-pill{display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:999px;font-size:13px;font-weight:500;border:1px solid var(--line);background:rgba(255,255,255,.03);color:var(--muted);transition:all .16s ease}
.pm-pill:hover{border-color:var(--line-strong);color:var(--text);background:rgba(255,255,255,.07)}
.pm-pill.active{border-color:rgba(107,124,255,.55);color:#fff;background:var(--accent-soft)}
.pm-btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;padding:8px 14px;border-radius:10px;border:1px solid var(--line-strong);background:var(--panel-2);color:var(--text);font-size:13px;font-weight:600;cursor:pointer;transition:all .16s ease}
.pm-btn:hover{background:var(--panel-hover);border-color:rgba(255,255,255,.26)}
.pm-btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
.pm-btn.primary:hover{background:#7b8aff;border-color:#7b8aff}
.pm-btn.danger{border-color:rgba(255,100,124,.45);color:#ffd5dc;background:rgba(255,100,124,.08)}
.pm-btn.danger:hover{background:rgba(255,100,124,.18)}
.pm-btn.ghost{background:transparent;border-color:var(--line);color:var(--muted)}
.pm-btn.ghost:hover{color:var(--text);border-color:var(--line-strong)}

/* Gallery Hero & Filter Bar */
.pm-hero{padding:26px 0 14px}
.pm-hero-head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:18px}
.pm-hero h1{margin:0 0 6px;font-size:26px;font-weight:800;letter-spacing:-.025em}
.pm-hero p{margin:0;color:var(--muted);font-size:14px}

.pm-filter-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;padding:12px 14px;border-radius:14px;background:var(--panel);border:1px solid var(--line);margin-bottom:14px}
.pm-filter-left,.pm-filter-right{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.pm-seg{display:inline-flex;align-items:center;gap:4px;padding:3px;border-radius:11px;background:var(--bg-elev);border:1px solid var(--line)}
.pm-seg-item{padding:6px 13px;border-radius:8px;font-size:13px;font-weight:600;color:var(--muted);transition:all .15s ease;white-space:nowrap}
.pm-seg-item:hover{color:var(--text)}
.pm-seg-item.active{background:var(--accent);color:#fff;box-shadow:0 2px 10px rgba(107,124,255,.35)}

.pm-input,.pm-select,.pm-textarea{background:var(--bg-elev);border:1px solid var(--line-strong);border-radius:10px;color:var(--text);padding:8px 12px;font-size:13px;outline:none;transition:border-color .15s ease}
.pm-input:focus,.pm-select:focus,.pm-textarea:focus{border-color:var(--accent)}
.pm-search-group{display:inline-flex;align-items:center;gap:6px}
.pm-search-input{width:230px}

.pm-subfilters{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:20px}

/* 4-Column 16:9 Gallery Grid */
.pm-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:20px;padding-bottom:44px}
@media (max-width:1180px){.pm-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media (max-width:820px){.pm-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}}
@media (max-width:540px){.pm-grid{grid-template-columns:1fr}.pm-search-input{width:170px}.pm-wrap{padding:0 16px}}

.pm-card{position:relative;background:var(--panel);border:1px solid var(--line);border-radius:14px;overflow:visible;display:flex;flex-direction:column;transition:transform .18s ease,border-color .18s ease,box-shadow .18s ease}
.pm-card:hover,.pm-card:focus-within{transform:translateY(-3px);border-color:rgba(107,124,255,.45);box-shadow:0 16px 36px rgba(0,0,0,.46);z-index:5}
.pm-cover-wrap{position:relative}
.pm-cover{position:relative;aspect-ratio:16/9;border-radius:13px 13px 0 0;background:radial-gradient(circle at 22% 20%,#24345c,#0f1422 74%);display:flex;align-items:center;justify-content:center;overflow:hidden}
.pm-cover img{width:100%;height:100%;object-fit:cover;display:block;transition:transform .28s ease}
.pm-card:hover .pm-cover img{transform:scale(1.04)}
.pm-cover-fallback{font-size:13px;font-weight:600;color:var(--muted);padding:12px;text-align:center}
.pm-engine-badge{position:absolute;top:10px;right:10px;padding:3px 8px;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:.02em;background:rgba(8,10,15,.72);border:1px solid rgba(255,255,255,.14);color:#dce5ff;backdrop-filter:blur(8px);pointer-events:none}

/* Hover Description Tooltip Bubble */
.pm-card-tooltip{position:absolute;left:10px;right:10px;bottom:10px;padding:10px 12px;border-radius:11px;background:rgba(9,12,20,.92);border:1px solid rgba(255,255,255,.16);box-shadow:0 10px 26px rgba(0,0,0,.55);color:#e6edff;font-size:12px;line-height:1.48;backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);opacity:0;transform:translateY(6px);transition:opacity .16s ease,transform .16s ease;pointer-events:none;z-index:8;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}
.pm-card:hover .pm-card-tooltip,.pm-card:focus-within .pm-card-tooltip{opacity:1;transform:translateY(0)}

.pm-card-body{padding:12px 14px 13px;display:flex;flex-direction:column;gap:10px;flex:1}
.pm-card-title{font-weight:700;font-size:15px;margin:0;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pm-card-title a:hover{color:#c9d3ff}
.pm-tags{display:flex;flex-wrap:wrap;gap:5px}
.pm-tag{font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(255,255,255,.04);border:1px solid var(--line);color:var(--muted)}
.pm-tag:hover{border-color:var(--line-strong);color:var(--text)}

.pm-card-footer{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:auto;padding-top:9px;border-top:1px solid var(--line)}
.pm-author{display:inline-flex;align-items:center;gap:7px;min-width:0;font-size:12px;color:var(--muted)}
.pm-author-name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pm-avatar{width:22px;height:22px;border-radius:999px;object-fit:cover;flex:0 0 22px;border:1px solid var(--line-strong);background:var(--panel-2)}
.pm-avatar-fallback{width:22px;height:22px;border-radius:999px;flex:0 0 22px;display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;color:#fff;background:linear-gradient(135deg,#5a6cff,#2fb996);border:1px solid rgba(255,255,255,.16)}
.pm-stats{display:inline-flex;align-items:center;gap:8px;flex-shrink:0}
.pm-stat{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.pm-like-btn{display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border-radius:999px;border:1px solid var(--line);background:rgba(255,255,255,.03);color:var(--muted);font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;cursor:pointer;transition:all .15s ease}
.pm-like-btn:hover{border-color:rgba(255,91,132,.45);color:#ffd0dd;background:var(--like-soft)}
.pm-like-btn.is-liked{border-color:rgba(255,91,132,.55);color:var(--like);background:var(--like-soft)}
.pm-like-btn[data-pending="true"]{opacity:.65;cursor:wait}

/* Play Shell */
.pm-stage-shell{margin:20px 0;background:#04060c;border:1px solid var(--line-strong);border-radius:16px;overflow:hidden;box-shadow:0 20px 50px rgba(0,0,0,.45)}
.pm-stage-frame{width:100%;aspect-ratio:16/9;max-height:76vh;border:0;display:block;background:#000}
.pm-toolbar{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;padding:14px 18px;background:var(--panel);border-top:1px solid var(--line)}
.pm-toolbar-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.pm-toolbar-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.pm-info-panel{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:18px 20px;margin-bottom:36px}
.pm-info-head{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px;color:var(--muted);font-size:13px}

/* Modals, Auth & Empty States */
.pm-modal-backdrop{position:fixed;inset:0;background:rgba(4,6,12,.78);backdrop-filter:blur(6px);display:grid;place-items:center;padding:20px;z-index:50}
.pm-modal-backdrop[hidden]{display:none}
.pm-modal{max-width:480px;width:100%;background:var(--panel);border:1px solid var(--line-strong);border-radius:16px;padding:22px;display:flex;flex-direction:column;gap:12px;box-shadow:0 20px 60px rgba(0,0,0,.6)}
.pm-status{font-size:13px;padding:10px 12px;border-radius:10px;background:rgba(57,208,164,.12);border:1px solid rgba(57,208,164,.35);color:#b9f8e4}
.pm-status[data-state="error"]{background:rgba(255,100,124,.12);border-color:rgba(255,100,124,.4);color:#ffd5dc}
.pm-auth-card{max-width:480px;margin:48px auto;background:var(--panel);border:1px solid var(--line-strong);border-radius:16px;padding:26px;display:flex;flex-direction:column;gap:14px}
.pm-divider{display:flex;align-items:center;gap:10px;color:var(--muted);font-size:12px}
.pm-divider::before,.pm-divider::after{content:"";flex:1;height:1px;background:var(--line)}
.pm-code-box{background:#090d17;border:1px solid var(--line-strong);border-radius:10px;padding:12px;font-family:ui-monospace,SFMono-Regular,monospace;font-size:13px;word-break:break-all;color:#8ef0c0}
.pm-empty{padding:52px 24px;text-align:center;color:var(--muted);background:var(--panel);border:1px dashed var(--line-strong);border-radius:16px;display:flex;flex-direction:column;align-items:center;gap:12px}
.pm-empty h2{margin:0;color:var(--text);font-size:18px}
.pm-empty p{margin:0;max-width:460px;font-size:14px;line-height:1.5}
.pm-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);padding:10px 16px;border-radius:999px;background:rgba(16,21,34,.96);border:1px solid var(--line-strong);color:var(--text);font-size:13px;font-weight:500;box-shadow:0 12px 32px rgba(0,0,0,.5);z-index:60}
.pm-toast[data-state="error"]{border-color:rgba(255,100,124,.5);color:#ffd5dc}
.pm-toast[hidden]{display:none}
`;

function renderAvatarHtml(params: {
  readonly displayName: string;
  readonly handle: string;
  readonly avatarUrl?: string;
  readonly origins?: NormalizedCloudOriginConfig;
}): string {
  const safeAvatar =
    params.avatarUrl && isSafeCloudAvatarUrl(params.avatarUrl, params.origins)
      ? params.avatarUrl
      : undefined;
  if (safeAvatar) {
    return `<img class="pm-avatar" src="${escapeHtmlText(safeAvatar)}" alt="${escapeHtmlText(params.displayName)}" loading="lazy" referrerpolicy="no-referrer" />`;
  }
  const initialSource = (params.displayName || params.handle || "P").trim();
  const initial = Array.from(initialSource)[0]?.toUpperCase() || "P";
  return `<span class="pm-avatar-fallback" aria-hidden="true">${escapeHtmlText(initial)}</span>`;
}

function renderLikeButtonHtml(params: {
  readonly releaseId: string;
  readonly likeCount: number;
  readonly liked: boolean;
  readonly extraClass?: string;
}): string {
  const cls = ["pm-like-btn", params.liked ? "is-liked" : "", params.extraClass ?? ""]
    .filter(Boolean)
    .join(" ");
  const icon = params.liked ? "♥" : "♡";
  return `<button class="${cls}" type="button" data-like-release-id="${escapeHtmlText(params.releaseId)}" data-liked="${params.liked ? "true" : "false"}" data-like-count="${params.likeCount}" aria-pressed="${params.liked ? "true" : "false"}" aria-label="点赞"><span class="pm-like-icon" aria-hidden="true">${icon}</span><span class="pm-like-count">${params.likeCount}</span></button>`;
}

function renderLayout(params: {
  readonly title: string;
  readonly noindex?: boolean;
  readonly includeTurnstileScript?: boolean;
  readonly viewer?: CloudUserProfile | null;
  readonly origins?: NormalizedCloudOriginConfig;
  readonly githubAvailable?: boolean;
  readonly activeNav?: "square" | "mine" | "play" | "other";
  readonly bodyHtml: string;
}): string {
  const robotsTag = params.noindex ? '<meta name="robots" content="noindex, nofollow" />' : "";
  const turnstileScript = params.includeTurnstileScript
    ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>'
    : "";

  const authControlHtml = params.viewer
    ? `<span class="pm-pill" title="@${escapeHtmlText(params.viewer.handle)}">${renderAvatarHtml({
        displayName: params.viewer.displayName,
        handle: params.viewer.handle,
        ...(params.viewer.avatarUrl !== undefined ? { avatarUrl: params.viewer.avatarUrl } : {}),
        ...(params.origins !== undefined ? { origins: params.origins } : {}),
      })}<span>${escapeHtmlText(params.viewer.displayName)}</span></span>
       <button class="pm-btn ghost" type="button" data-logout-btn="true">退出</button>`
    : params.githubAvailable
      ? `<a class="pm-btn primary" href="${escapeHtmlText(`${CLOUD_API_ROUTES.authGithubStart}?intent=web&return_to=${encodeURIComponent("/")}`)}">GitHub 登录</a>`
      : "";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  ${robotsTag}
  <title>${escapeHtmlText(params.title)}</title>
  <style>${SHARED_STYLES}</style>
  ${turnstileScript}
</head>
<body>
  <header class="pm-nav">
    <div class="pm-wrap pm-nav-in">
      <a class="pm-brand" href="/">
        <span class="pm-brand-mark" aria-hidden="true">P</span>
        <span>PressMake Cloud</span>
      </a>
      <nav class="pm-nav-actions" aria-label="主导航">
        <a class="pm-pill ${params.activeNav === "square" ? "active" : ""}" href="/">发现广场</a>
        <a class="pm-pill ${params.activeNav === "mine" ? "active" : ""}" href="/?mine=1">我的游戏</a>
        ${authControlHtml}
      </nav>
    </div>
  </header>
  <main class="pm-wrap">
    ${params.bodyHtml}
  </main>
  <div id="pm-toast" class="pm-toast" role="status" aria-live="polite" hidden></div>
  <script src="/assets/portal-client.js" defer></script>
</body>
</html>`;
}

export function renderCommunitySquareHtml(params: {
  readonly items: readonly CloudCommunityReleaseCard[];
  readonly nextCursor: string | null;
  readonly query: CloudFeedQuery;
  readonly source: "snapshot" | "d1";
  readonly viewer?: CloudUserProfile | null;
  readonly origins?: NormalizedCloudOriginConfig;
  readonly githubAvailable?: boolean;
  readonly mineRequiresAuth?: boolean;
}): string {
  const { items, nextCursor, query, source, viewer, origins, githubAvailable, mineRequiresAuth } = params;
  const activeSort = normalizeCloudFeedSort(query.sort);
  const activeRange = query.range ?? "all";

  const buildFilterHref = (overrides: {
    readonly sort?: string | undefined;
    readonly range?: string | undefined;
    readonly engine?: string | undefined;
    readonly tag?: string | undefined;
    readonly q?: string | undefined;
    readonly mine?: string | undefined;
    readonly cursor?: string | undefined;
  }): string => {
    const sp = new URLSearchParams();
    const sort = overrides.sort !== undefined ? overrides.sort : activeSort;
    const range = overrides.range !== undefined ? overrides.range : activeRange;
    const engine = overrides.engine !== undefined ? overrides.engine : query.engineId;
    const tag = overrides.tag !== undefined ? overrides.tag : query.tag;
    const q = overrides.q !== undefined ? overrides.q : query.q;
    const mine = overrides.mine !== undefined ? overrides.mine : query.mine ? "1" : "";
    const cursor = overrides.cursor;

    if (sort && sort !== "latest") sp.set("sort", sort);
    if (range && range !== "all") sp.set("range", range);
    if (engine) sp.set("engine", engine);
    if (tag) sp.set("tag", tag);
    if (q) sp.set("q", q);
    if (mine === "1") sp.set("mine", "1");
    if (cursor) sp.set("cursor", cursor);
    const qs = sp.toString();
    return qs ? `/?${qs}` : "/";
  };

  const loginHref = `${CLOUD_API_ROUTES.authGithubStart}?intent=web&return_to=${encodeURIComponent("/?mine=1")}`;

  let cardsHtml: string;
  if (mineRequiresAuth) {
    cardsHtml = `<section class="pm-empty" data-mine-auth-prompt="true">
      <h2>登录查看我的游戏</h2>
      <p>登录 PressMake Cloud 账号后，可浏览你发布的所有公开与私密（Unlisted）作品，并实时查看浏览量与点赞数。</p>
      <div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:center">
        ${githubAvailable ? `<a class="pm-btn primary" href="${escapeHtmlText(loginHref)}">使用 GitHub 登录</a>` : ""}
        <a class="pm-btn" href="/">返回发现广场</a>
      </div>
    </section>`;
  } else if (items.length === 0) {
    cardsHtml = `<section class="pm-empty">
      <h2>${query.mine ? "还没有发布的游戏" : "暂未找到匹配的作品"}</h2>
      <p>${
        query.mine
          ? "在 PressMake 桌面端一键发布你的第一个 2D / 3D 网页游戏，即可在此管理和分享。"
          : "试试切换时间范围、排序方式或清空搜索关键词。"
      }</p>
      <a class="pm-btn" href="/">查看全部公开游戏</a>
    </section>`;
  } else {
    cardsHtml = `<div class="pm-grid">${items
      .map((item) => {
        const playHref = CLOUD_API_ROUTES.portalPlay(item.releaseId);
        const engineLabel = item.engineId === "three-3d" ? "3D" : "2D";
        const coverHtml = item.coverUrl && isAllowedDesktopCloudCoverUrl(item.coverUrl, origins)
          ? `<img src="${escapeHtmlText(item.coverUrl)}" alt="${escapeHtmlText(item.title)}" loading="lazy" />`
          : `<div class="pm-cover-fallback">${escapeHtmlText(item.engineId === "three-3d" ? "3D Web Game" : "2D Web Game")}</div>`;
        const avatarUrl = item.authorAvatarUrl ?? item.author.avatarUrl;
        const viewCount = item.viewCount ?? 0;
        const likeCount = item.likeCount ?? 0;
        const liked = item.viewerHasLiked === true;
        const tooltipId = `pm-tip-${item.releaseId}`;
        const tooltipHtml = item.description
          ? `<div class="pm-card-tooltip" id="${escapeHtmlText(tooltipId)}" role="tooltip">${escapeHtmlText(item.description)}</div>`
          : "";
        const tagsHtml = item.tags
          .slice(0, 3)
          .map(
            (t) =>
              `<a class="pm-tag" href="${escapeHtmlText(buildFilterHref({ tag: t, cursor: undefined }))}">#${escapeHtmlText(t)}</a>`,
          )
          .join("");

        return `<article class="pm-card" data-release-id="${escapeHtmlText(item.releaseId)}">
  <div class="pm-cover-wrap">
    <a class="pm-cover" href="${escapeHtmlText(playHref)}"${item.description ? ` aria-describedby="${escapeHtmlText(tooltipId)}"` : ""}>
      ${coverHtml}
      <span class="pm-engine-badge">${engineLabel}</span>
    </a>
    ${tooltipHtml}
  </div>
  <div class="pm-card-body">
    <h2 class="pm-card-title" title="${escapeHtmlText(item.title)}"><a href="${escapeHtmlText(playHref)}">${escapeHtmlText(item.title)}</a></h2>
    ${tagsHtml ? `<div class="pm-tags">${tagsHtml}</div>` : ""}
    <div class="pm-card-footer">
      <div class="pm-author" title="${escapeHtmlText(item.author.displayName)} (@${escapeHtmlText(item.author.handle)})">
        ${renderAvatarHtml({
          displayName: item.author.displayName,
          handle: item.author.handle,
          ...(avatarUrl !== undefined ? { avatarUrl } : {}),
          ...(origins !== undefined ? { origins } : {}),
        })}
        <span class="pm-author-name">${escapeHtmlText(item.author.displayName)}</span>
      </div>
      <div class="pm-stats">
        <span class="pm-stat" title="浏览量"><span aria-hidden="true">👁</span> <span class="pm-view-count">${viewCount}</span></span>
        ${renderLikeButtonHtml({ releaseId: item.releaseId, likeCount, liked })}
      </div>
    </div>
  </div>
</article>`;
      })
      .join("")}</div>`;
  }

  const nextPageHtml = nextCursor
    ? `<div style="display:flex;justify-content:center;padding-bottom:48px">
        <a class="pm-btn" href="${escapeHtmlText(buildFilterHref({ cursor: nextCursor }))}">加载更多</a>
       </div>`
    : "";

  const bodyHtml = `
    <section class="pm-hero" data-feed-source="${escapeHtmlText(source)}">
      <div class="pm-hero-head">
        <div>
          <h1>${query.mine ? "我的游戏" : "PressMake 社区游戏广场"}</h1>
          <p>${
            query.mine
              ? "你发布的所有活跃作品（含公开与 Unlisted 链接）"
              : "即点即玩的 2D &amp; 3D 网页小游戏，运行在独立隔离沙箱中。"
          }</p>
        </div>
      </div>

      <form class="pm-filter-bar" method="get" action="/" data-gallery-filter-form="true">
        <div class="pm-filter-left">
          <div class="pm-seg" role="tablist" aria-label="排序方式">
            <a class="pm-seg-item ${activeSort === "latest" ? "active" : ""}" role="tab" aria-selected="${activeSort === "latest" ? "true" : "false"}" href="${escapeHtmlText(buildFilterHref({ sort: "latest", cursor: undefined }))}">最新发布</a>
            <a class="pm-seg-item ${activeSort === "views" ? "active" : ""}" role="tab" aria-selected="${activeSort === "views" ? "true" : "false"}" href="${escapeHtmlText(buildFilterHref({ sort: "views", cursor: undefined }))}">最多浏览</a>
            <a class="pm-seg-item ${activeSort === "likes" ? "active" : ""}" role="tab" aria-selected="${activeSort === "likes" ? "true" : "false"}" href="${escapeHtmlText(buildFilterHref({ sort: "likes", cursor: undefined }))}">最多点赞</a>
          </div>
          <select class="pm-select" name="range" aria-label="时间范围" data-auto-submit="true">
            <option value="all"${activeRange === "all" ? " selected" : ""}>不限时间</option>
            <option value="week"${activeRange === "week" ? " selected" : ""}>本周</option>
            <option value="month"${activeRange === "month" ? " selected" : ""}>本月</option>
          </select>
        </div>

        <div class="pm-filter-right">
          ${activeSort !== "latest" ? `<input type="hidden" name="sort" value="${escapeHtmlText(activeSort)}" />` : ""}
          ${query.engineId ? `<input type="hidden" name="engine" value="${escapeHtmlText(query.engineId)}" />` : ""}
          ${query.tag ? `<input type="hidden" name="tag" value="${escapeHtmlText(query.tag)}" />` : ""}
          ${query.mine ? '<input type="hidden" name="mine" value="1" />' : ""}
          <div class="pm-search-group">
            <input class="pm-input pm-search-input" type="search" name="q" placeholder="游戏或创作者" aria-label="搜索游戏或创作者" value="${escapeHtmlText(query.q ?? "")}" />
            <button class="pm-btn primary" type="submit">搜索</button>
          </div>
          <a class="pm-pill ${query.mine ? "active" : ""}" href="${escapeHtmlText(buildFilterHref({ mine: query.mine ? "" : "1", cursor: undefined }))}">我的游戏</a>
        </div>
      </form>

      <div class="pm-subfilters">
        <a class="pm-pill ${!query.engineId ? "active" : ""}" href="${escapeHtmlText(buildFilterHref({ engine: "", cursor: undefined }))}">全部引擎</a>
        <a class="pm-pill ${query.engineId === "phaser-2d" ? "active" : ""}" href="${escapeHtmlText(buildFilterHref({ engine: "phaser-2d", cursor: undefined }))}">Phaser 2D</a>
        <a class="pm-pill ${query.engineId === "three-3d" ? "active" : ""}" href="${escapeHtmlText(buildFilterHref({ engine: "three-3d", cursor: undefined }))}">Three 3D</a>
        ${query.tag ? `<a class="pm-pill active" href="${escapeHtmlText(buildFilterHref({ tag: "", cursor: undefined }))}">#${escapeHtmlText(query.tag)} ×</a>` : ""}
        ${query.q ? `<a class="pm-pill" href="${escapeHtmlText(buildFilterHref({ q: "", cursor: undefined }))}">清除搜索 ×</a>` : ""}
      </div>
    </section>
    ${cardsHtml}
    ${nextPageHtml}
  `;

  return renderLayout({
    title: query.mine
      ? "我的游戏 — PressMake Cloud"
      : "PressMake Cloud — Community Square",
    viewer: viewer ?? null,
    ...(origins !== undefined ? { origins } : {}),
    ...(githubAvailable !== undefined ? { githubAvailable } : {}),
    activeNav: query.mine ? "mine" : "square",
    bodyHtml,
  });
}

const REPORT_REASON_LABELS: Readonly<Record<(typeof CLOUD_REPORT_REASONS)[number], string>> = {
  malware_or_phishing: "Malware, phishing, or deceptive redirect",
  copyright_or_dmca: "Copyright / DMCA infringement",
  nsfw_or_violence: "Explicit adult content or extreme violence",
  harassment_or_hate: "Harassment or hate speech",
  spam_or_broken: "Spam or broken game",
  privacy_or_secrets: "Leaked private data or API secrets",
  illegal_or_csam: "Illegal content or child safety concern",
  other: "Other safety issue",
};

export function renderPlayEmbedHtml(params: {
  readonly release: CloudPublishedRelease;
  readonly iframe: GameIframeAttributes;
}): string {
  const { release, iframe } = params;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${escapeHtmlText(release.title)} — PressMake Cloud</title>
  <style>html,body{margin:0;padding:0;width:100vw;height:100vh;overflow:hidden;background:#000}iframe{display:block;width:100%;height:100%;border:0;background:#000}</style>
</head>
<body>
  <iframe
    id="pm-embed-iframe"
    src="${escapeHtmlText(iframe.src)}"
    sandbox="${escapeHtmlText(iframe.sandbox)}"
    allow="${escapeHtmlText(iframe.allow)}"
    referrerpolicy="${escapeHtmlText(iframe.referrerpolicy)}"
    title="${escapeHtmlText(iframe.title)}"
    loading="${escapeHtmlText(iframe.loading)}"
  ></iframe>
</body>
</html>`;
}

export function renderPlayShellHtml(params: {
  readonly release: CloudPublishedRelease;
  readonly iframe: GameIframeAttributes;
  readonly noindex: boolean;
  readonly turnstileSiteKey?: string;
  readonly viewer?: CloudUserProfile | null;
  readonly origins?: NormalizedCloudOriginConfig;
  readonly githubAvailable?: boolean;
}): string {
  const { release, iframe, noindex, turnstileSiteKey, viewer, origins, githubAvailable } = params;
  const reportEndpoint = CLOUD_API_ROUTES.releaseReport(release.releaseId);
  const viewCount = release.viewCount ?? 0;
  const likeCount = release.likeCount ?? 0;
  const liked = release.viewerHasLiked === true;
  const avatarUrl = release.authorAvatarUrl ?? release.author.avatarUrl;

  const tagsHtml = release.tags
    .map((t) => `<a class="pm-tag" href="/?tag=${encodeURIComponent(t)}">#${escapeHtmlText(t)}</a>`)
    .join("");

  const turnstileBlock = turnstileSiteKey
    ? `<div class="cf-turnstile" data-sitekey="${escapeHtmlText(turnstileSiteKey)}"></div>`
    : `<label style="font-size:12px;color:var(--muted)">Verification token
         <input class="pm-input" style="width:100%;margin-top:4px" name="turnstileToken" placeholder="Turnstile token" required />
       </label>`;

  const reasonOptions = CLOUD_REPORT_REASONS.map(
    (code) => `<option value="${escapeHtmlText(code)}">${escapeHtmlText(REPORT_REASON_LABELS[code])}</option>`,
  ).join("");

  const bodyHtml = `
    <section class="pm-stage-shell" data-play-release-id="${escapeHtmlText(release.releaseId)}">
      <iframe
        id="pm-game-iframe"
        class="pm-stage-frame"
        src="${escapeHtmlText(iframe.src)}"
        sandbox="${escapeHtmlText(iframe.sandbox)}"
        allow="${escapeHtmlText(iframe.allow)}"
        referrerpolicy="${escapeHtmlText(iframe.referrerpolicy)}"
        title="${escapeHtmlText(iframe.title)}"
        loading="${escapeHtmlText(iframe.loading)}"
      ></iframe>
      <div class="pm-toolbar">
        <div class="pm-toolbar-title">
          <strong style="font-size:17px">${escapeHtmlText(release.title)}</strong>
          <span class="pm-pill">${escapeHtmlText(release.visibility === "unlisted" ? "Unlisted" : "Public")}</span>
          <span class="pm-pill">${escapeHtmlText(release.engineId)}</span>
        </div>
        <div class="pm-toolbar-actions">
          <span class="pm-pill" title="浏览量"><span aria-hidden="true">👁</span> <span data-play-view-count="true">${viewCount}</span></span>
          ${renderLikeButtonHtml({ releaseId: release.releaseId, likeCount, liked })}
          <button class="pm-btn" type="button" data-fullscreen-target="pm-game-iframe">全屏</button>
          <button class="pm-btn" type="button" data-copy-text="${escapeHtmlText(release.playUrl)}">复制链接</button>
          <button class="pm-btn danger" type="button" data-open-report="true">举报</button>
        </div>
      </div>
    </section>

    <section class="pm-info-panel">
      <div class="pm-info-head">
        <div class="pm-author">
          ${renderAvatarHtml({
            displayName: release.author.displayName,
            handle: release.author.handle,
            ...(avatarUrl !== undefined ? { avatarUrl } : {}),
            ...(origins !== undefined ? { origins } : {}),
          })}
          <span>创作者 <strong style="color:var(--text)">${escapeHtmlText(release.author.displayName)}</strong> (@${escapeHtmlText(release.author.handle)})</span>
        </div>
        <span>Release ID: <code>${escapeHtmlText(release.releaseId)}</code></span>
      </div>
      ${release.description ? `<p style="margin:0 0 12px;line-height:1.6;color:#dbe4ff">${escapeHtmlText(release.description)}</p>` : ""}
      ${tagsHtml ? `<div class="pm-tags">${tagsHtml}</div>` : ""}
    </section>

    <div class="pm-modal-backdrop" id="pm-report-modal" hidden>
      <div class="pm-modal" role="dialog" aria-modal="true" aria-labelledby="pm-report-heading">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <h2 id="pm-report-heading" style="margin:0;font-size:18px">举报作品</h2>
          <button class="pm-btn" type="button" data-close-report="true">关闭</button>
        </div>
        <p style="margin:0;font-size:13px;color:var(--muted)">Reports work on both public and unlisted links. High-severity or repeated reports trigger automatic hiding pending review.</p>
        <form id="pm-report-form" data-endpoint="${escapeHtmlText(reportEndpoint)}" style="display:flex;flex-direction:column;gap:10px">
          <label style="font-size:13px">Reason
            <select class="pm-select" name="reason" style="width:100%;margin-top:4px">${reasonOptions}</select>
          </label>
          <label style="font-size:13px">Details (optional)
            <textarea class="pm-textarea" name="details" rows="3" maxlength="1000" style="width:100%;margin-top:4px" placeholder="Describe what happened..."></textarea>
          </label>
          ${turnstileBlock}
          <div id="pm-report-status" class="pm-status" hidden></div>
          <button class="pm-btn danger" type="submit">提交举报</button>
        </form>
      </div>
    </div>
  `;

  return renderLayout({
    title: `${release.title} — PressMake Cloud`,
    noindex,
    includeTurnstileScript: Boolean(turnstileSiteKey),
    viewer: viewer ?? null,
    ...(origins !== undefined ? { origins } : {}),
    ...(githubAvailable !== undefined ? { githubAvailable } : {}),
    activeNav: "play",
    bodyHtml,
  });
}

export function renderReleaseUnavailableHtml(params: {
  readonly status: CloudReleaseStatus | "not_found";
  readonly releaseId?: string;
  readonly embed?: boolean;
}): string {
  const heading =
    params.status === "hidden_under_review"
      ? "Temporarily Hidden Under Review"
      : params.status === "taken_down"
        ? "Game Removed"
        : "Game Not Found";

  const copy =
    params.status === "hidden_under_review"
      ? "This release has been temporarily hidden while our safety team reviews recent reports."
      : params.status === "taken_down"
        ? "This release has been taken down for violating PressMake Cloud safety policies."
        : "This game link does not exist or has been unpublished by its creator.";

  if (params.embed) {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${escapeHtmlText(heading)} — PressMake Cloud</title>
  <style>html,body{margin:0;width:100vw;height:100vh;background:#080a0f;color:#eef3ff;font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;padding:24px;box-sizing:border-box;text-align:center}.box{max-width:420px;background:#131825;border:1px solid rgba(255,255,255,.12);border-radius:14px;padding:22px}h1{margin:0 0 8px;font-size:18px}p{margin:0;color:#8f9db9;font-size:13px;line-height:1.5}</style>
</head>
<body>
  <div class="box">
    <h1>${escapeHtmlText(heading)}</h1>
    <p>${escapeHtmlText(copy)}</p>
  </div>
</body>
</html>`;
  }

  const bodyHtml = `
    <section class="pm-auth-card">
      <h1 style="margin:0;font-size:22px">${escapeHtmlText(heading)}</h1>
      <p style="margin:0;color:var(--muted);line-height:1.5">${escapeHtmlText(copy)}</p>
      ${params.releaseId ? `<p style="margin:0;font-size:12px;color:var(--muted)">Release: <code>${escapeHtmlText(params.releaseId)}</code></p>` : ""}
      <div><a class="pm-btn primary" href="/">返回发现广场</a></div>
    </section>
  `;

  return renderLayout({
    title: `${heading} — PressMake Cloud`,
    noindex: true,
    activeNav: "other",
    bodyHtml,
  });
}

export function renderDesktopAuthHtml(params: {
  readonly valid: boolean;
  readonly errorMessage?: string;
  readonly desktopState?: string;
  readonly codeChallenge?: string;
  readonly callbackPort?: number;
  readonly githubAvailable: boolean;
  readonly emailAvailable: boolean;
  readonly turnstileSiteKey?: string;
}): string {
  if (!params.valid || !params.desktopState || !params.codeChallenge) {
    return renderLayout({
      title: "Invalid Desktop Sign-In Request — PressMake Cloud",
      noindex: true,
      activeNav: "other",
      bodyHtml: `<section class="pm-auth-card">
        <h1 style="margin:0;font-size:20px">Invalid Desktop Sign-In Link</h1>
        <p style="margin:0;color:var(--muted)">${escapeHtmlText(params.errorMessage || "Please start sign-in again from PressMake Desktop.")}</p>
      </section>`,
    });
  }

  const githubParams = new URLSearchParams({
    intent: "desktop",
    state: params.desktopState,
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
  });
  if (params.callbackPort !== undefined) {
    githubParams.set("callback_port", String(params.callbackPort));
  }
  const githubHref = `${CLOUD_API_ROUTES.authGithubStart}?${githubParams.toString()}`;

  const turnstileBlock = params.turnstileSiteKey
    ? `<div class="cf-turnstile" data-sitekey="${escapeHtmlText(params.turnstileSiteKey)}"></div>`
    : `<label style="font-size:12px;color:var(--muted)">Verification token
         <input class="pm-input" style="width:100%;margin-top:4px" name="turnstileToken" placeholder="Turnstile token" required />
       </label>`;

  const bodyHtml = `
    <section
      id="pm-desktop-auth"
      class="pm-auth-card"
      data-intent="desktop"
      data-desktop-state="${escapeHtmlText(params.desktopState)}"
      data-code-challenge="${escapeHtmlText(params.codeChallenge)}"
      data-callback-port="${params.callbackPort !== undefined ? escapeHtmlText(String(params.callbackPort)) : ""}"
    >
      <h1 style="margin:0;font-size:22px">Sign in to PressMake Desktop</h1>
      <p style="margin:0;color:var(--muted);font-size:14px">
        ${
          params.callbackPort !== undefined
            ? "After signing in, your browser will return automatically to PressMake Desktop (or you can copy the one-time authorization code)."
            : "After signing in, copy the one-time authorization code back into PressMake Desktop."
        }
      </p>

      ${
        params.githubAvailable
          ? `<a class="pm-btn primary" href="${escapeHtmlText(githubHref)}">Continue with GitHub</a>`
          : ""
      }

      ${params.githubAvailable && params.emailAvailable ? '<div class="pm-divider">or sign in with email code</div>' : ""}

      ${
        params.emailAvailable
          ? `<form id="pm-otp-request-form" style="display:flex;flex-direction:column;gap:10px">
               <label style="font-size:13px">Email address
                 <input class="pm-input" style="width:100%;margin-top:4px" type="email" name="email" placeholder="you@example.com" required />
               </label>
               ${turnstileBlock}
               <button class="pm-btn" type="submit">Send 6-Digit Code</button>
             </form>
             <form id="pm-otp-verify-form" style="display:flex;flex-direction:column;gap:10px" hidden>
               <label style="font-size:13px">6-digit verification code
                 <input class="pm-input" style="width:100%;margin-top:4px" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" name="code" placeholder="123456" required />
               </label>
               <button class="pm-btn primary" type="submit">Verify &amp; Continue</button>
             </form>`
          : ""
      }

      <div id="pm-auth-status" class="pm-status" hidden></div>

      <div id="pm-manual-code-panel" hidden>
        <p style="margin:0 0 6px;font-size:13px;color:var(--muted)">One-time desktop authorization code (valid 2 minutes):</p>
        <div class="pm-code-box" id="pm-desktop-code-value"></div>
        <button class="pm-btn" type="button" style="margin-top:8px" data-copy-target="pm-desktop-code-value">Copy Code</button>
      </div>
    </section>
  `;

  return renderLayout({
    title: "Sign in to PressMake Desktop — PressMake Cloud",
    noindex: true,
    includeTurnstileScript: Boolean(params.turnstileSiteKey),
    activeNav: "other",
    bodyHtml,
  });
}
