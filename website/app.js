/**
 * Press Make Official Website — Interactive Studio Logic (v2)
 */
(function () {
  const CFG = window.PRESSMAKE_CONFIG;
  const I18N = window.PRESSMAKE_I18N;
  const SOURCE_CMD =
    "git clone https://github.com/kf953741/press-make.git\ncd press-make\npnpm install\npnpm build\npnpm --filter @pressmake/desktop start";

  const WORKBENCH_PROJECTS = [
    {
      id: "toy-warehouse-night-race",
      cover: "./assets/covers/tpl-toy-warehouse-night-race.webp",
      nameZh: "玩具仓库夜赛",
      nameEn: "Toy Warehouse Night Race",
      engine: "Three.js 3D",
      promptZh: "把玩具仓库改成热带黄昏赛道，保留漂移手感、检查点和真实排名。",
      promptEn: "Turn the toy depot into a sunset coastal circuit while keeping drift feel and lap rankings.",
      diffFile: "stage/track-config.ts",
      diffOld: "-   skyPreset: 'night-depot', driftBoost: 1.18,",
      diffNew: "+   skyPreset: 'sunset-amber', driftBoost: 1.32,",
      circleCx: 68,
      circleCy: 52,
    },
    {
      id: "reedlight-post",
      cover: "./assets/covers/tpl-reedlight-post.webp",
      nameZh: "苇灯邮航",
      nameEn: "Reedlight Post",
      engine: "Three.js 3D",
      promptZh: "增加黄昏灯笼暖光倒影，并在水豚堆叠晃动时加入轻微水花粒子。",
      promptEn: "Add dusk pier lantern reflections and gentle water splash particles when the capybara stack sways.",
      diffFile: "stage/ferry-water.ts",
      diffOld: "-   lanternGlow: 0.4, wakeParticles: false,",
      diffNew: "+   lanternGlow: 1.25, wakeParticles: true,",
      circleCx: 44,
      circleCy: 62,
    },
    {
      id: "sand-kite-rescue",
      cover: "./assets/covers/tpl-sand-kite-rescue.webp",
      nameZh: "沙海风筝救援",
      nameEn: "Sand Kite Rescue",
      engine: "Three.js 3D",
      promptZh: "加强滑沙转向时的金色沙尘尾迹，并提高牵引风筝抬升时的镜头拉远。",
      promptEn: "Boost golden sand-carve trails and widen dynamic chase camera framing on kite lift.",
      diffFile: "stage/kite-physics.ts",
      diffOld: "-   kiteLiftScale: 1.0, trailDensity: 0.5,",
      diffNew: "+   kiteLiftScale: 1.28, trailDensity: 0.92,",
      circleCx: 50,
      circleCy: 38,
    },
  ];

  const TILE_ICONS = {
    phaser: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M9 12h6M12 9v6"/></svg>`,
    three: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3 3 8v8l9 5 9-5V8l-9-5Z"/><path d="M12 12 3 8M12 12l9-4M12 12v9"/></svg>`,
    godot: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"/><circle cx="9.5" cy="11" r="1.2" fill="currentColor"/><circle cx="14.5" cy="11" r="1.2" fill="currentColor"/><path d="M9 15h6"/></svg>`,
    blender: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="13" cy="13" r="5"/><circle cx="13" cy="13" r="2"/><path d="M4 13h4M6 8l4 2M10 5l2 3"/></svg>`,
    mesh3d: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 22 8.5 12 15 2 8.5 12 2"/><polyline points="2 15.5 12 22 22 15.5"/></svg>`,
    pixel: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="6" height="6"/><rect x="14" y="4" width="6" height="6"/><rect x="4" y="14" width="6" height="6"/><rect x="14" y="14" width="6" height="6"/></svg>`,
    synth: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12h3l2-6 4 12 3-8 2 2h6"/></svg>`,
    voice: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>`,
    cf: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6.5 18h11a4.5 4.5 0 0 0 1-8.88A6 6 0 0 0 7 7.5 4 4 0 0 0 6.5 18Z"/></svg>`,
    cloud: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>`,
    itch: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
    desktop: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>`,
    mini: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="2" width="12" height="20" rx="2.5"/><line x1="11" y1="18" x2="13" y2="18"/></svg>`,
    social: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5Z"/></svg>`,
    ads: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="6 4 20 12 6 20 6 4"/></svg>`,
    video: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="6" width="14" height="12" rx="2"/><path d="m16 10 6-3v10l-6-3"/></svg>`,
  };

  let lang = "zh";
  let worldFilter = "all";
  let devTab = "start";
  let wbProjIndex = 0;
  let wbTab = "game";
  let wbCircled = true;
  let wbQrOpen = false;
  let audioCtx = null;

  function detectOS() {
    const ua = navigator.userAgent || "";
    const plat = navigator.platform || "";
    if (/Win/i.test(plat) || /Windows/i.test(ua)) return "winX64";
    if (/Mac/i.test(plat) || /Macintosh/i.test(ua)) {
      try {
        const c = document.createElement("canvas");
        const gl = c.getContext("webgl");
        const ext = gl && gl.getExtension("WEBGL_debug_renderer_info");
        const r = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : "";
        if (/Intel/i.test(r)) return "macX64";
      } catch (_) {}
      return "macArm64";
    }
    return "macArm64";
  }

  function showToast(msg) {
    const t = document.getElementById("pmToast");
    if (!t) return;
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(t._tm);
    t._tm = setTimeout(() => t.classList.remove("show"), 2200);
  }

  async function copyText(text, msg) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    showToast(msg || I18N[lang].dev.copied);
  }

  function playRetroChime() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === "suspended") audioCtx.resume();
    const now = audioCtx.currentTime;
    [523.25, 659.25, 783.99, 1046.5].forEach((freq, i) => {
      const osc = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      osc.type = i % 2 === 0 ? "triangle" : "sine";
      osc.frequency.setValueAtTime(freq, now + i * 0.055);
      g.gain.setValueAtTime(0.09, now + i * 0.055);
      g.gain.exponentialRampToValueAtTime(0.001, now + i * 0.055 + 0.2);
      osc.connect(g);
      g.connect(audioCtx.destination);
      osc.start(now + i * 0.055);
      osc.stop(now + i * 0.055 + 0.22);
    });
    showToast(lang === "zh" ? "离线 Web Audio 合成音效已播放" : "Offline Web Audio synth chime played");
  }

  function resolveKey(obj, path) {
    return path.split(".").reduce((acc, k) => (acc ? acc[k] : undefined), obj);
  }

  function openDownloadModal(platformKey) {
    const key = platformKey || detectOS();
    const info = CFG.downloads[key] || CFG.downloads.macArm64;
    if (info && info.directUrl) {
      window.location.href = info.directUrl;
      return;
    }
    const modal = document.getElementById("downloadModal");
    if (!modal) return;
    document.getElementById("dlModalFile").textContent = `${info.filename} · ${
      lang === "zh" ? info.requirementZh : info.requirementEn
    }`;
    document.getElementById("dlModalReleaseLink").href = info.fallbackUrl || CFG.releasesUrl;
    modal.classList.add("open");
  }

  function updatePrimaryDownloadLabels() {
    const os = detectOS();
    const h = I18N[lang].hero;
    const label =
      os === "winX64" ? h.dlWinX64 : os === "macX64" ? h.dlMacIntel : h.dlMacArm;

    document.querySelectorAll("[data-primary-dl-label]").forEach((el) => {
      el.textContent = label;
    });
    document.querySelectorAll("[data-sys-badge]").forEach((el) => {
      const target = el.getAttribute("data-sys-badge");
      el.hidden = target !== os;
      el.textContent = lang === "zh" ? "当前系统" : "Your system";
    });
  }

  function renderWorkbench() {
    const p = WORKBENCH_PROJECTS[wbProjIndex];
    const name = lang === "zh" ? p.nameZh : p.nameEn;
    const prompt = lang === "zh" ? p.promptZh : p.promptEn;

    const img = document.getElementById("wbStagePhoto");
    if (img) {
      img.src = p.cover;
      img.alt = name;
    }
    const promptEl = document.getElementById("wbPromptMsg");
    if (promptEl) promptEl.textContent = prompt;
    const diffFileEl = document.getElementById("wbDiffFile");
    if (diffFileEl) diffFileEl.textContent = p.diffFile;
    const diffOldEl = document.getElementById("wbDiffOld");
    if (diffOldEl) diffOldEl.textContent = p.diffOld;
    const diffNewEl = document.getElementById("wbDiffNew");
    if (diffNewEl) diffNewEl.textContent = p.diffNew;

    const lassoEll = document.getElementById("wbLassoEllipse");
    if (lassoEll) {
      lassoEll.setAttribute("cx", String(p.circleCx));
      lassoEll.setAttribute("cy", String(p.circleCy));
    }

    document.querySelectorAll(".wb-proj-chip").forEach((chip, idx) => {
      chip.classList.toggle("active", idx === wbProjIndex);
      const sp = chip.querySelector("span");
      if (sp) {
        const item = WORKBENCH_PROJECTS[idx];
        sp.textContent = lang === "zh" ? item.nameZh : item.nameEn;
      }
    });

    document.querySelectorAll(".wb-tab").forEach((t) => {
      t.classList.toggle("active", t.getAttribute("data-wb-tab") === wbTab);
    });

    const paneGame = document.getElementById("wbPaneGame");
    const paneSliders = document.getElementById("wbPaneSliders");
    const paneCode = document.getElementById("wbPaneCode");
    if (paneGame) paneGame.hidden = wbTab !== "game";
    if (paneSliders) paneSliders.hidden = wbTab !== "sliders";
    if (paneCode) paneCode.hidden = wbTab !== "code";

    const right = document.getElementById("wbStageRight");
    if (right) right.classList.toggle("circled", wbCircled);
    document.getElementById("wbCircleBtn")?.classList.toggle("active", wbCircled);

    const qrPop = document.getElementById("wbQrPopover");
    if (qrPop) qrPop.hidden = !wbQrOpen;
    document.getElementById("wbQrBtn")?.classList.toggle("active", wbQrOpen);
  }

  function applyStageSliders() {
    const warmth = Number(document.getElementById("wbSliderWarmth")?.value || 50);
    const fov = Number(document.getElementById("wbSliderFov")?.value || 100);
    const contrast = Number(document.getElementById("wbSliderContrast")?.value || 100);
    const img = document.getElementById("wbStagePhoto");
    if (!img) return;
    const sepia = Math.max(0, (warmth - 50) * 0.008);
    const sat = 0.8 + (warmth / 100) * 0.45;
    const con = contrast / 100;
    const scale = fov / 100;
    img.style.filter = `sepia(${sepia.toFixed(2)}) saturate(${sat.toFixed(2)}) contrast(${con.toFixed(2)})`;
    img.style.transform = `scale(${scale.toFixed(3)})`;
  }

  function initRailSimulator() {
    const btnFail = document.getElementById("railBtnFail");
    const btnPass = document.getElementById("railBtnPass");
    const note = document.getElementById("railSimNote");
    const runner = document.getElementById("railDot");
    const v2Box = document.getElementById("railV2");
    if (!btnFail || !btnPass || !runner) return;

    let rafId = null;

    function runPath(pts, ms, color, done) {
      cancelAnimationFrame(rafId);
      const t0 = performance.now();
      runner.setAttribute("opacity", "1");
      runner.setAttribute("fill", color);
      function tick(now) {
        const p = Math.min(1, (now - t0) / ms);
        const seg = p * (pts.length - 1);
        const idx = Math.min(pts.length - 2, Math.floor(seg));
        const f = seg - idx;
        const x = pts[idx][0] + (pts[idx + 1][0] - pts[idx][0]) * f;
        const y = pts[idx][1] + (pts[idx + 1][1] - pts[idx][1]) * f;
        runner.setAttribute("cx", x.toFixed(1));
        runner.setAttribute("cy", y.toFixed(1));
        if (p < 1) rafId = requestAnimationFrame(tick);
        else if (done) done();
      }
      rafId = requestAnimationFrame(tick);
    }

    btnFail.addEventListener("click", () => {
      btnFail.classList.add("active");
      btnPass.classList.remove("active");
      note.textContent = I18N[lang].safety.hintFail;
      v2Box.setAttribute("opacity", "0.38");
      runPath(
        [
          [72, 62],
          [82, 120],
          [160, 130],
          [322, 130],
          [344, 158],
          [266, 178],
          [184, 158],
          [192, 130],
          [295, 130],
        ],
        1750,
        "#FF5333"
      );
    });

    btnPass.addEventListener("click", () => {
      btnPass.classList.add("active");
      btnFail.classList.remove("active");
      note.textContent = I18N[lang].safety.hintPass;
      v2Box.setAttribute("opacity", "0.55");
      runPath(
        [
          [72, 62],
          [82, 120],
          [160, 130],
          [372, 130],
          [428, 98],
          [480, 62],
        ],
        1300,
        "#10B981",
        () => v2Box.setAttribute("opacity", "1")
      );
    });
  }

  function renderWorlds() {
    const grid = document.getElementById("worldsGrid");
    if (!grid) return;
    const list =
      worldFilter === "all"
        ? CFG.worlds
        : CFG.worlds.filter((w) => w.engine === worldFilter);
    const cta = I18N[lang].worlds.inspectBtn;

    grid.innerHTML = list
      .map((w) => {
        const name = lang === "zh" ? w.nameZh : w.nameEn;
        const genre = lang === "zh" ? w.genreZh : w.genreEn;
        return `
          <button type="button" class="world-tile" data-world="${w.id}">
            <div class="world-tile-img">
              <img src="${w.cover}" alt="${name}" loading="lazy" />
              <span class="world-inspect-pill">${cta}</span>
            </div>
            <div class="world-tile-meta">
              <strong>${name}</strong>
              <span>${w.engineLabel} · ${genre}</span>
            </div>
          </button>
        `;
      })
      .join("");

    grid.querySelectorAll(".world-tile").forEach((el) => {
      el.addEventListener("click", () => {
        const w = CFG.worlds.find((item) => item.id === el.getAttribute("data-world"));
        if (!w) return;
        const modal = document.getElementById("worldModal");
        const name = lang === "zh" ? w.nameZh : w.nameEn;
        const desc = lang === "zh" ? w.taglineZh : w.taglineEn;
        const prompt = lang === "zh" ? w.promptZh : w.promptEn;
        document.getElementById("worldModalTitle").textContent = `${name} · ${w.engineLabel}`;
        document.getElementById("worldModalImg").src = w.cover;
        document.getElementById("worldModalImg").alt = name;
        document.getElementById("worldModalDesc").textContent = desc;
        document.getElementById("worldModalRecipeLabel").textContent = I18N[lang].worlds.modalRecipe;
        document.getElementById("worldModalRecipeText").textContent = prompt;
        const copyBtn = document.getElementById("worldModalCopyBtn");
        copyBtn.textContent = I18N[lang].worlds.copy;
        copyBtn.onclick = () => copyText(prompt, I18N[lang].worlds.copied);
        modal.classList.add("open");
      });
    });
  }

  function renderEcosystemTiles() {
    const e = I18N[lang].eco;
    const renderList = (elId, items) => {
      const container = document.getElementById(elId);
      if (!container) return;
      container.innerHTML = items
        .map(
          (item) => `
          <${item.playable ? 'button type="button"' : "div"} class="eco-tile${
            item.playable ? " playable" : ""
          }" ${item.playable ? 'data-play-sfx="1"' : ""}>
            <div class="eco-tile-icon" aria-hidden="true">${TILE_ICONS[item.key] || ""}</div>
            <div>
              <strong>${item.name}</strong>
              <span>${item.role}</span>
            </div>
          </${item.playable ? "button" : "div"}>`
        )
        .join("");

      container.querySelectorAll("[data-play-sfx]").forEach((btn) => {
        btn.addEventListener("click", playRetroChime);
      });
    };
    renderList("ecoTiles1", e.tiles1);
    renderList("ecoTiles2", e.tiles2);
  }

  function renderDevTerminal() {
    const body = document.getElementById("devTerminalBody");
    const copyBtn = document.getElementById("devCopyBtn");
    if (!body) return;

    document.querySelectorAll(".dev-tab").forEach((t) => {
      t.classList.toggle("active", t.getAttribute("data-dev-tab") === devTab);
    });

    if (devTab === "start") {
      if (copyBtn) copyBtn.hidden = false;
      body.innerHTML = `<pre class="code-pre"><span class="dim"># Node.js 22.19+ & pnpm 10.x</span>
<span class="hi">git clone</span> https://github.com/kf953741/press-make.git
<span class="hi">cd</span> press-make
<span class="hi">pnpm</span> install && <span class="hi">pnpm</span> build
<span class="hi">pnpm --filter @pressmake/desktop start</span></pre>`;
    } else if (devTab === "cli") {
      if (copyBtn) copyBtn.hidden = false;
      body.innerHTML = `<pre class="code-pre"><span class="dim"># End-to-end local game CLI</span>
node cli/dist/index.js <span class="hi">init</span> ./my-game --skeleton sunlit-cove
node cli/dist/index.js <span class="hi">build</span> ./my-game
node cli/dist/index.js <span class="hi">playtest</span> ./my-game --seed 42
node cli/dist/index.js <span class="hi">tune</span> ./my-game jumpForce=1.18 gravity=0.92
node cli/dist/index.js <span class="hi">rollback</span> ./my-game rev-004
node cli/dist/index.js <span class="hi">publish</span> ./my-game --target cloudflare-pages
node cli/dist/index.js <span class="hi">mcp</span> --workspace ./my-game</pre>`;
    } else {
      if (copyBtn) copyBtn.hidden = true;
      body.innerHTML = `<div class="mcp-grid">${CFG.mcpTools
        .map(
          (g) => `<div><h4>${lang === "zh" ? g.groupZh : g.groupEn}</h4><p>${g.tools.join(" · ")}</p></div>`
        )
        .join("")}</div>`;
    }
  }

  function renderTrustAndFaq() {
    const trustWrap = document.getElementById("trustGrid");
    if (trustWrap) {
      trustWrap.innerHTML = I18N[lang].trust
        .map((t) => `<div class="trust-col"><h3>${t.t}</h3><p>${t.d}</p></div>`)
        .join("");
    }

    const faqWrap = document.getElementById("faqList");
    if (faqWrap) {
      faqWrap.innerHTML = I18N[lang].faq.items
        .map(
          (item, i) => `
          <div class="faq-row${i === 0 ? " open" : ""}">
            <button type="button" class="faq-q">
              <span>${item.q}</span>
              <span class="faq-plus">+</span>
            </button>
            <div class="faq-a" style="${i === 0 ? "max-height:240px" : ""}">
              <p>${item.a}</p>
            </div>
          </div>`
        )
        .join("");

      faqWrap.querySelectorAll(".faq-q").forEach((btn) => {
        btn.addEventListener("click", () => {
          const row = btn.closest(".faq-row");
          const ans = row.querySelector(".faq-a");
          const isOpen = row.classList.toggle("open");
          ans.style.maxHeight = isOpen ? ans.scrollHeight + 24 + "px" : "0px";
        });
      });
    }
  }

  function applyLang(next) {
    lang = next === "en" ? "en" : "zh";
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    try {
      localStorage.setItem("pressmake_lang", lang);
    } catch (_) {}

    const dict = I18N[lang];
    document.title = dict.pageTitle;
    document.querySelector('meta[name="description"]')?.setAttribute("content", dict.pageDesc);

    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const val = resolveKey(dict, el.getAttribute("data-i18n"));
      if (typeof val === "string") el.textContent = val;
    });

    document.querySelectorAll(".lang-switch button").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-lang") === lang);
    });

    updatePrimaryDownloadLabels();
    renderWorkbench();
    renderWorlds();
    renderEcosystemTiles();
    renderDevTerminal();
    renderTrustAndFaq();
  }

  function boot() {
    // Language toggle
    document.querySelectorAll(".lang-switch button").forEach((btn) => {
      btn.addEventListener("click", () => applyLang(btn.getAttribute("data-lang")));
    });

    // Split dropdown menus
    document.querySelectorAll(".btn-split-caret").forEach((caret) => {
      caret.addEventListener("click", (e) => {
        e.stopPropagation();
        const menu = caret.closest(".btn-split").querySelector(".split-menu");
        const wasOpen = !menu.hidden;
        document.querySelectorAll(".split-menu").forEach((m) => (m.hidden = true));
        menu.hidden = wasOpen;
      });
    });
    document.addEventListener("click", () => {
      document.querySelectorAll(".split-menu").forEach((m) => (m.hidden = true));
    });

    document.querySelectorAll("[data-dl-primary]").forEach((btn) => {
      btn.addEventListener("click", () => openDownloadModal(detectOS()));
    });
    document.querySelectorAll("[data-dl-key]").forEach((btn) => {
      btn.addEventListener("click", () => openDownloadModal(btn.getAttribute("data-dl-key")));
    });

    // Hero Bento 2 Audio Audition
    document.getElementById("bentoAudioChip")?.addEventListener("click", playRetroChime);

    // Hero Bento 3 Interactive iOS/macOS Engine Toggles
    document.querySelectorAll(".toggle-row").forEach((row) => {
      row.addEventListener("click", () => row.classList.toggle("on"));
    });

    // Hero Bento 4 Publish Cover Switcher
    document.querySelectorAll(".pub-thumb").forEach((thumb) => {
      thumb.addEventListener("click", () => {
        document.querySelectorAll(".pub-thumb").forEach((t) => t.classList.remove("active"));
        thumb.classList.add("active");
        const main = document.getElementById("bentoPubMain");
        const title = document.getElementById("bentoPubName");
        if (main) main.src = thumb.getAttribute("data-src");
        if (title) title.textContent = thumb.getAttribute("data-name");
      });
    });

    // Workbench Interactive Controls
    document.querySelectorAll(".wb-proj-chip").forEach((chip, idx) => {
      chip.addEventListener("click", () => {
        wbProjIndex = idx;
        renderWorkbench();
      });
    });
    document.querySelectorAll(".wb-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        wbTab = tab.getAttribute("data-wb-tab");
        renderWorkbench();
      });
    });
    document.getElementById("wbCircleBtn")?.addEventListener("click", () => {
      wbCircled = !wbCircled;
      renderWorkbench();
    });
    document.getElementById("wbQrBtn")?.addEventListener("click", () => {
      wbQrOpen = !wbQrOpen;
      renderWorkbench();
    });
    ["wbSliderWarmth", "wbSliderFov", "wbSliderContrast"].forEach((id) => {
      document.getElementById(id)?.addEventListener("input", applyStageSliders);
    });

    // Cmd/Ctrl+Shift+D toggles Developer Code Diff inside Workbench!
    window.addEventListener("keydown", (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.key.toLowerCase() === "d") {
        ev.preventDefault();
        wbTab = wbTab === "code" ? "game" : "code";
        renderWorkbench();
      }
      if (ev.key === "Escape") {
        document.querySelectorAll(".modal-bg.open").forEach((m) => m.classList.remove("open"));
      }
    });

    // Worlds filter
    document.querySelectorAll(".filter-bar button").forEach((btn) => {
      btn.addEventListener("click", () => {
        worldFilter = btn.getAttribute("data-filter");
        document.querySelectorAll(".filter-bar button").forEach((b) => b.classList.toggle("active", b === btn));
        renderWorlds();
      });
    });

    // Dev terminal tabs & copy
    document.querySelectorAll(".dev-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        devTab = tab.getAttribute("data-dev-tab");
        renderDevTerminal();
      });
    });
    document.getElementById("devCopyBtn")?.addEventListener("click", () => {
      const cmd =
        devTab === "start"
          ? SOURCE_CMD
          : "node cli/dist/index.js init ./my-game --skeleton sunlit-cove\nnode cli/dist/index.js build ./my-game\nnode cli/dist/index.js playtest ./my-game --seed 42";
      copyText(cmd, I18N[lang].dev.copied);
    });

    // Source copy buttons
    document.getElementById("closingCopySrcBtn")?.addEventListener("click", () => {
      copyText(SOURCE_CMD, I18N[lang].dev.copied);
    });
    document.getElementById("dlModalCopyBtn")?.addEventListener("click", () => {
      copyText(SOURCE_CMD, I18N[lang].dev.copied);
    });

    // Modals close
    document.querySelectorAll(".modal-bg").forEach((bg) => {
      bg.addEventListener("click", (e) => {
        if (e.target === bg) bg.classList.remove("open");
      });
    });
    document.querySelectorAll("[data-close]").forEach((btn) => {
      btn.addEventListener("click", () => btn.closest(".modal-bg")?.classList.remove("open"));
    });

    initRailSimulator();

    let saved = "zh";
    try {
      const s = localStorage.getItem("pressmake_lang");
      if (s === "en" || s === "zh") saved = s;
    } catch (_) {}
    applyLang(saved);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
