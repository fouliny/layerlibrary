/* ============================================================
   MuMu助手 — 画笔库（独立板块）
   - 从 Photoshop 读取当前画笔预设树（分组 + 名称 + 索引）
   - 读取当前 Photoshop 的 Brushes.psp，解析真实笔尖数据，绘制「笔尖 / 描边」缩略图
   - 显示方式：笔尖 / 描边 / 名称 可多选组合，至少保留一种，默认「笔尖」，记住选择
   - 分类：宽面板左侧分组栏（和素材库分类栏同位置/同宽），窄面板收起为工具栏下拉
   - 缩略图大小滑块可调并记住
   - 点击画笔：在 PS 中切换到对应画笔
   - 分组右键：重命名（调用 PS 原生 rename）、导出分组（裁剪 Brushes.psp 生成 .abr）、删除分组（调用 PS 原生 delete）
   - 支持选择 .abr 文件导入到 Photoshop，导入后刷新列表并复用导入文件里的真实笔尖/描边数据
   - 画笔卡片支持同一分组内拖动排序，右键可删除单支画笔（调用 PS 原生 delete）；查重后右键重复画笔可「删除重复画笔」（保留当前这支，批量删除其他重复项）；跨分组移动功能已取消
   - 多选：点击标题行「多选」或 Ctrl/⌘ 点击本地画笔卡片勾选，支持「全选当前」列表、「删除所选」批量删除（PSL_DeleteBrushes 一次读树倒序删除），共享画笔只读不可选；选中状态可跨分组保留
   - 面板启动固定进入素材库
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
  var brushCtxMenu = document.getElementById("brushCtxMenu");
  var brushItemCtxMenu = document.getElementById("brushItemCtxMenu");
  var viewToggles = document.getElementById("brushViewToggles");
  var searchInput = document.getElementById("brushSearchInput");
  var refreshBtn = document.getElementById("brushRefreshBtn");
  var importBtn = document.getElementById("brushImportBtn");
  var dedupBtn = document.getElementById("brushDedupBtn");
  var multiBtn = document.getElementById("brushMultiBtn");
  var multiBar = document.getElementById("brushMultiBar");
  var multiCountEl = document.getElementById("brushMultiCount");
  var multiAllBtn = document.getElementById("brushMultiAllBtn");
  var multiDeleteBtn = document.getElementById("brushMultiDeleteBtn");
  var multiCancelBtn = document.getElementById("brushMultiCancelBtn");
  var brushSettingsBtn = document.getElementById("brushSettingsBtn");
  var brushSetMask = document.getElementById("brushSetMask");
  var brushSetSaveDir = document.getElementById("brushSetSaveDir");
  var brushSetSaveBrowse = document.getElementById("brushSetSaveBrowse");
  var brushSetSaveOpen = document.getElementById("brushSetSaveOpen");
  var brushSetShared = document.getElementById("brushSetShared");
  var brushSharedSyncBtn = document.getElementById("brushSharedSyncBtn");
  var brushSharedOpenBtn = document.getElementById("brushSharedOpenBtn");
  var brushCachePathEl = document.getElementById("brushCachePath");
  var brushCacheSummary = document.getElementById("brushCacheSummary");
  var brushCacheOpenBtn = document.getElementById("brushCacheOpenBtn");
  var brushCacheClearBtn = document.getElementById("brushCacheClearBtn");
  var brushCacheStatus = document.getElementById("brushCacheStatus");
  var brushSharedStatus = document.getElementById("brushSharedStatus");
  var brushSharedSummary = document.getElementById("brushSharedSummary");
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
  var LS_ORDER = "mumu_brush_order_v1";
  var LS_MODE = "mumu_active_mode_v1";
  var SHARED_GROUP_PREFIX = "共享 · ";

  var fallbackThumbUrl = "";
  var fallbackStrokeUrl = "";

  var state = {
    loaded: false,
    loading: false,
    selecting: false,
    renaming: false,
    exporting: false,
    importing: false,
    deleting: false,
    publishing: false,
    moving: false,
    dedupMode: false,
    dedupBusy: false,
    duplicateKeys: {},
    duplicatePeers: {},
    multiMode: false,
    selectedKeys: {},
    dupGroupCount: 0,
    dupBrushCount: 0,
    clearingCache: false,
    sharedSyncing: false,
    sharedItemsLoading: false,
    sharedItemsReady: false,
    sharedItemsToken: 0,
    lastSharedPsStats: null,
    localThumbState: "",
    localThumbToken: 0,
    localThumbPromise: null,
    hostTreeQueried: false,
    thumbCache: {},
    localListMeta: [],
    saveDir: "",
    sharedPath: "",
    sharedManifest: null,
    sharedMappings: {},
    localAll: [],
    sharedAll: [],
    importedThumbSets: [],
    importedThumbCacheLoaded: false,
    ctxGroup: "",
    ctxBrush: null,
    error: "",
    thumbError: "",
    all: [],
    groups: [],
    group: "",
    groupOrderOverride: null,
    activePath: "",
    activeKey: "",
    activeName: "",
    views: { tip: true, stroke: false, name: false },
    brushSize: SIZE_DEFAULT
  };

  // 已解析的 Brushes.psp 缓存（按路径 + 大小 + 修改时间失效），避免每次刷新/同步都重新读盘解析
  var _localAbrCache = { sig: "", abr: null, sampleMap: null };
  // 已解析的共享画笔包缓存（按包 id + hash + 文件大小/时间复用）
  var _sharedAbrCache = {};

  function lsGet(k) {
    try { return window.localStorage.getItem(k); } catch (e) { return null; }
  }
  function lsSet(k, v) {
    try { window.localStorage.setItem(k, v); } catch (e) {}
  }
  function groupOf(it) { return it.group || "未分组"; }

  /* ---------------- 自定义排序：按分组记住拖动后的卡片顺序 ---------------- */
  function loadOrders() {
    try {
      var raw = lsGet(LS_ORDER);
      if (!raw) return {};
      var obj = JSON.parse(raw);
      if (!obj || typeof obj !== "object" || Object.prototype.toString.call(obj) === "[object Array]") return {};
      return obj;
    } catch (e) { return {}; }
  }
  function saveOrders(orders) {
    try { lsSet(LS_ORDER, JSON.stringify(orders || {})); } catch (e) {}
  }
  function itemOrderKey(it) {
    return String(it && it.name != null ? it.name : "");
  }
  function applySavedOrder(list) {
    var orders = loadOrders();
    var positions = {};
    var order = [];
    for (var i = 0; i < list.length; i++) {
      var g = groupOf(list[i]);
      if (!positions[g]) { positions[g] = []; order.push(g); }
      positions[g].push(i);
    }
    for (var k = 0; k < order.length; k++) {
      var grp = order[k];
      var saved = orders[grp];
      var pos = positions[grp];
      if (!saved || !saved.length || pos.length < 2) continue;
      var remain = [];
      for (var p = 0; p < pos.length; p++) remain.push(list[pos[p]]);
      var used = [];
      for (var u = 0; u < remain.length; u++) used.push(false);
      var ordered = [];
      for (var s = 0; s < saved.length; s++) {
        var want = String(saved[s]);
        for (var r = 0; r < remain.length; r++) {
          if (!used[r] && itemOrderKey(remain[r]) === want) {
            used[r] = true;
            ordered.push(remain[r]);
            break;
          }
        }
      }
      for (var r2 = 0; r2 < remain.length; r2++) {
        if (!used[r2]) ordered.push(remain[r2]);
      }
      for (var q = 0; q < pos.length; q++) list[pos[q]] = ordered[q];
    }
    return list;
  }
  function saveGroupOrder(group) {
    var orders = loadOrders();
    var keys = [];
    for (var i = 0; i < state.all.length; i++) {
      if (groupOf(state.all[i]) === group) keys.push(itemOrderKey(state.all[i]));
    }
    orders[group] = keys;
    saveOrders(orders);
  }
  function removeGroupOrder(group) {
    var orders = loadOrders();
    if (Object.prototype.hasOwnProperty.call(orders, group)) {
      delete orders[group];
      saveOrders(orders);
    }
  }
  function renameGroupOrder(oldLabel, newLabel) {
    if (!oldLabel || !newLabel || oldLabel === newLabel) return;
    var orders = loadOrders();
    if (Object.prototype.hasOwnProperty.call(orders, oldLabel)) {
      orders[newLabel] = orders[oldLabel];
      delete orders[oldLabel];
      saveOrders(orders);
    }
    if (state.groupOrderOverride && state.groupOrderOverride.length) {
      var next = [];
      for (var i = 0; i < state.groupOrderOverride.length; i++) {
        var g = state.groupOrderOverride[i];
        if (g === oldLabel) next.push(newLabel);
        else if (g.indexOf(oldLabel + " / ") === 0) next.push(newLabel + g.slice(oldLabel.length));
        else next.push(g);
      }
      state.groupOrderOverride = next;
    }
  }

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

    // 按用户要求：每次打开面板固定进入素材库，不再记忆上次停留在哪个板块
    return "assets";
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

  /* ---------------- 板块显示（由 main.js 统一切换） ---------------- */
  function setVisible(on) {
    var isBrush = !!on;
    if (!isBrush && state.multiMode) setMultiMode(false);
    brushView.hidden = !isBrush;
    if (!isBrush) {
      if (brushGroupMenu) brushGroupMenu.hidden = true;
      if (brushCtxMenu) brushCtxMenu.hidden = true;
      if (brushItemCtxMenu) brushItemCtxMenu.hidden = true;
      return;
    }
    if (!state.loaded && !state.loading) {
      loadBrushes(false);
    } else if (state.loaded) {
      renderGroupUI();
      // 切回画笔库时保留已渲染的卡片，只有空网格才重建，避免来回切板块重复创建几百张卡片
      if (!grid || !grid.children || !grid.children.length) renderGrid();
    }
    ensureSharedItemsLoaded();
  }

  // 供 main.js（统一板块切换 / 按需加载后）调用
  window.MumuBrushLibrary = { setVisible: setVisible };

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
    var isShared = name && name.indexOf(SHARED_GROUP_PREFIX) === 0;
    row.className = "dd-item brush-group-item" + (isShared ? " shared" : "") + (state.group === name ? " active" : "");
    row.setAttribute("data-group", name);
    row.setAttribute("data-shared", isShared ? "1" : "0");
    row.title = name
      ? (isShared
        ? (label + "\n共享画笔分组（只读）")
        : (label + "\n右键：重命名 / 导出 / 发布到共享 / 删除分组"))
      : label;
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
    // 默认顺序完全按 Photoshop 画笔树返回的分组顺序；
    // 只有跨分组移动这种由插件重建 Photoshop 分组的操作，会临时保留移动前的侧栏分组顺序，
    // 避免 Photoshop 把重建后的顶层分组挪到列表末尾导致侧栏分组乱跳。
    var finalOrder = [];
    var seen = {};
    if (state.groupOrderOverride && state.groupOrderOverride.length) {
      for (var ov = 0; ov < state.groupOrderOverride.length; ov++) {
        var og = state.groupOrderOverride[ov];
        if (map[og] && !seen[og]) { seen[og] = true; finalOrder.push(og); }
      }
    }
    for (var j = 0; j < order.length; j++) {
      if (!seen[order[j]]) { seen[order[j]] = true; finalOrder.push(order[j]); }
    }
    state.groups = [];
    for (var k = 0; k < finalOrder.length; k++) {
      state.groups.push({ name: finalOrder[k], count: map[finalOrder[k]] });
    }
    if (state.group && !map[state.group]) {
      // 共享画笔还在后台解析时，先保留上次选中的共享分组，等解析完再决定是否存在
      if (!(state.sharedItemsLoading && state.group.indexOf(SHARED_GROUP_PREFIX) === 0)) {
        state.group = "";
        lsSet(LS_GROUP, "");
      }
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

  /* ---------------- 右键菜单：分组 / 单支画笔 ---------------- */
  function hideBrushCtx() {
    if (brushCtxMenu) brushCtxMenu.hidden = true;
    if (brushItemCtxMenu) brushItemCtxMenu.hidden = true;
    state.ctxGroup = "";
    state.ctxBrush = null;
  }

  function placeCtxMenu(menu, x, y, fallbackW, fallbackH) {
    if (!menu) return;
    menu.hidden = false;
    var w = menu.offsetWidth || fallbackW || 178;
    var h = menu.offsetHeight || fallbackH || 76;
    var maxL = (window.innerWidth || 400) - w - 4;
    var maxT = (window.innerHeight || 600) - h - 4;
    var l = Math.max(4, Math.min(x, Math.max(4, maxL)));
    var t = Math.max(4, Math.min(y, Math.max(4, maxT)));
    menu.style.left = l + "px";
    menu.style.top = t + "px";
  }

  function showBrushCtx(groupLabel, x, y) {
    if (!brushCtxMenu || !groupLabel) return;
    state.ctxGroup = groupLabel;
    placeCtxMenu(brushCtxMenu, x, y, 178, 76);
  }

  function showBrushItemCtx(item, x, y) {
    if (!brushItemCtxMenu || !item) return;
    state.ctxBrush = item;
    var dupRow = document.getElementById("brushItemDeleteDup");
    if (dupRow) {
      var itemKey = item.key || item.path || "";
      var peers = (state.dedupMode && state.duplicatePeers && state.duplicatePeers[itemKey]) ? state.duplicatePeers[itemKey] : null;
      var showDup = !!(item.source === "local" && peers && peers.length);
      dupRow.hidden = !showDup;
      if (showDup) {
        var localCount = 0, sharedCount = 0;
        for (var pi = 0; pi < peers.length; pi++) {
          if (peers[pi] && peers[pi].source === "local") localCount++;
          else sharedCount++;
        }
        var lbl = document.getElementById("brushItemDeleteDupLabel");
        if (lbl) lbl.textContent = localCount > 0 ? ("删除重复画笔（其余 " + localCount + " 支）…") : "删除重复画笔（共享只读）";
        dupRow.title = localCount > 0
          ? ("保留当前这支，删除其余 " + localCount + " 支重复画笔" + (sharedCount > 0 ? "；另有 " + sharedCount + " 支共享画笔只读不删" : ""))
          : "其余重复项都是共享画笔（只读），无法删除";
      } else {
        dupRow.title = "";
      }
    }
    placeCtxMenu(brushItemCtxMenu, x, y, 200, 72);
  }

  function onBrushGroupContextMenu(e) {
    var row = e.target && e.target.closest ? e.target.closest(".dd-item") : null;
    if (!row) return;
    var g = row.getAttribute("data-group");
    if (!g) return; // 全部分组不弹右键菜单
    if (g.indexOf(SHARED_GROUP_PREFIX) === 0) {
      if (e.preventDefault) e.preventDefault();
      hideBrushCtx();
      return;
    }
    if (e.preventDefault) e.preventDefault();
    if (e.stopPropagation) e.stopPropagation();
    hideBrushCtx();
    if (brushGroupMenu) brushGroupMenu.hidden = true;
    showBrushCtx(g, e.clientX || 0, e.clientY || 0);
  }
  if (brushSideList) brushSideList.addEventListener("contextmenu", onBrushGroupContextMenu);
  if (brushGroupMenu) brushGroupMenu.addEventListener("contextmenu", onBrushGroupContextMenu);
  if (brushCtxMenu) {
    brushCtxMenu.addEventListener("contextmenu", function (e) {
      if (e.preventDefault) e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
    });
    brushCtxMenu.addEventListener("click", function (e) {
      var item = e.target && e.target.closest ? e.target.closest(".ctx-item[data-brush-act]") : null;
      if (!item) return;
      var act = item.getAttribute("data-brush-act");
      var g = state.ctxGroup;
      hideBrushCtx();
      if (!g) return;
      if (act === "rename") renameBrushGroup(g);
      else if (act === "export") exportBrushGroup(g);
      else if (act === "publish") publishBrushGroup(g);
      else if (act === "uploadShared") uploadBrushGroupToShared(g);
      else if (act === "delete") deleteBrushGroup(g);
    });
  }
  if (brushItemCtxMenu) {
    brushItemCtxMenu.addEventListener("contextmenu", function (e) {
      if (e.preventDefault) e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
    });
    brushItemCtxMenu.addEventListener("click", function (e) {
      var row = e.target && e.target.closest ? e.target.closest(".ctx-item[data-brush-item-act]") : null;
      if (!row) return;
      var act = row.getAttribute("data-brush-item-act");
      var it = state.ctxBrush;
      hideBrushCtx();
      if (act === "delete" && it) deleteBrushItem(it);
      else if (act === "deleteDuplicates" && it) deleteDuplicateBrushes(it);
    });
  }
  if (grid) {
    grid.addEventListener("contextmenu", function (e) {
      var card = e.target && e.target.closest ? e.target.closest(".brush-card") : null;
      if (!card) return;
      var it = card.__brushItem;
      if (!it) return;
      if (e.preventDefault) e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
      hideBrushCtx();
      if (it.source !== "local") {
        if (bridge && bridge.toast) bridge.toast("共享画笔只读，不能删除", true);
        return;
      }
      showBrushItemCtx(it, e.clientX || 0, e.clientY || 0);
    });
  }
  document.addEventListener("click", function (e) {
    var t = e.target;
    if (brushCtxMenu && !brushCtxMenu.hidden && t && brushCtxMenu.contains && brushCtxMenu.contains(t)) return;
    if (brushItemCtxMenu && !brushItemCtxMenu.hidden && t && brushItemCtxMenu.contains && brushItemCtxMenu.contains(t)) return;
    if ((brushCtxMenu && !brushCtxMenu.hidden) || (brushItemCtxMenu && !brushItemCtxMenu.hidden)) hideBrushCtx();
  });
  document.addEventListener("contextmenu", function (e) {
    var t = e.target;
    if (brushCtxMenu && !brushCtxMenu.hidden && t && brushCtxMenu.contains && brushCtxMenu.contains(t)) return;
    if (brushItemCtxMenu && !brushItemCtxMenu.hidden && t && brushItemCtxMenu.contains && brushItemCtxMenu.contains(t)) return;
    if (t && t.closest && t.closest(".brush-group-item")) return;
    if (t && t.closest && t.closest(".brush-card")) return;
    hideBrushCtx();
  });
  document.addEventListener("keydown", function (e) {
    if (e && e.key === "Escape") {
      hideBrushCtx();
      if (brushSetMask && !brushSetMask.hidden) closeBrushSettings();
    }
  });
  window.addEventListener("resize", hideBrushCtx);

  /* ---------------- 跨分组查重 ---------------- */
  function updateDedupButton(label) {
    if (!dedupBtn) return;
    if (label) {
      dedupBtn.textContent = label;
    } else if (state.dedupBusy) {
      dedupBtn.textContent = "查重中…";
    } else if (state.dedupMode) {
      dedupBtn.textContent = "取消查重";
    } else {
      dedupBtn.textContent = "查重";
    }
    dedupBtn.classList.toggle("active", !!(state.dedupMode && !state.dedupBusy));
    dedupBtn.disabled = !!state.dedupBusy;
  }

  function clearDedupState() {
    state.dedupMode = false;
    state.duplicateKeys = {};
    state.duplicatePeers = {};
    state.dupGroupCount = 0;
    state.dupBrushCount = 0;
    updateDedupButton();
  }

  /* ---------------- 多选（本地画笔可勾选，批量删除） ---------------- */
  function brushKeyOf(it) {
    return it ? String(it.key || it.path || "") : "";
  }

  function pruneSelectedKeys() {
    var valid = {};
    if (state.selectedKeys) {
      for (var i = 0; i < state.all.length; i++) {
        var it = state.all[i];
        if (!it || it.source !== "local") continue;
        var k = brushKeyOf(it);
        if (k && state.selectedKeys[k]) valid[k] = true;
      }
    }
    state.selectedKeys = valid;
  }

  function getSelectedLocalItems() {
    var out = [];
    for (var i = 0; i < state.all.length; i++) {
      var it = state.all[i];
      if (!it || it.source !== "local") continue;
      var k = brushKeyOf(it);
      if (k && state.selectedKeys[k]) out.push(it);
    }
    return out;
  }

  function updateMultiUI() {
    var selected = getSelectedLocalItems();
    var n = selected.length;
    if (multiCountEl) multiCountEl.textContent = "已选 " + n + " 支";
    if (multiDeleteBtn) {
      multiDeleteBtn.disabled = !!(state.deleting || state.dedupBusy || !n);
      multiDeleteBtn.textContent = n > 0 ? ("删除所选（" + n + " 支）…") : "删除所选…";
    }
    if (multiAllBtn) {
      var items = filtered();
      var localCount = 0, selectedCount = 0;
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (!it || it.source !== "local") continue;
        localCount++;
        var k = brushKeyOf(it);
        if (k && state.selectedKeys[k]) selectedCount++;
      }
      multiAllBtn.disabled = !!(state.deleting || !localCount);
      multiAllBtn.textContent = (localCount > 0 && selectedCount === localCount) ? "取消全选当前" : "全选当前";
    }
  }

  function updateMultiModeUI() {
    if (grid) {
      if (grid.classList && grid.classList.toggle) grid.classList.toggle("multi-select", !!state.multiMode);
    }
    if (multiBtn) {
      if (multiBtn.classList && multiBtn.classList.toggle) multiBtn.classList.toggle("active", !!state.multiMode);
      multiBtn.textContent = state.multiMode ? "退出多选" : "多选";
      multiBtn.disabled = !!(state.deleting || state.dedupBusy);
    }
    if (multiBar) multiBar.hidden = !state.multiMode;
    if (!state.multiMode && grid) {
      var cards = grid.querySelectorAll(".brush-card.selected");
      for (var i = 0; i < cards.length; i++) {
        if (cards[i].classList) cards[i].classList.remove("selected");
      }
    }
    updateMultiUI();
  }

  function setMultiMode(on) {
    on = !!on;
    if (state.multiMode === on) { updateMultiModeUI(); return; }
    state.multiMode = on;
    if (!on) state.selectedKeys = {};
    updateMultiModeUI();
  }

  function syncCardSelection(card) {
    if (!card || !card.classList) return;
    var item = card.__brushItem;
    var key = item ? brushKeyOf(item) : (card.getAttribute("data-key") || "");
    var selected = !!(state.multiMode && key && state.selectedKeys && state.selectedKeys[key]);
    card.classList.toggle("selected", selected);
  }

  function toggleBrushSelection(card) {
    if (!card || state.deleting) return;
    var item = card.__brushItem;
    if (!item) return;
    if (item.source !== "local") {
      if (bridge && bridge.toast) bridge.toast("共享画笔只读，不能选择删除", true);
      return;
    }
    var key = brushKeyOf(item);
    if (!key) return;
    if (state.selectedKeys[key]) delete state.selectedKeys[key];
    else state.selectedKeys[key] = true;
    syncCardSelection(card);
    updateMultiUI();
  }

  function toggleSelectAllVisible() {
    if (state.deleting) return;
    var items = filtered();
    var locals = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (it && it.source === "local" && brushKeyOf(it)) locals.push(it);
    }
    if (!locals.length) return;
    var allSelected = true;
    for (var j = 0; j < locals.length; j++) {
      if (!state.selectedKeys[brushKeyOf(locals[j])]) { allSelected = false; break; }
    }
    for (var k = 0; k < locals.length; k++) {
      var key = brushKeyOf(locals[k]);
      if (allSelected) delete state.selectedKeys[key];
      else state.selectedKeys[key] = true;
    }
    if (grid) {
      var cards = grid.querySelectorAll(".brush-card");
      for (var c = 0; c < cards.length; c++) syncCardSelection(cards[c]);
    }
    updateMultiUI();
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
    var showLoading = manual || !state.loaded;
    if (showLoading) renderLoading();
    if (manual) {
      state.thumbCache = {};
      // 手动刷新/正常重新加载时完全以 Photoshop 当前分组顺序为准
      state.groupOrderOverride = null;
    } else {
      // 删除/移动/刷新后列表已变化，清掉本地缩略图旧缓存（含之前的占位图），重新按新列表匹配
      try { clearThumbCachePrefix("local:"); } catch (eClr) {}
    }

    try {
      if (!bridge || !bridge.evalScript) throw new Error("面板桥接未就绪，请重载面板");
      if (bridge.mock) throw new Error("画笔库需要在 Photoshop 面板中使用");

      if (bridge.ensureHost) {
        try { await bridge.ensureHost(); } catch (eHost) {}
      }
      // 手动刷新才强制重新读取 Photoshop 画笔树；面板打开/切板块优先复用宿主缓存，
      // 首次没有缓存时宿主会自动读取一次，之后重载面板也不用再等巨量画笔 JSON
      var forceTree = !!manual;
      var res = await bridge.evalScript(forceTree ? "PSL_GetBrushPresets(true)" : "PSL_GetBrushPresets()", 15000);
      state.hostTreeQueried = true;
      var raw = bridge.payload ? bridge.payload(res) : res;
      var list = parseBrushList(raw);
      for (var li = 0; li < list.length; li++) {
        list[li].source = "local";
        list[li].key = localItemKey(list[li]);
      }

      state.thumbError = "";
      state.localThumbState = "loading";
      var thumbToken = ++state.localThumbToken;
      applySavedOrder(list);
      state.localAll = list;
      state.localListMeta = list;
      state.loaded = true;
      rebuildMergedState();
      if (manual && bridge.toast) {
        bridge.toast("已刷新画笔列表（" + state.all.length + " 支）");
      }
      // 缩略图数据源（Brushes.psp）改为后台异步加载：先显示列表和占位缩略图，不再卡在“正在读取”
      scheduleLocalThumbData(list, thumbToken);
    } catch (err) {
      state.error = (err && err.message) ? err.message : String(err);
      renderError(state.error);
    } finally {
      state.loading = false;
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  function scheduleLocalThumbData(list, token) {
    var task = (async function () {
      try {
        await attachRealThumbs(list);
        if (token !== state.localThumbToken) return;
        state.localThumbState = "ready";
        state.thumbError = "";
        refreshLoadedThumbs();
      } catch (eThumb) {
        if (token !== state.localThumbToken) return;
        state.localThumbState = "error";
        state.thumbError = (eThumb && eThumb.message) ? eThumb.message : String(eThumb);
        refreshLoadedThumbs();
        if (bridge && bridge.toast) bridge.toast("画笔缩略图读取失败：" + state.thumbError, true);
      }
    })();
    state.localThumbPromise = task;
    setTimeout(async function () {
      await task;
      if (state.localThumbPromise === task) state.localThumbPromise = null;
    }, 0);
  }

  /* ---------------- 真实缩略图：读取 Brushes.psp + 绘制真实笔尖/描边 ---------------- */
  function getFileStamp(filePath) {
    try {
      if (bridge && bridge.fs && typeof bridge.fs.statSync === "function") {
        var st = bridge.fs.statSync(filePath);
        if (st) {
          var mtime = st.mtimeMs;
          if (mtime == null && st.mtime && typeof st.mtime.getTime === "function") mtime = st.mtime.getTime();
          return String(filePath) + "|" + String(st.size || 0) + "|" + String(mtime || 0);
        }
      }
    } catch (eStamp) {}
    return String(filePath);
  }

  function makeAbrSampleMap(abr) {
    var sampleMap = {};
    if (abr && abr.samples) {
      for (var si = 0; si < abr.samples.length; si++) {
        var sm = abr.samples[si];
        if (sm && sm.id) sampleMap[sm.id] = sm;
      }
    }
    return sampleMap;
  }

  // CEP 面板里不保证存在 Node 全局 Buffer，这里全部用 Uint8Array/DataView 处理，
  // 避免选择性读取失败后又退回完整解析 400MB+ 的 Brushes.psp 导致面板长时间卡死。
  function u8Concat(parts) {
    var total = 0;
    for (var i = 0; i < parts.length; i++) total += parts[i].length;
    var out = new Uint8Array(total);
    var off = 0;
    for (var j = 0; j < parts.length; j++) {
      out.set(parts[j], off);
      off += parts[j].length;
    }
    return out;
  }

  function u8BytesFromAscii(s) {
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 255;
    return out;
  }

  function u8WriteU32(arr, off, v) {
    arr[off] = (v >>> 24) & 255;
    arr[off + 1] = (v >>> 16) & 255;
    arr[off + 2] = (v >>> 8) & 255;
    arr[off + 3] = v & 255;
  }

  function u8ReadU32(bytes, off) {
    return ((bytes[off] << 24) >>> 0) + (bytes[off + 1] << 16) + (bytes[off + 2] << 8) + bytes[off + 3];
  }

  function u8Latin1(bytes, start, end) {
    var s = "";
    for (var i = start; i < end; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  function canSelectiveReadAbr() {
    return !!(bridge && bridge.fs &&
      typeof bridge.fs.openSync === "function" &&
      typeof bridge.fs.readSync === "function" &&
      typeof bridge.fs.closeSync === "function" &&
      typeof bridge.fs.fstatSync === "function");
  }

  function readExactSync(fsMod, fd, len, pos) {
    var buf = new Uint8Array(len);
    var got = 0;
    while (got < len) {
      var n = 0;
      try { n = fsMod.readSync(fd, buf, got, len - got, pos + got); } catch (eRead) { n = 0; }
      if (!(n > 0)) break;
      got += n;
    }
    return got === len ? buf : buf.subarray(0, got);
  }

  function makeAbrSectionHeader(type, size) {
    var head = new Uint8Array(12);
    head.set(u8BytesFromAscii("8BIM"), 0);
    head.set(u8BytesFromAscii(type), 4);
    u8WriteU32(head, 8, size);
    return head;
  }

  function buildSelectiveMetaBytes(cache, includePatt) {
    if (!cache || !cache.magic || !cache.sections || !canSelectiveReadAbr()) return null;
    var types = [];
    if (includePatt && cache.sections.patt) types.push("patt");
    types.push("desc");
    types.push("phry");
    var chunks = [cache.magic];
    var fsMod = bridge.fs;
    var fd = fsMod.openSync(cache.filePath, "r");
    try {
      for (var ti = 0; ti < types.length; ti++) {
        var type = types[ti];
        var sec = cache.sections[type];
        if (!sec) return null;
        var payload = readExactSync(fsMod, fd, sec.size, sec.start);
        if (payload.length < sec.size) return null;
        chunks.push(makeAbrSectionHeader(type, sec.size));
        chunks.push(payload);
        var pad = (4 - (sec.size % 4)) % 4;
        if (pad) chunks.push(new Uint8Array(pad));
      }
    } finally {
      try { fsMod.closeSync(fd); } catch (eCloseMeta) {}
    }
    return u8Concat(chunks);
  }

  // 只读取 ABR 的 desc/phry 元数据（跳过占体积 99% 的 samp 样本区），返回与完整解析相同结构的 brushes；
  // 笔尖样本不在这里解码，等缩略图真正进入可视区域时再按 UUID 从 samp 区单独读取。
  function readAbrMetaSelective(filePath, sig) {
    if (!canSelectiveReadAbr() || !window.agPsdAbr || typeof window.agPsdAbr.readAbr !== "function") return null;
    var fsMod = bridge.fs;
    var fd = fsMod.openSync(filePath, "r");
    try {
      var st = fsMod.fstatSync(fd);
      var fileSize = st && st.size ? Number(st.size) : 0;
      if (!(fileSize >= 16)) return null;
      var magic = readExactSync(fsMod, fd, 4, 0);
      if (magic.length < 4) return null;
      var major = (magic[0] << 8) | magic[1];
      var minor = (magic[2] << 8) | magic[3];
      if (!(major === 9 || major === 10) || !(minor === 1 || minor === 2)) return null;
      var hdr = new Uint8Array(12);
      var sections = {};
      var o = 4;
      while (o + 12 <= fileSize) {
        if (fsMod.readSync(fd, hdr, 0, 12, o) < 12) break;
        if (hdr[0] !== 0x38 || hdr[1] !== 0x42 || hdr[2] !== 0x49 || hdr[3] !== 0x4d) { o++; continue; }
        var type = u8Latin1(hdr, 4, 8);
        var size = u8ReadU32(hdr, 8);
        var start = o + 12;
        var end = start + size;
        if (end > fileSize) end = fileSize;
        if (type === "samp" || type === "desc" || type === "phry" || type === "patt") {
          sections[type] = { start: start, size: size, end: end };
        }
        o = end;
        while (o % 4) o++;
      }
      if (!sections.desc || !sections.phry) return null;
      if (sections.desc.size <= 0 || sections.desc.size > 16 * 1024 * 1024) return null;
      if (sections.phry.size <= 0 || sections.phry.size > 8 * 1024 * 1024) return null;
      var chunks = [magic];
      var types = ["desc", "phry"];
      for (var ti = 0; ti < types.length; ti++) {
        var sec = sections[types[ti]];
        var payload = readExactSync(fsMod, fd, sec.size, sec.start);
        if (payload.length < sec.size) return null;
        chunks.push(makeAbrSectionHeader(types[ti], sec.size));
        chunks.push(payload);
        var pad = (4 - (sec.size % 4)) % 4;
        if (pad) chunks.push(new Uint8Array(pad));
      }
      var metaBuf = u8Concat(chunks);
      var abr = window.agPsdAbr.readAbr(metaBuf, { logMissingFeatures: false });
      if (!abr || !abr.brushes || !abr.brushes.length) return null;
      return {
        filePath: filePath,
        sig: sig,
        abr: abr,
        sampleMap: {},
        sampleIndex: null,
        samplePending: {},
        sampleMissing: {},
        sampleRawSig: {},
        _sampleQueue: [],
        _sampleTimer: null,
        sections: sections,
        metaBytes: metaBuf,
        magic: magic.slice(),
        major: major,
        minor: minor,
        selective: true
      };
    } finally {
      try { fsMod.closeSync(fd); } catch (eClose) {}
    }
  }

  function readAbrFileCache(filePath, sig) {
    if (!sig) sig = getFileStamp(filePath);
    var selectiveErr = null;
    try {
      var meta = readAbrMetaSelective(filePath, sig);
      if (meta) return meta;
    } catch (eSel) {
      selectiveErr = eSel;
    }
    // 旧格式 / 非 Node 环境：回退完整解析
    var buf = bridge.fs.readFileSync(filePath);
    if (!buf || !buf.byteLength) throw new Error("画笔数据文件为空");
    var bytes = new Uint8Array(buf.buffer, buf.byteOffset || 0, buf.byteLength);
    var abr = window.agPsdAbr.readAbr(bytes, { logMissingFeatures: false });
    if (!abr || !abr.brushes || !abr.brushes.length) {
      if (selectiveErr) throw selectiveErr;
      throw new Error("画笔数据解析为空");
    }
    return {
      filePath: filePath,
      sig: sig,
      abr: abr,
      sampleMap: makeAbrSampleMap(abr),
      sections: null,
      selective: false
    };
  }

  function getAbrSampleIndex(cache) {
    if (cache.sampleIndex) return cache.sampleIndex;
    var idx = {};
    cache.sampleIndex = idx;
    if (!cache.selective || !cache.sections || !cache.sections.samp || !canSelectiveReadAbr()) return idx;
    var fsMod = bridge.fs;
    var fd = null;
    try {
      fd = fsMod.openSync(cache.filePath, "r");
      var sec = cache.sections.samp;
      var cur = sec.start, end = sec.end;
      var lenBuf = new Uint8Array(4);
      var idHead = new Uint8Array(1);
      while (cur + 4 <= end) {
        if (fsMod.readSync(fd, lenBuf, 0, 4, cur) < 4) break;
        var rawLen = u8ReadU32(lenBuf, 0);
        var padded = rawLen + ((4 - (rawLen % 4)) % 4);
        var next = cur + 4 + padded;
        if (next > end || next <= cur) next = end;
        if (cur + 5 <= end && fsMod.readSync(fd, idHead, 0, 1, cur + 4) >= 1) {
          var idLen = idHead[0];
          if (idLen > 0 && idLen <= 255 && cur + 5 + idLen <= end) {
            var idBuf = readExactSync(fsMod, fd, idLen, cur + 5);
            if (idBuf.length === idLen) {
              idx[u8Latin1(idBuf, 0, idLen)] = {
                start: cur,
                end: next,
                rawLen: rawLen,
                idLen: idLen,
                dataStart: cur + 5 + idLen,
                dataEnd: Math.min(cur + 4 + rawLen, end)
              };
            }
          }
        }
        cur = next;
      }
    } catch (eIdx) {
      console.warn("[MuMu助手] 建立画笔样本索引失败:", eIdx);
    } finally {
      if (fd !== null) { try { fsMod.closeSync(fd); } catch (eClose2) {} }
    }
    return idx;
  }

  function loadAbrSampleFromFile(cache, sampleId) {
    if (!cache || !sampleId) return null;
    if (cache.sampleMap && cache.sampleMap[sampleId]) return cache.sampleMap[sampleId];
    if (!cache.selective || !canSelectiveReadAbr()) return null;
    var idx = getAbrSampleIndex(cache);
    var entry = idx[sampleId];
    if (!entry) return null;
    var fsMod = bridge.fs;
    var fd = null;
    try {
      fd = fsMod.openSync(cache.filePath, "r");
      var len = entry.end - entry.start;
      var block = readExactSync(fsMod, fd, len, entry.start);
      if (block.length < 5) return null;
      var head = new Uint8Array(16);
      if (cache.magic) head.set(cache.magic.subarray(0, 4), 0);
      else { head[0] = 0; head[1] = 10; head[2] = 0; head[3] = 2; }
      head.set(u8BytesFromAscii("8BIM"), 4);
      head.set(u8BytesFromAscii("samp"), 8);
      u8WriteU32(head, 12, len);
      var pad = (4 - (len % 4)) % 4;
      var full = pad ? u8Concat([head, block, new Uint8Array(pad)]) : u8Concat([head, block]);
      var abr = window.agPsdAbr.readAbr(full, { logMissingFeatures: false });
      var smp = abr && abr.samples && abr.samples[0];
      if (!smp) return null;
      cache.sampleMap[sampleId] = smp;
      return smp;
    } catch (eSample) {
      console.warn("[MuMu助手] 读取画笔样本失败:", sampleId, eSample);
      return null;
    } finally {
      if (fd !== null) { try { fsMod.closeSync(fd); } catch (eClose3) {} }
    }
  }

  // 查重专用：直接对 samp 区里的原始样本数据做内容哈希（不完整解压 + 重采样），
  // 同一份样本数据只读一次；跨 UUID 但数据完全相同的样本也能识别出来。
  function sampleRawSignatureFromCache(cache, sampleId) {
    if (!cache || !sampleId || !cache.selective) return "";
    cache.sampleRawSig = cache.sampleRawSig || {};
    if (Object.prototype.hasOwnProperty.call(cache.sampleRawSig, sampleId)) return cache.sampleRawSig[sampleId];
    var idx = getAbrSampleIndex(cache);
    var entry = idx[sampleId];
    if (!entry || !canSelectiveReadAbr()) {
      cache.sampleRawSig[sampleId] = "";
      return "";
    }
    var sig = "";
    var fsMod = bridge.fs;
    var fd = null;
    try {
      var dataLen = entry.dataEnd - entry.dataStart;
      if (!(dataLen > 0)) throw new Error("样本数据为空");
      fd = fsMod.openSync(cache.filePath, "r");
      // 只读样本数据本体，跳过 4 字节长度 + ID 字节，避免把不同 UUID 当成不同样本
      var payload = readExactSync(fsMod, fd, dataLen, entry.dataStart);
      if (payload.length < dataLen) throw new Error("样本数据读取不完整");
      if (bridge && typeof bridge.hashBuffer === "function") {
        sig = String(bridge.hashBuffer(payload) || "");
      }
      if (!sig) {
        // 没有原生 crypto 时：大样本抽样哈希首尾各 32KB，避免一次查重卡几十秒
        if (payload.length <= 65536) sig = hashBytesFallback(payload);
        else {
          var head = payload.subarray(0, 32768);
          var tail = payload.subarray(payload.length - 32768);
          sig = hashBytesFallback(head) + hashBytesFallback(tail) + ":" + payload.length;
        }
      }
      sig = String(entry.rawLen) + ":" + sig;
    } catch (eSig) {
      sig = "";
    } finally {
      if (fd !== null) { try { fsMod.closeSync(fd); } catch (eCloseSig) {} }
    }
    cache.sampleRawSig[sampleId] = sig;
    return sig;
  }

  function flushAbrSampleQueue(cache) {
    cache._sampleTimer = null;
    var q = cache._sampleQueue || [];
    if (!q.length) return;
    var loadedAny = false;
    // 每帧只处理 1 支，避免单支大样本读取/解码一次性卡住面板
    for (var batch = 0; batch < 1 && q.length; batch++) {
      var sampleId = q.shift();
      var smp = null;
      try { smp = loadAbrSampleFromFile(cache, sampleId); } catch (eFlush) {}
      if (cache.samplePending) delete cache.samplePending[sampleId];
      if (!smp) {
        cache.sampleMissing = cache.sampleMissing || {};
        cache.sampleMissing[sampleId] = true;
      } else {
        loadedAny = true;
      }
    }
    if (loadedAny) {
      try { refreshLoadedThumbs(); } catch (eRef) {}
    }
    if (q.length) {
      cache._sampleTimer = setTimeout(function () { flushAbrSampleQueue(cache); }, 0);
    }
  }

  function ensureAbrSample(cache, sampleId) {
    if (!cache || !sampleId) return "missing";
    if (cache.sampleMap && cache.sampleMap[sampleId]) return "ready";
    if (cache.sampleMissing && cache.sampleMissing[sampleId]) return "missing";
    if (!cache.selective) {
      cache.sampleMissing = cache.sampleMissing || {};
      cache.sampleMissing[sampleId] = true;
      return "missing";
    }
    if (!cache.sections || !cache.sections.samp) {
      cache.sampleMissing = cache.sampleMissing || {};
      cache.sampleMissing[sampleId] = true;
      return "missing";
    }
    cache.samplePending = cache.samplePending || {};
    if (cache.samplePending[sampleId]) return "pending";
    cache.samplePending[sampleId] = true;
    cache._sampleQueue = cache._sampleQueue || [];
    cache._sampleQueue.push(sampleId);
    if (!cache._sampleTimer) {
      cache._sampleTimer = setTimeout(function () { flushAbrSampleQueue(cache); }, 0);
    }
    return "pending";
  }

  function readLocalAbrCached(dataPath) {
    var sig = getFileStamp(dataPath);
    if (_localAbrCache.abr && _localAbrCache.sig === sig) return _localAbrCache;
    _localAbrCache = readAbrFileCache(dataPath, sig);
    return _localAbrCache;
  }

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

    var cached = readLocalAbrCached(dataPath);
    var abr = cached.abr;
    var sampleMap = cached.sampleMap;

    var abrBrushes = abr.brushes || [];
    // 正常情况 Brushes.psp 的画笔顺序/分组/名称与 Photoshop 面板一致；
    // 但同一 PS 会话里移动/删除/导入后，PS 可能给顶层分组自动加 " 2"/" 3"/" 4" 甚至复制出多个同名分组，
    // 而磁盘 Brushes.psp 仍是旧状态。这里改为「按 Photoshop 分组整体匹配缓存分组」：
    // 同一缓存分组可被多个 PS 重命名分组复用，避免第一个分组把样本队列吃光导致后面整组白点。
    var exactAll = abrBrushes.length === list.length;
    if (exactAll) {
      for (var ci = 0; ci < list.length; ci++) {
        var cb = abrBrushes[ci];
        if (!cb || cb.name !== list[ci].name) { exactAll = false; break; }
        var cg = cb.group ? cb.group.join(" / ") : "未分组";
        if (cg !== (list[ci].group || "未分组")) { exactAll = false; break; }
      }
    }
    if (exactAll) {
      for (var oi = 0; oi < list.length; oi++) {
        list[oi]._dataBrush = abrBrushes[oi] || null;
        list[oi]._sampleMap = sampleMap;
        list[oi]._sampleCache = cached;
      }
      return;
    }

    function normGroupPath(s) {
      var segs = String(s || "").split(" / ");
      var out = [];
      for (var ni = 0; ni < segs.length; ni++) {
        var nseg = String(segs[ni] || "").replace(/^\s+|\s+$/g, "");
        var sm = /^(.*\S)\s+\d+$/.exec(nseg);
        if (sm) nseg = sm[1];
        out.push(nseg);
      }
      return out.join(" / ");
    }

    var pspGroups = {};      // 缓存分组名 -> { name, brushes:[], counts:{} }
    var pspGroupList = [];
    var nameGroupIndex = {}; // 画笔名 -> [缓存分组...]，用于组外移动后的同名兜底
    for (var bi = 0; bi < abrBrushes.length; bi++) {
      var bb = abrBrushes[bi];
      if (!bb) continue;
      var bg = bb.group ? bb.group.join(" / ") : "未分组";
      var pg = pspGroups[bg];
      if (!pg) {
        pg = { name: bg, brushes: [], counts: {}, norm: normGroupPath(bg) };
        pspGroups[bg] = pg;
        pspGroupList.push(pg);
      }
      pg.brushes.push(bb);
      var bn = String(bb.name == null ? "" : bb.name);
      pg.counts[bn] = (pg.counts[bn] || 0) + 1;
      if (!nameGroupIndex[bn]) nameGroupIndex[bn] = [];
      var gl = nameGroupIndex[bn];
      if (gl[gl.length - 1] !== pg) gl.push(pg);
    }
    function pickPspGroupFor(psGroupName, items) {
      if (pspGroups[psGroupName]) return pspGroups[psGroupName];
      var counts = {};
      for (var ci2 = 0; ci2 < items.length; ci2++) {
        var nm = String(items[ci2].name == null ? "" : items[ci2].name);
        counts[nm] = (counts[nm] || 0) + 1;
      }
      var normPs = normGroupPath(psGroupName);
      var best = null, bestScore = -1;
      for (var pgi = 0; pgi < pspGroupList.length; pgi++) {
        var cand = pspGroupList[pgi];
        var overlap = 0;
        for (var cn in counts) {
          if (!Object.prototype.hasOwnProperty.call(counts, cn)) continue;
          var cc = cand.counts[cn] || 0;
          if (cc > 0) overlap += Math.min(counts[cn], cc);
        }
        if (!overlap) continue;
        var denom = Math.max(items.length, cand.brushes.length) || 1;
        var score = overlap * 1000000 + (overlap / denom) * 1000 -
          Math.abs(items.length - cand.brushes.length) * 0.01;
        if (cand.norm === normPs) score += 50000;
        if (score > bestScore) { bestScore = score; best = cand; }
      }
      return best;
    }

    var psGroups = {}, psGroupOrder = [];
    for (var li = 0; li < list.length; li++) {
      var lg = list[li].group || "未分组";
      if (!psGroups[lg]) { psGroups[lg] = []; psGroupOrder.push(lg); }
      psGroups[lg].push(list[li]);
    }
    for (var gi = 0; gi < psGroupOrder.length; gi++) {
      var gname = psGroupOrder[gi];
      var gitems = psGroups[gname];
      var chosen = pickPspGroupFor(gname, gitems);
      var pool = chosen ? chosen.brushes.slice() : [];
      for (var ii = 0; ii < gitems.length; ii++) {
        var item = gitems[ii];
        var itemName = String(item.name == null ? "" : item.name);
        var dataBrush = null;
        for (var pi = 0; pi < pool.length; pi++) {
          if (String(pool[pi].name == null ? "" : pool[pi].name) === itemName) {
            dataBrush = pool.splice(pi, 1)[0];
            break;
          }
        }
        if (!dataBrush) {
          // 从别的分组移动过来的画笔：在缓存所有分组里按同名找一次（可跨分组复用，不消费队列）
          var candGroups = nameGroupIndex[itemName] || [];
          for (var cgi = 0; cgi < candGroups.length; cgi++) {
            var cgrp = candGroups[cgi];
            for (var cbi = 0; cbi < cgrp.brushes.length; cbi++) {
              if (String(cgrp.brushes[cbi].name == null ? "" : cgrp.brushes[cbi].name) === itemName) {
                dataBrush = cgrp.brushes[cbi];
                break;
              }
            }
            if (dataBrush) break;
          }
        }
        item._dataBrush = dataBrush || null;
        item._sampleMap = sampleMap;
        item._sampleCache = cached;
      }
    }
  }

  function importedWrapperMatches(seg, set) {
    var low = String(seg || "").toLowerCase();
    if (!low) return false;
    if (set.wrapper && low === set.wrapper) return true;
    if (!set.base) return false;
    if (low === set.base) return true;
    if (low.indexOf(set.base) === 0) {
      var rest = low.slice(set.base.length);
      if (/^\s*\d+$/.test(rest)) return true;   // Photoshop 重名时自动加 " 2" / " 3"
    }
    return false;
  }

  // 刚导入/之前导入的画笔：优先用持久化/内存里的缩略图数据（当前会话里还没写回 Brushes.psp）
  function lookupImportedThumb(item) {
    var sets = state.importedThumbSets || [];
    if (!sets.length) return null;
    var grp = String(item.group || "");
    for (var s = sets.length - 1; s >= 0; s--) {
      var set = sets[s];
      if (!set || !set.byKey) continue;
      var candidates = [grp];
      var segs = grp.split(" / ");
      if (segs.length && importedWrapperMatches(segs[0], set)) {
        candidates.push(segs.slice(1).join(" / "));
      }
      for (var c = 0; c < candidates.length; c++) {
        var hit = set.byKey[candidates[c] + "\u0001" + item.name];
        if (hit) return hit;
      }
      if (set.byName && set.byName[item.name]) return set.byName[item.name];
    }
    return null;
  }

  function importedThumbCachePath() {
    try {
      if (!bridge || !bridge.fs || !bridge.path) return "";
      var dir = "";
      if (typeof bridge.configDir === "function") dir = bridge.configDir();
      if (!dir) {
        var appdata = (typeof process !== "undefined" && process.env && process.env.APPDATA) || "";
        if (appdata) dir = bridge.path.join(appdata, "MuMuHelper");
      }
      if (!dir) return "";
      return bridge.path.join(dir, "brush-import-thumbs.json");
    } catch (ePath) { return ""; }
  }

  function loadImportedThumbCache() {
    if (state.importedThumbCacheLoaded) return;
    state.importedThumbCacheLoaded = true;
    try {
      if (!bridge || !bridge.fs) return;
      var fp = importedThumbCachePath();
      if (!fp || !bridge.fs.existsSync(fp)) return;
      var txt = bridge.fs.readFileSync(fp, "utf8");
      var obj = JSON.parse(txt);
      if (!obj || !obj.sets || !obj.sets.length) return;
      var loaded = [];
      for (var i = 0; i < obj.sets.length; i++) {
        var s = obj.sets[i];
        if (s && s.byKey && typeof s.byKey === "object") {
          loaded.push({
            base: String(s.base || "").toLowerCase(),
            wrapper: String(s.wrapper || "").toLowerCase(),
            byKey: s.byKey,
            byName: s.byName && typeof s.byName === "object" ? s.byName : {}
          });
        }
      }
      if (loaded.length && !(state.importedThumbSets && state.importedThumbSets.length)) {
        state.importedThumbSets = loaded.slice(-8);
        // 之前可能已经把本地画笔渲染成占位白点并缓存了，清掉让可见卡片重新套用导入缩略图
        clearThumbCachePrefix("local:");
      }
    } catch (eLoad) {
      console.warn("[MuMu助手] 读取导入画笔缩略图缓存失败:", eLoad);
    }
  }

  function saveImportedThumbCache() {
    try {
      if (!bridge || !bridge.fs || !bridge.path) return;
      var fp = importedThumbCachePath();
      if (!fp) return;
      var p = bridge.path, fsMod = bridge.fs;
      var dir = p.dirname(fp);
      try { if (!fsMod.existsSync(dir)) fsMod.mkdirSync(dir); } catch (eDir) {}
      var sets = (state.importedThumbSets || []).slice(-8);
      var txt = JSON.stringify({ v: 1, updatedAt: Date.now(), sets: sets });
      var tmp = fp + ".tmp";
      fsMod.writeFileSync(tmp, txt, "utf8");
      try { if (fsMod.existsSync(fp)) fsMod.unlinkSync(fp); } catch (eUnlink) {}
      try { fsMod.renameSync(tmp, fp); } catch (eRename) {
        fsMod.copyFileSync(tmp, fp);
        try { fsMod.unlinkSync(tmp); } catch (eTmp) {}
      }
    } catch (eSave) {
      console.warn("[MuMu助手] 保存导入画笔缩略图缓存失败:", eSave);
    }
  }

  /* ============================================================
     共享画笔库
     - 共享目录：manifest.json + packs/*.abr（由插件生成/维护）
     - 本地同步目录：<画笔保存位置>/shared/{manifest.json,packs/}
       （与用户自己的 <画笔保存位置>/packs 分开，同步清理只动 shared）
     - 状态文件 state.json / author.json 留在 %APPDATA%/MuMuHelper/brush-shared（不随同步目录移动）
     - 同步只复制新增/变化的包；PS 中按包惰性导入、更新时替换旧受管分组
     ============================================================ */
  function sharedMod() { return window.MumuBrushShared || null; }
  function sharedPlatform() { return (bridge && bridge.platform) || ""; }
  function localItemKey(it) {
    return "local:" + (it && it.i ? it.i : 0) + ":" + (it && (it.path || it.name) ? (it.path || it.name) : "");
  }
  function getSettingValue(key, fallback) {
    try {
      if (bridge && typeof bridge.getSetting === "function") {
        var v = bridge.getSetting(key, fallback);
        return v === undefined ? fallback : v;
      }
    } catch (eGet) {}
    var ls = lsGet("mumu_setting_" + key);
    return ls == null ? fallback : ls;
  }
  function setSettingValue(key, value) {
    try {
      if (bridge && typeof bridge.setSetting === "function") {
        bridge.setSetting(key, value);
        return;
      }
    } catch (eSet) {}
    lsSet("mumu_setting_" + key, value == null ? "" : String(value));
  }
  function brushConfigBaseDir() {
    try {
      if (!bridge || !bridge.path) return "";
      var dir = "";
      if (typeof bridge.configDir === "function") dir = bridge.configDir();
      if (!dir) {
        var appdata = (typeof process !== "undefined" && process.env && process.env.APPDATA) || "";
        if (appdata) dir = bridge.path.join(appdata, "MuMuHelper");
      }
      return dir || "";
    } catch (eBase) { return ""; }
  }
  // 旧版隐藏缓存目录；现在只保存 state.json / author.json，不再放 .abr 缓存
  function sharedStateDir() {
    var base = brushConfigBaseDir();
    return base && bridge && bridge.path ? bridge.path.join(base, "brush-shared") : "";
  }
  // 同步目录 = 用户设置的画笔保存位置下的 shared 子文件夹（没有设置画笔保存位置时不写隐藏目录）
  function sharedCacheDir() {
    try {
      var raw = String(state.saveDir || "").trim();
      if (!raw || !bridge || !bridge.path || !sharedMod()) return "";
      var root = normalizeSaveRoot(raw);
      return root ? bridge.path.join(root, "shared") : "";
    } catch (eDir) { return ""; }
  }
  function sharedCachePacksDir() {
    var dir = sharedCacheDir();
    return dir && bridge && bridge.path ? bridge.path.join(dir, "packs") : "";
  }
  function fsPathCmp(p) {
    return String(p || "").replace(/[\\/]+/g, "/").replace(/\/+$/g, "").toLowerCase();
  }
  function isSameFsPath(a, b) {
    var ca = fsPathCmp(a), cb = fsPathCmp(b);
    return !!ca && !!cb && ca === cb;
  }
  function isInsideFsPath(child, parent) {
    var cc = fsPathCmp(child), cp = fsPathCmp(parent);
    if (!cc || !cp) return false;
    return cc.length > cp.length && cc.indexOf(cp + "/") === 0;
  }
  // 旧版缓存的 .abr / manifest 不再使用：升级后清理掉，避免继续占隐藏目录空间（保留 state.json / author.json）
  function cleanupLegacySharedCacheFiles(newCacheDir) {
    try {
      var oldDir = sharedStateDir();
      if (!oldDir || !bridge || !bridge.fs || !bridge.path) return 0;
      if (newCacheDir && isSameFsPath(oldDir, newCacheDir)) return 0;
      var removed = 0;
      var oldManifest = bridge.path.join(oldDir, "manifest.json");
      try {
        if (bridge.fs.existsSync(oldManifest)) { bridge.fs.unlinkSync(oldManifest); removed++; }
      } catch (eOldManifest) {}
      var oldPacks = bridge.path.join(oldDir, "packs");
      var removeTree = function (dir) {
        var names = [];
        try { names = bridge.fs.readdirSync(dir); } catch (eRdOld) { return; }
        for (var i = 0; i < names.length; i++) {
          var full = bridge.path.join(dir, String(names[i]));
          var st = null;
          try { st = bridge.fs.statSync(full); } catch (eStOld) { continue; }
          if (st && st.isDirectory && st.isDirectory()) {
            removeTree(full);
            try { bridge.fs.rmdirSync(full); } catch (eRmOld) {}
          } else {
            try { bridge.fs.unlinkSync(full); removed++; } catch (eUnOld) {}
          }
        }
      };
      try {
        if (bridge.fs.existsSync(oldPacks)) {
          removeTree(oldPacks);
          try { bridge.fs.rmdirSync(oldPacks); } catch (eRmOldPacks) {}
        }
      } catch (eOldPacks) {}
      return removed;
    } catch (eCleanOld) { return 0; }
  }
  function writeLocalJsonAtomic(fp, obj) {
    try {
      var fsMod = bridge.fs, p = bridge.path;
      var dir = p.dirname(fp);
      try { if (!fsMod.existsSync(dir)) fsMod.mkdirSync(dir); } catch (eDir2) {}
      var txt = JSON.stringify(obj, null, 2);
      var tmp = fp + ".tmp";
      fsMod.writeFileSync(tmp, txt, "utf8");
      try { if (fsMod.existsSync(fp)) fsMod.unlinkSync(fp); } catch (eUn) {}
      try { fsMod.renameSync(tmp, fp); } catch (eRn) {
        fsMod.writeFileSync(fp, txt, "utf8");
        try { if (fsMod.existsSync(tmp)) fsMod.unlinkSync(tmp); } catch (eTmp) {}
      }
      return true;
    } catch (eWrite) { return false; }
  }
  function loadSharedMappings() {
    state.sharedMappings = {};
    try {
      var dir = sharedStateDir();
      if (!dir || !bridge || !bridge.fs || !bridge.path) return;
      var fp = bridge.path.join(dir, "state.json");
      if (!bridge.fs.existsSync(fp)) return;
      var obj = JSON.parse(bridge.fs.readFileSync(fp, "utf8"));
      if (obj && obj.mappings && typeof obj.mappings === "object") state.sharedMappings = obj.mappings;
    } catch (eMap) { state.sharedMappings = {}; }
  }
  function saveSharedMappings() {
    try {
      var dir = sharedStateDir();
      if (!dir || !bridge || !bridge.fs || !bridge.path) return;
      writeLocalJsonAtomic(bridge.path.join(dir, "state.json"), { version: 1, updatedAt: Date.now(), mappings: state.sharedMappings || {} });
    } catch (eSaveMap) {}
  }
  function normalizeBrushDir(raw, label) {
    var mod = sharedMod();
    if (!mod) throw new Error("画笔本地文件组件未加载，请重载面板");
    var s = String(raw == null ? "" : raw).replace(/^\s+|\s+$/g, "");
    var lb = label || "目录";
    if (!s) throw new Error("请先填写" + lb);
    if (mod.isSmbUrl(s) && !mod.isWindows(sharedPlatform())) {
      throw new Error("Mac 请先在访达挂载共享文件夹，再填写 /Volumes/… 路径（不能直接用 smb://）");
    }
    var root = mod.normalizeSharePath(s, sharedPlatform());
    if (!root) throw new Error(lb + "路径无效：" + s);
    return root;
  }
  function normalizeSharedRoot(raw) {
    return normalizeBrushDir(raw, "共享位置");
  }
  function normalizeSaveRoot(raw) {
    return normalizeBrushDir(raw, "画笔保存位置");
  }
  // 同步目录里的包会在 packs/<电脑名>/ 或 packs/ 下（源目录根目录的 .abr 也会复制到 packs/）
  // 而画笔保存位置里的包可能在根目录或 packs/，这里统一找到真实文件
  function resolvePackLocalPath(baseDir, pack) {
    if (!baseDir || !pack || !pack.file || !bridge || !bridge.fs || !bridge.path) return "";
    var direct = bridge.path.join(baseDir, pack.file);
    if (bridge.fs.existsSync(direct)) return direct;
    var inPacks = bridge.path.join(baseDir, "packs", bridge.path.basename(pack.file));
    if (bridge.fs.existsSync(inPacks)) return inPacks;
    return "";
  }
  function updateSharedStatus(text, ok) {
    if (!brushSharedStatus) return;
    brushSharedStatus.textContent = text || "";
    brushSharedStatus.className = "remote-status" + (ok === undefined ? "" : ok ? " ok" : " err");
  }
  function updateSharedSummary() {
    if (!brushSharedSummary) return;
    var packs = (state.sharedManifest && state.sharedManifest.packs) || [];
    if (!state.sharedPath) {
      brushSharedSummary.textContent = "尚未填写共享位置";
    } else if (!String(state.saveDir || "").trim()) {
      brushSharedSummary.textContent = "请先设置「画笔保存位置」，共享画笔会同步到该目录下的 shared 文件夹";
    } else if (!packs.length) {
      brushSharedSummary.textContent = "同步目录：暂无共享画笔";
    } else if (state.sharedItemsLoading) {
      brushSharedSummary.textContent = "正在读取共享画笔…（" + packs.length + " 个画笔包）";
    } else {
      brushSharedSummary.textContent = "同步目录：" + packs.length + " 个画笔包 · " + state.sharedAll.length + " 支画笔";
    }
  }
  function getManagedWrappers() {
    var out = [];
    var map = state.sharedMappings || {};
    // 只有当前共享清单里仍存在的包才隐藏对应的 Photoshop 分组（由共享区展示）。
    // 清理同步缓存后 manifest 为空，已导入 PS 的共享分组要继续按普通本地分组显示，
    // 否则面板会少掉这些画笔，和 Photoshop 实际画笔面板对不上。
    var active = {};
    var packs = (state.sharedManifest && state.sharedManifest.packs) || [];
    for (var p = 0; p < packs.length; p++) {
      var pid = packs[p] && packs[p].id;
      if (pid) active[String(pid)] = true;
    }
    for (var id in map) {
      if (!Object.prototype.hasOwnProperty.call(map, id)) continue;
      if (!active[String(id)]) continue;
      var w = map[id] && map[id].wrapper;
      if (w) out.push(String(w));
    }
    return out;
  }
  function mergeVisibleLocal() {
    var wrappers = getManagedWrappers();
    var out = [];
    for (var i = 0; i < state.localAll.length; i++) {
      var it = state.localAll[i];
      var g = String(it.group || "");
      var hidden = false;
      for (var w = 0; w < wrappers.length; w++) {
        var wrap = wrappers[w];
        if (g === wrap || g.indexOf(wrap + " / ") === 0) { hidden = true; break; }
      }
      if (!hidden) out.push(it);
    }
    return out;
  }
  function rebuildMergedState(opts) {
    clearDedupState();
    var visible = mergeVisibleLocal();
    state.all = visible.concat((state.sharedAll || []).slice());
    pruneSelectedKeys();
    applySavedOrder(state.all);
    rebuildGroups();
    if (!opts || !opts.noRender) renderGrid();
  }

  function yieldToUI() {
    return new Promise(function (resolve) { setTimeout(resolve, 0); });
  }

  function readSharedPackAbr(pack, localPath) {
    var sig = getFileStamp(localPath);
    var hash = String((pack && pack.hash) || "");
    var cached = _sharedAbrCache[pack.id];
    if (cached && cached.filePath === localPath && cached.hash === hash && cached.sig === sig) {
      return { data: cached, parsed: false };
    }
    // 只解析 desc/phry 元数据，超大共享包（几百 MB）也不会整包读入内存；缩略图样本等可视时按需读取
    var data = readAbrFileCache(localPath, sig);
    data.hash = hash;
    _sharedAbrCache[pack.id] = data;
    return { data: data, parsed: true };
  }

  function buildSharedPackItems(pack, cacheDir) {
    var out = [];
    if (!pack || !pack.file) return { items: out, parsed: false };
    if (!cacheDir || !bridge || !bridge.fs || !bridge.path || !window.agPsdAbr || typeof window.agPsdAbr.readAbr !== "function") {
      return { items: out, parsed: false };
    }
    var baseName = bridge.path.basename(pack.file);
    var localPath = resolvePackLocalPath(cacheDir, pack);
    if (!localPath) return { items: out, parsed: false };
    try {
      var res = readSharedPackAbr(pack, localPath);
      var abr = res.data.abr;
      var sampleMap = res.data.sampleMap;
      var display = String(pack.name || baseName.replace(/\.abr$/i, ""));
      var author = String(pack.author || "").trim();
      var occCount = {};
      for (var i = 0; i < abr.brushes.length; i++) {
        var b = abr.brushes[i];
        if (!b || !b.name) continue;
        var inner = b.group ? b.group.join(" / ") : "";
        var gLabel = SHARED_GROUP_PREFIX + (author ? author + " · " : "") + display;
        if (inner && inner.toLowerCase() !== display.toLowerCase()) gLabel += " / " + inner;
        var okey = gLabel + "\u0001" + b.name;
        var occ = occCount[okey] || 0;
        occCount[okey] = occ + 1;
        out.push({
          source: "shared",
          key: "shared:" + pack.id + ":" + i,
          i: 0,
          name: String(b.name),
          group: gLabel,
          path: "shared:" + pack.id + ":" + i,
          packId: pack.id,
          packName: display,
          packHash: String(pack.hash || res.data.sig || ""),
          innerGroup: inner,
          occ: occ,
          thumb: "",
          strokeThumb: "",
          _dataBrush: b,
          _sampleMap: sampleMap,
          _sampleCache: res.data
        });
      }
      return { items: out, parsed: res.parsed };
    } catch (ePack) {
      console.warn("[MuMu助手] 解析共享画笔包失败:", pack && pack.file, ePack);
      return { items: out, parsed: false };
    }
  }

  // 兼容同步调用（少量包/测试用）：不渲染缩略图，只挂画笔数据源
  function buildSharedItems(manifest, cacheDir) {
    var out = [];
    var packs = (manifest && manifest.packs) || [];
    for (var p = 0; p < packs.length; p++) {
      var one = buildSharedPackItems(packs[p], cacheDir);
      if (one.items.length) out = out.concat(one.items);
    }
    return out;
  }

  // 异步逐包解析共享画笔：每解析一个包就让出主线程，避免卡住界面；结果记入 state.sharedAll
  async function rebuildSharedItemsAsync(manifest, cacheDir, onProgress) {
    var token = ++state.sharedItemsToken;
    state.sharedItemsLoading = true;
    var packs = (manifest && manifest.packs) || [];
    if (!cacheDir || !bridge || !bridge.fs || !bridge.path) {
      state.sharedAll = [];
      state.sharedItemsReady = true;
      state.sharedItemsLoading = false;
      if (onProgress) { try { onProgress(0, 0, null); } catch (eP0) {} }
      return true;
    }
    // 清理共享清单里已不存在的解析缓存
    var keepIds = {};
    for (var ki = 0; ki < packs.length; ki++) {
      if (packs[ki] && packs[ki].id) keepIds[packs[ki].id] = true;
    }
    for (var cid in _sharedAbrCache) {
      if (Object.prototype.hasOwnProperty.call(_sharedAbrCache, cid) && !keepIds[cid]) delete _sharedAbrCache[cid];
    }
    var out = [];
    try {
      for (var p = 0; p < packs.length; p++) {
        if (token !== state.sharedItemsToken) return false;
        if (onProgress) { try { onProgress(p, packs.length, packs[p]); } catch (eProg) {} }
        var one = buildSharedPackItems(packs[p], cacheDir);
        if (one.items && one.items.length) out = out.concat(one.items);
        // 解析过新包 / 每处理几个包就让出一次，保证面板能响应点击和滚动
        if (one.parsed || (p > 0 && p % 5 === 0)) await yieldToUI();
      }
      if (token !== state.sharedItemsToken) return false;
      state.sharedAll = out;
      state.sharedItemsReady = true;
      state.sharedItemsLoading = false;
      if (onProgress) { try { onProgress(packs.length, packs.length, null); } catch (eProg2) {} }
      return true;
    } catch (eBuildShared) {
      if (token === state.sharedItemsToken) {
        state.sharedAll = out;
        state.sharedItemsReady = true;
        state.sharedItemsLoading = false;
      }
      console.warn("[MuMu助手] 读取共享画笔缓存失败:", eBuildShared);
      return token === state.sharedItemsToken;
    }
  }

  function ensureSharedItemsLoaded() {
    if (state.sharedItemsReady || state.sharedItemsLoading) return;
    var packs = (state.sharedManifest && state.sharedManifest.packs) || [];
    if (!packs.length) {
      state.sharedItemsReady = true;
      state.sharedAll = [];
      updateSharedSummary();
      return;
    }
    var cacheDir = sharedCacheDir();
    if (!cacheDir) {
      state.sharedItemsReady = true;
      updateSharedSummary();
      return;
    }
    updateSharedSummary();
    rebuildSharedItemsAsync(state.sharedManifest, cacheDir, function (done, total) {
      if (total && done < total) updateSharedSummary();
    }).then(function (ok) {
      if (!ok) return;
      updateSharedSummary();
      if (state.loaded && brushView && !brushView.hidden) rebuildMergedState();
    });
  }

  function loadSharedCache() {
    state.saveDir = String(getSettingValue("brushSaveDir", "") || "");
    state.sharedPath = String(getSettingValue("brushSharedPath", "") || "");
    state.sharedItemsReady = false;
    state.sharedItemsLoading = false;
    state.sharedAll = [];
    state.sharedManifest = null;
    loadSharedMappings();
    try {
      var dir = sharedCacheDir();
      if (!dir || !bridge || !bridge.fs || !bridge.path) { updateSharedSummary(); return; }
      // 旧版隐藏缓存里的 .abr 已不再使用，升级后顺手清掉，避免继续占空间
      try { cleanupLegacySharedCacheFiles(dir); } catch (eCleanOldLoad) {}
      var fp = bridge.path.join(dir, "manifest.json");
      if (!bridge.fs.existsSync(fp)) { updateSharedSummary(); return; }
      var manifest = JSON.parse(bridge.fs.readFileSync(fp, "utf8"));
      if (manifest && manifest.packs && manifest.packs.length) {
        state.sharedManifest = manifest;
        // 共享包改为进入画笔库时异步逐包解析，不再阻塞面板启动
      } else {
        state.sharedManifest = manifest && manifest.packs ? manifest : null;
        state.sharedItemsReady = true;
      }
      updateSharedSummary();
    } catch (eLoadShared) {
      console.warn("[MuMu助手] 读取共享画笔缓存失败:", eLoadShared);
      state.sharedAll = [];
      state.sharedItemsReady = true;
      updateSharedSummary();
    }
  }

  function findSharedPack(packId) {
    var packs = (state.sharedManifest && state.sharedManifest.packs) || [];
    for (var i = 0; i < packs.length; i++) {
      if (packs[i] && packs[i].id === packId) return packs[i];
    }
    return null;
  }

  async function syncSharedBrushes(manual) {
    if (state.sharedSyncing) return false;
    if (!bridge || !bridge.fs || !bridge.path) {
      var noFs = "当前环境不支持本地文件读写，无法同步共享画笔";
      updateSharedStatus(noFs, false);
      if (manual && bridge && bridge.toast) bridge.toast(noFs, true);
      return false;
    }
    var mod = sharedMod();
    if (!mod) {
      var noMod = "共享画笔组件未加载，请重载面板";
      updateSharedStatus(noMod, false);
      if (manual && bridge.toast) bridge.toast(noMod, true);
      return false;
    }
    var raw = String(state.sharedPath || "").trim();
    if (!raw) {
      var noPath = "请先填写共享画笔目录";
      updateSharedStatus(noPath, false);
      if (manual && bridge.toast) bridge.toast(noPath, true);
      return false;
    }
    var cacheDir = sharedCacheDir();
    if (!cacheDir) {
      var noSaveDir = String(state.saveDir || "").trim()
        ? "画笔保存位置无效，请重新选择「画笔保存位置」"
        : "请先在「画笔保存位置」选择文件夹，同步的共享画笔会保存在该目录下的 shared 文件夹";
      updateSharedStatus(noSaveDir, false);
      if (manual && bridge.toast) bridge.toast(noSaveDir, true);
      return false;
    }
    state.sharedSyncing = true;
    if (brushSharedSyncBtn) {
      brushSharedSyncBtn.disabled = true;
      brushSharedSyncBtn.textContent = "同步中…";
    }
    updateSharedStatus("正在检查共享画笔…");
    try {
      var root = normalizeSharedRoot(raw);
      if (isSameFsPath(root, cacheDir) || isInsideFsPath(root, cacheDir)) {
        throw new Error("共享位置不能是同步目录本身（画笔保存位置\\shared），请填写服务器或别人的共享文件夹");
      }
      var prevManifest = state.sharedManifest;
      var hashFn = (typeof bridge.hashBuffer === "function")
        ? function (buf) { return bridge.hashBuffer(buf); }
        : null;
      var result = mod.syncLocalCache(bridge.fs, bridge.path, root, cacheDir, hashFn, prevManifest);
      var newManifest = result.manifest;
      state.sharedManifest = newManifest;
      var packIds = {};
      for (var pi = 0; pi < (newManifest.packs || []).length; pi++) packIds[newManifest.packs[pi].id] = true;

      // 共享库里已删除的包：尝试删除此前由插件导入 PS 的受管分组，避免残留
      var removedIds = [];
      for (var mid in state.sharedMappings) {
        if (!Object.prototype.hasOwnProperty.call(state.sharedMappings, mid)) continue;
        if (!packIds[mid]) removedIds.push(mid);
      }
      var removedDeleted = false;
      if (removedIds.length && bridge.evalScript) {
        try { if (bridge.ensureHost) await bridge.ensureHost(); } catch (eHostR) {}
        for (var ri = 0; ri < removedIds.length; ri++) {
          var rid = removedIds[ri];
          var rm = state.sharedMappings[rid];
          if (rm && rm.wrapper) {
            try {
              await bridge.evalScript("PSL_DeleteBrushGroup('" + escJs(rm.wrapper) + "')", 15000);
              delete state.sharedMappings[rid];
              removedDeleted = true;
            } catch (eDelShare) {
              var delMsg = String((eDelShare && eDelShare.message) || eDelShare || "");
              console.warn("[MuMu助手] 清理已移除的共享画笔分组失败:", rm.wrapper, eDelShare);
              if (delMsg.indexOf("未找到") >= 0) delete state.sharedMappings[rid];
            }
          } else {
            delete state.sharedMappings[rid];
          }
        }
      }
      saveSharedMappings();
      updateSharedStatus("正在读取共享画笔…");
      var builtShared = await rebuildSharedItemsAsync(newManifest, cacheDir, function (done, total) {
        if (total && done < total) updateSharedStatus("正在读取共享画笔 " + done + "/" + total + "…");
      });
      if (!builtShared) throw new Error("共享画笔读取被新的操作打断，请重试");
      if (removedDeleted && state.loaded) {
        try { await loadBrushes(false); } catch (eReloadAfterDel) { rebuildMergedState(); }
      } else {
        rebuildMergedState();
      }
      var packsForSync = newManifest.packs || [];
      if (bridge.evalScript && !bridge.mock && packsForSync.length) {
        updateSharedStatus("正在把共享画笔导入 Photoshop…");
        var psImportStats = { added: 0, updated: 0, skipped: 0, errors: [] };
        try {
          if (bridge.ensureHost) { try { await bridge.ensureHost(); } catch (eHostSyncPs) {} }
          var psList = null;
          try {
            psList = await fetchPsListRaw(true);
          } catch (eFetchSyncPs) {
            psImportStats.errors.push("读取 Photoshop 画笔列表失败：" + ((eFetchSyncPs && eFetchSyncPs.message) ? eFetchSyncPs.message : String(eFetchSyncPs)));
            psList = (state.localListMeta && state.localListMeta.length) ? state.localListMeta.slice() : null;
          }
          if (psList) {
            for (var pp = 0; pp < packsForSync.length; pp++) {
              updateSharedStatus("正在导入共享画笔到 Photoshop " + (pp + 1) + "/" + packsForSync.length + "…");
              try {
                var syncOne = await importSharedPackIfNeeded(packsForSync[pp], psList, cacheDir);
                psList = syncOne.list || psList;
                if (syncOne.status === "added") psImportStats.added++;
                else if (syncOne.status === "updated") psImportStats.updated++;
                else psImportStats.skipped++;
                state.localListMeta = psList;
              } catch (eOnePackPs) {
                var oneMsg = (eOnePackPs && eOnePackPs.message) ? eOnePackPs.message : String(eOnePackPs);
                psImportStats.errors.push((packsForSync[pp].name || "共享画笔") + "：" + oneMsg);
                try {
                  psList = await fetchPsListRaw(true);
                  state.localListMeta = psList;
                } catch (eRelistSyncPs) {}
              }
              if ((pp + 1) % 2 === 0) await yieldToUI();
            }
          }
        } catch (ePsImportOverall) {
          psImportStats.errors.push((ePsImportOverall && ePsImportOverall.message) ? ePsImportOverall.message : String(ePsImportOverall));
        }
        state.lastSharedPsStats = psImportStats;
        if ((psImportStats.added > 0 || psImportStats.updated > 0) && state.loaded) {
          updateSharedStatus("正在刷新 Photoshop 画笔列表…");
          try { await loadBrushes(false); } catch (eReloadAfterSyncPs) {}
        }
        updateSharedSummary();
      }
      updateSharedSummary();
      var c = result.counts || {};
      var copied = Number(c.copied) || 0;
      var addedN = Number(c.added) || 0, updatedN = Number(c.updated) || 0, removedN = Number(c.removed) || 0;
      var changeText = "已是最新";
      if (copied > 0) changeText = "复制 " + copied + " 个包（新增 " + addedN + "，更新 " + updatedN + "，移除 " + removedN + "）";
      else if (removedN > 0 || addedN > 0 || updatedN > 0) changeText = "新增 " + addedN + "，更新 " + updatedN + "，移除 " + removedN;
      var psText = "";
      var psStat = state.lastSharedPsStats;
      if (psStat && bridge.evalScript && !bridge.mock && packsForSync.length) {
        var psBits = [];
        if (psStat.added) psBits.push("导入 " + psStat.added + " 个包");
        if (psStat.updated) psBits.push("更新 " + psStat.updated + " 个包");
        if (!psStat.added && !psStat.updated && !psStat.errors.length) psBits.push("已是最新");
        if (psStat.errors.length) psBits.push(psStat.errors.length + " 个包导入失败");
        psText = " · PS：" + psBits.join("，");
      }
      var msg = "共享画笔同步完成：" + changeText + " · 共 " + state.sharedAll.length + " 支" + psText;
      var hasPsErrors = !!(psStat && psStat.errors && psStat.errors.length);
      updateSharedStatus(hasPsErrors ? (msg + "；" + psStat.errors[0]) : msg, !hasPsErrors);
      if (manual && bridge.toast) bridge.toast(hasPsErrors ? (msg + "；" + psStat.errors[0]) : msg, hasPsErrors);
      return true;
    } catch (err) {
      var em = (err && err.message) ? err.message : String(err);
      updateSharedStatus("同步失败：" + em, false);
      if (manual && bridge.toast) bridge.toast("同步共享画笔失败：" + em, true);
      return false;
    } finally {
      state.sharedSyncing = false;
      if (brushSharedSyncBtn) {
        brushSharedSyncBtn.disabled = false;
        brushSharedSyncBtn.textContent = "同步共享画笔";
      }
      try { refreshBrushCacheCounts(); } catch (eCacheCnt) {}
    }
  }

  function localGroupStats(groupLabel) {
    var order = [], counts = {};
    for (var i = 0; i < state.localAll.length; i++) {
      var g = groupOf(state.localAll[i]);
      if (!counts[g]) { counts[g] = 0; order.push(g); }
      counts[g]++;
    }
    return { ordinal: order.indexOf(groupLabel), count: counts[groupLabel] || 0 };
  }

  // ===== 共享画笔：电脑名身份 =====
  function getMachineName() {
    var name = "";
    try {
      if (bridge && typeof bridge.hostname === "function") name = String(bridge.hostname() || "");
    } catch (eHost1) {}
    if (!name) {
      try {
        if (typeof process !== "undefined" && process.env) name = String(process.env.COMPUTERNAME || process.env.HOSTNAME || "");
      } catch (eHost2) {}
    }
    return name;
  }

  function sanitizeAuthorName(raw) {
    var s = String(raw || "")
      .replace(/[\u0000-\u001f\\/:*?"<>|]/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^\s+|\s+$/g, "");
    if (s.length > 40) s = s.slice(0, 40).replace(/\s+$/g, "");
    return s || "我的电脑";
  }

  function authorStateFile() {
    var dir = sharedStateDir();
    if (!dir || !bridge || !bridge.path) return "";
    return bridge.path.join(dir, "author.json");
  }

  function loadAuthorState() {
    var st = { machineId: "", assignments: {} };
    try {
      var fp = authorStateFile();
      if (fp && bridge.fs.existsSync(fp)) {
        var obj = JSON.parse(bridge.fs.readFileSync(fp, "utf8"));
        if (obj && typeof obj === "object") {
          st.machineId = String(obj.machineId || "");
          if (obj.assignments && typeof obj.assignments === "object") st.assignments = obj.assignments;
        }
      }
    } catch (eAuthorLoad) {}
    if (!st.machineId) st.machineId = "m-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
    return st;
  }

  function saveAuthorState(st) {
    try {
      var fp = authorStateFile();
      if (fp) writeLocalJsonAtomic(fp, {
        version: 1,
        machineId: st.machineId,
        assignments: st.assignments || {}
      });
    } catch (eAuthorSave) {}
  }

  function authorRootKey(root) {
    return String(root || "").replace(/\\/g, "/").replace(/\/+$/g, "").toLowerCase();
  }

  // 为当前电脑分配共享目录里的作者文件夹：默认用电脑名，重名时自动追加 2、3…；结果按共享目录持久记住
  function getAuthorFolderForRoot(root, mod, hashFn) {
    var st = loadAuthorState();
    var key = authorRootKey(root);
    var packsDir = bridge.path.join(root, "packs");
    mod.ensureDir(bridge.fs, bridge.path, packsDir);
    function markerOwned(dirPath) {
      try {
        var mk = bridge.path.join(dirPath, ".mumu-owner");
        if (bridge.fs.existsSync(mk) && String(bridge.fs.readFileSync(mk, "utf8") || "").trim() === st.machineId) return true;
      } catch (eMarker) {}
      return false;
    }
    function claimFolder(name) {
      var dirPath = bridge.path.join(packsDir, name);
      mod.ensureDir(bridge.fs, bridge.path, dirPath);
      try { bridge.fs.writeFileSync(bridge.path.join(dirPath, ".mumu-owner"), st.machineId, "utf8"); } catch (eMkWrite) {}
      st.assignments[key] = name;
      saveAuthorState(st);
      return name;
    }
    var existing = st.assignments[key] ? String(st.assignments[key]) : "";
    if (existing) return claimFolder(existing);

    var used = {};
    try {
      var manifest = mod.scanShared(bridge.fs, bridge.path, root, hashFn);
      var packs = manifest && manifest.packs ? manifest.packs : [];
      for (var mi = 0; mi < packs.length; mi++) {
        if (packs[mi] && packs[mi].author) used[String(packs[mi].author).toLowerCase()] = true;
      }
    } catch (eScanAuthor) {}
    var dirNames = [];
    try { dirNames = bridge.fs.readdirSync(packsDir); } catch (eDirNames) {}
    for (var di = 0; di < dirNames.length; di++) {
      var dn = String(dirNames[di]);
      if (!dn || /\.abr$/i.test(dn)) continue;
      var dnPath = bridge.path.join(packsDir, dn);
      var dnStat;
      try { dnStat = bridge.fs.statSync(dnPath); } catch (eDnStat) { continue; }
      if (!dnStat || !dnStat.isDirectory || !dnStat.isDirectory()) continue;
      if (markerOwned(dnPath)) {
        st.assignments[key] = dn;
        saveAuthorState(st);
        return dn;
      }
      used[dn.toLowerCase()] = true;
    }

    var base = sanitizeAuthorName(getMachineName());
    for (var n = 1; n <= 99; n++) {
      var cand = n === 1 ? base : (base + " " + n);
      if (used[cand.toLowerCase()]) continue;
      var candDir = bridge.path.join(packsDir, cand);
      if (bridge.fs.existsSync(candDir)) continue;
      try {
        bridge.fs.mkdirSync(candDir);
      } catch (eMkdir) {
        if (eMkdir && eMkdir.code && eMkdir.code !== "EEXIST") throw eMkdir;
        if (bridge.fs.existsSync(candDir)) {
          if (markerOwned(candDir)) {
            st.assignments[key] = cand;
            saveAuthorState(st);
            return cand;
          }
          continue;
        }
        throw eMkdir;
      }
      return claimFolder(cand);
    }
    var fallback = base + " " + String(st.machineId).slice(-4);
    return claimFolder(fallback);
  }

  async function buildGroupAbrData(groupLabel) {
    if (bridge.ensureHost) { try { await bridge.ensureHost(); } catch (eHostBuild) {} }
    var pathRes = await bridge.evalScript("PSL_GetBrushDataPath()", 8000);
    var dataPath = bridge.payload ? bridge.payload(pathRes) : pathRes;
    if (!dataPath) throw new Error("没有找到 Photoshop 画笔数据文件");
    var buf = bridge.fs.readFileSync(dataPath);
    if (!buf || !buf.byteLength) throw new Error("画笔数据文件为空");
    var bytes = new Uint8Array(buf.buffer, buf.byteOffset || 0, buf.byteLength);
    var stats = localGroupStats(groupLabel);
    var parts = String(groupLabel).split(" / ");
    var displayName = parts[parts.length - 1] || groupLabel;
    var built = window.MumuBrushAbr.buildGroupAbr(bytes, groupLabel, {
      groupOrdinal: stats.ordinal,
      brushCount: stats.count,
      displayName: displayName
    });
    return { built: built, displayName: displayName };
  }

  async function publishBrushGroup(groupLabel) {
    if (!groupLabel || state.publishing) return;
    if (!bridge || !bridge.evalScript || !bridge.fs || !bridge.path) {
      if (bridge && bridge.toast) bridge.toast("保存到画笔库需要面板桥接与本地文件权限", true);
      return;
    }
    if (!window.MumuBrushAbr || typeof window.MumuBrushAbr.buildGroupAbr !== "function") {
      if (bridge.toast) bridge.toast("画笔导出组件未加载，请重载面板", true);
      return;
    }
    var raw = "";
    try { if (brushSetSaveDir) persistBrushSaveDir(); } catch (ePersistBeforePublish) {}
    raw = String(state.saveDir || "").trim();
    if (!raw) {
      if (bridge.toast) bridge.toast("请先在画笔库设置里选择「画笔保存位置」", true);
      return;
    }
    state.publishing = true;
    try {
      var root = normalizeSaveRoot(raw);
      var mod = sharedMod();
      if (!mod) throw new Error("画笔本地文件组件未加载，请重载面板");
      mod.ensureDir(bridge.fs, bridge.path, root);
      if (!bridge.fs.existsSync(root)) throw new Error("画笔保存位置不可用或无法创建：" + root);
      var builtInfo = await buildGroupAbrData(groupLabel);
      var built = builtInfo.built;
      var displayName = builtInfo.displayName;
      var packsDir = bridge.path.join(root, "packs");
      mod.ensureDir(bridge.fs, bridge.path, packsDir);
      var fileName = mod.safeFileName(displayName) + ".abr";
      var destPath = bridge.path.join(packsDir, fileName);
      if (bridge.fs.existsSync(destPath)) {
        var okOverwrite = true;
        if (typeof bridge.askConfirm === "function") {
          try {
            okOverwrite = await bridge.askConfirm("保存画笔到画笔库",
              "画笔保存位置已有「" + fileName + "」，用当前分组覆盖更新？");
          } catch (eAskOv) { okOverwrite = false; }
        }
        if (!okOverwrite) return;
      }
      writeAbrFile(destPath, built.bytes);
      // 更新画笔保存位置的 manifest，方便直接共享该文件夹给其他人同步
      try {
        var hashFn = (typeof bridge.hashBuffer === "function")
          ? function (b) { return bridge.hashBuffer(b); }
          : null;
        mod.scanShared(bridge.fs, bridge.path, root, hashFn);
      } catch (eScanSave) { console.warn("[MuMu助手] 更新画笔保存位置清单失败:", eScanSave); }
      // 如果共享位置正好就是同一个文件夹，顺手刷新插件里的共享列表（同步写入 shared 子目录，不会扫描到自己）
      if (state.sharedPath) {
        try {
          var sharedRootSame = normalizeSharedRoot(state.sharedPath);
          if (sharedRootSame.toLowerCase() === root.toLowerCase()) await syncSharedBrushes(false);
        } catch (eSameShare) {}
      }
      if (bridge.toast) {
        bridge.toast("已保存到画笔保存位置：" + fileName + "（" + built.brushCount + " 支）", false, {
          label: "打开文件夹",
          onClick: function () {
            if (bridge.openFolder) bridge.openFolder(root);
            else if (bridge.revealFile) bridge.revealFile(destPath);
          }
        });
      }
    } catch (err) {
      var msg = (err && err.message) ? err.message : String(err);
      if (bridge && bridge.toast) bridge.toast("保存到画笔库失败：" + msg, true);
    } finally {
      state.publishing = false;
    }
  }

  // 上传本地分组到共享位置：packs/<电脑名>/<分组名>.abr，按电脑名隔离作者，重名电脑追加 2、3…
  async function uploadBrushGroupToShared(groupLabel) {
    if (!groupLabel || state.publishing) return;
    if (!bridge || !bridge.evalScript || !bridge.fs || !bridge.path) {
      if (bridge && bridge.toast) bridge.toast("上传共享画笔需要面板桥接与本地文件权限", true);
      return;
    }
    if (!window.MumuBrushAbr || typeof window.MumuBrushAbr.buildGroupAbr !== "function") {
      if (bridge.toast) bridge.toast("画笔导出组件未加载，请重载面板", true);
      return;
    }
    var mod = sharedMod();
    if (!mod) {
      if (bridge.toast) bridge.toast("画笔本地文件组件未加载，请重载面板", true);
      return;
    }
    try { if (brushSetShared) persistBrushSharedSetting(); } catch (ePersistBeforeUpload) {}
    var raw = String(state.sharedPath || "").trim();
    if (!raw) {
      if (bridge.toast) bridge.toast("请先在画笔库设置里填写「共享位置」", true);
      try {
        openBrushSettings();
        if (brushSetShared) { brushSetShared.focus(); if (brushSetShared.select) brushSetShared.select(); }
      } catch (eOpenSharedSet) {}
      return;
    }
    state.publishing = true;
    try {
      var root = normalizeSharedRoot(raw);
      mod.ensureDir(bridge.fs, bridge.path, root);
      if (!bridge.fs.existsSync(root)) throw new Error("共享位置不可用或无法访问：" + root);
      var builtInfo = await buildGroupAbrData(groupLabel);
      var built = builtInfo.built;
      var displayName = builtInfo.displayName;
      var hashFn = (typeof bridge.hashBuffer === "function")
        ? function (b) { return bridge.hashBuffer(b); }
        : null;
      var authorFolder = getAuthorFolderForRoot(root, mod, hashFn);
      var authorDir = bridge.path.join(root, "packs", authorFolder);
      mod.ensureDir(bridge.fs, bridge.path, authorDir);
      var fileName = mod.safeFileName(displayName) + ".abr";
      var destPath = bridge.path.join(authorDir, fileName);
      if (bridge.fs.existsSync(destPath)) {
        var okUploadOverwrite = true;
        if (typeof bridge.askConfirm === "function") {
          try {
            okUploadOverwrite = await bridge.askConfirm("上传到共享画笔",
              "共享位置里已有「" + authorFolder + "/" + fileName + "」，用当前分组覆盖更新？");
          } catch (eAskUploadOv) { okUploadOverwrite = false; }
        }
        if (!okUploadOverwrite) return;
      }
      writeAbrFile(destPath, built.bytes);
      try { mod.scanShared(bridge.fs, bridge.path, root, hashFn); } catch (eScanUpload) {
        console.warn("[MuMu助手] 更新共享画笔清单失败:", eScanUpload);
      }
      var synced = await syncSharedBrushes(false);
      if (!synced) {
        if (bridge.toast) bridge.toast("已上传到共享位置，但刷新共享列表失败，请点「同步共享画笔」重试", true);
        return;
      }
      if (bridge.toast) {
        bridge.toast("已上传到共享画笔：" + authorFolder + "/" + fileName + "（" + built.brushCount + " 支）", false, {
          label: "打开共享位置",
          onClick: function () {
            if (bridge.openFolder) bridge.openFolder(root);
            else if (bridge.revealFile) bridge.revealFile(destPath);
          }
        });
      }
    } catch (err) {
      var msg = (err && err.message) ? err.message : String(err);
      if (bridge && bridge.toast) bridge.toast("上传共享画笔失败：" + msg, true);
    } finally {
      state.publishing = false;
    }
  }

  async function fetchPsListRaw(force) {
    if (!bridge || !bridge.evalScript) throw new Error("面板桥接未就绪，请重载面板");
    if (bridge.ensureHost) { try { await bridge.ensureHost(); } catch (eH) {} }
    var res = await bridge.evalScript(force ? "PSL_GetBrushPresets(true)" : "PSL_GetBrushPresets()", 15000);
    var raw = bridge.payload ? bridge.payload(res) : res;
    var list = parseBrushList(raw);
    state.localListMeta = list;
    return list;
  }
  function topGroupsOf(list) {
    var seen = {}, out = [];
    for (var i = 0; i < list.length; i++) {
      var g = String(list[i].group || "");
      if (!g) continue;
      var top = g.split(" / ")[0];
      if (top && !seen[top]) { seen[top] = true; out.push(top); }
    }
    return out;
  }
  function wrapperExistsInList(list, wrapper) {
    if (!wrapper || !list) return false;
    for (var i = 0; i < list.length; i++) {
      var g = String(list[i].group || "");
      if (g === wrapper || g.indexOf(wrapper + " / ") === 0) return true;
    }
    return false;
  }
  function removeLocalWrapperItems(wrapper) {
    if (!wrapper) return;
    var next = [];
    for (var i = 0; i < state.localAll.length; i++) {
      var g = String(state.localAll[i].group || "");
      if (g === wrapper || g.indexOf(wrapper + " / ") === 0) continue;
      next.push(state.localAll[i]);
    }
    state.localAll = next;
  }

  // 把一个共享画笔包以「顶层平铺分组」导入 Photoshop：
// 直接把 ABR 里的画笔放进 PS 分组，而不是先套一层 ABR 分组再被 PS 套外层分组，避免越导越嵌套。
  async function installSharedPackFlatToPs(pack, currentList, cacheDir) {
    if (!bridge || !bridge.evalScript || !bridge.fs || !bridge.path) throw new Error("面板桥接未就绪，请重载面板");
    if (!window.MumuBrushAbr || typeof window.MumuBrushAbr.buildFlatAbr !== "function") {
      throw new Error("画笔导出组件未加载，请重载面板");
    }
    var localFile = resolvePackLocalPath(cacheDir, pack);
    if (!localFile) throw new Error("同步目录里缺少这个共享画笔文件，请先同步共享画笔");
    var buf = bridge.fs.readFileSync(localFile);
    if (!buf || !buf.byteLength) throw new Error("共享画笔文件为空");
    var bytes = new Uint8Array(buf.buffer, buf.byteOffset || 0, buf.byteLength);
    var built = window.MumuBrushAbr.buildFlatAbr(bytes);
    if (!built || !(built.brushCount > 0)) throw new Error("共享画笔文件里没有可导入的画笔");
    var display = String(pack.name || bridge.path.basename(localFile).replace(/\.abr$/i, "") || "共享画笔");
    var baseName = safeFileName(display) || "共享画笔";
    if (baseName.length > 72) baseName = baseName.slice(0, 72);
    var baseDir = brushConfigBaseDir() || sharedStateDir();
    if (!baseDir) throw new Error("无法创建导入临时目录");
    var stamp = Date.now() + "-" + Math.floor(Math.random() * 100000);
    var tmpDir = bridge.path.join(baseDir, "tmp-sync-" + stamp);
    var mod = sharedMod();
    if (mod) {
      mod.ensureDir(bridge.fs, bridge.path, tmpDir);
    } else {
      try { if (!bridge.fs.existsSync(baseDir)) bridge.fs.mkdirSync(baseDir); } catch (eTmpDir0) {}
      try { bridge.fs.mkdirSync(tmpDir); } catch (eTmpDir1) {}
    }
    var tmpPath = bridge.path.join(tmpDir, baseName + ".abr");
    try {
      writeAbrFile(tmpPath, built.bytes);
      var beforeTops = topGroupsOf(currentList || []);
      var beforeMap = {};
      for (var bt = 0; bt < beforeTops.length; bt++) beforeMap[beforeTops[bt]] = true;
      var impRaw = await bridge.evalScript("PSL_ImportBrushAbr('" + escJs(tmpPath) + "')", 30000);
      var impVal = bridge.payload ? bridge.payload(impRaw) : impRaw;
      var added = parseInt(impVal, 10);
      if (!(added > 0)) throw new Error("Photoshop 没有导入任何画笔");
      var after = await fetchPsListRaw(false);
      var afterTops = topGroupsOf(after);
      var newTops = [];
      for (var at = 0; at < afterTops.length; at++) {
        if (!beforeMap[afterTops[at]]) newTops.push(afterTops[at]);
      }
      var lowBase = baseName.toLowerCase();
      var wrapper = "";
      for (var nt = 0; nt < newTops.length; nt++) {
        var low = String(newTops[nt] || "").toLowerCase();
        if (low === lowBase || low.indexOf(lowBase) === 0) { wrapper = newTops[nt]; break; }
      }
      if (!wrapper) wrapper = newTops[0] || "";
      if (!wrapper) throw new Error("导入成功但没有找到新的 Photoshop 画笔分组");
      var m = {
        hash: pack.hash || "",
        wrapper: wrapper,
        packName: pack.name || "",
        flat: true,
        brushCount: built.brushCount,
        updatedAt: Date.now()
      };
      return { mapping: m, list: after, brushCount: built.brushCount };
    } finally {
      removeTempDirRecursive(tmpDir);
    }
  }

  // 按需把单个共享包导入/更新到 Photoshop；包未变化且分组还在时完全跳过，不下载也不重导入
  async function importSharedPackIfNeeded(pack, currentList, cacheDir) {
    if (!bridge || !bridge.evalScript) throw new Error("面板桥接未就绪，请重载面板");
    if (!cacheDir) throw new Error("请先设置画笔保存位置");
    var current = currentList || [];
    var m = state.sharedMappings[pack.id];
    var wrapperPresent = !!(m && m.wrapper && wrapperExistsInList(current, m.wrapper));
    if (m && wrapperPresent && m.flat === true && m.hash === pack.hash) {
      return { status: "skipped", mapping: m, list: current };
    }
    var existed = !!wrapperPresent;
    if (existed) {
      // 共享包内容变化：删除旧的受管分组再重建，保持单层分组、不嵌套
      try {
        await bridge.evalScript("PSL_DeleteBrushGroup('" + escJs(m.wrapper) + "')", 15000);
      } catch (eDelOldPack) {
        var dm = String((eDelOldPack && eDelOldPack.message) || eDelOldPack || "");
        if (dm.indexOf("未找到") < 0) throw eDelOldPack;
      }
      var filtered = [];
      for (var fi = 0; fi < current.length; fi++) {
        var fg = String(current[fi].group || "");
        if (fg === m.wrapper || fg.indexOf(m.wrapper + " / ") === 0) continue;
        filtered.push(current[fi]);
      }
      current = filtered;
      removeLocalWrapperItems(m.wrapper);
      delete state.sharedMappings[pack.id];
      saveSharedMappings();
    }
    try {
      var res = await installSharedPackFlatToPs(pack, current, cacheDir);
      state.sharedMappings[pack.id] = res.mapping;
      saveSharedMappings();
      return {
        status: existed ? "updated" : "added",
        mapping: res.mapping,
        list: res.list,
        brushCount: res.brushCount
      };
    } catch (eInstall) {
      if (existed) {
        // 导入重建失败时，尽量把共享包重新导回 Photoshop（可能带嵌套），至少不让画笔从 PS 里消失
        try {
          var localFile = resolvePackLocalPath(cacheDir, pack);
          if (localFile) {
            await bridge.evalScript("PSL_ImportBrushAbr('" + escJs(localFile) + "')", 30000);
            try { await fetchPsListRaw(true); } catch (eRestoreList) {}
          }
        } catch (eRestorePack) {}
      }
      throw eInstall;
    }
  }

  async function ensureSharedPackLoaded(item) {
    if (!bridge || !bridge.evalScript) throw new Error("面板桥接未就绪，请重载面板");
    var pack = findSharedPack(item.packId);
    if (!pack) throw new Error("共享画笔包不在当前清单中，请先同步共享画笔");
    var cacheDir = sharedCacheDir();
    if (!cacheDir) throw new Error("请先在画笔库设置里选择「画笔保存位置」并同步共享画笔");
    var current = (state.localListMeta && state.localListMeta.length) ? state.localListMeta : await fetchPsListRaw(false);
    var r = await importSharedPackIfNeeded(pack, current, cacheDir);
    if (r.list) state.localListMeta = r.list;
    return { mapping: r.mapping, list: r.list || current };
  }

  /* ---------------- 画笔库设置（保存位置 / 共享位置） ---------------- */
  function openBrushSettings() {
    if (brushSetSaveDir) brushSetSaveDir.value = state.saveDir || "";
    if (brushSetShared) brushSetShared.value = state.sharedPath || "";
    updateSharedStatus("");
    updateSharedSummary();
    refreshBrushCacheCounts();
    setBrushCacheStatus("");
    if (brushSetMask) brushSetMask.hidden = false;
  }
  function closeBrushSettings() {
    if (brushSetMask) brushSetMask.hidden = true;
  }
  if (brushSettingsBtn) brushSettingsBtn.addEventListener("click", openBrushSettings);
  if (brushSetMask) brushSetMask.addEventListener("mousedown", function (e) {
    if (e.target === brushSetMask) closeBrushSettings();
  });

  function reloadSharedCacheAfterSaveDirChange() {
    _sharedAbrCache = {};
    state.sharedItemsToken++;
    state.sharedItemsLoading = false;
    loadSharedCache();
    try {
      if (state.loaded) {
        rebuildMergedState();
        if (brushView && !brushView.hidden) ensureSharedItemsLoaded();
      }
    } catch (eReloadSharedUi) {}
    try { updateSharedSummary(); } catch (eSummaryDir) {}
    try { refreshBrushCacheCounts(); } catch (eCacheDir) {}
  }

  function persistBrushSaveDir() {
    if (!brushSetSaveDir) return false;
    var v = String(brushSetSaveDir.value || "").replace(/^\s+|\s+$/g, "");
    if (v === String(state.saveDir || "")) return false;
    if (!v) {
      state.saveDir = "";
      setSettingValue("brushSaveDir", "");
      reloadSharedCacheAfterSaveDirChange();
      return true;
    }
    try {
      var root = normalizeSaveRoot(v);
      var mod = sharedMod();
      if (mod && bridge && bridge.fs && bridge.path) {
        mod.ensureDir(bridge.fs, bridge.path, root);
        if (!bridge.fs.existsSync(root)) throw new Error("无法创建目录（可能没有写入权限）");
      }
      state.saveDir = root;
      setSettingValue("brushSaveDir", root);
      brushSetSaveDir.value = root;
      reloadSharedCacheAfterSaveDirChange();
      return true;
    } catch (eSaveDir) {
      var msg = (eSaveDir && eSaveDir.message) ? eSaveDir.message : String(eSaveDir);
      if (bridge && bridge.toast) bridge.toast("画笔保存位置无效：" + msg, true);
      brushSetSaveDir.value = state.saveDir || "";
      return false;
    }
  }
  if (brushSetSaveDir) {
    brushSetSaveDir.addEventListener("change", function () { persistBrushSaveDir(); });
    brushSetSaveDir.addEventListener("keydown", function (e) {
      if (e.key === "Enter") persistBrushSaveDir();
    });
  }
  if (brushSetSaveBrowse) {
    brushSetSaveBrowse.addEventListener("click", async function () {
      if (!bridge || !bridge.evalScript) {
        if (bridge && bridge.toast) bridge.toast("面板桥接未就绪，请重载面板", true);
        return;
      }
      try {
        if (bridge.ensureHost) { try { await bridge.ensureHost(); } catch (eHostPick) {} }
        var cur = String((brushSetSaveDir && brushSetSaveDir.value) || state.saveDir || "").trim();
        var res = await bridge.evalScript("PSL_PickFolder('" + escJs(cur) + "')", 120000);
        var picked = bridge.payload ? bridge.payload(res) : res;
        if (!picked) return;
        if (brushSetSaveDir) brushSetSaveDir.value = picked;
        persistBrushSaveDir();
      } catch (ePick) {
        var pickMsg = (ePick && ePick.message) ? ePick.message : String(ePick);
        if (pickMsg === "CANCEL") return;
        if (bridge && bridge.toast) bridge.toast("选择画笔保存位置失败：" + pickMsg, true);
      }
    });
  }
  if (brushSetSaveOpen) {
    brushSetSaveOpen.addEventListener("click", function () {
      persistBrushSaveDir();
      try {
        var openRoot = normalizeSaveRoot(state.saveDir);
        var modOpen = sharedMod();
        if (modOpen && bridge && bridge.fs && bridge.path) modOpen.ensureDir(bridge.fs, bridge.path, openRoot);
        if (!bridge || !bridge.fs || !bridge.fs.existsSync(openRoot)) throw new Error("画笔保存位置不存在或无法访问");
        if (bridge.openFolder) bridge.openFolder(openRoot);
        else if (bridge.revealFile) bridge.revealFile(openRoot);
      } catch (eOpenSave) {
        if (bridge && bridge.toast) bridge.toast("打开画笔保存位置失败：" + ((eOpenSave && eOpenSave.message) || eOpenSave), true);
      }
    });
  }

  var _brushSharedSaveTimer = null;
  function persistBrushSharedSetting() {
    if (!brushSetShared) return false;
    var v = String(brushSetShared.value || "").replace(/^\s+|\s+$/g, "");
    if (v === String(state.sharedPath || "")) return false;
    state.sharedPath = v;
    setSettingValue("brushSharedPath", v);
    updateSharedSummary();
    return true;
  }
  if (brushSetShared) {
    brushSetShared.addEventListener("input", function () {
      clearTimeout(_brushSharedSaveTimer);
      _brushSharedSaveTimer = setTimeout(function () { try { persistBrushSharedSetting(); } catch (e) {} }, 300);
    });
    brushSetShared.addEventListener("change", function () {
      clearTimeout(_brushSharedSaveTimer);
      if (persistBrushSharedSetting()) updateSharedStatus("");
    });
    brushSetShared.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        clearTimeout(_brushSharedSaveTimer);
        if (persistBrushSharedSetting()) updateSharedStatus("");
      }
    });
  }
  if (brushSharedSyncBtn) {
    brushSharedSyncBtn.addEventListener("click", async function () {
      clearTimeout(_brushSharedSaveTimer);
      persistBrushSharedSetting();
      try { persistBrushSaveDir(); } catch (ePersistSaveBeforeSync) {}
      await syncSharedBrushes(true);
    });
  }
  if (brushSharedOpenBtn) {
    brushSharedOpenBtn.addEventListener("click", function () {
      clearTimeout(_brushSharedSaveTimer);
      persistBrushSharedSetting();
      try {
        var root = normalizeSharedRoot(state.sharedPath);
        if (!bridge || !bridge.fs || !bridge.fs.existsSync(root)) throw new Error("共享位置不存在或无法访问");
        if (bridge.openFolder) bridge.openFolder(root);
        else if (bridge.revealFile) bridge.revealFile(root);
      } catch (eOpenShared) {
        if (bridge && bridge.toast) bridge.toast("打开共享位置失败：" + ((eOpenShared && eOpenShared.message) || eOpenShared), true);
      }
    });
  }

  /* ---------------- 共享画笔同步目录管理（查看占用 / 打开位置 / 清理同步画笔） ---------------- */
  function formatCacheSize(bytes) {
    bytes = Number(bytes) || 0;
    if (bytes <= 0) return "0 B";
    if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + " GB";
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + " MB";
    if (bytes >= 1024) return Math.round(bytes / 1024) + " KB";
    return Math.round(bytes) + " B";
  }

  function scanSharedBrushCache() {
    var root = sharedCacheDir();
    var files = [];
    var totalBytes = 0;
    if (!root || !bridge || !bridge.fs || !bridge.path) return { root: root || "", files: files, count: 0, bytes: 0 };
    var walk = function (dir) {
      var names = [];
      try { names = bridge.fs.readdirSync(dir); } catch (eRd) { return; }
      for (var i = 0; i < names.length; i++) {
        var nm = String(names[i]);
        var full = bridge.path.join(dir, nm);
        var st = null;
        try { st = bridge.fs.statSync(full); } catch (eSt) { continue; }
        if (!st) continue;
        if (st.isDirectory && st.isDirectory()) walk(full);
        else if (/\.abr$/i.test(nm)) {
          var size = Number(st.size) || 0;
          totalBytes += size;
          files.push({ path: full, size: size });
        }
      }
    };
    try { if (bridge.fs.existsSync(root)) walk(root); } catch (eScan) {}
    return { root: root, files: files, count: files.length, bytes: totalBytes };
  }

  function setBrushCacheStatus(text, ok) {
    if (!brushCacheStatus) return;
    brushCacheStatus.hidden = !text;
    brushCacheStatus.textContent = text || "";
    brushCacheStatus.className = "remote-status" + (ok === undefined ? "" : ok ? " ok" : " err");
  }

  function refreshBrushCacheCounts() {
    var info = scanSharedBrushCache();
    if (!info.root) {
      var hasSaveDir = !!String(state.saveDir || "").trim();
      if (brushCachePathEl) brushCachePathEl.textContent = hasSaveDir ? "无法定位同步目录（请检查画笔保存位置）" : "尚未设置画笔保存位置";
      if (brushCacheSummary) brushCacheSummary.textContent = hasSaveDir ? "" : "同步的共享画笔会保存到「画笔保存位置\\shared」";
      if (brushCacheClearBtn) brushCacheClearBtn.disabled = true;
      return info;
    }
    if (brushCachePathEl) brushCachePathEl.textContent = "位置：" + info.root;
    if (brushCacheSummary) brushCacheSummary.textContent = "当前已同步：" + info.count + " 个文件 · 占用 " + formatCacheSize(info.bytes);
    if (brushCacheClearBtn) brushCacheClearBtn.disabled = info.count === 0;
    return info;
  }

  function pruneEmptyCacheDirs(dir, keepRoot) {
    var names = [];
    try { names = bridge.fs.readdirSync(dir); } catch (eRd2) { return; }
    for (var i = 0; i < names.length; i++) {
      var full = bridge.path.join(dir, String(names[i]));
      var st = null;
      try { st = bridge.fs.statSync(full); } catch (eSt2) { continue; }
      if (st && st.isDirectory && st.isDirectory()) {
        pruneEmptyCacheDirs(full, false);
        try {
          if (bridge.fs.readdirSync(full).length === 0 && typeof bridge.fs.rmdirSync === "function") bridge.fs.rmdirSync(full);
        } catch (eRm) {}
      }
    }
    if (!keepRoot) {
      try {
        if (bridge.fs.readdirSync(dir).length === 0 && typeof bridge.fs.rmdirSync === "function") bridge.fs.rmdirSync(dir);
      } catch (eRm2) {}
    }
  }

  // 清理同步缓存前，先把共享 .abr 里的真实笔尖/描边缩略图生成并保存到
  // brush-import-thumbs.json；清理后已导入 PS 的共享分组会按普通本地分组显示，
  // 此时 Brushes.psp 可能还没写入这些新导入画笔，靠这份缓存避免整组变成占位白点。
  async function preserveSharedThumbsBeforeClear(cacheDir) {
    var res = { saved: 0, failed: 0 };
    if (!cacheDir || !bridge || !bridge.fs || !bridge.path) return res;
    if (!window.agPsdAbr || typeof window.agPsdAbr.readAbr !== "function") return res;
    if (typeof bridge.fs.readFileSync !== "function") return res;
    try { loadImportedThumbCache(); } catch (eLoadThumbs) {}
    var map = state.sharedMappings || {};
    var ids = Object.keys(map);
    if (!ids.length) return res;
    var changed = false;
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      var m = map[id];
      if (!m || !m.wrapper) continue;
      var rel = String(id).replace(/\//g, "\\");
      var localPath = bridge.path.join(cacheDir, rel);
      if (!bridge.fs.existsSync(localPath)) { res.failed++; continue; }
      setBrushCacheStatus("正在保存共享画笔缩略图 " + (i + 1) + "/" + ids.length + "…");
      await yieldToUI();
      try {
        var buf = bridge.fs.readFileSync(localPath);
        if (!buf || !buf.byteLength) { res.failed++; continue; }
        var bytes = new Uint8Array(buf.buffer, buf.byteOffset || 0, buf.byteLength);
        var set = buildImportedThumbSet(bytes, localPath, { wrapperName: m.wrapper });
        if (!set || !set.byKey || !Object.keys(set.byKey).length) { res.failed++; continue; }
        var wrapperLow = String(m.wrapper).toLowerCase();
        var kept = [];
        for (var si = 0; si < state.importedThumbSets.length; si++) {
          var oldSet = state.importedThumbSets[si];
          if (oldSet && oldSet.wrapper === wrapperLow) continue;
          kept.push(oldSet);
        }
        kept.push(set);
        state.importedThumbSets = kept.slice(-8);
        changed = true;
        res.saved++;
      } catch (eOneThumbSet) {
        res.failed++;
        console.warn("[MuMu助手] 保存共享画笔缩略图失败:", m.wrapper, eOneThumbSet);
      }
    }
    if (changed) {
      clearThumbCachePrefix("local:");
      saveImportedThumbCache();
    }
    return res;
  }

  async function clearSharedBrushCache() {
    if (state.clearingCache) return;
    var info = refreshBrushCacheCounts();
    if (!info.root) {
      var noDirMsg = "请先在「画笔保存位置」选择文件夹，共享画笔会同步到该目录下的 shared 文件夹。";
      setBrushCacheStatus(noDirMsg, false);
      if (bridge && bridge.toast) bridge.toast(noDirMsg, true);
      return;
    }
    if (!info.count) {
      setBrushCacheStatus("当前没有可清理的同步画笔。", true);
      if (bridge && bridge.toast) bridge.toast("当前没有可清理的同步画笔");
      return;
    }
    var sizeTxt = formatCacheSize(info.bytes);
    var msg = "将清理 " + info.count + " 个同步下来的共享画笔文件（占用 " + sizeTxt + "）。\n\n只删除「画笔保存位置\\shared」里从共享位置下载的画笔副本，不会删除共享目录里的原始 .abr，也不会删除你画画用的 packs 画笔。之前已导入到 Photoshop 的共享分组仍会保留，并作为普通画笔分组继续显示（清理前会先保存这些画笔的缩略图，清理后仍显示真实缩略图，不会变成统一白点）。清理后需要重新点「同步共享画笔」才会再次下载。\n\n位置：" + info.root;
    var ok = false;
    try {
      if (bridge && typeof bridge.askConfirm === "function") ok = await bridge.askConfirm("清理同步画笔", msg);
      else ok = window.confirm(msg);
    } catch (eAskCache) { ok = false; }
    if (!ok) return;
    state.clearingCache = true;
    if (brushCacheClearBtn) brushCacheClearBtn.disabled = true;
    try {
      // 先存缩略图再删 .abr，避免清理后 PS 里已导入的共享分组变成统一白点
      try { await preserveSharedThumbsBeforeClear(info.root); } catch (ePreserveThumbs) {
        console.warn("[MuMu助手] 清理前保存共享画笔缩略图失败:", ePreserveThumbs);
      }
      var deleted = 0, freed = 0;
      for (var i = 0; i < info.files.length; i++) {
        var f = info.files[i];
        try {
          bridge.fs.unlinkSync(f.path);
          deleted++;
          freed += Number(f.size) || 0;
        } catch (eUnlinkCache) {
          console.warn("[MuMu助手] 清理同步画笔文件失败:", f.path, eUnlinkCache);
        }
      }
      pruneEmptyCacheDirs(info.root, true);
      // 清单文件一起清掉，避免列表里还显示已经不存在的同步包；state.json / author.json 在配置目录，不受影响
      try {
        var manifestFile = bridge.path.join(info.root, "manifest.json");
        if (bridge.fs.existsSync(manifestFile)) bridge.fs.unlinkSync(manifestFile);
      } catch (eManifestDel) {}
      _sharedAbrCache = {};
      state.sharedItemsToken++;
      state.sharedItemsLoading = false;
      state.sharedItemsReady = true;
      state.sharedAll = [];
      state.sharedManifest = null;
      updateSharedSummary();
      if (state.loaded) {
        clearThumbCachePrefix("local:");
        rebuildMergedState();
      }
      refreshBrushCacheCounts();
      var doneMsg = "已清理 " + deleted + " 个同步画笔文件，释放 " + formatCacheSize(freed) + "。已导入到 PS 的共享分组仍保留，并已按普通分组显示；需要时再点「同步共享画笔」重新下载。";
      setBrushCacheStatus(doneMsg, true);
      if (bridge && bridge.toast) bridge.toast("已清理同步画笔，释放 " + formatCacheSize(freed));
    } catch (eClearCache) {
      var errMsg = (eClearCache && eClearCache.message) ? eClearCache.message : String(eClearCache);
      setBrushCacheStatus("清理同步画笔失败：" + errMsg, false);
      if (bridge && bridge.toast) bridge.toast("清理同步画笔失败：" + errMsg, true);
    } finally {
      state.clearingCache = false;
      refreshBrushCacheCounts();
    }
  }

  if (brushCacheOpenBtn) {
    brushCacheOpenBtn.addEventListener("click", function () {
      try {
        try { persistBrushSaveDir(); } catch (ePersistBeforeOpenCache) {}
        var root = sharedCacheDir();
        if (!root) throw new Error("请先在「画笔保存位置」选择文件夹");
        if (!bridge || !bridge.fs) throw new Error("本地文件组件未加载");
        if (!bridge.fs.existsSync(root)) {
          var modCache = sharedMod();
          if (modCache && bridge.path) modCache.ensureDir(bridge.fs, bridge.path, root);
          else bridge.fs.mkdirSync(root);
        }
        if (!bridge.fs.existsSync(root)) throw new Error("无法创建同步目录");
        if (bridge.openFolder) bridge.openFolder(root);
        else if (bridge.revealFile) bridge.revealFile(root);
      } catch (eOpenCache) {
        if (bridge && bridge.toast) bridge.toast("打开同步目录失败：" + ((eOpenCache && eOpenCache.message) || eOpenCache), true);
      }
    });
  }
  if (brushCacheClearBtn) {
    brushCacheClearBtn.addEventListener("click", function () { clearSharedBrushCache(); });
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

  // 缩略图按需渲染 + 会话内缓存：只在卡片滚动到可视区域时才真正画 canvas / 编码 PNG
  function brushThumbCacheKey(item, kind) {
    var base = (item && (item.key || item.path || item.name)) || "";
    if (item && item.source === "shared" && item.packHash) base += "|" + item.packHash;
    return String(base) + "|" + kind;
  }

  function clearThumbCachePrefix(prefix) {
    var cache = state.thumbCache || {};
    if (!prefix) { state.thumbCache = {}; return; }
    for (var k in cache) {
      if (Object.prototype.hasOwnProperty.call(cache, k) && k.indexOf(prefix) === 0) delete cache[k];
    }
  }

  function getItemThumbUrl(item, kind) {
    var isStroke = kind === "stroke";
    if (!item) return isStroke ? fallbackStrokeThumb() : fallbackThumb();
    var ck = brushThumbCacheKey(item, kind);
    if (Object.prototype.hasOwnProperty.call(state.thumbCache, ck)) return state.thumbCache[ck];
    var url = "";
    try {
      if (item._dataBrush) {
        var shape = item._dataBrush.shape || {};
        var sid = shape.type === "sampled" ? String(shape.sampledData || "") : "";
        var sampleState = "ready";
        if (sid) {
          var smap = item._sampleMap || (item._sampleCache && item._sampleCache.sampleMap) || {};
          if (!smap[sid]) sampleState = ensureAbrSample(item._sampleCache, sid);
        }
        if (sampleState === "pending") {
          // 超大 ABR 的单个笔尖样本正在后台按需读取：先占位不缓存，读完 refreshLoadedThumbs 自动换真图
          return isStroke ? fallbackStrokeThumb() : fallbackThumb();
        }
        if (sampleState === "ready") {
          if (item._sampleCache && item._sampleCache.sampleMap) item._sampleMap = item._sampleCache.sampleMap;
          url = isStroke
            ? renderBrushStrokeThumb(item._dataBrush, item._sampleMap || {})
            : renderBrushThumb(item._dataBrush, item._sampleMap || {});
        }
      }
      if (!url && item.source !== "shared") {
        var imp = lookupImportedThumb(item);
        if (imp) url = isStroke ? (imp.stroke || "") : (imp.tip || "");
      }
    } catch (eThumbItem) {}
    if (!url) {
      // 本地 Brushes.psp 还在后台解析时先返回占位图，不写入缓存，数据就绪后能换成真实缩略图
      if (item.source === "local" && state.localThumbState === "loading") {
        return isStroke ? fallbackStrokeThumb() : fallbackThumb();
      }
      url = isStroke ? fallbackStrokeThumb() : fallbackThumb();
    }
    state.thumbCache[ck] = url;
    return url;
  }

  var _brushThumbObserver = null;
  function setThumbImageSrc(img, url) {
    if (!img || !url) return;
    if (img.__mumuThumbSrc === url) return;
    img.__mumuThumbSrc = url;
    img.src = url;
  }
  function loadThumbIntoImage(img, item, kind) {
    if (!img || img.isConnected === false) return;
    var url = getItemThumbUrl(item, kind);
    setThumbImageSrc(img, url);
    img.__mumuThumbLoaded = true;
  }
  function observeThumbImage(img, item, kind) {
    var ck = brushThumbCacheKey(item, kind);
    img.setAttribute("data-thumb-kind", kind);
    if (Object.prototype.hasOwnProperty.call(state.thumbCache, ck)) {
      setThumbImageSrc(img, state.thumbCache[ck]);
      img.__mumuThumbLoaded = true;
      return;
    }
    setThumbImageSrc(img, kind === "stroke" ? fallbackStrokeThumb() : fallbackThumb());
    img.__mumuThumbTask = { item: item, kind: kind };
    if (typeof IntersectionObserver !== "function") {
      loadThumbIntoImage(img, item, kind);
      return;
    }
    if (!_brushThumbObserver) {
      _brushThumbObserver = new IntersectionObserver(function (entries) {
        for (var i = 0; i < entries.length; i++) {
          var ent = entries[i];
          if (!ent || !ent.isIntersecting) continue;
          var el = ent.target;
          if (_brushThumbObserver) _brushThumbObserver.unobserve(el);
          var task = el && el.__mumuThumbTask;
          if (task) {
            try { loadThumbIntoImage(el, task.item, task.kind); } catch (eObsLoad) {}
            el.__mumuThumbTask = null;
          }
        }
      }, { root: null, rootMargin: "180px 0px 180px 0px", threshold: 0.01 });
    }
    _brushThumbObserver.observe(img);
  }
  function refreshLoadedThumbs() {
    try {
      var imgs = grid.querySelectorAll("img.brush-thumb-img");
      for (var i = 0; i < imgs.length; i++) {
        var img = imgs[i];
        if (!img.__mumuThumbLoaded) continue;
        var card = img.closest ? img.closest(".brush-card") : null;
        if (!card || !card.__brushItem) continue;
        var kind = img.getAttribute("data-thumb-kind") || "tip";
        loadThumbIntoImage(img, card.__brushItem, kind);
      }
    } catch (eRefreshThumbs) {}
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

  var _brushGridRenderSeq = 0;
  function renderGrid() {
    if (!state.loaded) return;
    var items = filtered();
    if (countEl) countEl.textContent = String(items.length);
    if (state.multiMode) updateMultiUI();
    var seq = ++_brushGridRenderSeq;
    if (_brushThumbObserver) {
      try { _brushThumbObserver.disconnect(); } catch (eDisObs) {}
    }
    grid.innerHTML = "";

    if (!items.length) {
      statusEl.hidden = false;
      statusEl.className = "brush-status";
      statusEl.textContent = state.all.length ? "没有匹配的画笔" : "当前 Photoshop 画笔面板是空的";
      return;
    }
    statusEl.hidden = true;
    statusEl.textContent = "";

    // 先渲染首屏几十张卡片，其余分批追加，避免画笔上千支时一次性建几千个 DOM 卡死界面
    var firstCount = Math.min(items.length, 60);
    var frag = document.createDocumentFragment();
    for (var i = 0; i < firstCount; i++) {
      frag.appendChild(buildCard(items[i]));
    }
    grid.appendChild(frag);
    if (firstCount >= items.length) return;

    var nextIdx = firstCount;
    function scheduleNext(fn) {
      if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(fn);
      else setTimeout(fn, 16);
    }
    function appendMore() {
      if (seq !== _brushGridRenderSeq) return;
      var end = Math.min(nextIdx + 120, items.length);
      var batch = document.createDocumentFragment();
      for (; nextIdx < end; nextIdx++) batch.appendChild(buildCard(items[nextIdx]));
      grid.appendChild(batch);
      if (nextIdx < items.length) scheduleNext(appendMore);
    }
    scheduleNext(appendMore);
  }

  function makeThumbBlock(item, kind, extraClass) {
    var thumb = document.createElement("div");
    thumb.className = "brush-thumb" + (extraClass ? " " + extraClass : "");
    var img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    img.className = "brush-thumb-img";
    observeThumbImage(img, item, kind);
    thumb.appendChild(img);
    return thumb;
  }

  function buildCard(item) {
    var v = state.views;
    var card = document.createElement("div");
    card.className = "brush-card";
    card.setAttribute("draggable", "true");
    card.__brushItem = item;
    card.setAttribute("data-i", String(item.i));
    card.setAttribute("data-path", item.path);
    card.setAttribute("data-name", item.name);
    card.setAttribute("data-key", item.key || item.path || "");
    card.setAttribute("data-source", item.source || "local");
    card.title = item.name + (item.group ? "（" + item.group + "）" : "") + (item.source === "local" ? " · 右键可删除" : " · 共享画笔（只读）");
    var cardKey = item.key || item.path || "";
    if (state.dedupMode && cardKey && state.duplicateKeys[cardKey]) {
      card.classList.add("duplicate");
      var dupBadge = document.createElement("span");
      dupBadge.className = "brush-dup-badge";
      dupBadge.textContent = "重复";
      card.appendChild(dupBadge);
    }
    if (item.source !== "local") {
      card.classList.add("multi-readonly");
    } else {
      var multiChk = document.createElement("span");
      multiChk.className = "brush-check";
      card.appendChild(multiChk);
    }
    if (state.multiMode && cardKey && state.selectedKeys[cardKey]) card.classList.add("selected");

    var hasThumb = false;
    if (v.tip) {
      card.appendChild(makeThumbBlock(item, "tip", "brush-thumb-tip"));
      hasThumb = true;
    }
    if (v.stroke) {
      card.appendChild(makeThumbBlock(item, "stroke", "brush-thumb-stroke"));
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

    if (state.activeKey && (item.key || item.path) === state.activeKey) card.classList.add("active");
    else if (!state.activeKey && state.activePath && item.path === state.activePath) card.classList.add("active");
    return card;
  }

  function updateActiveCard() {
    var cards = grid.querySelectorAll(".brush-card");
    for (var i = 0; i < cards.length; i++) {
      var isActive = state.activeKey
        ? cards[i].getAttribute("data-key") === state.activeKey
        : cards[i].getAttribute("data-path") === state.activePath;
      cards[i].classList.toggle("active", isActive);
    }
  }

  /* ---------------- 拖动排序（同一分组内，顺序记住） ---------------- */
  var dragItem = null;
  var dragCard = null;
  var dragGroup = "";
  var dropCard = null;
  var lastDragEndAt = 0;

  function clearDropMark() {
    if (dropCard) {
      dropCard.classList.remove("drop-before", "drop-after", "drop-invalid");
      dropCard = null;
    }
  }

  function dropPlacement(card, e) {
    var r = card.getBoundingClientRect();
    var dx = (e.clientX || 0) - (r.left + r.width / 2);
    return dx >= 0; // 右半边 → 放到后面（提示条在卡片右侧），左半边 → 放到前面（提示条在卡片左侧）
  }

  function reorderBrushItem(fromItem, targetItem, after) {
    if (!fromItem || !targetItem || fromItem === targetItem) return false;
    var grp = groupOf(fromItem);
    if (groupOf(targetItem) !== grp) return false;
    var oldOrder = state.all.slice();
    var fromIdx = oldOrder.indexOf(fromItem);
    var tIdx = oldOrder.indexOf(targetItem);
    if (fromIdx < 0 || tIdx < 0) return false;
    var next = oldOrder.slice();
    next.splice(fromIdx, 1);
    var newTIdx = next.indexOf(targetItem);
    if (newTIdx < 0) return false;
    next.splice(after ? newTIdx + 1 : newTIdx, 0, fromItem);
    var changed = false;
    for (var i = 0; i < next.length; i++) {
      if (next[i] !== oldOrder[i]) { changed = true; break; }
    }
    if (!changed) return false;
    state.all = next;
    saveGroupOrder(grp);
    return true;
  }

  grid.addEventListener("dragstart", function (e) {
    if (state.multiMode) {
      if (e.preventDefault) e.preventDefault();
      return;
    }
    var card = e.target && e.target.closest ? e.target.closest(".brush-card") : null;
    if (!card || !card.__brushItem) return;
    hideBrushCtx();
    clearDropMark();
    dragCard = card;
    dragItem = card.__brushItem;
    dragGroup = groupOf(dragItem);
    card.classList.add("dragging");
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
      try { e.dataTransfer.setData("text/plain", dragItem.path || dragItem.name || ""); } catch (err) {}
      try { e.dataTransfer.setDragImage(card, 16, 16); } catch (err2) {}
    }
  });

  grid.addEventListener("dragover", function (e) {
    if (!dragItem) return;
    var card = e.target && e.target.closest ? e.target.closest(".brush-card") : null;
    if (!card || !card.__brushItem || card === dragCard) { clearDropMark(); return; }
    e.preventDefault();
    if (e.dataTransfer) { try { e.dataTransfer.dropEffect = "move"; } catch (err) {} }
    var after = dropPlacement(card, e);
    var valid = groupOf(card.__brushItem) === dragGroup;
    if (dropCard && dropCard !== card) clearDropMark();
    dropCard = card;
    card.classList.remove("drop-before", "drop-after", "drop-invalid");
    card.classList.add(valid ? (after ? "drop-after" : "drop-before") : "drop-invalid");
  });

  grid.addEventListener("drop", function (e) {
    if (!dragItem) return;
    var card = e.target && e.target.closest ? e.target.closest(".brush-card") : null;
    var invalidGroup = false;
    if (card && card.__brushItem && card !== dragCard) {
      e.preventDefault();
      var targetItem = card.__brushItem;
      if (groupOf(targetItem) !== dragGroup) {
        invalidGroup = true;
      } else {
        var after = dropPlacement(card, e);
        if (reorderBrushItem(dragItem, targetItem, after)) {
          var st = grid.scrollTop;
          renderGrid();
          grid.scrollTop = st;
        }
      }
    }
    clearDropMark();
    if (invalidGroup && bridge && bridge.toast) bridge.toast("只能在当前分组内拖动排序", true);
    if (dragCard) dragCard.classList.remove("dragging");
    dragCard = null;
    dragItem = null;
    dragGroup = "";
    lastDragEndAt = Date.now();
  });

  grid.addEventListener("dragend", function () {
    clearDropMark();
    if (dragCard) dragCard.classList.remove("dragging");
    dragCard = null;
    dragItem = null;
    dragGroup = "";
    lastDragEndAt = Date.now();
  });

  /* ---------------- 跨分组查重（按画笔内容指纹，不只看名字） ---------------- */
  function hashBytesFallback(bytes) {
    var h1 = 2166136261 >>> 0, h2 = 5381 >>> 0;
    for (var i = 0; i < bytes.length; i++) {
      var b = bytes[i] & 255;
      h1 ^= b; h1 = Math.imul(h1, 16777619) >>> 0;
      h2 = ((h2 << 5) + h2 + b) >>> 0;
    }
    return ("00000000" + h1.toString(16)).slice(-8) + ("00000000" + h2.toString(16)).slice(-8) + ":" + bytes.length;
  }

  function hashStringFallback(str) {
    var s = String(str || "");
    var h1 = 2166136261 >>> 0, h2 = 5381 >>> 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      h1 ^= c; h1 = Math.imul(h1, 16777619) >>> 0;
      h2 = ((h2 << 5) + h2 + c) >>> 0;
    }
    return ("00000000" + h1.toString(16)).slice(-8) + ("00000000" + h2.toString(16)).slice(-8) + ":" + s.length;
  }

  function hashBytesSafe(bytes) {
    if (!bytes) return "";
    try {
      if (bridge && typeof bridge.hashBuffer === "function") {
        var hv = bridge.hashBuffer(bytes);
        if (hv) return String(hv);
      }
    } catch (eHashB) {}
    try {
      var u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer || bytes, bytes.byteOffset || 0, bytes.byteLength || bytes.length || 0);
      return hashBytesFallback(u8);
    } catch (eHashB2) {}
    return "";
  }

  function hashStringSafe(str) {
    try {
      if (bridge && typeof bridge.hashBuffer === "function") {
        var buf = null;
        if (typeof Buffer !== "undefined" && Buffer.from) buf = Buffer.from(str, "utf8");
        else if (typeof TextEncoder !== "undefined") buf = new TextEncoder().encode(str);
        if (buf) {
          var hv = bridge.hashBuffer(buf);
          if (hv) return String(hv);
        }
      }
    } catch (eHashS) {}
    return hashStringFallback(str);
  }

  function sampleContentSignature(sample) {
    if (!sample) return "";
    if (sample.__mumuSig) return sample.__mumuSig;
    var alpha = sample.alpha;
    if (!alpha) return "";
    var sig = hashBytesSafe(alpha);
    if (sig) {
      try { sample.__mumuSig = sig; } catch (eSetSig) {}
    }
    return sig;
  }

  function normalizeBrushForHash(brush, sampleHash) {
    function walk(v, isRoot) {
      if (v === null || v === undefined) return null;
      var t = typeof v;
      if (t === "number") return isFinite(v) ? v : String(v);
      if (t === "string" || t === "boolean") return v;
      if (ArrayBuffer.isView(v)) return "@bytes:" + hashBytesSafe(v);
      if (Object.prototype.toString.call(v) === "[object Array]") {
        var arr = [];
        for (var ai = 0; ai < v.length; ai++) arr.push(walk(v[ai], false));
        return arr;
      }
      if (t === "object") {
        var keys = Object.keys(v).sort();
        var out = {};
        for (var ki = 0; ki < keys.length; ki++) {
          var k = keys[ki];
          if (k === "name") continue; // 名称不算画笔内容
          if (isRoot && k === "group") continue; // 分组不算画笔内容
          if (k === "sampledData") {
            out["@sampled"] = sampleHash || "";
            continue;
          }
          out[k] = walk(v[k], false);
        }
        return out;
      }
      return String(v);
    }
    return JSON.stringify(walk(brush, true));
  }

  function computeBrushFingerprint(item) {
    if (!item) return "";
    if (item._dedupFp) return item._dedupFp;
    var b = item._dataBrush;
    if (!b) return "";
    var sampleHash = "";
    if (b.shape && b.shape.sampledData) {
      var cache = item._sampleCache;
      var sid = b.shape.sampledData;
      // 优先只对原始样本数据做内容哈希：不解压、不做缩略图重采样，查重可以秒出结果
      if (cache && cache.selective) {
        sampleHash = sampleRawSignatureFromCache(cache, sid);
      }
      if (!sampleHash) {
        var sm = null;
        if (cache && cache.sampleMap && cache.sampleMap[sid]) sm = cache.sampleMap[sid];
        else if (cache) {
          try { sm = loadAbrSampleFromFile(cache, sid); } catch (eSm) {}
        }
        if (!sm) return "";
        sampleHash = sampleContentSignature(sm);
      }
      if (!sampleHash) return "";
    }
    var norm = "";
    try { norm = normalizeBrushForHash(b, sampleHash); } catch (eNorm) { return ""; }
    var fp = hashStringSafe(norm);
    if (fp) {
      try { item._dedupFp = fp; } catch (eFp) {}
    }
    return fp;
  }

  async function toggleBrushDedup() {
    if (state.dedupBusy) return;
    if (state.dedupMode) {
      clearDedupState();
      renderGrid();
      if (bridge && bridge.toast) bridge.toast("已关闭查重");
      return;
    }
    state.dedupBusy = true;
    updateDedupButton("查重中…");
    try {
      if (state.localThumbState === "loading" && state.localThumbPromise) {
        try { await state.localThumbPromise; } catch (eWaitThumb) {}
      }
      var needAttach = false;
      for (var li = 0; li < state.localAll.length; li++) {
        if (!state.localAll[li]._dataBrush || !state.localAll[li]._sampleCache) { needAttach = true; break; }
      }
      if (needAttach && bridge && bridge.fs && window.agPsdAbr) {
        try {
          await attachRealThumbs(state.localAll);
          state.localThumbState = "ready";
        } catch (eAttachDedup) {
          console.warn("[MuMu助手] 查重前读取画笔数据失败:", eAttachDedup);
        }
      }
      var items = state.all.slice();
      var buckets = {};
      var analyzed = 0, skipped = 0;
      for (var i = 0; i < items.length; i++) {
        if (i > 0 && i % 6 === 0) await yieldToUI();
        var it = items[i];
        var fp = computeBrushFingerprint(it);
        if (!fp) { skipped++; continue; }
        analyzed++;
        if (!buckets[fp]) buckets[fp] = [];
        buckets[fp].push(it);
      }
      var dupKeys = {};
      var dupPeers = {};
      var dupGroups = 0, dupBrushes = 0;
      for (var fpKey in buckets) {
        if (!Object.prototype.hasOwnProperty.call(buckets, fpKey)) continue;
        var group = buckets[fpKey];
        if (!group || group.length < 2) continue;
        dupGroups++;
        for (var gi = 0; gi < group.length; gi++) {
          var member = group[gi];
          var k = member.key || member.path || ("idx:" + gi);
          if (!dupKeys[k]) { dupKeys[k] = true; dupBrushes++; }
          var others = [];
          for (var gj = 0; gj < group.length; gj++) {
            if (group[gj] !== member) others.push(group[gj]);
          }
          dupPeers[k] = others;
        }
      }
      state.duplicateKeys = dupKeys;
      state.duplicatePeers = dupPeers;
      state.dupGroupCount = dupGroups;
      state.dupBrushCount = dupBrushes;
      state.dedupMode = true;
      renderGrid();
      var tail = skipped > 0 ? ("；" + skipped + " 支暂无可比对数据") : "";
      if (dupBrushes > 0) {
        if (bridge && bridge.toast) bridge.toast("查重完成：发现 " + dupBrushes + " 支重复画笔（" + dupGroups + " 组）" + tail);
      } else {
        if (bridge && bridge.toast) bridge.toast("查重完成：没有发现重复画笔" + tail + (analyzed ? "" : "（暂无可比对数据）"));
      }
    } catch (errDedup) {
      clearDedupState();
      var em = (errDedup && errDedup.message) ? errDedup.message : String(errDedup);
      if (bridge && bridge.toast) bridge.toast("查重失败：" + em, true);
    } finally {
      state.dedupBusy = false;
      updateDedupButton();
    }
  }

  /* ---------------- 点击切换画笔 / 多选 ---------------- */
  grid.addEventListener("click", function (e) {
    if (lastDragEndAt && (Date.now() - lastDragEndAt) < 150) return;
    var card = e.target && e.target.closest ? e.target.closest(".brush-card") : null;
    if (!card) return;
    if (state.multiMode) {
      toggleBrushSelection(card);
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      var item = card.__brushItem;
      if (!item || item.source !== "local") {
        if (item && bridge && bridge.toast) bridge.toast("共享画笔只读，不能选择删除", true);
        return;
      }
      setMultiMode(true);
      toggleBrushSelection(card);
      return;
    }
    selectBrush(card);
  });

  async function selectBrush(card) {
    if (state.selecting) return;
    var item = card.__brushItem;
    if (item && item.source === "shared") {
      if (!bridge || !bridge.evalScript) {
        if (bridge && bridge.toast) bridge.toast("面板桥接未就绪，请重载面板", true);
        return;
      }
      state.selecting = true;
      card.classList.add("busy");
      try {
        if (bridge.ensureHost) { try { await bridge.ensureHost(); } catch (eHostS) {} }
        var loadedPack = await ensureSharedPackLoaded(item);
        var mapping = loadedPack.mapping;
        var targetGroup = mapping.flat ? mapping.wrapper : (mapping.wrapper + (item.innerGroup ? " / " + item.innerGroup : ""));
        function collectLocalCandidates(srcList) {
          var arr = [];
          for (var ci = 0; ci < srcList.length; ci++) {
            var li = srcList[ci];
            if (li.group === targetGroup && li.name === item.name) arr.push(li);
          }
          if (!arr.length) {
            for (var cj = 0; cj < srcList.length; cj++) {
              var lj = srcList[cj];
              if (lj.name === item.name && (lj.group === mapping.wrapper || String(lj.group || "").indexOf(mapping.wrapper + " / ") === 0)) {
                arr.push(lj);
              }
            }
          }
          return arr;
        }
        var scanList = loadedPack.list || state.localListMeta || [];
        var candidates = collectLocalCandidates(scanList);
        var target = candidates[item.occ] || candidates[0];
        if (!target || !(target.i > 0)) {
          // 列表可能落后于 Photoshop 里的实际画笔树：只刷新画笔树元数据，不重读 Brushes.psp / 重画缩略图
          var freshList = await fetchPsListRaw(false);
          candidates = collectLocalCandidates(freshList);
          target = candidates[item.occ] || candidates[0];
        }
        if (!target || !(target.i > 0)) throw new Error("导入后未找到对应画笔（请刷新画笔列表后重试）");
        var escShared = bridge.esc ? bridge.esc : escJs;
        await bridge.evalScript("PSL_SelectBrush(" + target.i + ", '" + escShared(target.path) + "')", 12000);
        state.activeKey = item.key;
        state.activePath = target.path;
        state.activeName = item.name;
        updateActiveCard();
        if (bridge.toast) bridge.toast("已在 PS 中切换到共享画笔：" + item.name);
      } catch (errS) {
        var msgS = (errS && errS.message) ? errS.message : String(errS);
        if (bridge && bridge.toast) bridge.toast("切换共享画笔失败：" + msgS, true);
      } finally {
        state.selecting = false;
        card.classList.remove("busy");
      }
      return;
    }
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
      state.activeKey = item && item.key ? item.key : path;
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

  /* ---------------- 分组重命名（PS 原生） / 导出 .abr ---------------- */
  function escJs(s) {
    if (bridge && bridge.esc) return bridge.esc(s);
    return String(s == null ? "" : s)
      .replace(/\\/g, "\\\\").replace(/'/g, "\\'")
      .replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t");
  }

  async function renameBrushGroup(groupLabel) {
    if (!groupLabel || state.renaming) return;
    if (!bridge || !bridge.evalScript) {
      if (bridge && bridge.toast) bridge.toast("面板桥接未就绪，请重载面板", true);
      return;
    }
    if (typeof bridge.askText !== "function") {
      if (bridge.toast) bridge.toast("重命名需要重载面板后使用", true);
      return;
    }
    var parts = String(groupLabel).split(" / ");
    var oldName = parts[parts.length - 1] || groupLabel;
    var input;
    try {
      input = await bridge.askText("重命名画笔分组", oldName);
    } catch (eAsk) {
      input = null;
    }
    if (input == null) return;
    var newName = String(input).replace(/^\s+|\s+$/g, "");
    if (!newName) {
      if (bridge.toast) bridge.toast("分组名称不能为空", true);
      return;
    }
    if (newName === oldName) return;
    state.renaming = true;
    try {
      if (bridge.ensureHost) {
        try { await bridge.ensureHost(); } catch (eHost) {}
      }
      await bridge.evalScript("PSL_RenameBrushGroup('" + escJs(groupLabel) + "','" + escJs(newName) + "')", 15000);
      var nextParts = parts.slice(0);
      nextParts[nextParts.length - 1] = newName;
      var newLabel = nextParts.join(" / ");
      var wasActive = state.group === groupLabel;
      if (wasActive) {
        state.group = newLabel;
        lsSet(LS_GROUP, newLabel);
      }
      renameGroupOrder(groupLabel, newLabel);
      await loadBrushes(false);
      if (bridge.toast) bridge.toast("已重命名画笔分组：" + newName);
    } catch (err) {
      var msg = (err && err.message) ? err.message : String(err);
      if (bridge && bridge.toast) bridge.toast("重命名分组失败：" + msg, true);
    } finally {
      state.renaming = false;
    }
  }

  function safeFileName(name) {
    var s = String(name == null ? "" : name).replace(/[\\/:*?"<>|\r\n\t]/g, "_").replace(/^\s+|\s+$/g, "");
    if (!s) s = "画笔分组";
    if (s.length > 80) s = s.slice(0, 80);
    return s;
  }

  function pickExportPath(defaultName) {
    return new Promise(function (resolve) {
      // CEP 原生保存对话框（同步返回 { err, data }）
      try {
        if (window.cep && window.cep.fs && typeof window.cep.fs.showSaveDialogEx === "function") {
          var res = window.cep.fs.showSaveDialogEx("导出画笔分组", "", ["*.abr"], defaultName, "ABR", "导出", "文件名");
          if (!res || res.err) { resolve(""); return; }
          resolve(String(res.data || res.path || ""));
          return;
        }
      } catch (eCep) {}
      // 兜底：用 Photoshop 宿主脚本的 File.saveDialog
      if (bridge && bridge.evalScript) {
        bridge.evalScript("PSL_PickBrushExportPath('" + escJs(defaultName) + "')", 1800000).then(function (r) {
          if (!r || r === "CANCEL") { resolve(""); return; }
          var p = bridge.payload ? bridge.payload(r) : r;
          resolve(p === "CANCEL" ? "" : String(p || ""));
        }, function () { resolve(""); });
        return;
      }
      resolve("");
    });
  }

  // 导出写盘：先写同目录临时文件并 fsync，再原子改名到目标路径，写完校验大小，确保文件立即可见
  function writeAbrFile(destPath, bytes) {
    var fsMod = bridge.fs;
    var size = bytes && (bytes.byteLength || bytes.length) || 0;
    if (!(size > 0)) throw new Error("导出数据为空");
    var buf = bytes;
    try {
      if (typeof Buffer !== "undefined" && typeof Buffer.from === "function" && bytes && bytes.buffer) {
        buf = Buffer.from(bytes.buffer, bytes.byteOffset || 0, bytes.byteLength || bytes.length);
      }
    } catch (eBuf) { buf = bytes; }
    var tmp = destPath + ".mumu-" + Date.now() + ".tmp";
    var fd = null;
    try {
      fd = fsMod.openSync(tmp, "w");
      var written = 0;
      while (written < buf.length) {
        var n = fsMod.writeSync(fd, buf, written, buf.length - written, written);
        if (!(n > 0)) throw new Error("写入文件失败（写入字节数为 0）");
        written += n;
      }
      try { if (typeof fsMod.fsyncSync === "function") fsMod.fsyncSync(fd); } catch (eSync) {}
      fsMod.closeSync(fd);
      fd = null;
      try { if (fsMod.existsSync(destPath)) fsMod.unlinkSync(destPath); } catch (eUnlink) {}
      try {
        fsMod.renameSync(tmp, destPath);
      } catch (eRename) {
        fsMod.copyFileSync(tmp, destPath);
        try { fsMod.unlinkSync(tmp); } catch (eTmp1) {}
      }
    } finally {
      if (fd !== null) { try { fsMod.closeSync(fd); } catch (eClose) {} }
      try { if (fsMod.existsSync(tmp)) fsMod.unlinkSync(tmp); } catch (eTmp2) {}
    }
    var st = fsMod.statSync(destPath);
    if (!st || st.size !== size) throw new Error("导出文件校验失败（大小不一致）");
  }

  async function exportBrushGroup(groupLabel) {
    if (!groupLabel || state.exporting) return;
    if (!bridge || !bridge.evalScript || !bridge.fs) {
      if (bridge && bridge.toast) bridge.toast("导出需要面板桥接与本地文件权限", true);
      return;
    }
    if (!window.MumuBrushAbr || typeof window.MumuBrushAbr.buildGroupAbr !== "function") {
      if (bridge.toast) bridge.toast("画笔导出组件未加载，请重载面板", true);
      return;
    }
    state.exporting = true;
    try {
      if (bridge.ensureHost) {
        try { await bridge.ensureHost(); } catch (eHost) {}
      }
      var pathRes = await bridge.evalScript("PSL_GetBrushDataPath()", 8000);
      var dataPath = bridge.payload ? bridge.payload(pathRes) : pathRes;
      if (!dataPath) throw new Error("没有找到 Photoshop 画笔数据文件");
      var buf = bridge.fs.readFileSync(dataPath);
      if (!buf || !buf.byteLength) throw new Error("画笔数据文件为空");
      var bytes = new Uint8Array(buf.buffer, buf.byteOffset || 0, buf.byteLength);

      var gStats = localGroupStats(groupLabel);
      var ordinal = gStats.ordinal, groupCount = gStats.count;
      var parts = String(groupLabel).split(" / ");
      var displayName = parts[parts.length - 1] || groupLabel;
      var built;
      try {
        built = window.MumuBrushAbr.buildGroupAbr(bytes, groupLabel, {
          groupOrdinal: ordinal,
          brushCount: groupCount,
          displayName: displayName
        });
      } catch (eBuild) {
        throw new Error((eBuild && eBuild.message) ? eBuild.message : String(eBuild));
      }

      var savePath = await pickExportPath(safeFileName(displayName) + ".abr");
      if (!savePath) return;
      if (!/\.abr$/i.test(savePath)) savePath += ".abr";
      writeAbrFile(savePath, built.bytes);
      if (bridge.toast) {
        var baseName = savePath.split(/[\\\/]/).pop();
        bridge.toast("已导出「" + baseName + "」：" + built.brushCount + " 支画笔", false, {
          label: "打开文件夹",
          onClick: function () { if (bridge.revealFile) bridge.revealFile(savePath); }
        });
      }
    } catch (err) {
      var msg = (err && err.message) ? err.message : String(err);
      if (bridge && bridge.toast) bridge.toast("导出分组失败：" + msg, true);
    } finally {
      state.exporting = false;
    }
  }

  /* ---------------- 分组删除（PS 原生 delete，连同分组内画笔） ---------------- */
  async function deleteBrushGroup(groupLabel) {
    if (!groupLabel || state.deleting) return;
    if (!bridge || !bridge.evalScript) {
      if (bridge && bridge.toast) bridge.toast("面板桥接未就绪，请重载面板", true);
      return;
    }
    var count = 0;
    for (var i = 0; i < state.all.length; i++) {
      if (groupOf(state.all[i]) === groupLabel) count++;
    }
    var msg = "将删除分组「" + groupLabel + "」" +
      (count > 0 ? ("及其中的 " + count + " 支画笔") : "") +
      "，此操作直接作用于 Photoshop，删除后不可撤销。";
    var ok = true;
    if (typeof bridge.askConfirm === "function") {
      try { ok = await bridge.askConfirm("删除画笔分组", msg); } catch (eAsk) { ok = false; }
    }
    if (!ok) return;
    state.deleting = true;
    try {
      if (bridge.ensureHost) {
        try { await bridge.ensureHost(); } catch (eHost) {}
      }
      await bridge.evalScript("PSL_DeleteBrushGroup('" + escJs(groupLabel) + "')", 15000);
      removeGroupOrder(groupLabel);
      await loadBrushes(false);
      if (bridge && bridge.toast) bridge.toast("已删除画笔分组：" + groupLabel);
    } catch (err) {
      var errMsg = (err && err.message) ? err.message : String(err);
      if (bridge && bridge.toast) bridge.toast("删除分组失败：" + errMsg, true);
    } finally {
      state.deleting = false;
    }
  }

  /* ---------------- 单支画笔删除（右键菜单，PS 原生 delete） ---------------- */
  async function deleteBrushItem(item) {
    if (!item || item.source !== "local" || state.deleting || state.moving) return;
    if (!bridge || !bridge.evalScript) {
      if (bridge && bridge.toast) bridge.toast("面板桥接未就绪，请重载面板", true);
      return;
    }
    var msg = "将删除画笔「" + item.name + "」" +
      (item.group ? "（" + item.group + "）" : "") +
      "，此操作直接作用于 Photoshop，删除后不可撤销。";
    var ok = true;
    if (typeof bridge.askConfirm === "function") {
      try { ok = await bridge.askConfirm("删除画笔", msg); } catch (eAsk) { ok = false; }
    }
    if (!ok) return;
    state.deleting = true;
    try {
      if (bridge.ensureHost) {
        try { await bridge.ensureHost(); } catch (eHost) {}
      }
      // 重新读取最新的 Photoshop 画笔树，避免面板缓存索引过期删错画笔
      var res = await bridge.evalScript("PSL_GetBrushPresets(true)", 15000);
      var raw = bridge.payload ? bridge.payload(res) : res;
      var fresh = parseBrushList(raw);
      var target = null;
      for (var fi = 0; fi < fresh.length; fi++) {
        if (fresh[fi].i === item.i && fresh[fi].path === item.path) { target = fresh[fi]; break; }
      }
      if (!target) throw new Error("画笔列表已变化，请刷新后重试");
      await bridge.evalScript("PSL_DeleteBrush(" + target.i + ", '" + escJs(target.path) + "')", 15000);
      if (state.activeKey === (item.key || item.path) || state.activePath === item.path) {
        state.activeKey = "";
        state.activePath = "";
        state.activeName = "";
      }
      await loadBrushes(false);
      if (bridge && bridge.toast) bridge.toast("已删除画笔：" + item.name);
    } catch (err) {
      var errMsg = (err && err.message) ? err.message : String(err);
      if (bridge && bridge.toast) bridge.toast("删除画笔失败：" + errMsg, true);
    } finally {
      state.deleting = false;
    }
  }

  /* ---------------- 批量删除本地画笔（删除重复画笔 / 多选删除共用） ---------------- */
  function clearActiveIfDeleted(targets) {
    for (var i = 0; i < targets.length; i++) {
      var tp = targets[i].peer || {};
      if ((tp.key && state.activeKey === tp.key) || (tp.path && state.activePath === tp.path)) {
        state.activeKey = "";
        state.activePath = "";
        state.activeName = "";
      }
    }
  }

  async function executeLocalBrushBatchDelete(localItems) {
    // 重新读取最新的 Photoshop 画笔树，按「索引 + 完整路径」校验每支待删画笔，避免面板缓存过期误删
    var res = await bridge.evalScript("PSL_GetBrushPresets(true)", 15000);
    var raw = bridge.payload ? bridge.payload(res) : res;
    var fresh = parseBrushList(raw);
    var targets = [], seenIdx = {}, missing = 0;
    for (var li = 0; li < localItems.length; li++) {
      var lp = localItems[li];
      var match = null;
      for (var fi = 0; fi < fresh.length; fi++) {
        if (fresh[fi].i === lp.i && fresh[fi].path === lp.path) { match = fresh[fi]; break; }
      }
      if (match && !seenIdx[match.i]) {
        seenIdx[match.i] = true;
        targets.push({ i: match.i, path: match.path, peer: lp });
      } else {
        missing++;
      }
    }
    if (!targets.length) throw new Error("画笔列表已变化，请刷新后重试");
    // 一次 JSX 批量删除：PS 端按索引从大到小删，只重读一次画笔树，避免逐支删除反复刷新树导致卡顿
    var argList = [];
    for (var ai = 0; ai < targets.length; ai++) {
      argList.push("{i:" + targets[ai].i + ",path:'" + escJs(targets[ai].path) + "'}");
    }
    var batchRes = await bridge.evalScript("PSL_DeleteBrushes([" + argList.join(",") + "])", 120000);
    var batchPayload = bridge.payload ? bridge.payload(batchRes) : batchRes;
    var bm = /^(\d+):(\d+):([\s\S]*)$/.exec(String(batchPayload));
    if (!bm) throw new Error("宿主返回异常：" + batchPayload);
    var deleted = parseInt(bm[1], 10) || 0;
    var failed = parseInt(bm[2], 10) || 0;
    var firstErr = bm[3] || "";
    failed += missing;
    if (!firstErr && missing > 0) firstErr = "部分画笔列表已变化，请刷新后重试";
    if (!deleted) throw new Error(firstErr || "没有删除任何画笔");
    clearActiveIfDeleted(targets);
    return { deleted: deleted, failed: failed, firstErr: firstErr };
  }

  /* ---------------- 删除重复画笔（查重后右键菜单，保留当前这支，批量删除其他重复项） ---------------- */
  async function deleteDuplicateBrushes(item) {
    if (!item || item.source !== "local" || state.deleting || state.moving || state.dedupBusy) return;
    if (!bridge || !bridge.evalScript) {
      if (bridge && bridge.toast) bridge.toast("面板桥接未就绪，请重载面板", true);
      return;
    }
    var itemKey = item.key || item.path || "";
    var peers = (state.duplicatePeers && state.duplicatePeers[itemKey]) ? state.duplicatePeers[itemKey] : [];
    var localPeers = [], sharedCount = 0;
    for (var pi = 0; pi < peers.length; pi++) {
      var peer = peers[pi];
      if (!peer || peer === item) continue;
      if (peer.source === "local") localPeers.push(peer);
      else sharedCount++;
    }
    if (!localPeers.length) {
      if (bridge && bridge.toast) bridge.toast(sharedCount > 0 ? "其余重复画笔是共享画笔，只读不能删除" : "没有其他重复画笔可删除", true);
      return;
    }
    var preview = [];
    for (var pv = 0; pv < localPeers.length && pv < 5; pv++) {
      preview.push("「" + localPeers[pv].name + "」（" + (localPeers[pv].group || "未分组") + "）");
    }
    var msg = "将保留当前画笔「" + item.name + "」" + (item.group ? "（" + item.group + "）" : "") +
      "，删除其余 " + localPeers.length + " 支重复画笔：" + preview.join("、") +
      (localPeers.length > 5 ? " 等" : "") + "。";
    if (sharedCount > 0) msg += "另有 " + sharedCount + " 支共享画笔（只读）不会删除。";
    msg += "此操作直接作用于 Photoshop，删除后不可撤销。";
    var ok = true;
    if (typeof bridge.askConfirm === "function") {
      try { ok = await bridge.askConfirm("删除重复画笔", msg); } catch (eAskDup) { ok = false; }
    }
    if (!ok) return;
    state.deleting = true;
    updateMultiModeUI();
    try {
      if (bridge.ensureHost) {
        try { await bridge.ensureHost(); } catch (eHost) {}
      }
      var result = await executeLocalBrushBatchDelete(localPeers);
      await loadBrushes(false);
      var doneMsg = "已删除 " + result.deleted + " 支重复画笔，保留「" + item.name + "」" +
        (result.failed > 0 ? "；" + result.failed + " 支删除失败：" + result.firstErr : "");
      if (bridge && bridge.toast) bridge.toast(doneMsg, result.failed > 0);
    } catch (err) {
      var errMsg = (err && err.message) ? err.message : String(err);
      if (bridge && bridge.toast) bridge.toast("删除重复画笔失败：" + errMsg, true);
    } finally {
      state.deleting = false;
      updateMultiModeUI();
    }
  }

  /* ---------------- 多选删除（删除已选中的本地画笔） ---------------- */
  async function deleteSelectedBrushes() {
    if (state.deleting || state.moving || state.dedupBusy) return;
    if (!bridge || !bridge.evalScript) {
      if (bridge && bridge.toast) bridge.toast("面板桥接未就绪，请重载面板", true);
      return;
    }
    var selected = getSelectedLocalItems();
    if (!selected.length) {
      if (bridge && bridge.toast) bridge.toast("请先选择要删除的画笔", true);
      return;
    }
    var preview = [];
    for (var pv = 0; pv < selected.length && pv < 6; pv++) {
      preview.push("「" + selected[pv].name + "」（" + (selected[pv].group || "未分组") + "）");
    }
    var msg = "将删除已选的 " + selected.length + " 支画笔：" + preview.join("、") +
      (selected.length > 6 ? " 等" : "") + "。此操作直接作用于 Photoshop，删除后不可撤销。";
    var ok = true;
    if (typeof bridge.askConfirm === "function") {
      try { ok = await bridge.askConfirm("删除所选画笔", msg); } catch (eAskSel) { ok = false; }
    }
    if (!ok) return;
    state.deleting = true;
    updateMultiModeUI();
    try {
      if (bridge.ensureHost) {
        try { await bridge.ensureHost(); } catch (eHost) {}
      }
      var result = await executeLocalBrushBatchDelete(selected);
      await loadBrushes(false);
      // 删除完成后退出多选，避免残留已删除的选中状态
      state.multiMode = false;
      state.selectedKeys = {};
      updateMultiModeUI();
      var doneMsg = "已删除 " + result.deleted + " 支画笔" +
        (result.failed > 0 ? "；" + result.failed + " 支删除失败：" + result.firstErr : "");
      if (bridge && bridge.toast) bridge.toast(doneMsg, result.failed > 0);
    } catch (err) {
      var errMsg = (err && err.message) ? err.message : String(err);
      if (bridge && bridge.toast) bridge.toast("删除所选画笔失败：" + errMsg, true);
    } finally {
      state.deleting = false;
      updateMultiModeUI();
    }
  }

  /* ---------------- 跨分组移动（重建目标分组 + 删除源画笔） ---------------- */
  function isBuiltinBrushGroup(groupLabel) {
    var top = String(groupLabel || "").split(" / ")[0];
    if (!top) return false;
    var builtin = {
      "常规画笔": 1, "干介质画笔": 1, "湿介质画笔": 1, "特殊效果画笔": 1,
      "General Brushes": 1, "Dry Media Brushes": 1, "Wet Media Brushes": 1, "Special Effects Brushes": 1
    };
    return !!builtin[top];
  }

  function groupTopOf(groupLabel) {
    return String(groupLabel || "").split(" / ")[0] || "";
  }

  function listGroupItems(list, groupLabel) {
    var out = [];
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].group || "") === groupLabel) out.push(list[i]);
    }
    return out;
  }

  function groupStatsForList(list, groupLabel) {
    var order = [], counts = {};
    for (var i = 0; i < list.length; i++) {
      var g = String(list[i].group || "未分组");
      if (!counts[g]) { counts[g] = 0; order.push(g); }
      counts[g]++;
    }
    return { ordinal: order.indexOf(groupLabel), count: counts[groupLabel] || 0 };
  }

  function validateGroupInPsp(bytes, groupLabel, freshList) {
    var stats = groupStatsForList(freshList, groupLabel);
    var psItems = listGroupItems(freshList, groupLabel);
    var psNames = [];
    for (var i = 0; i < psItems.length; i++) psNames.push(psItems[i].name);
    var pspNames = [];
    try {
      pspNames = window.MumuBrushAbr.listGroupBrushNames(bytes, groupLabel, {
        groupOrdinal: stats.ordinal,
        brushCount: stats.count
      });
    } catch (eNames) {
      throw new Error("读取 Photoshop 画笔缓存失败：" + ((eNames && eNames.message) ? eNames.message : eNames));
    }
    if (pspNames.length !== psNames.length) {
      throw new Error("分组「" + groupLabel + "」在 Photoshop 里刚改动过，画笔缓存还没写入，请重启 Photoshop 后再移动");
    }
    for (var j = 0; j < psNames.length; j++) {
      if (pspNames[j] !== psNames[j]) {
        throw new Error("分组「" + groupLabel + "」在 Photoshop 里刚改动过，画笔缓存还没写入，请重启 Photoshop 后再移动");
      }
    }
    return stats;
  }

  function removeTempDirRecursive(dir) {
    if (!dir || !bridge || !bridge.fs) return;
    var fsMod = bridge.fs;
    try {
      if (!fsMod.existsSync(dir)) return;
      var names = fsMod.readdirSync(dir);
      for (var i = 0; i < names.length; i++) {
        var one = bridge.path.join(dir, names[i]);
        try {
          var st = fsMod.statSync(one);
          if (st && st.isDirectory && st.isDirectory()) removeTempDirRecursive(one);
          else fsMod.unlinkSync(one);
        } catch (eOne) {}
      }
      try { fsMod.rmdirSync(dir); } catch (eRm) {}
    } catch (eRmAll) {}
  }

  async function moveBrushToGroup(item, targetGroup) {
    if (state.moving) return;
    if (!item) return;
    var sourceGroup = groupOf(item);
    if (!targetGroup || targetGroup === sourceGroup) return;
    if (item.source !== "local") {
      if (bridge && bridge.toast) bridge.toast("共享画笔分组是只读的，不能直接移动", true);
      return;
    }
    if (String(targetGroup).indexOf(SHARED_GROUP_PREFIX) === 0) {
      if (bridge && bridge.toast) bridge.toast("共享画笔分组是只读的，不能作为移动目标", true);
      return;
    }
    if (isBuiltinBrushGroup(targetGroup)) {
      if (bridge && bridge.toast) bridge.toast("Photoshop 内置分组暂不支持自动移动，请移到自定义分组", true);
      return;
    }
    if (!bridge || !bridge.evalScript || !bridge.fs || !bridge.path || !window.MumuBrushAbr ||
        typeof window.MumuBrushAbr.buildTopRootAbr !== "function") {
      if (bridge && bridge.toast) bridge.toast("移动画笔需要面板桥接与画笔组件，请重载面板", true);
      return;
    }
    var parts = String(targetGroup).split(" / ");
    var targetTop = parts[0];
    var groupOrderBeforeMove = [];
    for (var goi = 0; goi < state.groups.length; goi++) groupOrderBeforeMove.push(state.groups[goi].name);
    state.moving = true;
    var tmpRoot = "";
    if (bridge.toast) bridge.toast("正在移动画笔到「" + targetGroup + "」…");
    try {
      if (bridge.ensureHost) { try { await bridge.ensureHost(); } catch (eHostMove) {} }
      var fresh = await fetchPsListRaw(true);

      // 找到源画笔在 Photoshop 当前分组里的第几个同名画笔
      var sourceOccurrence = -1;
      var seenSame = 0;
      for (var fi = 0; fi < fresh.length; fi++) {
        var fit = fresh[fi];
        if (String(fit.group || "") !== sourceGroup || fit.name !== item.name) continue;
        if (fit.i === item.i) { sourceOccurrence = seenSame; break; }
        seenSame++;
      }
      if (sourceOccurrence < 0) {
        var oldOcc = -1, oldSeen = 0;
        for (var oi = 0; oi < state.localAll.length; oi++) {
          var oit = state.localAll[oi];
          if (String(oit.group || "") !== sourceGroup || oit.name !== item.name) continue;
          if (oit === item || (oit.i === item.i && oit.path === item.path)) { oldOcc = oldSeen; break; }
          oldSeen++;
        }
        if (oldOcc >= 0) {
          var matchCount = 0;
          for (var fc = 0; fc < fresh.length; fc++) {
            if (String(fresh[fc].group || "") === sourceGroup && fresh[fc].name === item.name) matchCount++;
          }
          if (oldOcc < matchCount) sourceOccurrence = oldOcc;
        }
      }
      if (sourceOccurrence < 0) throw new Error("画笔列表已经变化，请刷新画笔列表后再移动");

      var pathRes = await bridge.evalScript("PSL_GetBrushDataPath()", 8000);
      var dataPath = bridge.payload ? bridge.payload(pathRes) : pathRes;
      if (!dataPath) throw new Error("没有找到 Photoshop 画笔数据文件");
      var cache = readLocalAbrCached(dataPath);
      if (!cache || !cache.abr) throw new Error("读取 Photoshop 画笔缓存失败");
      var metaForCheck = cache.metaBytes || null;
      if (!metaForCheck) {
        // 旧格式/无法选择性读取时退回完整字节（很少走到）
        var fullBuf = bridge.fs.readFileSync(dataPath);
        metaForCheck = new Uint8Array(fullBuf.buffer, fullBuf.byteOffset || 0, fullBuf.byteLength);
      }
      var srcStats = validateGroupInPsp(metaForCheck, sourceGroup, fresh);
      var targetStats = validateGroupInPsp(metaForCheck, targetGroup, fresh);
      if (!window.MumuBrushAbr.findBrushIndex) throw new Error("画笔组件版本过旧，请重载面板");
      var movedIdx = window.MumuBrushAbr.findBrushIndex(metaForCheck, sourceGroup, item.name, sourceOccurrence, {
        groupOrdinal: srcStats.ordinal,
        brushCount: srcStats.count
      });
      if (!(movedIdx >= 0)) throw new Error("Photoshop 画笔缓存里找不到这支画笔，请重启 Photoshop 后再试");
      var targetIndices = window.MumuBrushAbr.getGroupBrushIndices(metaForCheck, targetGroup, {
        groupOrdinal: targetStats.ordinal,
        brushCount: targetStats.count
      });
      if (!targetIndices || targetIndices.length !== targetStats.count) throw new Error("目标分组的画笔缓存不完整，请重启 Photoshop 后再试");

      var targetNamesBefore = [];
      var targetItemsBefore = listGroupItems(fresh, targetGroup);
      for (var tn = 0; tn < targetItemsBefore.length; tn++) targetNamesBefore.push(targetItemsBefore[tn].name);

      var baseName = safeFileName(targetTop);
      if (baseName !== targetTop) throw new Error("分组名「" + targetTop + "」包含不能用于自动重建的字符，请先重命名分组");

      var baseDir = brushConfigBaseDir() || sharedStateDir();
      if (!baseDir) throw new Error("无法创建临时目录");
      var stamp = String(Date.now());
      tmpRoot = bridge.path.join(baseDir, "tmp-move-" + stamp);
      var newDir = bridge.path.join(tmpRoot, "new");
      var oldDir = bridge.path.join(tmpRoot, "old");
      var modMove = sharedMod();
      if (modMove) {
        modMove.ensureDir(bridge.fs, bridge.path, newDir);
        modMove.ensureDir(bridge.fs, bridge.path, oldDir);
      } else {
        try { bridge.fs.mkdirSync(tmpRoot); } catch (eMk1) {}
        try { bridge.fs.mkdirSync(newDir); } catch (eMk2) {}
        try { bridge.fs.mkdirSync(oldDir); } catch (eMk3) {}
      }
      var newPath = bridge.path.join(newDir, baseName + ".abr");
      var oldPath = bridge.path.join(oldDir, baseName + ".abr");

      var metaWithPatt = cache.metaBytes ? buildSelectiveMetaBytes(cache, true) : metaForCheck;
      if (!metaWithPatt) throw new Error("读取画笔分组结构失败");
      var sampleEntries = [];
      var moveReader = null;
      if (cache.selective) {
        var idxMap = getAbrSampleIndex(cache);
        for (var sidKey in idxMap) {
          if (!Object.prototype.hasOwnProperty.call(idxMap, sidKey)) continue;
          var ient = idxMap[sidKey];
          sampleEntries.push({ id: sidKey, start: ient.start, end: ient.end });
        }
        var moveFd = bridge.fs.openSync(dataPath, "r");
        moveReader = {
          read: function (entry) {
            return readExactSync(bridge.fs, moveFd, entry.end - entry.start, entry.start);
          },
          close: function () { try { bridge.fs.closeSync(moveFd); } catch (eCloseMoveFd) {} }
        };
      }
      // 先让「正在移动」提示渲染出来，再开始同步构建临时 ABR
      await new Promise(function (resolveMoveTick) { setTimeout(resolveMoveTick, 30); });
      try {
        var newBuilt = window.MumuBrushAbr.buildTopRootAbr(metaWithPatt, targetTop, {
          targetLabel: targetGroup,
          extraIndices: [movedIdx],
          displayName: targetTop,
          sampleEntries: cache.selective ? sampleEntries : null,
          readSampleBlock: moveReader ? moveReader.read : null,
          fsWrite: { fs: bridge.fs, path: newPath }
        });
        var topCountBefore = 0;
        for (var tc = 0; tc < fresh.length; tc++) {
          var tcg = String(fresh[tc].group || "");
          if (tcg === targetTop || tcg.indexOf(targetTop + " / ") === 0) topCountBefore++;
        }
        if (newBuilt.brushCount !== topCountBefore + 1) {
          throw new Error("重建顶层分组画笔数量异常（" + newBuilt.brushCount + " / 期望 " + (topCountBefore + 1) + "）");
        }
      } finally {
        if (moveReader) moveReader.close();
      }

      // 删除整个顶层分组并导入重建后的顶层分组（保留所有嵌套子分组与兄弟分组）
      var deletedTop = false;
      try {
        await bridge.evalScript("PSL_DeleteBrushGroup('" + escJs(targetTop) + "')", 15000);
        deletedTop = true;
        var impRes = await bridge.evalScript("PSL_ImportBrushAbr('" + escJs(newPath) + "')", 180000);
        var impCount = parseInt(bridge.payload ? bridge.payload(impRes) : impRes, 10);
        if (!(impCount > 0)) throw new Error("Photoshop 没有导入移动后的分组");
        var afterTargetImport = await fetchPsListRaw(true);
        var afterTargetItems = listGroupItems(afterTargetImport, targetGroup);
        if (afterTargetItems.length !== targetNamesBefore.length + 1) {
          throw new Error("移动后的目标分组画笔数量不正确（" + afterTargetItems.length + " / 期望 " + (targetNamesBefore.length + 1) + "）");
        }
        // Photoshop 导入 ABR 后不保证保持追加画笔在组内的相对位置（可能插到组首/组尾），
        // 这里只校验集合内容一致（原画笔全部保留 + 新增这一支），不比较顺序，避免成功导入却误判失败回滚
        var expectNameCount = {};
        for (var ck = 0; ck < targetNamesBefore.length; ck++) {
          var en = String(targetNamesBefore[ck]);
          expectNameCount[en] = (expectNameCount[en] || 0) + 1;
        }
        expectNameCount[String(item.name)] = (expectNameCount[String(item.name)] || 0) + 1;
        for (var ak = 0; ak < afterTargetItems.length; ak++) {
          var an = String(afterTargetItems[ak].name);
          if (!expectNameCount[an]) throw new Error("移动后的目标分组内容不一致：多出画笔「" + an + "」");
          expectNameCount[an]--;
        }
        for (var ek in expectNameCount) {
          if (Object.prototype.hasOwnProperty.call(expectNameCount, ek) && expectNameCount[ek] > 0) {
            throw new Error("移动后的目标分组内容不一致：缺少画笔「" + ek + "」");
          }
        }
      } catch (eImpMove) {
        // 回滚：清掉半成品，再重建移动前的顶层分组（失败时才生成旧文件，正常情况下不额外读写几百 MB）
        if (deletedTop) {
          try { await bridge.evalScript("PSL_DeleteBrushGroup('" + escJs(targetTop) + "')", 15000); } catch (eRbDel) {}
          try {
            var rbFd = bridge.fs.openSync(dataPath, "r");
            try {
              window.MumuBrushAbr.buildTopRootAbr(metaWithPatt, targetTop, {
                targetLabel: targetGroup,
                displayName: targetTop,
                sampleEntries: cache.selective ? sampleEntries : null,
                readSampleBlock: function (entry) {
                  return readExactSync(bridge.fs, rbFd, entry.end - entry.start, entry.start);
                },
                fsWrite: { fs: bridge.fs, path: oldPath }
              });
            } finally { try { bridge.fs.closeSync(rbFd); } catch (eRbFdClose) {} }
            await bridge.evalScript("PSL_ImportBrushAbr('" + escJs(oldPath) + "')", 180000);
          } catch (eRbImp) {}
          try { await fetchPsListRaw(true); } catch (eRbFetch) {}
        }
        var impMsg = (eImpMove && eImpMove.message) ? eImpMove.message : String(eImpMove);
        throw new Error("重建分组失败，已尝试恢复原分组：" + impMsg);
      }

      // 目标分组已包含该画笔，再从源分组删除原画笔
      var afterImportList = await fetchPsListRaw(true);
      var sourceMatchesAfter = [];
      for (var sa = 0; sa < afterImportList.length; sa++) {
        if (String(afterImportList[sa].group || "") === sourceGroup && afterImportList[sa].name === item.name) {
          sourceMatchesAfter.push(afterImportList[sa]);
        }
      }
      var srcEntry = sourceMatchesAfter[sourceOccurrence] || sourceMatchesAfter[0];
      if (!srcEntry) throw new Error("目标分组已加入画笔，但源分组里找不到待删除的画笔，请刷新检查");
      var delSourceOk = true, delSourceErr = "";
      try {
        await bridge.evalScript("PSL_DeleteBrush(" + srcEntry.i + ", '" + escJs(srcEntry.path) + "')", 15000);
      } catch (eDelSource) {
        delSourceOk = false;
        delSourceErr = (eDelSource && eDelSource.message) ? eDelSource.message : String(eDelSource);
      }

      // Photoshop 导入重建后的顶层分组时会把它排到画笔列表末尾；
      // 这里把移动前的侧栏分组顺序锁住，避免分组顺序被重建操作带跑。
      state.groupOrderOverride = groupOrderBeforeMove;
      await loadBrushes(false);
      setGroup(targetGroup);
      if (delSourceOk) {
        if (bridge && bridge.toast) bridge.toast("已移动画笔「" + item.name + "」到「" + targetGroup + "」");
      } else {
        if (bridge && bridge.toast) bridge.toast("已复制到「" + targetGroup + "」，但删除源画笔失败：" + delSourceErr, true);
      }
    } catch (errMove) {
      var em = (errMove && errMove.message) ? errMove.message : String(errMove);
      if (bridge && bridge.toast) bridge.toast("移动画笔失败：" + em, true);
    } finally {
      state.moving = false;
      removeTempDirRecursive(tmpRoot);
    }
  }

  /* ---------------- 导入 .abr 画笔（导入到 Photoshop 当前画笔预设） ---------------- */
  function buildImportedThumbSet(bytes, filePath, opts) {
    if (!window.agPsdAbr || typeof window.agPsdAbr.readAbr !== "function") return null;
    opts = opts || {};
    var wrapperName = opts.wrapperName == null ? "" : String(opts.wrapperName).replace(/^\s+|\s+$/g, "");
    var abr = window.agPsdAbr.readAbr(bytes, { logMissingFeatures: false });
    if (!abr || !abr.brushes || !abr.brushes.length) return null;
    var sampleMap = {};
    if (abr.samples) {
      for (var si = 0; si < abr.samples.length; si++) {
        var sm = abr.samples[si];
        if (sm && sm.id) sampleMap[sm.id] = sm;
      }
    }
    var base = "";
    try {
      if (bridge && bridge.path && typeof bridge.path.basename === "function") base = bridge.path.basename(filePath);
    } catch (eBase) {}
    if (!base) base = String(filePath || "").split(/[\\\/]/).pop();
    base = String(base || "").replace(/\.abr$/i, "").toLowerCase();

    var byKey = {}, nameBuckets = {};
    for (var i = 0; i < abr.brushes.length; i++) {
      var b = abr.brushes[i];
      if (!b || !b.name) continue;
      var g = b.group ? b.group.join(" / ") : "";
      var entry = {
        tip: renderBrushThumb(b, sampleMap),
        stroke: renderBrushStrokeThumb(b, sampleMap)
      };
      byKey[g + "\u0001" + b.name] = entry;
      // 共享包是压平后导入 PS 的：清理同步缓存后本地分组名是 wrapper，直接按 wrapper 建索引
      if (wrapperName && wrapperName !== g) byKey[wrapperName + "\u0001" + b.name] = entry;
      if (!nameBuckets[b.name]) nameBuckets[b.name] = [];
      nameBuckets[b.name].push(entry);
    }
    var byName = {};
    for (var nm in nameBuckets) {
      if (Object.prototype.hasOwnProperty.call(nameBuckets, nm) && nameBuckets[nm].length === 1) {
        byName[nm] = nameBuckets[nm][0];
      }
    }
    return { base: base, wrapper: wrapperName.toLowerCase(), byKey: byKey, byName: byName };
  }

  async function importBrushAbr() {
    if (state.importing) return;
    if (!bridge || !bridge.evalScript) {
      if (bridge && bridge.toast) bridge.toast("面板桥接未就绪，请重载面板", true);
      return;
    }
    state.importing = true;
    if (importBtn) importBtn.disabled = true;
    try {
      if (bridge.ensureHost) {
        try { await bridge.ensureHost(); } catch (eHost) {}
      }
      var pickedRes = await bridge.evalScript("PSL_PickBrushImportPath()", 1800000);
      var picked = bridge.payload ? bridge.payload(pickedRes) : pickedRes;
      if (!picked || picked === "CANCEL") return;
      var path = String(picked);
      if (!/\.abr$/i.test(path)) throw new Error("请选择 .abr 画笔文件");
      try { loadImportedThumbCache(); } catch (ePreThumbCache) {}

      // 导入前先解析一份 .abr 用于当前会话的缩略图（PS 尚未把新画笔写回 Brushes.psp）
      var thumbSet = null;
      try {
        if (bridge.fs && typeof bridge.fs.readFileSync === "function") {
          var buf = bridge.fs.readFileSync(path);
          if (buf && buf.byteLength) {
            var bytes = new Uint8Array(buf.buffer, buf.byteOffset || 0, buf.byteLength);
            thumbSet = buildImportedThumbSet(bytes, path);
          }
        }
      } catch (eThumb) {
        console.warn("[MuMu助手] 解析导入画笔缩略图失败:", eThumb);
      }

      var oldGroupNames = {};
      for (var gi = 0; gi < state.groups.length; gi++) oldGroupNames[state.groups[gi].name] = true;

      var impRes = await bridge.evalScript("PSL_ImportBrushAbr('" + escJs(path) + "')", 30000);
      var impVal = bridge.payload ? bridge.payload(impRes) : impRes;
      var added = parseInt(impVal, 10);
      if (!(added > 0)) added = 0;

      if (thumbSet) {
        state.importedThumbSets.push(thumbSet);
        if (state.importedThumbSets.length > 8) state.importedThumbSets.shift();
      }

      state.loaded = false;
      if (searchInput) searchInput.value = "";
      await loadBrushes(false);

      // 尽量自动定位到刚导入的分组，方便立刻看到新画笔
      var baseName = path.split(/[\\\/]/).pop().replace(/\.abr$/i, "").toLowerCase();
      var newGroup = "";
      for (var g = 0; g < state.groups.length; g++) {
        var gn = state.groups[g].name;
        if (oldGroupNames[gn]) continue;
        if (!newGroup) newGroup = gn;
        if (gn.toLowerCase().indexOf(baseName) >= 0) { newGroup = gn; break; }
      }
      if (newGroup) setGroup(newGroup);
      else setGroup("");

      if (thumbSet) {
        if (newGroup) {
          var wrapperSeg = String(newGroup).split(" / ")[0] || "";
          if (wrapperSeg && wrapperSeg.toLowerCase() !== thumbSet.base) {
            thumbSet.wrapper = wrapperSeg.toLowerCase();
          }
        }
        saveImportedThumbCache();
      }

      if (bridge && bridge.toast) bridge.toast("已导入画笔：" + (added > 0 ? added + " 支" : "完成"));
    } catch (err) {
      var msg = (err && err.message) ? err.message : String(err);
      if (bridge && bridge.toast) bridge.toast("导入画笔失败：" + msg, true);
    } finally {
      state.importing = false;
      if (importBtn) importBtn.disabled = false;
    }
  }

  /* ---------------- 事件绑定 & 初始化 ---------------- */
  if (searchInput) {
    searchInput.addEventListener("input", function () { renderGrid(); });
  }
  if (refreshBtn) {
    refreshBtn.addEventListener("click", function () { loadBrushes(true); });
  }
  if (importBtn) {
    importBtn.addEventListener("click", function () { importBrushAbr(); });
  }
  if (dedupBtn) {
    dedupBtn.addEventListener("click", function () { toggleBrushDedup(); });
  }
  if (multiBtn) {
    multiBtn.addEventListener("click", function () {
      if (state.deleting || state.dedupBusy) return;
      setMultiMode(!state.multiMode);
    });
  }
  if (multiAllBtn) {
    multiAllBtn.addEventListener("click", function () { toggleSelectAllVisible(); });
  }
  if (multiDeleteBtn) {
    multiDeleteBtn.addEventListener("click", function () { deleteSelectedBrushes(); });
  }
  if (multiCancelBtn) {
    multiCancelBtn.addEventListener("click", function () {
      if (!state.deleting) setMultiMode(false);
    });
  }
  updateDedupButton();
  updateMultiModeUI();

  if (brushSetMask) brushSetMask.hidden = true;
  loadSharedCache();
  // 导入画笔缩略图缓存可能很大（base64 JSON），延迟到首屏渲染后再读，避免拖慢面板启动
  setTimeout(function () {
    loadImportedThumbCache();
    try { refreshLoadedThumbs(); } catch (eImpRef) {}
  }, 180);
  // 面板启动时把已记住的路径同步到输入框，避免没打开过设置弹窗时被空值覆盖
  if (brushSetSaveDir) brushSetSaveDir.value = state.saveDir || "";
  if (brushSetShared) brushSetShared.value = state.sharedPath || "";

  loadPrefs();
  renderGroupUI();
  setVisible(false);
})();