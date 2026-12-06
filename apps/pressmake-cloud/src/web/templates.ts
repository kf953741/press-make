/**
 * Server-rendered HTML templates for PressMake Cloud Portal:
 *   - `/` Community Square
 *   - `/g/{releaseId}` Game Play Shell (strict sandbox iframe + always-on abuse report modal)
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
  type CloudCommunityReleaseCard,
  type CloudFeedQuery,
  type CloudPublishedRelease,
  type CloudReleaseStatus,
  type GameIframeAttributes,
} from "@pressmake/cloud-contract";

const SHARED_STYLES = `
:root{--bg:#090d18;--panel:#12192c;--panel-2:#18223a;--line:#283556;--text:#eef3ff;--muted:#99a8cc;--accent:#5e81ff;--accent-2:#39d0a4;--danger:#ff647c}
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:var(--bg);color:var(--text);min-height:100vh}
a{color:inherit;text-decoration:none}
.pm-wrap{max-width:1180px;margin:0 auto;padding:0 20px}
.pm-nav{border-bottom:1px solid var(--line);background:rgba(12,18,34,.92);position:sticky;top:0;z-index:20}
.pm-nav-in{display:flex;align-items:center;justify-content:space-between;gap:16px;height:60px}
.pm-brand{font-weight:800;letter-spacing:-.02em;font-size:18px;display:flex;align-items:center;gap:8px}
.pm-pill{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;font-size:12px;border:1px solid var(--line);background:var(--panel-2);color:var(--muted)}
.pm-pill.active{border-color:var(--accent);color:#fff;background:rgba(94,129,255,.2)}
.pm-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:9px 15px;border-radius:10px;border:1px solid var(--line);background:var(--panel-2);color:var(--text);font-size:13px;font-weight:600;cursor:pointer}
.pm-btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
.pm-btn.danger{border-color:rgba(255,100,124,.5);color:#ffd5dc}
.pm-hero{padding:28px 0 18px}
.pm-hero h1{margin:0 0 6px;font-size:28px;letter-spacing:-.02em}
.pm-hero p{margin:0;color:var(--muted);font-size:14px}
.pm-filters{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:16px 0 22px}
.pm-input,.pm-select,.pm-textarea{background:#0b1121;border:1px solid var(--line);border-radius:10px;color:var(--text);padding:9px 12px;font-size:14px}
.pm-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(265px,1fr));gap:18px;padding-bottom:44px}
.pm-card{background:var(--panel);border:1px solid var(--line);border-radius:14px;overflow:hidden;display:flex;flex-direction:column}
.pm-cover{aspect-ratio:16/9;background:linear-gradient(135deg,#1d2b53,#12182b);display:flex;align-items:center;justify-content:center;overflow:hidden}
.pm-cover img{width:100%;height:100%;object-fit:cover;display:block}
.pm-cover-fallback{font-size:13px;color:var(--muted);padding:12px;text-align:center}
.pm-card-body{padding:14px;display:flex;flex-direction:column;gap:8px;flex:1}
.pm-card-title{font-weight:700;font-size:16px;margin:0;line-height:1.3}
.pm-card-desc{margin:0;color:var(--muted);font-size:13px;line-height:1.45;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.pm-tags{display:flex;flex-wrap:wrap;gap:6px;margin-top:auto}
.pm-tag{font-size:11px;padding:2px 8px;border-radius:999px;background:#0c1325;border:1px solid var(--line);color:var(--muted)}
.pm-meta{display:flex;justify-content:space-between;font-size:12px;color:var(--muted);padding-top:6px;border-top:1px solid rgba(40,53,86,.5)}
.pm-stage-shell{margin:20px 0;background:#04070f;border:1px solid var(--line);border-radius:16px;overflow:hidden}
.pm-stage-frame{width:100%;aspect-ratio:16/9;max-height:74vh;border:0;display:block;background:#000}
.pm-toolbar{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;padding:14px 16px;background:var(--panel);border-top:1px solid var(--line)}
.pm-info-panel{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:18px;margin-bottom:32px}
.pm-modal-backdrop{position:fixed;inset:0;background:rgba(4,7,15,.78);display:grid;place-items:center;padding:20px;z-index:50}
.pm-modal-backdrop[hidden]{display:none}
.pm-modal{max-width:480px;width:100%;background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:22px;display:flex;flex-direction:column;gap:12px}
.pm-status{font-size:13px;padding:10px 12px;border-radius:10px;background:rgba(57,208,164,.12);border:1px solid rgba(57,208,164,.35);color:#b9f8e4}
.pm-status[data-state="error"]{background:rgba(255,100,124,.12);border-color:rgba(255,100,124,.4);color:#ffd5dc}
.pm-auth-card{max-width:480px;margin:48px auto;background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:26px;display:flex;flex-direction:column;gap:14px}
.pm-divider{display:flex;align-items:center;gap:10px;color:var(--muted);font-size:12px}
.pm-divider::before,.pm-divider::after{content:"";flex:1;height:1px;background:var(--line)}
.pm-code-box{background:#090e1c;border:1px solid var(--line);border-radius:10px;padding:12px;font-family:ui-monospace,SFMono-Regular,monospace;font-size:13px;word-break:break-all;color:#8ef0c0}
.pm-empty{padding:48px 20px;text-align:center;color:var(--muted);border:1px dashed var(--line);border-radius:14px}
`;

function renderLayout(params: {
  readonly title: string;
  readonly noindex?: boolean;
  readonly includeTurnstileScript?: boolean;
  readonly bodyHtml: string;
}): string {
  const robotsTag = params.noindex ? '<meta name="robots" content="noindex, nofollow" />' : "";
  const turnstileScript = params.includeTurnstileScript
    ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>'
    : "";
  return `<!doctype html>
<html lang="en">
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
      <a class="pm-brand" href="/">PressMake Cloud</a>
      <nav style="display:flex;gap:10px;align-items:center">
        <a class="pm-pill" href="/">Community Square</a>
      </nav>
    </div>
  </header>
  <main class="pm-wrap">
    ${params.bodyHtml}
  </main>
  <script src="/assets/portal-client.js" defer></script>
</body>
</html>`;
}

export function renderCommunitySquareHtml(params: {
  readonly items: readonly CloudCommunityReleaseCard[];
  readonly nextCursor: string | null;
  readonly query: CloudFeedQuery;
  readonly source: "snapshot" | "d1";
}): string {
  const { items, nextCursor, query, source } = params;

  const buildFilterHref = (overrides: Record<string, string | undefined>): string => {
    const sp = new URLSearchParams();
    const engine = overrides.engine !== undefined ? overrides.engine : query.engineId;
    const tag = overrides.tag !== undefined ? overrides.tag : query.tag;
    const q = overrides.q !== undefined ? overrides.q : query.q;
    const cursor = overrides.cursor;
    if (engine) sp.set("engine", engine);
    if (tag) sp.set("tag", tag);
    if (q) sp.set("q", q);
    if (cursor) sp.set("cursor", cursor);
    const qs = sp.toString();
    return qs ? `/?${qs}` : "/";
  };

  const cardsHtml =
    items.length === 0
      ? '<div class="pm-empty">No public games matched this view yet. Publish your first PressMake game to appear here!</div>'
      : `<div class="pm-grid">${items
          .map((item) => {
            const coverHtml = item.coverUrl
              ? `<img src="${escapeHtmlText(item.coverUrl)}" alt="${escapeHtmlText(item.title)}" loading="lazy" />`
              : `<div class="pm-cover-fallback">${escapeHtmlText(item.engineId === "three-3d" ? "3D Web Game" : "2D Web Game")}</div>`;
            const tagsHtml = item.tags
              .map(
                (t) =>
                  `<a class="pm-tag" href="${escapeHtmlText(buildFilterHref({ tag: t, cursor: undefined }))}">#${escapeHtmlText(t)}</a>`,
              )
              .join("");
            return `<article class="pm-card">
  <a class="pm-cover" href="${escapeHtmlText(CLOUD_API_ROUTES.portalPlay(item.releaseId))}">${coverHtml}</a>
  <div class="pm-card-body">
    <h2 class="pm-card-title"><a href="${escapeHtmlText(CLOUD_API_ROUTES.portalPlay(item.releaseId))}">${escapeHtmlText(item.title)}</a></h2>
    ${item.description ? `<p class="pm-card-desc">${escapeHtmlText(item.description)}</p>` : ""}
    ${tagsHtml ? `<div class="pm-tags">${tagsHtml}</div>` : ""}
    <div class="pm-meta">
      <span>by ${escapeHtmlText(item.author.displayName)} (@${escapeHtmlText(item.author.handle)})</span>
      <span>${escapeHtmlText(item.engineId)}</span>
    </div>
  </div>
</article>`;
          })
          .join("")}</div>`;

  const nextPageHtml = nextCursor
    ? `<div style="display:flex;justify-content:center;padding-bottom:44px">
        <a class="pm-btn" href="${escapeHtmlText(buildFilterHref({ cursor: nextCursor }))}">Next page</a>
       </div>`
    : "";

  const bodyHtml = `
    <section class="pm-hero" data-feed-source="${escapeHtmlText(source)}">
      <h1>Playable Web Games Made with PressMake</h1>
      <p>Instant zero-install 2D &amp; 3D browser games running in isolated origin sandboxes.</p>
      <form class="pm-filters" method="get" action="/">
        <input class="pm-input" type="search" name="q" placeholder="Search games..." value="${escapeHtmlText(query.q ?? "")}" />
        ${query.engineId ? `<input type="hidden" name="engine" value="${escapeHtmlText(query.engineId)}" />` : ""}
        ${query.tag ? `<input type="hidden" name="tag" value="${escapeHtmlText(query.tag)}" />` : ""}
        <button class="pm-btn primary" type="submit">Search</button>
        <a class="pm-pill ${!query.engineId ? "active" : ""}" href="${escapeHtmlText(buildFilterHref({ engine: "", cursor: undefined }))}">All</a>
        <a class="pm-pill ${query.engineId === "phaser-2d" ? "active" : ""}" href="${escapeHtmlText(buildFilterHref({ engine: "phaser-2d", cursor: undefined }))}">Phaser 2D</a>
        <a class="pm-pill ${query.engineId === "three-3d" ? "active" : ""}" href="${escapeHtmlText(buildFilterHref({ engine: "three-3d", cursor: undefined }))}">Three 3D</a>
        ${query.tag ? `<a class="pm-pill active" href="${escapeHtmlText(buildFilterHref({ tag: "", cursor: undefined }))}">Tag: ${escapeHtmlText(query.tag)} ×</a>` : ""}
      </form>
    </section>
    ${cardsHtml}
    ${nextPageHtml}
  `;

  return renderLayout({
    title: "PressMake Cloud — Community Square",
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

export function renderPlayShellHtml(params: {
  readonly release: CloudPublishedRelease;
  readonly iframe: GameIframeAttributes;
  readonly noindex: boolean;
  readonly turnstileSiteKey?: string;
}): string {
  const { release, iframe, noindex, turnstileSiteKey } = params;
  const reportEndpoint = CLOUD_API_ROUTES.releaseReport(release.releaseId);

  const tagsHtml = release.tags
    .map((t) => `<span class="pm-tag">#${escapeHtmlText(t)}</span>`)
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
    <section class="pm-stage-shell">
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
        <div>
          <strong style="font-size:17px">${escapeHtmlText(release.title)}</strong>
          <span class="pm-pill" style="margin-left:8px">${escapeHtmlText(release.visibility === "unlisted" ? "Unlisted" : "Public")}</span>
          <span class="pm-pill">${escapeHtmlText(release.engineId)}</span>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="pm-btn" type="button" data-fullscreen-target="pm-game-iframe">Fullscreen</button>
          <button class="pm-btn" type="button" data-copy-text="${escapeHtmlText(release.playUrl)}">Copy Link</button>
          <button class="pm-btn danger" type="button" data-open-report="true">Report</button>
        </div>
      </div>
    </section>

    <section class="pm-info-panel">
      <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:10px;color:var(--muted);font-size:13px">
        <span>Created by <strong style="color:var(--text)">${escapeHtmlText(release.author.displayName)}</strong> (@${escapeHtmlText(release.author.handle)})</span>
        <span>Release ID: <code>${escapeHtmlText(release.releaseId)}</code></span>
      </div>
      ${release.description ? `<p style="margin:0 0 12px;line-height:1.55;color:#dbe4ff">${escapeHtmlText(release.description)}</p>` : ""}
      ${tagsHtml ? `<div class="pm-tags">${tagsHtml}</div>` : ""}
    </section>

    <div class="pm-modal-backdrop" id="pm-report-modal" hidden>
      <div class="pm-modal" role="dialog" aria-modal="true" aria-labelledby="pm-report-heading">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <h2 id="pm-report-heading" style="margin:0;font-size:18px">Report this game</h2>
          <button class="pm-btn" type="button" data-close-report="true">Close</button>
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
          <button class="pm-btn danger" type="submit">Submit Report</button>
        </form>
      </div>
    </div>
  `;

  return renderLayout({
    title: `${release.title} — PressMake Cloud`,
    noindex,
    includeTurnstileScript: Boolean(turnstileSiteKey),
    bodyHtml,
  });
}

export function renderReleaseUnavailableHtml(params: {
  readonly status: CloudReleaseStatus | "not_found";
  readonly releaseId?: string;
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

  const bodyHtml = `
    <section class="pm-auth-card">
      <h1 style="margin:0;font-size:22px">${escapeHtmlText(heading)}</h1>
      <p style="margin:0;color:var(--muted);line-height:1.5">${escapeHtmlText(copy)}</p>
      ${params.releaseId ? `<p style="margin:0;font-size:12px;color:var(--muted)">Release: <code>${escapeHtmlText(params.releaseId)}</code></p>` : ""}
      <div><a class="pm-btn primary" href="/">Back to Community Square</a></div>
    </section>
  `;

  return renderLayout({
    title: `${heading} — PressMake Cloud`,
    noindex: true,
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
    bodyHtml,
  });
}
