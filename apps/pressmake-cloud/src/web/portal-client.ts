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

  function showStatus(el, msg, isError) {
    if (!el) return;
    el.textContent = msg;
    el.dataset.state = isError ? "error" : "ok";
    el.hidden = false;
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
    var original = btn.textContent;
    navigator.clipboard.writeText(text).then(function () {
      btn.textContent = "Copied!";
      setTimeout(function () { btn.textContent = original; }, 1600);
    }).catch(function () {});
  });

  // 2. Fullscreen toggle on /g/{releaseId}
  var fsBtn = qs("[data-fullscreen-target]");
  if (fsBtn) {
    fsBtn.addEventListener("click", function () {
      var id = fsBtn.getAttribute("data-fullscreen-target");
      var el = id ? document.getElementById(id) : null;
      if (el && el.requestFullscreen) {
        el.requestFullscreen().catch(function () {});
      }
    });
  }

  // 3. Report modal & submission on /g/{releaseId}
  var reportModal = document.getElementById("pm-report-modal");
  var openReportBtn = qs("[data-open-report]");
  var closeReportBtn = qs("[data-close-report]");
  if (reportModal && openReportBtn) {
    openReportBtn.addEventListener("click", function () {
      reportModal.hidden = false;
    });
  }
  if (reportModal && closeReportBtn) {
    closeReportBtn.addEventListener("click", function () {
      reportModal.hidden = true;
    });
  }

  var reportForm = document.getElementById("pm-report-form");
  if (reportForm) {
    reportForm.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var endpoint = reportForm.getAttribute("data-endpoint");
      var statusEl = document.getElementById("pm-report-status");
      var reasonEl = qs("[name='reason']", reportForm);
      var detailsEl = qs("[name='details']", reportForm);
      var tokenEl = qs("[name='cf-turnstile-response']", reportForm) || qs("[name='turnstileToken']", reportForm);
      var token = tokenEl ? String(tokenEl.value || "").trim() : "";
      if (!endpoint) return;
      showStatus(statusEl, "Submitting report...", false);
      fetch(endpoint, {
        method: "POST",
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
              statusEl,
              data.data && data.data.autoHidden
                ? "Report received. This game has been automatically hidden pending review."
                : "Report received. Thank you for helping keep PressMake Cloud safe.",
              false
            );
            reportForm.reset();
          } else {
            showStatus(statusEl, (data && data.error && data.error.message) || "Failed to submit report.", true);
          }
        })
        .catch(function () {
          showStatus(statusEl, "Network error while submitting report.", true);
        });
    });
  }

  // 4. Desktop Sign-In Email OTP flow on /auth/desktop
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
