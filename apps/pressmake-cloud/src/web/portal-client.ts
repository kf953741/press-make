/**
 * External browser script served at `/assets/portal-client.js`.
 * Keeping all interactive JS in a same-origin external file lets the Portal keep a strict
 * `script-src 'self'` CSP with zero `'unsafe-inline'` scripts.
 */

export const PORTAL_CLIENT_JS = `(function () {
  "use strict";

  function qs(sel, root) {
    return (root || document).querySelector(sel);
  }

  function qsa(sel, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(sel));
  }

  function showStatus(el, msg, isError) {
    if (!el) return;
    el.textContent = msg;
    el.dataset.state = isError ? "error" : "ok";
    el.hidden = false;
  }

  var toastTimer = null;
  function showToast(msg, isError) {
    var toast = document.getElementById("pm-toast");
    if (!toast) return;
    toast.textContent = msg;
    toast.dataset.state = isError ? "error" : "ok";
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toast.hidden = true;
    }, 3200);
  }

  // 1. Copy buttons (play links & manual one-time desktop auth codes)
  document.addEventListener("click", function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest("[data-copy-target],[data-copy-text]") : null;
    if (!btn) return;
    var text = btn.getAttribute("data-copy-text");
    if (!text) {
      var targetId = btn.getAttribute("data-copy-target");
      var target = targetId ? document.getElementById(targetId) : null;
      text = target ? (target.textContent || "").trim() : "";
    }
    if (!text || !navigator.clipboard) return;
    var labelEl = qs("[data-copy-label]", btn) || btn;
    var original = labelEl.textContent;
    var copyKind = btn.getAttribute("data-copy-kind");
    var toastMsg = copyKind === "project" ? "已复制稳定链接" : copyKind === "version" ? "已复制版本链接" : "已复制链接";
    navigator.clipboard.writeText(text).then(function () {
      labelEl.textContent = "已复制 \\u2713";
      showToast(toastMsg, false);
      setTimeout(function () { labelEl.textContent = original; }, 1600);
    }).catch(function () {});
  });

  // 2. Apple frosted-glass popovers (account menu, login popover, ghost filter dropdowns)
  function closeAllPopovers(exceptId, restoreFocus) {
    qsa("[data-popover-toggle]").forEach(function (trigger) {
      var id = trigger.getAttribute("data-popover-toggle");
      if (!id || id === exceptId) return;
      var panel = document.getElementById(id);
      var focusTrigger = restoreFocus && panel && panel.contains(document.activeElement);
      if (panel) {
        panel.hidden = true;
        panel.style.transform = "";
      }
      trigger.setAttribute("aria-expanded", "false");
      if (focusTrigger) trigger.focus();
    });
  }

  function clampPopoverToViewport(panel) {
    if (!panel || panel.hidden) return;
    panel.style.transform = "";
    var rect = panel.getBoundingClientRect();
    var pad = 12;
    var shiftX = 0;
    if (rect.right > window.innerWidth - pad) {
      shiftX = (window.innerWidth - pad) - rect.right;
    } else if (rect.left < pad) {
      shiftX = pad - rect.left;
    }
    if (shiftX !== 0) {
      panel.style.transform = "translateX(" + Math.round(shiftX) + "px)";
    }
  }

  document.addEventListener("click", function (ev) {
    var trigger = ev.target && ev.target.closest ? ev.target.closest("[data-popover-toggle]") : null;
    if (trigger) {
      ev.preventDefault();
      ev.stopPropagation();
      var targetId = trigger.getAttribute("data-popover-toggle");
      var panel = targetId ? document.getElementById(targetId) : null;
      if (!panel) return;
      var willOpen = panel.hidden;
      closeAllPopovers(willOpen ? targetId : null);
      panel.hidden = !willOpen;
      trigger.setAttribute("aria-expanded", willOpen ? "true" : "false");
      if (willOpen) {
        clampPopoverToViewport(panel);
      } else {
        panel.style.transform = "";
      }
      return;
    }

    var insidePopover = ev.target && ev.target.closest ? ev.target.closest(".pm-popover") : null;
    if (!insidePopover) {
      closeAllPopovers(null);
    }
  });

  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape") {
      closeAllPopovers(null, true);
      var activeSearch = document.activeElement;
      if (activeSearch && activeSearch.classList && activeSearch.classList.contains("pm-search-input")) {
        activeSearch.blur();
      }
      return;
    }
    if ((ev.metaKey || ev.ctrlKey) && ev.key && ev.key.toLowerCase() === "k") {
      var searchInput = qs(".pm-search-input");
      if (searchInput) {
        ev.preventDefault();
        searchInput.focus();
        searchInput.select();
      }
    }
  });

  // 3. Auto-submit select elements if present
  qsa("[data-auto-submit='true']").forEach(function (selectEl) {
    selectEl.addEventListener("change", function () {
      var form = selectEl.form || (selectEl.closest ? selectEl.closest("form") : null);
      if (form && form.submit) form.submit();
    });
  });

  // 4. Logout button
  document.addEventListener("click", function (ev) {
    var logoutBtn = ev.target && ev.target.closest ? ev.target.closest("[data-logout-btn]") : null;
    if (!logoutBtn || logoutBtn.disabled) return;
    logoutBtn.disabled = true;
    fetch("/api/v1/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" }
    })
      .then(function (res) {
        if (!res.ok) throw new Error("Logout failed");
        window.location.assign("/");
      })
      .catch(function () {
        logoutBtn.disabled = false;
        showToast("退出登录失败，请稍后重试。", true);
      });
  });

  // 5. One-click Like / Unlike toggle on gallery cards & /g/{releaseId}
  var pendingLikes = new Set();
  function applyLikeState(releaseId, liked, count) {
    qsa("[data-like-release-id]").forEach(function (btn) {
      if (btn.getAttribute("data-like-release-id") !== releaseId) return;
      btn.setAttribute("data-liked", liked ? "true" : "false");
      btn.setAttribute("data-like-count", String(count));
      btn.setAttribute("aria-pressed", liked ? "true" : "false");
      if (liked) {
        btn.classList.add("is-liked");
      } else {
        btn.classList.remove("is-liked");
      }
      var iconEl = qs(".pm-like-icon", btn);
      var countEl = qs(".pm-like-count", btn);
      if (iconEl && !qs("svg", iconEl)) {
        iconEl.textContent = liked ? "\\u2665" : "\\u2661";
      }
      if (countEl) countEl.textContent = String(count);
    });
  }

  document.addEventListener("click", function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest("[data-like-release-id]") : null;
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    var releaseId = btn.getAttribute("data-like-release-id");
    if (!releaseId || pendingLikes.has(releaseId)) return;
    var currentlyLiked = btn.getAttribute("data-liked") === "true";
    var method = currentlyLiked ? "DELETE" : "POST";

    pendingLikes.add(releaseId);
    btn.setAttribute("data-pending", "true");
    fetch("/api/v1/releases/" + encodeURIComponent(releaseId) + "/like", {
      method: method,
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: "{}"
    })
      .then(function (r) {
        if (r.status === 401) {
          showToast("请先登录 PressMake 后再点赞。", true);
          return null;
        }
        return r.json();
      })
      .then(function (body) {
        if (!body) return;
        if (body.ok && body.data) {
          applyLikeState(releaseId, Boolean(body.data.liked), Number(body.data.likeCount) || 0);
        } else {
          var errMsg = (body.error && body.error.message) || "点赞操作失败，请稍后重试。";
          showToast(errMsg, true);
        }
      })
      .catch(function () {
        showToast("网络异常，点赞失败。", true);
      })
      .finally(function () {
        pendingLikes.delete(releaseId);
        btn.removeAttribute("data-pending");
      });
  });

  // 6. Automatic deduplicated view recording on /g/{releaseId}
  var playShell = qs("[data-play-release-id]");
  if (playShell) {
    var playReleaseId = playShell.getAttribute("data-play-release-id");
    if (playReleaseId) {
      var nonce = "";
      try {
        nonce = window.sessionStorage.getItem("pm_view_nonce") || "";
        if (!nonce) {
          nonce = "web_" + Math.random().toString(36).slice(2, 12) + "_" + Date.now().toString(36);
          window.sessionStorage.setItem("pm_view_nonce", nonce);
        }
      } catch (_e) {
        nonce = "";
      }
      var viewPayload = { source: "portal" };
      if (nonce && nonce.length >= 8) {
        viewPayload.sessionNonce = nonce.slice(0, 64);
      }
      fetch("/api/v1/releases/" + encodeURIComponent(playReleaseId) + "/view", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(viewPayload)
      })
        .then(function (r) { return r.json(); })
        .then(function (res) {
          if (res && res.ok && res.data && typeof res.data.viewCount === "number") {
            var counterEl = qs("[data-play-view-count]");
            if (counterEl) counterEl.textContent = String(res.data.viewCount);
          }
        })
        .catch(function () {});
    }
  }

  // 7. Fullscreen toggle with same-iframe in-page expanded fallback on /g/{releaseId} & /p/{slug}
  var fsBtn = qs("[data-fullscreen-target]");
  var playStage = document.getElementById("pm-play-stage") || playShell;
  var fsExitBar = qs("[data-expanded-bar]");
  var fsExitBtn = qs("[data-exit-expanded]");
  var fsTargetId = fsBtn ? fsBtn.getAttribute("data-fullscreen-target") : "pm-game-iframe";
  var fsTargetEl = fsTargetId ? document.getElementById(fsTargetId) : null;
  var isExpandedFs = false;
  var savedScrollX = 0;
  var savedScrollY = 0;
  var savedFocusEl = null;
  var webkitFsFallbackTimer = null;
  var expandedBackground = playStage ? qsa(".pm-play-nav, .pm-cinema-meta") : [];

  if (fsTargetEl && playStage) {
    var iframeLoadCount = 0;
    playStage.setAttribute("data-iframe-load-count", "0");
    if (typeof fsTargetEl.addEventListener === "function") {
      fsTargetEl.addEventListener("load", function () {
        iframeLoadCount += 1;
        playStage.setAttribute("data-iframe-load-count", String(iframeLoadCount));
        playStage.setAttribute("data-iframe-loaded", "true");
        if (window.performance && typeof window.performance.mark === "function") {
          try { window.performance.mark("pm:portal:iframe_load"); } catch (_e) {}
        }
      });
    }
  }

  function getNativeFullscreenEl() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  function setFullscreenState(mode) {
    if (playStage && typeof playStage.setAttribute === "function") {
      playStage.setAttribute("data-fullscreen-state", mode);
    }
    if (fsBtn && typeof fsBtn.setAttribute === "function") {
      var active = mode !== "idle";
      fsBtn.setAttribute("aria-pressed", active ? "true" : "false");
      fsBtn.setAttribute("data-fullscreen-state", mode);
      var label = typeof fsBtn.querySelector === "function" ? qs("[data-fullscreen-label]", fsBtn) : null;
      if (label) {
        label.textContent = active ? "退出全屏" : "全屏";
      }
    }
  }

  function setScrollLocked(locked) {
    var root = document.documentElement;
    var body = document.body;
    if (root && root.classList) {
      if (locked) root.classList.add("pm-fs-open");
      else root.classList.remove("pm-fs-open");
    }
    if (body && body.classList) {
      if (locked) body.classList.add("pm-fs-open");
      else body.classList.remove("pm-fs-open");
    }
  }

  function setExpandedBackgroundInert(isInert) {
    expandedBackground.forEach(function (el) {
      el.inert = isInert;
    });
  }

  function clearWebkitFsTimer() {
    if (webkitFsFallbackTimer) {
      clearTimeout(webkitFsFallbackTimer);
      webkitFsFallbackTimer = null;
    }
  }

  function focusSafely(target, preventScroll) {
    if (!target || typeof target.focus !== "function") return;
    if (preventScroll) {
      try {
        target.focus({ preventScroll: true });
        return;
      } catch (_e) {}
    }
    try { target.focus(); } catch (_e2) {}
  }

  function enterExpandedFullscreen() {
    clearWebkitFsTimer();
    if (!playStage || isExpandedFs) return;
    closeAllPopovers(null);
    savedScrollX = typeof window.scrollX === "number" ? window.scrollX : 0;
    savedScrollY = typeof window.scrollY === "number" ? window.scrollY : 0;
    savedFocusEl = document.activeElement && document.activeElement !== document.body
      ? document.activeElement
      : fsBtn;
    isExpandedFs = true;
    setScrollLocked(true);
    setExpandedBackgroundInert(true);
    if (playStage.classList) playStage.classList.add("is-expanded");
    if (fsExitBar) fsExitBar.hidden = false;
    setFullscreenState("expanded");
    focusSafely(fsExitBtn, false);
  }

  function exitExpandedFullscreen(restoreFocus) {
    clearWebkitFsTimer();
    if (!playStage || !isExpandedFs) return;
    isExpandedFs = false;
    if (playStage.classList) playStage.classList.remove("is-expanded");
    if (fsExitBar) fsExitBar.hidden = true;
    setScrollLocked(false);
    setExpandedBackgroundInert(false);
    setFullscreenState(getNativeFullscreenEl() ? "native" : "idle");
    if (typeof window.scrollTo === "function") {
      try { window.scrollTo(savedScrollX, savedScrollY); } catch (_e) {}
    }
    var focusTarget = restoreFocus === false ? null : (savedFocusEl || fsBtn);
    savedFocusEl = null;
    focusSafely(focusTarget, true);
  }

  function onNativeFullscreenChange() {
    clearWebkitFsTimer();
    var active = getNativeFullscreenEl();
    if (active) {
      if (isExpandedFs) exitExpandedFullscreen(false);
      setFullscreenState("native");
    } else if (!isExpandedFs) {
      setFullscreenState("idle");
      if (!document.activeElement || document.activeElement === document.body) {
        focusSafely(fsBtn, true);
      }
    }
  }

  if (playStage && fsBtn) {
    document.addEventListener("fullscreenchange", onNativeFullscreenChange);
    document.addEventListener("webkitfullscreenchange", onNativeFullscreenChange);
    document.addEventListener("fullscreenerror", function () {
      if (!getNativeFullscreenEl() && !isExpandedFs) enterExpandedFullscreen();
    });
    document.addEventListener("webkitfullscreenerror", function () {
      if (!getNativeFullscreenEl() && !isExpandedFs) enterExpandedFullscreen();
    });

    if (fsExitBtn) {
      fsExitBtn.addEventListener("click", function () {
        exitExpandedFullscreen(true);
      });
    }

    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && isExpandedFs && (!reportModal || reportModal.hidden)) {
        ev.preventDefault();
        exitExpandedFullscreen(true);
      }
    });

    fsBtn.addEventListener("click", function () {
      if (isExpandedFs) {
        exitExpandedFullscreen(true);
        return;
      }
      if (getNativeFullscreenEl()) {
        var exitNative = document.exitFullscreen || document.webkitExitFullscreen;
        if (typeof exitNative === "function") {
          try {
            var exitRes = exitNative.call(document);
            if (exitRes && typeof exitRes.catch === "function") exitRes.catch(function () {});
          } catch (_e) {}
        }
        return;
      }
      var id = fsBtn.getAttribute("data-fullscreen-target");
      var el = id ? document.getElementById(id) : fsTargetEl;
      if (!el) {
        enterExpandedFullscreen();
        return;
      }
      var stdDisabled = document.fullscreenEnabled === false;
      var wkDisabled = document.webkitFullscreenEnabled === false;
      if (typeof el.requestFullscreen === "function" && !stdDisabled) {
        try {
          var req = el.requestFullscreen();
          if (req && typeof req.then === "function") {
            req.then(
              function () {
                if (getNativeFullscreenEl()) setFullscreenState("native");
                else enterExpandedFullscreen();
              },
              function () {
                enterExpandedFullscreen();
              }
            );
            return;
          }
          if (getNativeFullscreenEl()) {
            setFullscreenState("native");
            return;
          }
        } catch (_err) {
          enterExpandedFullscreen();
          return;
        }
      }
      if (typeof el.webkitRequestFullscreen === "function" && !wkDisabled) {
        try {
          var wkReq = el.webkitRequestFullscreen();
          if (wkReq && typeof wkReq.then === "function") {
            wkReq.then(
              function () {
                if (getNativeFullscreenEl()) setFullscreenState("native");
                else enterExpandedFullscreen();
              },
              function () {
                enterExpandedFullscreen();
              }
            );
            return;
          }
          if (getNativeFullscreenEl()) {
            setFullscreenState("native");
            return;
          }
          clearWebkitFsTimer();
          webkitFsFallbackTimer = setTimeout(function () {
            webkitFsFallbackTimer = null;
            if (!getNativeFullscreenEl() && !isExpandedFs) enterExpandedFullscreen();
          }, 180);
          return;
        } catch (_wkErr) {
          enterExpandedFullscreen();
          return;
        }
      }
      enterExpandedFullscreen();
    });
  }

  // 8. Report modal & submission on /g/{releaseId} (supports auto-open via #report)
  var reportModal = document.getElementById("pm-report-modal");
  var openReportBtn = qs("[data-open-report]");
  var closeReportBtn = qs("[data-close-report]");
  var reportForm = document.getElementById("pm-report-form");
  var reportStatus = document.getElementById("pm-report-status");
  var reportWidget = reportForm ? qs("[data-report-turnstile]", reportForm) : null;
  var reportSubmit = reportForm ? qs("button[type='submit']", reportForm) : null;
  var reportBackground = reportModal ? qsa(".pm-play-nav, .pm-play-main") : [];
  var reportScript = null;
  var reportWidgetId = null;
  var reportPending = false;

  function loadReportTurnstile() {
    if (reportScript) return;
    if (reportStatus) reportStatus.hidden = true;
    var script = document.createElement("script");
    reportScript = script;
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    function onScriptFailure() {
      script.remove();
      reportScript = null;
      showStatus(reportStatus, "Verification could not load. Reopen the report to try again.", true);
    }
    script.addEventListener("error", onScriptFailure);
    script.addEventListener("load", function () {
      if (!window.turnstile) onScriptFailure();
      else if (!reportModal.hidden) mountReportWidget();
    });
    document.head.appendChild(script);
  }

  function mountReportWidget() {
    if (!reportWidget || reportWidgetId !== null) return;
    var turnstile = window.turnstile;
    if (!turnstile) {
      loadReportTurnstile();
      return;
    }
    turnstile.ready(function () {
      if (reportModal.hidden || reportWidgetId !== null) return;
      try {
        reportWidgetId = turnstile.render(reportWidget, {
          sitekey: reportWidget.getAttribute("data-sitekey"),
          size: reportWidget.clientWidth < 300 ? "compact" : "normal"
        }) || null;
      } catch (_err) {
        showStatus(reportStatus, "Verification could not load. Refresh the page and try again.", true);
      }
    });
  }
  function openReportModal() {
    if (!reportModal || !reportModal.hidden) return;
    if (isExpandedFs) exitExpandedFullscreen(false);
    closeAllPopovers(null);
    reportModal.hidden = false;
    reportBackground.forEach(function (el) { el.inert = true; });
    if (closeReportBtn) closeReportBtn.focus();
    mountReportWidget();
  }
  function closeReportModal() {
    if (!reportModal || reportModal.hidden) return;
    reportModal.hidden = true;
    if (reportWidgetId !== null) {
      window.turnstile.remove(reportWidgetId);
      reportWidgetId = null;
    }
    reportBackground.forEach(function (el) { el.inert = false; });
    if (openReportBtn) openReportBtn.focus();
  }
  if (reportModal && openReportBtn) {
    openReportBtn.addEventListener("click", openReportModal);
  }
  if (reportModal && closeReportBtn) {
    closeReportBtn.addEventListener("click", closeReportModal);
  }
  if (reportModal) {
    reportModal.addEventListener("click", function (ev) {
      if (ev.target === reportModal) closeReportModal();
    });
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && !reportModal.hidden) closeReportModal();
    });
    if (window.location.hash === "#report") {
      openReportModal();
    }
    window.addEventListener("hashchange", function () {
      if (window.location.hash === "#report") openReportModal();
    });
  }

  if (reportForm) {
    reportForm.addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (reportPending) return;
      var endpoint = reportForm.getAttribute("data-endpoint");
      var reasonEl = qs("[name='reason']", reportForm);
      var detailsEl = qs("[name='details']", reportForm);
      var tokenEl = qs("[name='cf-turnstile-response']", reportForm) || qs("[name='turnstileToken']", reportForm);
      var token = tokenEl ? String(tokenEl.value || "").trim() : "";
      if (!endpoint) return;
      if (!token) {
        showStatus(reportStatus, "Complete the verification before submitting.", true);
        return;
      }
      var submittedWidgetId = reportWidgetId;
      reportPending = true;
      if (reportSubmit) reportSubmit.disabled = true;
      showStatus(reportStatus, "Submitting report...", false);
      fetch(endpoint, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          reason: reasonEl ? reasonEl.value : "other",
          details: detailsEl ? detailsEl.value : "",
          turnstileToken: token
        })
      })
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (data && data.ok) {
            showStatus(
              reportStatus,
              data.data && data.data.autoHidden
                ? "Report received. This game has been automatically hidden pending review."
                : "Report received. Thank you for helping keep PressMake Cloud safe.",
              false
            );
            reportForm.reset();
          } else {
            showStatus(reportStatus, (data && data.error && data.error.message) || "Failed to submit report.", true);
          }
        })
        .catch(function () {
          showStatus(reportStatus, "Network error while submitting report.", true);
        })
        .finally(function () {
          reportPending = false;
          if (reportSubmit) reportSubmit.disabled = false;
          if (submittedWidgetId !== null && submittedWidgetId === reportWidgetId) {
            window.turnstile.reset(submittedWidgetId);
          }
        });
    });
  }

  // 9. Desktop Sign-In Email OTP flow on /auth/desktop
  var authRoot = document.getElementById("pm-desktop-auth");
  if (authRoot) {
    var intent = authRoot.getAttribute("data-intent") || "desktop";
    var desktopState = authRoot.getAttribute("data-desktop-state") || "";
    var codeChallenge = authRoot.getAttribute("data-code-challenge") || "";
    var callbackPortRaw = authRoot.getAttribute("data-callback-port") || "";
    var callbackPort = callbackPortRaw ? Number(callbackPortRaw) : undefined;

    var reqForm = document.getElementById("pm-otp-request-form");
    var verifyForm = document.getElementById("pm-otp-verify-form");
    var authStatus = document.getElementById("pm-auth-status");
    var codePanel = document.getElementById("pm-manual-code-panel");
    var codeDisplay = document.getElementById("pm-desktop-code-value");
    var verifiedEmail = "";

    if (reqForm) {
      reqForm.addEventListener("submit", function (ev) {
        ev.preventDefault();
        var emailInput = qs("[name='email']", reqForm);
        var tokenInput = qs("[name='cf-turnstile-response']", reqForm) || qs("[name='turnstileToken']", reqForm);
        var email = emailInput ? String(emailInput.value || "").trim() : "";
        var turnstileToken = tokenInput ? String(tokenInput.value || "").trim() : "";
        var payload = {
          email: email,
          turnstileToken: turnstileToken,
          intent: intent
        };
        if (intent === "desktop") {
          payload.desktopState = desktopState;
          payload.codeChallenge = codeChallenge;
          if (callbackPort) payload.desktopCallbackPort = callbackPort;
        }
        showStatus(authStatus, "Sending 6-digit verification code...", false);
        fetch("/api/v1/auth/email/request-otp", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        })
          .then(function (r) { return r.json(); })
          .then(function (res) {
            if (res && res.ok) {
              verifiedEmail = email;
              showStatus(authStatus, "Code sent! Check your inbox and enter the 6-digit code below.", false);
              if (verifyForm) verifyForm.hidden = false;
            } else {
              showStatus(authStatus, (res && res.error && res.error.message) || "Could not send code.", true);
            }
          })
          .catch(function () {
            showStatus(authStatus, "Network error while requesting code.", true);
          });
      });
    }

    if (verifyForm) {
      verifyForm.addEventListener("submit", function (ev) {
        ev.preventDefault();
        var codeInput = qs("[name='code']", verifyForm);
        var emailInput = reqForm ? qs("[name='email']", reqForm) : null;
        var email = verifiedEmail || (emailInput ? String(emailInput.value || "").trim() : "");
        var code = codeInput ? String(codeInput.value || "").trim() : "";
        var payload = {
          email: email,
          code: code,
          intent: intent
        };
        if (intent === "desktop") {
          payload.desktopState = desktopState;
          payload.codeChallenge = codeChallenge;
          if (callbackPort) payload.desktopCallbackPort = callbackPort;
        }
        showStatus(authStatus, "Verifying code...", false);
        fetch("/api/v1/auth/email/verify-otp", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        })
          .then(function (r) { return r.json(); })
          .then(function (res) {
            if (res && res.ok && res.data) {
              if (res.data.desktopAuthCode && codePanel && codeDisplay) {
                codeDisplay.textContent = res.data.desktopAuthCode;
                codePanel.hidden = false;
              }
              if (res.data.desktopRedirectUrl) {
                showStatus(authStatus, "Signed in! Returning to PressMake Desktop...", false);
                window.location.assign(res.data.desktopRedirectUrl);
              } else if (intent === "desktop") {
                showStatus(authStatus, "Signed in! Copy your one-time code below into PressMake Desktop.", false);
              } else {
                showStatus(authStatus, "Signed in! Redirecting...", false);
                window.location.assign("/");
              }
            } else {
              showStatus(authStatus, (res && res.error && res.error.message) || "Verification failed.", true);
            }
          })
          .catch(function () {
            showStatus(authStatus, "Network error while verifying code.", true);
          });
      });
    }
  }
})();
`;
