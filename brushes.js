/* ============================================================
   MuMu助手 — 画笔库（独立板块）
   - 从 Photoshop 读取当前画笔预设树（分组 + 名称 + 索引）
   - 读取当前 Photoshop 的 Brushes.psp，解析每支画笔的真实笔尖数据并绘制缩略图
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

  var THUMB_W = 144;
  var THUMB_H = 72;
  var fallbackThumbUrl = "";

  var state = {
    loaded: false,
    loading: false,
    selecting: false,
    error: "",
    thumbError: "",
    all: [],
    activePath: "",
    activeName: ""
  };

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
        thumb: ""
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

      // 真实缩略图：读取 Photoshop 当前画笔数据文件并解析；失败时降级为中性圆点，不影响列表和点击切换
      state.thumbError = "";
      try {
        await attachRealThumbs(list);
      } catch (eThumb) {
        state.thumbError = (eThumb && eThumb.message) ? eThumb.message : String(eThumb);
        for (var fi = 0; fi < list.length; fi++) list[fi].thumb = fallbackThumb();
      }

      state.all = list;
      state.loaded = true;
      buildGroupOptions();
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
    if (prev && seen[prev]) groupSel.value = prev;
  }

  /* ---------------- 真实缩略图：读取 Brushes.psp + 绘制真实笔尖 ---------------- */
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

    // 正常情况下 Brushes.psp 的画笔顺序/分组/名称与 Photoshop 画笔面板完全一致；
    // 如果不一致（例如刚导入还没落盘），按“分组 + 名称”兜底匹配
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
    }
  }

  function fallbackThumb() {
    if (fallbackThumbUrl) return fallbackThumbUrl;
    fallbackThumbUrl = canvasThumbUrl(renderComputedAlpha({ hardness: 0 }));
    return fallbackThumbUrl;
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
        return canvasThumbUrl(renderGenericAlpha(shape));
      }
    } catch (e) {
      // 单支画笔解析失败不影响其他画笔
    }
    return fallbackThumb();
  }

  function canvasThumbUrl(alphaArr) {
    try {
      var c = document.createElement("canvas");
      c.width = THUMB_W;
      c.height = THUMB_H;
      var ctx = c.getContext("2d");
      if (!ctx) return fallbackThumb();
      var img = ctx.createImageData(THUMB_W, THUMB_H);
      var data = img.data;
      for (var i = 0, p = 0; i < alphaArr.length && p < data.length; i++, p += 4) {
        data[p] = 255;
        data[p + 1] = 255;
        data[p + 2] = 255;
        data[p + 3] = alphaArr[i];
      }
      ctx.putImageData(img, 0, 0);
      return c.toDataURL("image/png");
    } catch (e) {
      return fallbackThumb();
    }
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

  // 把画笔真实笔尖 alpha 位图缩放到 144×72 透明画布（白色笔尖）
  function renderSampledAlpha(sample) {
    var out = new Uint8Array(THUMB_W * THUMB_H);
    var bounds = sample.bounds || {};
    var w = bounds.w | 0;
    var h = bounds.h | 0;
    var alpha = sample.alpha;
    if (!(w > 0 && h > 0) || !alpha || alpha.length < w * h) return out;

    var maxW = THUMB_W - 16;
    var maxH = THUMB_H - 12;
    var scale = Math.min(maxW / w, maxH / h);
    if (scale > 4) scale = 4; // 小笔尖最多放大 4 倍，避免过度失真
    var dw = Math.max(1, Math.round(w * scale));
    var dh = Math.max(1, Math.round(h * scale));
    var ox = Math.floor((THUMB_W - dw) / 2);
    var oy = Math.floor((THUMB_H - dh) / 2);

    for (var dy = 0; dy < dh; dy++) {
      for (var dx = 0; dx < dw; dx++) {
        var val;
        if (scale >= 1) {
          // 放大：双线性插值，边缘平滑
          val = bilinearAlpha(alpha, w, h, (dx + 0.5) / scale - 0.5, (dy + 0.5) / scale - 0.5);
        } else {
          // 缩小：像素区域盒式采样（最多 5×5），避免大图缩小时的锯齿/漏细节
          var sx0 = dx / scale;
          var sx1 = (dx + 1) / scale;
          var sy0 = dy / scale;
          var sy1 = (dy + 1) / scale;
          var nx = Math.max(1, Math.min(5, Math.ceil(sx1 - sx0)));
          var ny = Math.max(1, Math.min(5, Math.ceil(sy1 - sy0)));
          var sum = 0;
          var cnt = 0;
          for (var j = 0; j < ny; j++) {
            for (var i = 0; i < nx; i++) {
              var fx = sx0 + (i + 0.5) * (sx1 - sx0) / nx - 0.5;
              var fy = sy0 + (j + 0.5) * (sy1 - sy0) / ny - 0.5;
              sum += bilinearAlpha(alpha, w, h, fx, fy);
              cnt++;
            }
          }
          val = cnt ? sum / cnt : 0;
        }
        if (val < 1) continue;
        out[(oy + dy) * THUMB_W + (ox + dx)] = Math.round(val);
      }
    }
    return out;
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

  // 兼容旧版 ABR 可能出现的动态/可腐蚀笔尖：画一个中性圆点（当前 PS 默认画笔里没有这两种）
  function renderGenericAlpha(shape) {
    return renderComputedAlpha({ hardness: 0.7 });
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
    var img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    img.src = item.thumb || fallbackThumb();
    thumb.appendChild(img);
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

      if (bridge.toast) bridge.toast("已在 PS 中切换到画笔：" + name);
    } catch (err) {
      var msg = (err && err.message) ? err.message : String(err);
      if (bridge && bridge.toast) bridge.toast("切换画笔失败：" + msg, true);
    } finally {
      state.selecting = false;
      card.classList.remove("busy");
    }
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