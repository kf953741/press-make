/**
 * Server-rendered HTML templates for PressMake Cloud Portal (`play.bigsmart.cc`):
 *   - `/` Apple Craft 4-column borderless 16:9 Community Gallery
 *   - `/g/{releaseId}` Cinema-grade Game Play Shell (strict sandbox iframe + 48px cinema bar + frosted report modal)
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
  renderPortalOpenGraphHtml,
  type CloudCommunityReleaseCard,
  type CloudFeedQuery,
  type CloudPublishedRelease,
  type CloudReleaseStatus,
  type CloudStableProjectPointer,
  type CloudUserProfile,
  type GameIframeAttributes,
  type NormalizedCloudOriginConfig,
} from "@pressmake/cloud-contract";

const SHARED_STYLES = `
:root{
  --c-bg:#0B0C0F;
  --c-surface:#13151B;
  --c-bar:rgba(14,15,19,0.86);
  --c-glass:rgba(28,30,38,0.86);
  --c-text:rgba(255,255,255,0.93);
  --c-text-2:rgba(255,255,255,0.54);
  --c-text-3:rgba(255,255,255,0.34);
  --c-line:rgba(255,255,255,0.065);
  --c-line-strong:rgba(255,255,255,0.12);
  --c-rose:#FF453A;
  --c-blue:#0A84FF;
  --c-green:#30D158;
  --c-ease:cubic-bezier(0.22,1,0.36,1);
}
*,*::before,*::after{box-sizing:border-box}
html{color-scheme:dark;background:var(--c-bg)}
body{
  margin:0;
  min-height:100vh;
  background:var(--c-bg);
  color:var(--c-text);
  font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","SF Pro Text","PingFang SC",sans-serif;
  -webkit-font-smoothing:antialiased;
  -moz-osx-font-smoothing:grayscale;
  line-height:1.45;
}
a{color:inherit;text-decoration:none}
button,input,select,textarea{font:inherit;color:inherit}
[hidden]{display:none !important}
.pm-wrap{max-width:1400px;margin:0 auto;padding:0 32px}
.pm-tabular{font-variant-numeric:tabular-nums}

/* Minimalist 52px Apple Craft Top Bar */
.pm-nav{
  position:sticky;
  top:0;
  z-index:30;
  background:var(--c-bar);
  backdrop-filter:blur(20px) saturate(180%);
  -webkit-backdrop-filter:blur(20px) saturate(180%);
  border-bottom:1px solid var(--c-line);
}
.pm-nav-in{
  height:52px;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:16px;
}
.pm-brand{
  display:inline-flex;
  align-items:center;
  gap:9px;
  color:var(--c-text);
  font-size:15px;
  font-weight:600;
  letter-spacing:-0.02em;
  transition:opacity 160ms ease;
}
.pm-brand:hover{opacity:0.86}
.pm-brand-mark{
  width:18px;
  height:18px;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  color:#fff;
  flex-shrink:0;
}
.pm-nav-end{
  display:flex;
  align-items:center;
  justify-content:flex-end;
  gap:10px;
}

/* Sign-In Trigger & 28px Titanium Avatar */
.pm-signin-btn{
  appearance:none;
  border:none;
  height:28px;
  padding:0 13px;
  border-radius:999px;
  background:rgba(255,255,255,0.08);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.12);
  color:rgba(255,255,255,0.9);
  font-size:12.5px;
  font-weight:500;
  letter-spacing:-0.01em;
  cursor:pointer;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  transition:background 160ms ease,color 160ms ease,box-shadow 160ms ease;
}
.pm-signin-btn:hover{
  background:rgba(255,255,255,0.14);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.2);
  color:#fff;
}
.pm-avatar-trigger{
  appearance:none;
  border:none;
  padding:0;
  width:28px;
  height:28px;
  border-radius:50%;
  background:linear-gradient(145deg,#323642,#1e2129);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.15);
  color:rgba(255,255,255,0.92);
  font-size:11px;
  font-weight:600;
  letter-spacing:-0.01em;
  cursor:pointer;
  overflow:hidden;
  display:inline-grid;
  place-items:center;
  position:relative;
  transition:transform 160ms var(--c-ease),box-shadow 160ms ease;
}
.pm-avatar-trigger:hover,.pm-avatar-trigger[aria-expanded="true"]{
  transform:scale(1.05);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.3);
}
.pm-avatar-trigger img{
  width:100%;
  height:100%;
  object-fit:cover;
  display:block;
}
.pm-avatar-trigger::after{
  content:"";
  position:absolute;
  inset:0;
  border-radius:50%;
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.15);
  pointer-events:none;
}

/* Frosted macOS Popovers (Account Menu, Login Sheet, Ghost Filter Dropdowns) */
.pm-popover-wrap{position:relative;display:inline-flex;align-items:center}
.pm-popover{
  position:absolute;
  top:calc(100% + 9px);
  right:0;
  min-width:214px;
  max-width:calc(100vw - 24px);
  background:var(--c-glass);
  backdrop-filter:blur(24px) saturate(180%);
  -webkit-backdrop-filter:blur(24px) saturate(180%);
  border-radius:12px;
  padding:6px;
  box-shadow:0 18px 44px rgba(0,0,0,0.6),inset 0 0 0 1px rgba(255,255,255,0.12);
  z-index:45;
  transform-origin:top right;
}
.pm-popover.pm-popover-left{
  right:auto;
  left:0;
  min-width:152px;
  transform-origin:top left;
}
.pm-pop-head{
  padding:8px 10px 9px;
  border-bottom:1px solid rgba(255,255,255,0.07);
  margin-bottom:4px;
}
.pm-pop-name{
  font-size:12.5px;
  font-weight:600;
  color:#fff;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.pm-pop-sub{
  font-size:11px;
  color:var(--c-text-3);
  margin-top:2px;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.pm-pop-item{
  width:100%;
  appearance:none;
  border:none;
  background:transparent;
  color:rgba(255,255,255,0.84);
  font-size:12.5px;
  font-weight:500;
  text-align:left;
  padding:7px 10px;
  border-radius:7px;
  cursor:pointer;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  transition:background 140ms ease,color 140ms ease;
}
.pm-pop-item:hover{background:rgba(255,255,255,0.09);color:#fff}
.pm-pop-item.is-active{background:rgba(10,132,255,0.18);color:#64B5FF}
.pm-pop-sep{height:1px;background:rgba(255,255,255,0.07);margin:4px 6px}
.pm-pop-muted{color:rgba(255,255,255,0.52)}
.pm-pop-muted:hover{color:rgba(255,255,255,0.9)}
.pm-pop-check{font-size:11px;opacity:0.95}
.pm-pop-cta{
  width:100%;
  display:flex;
  align-items:center;
  justify-content:center;
  gap:8px;
  padding:8px 12px;
  border-radius:8px;
  background:rgba(255,255,255,0.92);
  color:#0B0C0F;
  font-size:12.5px;
  font-weight:600;
  letter-spacing:-0.01em;
  margin-top:4px;
  transition:background 150ms ease,transform 150ms ease;
}
.pm-pop-cta:hover{background:#fff}
.pm-pop-foot{
  padding:8px 10px 4px;
  font-size:11px;
  line-height:1.45;
  color:var(--c-text-3);
}

/* Gallery Stage: Generous Breathing Room, ZERO Nested Borders */
.pm-gallery-stage{
  padding:22px 0 56px;
  display:flex;
  flex-direction:column;
  gap:26px;
}

/* Quiet Typographic Filter Strip (Single Hairline Bottom Border Only) */
.pm-filter-strip{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  justify-content:space-between;
  gap:14px 20px;
  min-height:44px;
  border-bottom:1px solid var(--c-line);
}
.pm-filter-left{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  gap:16px;
}
.pm-sort-nav{
  display:inline-flex;
  align-items:center;
  gap:22px;
}
.pm-sort-tab{
  position:relative;
  height:44px;
  display:inline-flex;
  align-items:center;
  color:var(--c-text-2);
  font-size:14px;
  font-weight:500;
  letter-spacing:-0.01em;
  white-space:nowrap;
  transition:color 160ms ease;
}
.pm-sort-tab:hover{color:rgba(255,255,255,0.84)}
.pm-sort-tab.is-active{
  color:#fff;
  font-weight:600;
}
.pm-sort-tab.is-active::after{
  content:"";
  position:absolute;
  left:0;
  right:0;
  bottom:-1px;
  height:2px;
  border-radius:2px;
  background:#fff;
}
.pm-v-div{
  width:1px;
  height:14px;
  background:rgba(255,255,255,0.10);
  flex-shrink:0;
}
.pm-ghost-controls{
  display:inline-flex;
  flex-wrap:wrap;
  align-items:center;
  gap:4px;
}
.pm-ghost-btn{
  appearance:none;
  border:none;
  background:transparent;
  color:var(--c-text-2);
  font-size:12.5px;
  font-weight:500;
  padding:5px 9px;
  border-radius:7px;
  cursor:pointer;
  display:inline-flex;
  align-items:center;
  gap:5px;
  white-space:nowrap;
  transition:background 150ms ease,color 150ms ease;
}
.pm-ghost-btn:hover,.pm-ghost-btn[aria-expanded="true"]{
  background:rgba(255,255,255,0.06);
  color:var(--c-text);
}
.pm-ghost-btn.is-filtered{
  background:rgba(255,255,255,0.08);
  color:#fff;
}
.pm-ghost-chip{
  display:inline-flex;
  align-items:center;
  gap:5px;
  padding:5px 10px;
  border-radius:7px;
  background:rgba(255,255,255,0.08);
  color:#fff;
  font-size:12.5px;
  font-weight:500;
  white-space:nowrap;
  transition:background 150ms ease;
}
.pm-ghost-chip:hover{background:rgba(255,255,255,0.14)}
.pm-chev{opacity:0.6;transition:transform 150ms ease}
.pm-ghost-btn[aria-expanded="true"] .pm-chev{transform:rotate(180deg);opacity:0.9}

/* Borderless Spotlight Search Field */
.pm-search-box{
  display:flex;
  align-items:center;
  gap:7px;
  width:236px;
  height:32px;
  padding:0 10px 0 11px;
  border-radius:9px;
  background:rgba(255,255,255,0.048);
  transition:background 160ms ease,box-shadow 160ms ease;
}
.pm-search-box:focus-within{
  background:rgba(255,255,255,0.075);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.18);
}
.pm-search-icon{color:rgba(255,255,255,0.42);flex-shrink:0}
.pm-search-input{
  width:100%;
  min-width:0;
  border:none;
  outline:none;
  background:transparent;
  color:#fff;
  font-size:12.5px;
}
.pm-search-input::placeholder{color:var(--c-text-3)}
.pm-search-input::-webkit-search-cancel-button{-webkit-appearance:none}
.pm-kbd{
  font-size:10px;
  font-weight:500;
  color:var(--c-text-3);
  padding:1.5px 5px;
  border-radius:4px;
  background:rgba(255,255,255,0.06);
  flex-shrink:0;
  pointer-events:none;
}
.pm-search-clear{
  width:18px;
  height:18px;
  border-radius:50%;
  display:inline-grid;
  place-items:center;
  font-size:13px;
  line-height:1;
  color:var(--c-text-2);
  background:rgba(255,255,255,0.08);
  flex-shrink:0;
  transition:background 140ms ease,color 140ms ease;
}
.pm-search-clear:hover{background:rgba(255,255,255,0.16);color:#fff}

/* 4-Column Full-Bleed Borderless 16:9 Art Poster Wall */
.pm-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));column-gap:24px;row-gap:32px}
@media (max-width:1160px){.pm-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media (max-width:820px){
  .pm-wrap{padding:0 20px}
  .pm-grid{grid-template-columns:repeat(2,minmax(0,1fr));column-gap:18px;row-gap:26px}
  .pm-search-box{width:200px}
}
@media (max-width:540px){
  .pm-wrap{padding:0 16px}
  .pm-grid{grid-template-columns:1fr;row-gap:26px}
  .pm-filter-strip{padding-bottom:10px;gap:10px}
  .pm-search-box{width:100%;margin-bottom:0}
}

.pm-game-item{
  display:flex;
  flex-direction:column;
  min-width:0;
}
.pm-art-frame{
  position:relative;
  display:block;
  aspect-ratio:16/9;
  border-radius:12px;
  overflow:hidden;
  background:#14161C;
  box-shadow:0 10px 28px rgba(0,0,0,0.45),inset 0 0 0 1px rgba(255,255,255,0.09);
  transition:transform 220ms var(--c-ease),box-shadow 220ms var(--c-ease);
  will-change:transform;
}
.pm-art-frame::after{
  content:"";
  position:absolute;
  inset:0;
  border-radius:inherit;
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.09);
  pointer-events:none;
  z-index:3;
  transition:box-shadow 220ms var(--c-ease);
}
.pm-game-item:hover .pm-art-frame,.pm-art-frame:focus-visible{
  transform:translateY(-2px) scale(1.018);
  box-shadow:0 18px 38px rgba(0,0,0,0.62),inset 0 0 0 1px rgba(255,255,255,0.18);
  outline:none;
}
.pm-game-item:hover .pm-art-frame::after,.pm-art-frame:focus-visible::after{
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.18);
}
.pm-art-frame img{
  width:100%;
  height:100%;
  object-fit:cover;
  display:block;
}
.pm-art-fallback{
  width:100%;
  height:100%;
  background:linear-gradient(145deg,#1A1D26,#111319);
  display:flex;
  flex-direction:column;
  align-items:center;
  justify-content:center;
  gap:6px;
  padding:16px;
  text-align:center;
}
.pm-art-fallback-title{
  font-size:13px;
  font-weight:560;
  color:rgba(255,255,255,0.72);
  max-width:84%;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.pm-art-fallback-dim{
  font-size:11px;
  color:var(--c-text-3);
  letter-spacing:0.04em;
}

/* Hover Scrim + 1-2 Line Description + Frosted White Play Pill */
.pm-art-hover{
  position:absolute;
  inset:0;
  z-index:2;
  background:linear-gradient(180deg,rgba(11,12,15,0) 16%,rgba(11,12,15,0.48) 56%,rgba(11,12,15,0.88) 100%);
  opacity:0;
  transition:opacity 200ms ease;
  padding:12px;
  display:flex;
  flex-direction:column;
  justify-content:flex-end;
  gap:8px;
  pointer-events:none;
}
.pm-game-item:hover .pm-art-hover,.pm-game-item:focus-within .pm-art-hover{opacity:1}
.pm-hover-desc{
  font-size:11.5px;
  line-height:1.42;
  color:rgba(255,255,255,0.92);
  text-shadow:0 1px 4px rgba(0,0,0,0.6);
  display:-webkit-box;
  -webkit-line-clamp:2;
  -webkit-box-orient:vertical;
  overflow:hidden;
}
.pm-hover-foot{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
}
.pm-play-glass{
  display:inline-flex;
  align-items:center;
  gap:5px;
  padding:4.5px 11px;
  border-radius:999px;
  background:rgba(255,255,255,0.92);
  color:#0B0C0F;
  font-size:11px;
  font-weight:600;
  letter-spacing:-0.01em;
  box-shadow:0 4px 14px rgba(0,0,0,0.35);
}
.pm-hover-engine{
  font-size:10.5px;
  font-weight:500;
  color:rgba(255,255,255,0.7);
}

/* Quiet 2-Row Canvas Typography */
.pm-meta-block{padding:10px 2px 0}
.pm-meta-row-1{
  display:flex;
  align-items:baseline;
  justify-content:space-between;
  gap:8px;
}
.pm-g-title{
  margin:0;
  font-size:14px;
  font-weight:550;
  letter-spacing:-0.015em;
  color:var(--c-text);
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
  min-width:0;
}
.pm-g-title a:hover{color:#fff}
.pm-g-dim{
  font-size:10.5px;
  font-weight:500;
  color:var(--c-text-3);
  flex-shrink:0;
}
.pm-meta-row-2{
  margin-top:4px;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  font-size:12px;
  color:rgba(255,255,255,0.52);
}
.pm-author-cell{
  display:inline-flex;
  align-items:center;
  gap:6px;
  min-width:0;
}
.pm-mini-av{
  width:16px;
  height:16px;
  border-radius:50%;
  object-fit:cover;
  flex:0 0 16px;
  background:rgba(255,255,255,0.11);
}
.pm-avatar-fallback{
  width:16px;
  height:16px;
  border-radius:50%;
  flex:0 0 16px;
  background:rgba(255,255,255,0.11);
  color:rgba(255,255,255,0.78);
  font-size:9px;
  font-weight:600;
  display:inline-grid;
  place-items:center;
  letter-spacing:-0.02em;
}
.pm-author-name{
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.pm-stats-cell{
  display:inline-flex;
  align-items:center;
  gap:10px;
  font-variant-numeric:tabular-nums;
  color:var(--c-text-3);
  flex-shrink:0;
}
.pm-view-stat{
  display:inline-flex;
  align-items:center;
  gap:3.5px;
  font-variant-numeric:tabular-nums;
}
.pm-like-btn{
  appearance:none;
  border:none;
  background:transparent;
  color:inherit;
  display:inline-flex;
  align-items:center;
  gap:3.5px;
  padding:2px 4px;
  margin:-2px -4px;
  border-radius:6px;
  font-size:12px;
  font-variant-numeric:tabular-nums;
  cursor:pointer;
  transition:color 150ms ease,transform 150ms ease,background 150ms ease;
}
.pm-like-btn:hover{color:rgba(255,255,255,0.84)}
.pm-like-btn:active{transform:scale(1.18)}
.pm-like-btn.is-liked{color:var(--c-rose)}
.pm-like-btn.is-liked .pm-heart-svg{fill:currentColor}
.pm-like-btn[data-pending="true"]{opacity:0.6;cursor:wait}
.pm-like-icon{display:inline-flex;align-items:center}

/* Pagination / Quiet Action Button */
.pm-load-more{display:flex;justify-content:center;padding-top:6px}
.pm-btn{
  appearance:none;
  border:none;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  gap:7px;
  height:34px;
  padding:0 15px;
  border-radius:9px;
  background:rgba(255,255,255,0.075);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.11);
  color:var(--c-text);
  font-size:13px;
  font-weight:500;
  cursor:pointer;
  transition:background 150ms ease,color 150ms ease,box-shadow 150ms ease;
}
.pm-btn:hover{background:rgba(255,255,255,0.13);color:#fff}
.pm-btn.primary{
  background:rgba(255,255,255,0.92);
  box-shadow:none;
  color:#0B0C0F;
  font-weight:600;
}
.pm-btn.primary:hover{background:#fff}
.pm-btn.danger{
  background:rgba(255,69,58,0.16);
  box-shadow:inset 0 0 0 1px rgba(255,69,58,0.34);
  color:#FF8B84;
}
.pm-btn.danger:hover{background:rgba(255,69,58,0.24);color:#FFB3AE}

/* Cinema-Grade Independent Play Page (/g/:id) */
.pm-play-nav{
  background:rgba(11,12,15,0.88);
}
.pm-play-nav-in{
  height:48px;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:6px;
}
.pm-play-left{
  display:flex;
  align-items:center;
  gap:12px;
  min-width:0;
  margin-right:auto;
  padding-right:10px;
}
.pm-play-auth{
  display:inline-flex;
  align-items:center;
  flex-shrink:0;
}
.pm-back-link{
  display:inline-flex;
  align-items:center;
  gap:5px;
  padding:5px 9px 5px 6px;
  margin-left:-6px;
  border-radius:7px;
  color:var(--c-text-2);
  font-size:12.5px;
  font-weight:500;
  flex-shrink:0;
  transition:background 150ms ease,color 150ms ease;
}
.pm-back-link:hover{background:rgba(255,255,255,0.06);color:#fff}
.pm-play-heading{
  display:flex;
  align-items:baseline;
  gap:9px;
  min-width:0;
}
.pm-play-title{
  margin:0;
  font-size:14px;
  font-weight:600;
  letter-spacing:-0.015em;
  color:var(--c-text);
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.pm-play-by{
  font-size:12px;
  color:var(--c-text-3);
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
  flex-shrink:0;
  max-width:min(32ch,30vw);
}
.pm-play-actions{
  display:flex;
  align-items:center;
  gap:6px;
  flex-shrink:0;
}
.pm-play-stat{
  display:inline-flex;
  align-items:center;
  gap:4.5px;
  padding:0 8px;
  height:28px;
  font-size:12px;
  color:var(--c-text-2);
  font-variant-numeric:tabular-nums;
}
.pm-play-act{
  appearance:none;
  border:none;
  height:28px;
  padding:0 10px;
  border-radius:7px;
  background:rgba(255,255,255,0.06);
  color:rgba(255,255,255,0.84);
  font-size:12px;
  font-weight:500;
  display:inline-flex;
  align-items:center;
  gap:5px;
  cursor:pointer;
  white-space:nowrap;
  transition:background 150ms ease,color 150ms ease;
}
.pm-play-act:hover{background:rgba(255,255,255,0.12);color:#fff}
.pm-play-act.pm-like-btn{margin:0;padding:0 10px;border-radius:7px}
.pm-play-act.pm-like-btn.is-liked{background:rgba(255,69,58,0.14);color:var(--c-rose)}
.pm-play-act.pm-play-report{background:transparent;color:var(--c-text-3)}
.pm-play-act.pm-play-report:hover{background:rgba(255,69,58,0.12);color:#FF7B73}

.pm-play-main{
  padding:20px 0 44px;
}
.pm-cinema-stage{
  width:min(100%,1280px,calc((100vh - 136px) * 16 / 9));
  aspect-ratio:16/9;
  margin:0 auto;
  border-radius:14px;
  overflow:hidden;
  position:relative;
  background:#050608;
  box-shadow:0 28px 80px rgba(0,0,0,0.72),inset 0 0 0 1px rgba(255,255,255,0.08);
}
.pm-cinema-stage::after{
  content:"";
  position:absolute;
  inset:0;
  border-radius:inherit;
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.08);
  pointer-events:none;
}
.pm-stage-frame{
  display:block;
  width:100%;
  height:100%;
  border:0;
  background:#000;
}
.pm-cinema-meta{
  width:min(100%,1280px,calc((100vh - 136px) * 16 / 9));
  margin:18px auto 0;
  padding-top:16px;
  border-top:1px solid var(--c-line);
  display:flex;
  flex-wrap:wrap;
  align-items:flex-start;
  justify-content:space-between;
  gap:14px 28px;
}
.pm-cinema-meta-left{
  display:flex;
  flex-direction:column;
  gap:8px;
  min-width:0;
  flex:1 1 420px;
}
.pm-cinema-creator{
  display:inline-flex;
  align-items:center;
  gap:8px;
  font-size:13px;
  color:var(--c-text-2);
}
.pm-cinema-creator .pm-mini-av,.pm-cinema-creator .pm-avatar-fallback{
  width:22px;
  height:22px;
  flex:0 0 22px;
  font-size:10px;
}
.pm-cinema-creator strong{color:var(--c-text);font-weight:560}
.pm-cinema-desc{
  margin:0;
  font-size:13.5px;
  line-height:1.6;
  color:rgba(255,255,255,0.68);
  max-width:72ch;
}
.pm-cinema-meta-right{
  display:flex;
  flex-direction:column;
  align-items:flex-end;
  gap:8px;
  flex-shrink:0;
}
.pm-quiet-tags{
  display:flex;
  flex-wrap:wrap;
  justify-content:flex-end;
  gap:8px;
}
.pm-quiet-tag{
  font-size:12px;
  color:var(--c-text-2);
  padding:2px 8px;
  border-radius:6px;
  background:rgba(255,255,255,0.045);
  transition:background 150ms ease,color 150ms ease;
}
.pm-quiet-tag:hover{background:rgba(255,255,255,0.1);color:#fff}
.pm-cinema-release-id{
  font-size:11.5px;
  color:var(--c-text-3);
  font-variant-numeric:tabular-nums;
}
.pm-cinema-release-id code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:rgba(255,255,255,0.46)}
.pm-rev-pill{
  display:inline-flex;
  align-items:center;
  height:18px;
  padding:0 6px;
  border-radius:5px;
  background:rgba(255,255,255,0.065);
  color:rgba(255,255,255,0.68);
  font-size:11px;
  font-weight:550;
  font-variant-numeric:tabular-nums;
  letter-spacing:-0.01em;
  flex-shrink:0;
}
.pm-remix-pill{
  display:inline-flex;
  align-items:center;
  gap:5px;
  height:20px;
  padding:0 8px;
  border-radius:999px;
  background:rgba(48,209,88,0.10);
  color:rgba(140,240,166,0.92);
  font-size:11px;
  font-weight:550;
  letter-spacing:-0.01em;
  flex-shrink:0;
}
.pm-remix-dot{
  width:5px;
  height:5px;
  border-radius:50%;
  background:var(--c-green);
  flex-shrink:0;
}
.pm-attribution-bar{
  display:inline-flex;
  align-items:center;
  gap:6px;
  max-width:100%;
  padding:5px 10px;
  border-radius:8px;
  background:rgba(255,255,255,0.04);
  color:var(--c-text-2);
  font-size:12px;
  line-height:1.4;
  transition:background 150ms ease,color 150ms ease;
}
.pm-attribution-bar:hover{
  background:rgba(255,255,255,0.08);
  color:var(--c-text);
}
.pm-attribution-text{
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.pm-card-sub{
  margin-top:4px;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  font-size:11px;
  color:var(--c-text-3);
  min-width:0;
}
.pm-card-remix-src{
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
  min-width:0;
}
.pm-card-remixable{
  display:inline-flex;
  align-items:center;
  gap:4px;
  color:rgba(255,255,255,0.52);
  flex-shrink:0;
}
.pm-cinema-links{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  justify-content:flex-end;
  gap:8px;
  font-size:11.5px;
  color:var(--c-text-3);
  font-variant-numeric:tabular-nums;
}
.pm-inline-copy{
  appearance:none;
  border:none;
  background:transparent;
  padding:2px 6px;
  border-radius:6px;
  color:var(--c-text-2);
  font-size:11.5px;
  cursor:pointer;
  display:inline-flex;
  align-items:center;
  gap:4px;
  transition:background 140ms ease,color 140ms ease;
}
.pm-inline-copy:hover{background:rgba(255,255,255,0.07);color:#fff}
.pm-stable-slug-link{
  color:rgba(255,255,255,0.62);
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
  font-size:11.5px;
  transition:color 140ms ease;
}
.pm-stable-slug-link:hover{color:#fff}

html.pm-fs-open,body.pm-fs-open{overflow:hidden !important;overscroll-behavior:none}
.pm-stage-frame:fullscreen,.pm-stage-frame:-webkit-full-screen{width:100%;height:100%;background:#000}
.pm-stage-fs-bar{
  flex:0 0 auto;
  min-height:48px;
  padding:4px 12px;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:12px;
  background:rgba(11,12,15,0.94);
  border-bottom:1px solid var(--c-line);
  touch-action:none;
}
.pm-stage-fs-title{
  font-size:13.5px;
  font-weight:600;
  color:var(--c-text);
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
  min-width:0;
}
.pm-stage-fs-exit{
  appearance:none;
  border:none;
  min-width:44px;
  min-height:44px;
  padding:0 14px;
  border-radius:10px;
  background:rgba(255,255,255,0.14);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.18);
  color:#fff;
  font-size:13px;
  font-weight:600;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  gap:6px;
  cursor:pointer;
  flex-shrink:0;
  touch-action:manipulation;
  transition:background 150ms ease;
}
.pm-stage-fs-exit:hover{background:rgba(255,255,255,0.22)}

@media (max-width:820px){
  .pm-play-nav-in{height:auto;min-height:48px;padding:8px 0;flex-wrap:wrap;gap:8px 12px}
  .pm-play-by{display:none}
  .pm-play-actions{flex-wrap:wrap;flex-shrink:1}
  .pm-cinema-stage,.pm-cinema-meta{width:100%}
  .pm-cinema-meta-right{align-items:flex-start}
  .pm-quiet-tags{justify-content:flex-start}
  .pm-page-play .pm-play-nav{
    position:relative;
    padding:env(safe-area-inset-top) env(safe-area-inset-right) 0 env(safe-area-inset-left);
  }
  .pm-page-play .pm-play-nav-in{
    height:auto;
    min-height:0;
    padding:6px 10px;
    display:grid;
    grid-template-columns:minmax(0,1fr) auto;
    align-items:center;
    gap:4px 8px;
  }
  .pm-page-play .pm-play-left{
    grid-column:1;
    grid-row:1;
    margin-right:0;
    padding-right:0;
    gap:6px;
    min-width:0;
  }
  .pm-page-play .pm-play-auth{grid-column:2;grid-row:1}
  .pm-page-play .pm-v-div,.pm-page-play .pm-play-by{display:none}
  .pm-page-play .pm-back-link{
    min-width:44px;
    min-height:44px;
    padding:0 10px;
    margin-left:0;
    justify-content:center;
    border-radius:10px;
  }
  .pm-page-play .pm-signin-btn{
    min-width:44px;
    min-height:44px;
    height:auto;
    padding:0 14px;
    font-size:13px;
  }
  .pm-page-play .pm-avatar-trigger{width:44px;height:44px}
  .pm-page-play .pm-play-actions{
    grid-column:1 / -1;
    grid-row:2;
    width:100%;
    display:flex;
    flex-wrap:wrap;
    align-items:center;
    justify-content:space-between;
    gap:4px;
  }
  .pm-page-play .pm-play-stat{height:44px;padding:0 4px;font-size:12px}
  .pm-page-play .pm-play-act,.pm-page-play .pm-play-act.pm-like-btn{
    min-width:44px;
    min-height:44px;
    height:auto;
    padding:0 10px;
    border-radius:10px;
    font-size:12px;
    justify-content:center;
    touch-action:manipulation;
  }
  .pm-page-play .pm-play-page-main{max-width:none;padding:0}
  .pm-page-play .pm-play-main{padding:0 0 calc(28px + env(safe-area-inset-bottom))}
  .pm-page-play .pm-cinema-stage{
    width:100%;
    max-width:none;
    aspect-ratio:auto;
    height:calc(100vh - 112px - env(safe-area-inset-top) - env(safe-area-inset-bottom));
    height:calc(100svh - 112px - env(safe-area-inset-top) - env(safe-area-inset-bottom));
    height:calc(100dvh - 112px - env(safe-area-inset-top) - env(safe-area-inset-bottom));
    min-height:300px;
    border-radius:0;
    box-shadow:none;
    padding:0 env(safe-area-inset-right) 0 env(safe-area-inset-left);
  }
  .pm-page-play .pm-cinema-stage::after{display:none}
  .pm-page-play .pm-cinema-meta{
    width:100%;
    margin-top:12px;
    padding:16px max(16px,env(safe-area-inset-right)) 0 max(16px,env(safe-area-inset-left));
  }
  .pm-page-play .pm-cinema-meta-left{flex:1 1 100%}
  .pm-page-play .pm-cinema-meta-right{align-items:flex-start;max-width:100%;min-width:0;width:100%}
  .pm-page-play .pm-quiet-tags,.pm-page-play .pm-cinema-links{justify-content:flex-start}
  .pm-page-play .pm-quiet-tag,.pm-page-play .pm-inline-copy,.pm-page-play .pm-attribution-bar,.pm-page-play .pm-stable-slug-link{
    min-height:44px;
    min-width:44px;
    display:inline-flex;
    align-items:center;
    justify-content:center;
    padding:0 12px;
  }
  .pm-page-play .pm-attribution-bar{justify-content:flex-start;max-width:100%}
  .pm-page-play .pm-stable-slug-link{justify-content:flex-start;padding:0 6px;overflow-wrap:anywhere}
  .pm-page-play .pm-pop-item,.pm-page-play .pm-pop-cta{min-height:44px}
  .pm-page-play .pm-icon-close{width:44px;height:44px}
  .pm-page-play .pm-btn{min-height:44px}
  .pm-page-play .pm-toast{
    bottom:max(20px,calc(12px + env(safe-area-inset-bottom)));
    max-width:calc(100vw - 24px);
  }
}

@media (max-height:540px) and (max-width:960px) and (orientation:landscape){
  .pm-page-play .pm-play-nav{
    position:relative;
    padding:env(safe-area-inset-top) env(safe-area-inset-right) 0 env(safe-area-inset-left);
  }
  .pm-page-play .pm-play-nav-in{
    height:auto;
    min-height:50px;
    padding:3px 12px;
    display:flex;
    flex-wrap:nowrap;
    align-items:center;
    justify-content:space-between;
    gap:6px;
  }
  .pm-page-play .pm-play-left{
    flex:1 1 auto;
    min-width:0;
    margin-right:auto;
    padding-right:4px;
    gap:6px;
  }
  .pm-page-play .pm-v-div,.pm-page-play .pm-play-by,.pm-page-play .pm-back-label{display:none}
  .pm-page-play .pm-back-link,.pm-page-play .pm-signin-btn,.pm-page-play .pm-play-act,.pm-page-play .pm-play-act.pm-like-btn{
    min-width:44px;
    min-height:44px;
    height:auto;
    padding:0 10px;
    border-radius:10px;
    justify-content:center;
    touch-action:manipulation;
  }
  .pm-page-play .pm-back-link{margin-left:0;padding:0}
  .pm-page-play .pm-avatar-trigger{width:44px;height:44px}
  .pm-page-play .pm-play-actions{
    width:auto;
    display:flex;
    flex-wrap:nowrap;
    align-items:center;
    gap:4px;
    flex-shrink:0;
  }
  .pm-page-play .pm-play-stat{height:44px;padding:0 4px}
  .pm-page-play .pm-play-page-main{max-width:none;padding:0}
  .pm-page-play .pm-play-main{padding:0 0 calc(20px + env(safe-area-inset-bottom))}
  .pm-page-play .pm-cinema-stage{
    width:100%;
    max-width:none;
    aspect-ratio:auto;
    height:calc(100vh - 54px - env(safe-area-inset-top) - env(safe-area-inset-bottom));
    height:calc(100svh - 54px - env(safe-area-inset-top) - env(safe-area-inset-bottom));
    height:calc(100dvh - 54px - env(safe-area-inset-top) - env(safe-area-inset-bottom));
    min-height:220px;
    border-radius:0;
    box-shadow:none;
    padding:0 env(safe-area-inset-right) 0 env(safe-area-inset-left);
  }
  .pm-page-play .pm-cinema-stage::after{display:none}
  .pm-page-play .pm-cinema-meta{
    width:100%;
    margin-top:12px;
    padding:14px max(16px,env(safe-area-inset-right)) 0 max(16px,env(safe-area-inset-left));
  }
  .pm-page-play .pm-cinema-meta-left{flex:1 1 280px}
  .pm-page-play .pm-cinema-meta-right{align-items:flex-start;max-width:100%;min-width:0}
  .pm-page-play .pm-quiet-tags,.pm-page-play .pm-cinema-links{justify-content:flex-start}
  .pm-page-play .pm-quiet-tag,.pm-page-play .pm-inline-copy,.pm-page-play .pm-attribution-bar,.pm-page-play .pm-stable-slug-link{
    min-height:44px;
    min-width:44px;
    display:inline-flex;
    align-items:center;
    justify-content:center;
    padding:0 12px;
  }
  .pm-page-play .pm-pop-item,.pm-page-play .pm-pop-cta{min-height:44px}
  .pm-page-play .pm-icon-close{width:44px;height:44px}
  .pm-page-play .pm-btn{min-height:44px}
}

.pm-page-play .pm-cinema-stage.is-expanded,.pm-cinema-stage.is-expanded{
  position:fixed;
  inset:0;
  z-index:80;
  width:100% !important;
  max-width:none !important;
  height:100vh !important;
  height:100svh !important;
  height:100dvh !important;
  max-height:none !important;
  min-height:0 !important;
  margin:0 !important;
  border-radius:0 !important;
  aspect-ratio:auto !important;
  background:#000;
  box-shadow:none;
  display:flex;
  flex-direction:column;
  overscroll-behavior:contain;
  padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
}
.pm-page-play .pm-cinema-stage.is-expanded::after,.pm-cinema-stage.is-expanded::after{display:none}
.pm-page-play .pm-cinema-stage.is-expanded .pm-stage-frame,.pm-cinema-stage.is-expanded .pm-stage-frame{
  flex:1 1 0%;
  min-height:0;
  width:100%;
  height:auto;
}

/* macOS Frosted-Glass Modals, Auth & Empty States */
.pm-modal-backdrop{
  position:fixed;
  inset:0;
  background:rgba(5,6,9,0.72);
  backdrop-filter:blur(18px);
  -webkit-backdrop-filter:blur(18px);
  display:grid;
  place-items:center;
  padding:20px;
  z-index:60;
}
.pm-modal{
  max-width:440px;
  max-height:calc(100dvh - 40px);
  width:100%;
  overflow:auto;
  background:rgba(28,30,38,0.88);
  backdrop-filter:blur(28px) saturate(180%);
  -webkit-backdrop-filter:blur(28px) saturate(180%);
  border-radius:16px;
  padding:22px 24px;
  display:flex;
  flex-direction:column;
  gap:14px;
  box-shadow:0 28px 80px rgba(0,0,0,0.68),inset 0 0 0 1px rgba(255,255,255,0.12);
}
.pm-modal-head{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:12px;
}
.pm-modal-head h2{margin:0;font-size:16px;font-weight:600;letter-spacing:-0.015em}
.pm-icon-close{
  appearance:none;
  border:none;
  width:28px;
  height:28px;
  border-radius:50%;
  background:rgba(255,255,255,0.07);
  color:var(--c-text-2);
  display:inline-grid;
  place-items:center;
  font-size:13px;
  cursor:pointer;
  transition:background 140ms ease,color 140ms ease;
}
.pm-icon-close:hover{background:rgba(255,255,255,0.14);color:#fff}
.pm-modal-note{margin:0;font-size:12.5px;line-height:1.5;color:var(--c-text-2)}
.pm-field{display:flex;flex-direction:column;gap:6px;font-size:12.5px;color:rgba(255,255,255,0.78)}
.pm-input,.pm-select,.pm-textarea{
  width:100%;
  background:rgba(255,255,255,0.055);
  border:none;
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.10);
  border-radius:9px;
  color:#fff;
  padding:9px 11px;
  font-size:13px;
  outline:none;
  transition:background 150ms ease,box-shadow 150ms ease;
}
.pm-input:focus,.pm-select:focus,.pm-textarea:focus{
  background:rgba(255,255,255,0.08);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.28);
}
.pm-select-wrap{position:relative;display:block}
.pm-select{appearance:none;-webkit-appearance:none;padding-right:32px;cursor:pointer}
.pm-select-chev{position:absolute;right:11px;top:50%;transform:translateY(-50%);pointer-events:none;color:var(--c-text-2)}
.pm-select option{background:#181A22;color:#fff}
.pm-textarea{resize:vertical;min-height:82px}
.pm-form-stack{display:flex;flex-direction:column;gap:12px}

.pm-status{
  font-size:12.5px;
  padding:10px 12px;
  border-radius:9px;
  background:rgba(48,209,88,0.12);
  box-shadow:inset 0 0 0 1px rgba(48,209,88,0.28);
  color:#8CF0A6;
}
.pm-status[data-state="error"]{
  background:rgba(255,69,58,0.12);
  box-shadow:inset 0 0 0 1px rgba(255,69,58,0.32);
  color:#FF9C96;
}

.pm-auth-card{
  max-width:440px;
  margin:56px auto;
  background:rgba(22,24,31,0.88);
  backdrop-filter:blur(24px) saturate(180%);
  -webkit-backdrop-filter:blur(24px) saturate(180%);
  border-radius:16px;
  padding:26px;
  display:flex;
  flex-direction:column;
  gap:14px;
  box-shadow:0 24px 64px rgba(0,0,0,0.55),inset 0 0 0 1px rgba(255,255,255,0.10);
}
.pm-auth-card h1{margin:0;font-size:20px;font-weight:600;letter-spacing:-0.02em}
.pm-auth-card p{margin:0;color:var(--c-text-2);font-size:13.5px;line-height:1.55}
.pm-divider{display:flex;align-items:center;gap:10px;color:var(--c-text-3);font-size:12px}
.pm-divider::before,.pm-divider::after{content:"";flex:1;height:1px;background:var(--c-line)}
.pm-code-box{
  background:#090A0D;
  box-shadow:inset 0 0 0 1px rgba(255,255,255,0.10);
  border-radius:10px;
  padding:12px;
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
  font-size:13px;
  word-break:break-all;
  color:#8CF0A6;
}

.pm-empty{
  padding:72px 24px;
  text-align:center;
  display:flex;
  flex-direction:column;
  align-items:center;
  gap:10px;
}
.pm-empty h2{margin:0;color:var(--c-text);font-size:16px;font-weight:600;letter-spacing:-0.015em}
.pm-empty p{margin:0;max-width:420px;color:var(--c-text-2);font-size:13.5px;line-height:1.55}
.pm-empty-actions{display:flex;gap:10px;flex-wrap:wrap;justify-content:center;margin-top:8px}

.pm-toast{
  position:fixed;
  left:50%;
  bottom:24px;
  transform:translateX(-50%);
  padding:9px 16px;
  border-radius:999px;
  background:rgba(28,30,38,0.92);
  backdrop-filter:blur(20px) saturate(180%);
  -webkit-backdrop-filter:blur(20px) saturate(180%);
  box-shadow:0 14px 36px rgba(0,0,0,0.58),inset 0 0 0 1px rgba(255,255,255,0.12);
  color:var(--c-text);
  font-size:12.5px;
  font-weight:500;
  z-index:70;
}
.pm-toast[data-state="error"]{
  box-shadow:0 14px 36px rgba(0,0,0,0.58),inset 0 0 0 1px rgba(255,69,58,0.42);
  color:#FF9C96;
}
`;

const BRAND_PLAY_SVG = `<svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="1.5" y="1.5" width="17" height="17" rx="5.2" stroke="currentColor" stroke-width="1.5" stroke-opacity="0.92"/><path d="M8.1 6.75L13.75 10L8.1 13.25V6.75Z" fill="currentColor"/></svg>`;

const SEARCH_ICON_SVG = `<svg class="pm-search-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="7" cy="7" r="4.8"/><path d="M10.8 10.8L14 14" stroke-linecap="round"/></svg>`;

const CHEVRON_DOWN_SVG = `<svg class="pm-chev" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5L6 7.5L9 4.5"/></svg>`;

const BACK_ARROW_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.75 3.5L5.25 8L9.75 12.5"/></svg>`;

const PLAY_TRIANGLE_SVG = `<svg width="8" height="9" viewBox="0 0 8 9" fill="currentColor" aria-hidden="true"><path d="M1 1.1L7.2 4.5L1 7.9V1.1Z"/></svg>`;

const EYE_ICON_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" aria-hidden="true"><path d="M1.6 8C2.9 5.3 5.2 4 8 4s5.1 1.3 6.4 4c-1.3 2.7-3.6 4-6.4 4S2.9 10.7 1.6 8Z"/><circle cx="8" cy="8" r="1.9"/></svg>`;

const HEART_ICON_SVG = `<svg class="pm-heart-svg" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M8 13.4C7.7 13.15 2 9.45 2 5.65C2 3.7 3.45 2.35 5.25 2.35C6.42 2.35 7.42 2.95 8 3.9C8.58 2.95 9.58 2.35 10.75 2.35C12.55 2.35 14 3.7 14 5.65C14 9.45 8.3 13.15 8 13.4Z"/></svg>`;

const GITHUB_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0.5A7.5 7.5 0 0 0 5.63 15.12c.38.07.52-.16.52-.36v-1.3c-2.09.45-2.53-.89-2.53-.89-.34-.87-.84-1.1-.84-1.1-.68-.47.05-.46.05-.46.75.05 1.15.77 1.15.77.67 1.15 1.76.82 2.19.63.07-.49.26-.82.48-1.01-1.67-.19-3.42-.83-3.42-3.71 0-.82.29-1.49.77-2.01-.08-.19-.34-.96.07-2 0 0 .63-.2 2.06.77a7.16 7.16 0 0 1 3.76 0c1.43-.97 2.06-.77 2.06-.77.41 1.04.15 1.81.07 2 .48.52.77 1.19.77 2.01 0 2.89-1.76 3.52-3.43 3.7.27.23.51.69.51 1.39v2.06c0 .2.14.44.52.36A7.5 7.5 0 0 0 8 0.5Z"/></svg>`;

const FULLSCREEN_ICON_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6V2.5H6M10 2.5H13.5V6M13.5 10V13.5H10M6 13.5H2.5V10"/></svg>`;

const EXIT_FULLSCREEN_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2.5V6H2.5M13.5 6H10V2.5M10 13.5V10H13.5M2.5 10H6V13.5"/></svg>`;

const LINK_ICON_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M6.7 9.3L9.3 6.7M6 10.6L4.9 11.7a2.1 2.1 0 0 1-3-3L3 7.6M10 5.4l1.1-1.1a2.1 2.1 0 0 1 3 3L13 8.4"/></svg>`;

function computeInitials(displayName: string, handle: string): string {
  const source = (displayName || handle || "P").trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const first = Array.from(parts[0]!)[0] ?? "";
    const second = Array.from(parts[1]!)[0] ?? "";
    if (/^[A-Za-z0-9]$/.test(first) && /^[A-Za-z0-9]$/.test(second)) {
      return `${first}${second}`.toUpperCase();
    }
  }
  return Array.from(source)[0]?.toUpperCase() || "P";
}

function renderMiniAvatarHtml(params: {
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
    return `<img class="pm-mini-av" src="${escapeHtmlText(safeAvatar)}" alt="${escapeHtmlText(params.displayName)}" loading="lazy" referrerpolicy="no-referrer" />`;
  }
  const initial = computeInitials(params.displayName, params.handle);
  return `<span class="pm-avatar-fallback" aria-hidden="true">${escapeHtmlText(initial)}</span>`;
}

function renderHeaderAvatarButtonHtml(params: {
  readonly viewer: CloudUserProfile;
  readonly origins?: NormalizedCloudOriginConfig;
}): string {
  const safeAvatar =
    params.viewer.avatarUrl && isSafeCloudAvatarUrl(params.viewer.avatarUrl, params.origins)
      ? params.viewer.avatarUrl
      : undefined;
  const inner = safeAvatar
    ? `<img src="${escapeHtmlText(safeAvatar)}" alt="${escapeHtmlText(params.viewer.displayName)}" referrerpolicy="no-referrer" />`
    : `<span class="pm-avatar-fallback" style="width:100%;height:100%;background:transparent;font-size:11px;color:rgba(255,255,255,0.92)" aria-hidden="true">${escapeHtmlText(computeInitials(params.viewer.displayName, params.viewer.handle))}</span>`;
  return `<button class="pm-avatar-trigger" type="button" data-popover-toggle="pm-acct-pop" aria-haspopup="menu" aria-expanded="false" aria-controls="pm-acct-pop" title="${escapeHtmlText(params.viewer.displayName)} · 账号与我的发布">${inner}</button>`;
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
  return `<button class="${cls}" type="button" data-like-release-id="${escapeHtmlText(params.releaseId)}" data-liked="${params.liked ? "true" : "false"}" data-like-count="${params.likeCount}" aria-pressed="${params.liked ? "true" : "false"}" aria-label="点赞"><span class="pm-like-icon" aria-hidden="true">${HEART_ICON_SVG}</span><span class="pm-like-count">${params.likeCount}</span></button>`;
}

function renderLayout(params: {
  readonly title: string;
  readonly noindex?: boolean;
  readonly headMetaHtml?: string;
  readonly includeTurnstileScript?: boolean;
  readonly viewer?: CloudUserProfile | null;
  readonly origins?: NormalizedCloudOriginConfig;
  readonly githubAvailable?: boolean;
  readonly activeNav?: "square" | "mine" | "play" | "other";
  readonly loginReturnTo?: string;
  readonly renderHeader?: (authControlHtml: string) => string;
  readonly mainClass?: string;
  readonly bodyClass?: string;
  readonly viewportFitCover?: boolean;
  readonly bodyHtml: string;
}): string {
  const robotsTag = params.noindex ? '<meta name="robots" content="noindex, nofollow" />' : "";
  const extraHeadMeta = params.headMetaHtml?.trim() ? `\n  ${params.headMetaHtml.trim()}` : "";
  const turnstileScript = params.includeTurnstileScript
    ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>'
    : "";

  const authControlHtml = params.viewer
    ? `<div class="pm-popover-wrap">
         ${renderHeaderAvatarButtonHtml({
           viewer: params.viewer,
           ...(params.origins !== undefined ? { origins: params.origins } : {}),
         })}
         <div class="pm-popover" id="pm-acct-pop" role="menu" hidden>
           <div class="pm-pop-head">
             <div class="pm-pop-name">${escapeHtmlText(params.viewer.displayName)}</div>
             <div class="pm-pop-sub">@${escapeHtmlText(params.viewer.handle)} · play.bigsmart.cc</div>
           </div>
           <a class="pm-pop-item${params.activeNav === "mine" ? " is-active" : ""}" role="menuitem" href="/?mine=1"><span>我的发布</span>${params.activeNav === "mine" ? '<span class="pm-pop-check" aria-hidden="true">✓</span>' : ""}</a>
           <a class="pm-pop-item${params.activeNav === "square" ? " is-active" : ""}" role="menuitem" href="/"><span>全部社区作品</span>${params.activeNav === "square" ? '<span class="pm-pop-check" aria-hidden="true">✓</span>' : ""}</a>
           <div class="pm-pop-sep" role="separator"></div>
           <button class="pm-pop-item pm-pop-muted" role="menuitem" type="button" data-logout-btn="true"><span>退出登录</span></button>
         </div>
       </div>`
    : params.githubAvailable
      ? `<div class="pm-popover-wrap">
           <button class="pm-signin-btn" type="button" data-popover-toggle="pm-login-pop" aria-haspopup="menu" aria-expanded="false" aria-controls="pm-login-pop">登录</button>
           <div class="pm-popover" id="pm-login-pop" role="menu" hidden>
             <div class="pm-pop-head">
               <div class="pm-pop-name">登录 PressMake</div>
               <div class="pm-pop-sub">同步你的发布作品与点赞收藏</div>
             </div>
             <a class="pm-pop-cta" role="menuitem" href="${escapeHtmlText(`${CLOUD_API_ROUTES.authGithubStart}?intent=web&return_to=${encodeURIComponent(params.loginReturnTo ?? "/")}`)}">${GITHUB_ICON_SVG}<span>使用 GitHub 登录</span></a>
             <div class="pm-pop-foot">支持在 PressMake 桌面端一键发布 2D / 3D 作品</div>
           </div>
         </div>`
      : "";

  const headerHtml =
    params.renderHeader?.(authControlHtml) ??
    `<header class="pm-nav">
      <div class="pm-wrap pm-nav-in">
        <a class="pm-brand" href="/" aria-label="PressMake 首页">
          <span class="pm-brand-mark">${BRAND_PLAY_SVG}</span>
          <span>PressMake</span>
        </a>
        <div class="pm-nav-end">${authControlHtml}</div>
      </div>
    </header>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1${params.viewportFitCover ? ", viewport-fit=cover" : ""}" />
  ${robotsTag}${extraHeadMeta}
  <title>${escapeHtmlText(params.title)}</title>
  <style>${SHARED_STYLES}</style>
  ${turnstileScript}
</head>
<body${params.bodyClass ? ` class="${escapeHtmlText(params.bodyClass)}"` : ""}>
  ${headerHtml}
  <main class="${escapeHtmlText(params.mainClass ?? "pm-wrap")}">
    ${params.bodyHtml}
  </main>
  <div id="pm-toast" class="pm-toast" role="status" aria-live="polite" hidden></div>
  <script src="/assets/portal-client.js?v=2" defer></script>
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
  const activeEngine = query.engineId ?? "";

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

  const rangeLabel =
    activeRange === "week" ? "本周" : activeRange === "month" ? "本月" : "全部时间";
  const engineFilterLabel =
    activeEngine === "three-3d" ? "仅看 3D" : activeEngine === "phaser-2d" ? "仅看 2D" : "全部类型";

  const loginHref = `${CLOUD_API_ROUTES.authGithubStart}?intent=web&return_to=${encodeURIComponent("/?mine=1")}`;

  let cardsHtml: string;
  if (mineRequiresAuth) {
    cardsHtml = `<section class="pm-empty" data-mine-auth-prompt="true">
      <h2>登录查看我的发布</h2>
      <p>登录 PressMake 账号后，可管理并预览你发布的所有公开与私密（Unlisted）作品。</p>
      <div class="pm-empty-actions">
        ${githubAvailable ? `<a class="pm-btn primary" href="${escapeHtmlText(loginHref)}">${GITHUB_ICON_SVG}<span>使用 GitHub 登录</span></a>` : ""}
        <a class="pm-btn" href="/">返回全部社区作品</a>
      </div>
    </section>`;
  } else if (items.length === 0) {
    cardsHtml = `<section class="pm-empty">
      <h2>${query.mine ? "还没有发布的作品" : "没有找到符合条件的作品"}</h2>
      <p>${
        query.mine
          ? "在 PressMake 桌面端一键发布你的第一个 2D / 3D 网页游戏，即可在此浏览与分享。"
          : "试试切换时间范围、作品类型或清空搜索关键词。"
      }</p>
      <div class="pm-empty-actions">
        <a class="pm-btn" href="/">查看全部社区作品</a>
      </div>
    </section>`;
  } else {
    cardsHtml = `<div class="pm-grid">${items
      .map((item) => {
        const playHref =
          item.projectSlug && !query.mine
            ? CLOUD_API_ROUTES.portalProject(item.projectSlug)
            : CLOUD_API_ROUTES.portalPlay(item.releaseId);
        const engineLabel = item.engineId === "three-3d" ? "3D" : "2D";
        const dimLabel =
          item.revisionNumber !== undefined ? `v${item.revisionNumber} · ${engineLabel}` : engineLabel;
        const coverHtml =
          item.coverUrl && isAllowedDesktopCloudCoverUrl(item.coverUrl, origins)
            ? `<img src="${escapeHtmlText(item.coverUrl)}" alt="${escapeHtmlText(item.title)}" loading="lazy" />`
            : `<div class="pm-art-fallback"><span class="pm-art-fallback-title">${escapeHtmlText(item.title)}</span><span class="pm-art-fallback-dim">${engineLabel}</span></div>`;
        const avatarUrl = item.authorAvatarUrl ?? item.author.avatarUrl;
        const viewCount = item.viewCount ?? 0;
        const likeCount = item.likeCount ?? 0;
        const liked = item.viewerHasLiked === true;
        const descId = `pm-desc-${item.releaseId}`;
        const hoverDescHtml = item.description
          ? `<div class="pm-hover-desc" id="${escapeHtmlText(descId)}">${escapeHtmlText(item.description)}</div>`
          : "";
        const cardSubHtml =
          item.remixedFromAuthorHandle || item.allowRemix === true
            ? `<div class="pm-card-sub">
                 ${item.remixedFromAuthorHandle ? `<span class="pm-card-remix-src">改编自 @${escapeHtmlText(item.remixedFromAuthorHandle)}</span>` : "<span></span>"}
                 ${item.allowRemix === true ? `<span class="pm-card-remixable"><span class="pm-remix-dot" aria-hidden="true"></span><span>可改编</span></span>` : ""}
               </div>`
            : "";
        return `<article class="pm-game-item" data-release-id="${escapeHtmlText(item.releaseId)}">
  <a class="pm-art-frame" href="${escapeHtmlText(playHref)}"${item.description ? ` aria-describedby="${escapeHtmlText(descId)}"` : ""}>
    ${coverHtml}
    <div class="pm-art-hover">
      ${hoverDescHtml}
      <div class="pm-hover-foot">
        <span class="pm-play-glass">${PLAY_TRIANGLE_SVG}<span>试玩</span></span>
        <span class="pm-hover-engine">${engineLabel}</span>
      </div>
    </div>
  </a>
  <div class="pm-meta-block">
    <div class="pm-meta-row-1">
      <h2 class="pm-g-title" title="${escapeHtmlText(item.title)}"><a href="${escapeHtmlText(playHref)}">${escapeHtmlText(item.title)}</a></h2>
      <span class="pm-g-dim pm-tabular">${escapeHtmlText(dimLabel)}</span>
    </div>
    <div class="pm-meta-row-2">
      <span class="pm-author-cell" title="${escapeHtmlText(item.author.displayName)} (@${escapeHtmlText(item.author.handle)})">
        ${renderMiniAvatarHtml({
          displayName: item.author.displayName,
          handle: item.author.handle,
          ...(avatarUrl !== undefined ? { avatarUrl } : {}),
          ...(origins !== undefined ? { origins } : {}),
        })}
        <span class="pm-author-name">${escapeHtmlText(item.author.displayName)}</span>
      </span>
      <span class="pm-stats-cell">
        <span class="pm-view-stat" title="浏览量">${EYE_ICON_SVG}<span class="pm-view-count">${viewCount}</span></span>
        ${renderLikeButtonHtml({ releaseId: item.releaseId, likeCount, liked })}
      </span>
    </div>
    ${cardSubHtml}
  </div>
</article>`;
      })
      .join("")}</div>`;
  }

  const nextPageHtml = nextCursor
    ? `<div class="pm-load-more">
         <a class="pm-btn" href="${escapeHtmlText(buildFilterHref({ cursor: nextCursor }))}">加载更多</a>
       </div>`
    : "";

  const bodyHtml = `
    <section class="pm-gallery-stage" data-feed-source="${escapeHtmlText(source)}">
      <div class="pm-filter-strip">
        <div class="pm-filter-left">
          <nav class="pm-sort-nav" role="tablist" aria-label="排序方式">
            <a class="pm-sort-tab${activeSort === "latest" ? " is-active" : ""}" role="tab" aria-selected="${activeSort === "latest" ? "true" : "false"}" href="${escapeHtmlText(buildFilterHref({ sort: "latest", cursor: undefined }))}">最新</a>
            <a class="pm-sort-tab${activeSort === "views" ? " is-active" : ""}" role="tab" aria-selected="${activeSort === "views" ? "true" : "false"}" href="${escapeHtmlText(buildFilterHref({ sort: "views", cursor: undefined }))}">最多浏览</a>
            <a class="pm-sort-tab${activeSort === "likes" ? " is-active" : ""}" role="tab" aria-selected="${activeSort === "likes" ? "true" : "false"}" href="${escapeHtmlText(buildFilterHref({ sort: "likes", cursor: undefined }))}">最多点赞</a>
          </nav>

          <span class="pm-v-div" aria-hidden="true"></span>

          <div class="pm-ghost-controls">
            <div class="pm-popover-wrap">
              <button class="pm-ghost-btn${activeRange !== "all" ? " is-filtered" : ""}" type="button" data-popover-toggle="pm-range-menu" aria-haspopup="menu" aria-expanded="false" aria-controls="pm-range-menu">
                <span>${rangeLabel}</span>${CHEVRON_DOWN_SVG}
              </button>
              <div class="pm-popover pm-popover-left" id="pm-range-menu" role="menu" hidden>
                <a class="pm-pop-item${activeRange === "all" ? " is-active" : ""}" role="menuitem" href="${escapeHtmlText(buildFilterHref({ range: "all", cursor: undefined }))}"><span>全部时间</span>${activeRange === "all" ? '<span class="pm-pop-check" aria-hidden="true">✓</span>' : ""}</a>
                <a class="pm-pop-item${activeRange === "week" ? " is-active" : ""}" role="menuitem" href="${escapeHtmlText(buildFilterHref({ range: "week", cursor: undefined }))}"><span>本周</span>${activeRange === "week" ? '<span class="pm-pop-check" aria-hidden="true">✓</span>' : ""}</a>
                <a class="pm-pop-item${activeRange === "month" ? " is-active" : ""}" role="menuitem" href="${escapeHtmlText(buildFilterHref({ range: "month", cursor: undefined }))}"><span>本月</span>${activeRange === "month" ? '<span class="pm-pop-check" aria-hidden="true">✓</span>' : ""}</a>
              </div>
            </div>

            <div class="pm-popover-wrap">
              <button class="pm-ghost-btn${activeEngine ? " is-filtered" : ""}" type="button" data-popover-toggle="pm-engine-menu" aria-haspopup="menu" aria-expanded="false" aria-controls="pm-engine-menu">
                <span>${engineFilterLabel}</span>${CHEVRON_DOWN_SVG}
              </button>
              <div class="pm-popover pm-popover-left" id="pm-engine-menu" role="menu" hidden>
                <a class="pm-pop-item${!activeEngine ? " is-active" : ""}" role="menuitem" href="${escapeHtmlText(buildFilterHref({ engine: "", cursor: undefined }))}"><span>全部类型</span>${!activeEngine ? '<span class="pm-pop-check" aria-hidden="true">✓</span>' : ""}</a>
                <a class="pm-pop-item${activeEngine === "three-3d" ? " is-active" : ""}" role="menuitem" href="${escapeHtmlText(buildFilterHref({ engine: "three-3d", cursor: undefined }))}"><span>仅看 3D</span>${activeEngine === "three-3d" ? '<span class="pm-pop-check" aria-hidden="true">✓</span>' : ""}</a>
                <a class="pm-pop-item${activeEngine === "phaser-2d" ? " is-active" : ""}" role="menuitem" href="${escapeHtmlText(buildFilterHref({ engine: "phaser-2d", cursor: undefined }))}"><span>仅看 2D</span>${activeEngine === "phaser-2d" ? '<span class="pm-pop-check" aria-hidden="true">✓</span>' : ""}</a>
              </div>
            </div>

            ${query.mine ? `<a class="pm-ghost-chip" href="${escapeHtmlText(buildFilterHref({ mine: "", cursor: undefined }))}"><span>仅看我的发布</span><span aria-hidden="true">×</span></a>` : ""}
            ${query.tag ? `<a class="pm-ghost-chip" href="${escapeHtmlText(buildFilterHref({ tag: "", cursor: undefined }))}"><span>#${escapeHtmlText(query.tag)}</span><span aria-hidden="true">×</span></a>` : ""}
          </div>
        </div>

        <form class="pm-search-box" method="get" action="/" role="search" data-gallery-filter-form="true">
          ${activeSort !== "latest" ? `<input type="hidden" name="sort" value="${escapeHtmlText(activeSort)}" />` : ""}
          ${activeRange !== "all" ? `<input type="hidden" name="range" value="${escapeHtmlText(activeRange)}" />` : ""}
          ${activeEngine ? `<input type="hidden" name="engine" value="${escapeHtmlText(activeEngine)}" />` : ""}
          ${query.tag ? `<input type="hidden" name="tag" value="${escapeHtmlText(query.tag)}" />` : ""}
          ${query.mine ? '<input type="hidden" name="mine" value="1" />' : ""}
          ${SEARCH_ICON_SVG}
          <input class="pm-search-input" type="search" name="q" placeholder="搜索作品或创作者" aria-label="搜索作品或创作者" value="${escapeHtmlText(query.q ?? "")}" />
          ${
            query.q
              ? `<a class="pm-search-clear" href="${escapeHtmlText(buildFilterHref({ q: "", cursor: undefined }))}" aria-label="清除搜索">×</a>`
              : '<span class="pm-kbd" aria-hidden="true">⌘K</span>'
          }
        </form>
      </div>

      ${cardsHtml}
      ${nextPageHtml}
    </section>
  `;

  return renderLayout({
    title: query.mine ? "我的发布 — PressMake" : "PressMake — 社区画廊",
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
  readonly project?: CloudStableProjectPointer;
  readonly canonicalUrl?: string;
  readonly iframe: GameIframeAttributes;
  readonly noindex: boolean;
  readonly turnstileSiteKey?: string;
  readonly viewer?: CloudUserProfile | null;
  readonly origins?: NormalizedCloudOriginConfig;
  readonly githubAvailable?: boolean;
}): string {
  const { release, project, canonicalUrl, iframe, noindex, turnstileSiteKey, viewer, origins, githubAvailable } = params;
  const reportEndpoint = CLOUD_API_ROUTES.releaseReport(release.releaseId);
  const viewCount = release.viewCount ?? 0;
  const likeCount = release.likeCount ?? 0;
  const liked = release.viewerHasLiked === true;
  const avatarUrl = release.authorAvatarUrl ?? release.author.avatarUrl;
  const engineLabel = release.engineId === "three-3d" ? "3D" : "2D";
  const visibilityNote = release.visibility === "unlisted" ? " · 私密链接" : "";
  const revisionBadgeHtml =
    release.revisionNumber !== undefined
      ? `<span class="pm-rev-pill" data-release-revision="v${release.revisionNumber}">v${release.revisionNumber}</span>`
      : "";
  const remixBadgeHtml =
    release.allowRemix === true
      ? `<span class="pm-remix-pill" data-allow-remix="true"><span class="pm-remix-dot" aria-hidden="true"></span><span>可改编 · Remix</span></span>`
      : "";
  const attributionHtml =
    release.remixedFromReleaseId && release.remixedFromAuthorHandle && release.remixedFromTitle
      ? `<a class="pm-attribution-bar" data-remix-attribution="true" href="${escapeHtmlText(CLOUD_API_ROUTES.portalPlay(release.remixedFromReleaseId))}"><span class="pm-attribution-text">改编自 @${escapeHtmlText(release.remixedFromAuthorHandle)} · ${escapeHtmlText(release.remixedFromTitle)}</span></a>`
      : "";
  const stableShareUrl = project?.projectUrl ?? release.projectUrl;
  const stableSlug = project?.slug ?? release.projectSlug;
  const primaryCopyUrl = stableShareUrl ?? release.playUrl;
  const primaryCopyKind = stableShareUrl ? "project" : "version";
  const primaryCopyLabel = stableShareUrl ? "复制稳定链接" : "复制链接";

  const openGraphHtml = renderPortalOpenGraphHtml({
    status: release.status,
    visibility: release.visibility,
    releaseId: release.releaseId,
    title: release.title,
    description: release.description,
    authorDisplayName: release.author.displayName,
    canonicalUrl: canonicalUrl ?? primaryCopyUrl,
    ...(stableSlug !== undefined ? { projectSlug: stableSlug } : {}),
    ...(release.coverUrl !== undefined ? { coverUrl: release.coverUrl } : {}),
    ...(release.coverWidth !== undefined ? { coverWidth: release.coverWidth } : {}),
    ...(release.coverHeight !== undefined ? { coverHeight: release.coverHeight } : {}),
    siteName: "PressMake",
    ...(origins !== undefined ? { config: origins } : {}),
  });

  const tagsHtml = release.tags
    .map((t) => `<a class="pm-quiet-tag" href="/?tag=${encodeURIComponent(t)}">#${escapeHtmlText(t)}</a>`)
    .join("");

  const turnstileBlock = turnstileSiteKey
    ? `<div data-report-turnstile data-sitekey="${escapeHtmlText(turnstileSiteKey)}"></div>`
    : `<label class="pm-field"><span>Verification token</span>
         <input class="pm-input" name="turnstileToken" placeholder="Turnstile token" required />
       </label>`;

  const reasonOptions = CLOUD_REPORT_REASONS.map(
    (code) => `<option value="${escapeHtmlText(code)}">${escapeHtmlText(REPORT_REASON_LABELS[code])}</option>`,
  ).join("");

  const renderCinemaHeader = (authControlHtml: string) => `<header class="pm-nav pm-play-nav">
    <div class="pm-wrap pm-play-nav-in">
      <div class="pm-play-left">
        <a class="pm-back-link" href="/" aria-label="返回社区">${BACK_ARROW_SVG}<span class="pm-back-label">社区</span></a>
        <span class="pm-v-div" aria-hidden="true"></span>
        <div class="pm-play-heading">
          <h1 class="pm-play-title" title="${escapeHtmlText(release.title)}">${escapeHtmlText(release.title)}</h1>
          ${revisionBadgeHtml}
          <span class="pm-play-by">by ${escapeHtmlText(release.author.displayName)} · ${engineLabel}${visibilityNote}</span>
        </div>
      </div>
      <div class="pm-play-actions">
        <span class="pm-play-stat" title="浏览量">${EYE_ICON_SVG}<span data-play-view-count="true">${viewCount}</span></span>
        ${renderLikeButtonHtml({ releaseId: release.releaseId, likeCount, liked, extraClass: "pm-play-act" })}
        <button class="pm-play-act" type="button" data-copy-text="${escapeHtmlText(primaryCopyUrl)}" data-copy-kind="${primaryCopyKind}"${stableShareUrl ? ' data-copy-project-url="true"' : ""}>${LINK_ICON_SVG}<span data-copy-label="true">${primaryCopyLabel}</span></button>
        <button class="pm-play-act" type="button" data-fullscreen-target="pm-game-iframe" aria-pressed="false">${FULLSCREEN_ICON_SVG}<span data-fullscreen-label="true">全屏</span></button>
        <button class="pm-play-act pm-play-report" type="button" data-open-report="true">举报</button>
      </div>
      ${authControlHtml ? `<div class="pm-play-auth">${authControlHtml}</div>` : ""}
    </div>
  </header>`;

  const stableLinksMetaHtml =
    stableSlug && stableShareUrl
      ? `<div class="pm-cinema-links">
           <a class="pm-stable-slug-link" href="${escapeHtmlText(CLOUD_API_ROUTES.portalProject(stableSlug))}">/p/${escapeHtmlText(stableSlug)}</a>
           <button class="pm-inline-copy" type="button" data-copy-text="${escapeHtmlText(release.playUrl)}" data-copy-kind="version">${LINK_ICON_SVG}<span data-copy-label="true">复制此版本链接</span></button>
         </div>`
      : "";

  const projectTotalsHtml =
    release.projectTotalViewCount !== undefined && release.projectTotalLikeCount !== undefined
      ? `<span class="pm-cinema-release-id" data-project-totals="true">项目累计 ${release.projectTotalViewCount} 浏览 · ${release.projectTotalLikeCount} 赞</span>`
      : "";

  const bodyHtml = `
    <div class="pm-play-main">
      <section class="pm-cinema-stage" id="pm-play-stage" data-play-release-id="${escapeHtmlText(release.releaseId)}" data-fullscreen-state="idle">
        <div class="pm-stage-fs-bar" data-expanded-bar="true" hidden>
          <span class="pm-stage-fs-title">${escapeHtmlText(release.title)}</span>
          <button class="pm-stage-fs-exit" type="button" data-exit-expanded="true" aria-label="退出全屏">${EXIT_FULLSCREEN_ICON_SVG}<span>退出全屏</span></button>
        </div>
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
      </section>

      <section class="pm-cinema-meta">
        <div class="pm-cinema-meta-left">
          <div class="pm-cinema-creator">
            ${renderMiniAvatarHtml({
              displayName: release.author.displayName,
              handle: release.author.handle,
              ...(avatarUrl !== undefined ? { avatarUrl } : {}),
              ...(origins !== undefined ? { origins } : {}),
            })}
            <span><strong>${escapeHtmlText(release.author.displayName)}</strong> (@${escapeHtmlText(release.author.handle)})</span>
            ${revisionBadgeHtml}
            ${remixBadgeHtml}
          </div>
          ${attributionHtml}
          ${release.description ? `<p class="pm-cinema-desc">${escapeHtmlText(release.description)}</p>` : ""}
        </div>
        <div class="pm-cinema-meta-right">
          ${tagsHtml ? `<div class="pm-quiet-tags">${tagsHtml}</div>` : ""}
          ${stableLinksMetaHtml}
          ${projectTotalsHtml}
          <span class="pm-cinema-release-id">隔离沙箱 · <code>${escapeHtmlText(release.releaseId)}</code></span>
        </div>
      </section>
    </div>

    <div class="pm-modal-backdrop" id="pm-report-modal" hidden>
      <div class="pm-modal" role="dialog" aria-modal="true" aria-labelledby="pm-report-heading">
        <div class="pm-modal-head">
          <h2 id="pm-report-heading">举报作品</h2>
          <button class="pm-icon-close" type="button" data-close-report="true" aria-label="关闭">✕</button>
        </div>
        <p class="pm-modal-note">Reports work on both public and unlisted links. High-severity or repeated reports trigger automatic hiding pending review.</p>
        <form id="pm-report-form" class="pm-form-stack" data-endpoint="${escapeHtmlText(reportEndpoint)}">
          <label class="pm-field"><span>Reason</span>
            <span class="pm-select-wrap">
              <select class="pm-select" name="reason">${reasonOptions}</select>
              <span class="pm-select-chev" aria-hidden="true">${CHEVRON_DOWN_SVG}</span>
            </span>
          </label>
          <label class="pm-field"><span>Details (optional)</span>
            <textarea class="pm-textarea" name="details" rows="3" maxlength="1000" placeholder="Describe what happened..."></textarea>
          </label>
          ${turnstileBlock}
          <div id="pm-report-status" class="pm-status" role="status" hidden></div>
          <button class="pm-btn danger" type="submit">提交举报</button>
        </form>
      </div>
    </div>
  `;

  return renderLayout({
    title: `${release.title} — PressMake`,
    noindex,
    headMetaHtml: openGraphHtml,
    viewer: viewer ?? null,
    ...(origins !== undefined ? { origins } : {}),
    ...(githubAvailable !== undefined ? { githubAvailable } : {}),
    activeNav: "play",
    loginReturnTo: stableSlug
      ? CLOUD_API_ROUTES.portalProject(stableSlug)
      : CLOUD_API_ROUTES.portalPlay(release.releaseId),
    renderHeader: renderCinemaHeader,
    mainClass: "pm-wrap pm-play-page-main",
    bodyClass: "pm-page-play",
    viewportFitCover: true,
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
      <h1>${escapeHtmlText(heading)}</h1>
      <p>${escapeHtmlText(copy)}</p>
      ${params.releaseId ? `<p style="font-size:12px;color:var(--c-text-3)">Release: <code>${escapeHtmlText(params.releaseId)}</code></p>` : ""}
      <div><a class="pm-btn primary" href="/">返回社区画廊</a></div>
    </section>
  `;

  return renderLayout({
    title: `${heading} — PressMake`,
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
      title: "Invalid Desktop Sign-In Request — PressMake",
      noindex: true,
      activeNav: "other",
      bodyHtml: `<section class="pm-auth-card">
        <h1>Invalid Desktop Sign-In Link</h1>
        <p>${escapeHtmlText(params.errorMessage || "Please start sign-in again from PressMake Desktop.")}</p>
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
    : `<label class="pm-field"><span>Verification token</span>
         <input class="pm-input" name="turnstileToken" placeholder="Turnstile token" required />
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
      <h1>Sign in to PressMake Desktop</h1>
      <p>
        ${
          params.callbackPort !== undefined
            ? "After signing in, your browser will return automatically to PressMake Desktop (or you can copy the one-time authorization code)."
            : "After signing in, copy the one-time authorization code back into PressMake Desktop."
        }
      </p>

      ${
        params.githubAvailable
          ? `<a class="pm-btn primary" href="${escapeHtmlText(githubHref)}">${GITHUB_ICON_SVG}<span>Continue with GitHub</span></a>`
          : ""
      }

      ${params.githubAvailable && params.emailAvailable ? '<div class="pm-divider">or sign in with email code</div>' : ""}

      ${
        params.emailAvailable
          ? `<form id="pm-otp-request-form" class="pm-form-stack">
               <label class="pm-field"><span>Email address</span>
                 <input class="pm-input" type="email" name="email" placeholder="you@example.com" required />
               </label>
               ${turnstileBlock}
               <button class="pm-btn" type="submit">Send 6-Digit Code</button>
             </form>
             <form id="pm-otp-verify-form" class="pm-form-stack" hidden>
               <label class="pm-field"><span>6-digit verification code</span>
                 <input class="pm-input" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" name="code" placeholder="123456" required />
               </label>
               <button class="pm-btn primary" type="submit">Verify &amp; Continue</button>
             </form>`
          : ""
      }

      <div id="pm-auth-status" class="pm-status" hidden></div>

      <div id="pm-manual-code-panel" hidden>
        <p style="margin:0 0 6px;font-size:12.5px">One-time desktop authorization code (valid 2 minutes):</p>
        <div class="pm-code-box" id="pm-desktop-code-value"></div>
        <button class="pm-btn" type="button" style="margin-top:10px" data-copy-target="pm-desktop-code-value">Copy Code</button>
      </div>
    </section>
  `;

  return renderLayout({
    title: "Sign in to PressMake Desktop — PressMake",
    noindex: true,
    includeTurnstileScript: Boolean(params.turnstileSiteKey && params.emailAvailable),
    activeNav: "other",
    bodyHtml,
  });
}
