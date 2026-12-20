/* ============================================================
   MuMu助手 — 画笔库（独立板块）
   - 从 Photoshop 读取当前画笔预设树（分组 + 名称 + 索引）
   - 读取当前 Photoshop 的 Brushes.psp，解析真实笔尖数据，绘制「笔尖 / 描边」缩略图
   - 显示方式：笔尖 / 描边 / 名称 可多选组合，至少保留一种，默认「笔尖」，记住选择
   - 分类：宽面板左侧分组栏（和素材库分类栏同位置/同宽），窄面板收起为工具栏下拉
   - 缩略图大小滑块可调并记住
   - 点击画笔：在 PS 中切换到对应画笔
   依赖 main.js 暴露的最小桥接 window.__mumuBridge；不改素材库逻辑。
   ============================================================ */
(function () {
  "use strict";

  var bridge = window.__mumuBridge || null;

  var modeTabs = document.getElementById("modeTabs");
  var brushView = document.getElementById("brushView");
  var brushSide = document.getElementById("brushSide");
  var brushSideList = document.getElementById("brushSideList");
  var brushGroupDropdown = document.getElementById("brushGroupDropdown");
  var brushGroupTrigger = document.getElementById("brushGroupTrigger");
  var brushGroupLabel = document.getElementById("brushGroupLabel");
  var brushGroupMenu = document.getElementById("brushGroupMenu");
  var viewToggles = document.getElementById("brushViewToggles");
  var searchInput = document.getElementById("brushSearchInput");
  var refreshBtn = document.getElementById("brushRefreshBtn");
  var grid = document.getElementById("brushGrid");
  var statusEl = document.getElementById("brushStatus");
  var countEl = document.getElementById("brushCount");
  var sizeRange = document.getElementById("brushSizeRange");
  var sizeVal = document.getElementById("brushSizeVal");

  if (!modeTabs || !brushView || !grid || !statusEl) return;

  var THUMB_W = 144;
  var THUMB_H = 72;
  var STROKE_W = 192;
  var STROKE_H = 72;
  var SIZE_MIN = 80;
  var SIZE_MAX = 260;
  var SIZE_DEFAULT = 120;
  var LS_VIEWS = "mumu_brush_views_v1";
  var LS_GROUP = "mumu_brush_group_v1";
  var LS_SIZE = "mumu_brush_thumb_size_v1";

  var fallbackThumbUrl = "";
  var fallbackStrokeUrl = "";

  var state = {
    loaded: false,
    loading: false,
    selecting: false,
    error: "",
    thumbError: "",
    all: [],
    groups: [],
    group: "",
    activePath: "",
    activeName: "",
    views: { tip: true, stroke: false, name: false },
    brushSize: SIZE_DEFAULT
  };

  function lsGet(k) {
    try { return window.localStorage.getItem(k); } catch (e) { return null; }
  }
  function lsSet(k, v) {
    try { window.localStorage.setItem(k, v); } catch (e) {}
  }
  function groupOf(it) { return it.group || "未分组"; }

  /* ---------------- 偏好：显示方式 / 分组 / 缩略图大小 ---------------- */
  function normalizeViews(v) {
    var out = {
      tip: !!(v && v.tip),
      stroke: !!(v && v.stroke),
      name: !!(v && v.name)
    };
    if (!out.tip && !out.stroke && !out.name) out.tip = true;
    return out;
  }

  function loadPrefs() {
    var v = { tip: true, stroke: false, name: false };
    try {
      var raw = lsGet(LS_VIEWS);
      if (raw) {
        var arr = JSON.parse(raw);
        if (arr && typeof arr.length === "number") {
          v = normalizeViews({
            tip: arr.indexOf("tip") >= 0,
            stroke: arr.indexOf("stroke") >= 0,
            name: arr.indexOf("name") >= 0
          });
        }
      }
    } catch (e) {}
    state.views = v;

    var g = lsGet(LS_GROUP);
    state.group = g ? String(g) : "";

    var sz = parseInt(lsGet(LS_SIZE), 10);
    if (!(sz >= SIZE_MIN && sz <= SIZE_MAX)) sz = SIZE_DEFAULT;
    state.brushSize = sz;

    updateViewButtons();
    applyBrushSize();
  }

  function saveViews() {
    var arr = [];
    if (state.views.tip) arr.push("tip");
    if (state.views.stroke) arr.push("stroke");
    if (state.views.name) arr.push("name");
    lsSet(LS_VIEWS, JSON.stringify(arr));
  }

  function updateViewButtons() {
    if (!viewToggles) return;
    var btns = viewToggles.querySelectorAll(".sort-key");
    for (var i = 0; i < btns.length; i++) {
      var key = btns[i].getAttribute("data-view");
      btns[i].classList.toggle("active", !!state.views[key]);
    }
  }

  function applyBrushSize() {
    if (sizeRange) sizeRange.value = String(state.brushSize);
    if (sizeVal) sizeVal.textContent = state.brushSize + " px";
    if (grid) grid.style.setProperty("--brush-size", state.brushSize + "px");
  }

  if (viewToggles) {
    viewToggles.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest(".sort-key") : null;
      if (!btn) return;
      var key = btn.getAttribute("data-view");
      if (key !== "tip" && key !== "stroke" && key !== "name") return;
      var next = !state.views[key];
      if (!next) {
        var cnt = (state.views.tip ? 1 : 0) + (state.views.stroke ? 1 : 0) + (state.views.name ? 1 : 0);
        if (cnt <= 1) {
          if (bridge && bridge.toast) bridge.toast("至少保留一种显示方式", true);
          return;
        }
      }
      state.views[key] = next;
      saveViews();
      updateViewButtons();
      renderGrid();
    });
  }

  if (sizeRange) {
    sizeRange.addEventListener("input", function () {
      var v = parseInt(sizeRange.value, 10);
      if (!(v >= SIZE_MIN && v <= SIZE_MAX)) v = SIZE_DEFAULT;
      state.brushSize = v;
      applyBrushSize();
      lsSet(LS_SIZE, String(v));
    });
  }

  /* ---------------- 模式切换 ---------------- */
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
      renderGroupUI();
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

  /* ---------------- 分组：左侧栏 + 窄面板下拉（同素材库分类栏交互） ---------------- */
  function setGroup(name) {
    state.group = name || "";
    lsSet(LS_GROUP, state.group);
    if (brushGroupMenu) brushGroupMenu.hidden = true;
    renderGroupUI();
    renderGrid();
  }

  function makeGroupRow(name, label, count) {
    var row = document.createElement("div");
    row.className = "dd-item brush-group-item" + (state.group === name ? " active" : "");
    row.setAttribute("data-group", name);
    row.title = label;
    var nm = document.createElement("span");
    nm.className = "dd-name";
    nm.textContent = label;
    var ct = document.createElement("span");
    ct.className = "dd-count";
    ct.textContent = String(count);
    row.appendChild(nm);
    row.appendChild(ct);
    return row;
  }

  function renderGroupUI() {
    var total = state.all.length;
    if (brushSideList) {
      brushSideList.innerHTML = "";
      if (state.loaded) {
        brushSideList.appendChild(makeGroupRow("", "全部分组", total));
        for (var i = 0; i < state.groups.length; i++) {
          brushSideList.appendChild(makeGroupRow(state.groups[i].name, state.groups[i].name, state.groups[i].count));
        }
      }
    }
    if (brushGroupMenu) {
      brushGroupMenu.innerHTML = "";
      brushGroupMenu.appendChild(makeGroupRow("", "全部分组", total));
      for (var j = 0; j < state.groups.length; j++) {
        brushGroupMenu.appendChild(makeGroupRow(state.groups[j].name, state.groups[j].name, state.groups[j].count));
      }
    }
    if (brushGroupLabel) brushGroupLabel.textContent = state.group || "全部分组";
  }

  function rebuildGroups() {
    var map = {};
    var order = [];
    for (var i = 0; i < state.all.length; i++) {
      var g = groupOf(state.all[i]);
      if (!map[g]) { map[g] = 0; order.push(g); }
      map[g]++;
    }
    state.groups = [];
    for (var j = 0; j < order.length; j++) {
      state.groups.push({ name: order[j], count: map[order[j]] });
    }
    if (state.group && !map[state.group]) {
      state.group = "";
      lsSet(LS_GROUP, "");
    }
    renderGroupUI();
  }

  function onGroupClick(e) {
    var row = e.target && e.target.closest ? e.target.closest(".dd-item") : null;
    if (!row) return;
    var g = row.getAttribute("data-group");
    if (g === null) return;
    setGroup(g);
  }
  if (brushSideList) brushSideList.addEventListener("click", onGroupClick);
  if (brushGroupMenu) brushGroupMenu.addEventListener("click", onGroupClick);
  if (brushGroupTrigger) {
    brushGroupTrigger.addEventListener("click", function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      if (brushGroupMenu) brushGroupMenu.hidden = !brushGroupMenu.hidden;
    });
  }
  document.addEventListener("click", function (e) {
    if (!brushGroupMenu || brushGroupMenu.hidden) return;
    var t = e.target;
    if (brushGroupDropdown && t && brushGroupDropdown.contains && brushGroupDropdown.contains(t)) return;
    brushGroupMenu.hidden = true;
  });

  /* ---------------- 读取画笔列表 ---------------- */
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
        path: String(it.path == null ? it.name : it.path),
        thumb: "",
        strokeThumb: ""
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

      if (bridge.ensureHost) {
        try { await bridge.ensureHost(); } catch (eHost) {}
      }
      var res = await bridge.evalScript("PSL_GetBrushPresets()", 15000);
      var raw = bridge.payload ? bridge.payload(res) : res;
      var list = parseBrushList(raw);

      state.thumbError = "";
      try {
        await attachRealThumbs(list);
      } catch (eThumb) {
        state.thumbError = (eThumb && eThumb.message) ? eThumb.message : String(eThumb);
        for (var fi = 0; fi < list.length; fi++) {
          list[fi].thumb = fallbackThumb();
          list[fi].strokeThumb = fallbackStrokeThumb();
        }
      }

      state.all = list;
      state.loaded = true;
      rebuildGroups();
      renderGrid();
      if (manual && bridge.toast) {
        bridge.toast("已刷新画笔列表（" + list.length + " 支）");
      }
      if (state.thumbError && bridge.toast) {
        bridge.toast("画笔缩略图读取失败：" + state.thumbError, true);
      }
    } catch (err) {
      state.error = (err && err.message) ? err.message : String(err);
      renderError(state.error);
    } finally {
      state.loading = false;
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  /* ---------------- 真实缩略图：读取 Brushes.psp + 绘制真实笔尖/描边 ---------------- */
  async function attachRealThumbs(list) {
    if (!window.agPsdAbr || typeof window.agPsdAbr.readAbr !== "function") {
      throw new Error("缩略图解析组件未加载");
    }
    if (!bridge || !bridge.fs || typeof bridge.fs.readFileSync !== "function") {
      throw new Error("本地文件读取不可用");
    }

    var pathRes = await bridge.evalScript("PSL_GetBrushDataPath()", 8000);
    var dataPath = bridge.payload ? bridge.payload(pathRes) : pathRes;
    if (!dataPath) throw new Error("没有找到 Photoshop 画笔数据文件");

    var buf = bridge.fs.readFileSync(dataPath);
    if (!buf || !buf.byteLength) throw new Error("画笔数据文件为空");
    var bytes = new Uint8Array(buf.buffer, buf.byteOffset || 0, buf.byteLength);
    var abr = window.agPsdAbr.readAbr(bytes, { logMissingFeatures: false });
    if (!abr || !abr.brushes || !abr.brushes.length) throw new Error("画笔数据解析为空");

    var sampleMap = {};
    if (abr.samples) {
      for (var si = 0; si < abr.samples.length; si++) {
        var sm = abr.samples[si];
        if (sm && sm.id) sampleMap[sm.id] = sm;
      }
    }

    // 正常情况下 Brushes.psp 的顺序/分组/名称与 Photoshop 画笔面板完全一致；
    // 不一致时按“分组 + 名称”兜底匹配
    var exact = abr.brushes.length === list.length;
    if (exact) {
      for (var ci = 0; ci < list.length; ci++) {
        var cb = abr.brushes[ci];
        var cg = cb.group ? cb.group.join(" / ") : "";
        if (!cb || cb.name !== list[ci].name || cg !== list[ci].group) { exact = false; break; }
      }
    }
    var byKey = {};
    if (!exact) {
      for (var bi = 0; bi < abr.brushes.length; bi++) {
        var bb = abr.brushes[bi];
        var bg = bb.group ? bb.group.join(" / ") : "";
        var key = bg + "\u0001" + bb.name;
        if (!byKey[key]) byKey[key] = bb;
      }
    }

    for (var i = 0; i < list.length; i++) {
      var dataBrush = exact ? abr.brushes[i] : byKey[(list[i].group || "未分组") + "\u0001" + list[i].name];
      if (!dataBrush && !exact) dataBrush = byKey[list[i].group + "\u0001" + list[i].name];
      list[i].thumb = renderBrushThumb(dataBrush, sampleMap);
      list[i].strokeThumb = renderBrushStrokeThumb(dataBrush, sampleMap);
    }
  }

  function createCanvas(w, h) {
    var c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    return c;
  }

  function paintAlphaToCanvas(canvas, alphaArr) {
    var ctx = canvas.getContext("2d");
    if (!ctx) return null;
    var w = canvas.width, h = canvas.height;
    var img = ctx.createImageData(w, h);
    var data = img.data;
    var n = Math.min(alphaArr.length, w * h);
    for (var i = 0, p = 0; i < n; i++, p += 4) {
      data[p] = 255;
      data[p + 1] = 255;
      data[p + 2] = 255;
      data[p + 3] = alphaArr[i];
    }
    ctx.putImageData(img, 0, 0);
    return ctx;
  }

  function canvasThumbUrl(alphaArr) {
    try {
      var c = createCanvas(THUMB_W, THUMB_H);
      if (!paintAlphaToCanvas(c, alphaArr)) return fallbackThumb();
      return c.toDataURL("image/png");
    } catch (e) {
      return fallbackThumb();
    }
  }

  function fallbackThumb() {
    if (fallbackThumbUrl) return fallbackThumbUrl;
    fallbackThumbUrl = canvasThumbUrl(renderComputedAlpha({ hardness: 0 }));
    return fallbackThumbUrl;
  }

  function fallbackStrokeThumb() {
    if (fallbackStrokeUrl) return fallbackStrokeUrl;
    try {
      var stamp = makeComputedStampCanvas({ hardness: 0.65 }, 46);
      fallbackStrokeUrl = stamp ? canvasStrokeUrl(stamp, 0.25) : fallbackThumb();
    } catch (e) {
      fallbackStrokeUrl = fallbackThumb();
    }
    return fallbackStrokeUrl;
  }

  function renderBrushThumb(b, sampleMap) {
    if (!b || !b.shape) return fallbackThumb();
    try {
      var shape = b.shape;
      if (shape.type === "sampled") {
        var sample = sampleMap[shape.sampledData];
        if (sample) return canvasThumbUrl(renderSampledAlpha(sample));
      } else if (shape.type === "computed") {
        return canvasThumbUrl(renderComputedAlpha(shape));
      } else if (shape.type === "dynamic" || shape.type === "tips") {
        return canvasThumbUrl(renderComputedAlpha({ hardness: 0.7 }));
      }
    } catch (e) {}
    return fallbackThumb();
  }

  function bilinearAlpha(alpha, w, h, fx, fy) {
    if (fx < 0 || fy < 0 || fx > w - 1 || fy > h - 1) return 0;
    var x0 = Math.floor(fx);
    var y0 = Math.floor(fy);
    var x1 = Math.min(w - 1, x0 + 1);
    var y1 = Math.min(h - 1, y0 + 1);
    var tx = fx - x0;
    var ty = fy - y0;
    var a = alpha[y0 * w + x0];
    var b = alpha[y0 * w + x1];
    var c = alpha[y1 * w + x0];
    var d = alpha[y1 * w + x1];
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  }

  // 将画笔原始 alpha 位图重采样到 dw×dh（放大双线性，缩小盒式采样最多 5×5）
  function resampleSampleAlpha(sample, dw, dh) {
    var bounds = sample.bounds || {};
    var w = bounds.w | 0;
    var h = bounds.h | 0;
    var alpha = sample.alpha;
    if (!(w > 0 && h > 0) || !(dw > 0 && dh > 0) || !alpha || alpha.length < w * h) return null;
    var out = new Uint8Array(dw * dh);
    var sx = dw / w;
    var sy = dh / h;
    var up = sx >= 1 && sy >= 1;
    for (var dy = 0; dy < dh; dy++) {
      for (var dx = 0; dx < dw; dx++) {
        var val;
        if (up) {
          val = bilinearAlpha(alpha, w, h, (dx + 0.5) / sx - 0.5, (dy + 0.5) / sy - 0.5);
        } else {
          var x0 = dx / sx, x1 = (dx + 1) / sx;
          var y0 = dy / sy, y1 = (dy + 1) / sy;
          var nx = Math.max(1, Math.min(5, Math.ceil(x1 - x0)));
          var ny = Math.max(1, Math.min(5, Math.ceil(y1 - y0)));
          var sum = 0, cnt = 0;
          for (var j = 0; j < ny; j++) {
            for (var i = 0; i < nx; i++) {
              var fx = x0 + (i + 0.5) * (x1 - x0) / nx - 0.5;
              var fy = y0 + (j + 0.5) * (y1 - y0) / ny - 0.5;
              sum += bilinearAlpha(alpha, w, h, fx, fy);
              cnt++;
            }
          }
          val = cnt ? sum / cnt : 0;
        }
        out[dy * dw + dx] = val < 1 ? 0 : Math.round(val);
      }
    }
    return out;
  }

  // 把画笔真实笔尖 alpha 位图放到 144×72 透明画布中央（白色笔尖）
  function renderSampledAlpha(sample) {
    var out = new Uint8Array(THUMB_W * THUMB_H);
    var bounds = sample.bounds || {};
    var w = bounds.w | 0;
    var h = bounds.h | 0;
    if (!(w > 0 && h > 0)) return out;
    var scale = Math.min((THUMB_W - 16) / w, (THUMB_H - 12) / h);
    if (scale > 4) scale = 4;
    var dw = Math.max(1, Math.round(w * scale));
    var dh = Math.max(1, Math.round(h * scale));
    var resized = resampleSampleAlpha(sample, dw, dh);
    if (!resized) return out;
    var ox = Math.floor((THUMB_W - dw) / 2);
    var oy = Math.floor((THUMB_H - dh) / 2);
    for (var y = 0; y < dh; y++) {
      for (var x = 0; x < dw; x++) {
        var v = resized[y * dw + x];
        if (v) out[(oy + y) * THUMB_W + (ox + x)] = v;
      }
    }
    return out;
  }

  function makeSampleStampCanvas(sample, maxDim) {
    var bounds = sample.bounds || {};
    var w = bounds.w | 0;
    var h = bounds.h | 0;
    if (!(w > 0 && h > 0)) return null;
    var scale = Math.min(maxDim / w, maxDim / h);
    if (scale > 4) scale = 4;
    var dw = Math.max(1, Math.round(w * scale));
    var dh = Math.max(1, Math.round(h * scale));
    var alpha = resampleSampleAlpha(sample, dw, dh);
    if (!alpha) return null;
    var c = createCanvas(dw, dh);
    return paintAlphaToCanvas(c, alpha) ? c : null;
  }

  function renderComputedAlpha(shape) {
    var out = new Uint8Array(THUMB_W * THUMB_H);
    var hard = shape && typeof shape.hardness === "number" ? shape.hardness : 0;
    if (hard > 1) hard = hard / 100;
    if (hard < 0) hard = 0;
    var cx = THUMB_W / 2;
    var cy = THUMB_H / 2;
    var r = 30;
    for (var y = 0; y < THUMB_H; y++) {
      for (var x = 0; x < THUMB_W; x++) {
        var dx = x + 0.5 - cx;
        var dy = y + 0.5 - cy;
        var d = Math.sqrt(dx * dx + dy * dy) / r;
        if (d >= 1) continue;
        var a;
        if (hard >= 0.99 || d <= hard) {
          a = 1;
        } else {
          var t = (d - hard) / (1 - hard);
          a = Math.pow(1 - t, 1.6);
        }
        out[y * THUMB_W + x] = Math.round(a * 255);
      }
    }
    return out;
  }

  function renderDiscAlpha(size, hard) {
    var out = new Uint8Array(size * size);
    if (hard > 1) hard = hard / 100;
    if (hard < 0) hard = 0;
    var c = size / 2;
    var r = size / 2 - 1;
    for (var y = 0; y < size; y++) {
      for (var x = 0; x < size; x++) {
        var dx = x + 0.5 - c;
        var dy = y + 0.5 - c;
        var d = Math.sqrt(dx * dx + dy * dy) / r;
        if (d >= 1) continue;
        var a;
        if (hard >= 0.99 || d <= hard) a = 1;
        else {
          var t = (d - hard) / (1 - hard);
          a = Math.pow(1 - t, 1.6);
        }
        out[y * size + x] = Math.round(a * 255);
      }
    }
    return out;
  }

  function makeComputedStampCanvas(shape, size) {
    var hard = shape && typeof shape.hardness === "number" ? shape.hardness : 0;
    var c = createCanvas(size, size);
    return paintAlphaToCanvas(c, renderDiscAlpha(size, hard)) ? c : null;
  }

  // 确定性伪随机：同一种画笔每次生成相同描边缩略图，不会每次刷新跳变
  function hashSeed(str) {
    var h = 2166136261;
    str = String(str || "");
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h >>> 0;
  }
  function makeRand(seed) {
    var s = seed >>> 0;
    return function () {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
  }

  // 描边缩略图：沿 S 形路径按画笔 spacing 盖印真实笔尖，并带入间距/散布/大小角度抖动，模拟 PS 里画出来的一笔
  function renderBrushStrokeThumb(b, sampleMap) {
    try {
      if (!b || !b.shape) return fallbackStrokeThumb();
      var shape = b.shape;
      var stamp = null;
      var spacing = 0.15;
      if (shape.type === "sampled") {
        var sample = sampleMap[shape.sampledData];
        if (sample) stamp = makeSampleStampCanvas(sample, 26);
        spacing = typeof shape.spacing === "number" ? shape.spacing : 0.15;
      } else if (shape.type === "computed") {
        stamp = makeComputedStampCanvas(shape, 30);
        spacing = typeof shape.spacing === "number" ? shape.spacing : 0.25;
      } else {
        stamp = makeComputedStampCanvas({ hardness: 0.65 }, 28);
      }
      if (!stamp) return fallbackStrokeThumb();
      if (!(spacing > 0)) spacing = 0.15;
      var opts = { seed: hashSeed((b.name || "") + "|" + shape.type) };
      var sd = b.shapeDynamics || {};
      if (sd.sizeDynamics && typeof sd.sizeDynamics.jitter === "number") {
        opts.sizeJitter = Math.max(0, Math.min(1, sd.sizeDynamics.jitter));
      }
      if (sd.angleDynamics && typeof sd.angleDynamics.jitter === "number") {
        opts.angleJitter = Math.max(0, Math.min(1, sd.angleDynamics.jitter));
      }
      if (b.scatter) {
        var scCount = typeof b.scatter.count === "number" ? Math.round(b.scatter.count) : 1;
        var scJit = b.scatter.scatterDynamics && typeof b.scatter.scatterDynamics.jitter === "number"
          ? b.scatter.scatterDynamics.jitter : 0;
        if (scCount > 1 || scJit > 0) {
          opts.scatterCount = Math.max(1, Math.min(6, scCount));
          opts.scatterJitter = Math.max(0, scJit);
          opts.scatterBothAxes = !!b.scatter.bothAxes;
        }
      }
      return canvasStrokeUrl(stamp, spacing, opts);
    } catch (e) {
      return fallbackStrokeThumb();
    }
  }

  function canvasStrokeUrl(stamp, spacing, opts) {
    try {
      opts = opts || {};
      var c = createCanvas(STROKE_W, STROKE_H);
      var ctx = c.getContext("2d");
      if (!ctx) return fallbackStrokeThumb();
      var sw = stamp.width;
      var sh = stamp.height;
      var maxDim = Math.max(sw, sh);
      var scatterCount = opts.scatterCount || 1;
      var scatterRadius = 0;
      if (opts.scatterJitter > 0) {
        scatterRadius = Math.min(20, Math.max(4, opts.scatterJitter * maxDim * 0.22));
      }
      var step = maxDim * spacing;
      // 散布型画笔如果还按普通间距密排，所有印子会糊成一条实心粗线；拉开落点并配合散布偏移才像喷溅
      if (scatterRadius > 0) {
        var minStep = maxDim * (0.14 + 0.09 * Math.min(3, opts.scatterJitter));
        if (step < minStep) step = minStep;
      }
      if (!(step > 1.5)) step = 1.5;
      var startX = 10 + sw * 0.15;
      var endX = STROKE_W - 10 - sw * 0.15;
      if (endX <= startX) endX = startX + 1;
      var span = endX - startX;
      var count = Math.floor(span / step) + 1;
      if (count < 2) count = 2;
      if (count > 180) {
        count = 180;
        step = span / (count - 1);
      }
      var rand = makeRand(opts.seed || 1);
      var sizeJitter = opts.sizeJitter || 0;
      var angleJitter = opts.angleJitter || 0;
      for (var i = 0; i < count; i++) {
        var t = count > 1 ? i / (count - 1) : 0.5;
        var x = startX + i * step;
        var y = STROKE_H / 2 + Math.sin(t * Math.PI * 2) * 9;
        var k = 0.4 + 0.6 * Math.pow(Math.sin(Math.PI * t), 0.7);
        for (var j = 0; j < scatterCount; j++) {
          var dx = 0, dy = 0;
          if (scatterRadius > 0) {
            var rnd = rand() * 2 - 1;
            if (opts.scatterBothAxes) {
              var ang = rand() * Math.PI * 2;
              dx = Math.cos(ang) * rnd * scatterRadius;
              dy = Math.sin(ang) * rnd * scatterRadius;
            } else {
              dx = (rand() * 2 - 1) * scatterRadius * 0.35;
              dy = rnd * scatterRadius;
            }
          }
          var sj = 1 - sizeJitter * rand() * 0.8;
          var sc = k * sj;
          var dw = sw * sc, dh = sh * sc;
          var angJ = angleJitter > 0 ? (rand() * 2 - 1) * Math.PI * angleJitter : 0;
          if (angJ) {
            ctx.save();
            ctx.translate(x + dx, y + dy);
            ctx.rotate(angJ);
            ctx.drawImage(stamp, -dw / 2, -dh / 2, dw, dh);
            ctx.restore();
          } else {
            ctx.drawImage(stamp, x + dx - dw / 2, y + dy - dh / 2, dw, dh);
          }
          // 未开启散布时，一个落点只盖一个印；开启后按画笔的散布数量重复盖印
          if (scatterRadius <= 0 && scatterCount <= 1) break;
        }
      }
      return c.toDataURL("image/png");
    } catch (e) {
      // 注意：这里不能回调 fallbackStrokeThumb（它内部也会调用本函数，极端异常时会互相递归）
      return fallbackThumb();
    }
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
    if (brushSideList) brushSideList.innerHTML = "";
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
    var g = state.group || "";
    var out = [];
    for (var i = 0; i < state.all.length; i++) {
      var it = state.all[i];
      var grp = groupOf(it);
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

  function makeThumbBlock(src, extraClass) {
    var thumb = document.createElement("div");
    thumb.className = "brush-thumb" + (extraClass ? " " + extraClass : "");
    var img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    img.src = src;
    thumb.appendChild(img);
    return thumb;
  }

  function buildCard(item) {
    var v = state.views;
    var card = document.createElement("div");
    card.className = "brush-card";
    card.setAttribute("data-i", String(item.i));
    card.setAttribute("data-path", item.path);
    card.setAttribute("data-name", item.name);
    card.title = item.name + (item.group ? "（" + item.group + "）" : "");

    var hasThumb = false;
    if (v.tip) {
      card.appendChild(makeThumbBlock(item.thumb || fallbackThumb(), "brush-thumb-tip"));
      hasThumb = true;
    }
    if (v.stroke) {
      card.appendChild(makeThumbBlock(item.strokeThumb || fallbackStrokeThumb(), "brush-thumb-stroke"));
      hasThumb = true;
    }
    if (v.name) {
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
      if (!hasThumb) card.classList.add("name-only");
    }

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
    var name = card.getAttribute("data-name") || (nameEl ? nameEl.textContent : path);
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
      if (bridge.toast) bridge.toast("已在 PS 中切换到画笔：" + name);
    } catch (err) {
      var msg = (err && err.message) ? err.message : String(err);
      if (bridge && bridge.toast) bridge.toast("切换画笔失败：" + msg, true);
    } finally {
      state.selecting = false;
      card.classList.remove("busy");
    }
  }

  /* ---------------- 事件绑定 & 初始化 ---------------- */
  if (searchInput) {
    searchInput.addEventListener("input", function () { renderGrid(); });
  }
  if (refreshBtn) {
    refreshBtn.addEventListener("click", function () { loadBrushes(true); });
  }

  loadPrefs();
  renderGroupUI();
})();