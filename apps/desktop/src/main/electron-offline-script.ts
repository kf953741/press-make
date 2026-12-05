/** Install before any game script runs in an isolated Electron playtest page. */
export const ELECTRON_OFFLINE_SCRIPT = `(() => {
  const blockedRtc = function () {
    console.error("Blocked external WebRTC peer connection in offline playtest sandbox");
    throw new DOMException("WebRTC is disabled in Press Make offline playtest", "SecurityError");
  };
  try {
    Object.defineProperty(window, "RTCPeerConnection", { value: blockedRtc, configurable: false });
    Object.defineProperty(window, "webkitRTCPeerConnection", { value: blockedRtc, configurable: false });
  } catch {}
  try {
    if (navigator.serviceWorker) {
      const blockedSw = () => {
        console.error("Blocked ServiceWorker registration in offline playtest sandbox");
        return Promise.reject(new DOMException("ServiceWorker is disabled in Press Make offline playtest", "SecurityError"));
      };
      Object.defineProperty(navigator.serviceWorker, "register", { value: blockedSw, configurable: false });
    }
  } catch {}
})();`;
