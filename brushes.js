/* ============================================================
   MuMu助手 — 画笔库（独立板块）
   - 从 Photoshop 读取当前画笔预设树（分组 + 名称 + 索引）
   - 搜索 / 分组筛选 / 刷新
   - 点击画笔：在 PS 中切换到对应画笔
   依赖 main.js 暴露的最小桥接 window.__mumuBridge；不改素材库逻辑。
   ============================================================ */
(function () {
  "use strict";

  var bridge = window.__mumuBridge || null;

  var modeTabs = document.getElementById("modeTabs");
  var brushView = document.getElementById("brushView");
  var groupSel = document.getElementById("brushGroupSel");
  var searchInput = document.getElementById("brushSearchInput");
  var refreshBtn = document.getElementById("brushRefreshBtn");
  var grid = document.getElementById("brushGrid");
  var statusEl = document.getElementById("brushStatus");
  var countEl = document.getElementById("brushCount");

  if (!modeTabs || !brushView || !grid || !statusEl) return;

  var state = {
    loaded: false,
    loading: false,
    selecting: false,
    error: "",
    all: [],
    activePath: "",
    activeName: "",
    manualMode: false
  };

  function currentMode() {
    return document.body.classList.contains("mode-brush") ? "brushes" : "assets";
  }

  function switchMode(mode) {
    var isBrush = mode === "brushes";
    document.body.classList.toggle("mode-brush", isBrush);
    brushView.hidden = !isBrush;
    var tabs = modeTabs.querySelectorAll(".mode-tab");
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].classList.toggle("active", tabs[i].getAttribute("data-mode") === (isBrush ? "brushes" : "assets"));
    }
    if (isBrush && !state.loaded && !state.loading) {
      loadBrushes(false);
    } else if (isBrush && state.loaded) {
      // 切回来时按当前筛选重绘一遍（PS 可能在切走期间改了画笔）
      renderGrid();
    }
  }

  if (modeTabs) {
    modeTabs.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest(".mode-tab") : null;
      if (!btn) return;
      switchMode(btn.getAttribute("data-mode"));
    });
  }

  /* ---------------- 读取画笔 ---------------- */
  function parseBrushList(raw) {
    var arr = JSON.parse(raw);
    if (!arr || !arr.length) throw new Error("Photoshop 没有返回任何画笔预设");
    var list = [];
    for (var i = 0; i < arr.length; i++) {
      var it = arr[i] || {};
      var idx = parseInt(it.i, 10);
      if (!(idx > 0)) continue;
      list.push({
        i: idx,
        name: String(it.name == null ? "" : it.name),
        group: String(it.group == null ? "" : it.group),
        path: String(it.path == null ? it.name : it.path)
      });
    }
    if (!list.length) throw new Error("Photoshop 没有返回任何可用画笔");
    return list;
  }

  async function loadBrushes(manual) {
    if (state.loading) return;
    state.loading = true;
    state.error = "";
    if (refreshBtn) refreshBtn.disabled = true;
    renderLoading();

    try {
      if (!bridge || !bridge.evalScript) throw new Error("面板桥接未就绪，请重载面板");
      if (bridge.mock) throw new Error("画笔库需要在 Photoshop 面板中使用");

      // 和素材库一样：先确认 hostscript 已加载且为最新版本
      if (bridge.ensureHost) {
        try { await bridge.ensureHost(); } catch (eHost) {}
      }
      var res = await bridge.evalScript("PSL_GetBrushPresets()", 15000);
      var raw = bridge.payload ? bridge.payload(res) : res;
      var list = parseBrushList(raw);
      state.all = list;
      state.loaded = true;
      buildGroupOptions();
      renderGrid();
      if (manual && bridge.toast) {
        bridge.toast("已刷新画笔列表（" + list.length + " 支）");
      }
    } catch (err) {
      state.error = (err && err.message) ? err.message : String(err);
      renderError(state.error);
    } finally {
      state.loading = false;
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  function buildGroupOptions() {
    if (!groupSel) return;
    var groups = [];
    var seen = {};
    for (var i = 0; i < state.all.length; i++) {
      var g = state.all[i].group || "未分组";
      if (!seen[g]) { seen[g] = true; groups.push(g); }
    }
    var prev = groupSel.value;
    groupSel.innerHTML = "";
    var optAll = document.createElement("option");
    optAll.value = "";
    optAll.textContent = "全部分组";
    groupSel.appendChild(optAll);
    for (var j = 0; j < groups.length; j++) {
      var opt = document.createElement("option");
      opt.value = groups[j];
      opt.textContent = groups[j];
      groupSel.appendChild(opt);
    }
    // 如果上一次选的分组还在就保留
    if (prev && seen[prev]) groupSel.value = prev;
  }

  /* ---------------- 渲染 ---------------- */
  function renderLoading() {
    grid.innerHTML = "";
    statusEl.hidden = false;
    statusEl.className = "brush-status";
    statusEl.innerHTML = "";
    var sp = document.createElement("span");
    sp.className = "spin";
    statusEl.appendChild(sp);
    statusEl.appendChild(document.createTextNode("正在读取 Photoshop 画笔…"));
    if (countEl) countEl.textContent = "…";
  }

  function renderError(msg) {
    grid.innerHTML = "";
    statusEl.hidden = false;
    statusEl.className = "brush-status err";
    statusEl.innerHTML = "";
    var p = document.createElement("div");
    p.textContent = msg || "读取画笔失败";
    statusEl.appendChild(p);
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "brush-retry";
    btn.textContent = "重新读取";
    btn.addEventListener("click", function () { loadBrushes(true); });
    statusEl.appendChild(btn);
    if (countEl) countEl.textContent = "0";
  }

  function filtered() {
    var q = searchInput ? String(searchInput.value || "").replace(/^\s+|\s+$/g, "").toLowerCase() : "";
    var g = groupSel ? groupSel.value : "";
    var out = [];
    for (var i = 0; i < state.all.length; i++) {
      var it = state.all[i];
      var grp = it.group || "未分组";
      if (g && grp !== g) continue;
      if (q) {
        var hay = (it.name + " " + grp + " " + it.path).toLowerCase();
        if (hay.indexOf(q) < 0) continue;
      }
      out.push(it);
    }
    return out;
  }

  function renderGrid() {
    if (!state.loaded) return;
    var items = filtered();
    if (countEl) countEl.textContent = String(items.length);
    grid.innerHTML = "";

    if (!items.length) {
      statusEl.hidden = false;
      statusEl.className = "brush-status";
      statusEl.textContent = state.all.length ? "没有匹配的画笔" : "当前 Photoshop 画笔面板是空的";
      return;
    }
    statusEl.hidden = true;
    statusEl.textContent = "";

    var frag = document.createDocumentFragment();
    for (var i = 0; i < items.length; i++) {
      frag.appendChild(buildCard(items[i]));
    }
    grid.appendChild(frag);
  }

  function buildCard(item) {
    var card = document.createElement("div");
    card.className = "brush-card";
    card.setAttribute("data-i", String(item.i));
    card.setAttribute("data-path", item.path);
    card.title = item.name + (item.group ? "（" + item.group + "）" : "");

    var thumb = document.createElement("div");
    thumb.className = "brush-thumb";
    thumb.innerHTML = previewSvg(item);
    card.appendChild(thumb);

    var meta = document.createElement("div");
    meta.className = "brush-meta";
    var nm = document.createElement("div");
    nm.className = "brush-name";
    nm.textContent = item.name;
    var gp = document.createElement("div");
    gp.className = "brush-group";
    gp.textContent = item.group || "未分组";
    meta.appendChild(nm);
    meta.appendChild(gp);
    card.appendChild(meta);

    if (state.activePath && item.path === state.activePath) card.classList.add("active");
    return card;
  }

  function updateActiveCard() {
    var cards = grid.querySelectorAll(".brush-card");
    for (var i = 0; i < cards.length; i++) {
      cards[i].classList.toggle("active", cards[i].getAttribute("data-path") === state.activePath);
    }
  }

  /* ---------------- 点击切换画笔 ---------------- */
  grid.addEventListener("click", function (e) {
    var card = e.target && e.target.closest ? e.target.closest(".brush-card") : null;
    if (!card) return;
    selectBrush(card);
  });

  async function selectBrush(card) {
    if (state.selecting) return;
    var idx = parseInt(card.getAttribute("data-i"), 10);
    var path = card.getAttribute("data-path") || "";
    var nameEl = card.querySelector(".brush-name");
    var name = nameEl ? nameEl.textContent : path;
    if (!(idx > 0)) return;

    if (!bridge || !bridge.evalScript) {
      if (bridge && bridge.toast) bridge.toast("面板桥接未就绪，请重载面板", true);
      return;
    }
    state.selecting = true;
    card.classList.add("busy");
    try {
      if (bridge.ensureHost) {
        try { await bridge.ensureHost(); } catch (eHost) {}
      }
      var esc = bridge.esc ? bridge.esc : function (s) {
        return String(s == null ? "" : s).replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\r/g, "\\r").replace(/\n/g, "\\n");
      };
      var jsx = "PSL_SelectBrush(" + idx + ", '" + esc(path) + "')";
      await bridge.evalScript(jsx, 12000);

      state.activePath = path;
      state.activeName = name;
      updateActiveCard();

      // 滚动定位：如果当前筛选下看不到选中卡（例如之后清空筛选），仍能保持状态
      if (bridge.toast) bridge.toast("已在 PS 中切换到画笔：" + name);
    } catch (err) {
      var msg = (err && err.message) ? err.message : String(err);
      if (bridge && bridge.toast) bridge.toast("切换画笔失败：" + msg, true);
    } finally {
      state.selecting = false;
      card.classList.remove("busy");
    }
  }

  /* ---------------- 示意缩略图（SVG，不依赖外部资源） ---------------- */
  function seedOf(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }
  function nextRand(seedBox) {
    seedBox.s = (Math.imul(seedBox.s, 1664525) + 1013904223) >>> 0;
    return seedBox.s / 4294967296;
  }
  function round2(n) { return Math.round(n * 10) / 10; }

  function previewSvg(item) {
    var text = (item.name + " " + item.group + " " + item.path).toLowerCase();
    var seedBox = { s: seedOf(item.path || item.name) || 12345 };
    var baseY = 32 + (nextRand(seedBox) - 0.5) * 8;
    var amp1 = -10 - nextRand(seedBox) * 10;
    var amp2 = 6 + nextRand(seedBox) * 12;
    var amp3 = -4 - nextRand(seedBox) * 10;
    var w = 7 + Math.floor(nextRand(seedBox) * 7);
    var d = "M 13 " + round2(baseY) +
      " C 34 " + round2(baseY + amp1) + ", 52 " + round2(baseY + amp2) + ", 70 " + round2(baseY + amp1 * 0.35) +
      " S 99 " + round2(baseY + amp3) + ", 107 " + round2(baseY + 1);

    var parts = [];
    var isSoft = /柔|soft|喷枪|airbrush/.test(text);
    var isHard = /硬|hard|方头|尖头/.test(text);
    var isDry = /干|dry|炭|charcoal|铅笔|pencil|粉笔|chalk|蜡笔|pastel/.test(text);
    var isWet = /湿|wet|水彩|water|油|oil|墨|ink|混/.test(text);
    var isSpecial = /特殊|special|散|spatter|星|star|云|cloud|叶|leaf|草|grass|烟|smoke|火|flame/.test(text);

    if (isSoft) {
      parts.push('<path d="' + d + '" fill="none" stroke="currentColor" stroke-width="' + (w + 11) + '" stroke-linecap="round" opacity="0.22" style="filter:blur(4px)"/>');
      parts.push('<path d="' + d + '" fill="none" stroke="currentColor" stroke-width="' + (w + 2) + '" stroke-linecap="round" opacity="0.55" style="filter:blur(2px)"/>');
      parts.push('<path d="' + d + '" fill="none" stroke="currentColor" stroke-width="' + Math.max(3, w - 3) + '" stroke-linecap="round" opacity="0.72" style="filter:blur(0.8px)"/>');
    } else if (isDry) {
      parts.push('<path d="' + d + '" fill="none" stroke="currentColor" stroke-width="' + (w - 1) + '" stroke-linecap="round" opacity="0.28"/>');
      parts.push('<path d="' + d + '" fill="none" stroke="currentColor" stroke-width="' + Math.max(2.5, w - 3) + '" stroke-linecap="round" stroke-dasharray="1.5 ' + (4 + Math.floor(nextRand(seedBox) * 4)) + '" opacity="0.85"/>');
      for (var i = 0; i < 9; i++) {
        var cx = 18 + nextRand(seedBox) * 84;
        var cy = baseY - 16 + nextRand(seedBox) * 32;
        var rr = 0.7 + nextRand(seedBox) * 1.5;
        parts.push('<circle cx="' + round2(cx) + '" cy="' + round2(cy) + '" r="' + round2(rr) + '" fill="currentColor" opacity="' + round2(0.25 + nextRand(seedBox) * 0.5) + '"/>');
      }
    } else if (isWet) {
      parts.push('<path d="' + d + '" fill="none" stroke="currentColor" stroke-width="' + (w + 6) + '" stroke-linecap="round" opacity="0.2" style="filter:blur(2.5px)"/>');
      parts.push('<path d="' + d + '" fill="none" stroke="currentColor" stroke-width="' + w + '" stroke-linecap="round" opacity="0.5" style="filter:blur(0.9px)"/>');
      parts.push('<path d="' + d + '" fill="none" stroke="currentColor" stroke-width="' + Math.max(1.5, w * 0.28) + '" stroke-linecap="round" opacity="0.7" stroke-dasharray="' + (10 + Math.floor(nextRand(seedBox) * 12)) + ' 3"/>');
    } else if (isSpecial) {
      for (var j = 0; j < 14; j++) {
        var sx = 14 + nextRand(seedBox) * 92;
        var sy = 14 + nextRand(seedBox) * 40;
        var sr = 1 + nextRand(seedBox) * 3.2;
        parts.push('<circle cx="' + round2(sx) + '" cy="' + round2(sy) + '" r="' + round2(sr) + '" fill="currentColor" opacity="' + round2(0.3 + nextRand(seedBox) * 0.55) + '"/>');
      }
      parts.push('<path d="' + d + '" fill="none" stroke="currentColor" stroke-width="' + Math.max(2, w - 3) + '" stroke-linecap="round" opacity="0.55"/>');
    } else if (isHard) {
      parts.push('<path d="' + d + '" fill="none" stroke="currentColor" stroke-width="' + w + '" stroke-linecap="round" opacity="0.92"/>');
      parts.push('<circle cx="107" cy="' + round2(baseY + 1) + '" r="' + round2(w / 2) + '" fill="currentColor" opacity="0.92"/>');
    } else {
      parts.push('<path d="' + d + '" fill="none" stroke="currentColor" stroke-width="' + (w + 5) + '" stroke-linecap="round" opacity="0.2" style="filter:blur(2px)"/>');
      parts.push('<path d="' + d + '" fill="none" stroke="currentColor" stroke-width="' + w + '" stroke-linecap="round" opacity="0.8"/>');
      parts.push('<circle cx="107" cy="' + round2(baseY + 1) + '" r="' + round2(Math.max(2.5, w / 2 - 1)) + '" fill="currentColor" opacity="0.8"/>');
    }
    return '<svg viewBox="0 0 120 68" preserveAspectRatio="xMidYMid meet" aria-hidden="true">' + parts.join("") + "</svg>";
  }

  /* ---------------- 事件绑定 ---------------- */
  if (groupSel) {
    groupSel.addEventListener("change", function () { renderGrid(); });
  }
  if (searchInput) {
    searchInput.addEventListener("input", function () { renderGrid(); });
  }
  if (refreshBtn) {
    refreshBtn.addEventListener("click", function () { loadBrushes(true); });
  }
})();