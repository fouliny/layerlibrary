/* ============================================================
   MuMu助手 — LUT库（beta，独立板块）
   - 只扫描并显示 .cube 文件（3D LUT），支持子文件夹分组
   - 卡片预览：优先用 Photoshop 当前打开的图片（缩小副本）套 LUT 预览，
     没有打开的图片 / 非 RGB 文档 / 导出失败时自动回退到内置人像样片
   - 点击卡片：把 .cube 转成 Photoshop 颜色查找图层所需的 profile，
     由 PSL_ApplyCubeLut 在当前文档创建颜色查找调整图层并选中该 LUT
   - 卡片支持「预览 / 名称」两种显示方式：预览模式套 LUT 生成缩略图，
     名称模式不加载预览图，只显示紧凑名称列表，点击名称同样可应用 LUT
   - 转换缓存与当前图片预览副本放在 LUT 目录内的隐藏文件夹 .mumu-lut-cache，
     不再写到 C 盘配置目录；分组自定义顺序保存在 LUT 目录内 .mumu-lut-order.json
   - 依赖 main.js 暴露的 window.__mumuBridge，不改素材库逻辑
   ============================================================ */
(function () {
  "use strict";

  var bridge = window.__mumuBridge || null;

  var modeTabs = document.getElementById("modeTabs");
  var lutView = document.getElementById("lutView");
  var lutSide = document.getElementById("lutSide");
  var lutSideList = document.getElementById("lutSideList");
  var lutGroupDropdown = document.getElementById("lutGroupDropdown");
  var lutGroupTrigger = document.getElementById("lutGroupTrigger");
  var lutGroupLabel = document.getElementById("lutGroupLabel");
  var lutGroupMenu = document.getElementById("lutGroupMenu");
  var lutViewToggles = document.getElementById("lutViewToggles");
  var searchInput = document.getElementById("lutSearchInput");
  var refreshBtn = document.getElementById("lutRefreshBtn");
  var lutGrid = document.getElementById("lutGrid");
  var lutStatus = document.getElementById("lutStatus");
  var countEl = document.getElementById("lutCount");
  var lutSettingsBtn = document.getElementById("lutSettingsBtn");
  var lutRefBtn = document.getElementById("lutRefBtn");
  var lutFooterTip = document.getElementById("lutFooterTip");
  var lutRefStatus = document.getElementById("lutRefStatus");
  var lutPreviewCurrentBtn = document.getElementById("lutPreviewCurrentBtn");
  var lutPreviewDefaultBtn = document.getElementById("lutPreviewDefaultBtn");
  var lutSetMask = document.getElementById("lutSetMask");
  var lutSetDir = document.getElementById("lutSetDir");
  var lutSetBrowse = document.getElementById("lutSetBrowse");
  var lutSetOpen = document.getElementById("lutSetOpen");
  var lutCachePathEl = document.getElementById("lutCachePath");
  var lutCacheSummary = document.getElementById("lutCacheSummary");
  var lutCacheClearBtn = document.getElementById("lutCacheClearBtn");
  var lutSizeRange = document.getElementById("lutSizeRange");
  var lutSizeVal = document.getElementById("lutSizeVal");
  var lutGroupCtxMenu = document.getElementById("lutGroupCtxMenu");
  var lutItemCtxMenu = document.getElementById("lutItemCtxMenu");

  if (!modeTabs || !lutView || !lutGrid || !lutSideList || !bridge) return;

  var ALL_GROUP = "__all__";
  var LS_GROUP = "mumu_lut_group_v1";
  var LS_SIZE = "mumu_lut_thumb_size_v1";
  var LS_VIEW = "mumu_lut_view_mode_v1";
  var SIZE_MIN = 80;
  var SIZE_MAX = 260;
  var SIZE_DEFAULT = 120;
  var CACHE_ROOT_NAME = ".mumu-lut-cache";
  var CACHE_PROFILES_NAME = "profiles";
  var CACHE_REF_NAME = "ref";
  var GROUP_ORDER_FILE = ".mumu-lut-order.json";
  var LS_ORDER_PREFIX = "mumu_lut_order_v1_";
  var PREVIEW_W = 120;
  var PREVIEW_H = 76;
  var PREVIEW_MAX = 180;
  var REF_EXPORT_MAX = 480;
  var MAX_SCAN_DEPTH = 8;
  var DEFAULT_REF_URL = "images/lut-default-preview.jpg";
  if (window.__MUMU_LUT_TEST__ && window.__MUMU_LUT_DEFAULT_REF_URL__) DEFAULT_REF_URL = String(window.__MUMU_LUT_DEFAULT_REF_URL__);

  // Photoshop 颜色查找 profile 的 pseq 固定模板（逆向自 Photoshop 生成的 profile）
  var PSEQ_HEX = "70736571000000000000000200000000000000000000000000000000000000006d6c756300000000000000000000000c6d6c756300000000000000000000000c00000000000000000000000000000000000000006d6c756300000000000000000000000c6d6c756300000000000000000000000c";

  var state = {
    initialized: false,
    visible: false,
    dir: "",
    loaded: false,
    loading: false,
    items: [],
    itemByKey: {},
    groups: [],
    group: ALL_GROUP,
    query: "",
    previews: {},
    previewQueue: [],
    previewQueued: {},
    previewTimer: null,
    observer: null,
    cardEls: {},
    applyingKey: "",
    activeKey: "",
    lastError: "",
    groupOrder: [],
    dragGroup: "",
    dragHoverEl: null,
    ctxGroup: "",
    ctxItem: null,
    renaming: false,
    deleting: false,
    cardSize: SIZE_DEFAULT,
    viewMode: "preview",
    previewMode: "auto",
    refSource: "",
    refReason: "",
    capturing: false,
    captureVersion: 0,
    captureQueued: false,
    captureQueuedForce: false,
    captureQueuedNotify: false,
    currentRefHash: ""
  };

  var _refData = null;
  var _refW = 0;
  var _refH = 0;
  var _syntheticRef = null;
  var _defaultRef = null;
  var _defaultLoading = null;

  /* ---------------- 基础工具 ---------------- */
  function lsGet(k) {
    try { return window.localStorage.getItem(k); } catch (e) { return null; }
  }
  function lsSet(k, v) {
    try { window.localStorage.setItem(k, v); } catch (e) {}
  }
  function getSettingValue(key, fallback) {
    try {
      var v = bridge.getSetting ? bridge.getSetting(key, fallback) : fallback;
      return v === undefined || v === null ? fallback : v;
    } catch (e) { return fallback; }
  }
  function setSettingValue(key, value) {
    try { if (bridge.setSetting) return bridge.setSetting(key, value); } catch (e) {}
    return false;
  }
  function getFs() { return (bridge && bridge.fs) || null; }
  function getPath() { return (bridge && bridge.path) || null; }
  function getBufferCtor() {
    try {
      var mod = require("buffer");
      if (mod && mod.Buffer) return mod.Buffer;
    } catch (e) {}
    try { if (typeof Buffer !== "undefined") return Buffer; } catch (e2) {}
    return null;
  }
  function escJs(s) {
    var out;
    if (bridge && bridge.esc) out = bridge.esc(s);
    else out = String(s == null ? "" : s)
      .replace(/\\/g, "\\\\").replace(/'/g, "\\'")
      .replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t");
    // ExtendScript 在不同系统编码下直接解析中文源码不可靠，统一转成 \uXXXX 再交给 evalScript
    return String(out == null ? "" : out).replace(/[\u0080-\uffff]/g, function (ch) {
      return "\\u" + ("0000" + ch.charCodeAt(0).toString(16)).slice(-4);
    });
  }
  function toast(msg, err, action) {
    try {
      if (bridge && bridge.toast) bridge.toast(msg, !!err, action);
      else console.log("[MuMuHelper LUT] " + msg);
    } catch (e) {}
  }
  function errMsg(e) {
    return e && e.message ? e.message : String(e || "");
  }
  function clearEl(el) {
    if (!el) return;
    while (el.firstChild) el.removeChild(el.firstChild);
  }
  function formatBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / 1024 / 1024).toFixed(2) + " MB";
  }
  function hashStr(s) {
    var h = 2166136261;
    s = String(s == null ? "" : s);
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return ("00000000" + h.toString(16)).slice(-8);
  }
  function normPathCmp(p) {
    return String(p || "").replace(/\\/g, "/").replace(/\/+$/g, "").toLowerCase();
  }
  function samePath(a, b) {
    return normPathCmp(a) === normPathCmp(b);
  }

  /* ---------------- 缓存目录 ---------------- */
  function configBaseDir() {
    try {
      if (bridge && typeof bridge.configDir === "function") {
        var d = bridge.configDir();
        if (d) return d;
      }
    } catch (eCd) {}
    var p = getPath();
    if (!p) return "";
    try {
      var plat = (bridge && bridge.platform) || "";
      if (plat === "darwin") {
        var os = require("os");
        return p.join(os.homedir(), "Library", "Application Support", "MuMuHelper");
      }
      var appdata = (typeof process !== "undefined" && process.env && process.env.APPDATA) || "";
      if (!appdata) {
        var os2 = require("os");
        appdata = p.join(os2.homedir(), "AppData", "Roaming");
      }
      return p.join(appdata, "MuMuHelper");
    } catch (eBase) { return ""; }
  }
  function legacyLutRootDir() {
    var base = configBaseDir(), p = getPath();
    if (!base || !p) return "";
    // bridge.configDir() 返回的就是 %APPDATA%/MuMuHelper（或 mac 对应目录）
    if (/(^|[\\\/])MuMuHelper$/.test(base)) return base;
    return p.join(base, "MuMuHelper");
  }
  function lutCacheRootDir() {
    var p = getPath();
    if (!p || !state.dir) return "";
    return p.join(state.dir, CACHE_ROOT_NAME);
  }
  function lutCacheDir() {
    var root = lutCacheRootDir(), p = getPath();
    if (!root || !p) return "";
    return p.join(root, CACHE_PROFILES_NAME);
  }
  function lutRefDir() {
    var root = lutCacheRootDir(), p = getPath();
    if (!root || !p) return "";
    return p.join(root, CACHE_REF_NAME);
  }
  function mkdirp(fs, p, dir) {
    if (!dir || fs.existsSync(dir)) return;
    var parent = p.dirname(dir);
    if (parent && parent !== dir) mkdirp(fs, p, parent);
    try { fs.mkdirSync(dir); } catch (e) {
      if (!fs.existsSync(dir)) throw e;
    }
  }
  function removePathRecursive(fs, p, target) {
    if (!fs.existsSync(target)) return 0;
    var st;
    try { st = fs.statSync(target); } catch (eSt) { return 0; }
    var removed = 0;
    if (st && st.isDirectory && st.isDirectory()) {
      var names = [];
      try { names = fs.readdirSync(target); } catch (eRd) { return 0; }
      for (var i = 0; i < names.length; i++) {
        removed += removePathRecursive(fs, p, p.join(target, String(names[i])));
      }
      try { fs.rmdirSync(target); } catch (eRm) {}
    } else {
      try { fs.unlinkSync(target); removed++; } catch (eUn) {}
    }
    return removed;
  }
  function migrateLegacyLutCache() {
    var fs = getFs(), p = getPath();
    if (!fs || !p || !state.dir) return;
    var legacyRoot = legacyLutRootDir();
    var newProfiles = lutCacheDir();
    if (!legacyRoot || !newProfiles) return;
    var oldProfiles = p.join(legacyRoot, "lut-cache");
    var oldRef = p.join(legacyRoot, "lut-ref");
    if (normPathCmp(oldProfiles) === normPathCmp(newProfiles)) return;
    try {
      if (fs.existsSync(oldProfiles)) {
        var names = [];
        try { names = fs.readdirSync(oldProfiles); } catch (eRd) { names = []; }
        if (names.length) {
          try { mkdirp(fs, p, newProfiles); } catch (eMk) {}
          for (var i = 0; i < names.length; i++) {
            var nm = String(names[i]);
            if (!/\.icc$/i.test(nm)) continue;
            var src = p.join(oldProfiles, nm);
            var dest = p.join(newProfiles, nm);
            try {
              if (!fs.existsSync(dest)) {
                var st = fs.statSync(src);
                if (st && st.isFile && st.isFile()) fs.writeFileSync(dest, fs.readFileSync(src));
              }
            } catch (eCopy) {}
          }
        }
        try { removePathRecursive(fs, p, oldProfiles); } catch (eRmOld) {}
      }
      if (fs.existsSync(oldRef)) {
        try { removePathRecursive(fs, p, oldRef); } catch (eRmRef) {}
      }
    } catch (eMig) {}
  }
  function cacheStats() {
    var fs = getFs(), p = getPath(), dir = lutCacheDir();
    var out = { dir: dir, files: 0, bytes: 0 };
    if (!fs || !p || !dir || !fs.existsSync(dir)) return out;
    var walk = function (d, depth) {
      if (depth > 4) return;
      var names;
      try { names = fs.readdirSync(d); } catch (eRd) { return; }
      for (var i = 0; i < names.length; i++) {
        var full = p.join(d, String(names[i]));
        var st;
        try { st = fs.statSync(full); } catch (eSt) { continue; }
        if (st && st.isDirectory && st.isDirectory()) walk(full, depth + 1);
        else if (st && st.isFile && st.isFile()) {
          out.files++;
          out.bytes += (Number(st.size) || 0);
        }
      }
    };
    walk(dir, 0);
    return out;
  }
  function refreshCacheInfo() {
    var root = lutCacheRootDir(), dir = lutCacheDir();
    if (lutCachePathEl) lutCachePathEl.textContent = root || "缓存目录不可用（请先设置 LUT 目录）";
    if (lutCacheSummary) {
      if (!dir || !getFs() || !getFs().existsSync(dir)) {
        lutCacheSummary.textContent = "尚未生成转换缓存";
      } else {
        var st = cacheStats();
        lutCacheSummary.textContent = st.files > 0
          ? ("已缓存 " + st.files + " 个转换文件 · " + formatBytes(st.bytes))
          : "尚未生成转换缓存";
      }
    }
  }

  /* ---------------- 分组自定义排序（保存在 LUT 目录隐藏文件，跟随目录走） ---------------- */
  function lutGroupOrderPath() {
    var p = getPath();
    if (!p || !state.dir) return "";
    return p.join(state.dir, GROUP_ORDER_FILE);
  }
  function lsOrderKey() {
    return LS_ORDER_PREFIX + hashStr(normPathCmp(state.dir));
  }
  function sanitizeOrderList(arr) {
    var out = [];
    if (!Array.isArray(arr)) return out;
    for (var i = 0; i < arr.length; i++) {
      var s = typeof arr[i] === "string" ? arr[i] : "";
      if (!s || s.charAt(0) === "." || s.indexOf("\\") >= 0) continue;
      if (out.indexOf(s) < 0) out.push(s);
    }
    return out;
  }
  function loadGroupOrder() {
    state.groupOrder = [];
    if (!state.dir) return;
    var fs = getFs(), fp = lutGroupOrderPath();
    if (fs && fp && fs.existsSync(fp)) {
      try {
        var raw = fs.readFileSync(fp, "utf8");
        var txt = String(raw == null ? "" : raw);
        var parsed = JSON.parse(txt);
        var arr = parsed && Array.isArray(parsed.groups) ? parsed.groups : (Array.isArray(parsed) ? parsed : []);
        state.groupOrder = sanitizeOrderList(arr);
        return;
      } catch (eRead) {}
    }
    try {
      var lsRaw = lsGet(lsOrderKey());
      if (lsRaw) {
        var lsParsed = JSON.parse(lsRaw);
        var lsArr = lsParsed && Array.isArray(lsParsed.groups) ? lsParsed.groups : (Array.isArray(lsParsed) ? lsParsed : []);
        state.groupOrder = sanitizeOrderList(lsArr);
      }
    } catch (eLs) {}
  }
  function saveGroupOrder(list) {
    var clean = sanitizeOrderList(list);
    state.groupOrder = clean;
    var fs = getFs(), p = getPath(), fp = lutGroupOrderPath();
    var ok = false;
    if (fs && p && fp && state.dir) {
      var tmp = fp + ".tmp";
      try {
        mkdirp(fs, p, state.dir);
        fs.writeFileSync(tmp, JSON.stringify({ v: 1, groups: clean }), "utf8");
        try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch (eUn) {}
        fs.renameSync(tmp, fp);
        ok = true;
      } catch (eWrite) {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (eTmp) {}
      }
    }
    try {
      lsSet(lsOrderKey(), JSON.stringify({ v: 1, groups: clean }));
      if (!ok) ok = true;
    } catch (eLs2) {}
    return ok;
  }

  /* ---------------- 初始目录 ---------------- */
  function resolveInitialDir() {
    var stored = String(getSettingValue("lutDir", "") || "").replace(/^\s+|\s+$/g, "");
    if (stored) return stored;
    var fs = getFs(), p = getPath();
    if (!fs || !p) return "";
    var candidates = [];
    try {
      var plat = (bridge && bridge.platform) || "";
      if (plat === "win32" || /win/i.test(plat)) {
        candidates.push("D:\\LUT", "D:/LUT");
      }
      var os = require("os");
      var home = os.homedir ? os.homedir() : "";
      if (home) candidates.push(p.join(home, "LUT"));
    } catch (eC) {}
    for (var i = 0; i < candidates.length; i++) {
      try {
        if (fs.existsSync(candidates[i]) && fs.statSync(candidates[i]).isDirectory()) {
          var found = p.resolve(candidates[i]);
          setSettingValue("lutDir", found);
          return found;
        }
      } catch (eCheck) {}
    }
    return "";
  }

  /* ---------------- 扫描目录（只收 .cube） ---------------- */
  function scanLutDir(root) {
    var fs = getFs(), p = getPath();
    if (!fs || !p) throw new Error("面板文件组件未加载，请重载面板");
    if (!root) throw new Error("还没有设置 LUT 目录");
    var st;
    try { st = fs.statSync(root); } catch (e) { throw new Error("LUT 目录不存在或无法访问：" + root); }
    if (!st.isDirectory()) throw new Error("LUT 路径不是文件夹：" + root);
    var items = [];
    var walk = function (dir, rel, depth) {
      if (depth > MAX_SCAN_DEPTH) return;
      var entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (eMode) {
        try {
          entries = [];
          var names = fs.readdirSync(dir);
          for (var k = 0; k < names.length; k++) entries.push({ name: names[k] });
        } catch (eRd) { return; }
      }
      for (var i = 0; i < entries.length; i++) {
        var ent = entries[i];
        var nm = ent && ent.name != null ? String(ent.name) : "";
        if (!nm || nm.charAt(0) === ".") continue;
        var full = p.join(dir, nm);
        var isDir = false, isFile = false;
        if (ent && typeof ent.isDirectory === "function") {
          isDir = ent.isDirectory();
          isFile = ent.isFile();
        }
        if (!isDir && !isFile) {
          try {
            var st2 = fs.statSync(full);
            isDir = st2.isDirectory();
            isFile = st2.isFile();
          } catch (eSt) { continue; }
        }
        if (isDir) {
          walk(full, rel ? rel + "/" + nm : nm, depth + 1);
          continue;
        }
        if (!isFile) continue;
        if (!/\.cube$/i.test(nm)) continue;
        var fst;
        try { fst = fs.statSync(full); } catch (eF) { continue; }
        if (!fst || !fst.isFile() || fst.size <= 0) continue;
        var mtimeMs = (typeof fst.mtimeMs === "number") ? fst.mtimeMs : (fst.mtime ? fst.mtime.getTime() : 0);
        items.push({
          key: p.resolve(full).replace(/\\/g, "/"),
          path: full,
          name: nm.replace(/\.cube$/i, ""),
          fileName: nm,
          group: rel || "",
          size: fst.size,
          mtimeMs: mtimeMs
        });
      }
    };
    walk(root, "", 0);
    items.sort(function (a, b) {
      var c = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      if (c !== 0) return c;
      var pa = a.path.toLowerCase(), pb = b.path.toLowerCase();
      return pa < pb ? -1 : (pa > pb ? 1 : 0);
    });
    return items;
  }

  function rebuildGroups() {
    var total = state.items.length;
    var map = {}, i;
    for (i = 0; i < state.items.length; i++) {
      var g = state.items[i].group || "";
      if (g) map[g] = (map[g] || 0) + 1;
    }
    var names = Object.keys(map).sort(function (a, b) {
      return a.toLowerCase().localeCompare(b.toLowerCase());
    });
    // 用户拖动过的分组顺序优先；后来新出现的分组按名称排在后面，已有分组位置不乱动
    var ordered = [], seen = {};
    for (i = 0; i < state.groupOrder.length; i++) {
      var og = state.groupOrder[i];
      if (map[og] && !seen[og]) { seen[og] = true; ordered.push(og); }
    }
    for (i = 0; i < names.length; i++) {
      if (!seen[names[i]]) { seen[names[i]] = true; ordered.push(names[i]); }
    }
    var groups = [{ id: ALL_GROUP, label: "全部 LUT", count: total }];
    for (i = 0; i < ordered.length; i++) {
      groups.push({ id: ordered[i], label: ordered[i], count: map[ordered[i]] });
    }
    state.groups = groups;
  }
  function getGroupMeta(id) {
    for (var i = 0; i < state.groups.length; i++) {
      if (state.groups[i].id === id) return state.groups[i];
    }
    return null;
  }
  function groupExists(id) {
    return !!getGroupMeta(id);
  }

  function clearGroupDragUI() {
    state.dragGroup = "";
    state.dragHoverEl = null;
    if (!lutSideList) return;
    var rows = lutSideList.querySelectorAll(".lut-group-item");
    for (var i = 0; i < rows.length; i++) {
      rows[i].classList.remove("dragging");
      rows[i].classList.remove("drop-before");
      rows[i].classList.remove("drop-after");
    }
  }
  function reorderLutGroup(dragId, refId, before) {
    if (!dragId || !refId || dragId === refId || dragId === ALL_GROUP || refId === ALL_GROUP) return;
    var list = [];
    for (var i = 0; i < state.groups.length; i++) {
      if (state.groups[i].id !== ALL_GROUP) list.push(state.groups[i].id);
    }
    var from = list.indexOf(dragId);
    if (from < 0) return;
    list.splice(from, 1);
    var to = list.indexOf(refId);
    if (to < 0) return;
    if (!before) to += 1;
    list.splice(to, 0, dragId);
    saveGroupOrder(list);
    rebuildGroups();
    renderGroupUI();
  }

  function makeGroupRow(g, isSidebar) {
    var row = document.createElement("div");
    row.className = "dd-item lut-group-item" + (state.group === g.id ? " active" : "");
    row.setAttribute("data-group", g.id);
    var isAll = g.id === ALL_GROUP;
    var tip = g.label;
    if (!isAll) tip += isSidebar ? "\n右键：重命名分组 / 拖动调整分组顺序" : "\n右键：重命名分组";
    row.title = tip;
    var nm = document.createElement("span");
    nm.className = "dd-name";
    nm.textContent = g.label;
    var ct = document.createElement("span");
    ct.className = "dd-count";
    ct.textContent = String(g.count);
    row.appendChild(nm);
    row.appendChild(ct);
    if (!isAll) {
      var acts = document.createElement("span");
      acts.className = "dd-acts";
      var editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "dd-act lut-group-edit";
      editBtn.title = "重命名分组（文件夹同步改名）";
      editBtn.textContent = "✎";
      editBtn.addEventListener("click", function (e) {
        if (e && e.stopPropagation) e.stopPropagation();
        hideLutCtx();
        if (lutGroupMenu) lutGroupMenu.hidden = true;
        renameLutGroup(g.id);
      });
      acts.appendChild(editBtn);
      row.appendChild(acts);
    }
    row.addEventListener("click", function () {
      setGroup(g.id);
      if (lutGroupMenu) lutGroupMenu.hidden = true;
      hideLutCtx();
    });
    if (isSidebar && !isAll) {
      row.setAttribute("draggable", "true");
      row.addEventListener("dragstart", function (e) {
        state.dragGroup = g.id;
        row.classList.add("dragging");
        try {
          if (e.dataTransfer) {
            e.dataTransfer.setData("text/plain", g.id);
            e.dataTransfer.effectAllowed = "move";
          }
        } catch (eDt) {}
      });
      row.addEventListener("dragend", function () {
        clearGroupDragUI();
      });
      row.addEventListener("dragover", function (e) {
        if (!state.dragGroup || state.dragGroup === g.id) return;
        if (e.preventDefault) e.preventDefault();
        try { if (e.dataTransfer) e.dataTransfer.dropEffect = "move"; } catch (eDt2) {}
        var r = row.getBoundingClientRect();
        var before = e.clientY < r.top + r.height / 2;
        if (state.dragHoverEl && state.dragHoverEl !== row) {
          state.dragHoverEl.classList.remove("drop-before");
          state.dragHoverEl.classList.remove("drop-after");
        }
        state.dragHoverEl = row;
        row.classList.remove("drop-before");
        row.classList.remove("drop-after");
        row.classList.add(before ? "drop-before" : "drop-after");
      });
      row.addEventListener("dragleave", function (e) {
        if (e && e.relatedTarget && row.contains(e.relatedTarget)) return;
        row.classList.remove("drop-before");
        row.classList.remove("drop-after");
        if (state.dragHoverEl === row) state.dragHoverEl = null;
      });
      row.addEventListener("drop", function (e) {
        if (!state.dragGroup) return;
        if (e.preventDefault) e.preventDefault();
        if (e.stopPropagation) e.stopPropagation();
        var dragId = state.dragGroup;
        var r = row.getBoundingClientRect();
        var before = e.clientY < r.top + r.height / 2;
        clearGroupDragUI();
        if (dragId === g.id) return;
        reorderLutGroup(dragId, g.id, before);
      });
    }
    return row;
  }
  function renderGroupUI() {
    if (lutSideList) {
      clearEl(lutSideList);
      for (var i = 0; i < state.groups.length; i++) {
        lutSideList.appendChild(makeGroupRow(state.groups[i], true));
      }
    }
    if (lutGroupMenu) {
      clearEl(lutGroupMenu);
      for (var j = 0; j < state.groups.length; j++) {
        lutGroupMenu.appendChild(makeGroupRow(state.groups[j], false));
      }
    }
    var cur = getGroupMeta(state.group);
    if (lutGroupLabel) lutGroupLabel.textContent = cur ? cur.label : "全部 LUT";
  }
  function setGroup(id) {
    if (!groupExists(id)) id = ALL_GROUP;
    state.group = id;
    lsSet(LS_GROUP, id);
    renderGroupUI();
    renderGrid();
  }

  /* ---------------- .cube 解析 / ICC profile 生成 ---------------- */
  function parseCubeText(text) {
    var raw = String(text == null ? "" : text).replace(/^\uFEFF/, "");
    var lines = raw.split(/\r?\n/);
    var size = 0;
    var domMin = [0, 0, 0], domMax = [1, 1, 1];
    var has1D = false;
    var vals = [];
    for (var i = 0; i < lines.length; i++) {
      var s = lines[i].replace(/^\s+|\s+$/g, "");
      if (!s || s.charAt(0) === "#") continue;
      var up = s.toUpperCase();
      if (up.indexOf("LUT_3D_SIZE") === 0) {
        var m = s.split(/\s+/);
        size = parseInt(m[1], 10) || 0;
        continue;
      }
      if (up.indexOf("LUT_1D_SIZE") === 0) { has1D = true; continue; }
      if (up.indexOf("DOMAIN_MIN") === 0) {
        var amin = s.split(/\s+/);
        if (amin.length >= 4) domMin = [parseFloat(amin[1]), parseFloat(amin[2]), parseFloat(amin[3])];
        continue;
      }
      if (up.indexOf("DOMAIN_MAX") === 0) {
        var amax = s.split(/\s+/);
        if (amax.length >= 4) domMax = [parseFloat(amax[1]), parseFloat(amax[2]), parseFloat(amax[3])];
        continue;
      }
      if (up.indexOf("TITLE") === 0 || up.indexOf("LUT_") === 0 || up.indexOf("DOMAIN_") === 0) continue;
      var p = s.split(/\s+/);
      if (p.length < 3) continue;
      var v0 = parseFloat(p[0]), v1 = parseFloat(p[1]), v2 = parseFloat(p[2]);
      if (isNaN(v0) || isNaN(v1) || isNaN(v2)) continue;
      vals.push(v0, v1, v2);
    }
    if (!size) {
      if (has1D) throw new Error("仅支持 3D LUT（不支持 1D .cube）");
      throw new Error("缺少 LUT_3D_SIZE");
    }
    if (size < 2 || size > 255) throw new Error("网格尺寸不支持：" + size);
    var expected = size * size * size;
    if (vals.length !== expected * 3) {
      throw new Error("数据不完整（" + Math.floor(vals.length / 3) + "/" + expected + " 行）");
    }
    var data = new Float32Array(expected * 3);
    for (var k = 0; k < data.length; k++) data[k] = vals[k];
    return { size: size, data: data, domMin: domMin, domMax: domMax };
  }
  function readCubeFile(item) {
    var fs = getFs();
    if (!fs) throw new Error("面板文件组件未加载，请重载面板");
    if (!fs.existsSync(item.path)) throw new Error("LUT 文件不存在或已被移动");
    return parseCubeText(fs.readFileSync(item.path, "utf8"));
  }

  function allocBuf(BufferCtor, len) {
    if (typeof BufferCtor.alloc === "function") return BufferCtor.alloc(len);
    var b = new BufferCtor(len);
    try { b.fill(0); } catch (e) {}
    return b;
  }
  function mluc(BufferCtor, text, nullTerm) {
    text = String(text == null ? "" : text);
    var chars = text.length + (nullTerm ? 1 : 0);
    var bytes = chars * 2;
    var b = allocBuf(BufferCtor, 28 + bytes);
    b.write("mluc", 0, "ascii");
    b.writeUInt32BE(1, 8);
    b.writeUInt32BE(12, 12);
    b.write("en", 16, "ascii");
    b.write("US", 18, "ascii");
    b.writeUInt32BE(bytes, 20);
    b.writeUInt32BE(28, 24);
    for (var i = 0; i < text.length; i++) b.writeUInt16BE(text.charCodeAt(i) & 0xFFFF, 28 + i * 2);
    if (nullTerm) b.writeUInt16BE(0, 28 + text.length * 2);
    return b;
  }
  function isDefaultDomain(cube) {
    var eps = 0.000001;
    for (var i = 0; i < 3; i++) {
      if (isNaN(cube.domMin[i]) || isNaN(cube.domMax[i])) return false;
      if (Math.abs(cube.domMin[i]) > eps) return false;
      if (Math.abs(cube.domMax[i] - 1) > eps) return false;
    }
    return true;
  }
  function buildPsProfile(cube, lutLabel, BufferCtor) {
    if (!BufferCtor) throw new Error("Node Buffer 不可用，请重载面板");
    if (!isDefaultDomain(cube)) throw new Error("暂不支持非 0–1 输入范围的 .cube");
    var n = cube.size;
    if (n < 2 || n > 255) throw new Error("网格尺寸不支持：" + n);
    var dataSize = n * n * n * 3 * 4;
    var clutHeader = allocBuf(BufferCtor, 28);
    clutHeader.write("clut", 0, "ascii");
    clutHeader.writeUInt16BE(3, 8);
    clutHeader.writeUInt16BE(3, 10);
    clutHeader.writeUInt8(n, 12);
    clutHeader.writeUInt8(n, 13);
    clutHeader.writeUInt8(n, 14);
    clutHeader.writeUInt8(0, 15);
    var floats = allocBuf(BufferCtor, dataSize);
    var off = 0;
    var data = cube.data;
    // 输出按 Photoshop CLUT 轴序：B 变化最快、G 中间、R 最慢
    // .cube 文件行序：R 变化最快、G 中间、B 最慢 → idx = r + g*n + b*n*n
    for (var r = 0; r < n; r++) {
      for (var g = 0; g < n; g++) {
        for (var b = 0; b < n; b++) {
          var src = (r + g * n + b * n * n) * 3;
          floats.writeFloatBE(data[src], off); off += 4;
          floats.writeFloatBE(data[src + 1], off); off += 4;
          floats.writeFloatBE(data[src + 2], off); off += 4;
        }
      }
    }
    var clutBlock = BufferCtor.concat([clutHeader, floats]);
    var mpet = allocBuf(BufferCtor, 24);
    mpet.write("mpet", 0, "ascii");
    mpet.writeUInt16BE(3, 8);
    mpet.writeUInt16BE(3, 10);
    mpet.writeUInt16BE(0, 12);
    mpet.writeUInt16BE(1, 14);
    mpet.writeUInt32BE(24, 16);
    mpet.writeUInt32BE(clutBlock.length, 20);
    var d2b0 = BufferCtor.concat([mpet, clutBlock]);
    var label = String(lutLabel || "LUT");
    if (label.length > 120) label = label.substring(0, 120);
    var tags = [
      { sig: "desc", data: mluc(BufferCtor, label, true) },
      { sig: "cprt", data: mluc(BufferCtor, "MuMuHelper generated", false) },
      { sig: "pseq", data: BufferCtor.from(PSEQ_HEX, "hex") },
      { sig: "D2B0", data: d2b0 }
    ];
    var tableSize = 4 + tags.length * 12;
    var pos = 128 + tableSize;
    var entries = [], chunks = [];
    for (var t = 0; t < tags.length; t++) {
      var td = tags[t].data;
      var pad = (4 - (td.length % 4)) % 4;
      entries.push({ sig: tags[t].sig, offset: pos, size: td.length });
      chunks.push(td);
      if (pad > 0) chunks.push(allocBuf(BufferCtor, pad));
      pos += td.length + pad;
    }
    var total = pos;
    var h = allocBuf(BufferCtor, 128);
    h.writeUInt32BE(total, 0);
    h.write("ADBE", 4, "ascii");
    h.writeUInt32BE(0x04000000, 8);
    h.write("link", 12, "ascii");
    h.write("RGB ", 16, "ascii");
    h.write("RGB ", 20, "ascii");
    var now = new Date();
    h.writeUInt16BE(now.getFullYear(), 24);
    h.writeUInt16BE(now.getMonth() + 1, 26);
    h.writeUInt16BE(now.getDate(), 28);
    h.writeUInt16BE(now.getHours(), 30);
    h.writeUInt16BE(now.getMinutes(), 32);
    h.writeUInt16BE(now.getSeconds(), 34);
    h.write("acsp", 36, "ascii");
    h.writeUInt32BE(0x0000F6D6, 68);
    h.writeUInt32BE(0x00010000, 72);
    h.writeUInt32BE(0x0000D32D, 76);
    h.write("ADBE", 80, "ascii");
    var tbl = allocBuf(BufferCtor, tableSize);
    tbl.writeUInt32BE(tags.length, 0);
    for (var e = 0; e < entries.length; e++) {
      var base = 4 + e * 12;
      tbl.write(entries[e].sig, base, "ascii");
      tbl.writeUInt32BE(entries[e].offset, base + 4);
      tbl.writeUInt32BE(entries[e].size, base + 8);
    }
    chunks.unshift(h, tbl);
    return BufferCtor.concat(chunks);
  }
  function profileCachePathFor(item) {
    var dir = lutCacheDir(), p = getPath();
    if (!dir || !p) return "";
    var key = "lut_" + hashStr(item.key + "|" + item.size + "|" + item.mtimeMs) + "_" + item.size + ".icc";
    return p.join(dir, key);
  }
  function ensureProfileFile(item) {
    var fs = getFs(), p = getPath();
    if (!fs || !p) throw new Error("面板文件组件未加载，请重载面板");
    var iccPath = profileCachePathFor(item);
    if (!iccPath) throw new Error("无法确定 LUT 缓存目录");
    if (fs.existsSync(iccPath)) {
      try {
        if (fs.statSync(iccPath).size > 128) return iccPath;
      } catch (eSt) {}
    }
    var cube = readCubeFile(item);
    var profile = buildPsProfile(cube, item.fileName, getBufferCtor());
    mkdirp(fs, p, p.dirname(iccPath));
    var tmp = iccPath + ".tmp";
    try {
      fs.writeFileSync(tmp, profile);
      fs.renameSync(tmp, iccPath);
    } catch (eW) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (eU) {}
      fs.writeFileSync(iccPath, profile);
    }
    return iccPath;
  }

  /* ---------------- 预览底图：当前打开的图片 / 默认人像 ---------------- */
  function hsvToRgb(h, s, v) {
    h = h - Math.floor(h);
    var i = Math.floor(h * 6);
    var f = h * 6 - i;
    var p = v * (1 - s);
    var q = v * (1 - f * s);
    var t = v * (1 - (1 - f) * s);
    switch (i % 6) {
      case 0: return [v, t, p];
      case 1: return [q, v, p];
      case 2: return [p, v, t];
      case 3: return [p, q, v];
      case 4: return [t, p, v];
      default: return [v, p, q];
    }
  }

  // 最后兜底的内置色图：只有默认人像图片也加载失败时才会用到
  function makeSyntheticReference() {
    var W = PREVIEW_W, H = PREVIEW_H;
    var data = new Uint8ClampedArray(W * H * 3);
    var swatches = [[92, 147, 201], [76, 124, 67], [199, 107, 58], [156, 90, 123]];
    var o = 0;
    for (var y = 0; y < H; y++) {
      var v = y / (H - 1);
      for (var x = 0; x < W; x++) {
        var u = x / (W - 1);
        var r = 0, g = 0, b = 0;
        if (u < 0.56) {
          var hue = (u / 0.56) % 1;
          var sat = 0.78 + 0.17 * v;
          var val = 1.0 - 0.55 * v;
          var rgb = hsvToRgb(hue, sat, val);
          r = rgb[0]; g = rgb[1]; b = rgb[2];
        } else {
          var t = (u - 0.56) / 0.44;
          if (v < 0.40) {
            var k = v / 0.40;
            var mix = (t * 0.55 + (1 - k) * 0.45);
            if (mix < 0) mix = 0; else if (mix > 1) mix = 1;
            r = (92 + (247 - 92) * mix) / 255;
            g = (58 + (214 - 58) * mix) / 255;
            b = (44 + (191 - 44) * mix) / 255;
          } else if (v < 0.72) {
            var si = Math.floor(t * swatches.length);
            if (si >= swatches.length) si = swatches.length - 1;
            var sw = swatches[si];
            r = sw[0] / 255; g = sw[1] / 255; b = sw[2] / 255;
          } else {
            var gy = t;
            r = gy; g = gy; b = gy;
          }
        }
        data[o++] = Math.max(0, Math.min(255, Math.round(r * 255)));
        data[o++] = Math.max(0, Math.min(255, Math.round(g * 255)));
        data[o++] = Math.max(0, Math.min(255, Math.round(b * 255)));
      }
    }
    return { data: data, w: W, h: H };
  }
  function getSyntheticRef() {
    if (!_syntheticRef) _syntheticRef = makeSyntheticReference();
    return _syntheticRef;
  }
  function getReferenceData() {
    if (_refData) return _refData;
    return getSyntheticRef().data;
  }

  function loadImageUrl(url) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error("预览图片加载失败")); };
      img.src = url;
    });
  }

  function rawToUint8(raw) {
    if (raw instanceof Uint8Array) return raw;
    if (raw && typeof raw.length === "number") return new Uint8Array(raw);
    throw new Error("预览图片数据无效");
  }
  function bytesToBase64(u8) {
    var len = u8.length;
    var bin = "", chunk = 0x8000;
    for (var i = 0; i < len; i += chunk) {
      var end = Math.min(i + chunk, len);
      var part = u8.subarray ? u8.subarray(i, end) : u8.slice(i, end);
      bin += String.fromCharCode.apply(null, part);
    }
    try {
      if (typeof window.btoa === "function") return window.btoa(bin);
    } catch (eBtoa) {}
    var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    var out = [];
    for (var j = 0; j < len; j += 3) {
      var a = u8[j];
      var b = j + 1 < len ? u8[j + 1] : 0;
      var c = j + 2 < len ? u8[j + 2] : 0;
      out.push(chars.charAt(a >> 2));
      out.push(chars.charAt(((a & 3) << 4) | (b >> 4)));
      out.push(j + 1 < len ? chars.charAt(((b & 15) << 2) | (c >> 6)) : "=");
      out.push(j + 2 < len ? chars.charAt(c & 63) : "=");
    }
    return out.join("");
  }
  function hashBytes(u8) {
    var h = 2166136261;
    for (var i = 0; i < u8.length; i++) {
      h ^= u8[i];
      h = Math.imul(h, 16777619) >>> 0;
    }
    return ("00000000" + h.toString(16)).slice(-8) + ":" + u8.length;
  }

  // 把任意图片（当前文档导出的 JPEG / 默认人像）压到最长边 PREVIEW_MAX，并提取 RGB 像素
  function extractRefFromImage(img) {
    var natW = Number(img && (img.naturalWidth || img.width)) || 0;
    var natH = Number(img && (img.naturalHeight || img.height)) || 0;
    if (!natW || !natH) throw new Error("预览图尺寸无效");
    var scale = PREVIEW_MAX / Math.max(natW, natH);
    var tw = Math.max(1, Math.round(natW * scale));
    var th = Math.max(1, Math.round(natH * scale));
    var canvas = document.createElement("canvas");
    canvas.width = tw;
    canvas.height = th;
    var ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建预览画布");
    ctx.drawImage(img, 0, 0, tw, th);
    var imgData;
    try { imgData = ctx.getImageData(0, 0, tw, th).data; }
    catch (eGet) { throw new Error("无法读取预览图像素"); }
    var rgb = new Uint8ClampedArray(tw * th * 3);
    var o = 0;
    for (var i = 0; i < tw * th; i++) {
      var j = i * 4;
      rgb[o++] = imgData[j];
      rgb[o++] = imgData[j + 1];
      rgb[o++] = imgData[j + 2];
    }
    return { data: rgb, w: tw, h: th, natW: natW, natH: natH };
  }

  function ensureDefaultPortrait() {
    if (_defaultRef) return Promise.resolve(_defaultRef);
    if (_defaultLoading) return _defaultLoading;
    _defaultLoading = loadImageUrl(DEFAULT_REF_URL).then(function (img) {
      var ref = extractRefFromImage(img);
      _defaultRef = ref;
      return ref;
    }).catch(function (e) {
      _defaultLoading = null;
      throw e;
    });
    return _defaultLoading;
  }

  function updateReferenceUI() {
    var src = state.refSource;
    var label = src === "current" ? "当前打开的图片" : (src === "synthetic" ? "内置色图" : "默认人像");
    if (lutFooterTip) {
      if (state.viewMode === "name") lutFooterTip.textContent = "名称显示 · 点击 LUT 给当前文档添加颜色查找图层";
      else lutFooterTip.textContent = "预览图：" + label + " · 点击 LUT 给当前文档添加颜色查找图层";
    }
    if (lutRefBtn) {
      lutRefBtn.classList.toggle("ref-current", src === "current");
      lutRefBtn.classList.toggle("loading", !!state.capturing);
      lutRefBtn.disabled = !!state.capturing;
      lutRefBtn.title = state.capturing ? "正在读取当前打开的图片…" : "用当前打开的 PS 图片刷新 LUT 预览";
    }
    if (lutPreviewCurrentBtn) {
      lutPreviewCurrentBtn.classList.toggle("active", state.previewMode !== "default");
      lutPreviewCurrentBtn.disabled = !!state.capturing;
    }
    if (lutPreviewDefaultBtn) {
      lutPreviewDefaultBtn.classList.toggle("active", state.previewMode === "default");
    }
    if (lutRefStatus) {
      var txt;
      if (state.viewMode === "name") txt = "当前为「名称」显示，不加载预览图（切回「预览」即可看图）";
      else if (state.capturing) txt = "正在读取当前打开的图片…";
      else if (src === "current") txt = "当前预览：你当前打开的图片（仅缩小预览，不会修改原图）";
      else if (state.previewMode === "default") txt = "当前预览：默认人像";
      else if (state.refReason) txt = "当前预览：默认人像（" + state.refReason + "）";
      else txt = "当前预览：默认人像（会自动尝试读取你当前打开的图片）";
      lutRefStatus.textContent = txt;
    }
  }

  function resetPreviewsForNewReference() {
    if (!lutGrid) return;
    disconnectObserver();
    state.previews = {};
    state.previewQueue = [];
    state.previewQueued = {};
    var cards = lutGrid.children;
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      if (!card) continue;
      if (card._imgEl) {
        try { if (card._imgEl.parentNode) card._imgEl.parentNode.removeChild(card._imgEl); } catch (eRm) {}
        card._imgEl = null;
      }
      if (card._errEl) {
        try { if (card._errEl.parentNode) card._errEl.parentNode.removeChild(card._errEl); } catch (eRm2) {}
        card._errEl = null;
      }
      card.classList.remove("preview-ready");
      card.classList.remove("error");
      if (card._baseTitle) card.title = card._baseTitle;
    }
    if (state.visible && state.viewMode === "preview") observeCards();
  }

  function applyReferenceData(ref, source, reason, opts) {
    if (!ref || !ref.data) return;
    opts = opts || {};
    var changed = state.refSource !== source || _refW !== ref.w || _refH !== ref.h || _refData !== ref.data;
    _refData = ref.data;
    _refW = ref.w;
    _refH = ref.h;
    state.refSource = source;
    state.refReason = reason || "";
    var pad = (_refH / _refW) * 100;
    if (pad < 52) pad = 52;
    if (pad > 160) pad = 160;
    if (lutGrid) {
      try { lutGrid.style.setProperty("--lut-preview-pad", pad.toFixed(2) + "%"); } catch (eCss) {}
    }
    updateReferenceUI();
    if (changed || opts.force) resetPreviewsForNewReference();
  }

  function applyDefaultReference(reason, force) {
    reason = reason || "";
    function useRef(ref) {
      if (force || state.previewMode === "default" || state.refSource !== "current") {
        applyReferenceData(ref, "default", reason);
      } else {
        state.refReason = reason;
        updateReferenceUI();
      }
    }
    if (_defaultRef) {
      useRef(_defaultRef);
      return Promise.resolve(_defaultRef);
    }
    return ensureDefaultPortrait().then(function (ref) {
      useRef(ref);
      return ref;
    }).catch(function () {
      var syn = getSyntheticRef();
      if (force || state.previewMode === "default" || state.refSource !== "current") {
        applyReferenceData(syn, "synthetic", "默认人像加载失败");
      }
      return null;
    });
  }

  function mapRefError(e) {
    var msg = errMsg(e) || "";
    if (msg.indexOf("LUT_NO_DOC") >= 0) return "当前没有打开的文档";
    if (msg.indexOf("LUT_NOT_RGB") >= 0) return "当前文档不是 RGB 模式";
    if (msg.indexOf("PS_LINK") >= 0 || msg.indexOf("PS 联动未就绪") >= 0) return "Photoshop 联动未就绪";
    if (msg.indexOf("LUT_REF_EMPTY") >= 0) return "当前文档没有可预览的画面";
    if (msg.indexOf("EACCES") >= 0 || msg.indexOf("EPERM") >= 0 || msg.indexOf("EROFS") >= 0) return "LUT 目录无法写入";
    if (msg.indexOf("LUT_REF") >= 0) return "导出当前文档失败";
    return "读取当前图片失败";
  }

  // 让 PS 导出当前文档的缩小副本，作为 LUT 预览底图；不修改原文档
  async function captureCurrentReference(force, notify) {
    if (state.viewMode !== "preview") {
      if (notify) toast("当前是「名称」显示，切回「预览」后才能刷新预览图", true);
      return false;
    }
    if (state.capturing) {
      if (force || notify) {
        state.captureQueued = true;
        state.captureQueuedForce = state.captureQueuedForce || !!force;
        state.captureQueuedNotify = state.captureQueuedNotify || !!notify;
      }
      return false;
    }
    if (!bridge || !bridge.evalScript || !getFs() || !getPath()) {
      if (notify) toast("面板桥接未就绪，请重载面板", true);
      return false;
    }
    var fs = getFs(), p = getPath(), dir = lutRefDir();
    if (!dir) {
      var reasonNoDir = "还没有设置 LUT 目录";
      state.lastRefReason = reasonNoDir;
      applyDefaultReference(reasonNoDir, true);
      updateReferenceUI();
      if (notify) toast("已使用默认人像预览（" + reasonNoDir + "）", true);
      return false;
    }
    state.capturing = true;
    updateReferenceUI();
    var myVer = state.captureVersion;
    try {
      if (bridge.ensureHost) {
        var ready = false;
        try { ready = await bridge.ensureHost(); } catch (eReady) { ready = false; }
        if (!ready) throw new Error("PS_LINK");
      }
      mkdirp(fs, p, dir);
      var outPath = p.join(dir, "current.jpg");
      await bridge.evalScript("PSL_ExportLutReference('" + escJs(outPath) + "'," + REF_EXPORT_MAX + "," + REF_EXPORT_MAX + ")", 30000);
      if (myVer !== state.captureVersion) return false;
      if (!fs.existsSync(outPath)) throw new Error("LUT_REF_MISSING");
      var raw = fs.readFileSync(outPath);
      var u8 = rawToUint8(raw);
      if (!u8.length) throw new Error("LUT_REF_EMPTY");
      var hash = hashBytes(u8);
      if (!force && state.refSource === "current" && state.currentRefHash === hash) {
        state.lastRefReason = "";
        updateReferenceUI();
        return true;
      }
      var img = await loadImageUrl("data:image/jpeg;base64," + bytesToBase64(u8));
      if (myVer !== state.captureVersion) return false;
      var ref = extractRefFromImage(img);
      state.currentRefHash = hash;
      state.lastRefReason = "";
      applyReferenceData(ref, "current", "");
      if (notify) toast("已用当前打开的图片刷新 LUT 预览");
      return true;
    } catch (e) {
      if (myVer !== state.captureVersion) return false;
      var reason = mapRefError(e);
      state.lastRefReason = reason;
      applyDefaultReference(reason, true);
      if (notify) toast("已使用默认人像预览" + (reason ? "（" + reason + "）" : ""), true);
      return false;
    } finally {
      state.capturing = false;
      updateReferenceUI();
      if (state.captureQueued) {
        var qf = state.captureQueuedForce;
        var qn = state.captureQueuedNotify;
        state.captureQueued = false;
        state.captureQueuedForce = false;
        state.captureQueuedNotify = false;
        if (state.viewMode === "preview" && (state.previewMode !== "default" || qf)) captureCurrentReference(qf, qn);
      }
    }
  }

  function setPreviewMode(mode, triggerCapture) {
    var next = mode === "default" ? "default" : "auto";
    if (next === "default") {
      // 取消正在进行的自动导出，避免稍后又被当前图片覆盖
      state.captureVersion++;
      state.captureQueued = false;
      state.captureQueuedForce = false;
      state.captureQueuedNotify = false;
    }
    if (state.previewMode !== next) {
      state.previewMode = next;
      setSettingValue("lutPreviewMode", next);
    }
    updateReferenceUI();
    if (next === "default") {
      applyDefaultReference("", true);
    } else if (triggerCapture && state.viewMode === "preview") {
      captureCurrentReference(true, true);
    }
  }

  function normalizeViewMode(v) {
    return v === "name" ? "name" : "preview";
  }
  function updateViewButtons() {
    if (!lutViewToggles) return;
    var btns = lutViewToggles.querySelectorAll(".sort-key");
    for (var i = 0; i < btns.length; i++) {
      var key = btns[i].getAttribute("data-lut-view");
      btns[i].classList.toggle("active", key === state.viewMode);
    }
  }
  function applyViewModeUI() {
    var nameOnly = state.viewMode === "name";
    if (lutGrid) lutGrid.classList.toggle("name-only", nameOnly);
    if (lutView) lutView.classList.toggle("name-mode", nameOnly);
    if (refreshBtn) refreshBtn.title = nameOnly ? "重新扫描 LUT 目录" : "重新扫描 LUT 目录并刷新当前图片预览";
    updateViewButtons();
    updateReferenceUI();
  }
  function setViewMode(mode, persist) {
    var next = normalizeViewMode(mode);
    var changed = next !== state.viewMode;
    state.viewMode = next;
    if (persist) lsSet(LS_VIEW, next);
    if (next === "name") {
      // 名称模式不需要预览：取消正在进行的自动导出和尚未生成的预览队列
      state.captureVersion++;
      state.captureQueued = false;
      state.captureQueuedForce = false;
      state.captureQueuedNotify = false;
      state.previewQueue = [];
      state.previewQueued = {};
      disconnectObserver();
    }
    applyViewModeUI();
    if (changed) {
      renderGrid();
      if (next === "preview" && state.visible) ensureReferenceForVisible(false);
    }
  }

  function ensureReferenceForVisible(force) {
    if (state.viewMode !== "preview") return;
    if (state.previewMode === "default") {
      applyDefaultReference("", true);
      return;
    }
    if (state.refSource !== "current") {
      applyDefaultReference(state.lastRefReason || "", false);
    }
    captureCurrentReference(!!force, false);
  }

  function clampByte(v) {
    v = Math.round(v);
    return v < 0 ? 0 : (v > 255 ? 255 : v);
  }
  function makeLutPreview(item) {
    var cube = readCubeFile(item);
    var src = cube.data;
    var n = cube.size;
    var n2 = n * n;
    var ref = _refData || getSyntheticRef().data;
    var W = _refData ? _refW : PREVIEW_W;
    var H = _refData ? _refH : PREVIEW_H;
    var canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    var ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建预览画布");
    var img = ctx.createImageData(W, H);
    var out = img.data;

    var lo = new Uint16Array(256), hi = new Uint16Array(256), fr = new Float32Array(256);
    for (var i = 0; i < 256; i++) {
      var f = (i / 255) * (n - 1);
      var l = Math.floor(f);
      var hh = l + 1;
      if (l > n - 1) l = n - 1;
      if (hh > n - 1) hh = n - 1;
      lo[i] = l; hi[i] = hh; fr[i] = f - l;
    }

    var o = 0;
    for (var px = 0; px < W * H; px++) {
      var ri = ref[px * 3], gi = ref[px * 3 + 1], bi = ref[px * 3 + 2];
      var r0 = lo[ri], r1 = hi[ri], rf = fr[ri];
      var g0 = lo[gi], g1 = hi[gi], gf = fr[gi];
      var b0 = lo[bi], b1 = hi[bi], bf = fr[bi];
      var i000 = (r0 + g0 * n + b0 * n2) * 3;
      var i100 = (r1 + g0 * n + b0 * n2) * 3;
      var i010 = (r0 + g1 * n + b0 * n2) * 3;
      var i110 = (r1 + g1 * n + b0 * n2) * 3;
      var i001 = (r0 + g0 * n + b1 * n2) * 3;
      var i101 = (r1 + g0 * n + b1 * n2) * 3;
      var i011 = (r0 + g1 * n + b1 * n2) * 3;
      var i111 = (r1 + g1 * n + b1 * n2) * 3;
      for (var c = 0; c < 3; c++) {
        var v000 = src[i000 + c], v100 = src[i100 + c];
        var v010 = src[i010 + c], v110 = src[i110 + c];
        var v001 = src[i001 + c], v101 = src[i101 + c];
        var v011 = src[i011 + c], v111 = src[i111 + c];
        var c00 = v000 + (v100 - v000) * rf;
        var c10 = v010 + (v110 - v010) * rf;
        var c01 = v001 + (v101 - v001) * rf;
        var c11 = v011 + (v111 - v011) * rf;
        var c0 = c00 + (c10 - c00) * gf;
        var c1 = c01 + (c11 - c01) * gf;
        var val = c0 + (c1 - c0) * bf;
        out[o + c] = clampByte(val * 255);
      }
      out[o + 3] = 255;
      o += 4;
    }
    ctx.putImageData(img, 0, 0);
    var url = "";
    try { url = canvas.toDataURL("image/jpeg", 0.84); } catch (eUrl) {}
    if (!url || url === "data:,") throw new Error("预览生成失败");
    return url;
  }

  /* ---------------- 卡片与预览队列 ---------------- */
  function filteredItems() {
    var q = String(state.query || "").replace(/^\s+|\s+$/g, "").toLowerCase();
    var out = [];
    for (var i = 0; i < state.items.length; i++) {
      var it = state.items[i];
      if (state.group !== ALL_GROUP && it.group !== state.group) continue;
      if (q) {
        var hay = (it.name + " " + it.fileName + " " + (it.group || "")).toLowerCase();
        if (hay.indexOf(q) < 0) continue;
      }
      out.push(it);
    }
    return out;
  }
  function setStatus(text, isErr, actionLabel, actionFn) {
    if (!lutStatus) return;
    clearEl(lutStatus);
    lutStatus.hidden = false;
    lutStatus.className = "lut-status" + (isErr ? " err" : "");
    var span = document.createElement("span");
    span.textContent = text;
    lutStatus.appendChild(span);
    if (actionLabel && typeof actionFn === "function") {
      lutStatus.appendChild(document.createElement("br"));
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "lut-retry";
      btn.textContent = actionLabel;
      btn.addEventListener("click", actionFn);
      lutStatus.appendChild(btn);
    }
  }
  function hideStatus() {
    if (!lutStatus) return;
    lutStatus.hidden = true;
    clearEl(lutStatus);
  }

  function updateCardPreview(key) {
    var card = state.cardEls[key];
    if (!card || !card.parentNode) return;
    var pv = state.previews[key];
    if (!pv) return;
    var prev = card._previewEl;
    if (!prev) return;
    if (pv.error) {
      card.classList.add("error");
      if (card._errEl) return;
      var er = document.createElement("div");
      er.className = "lut-preview-error";
      er.textContent = "无法预览";
      prev.insertBefore(er, prev.firstChild);
      card._errEl = er;
      card.title = card._baseTitle + "\n预览失败：" + pv.error;
      return;
    }
    if (pv.url) {
      card.classList.remove("error");
      card.classList.add("preview-ready");
      if (card._imgEl) return;
      var img = document.createElement("img");
      img.alt = "";
      img.src = pv.url;
      prev.insertBefore(img, prev.firstChild);
      card._imgEl = img;
    }
  }
  function buildCard(item) {
    var nameOnly = state.viewMode === "name";
    var card = document.createElement("div");
    card.className = "lut-card" + (nameOnly ? " name-only" : "");
    card.setAttribute("data-key", item.key);
    card.__lutItem = item;
    card._baseTitle = item.fileName + (item.group ? "\n分组：" + item.group : "") + "\n点击应用到当前文档 · 右键删除 LUT";
    card.title = card._baseTitle;

    var prev = null;
    if (!nameOnly) {
      prev = document.createElement("div");
      prev.className = "lut-preview";
      card._previewEl = prev;
      var empty = document.createElement("div");
      empty.className = "lut-preview-empty";
      empty.textContent = "LUT";
      prev.appendChild(empty);
      card._emptyEl = empty;

      var tag = document.createElement("div");
      tag.className = "lut-apply-tag";
      tag.textContent = "点击应用";
      prev.appendChild(tag);
      var spin = document.createElement("div");
      spin.className = "lut-busy-spin";
      prev.appendChild(spin);
    }

    var meta = document.createElement("div");
    meta.className = "lut-meta";
    var nm = document.createElement("div");
    nm.className = "lut-name";
    nm.textContent = item.name;
    meta.appendChild(nm);
    if (item.group) {
      var gp = document.createElement("div");
      gp.className = "lut-group";
      gp.textContent = item.group;
      meta.appendChild(gp);
    }
    if (prev) card.appendChild(prev);
    card.appendChild(meta);

    card.addEventListener("click", function () { applyLut(item); });
    if (state.activeKey === item.key) card.classList.add("active");
    if (state.applyingKey === item.key) card.classList.add("busy");
    return card;
  }

  function updateActiveCards() {
    var cards = lutGrid ? lutGrid.children : [];
    for (var i = 0; i < cards.length; i++) {
      var k = cards[i].getAttribute ? cards[i].getAttribute("data-key") : "";
      cards[i].classList.toggle("active", !!k && k === state.activeKey);
    }
  }
  function markBusy(key, busy) {
    var card = state.cardEls[key];
    if (!card) return;
    card.classList.toggle("busy", !!busy);
  }

  function schedulePreview(item) {
    if (state.viewMode !== "preview") return;
    if (!item || state.previews[item.key] || state.previewQueued[item.key]) return;
    state.previewQueued[item.key] = true;
    state.previewQueue.push(item.key);
    if (!state.previewTimer) state.previewTimer = setTimeout(processPreviewQueue, 12);
  }
  function processPreviewQueue() {
    state.previewTimer = null;
    if (!state.visible || state.viewMode !== "preview" || !state.previewQueue.length) return;
    if (!_refData) {
      // 默认人像 / 当前图片还在加载，等底图就绪后再渲染，避免先闪一下色块
      state.previewTimer = setTimeout(processPreviewQueue, 30);
      return;
    }
    var key = state.previewQueue.shift();
    if (state.itemByKey[key] && !state.previews[key]) {
      try {
        state.previews[key] = { url: makeLutPreview(state.itemByKey[key]) };
      } catch (ePv) {
        state.previews[key] = { error: errMsg(ePv) };
      }
      updateCardPreview(key);
    }
    if (state.previewQueue.length) state.previewTimer = setTimeout(processPreviewQueue, 12);
  }
  function disconnectObserver() {
    if (state.observer) {
      try { state.observer.disconnect(); } catch (eOb) {}
      state.observer = null;
    }
    if (state.previewTimer) {
      clearTimeout(state.previewTimer);
      state.previewTimer = null;
    }
    state.previewQueue = [];
    state.previewQueued = {};
  }
  function observeCards() {
    if (!state.visible || state.viewMode !== "preview") return;
    disconnectObserver();
    var cards = lutGrid ? lutGrid.children : [];
    if (!cards.length) return;
    var list = [];
    for (var i = 0; i < cards.length; i++) {
      var key = cards[i].getAttribute("data-key");
      var item = state.itemByKey[key];
      if (!item || state.previews[key]) continue;
      list.push(cards[i]);
    }
    if (!list.length) return;
    if (typeof window.IntersectionObserver !== "function") {
      for (var j = 0; j < list.length; j++) {
        var it = state.itemByKey[list[j].getAttribute("data-key")];
        if (it) schedulePreview(it);
      }
      return;
    }
    try {
      state.observer = new window.IntersectionObserver(function (entries) {
        for (var n = 0; n < entries.length; n++) {
          var ent = entries[n];
          if (!ent || !ent.isIntersecting) continue;
          var el = ent.target;
          try { state.observer.unobserve(el); } catch (eUn) {}
          var k = el.getAttribute("data-key");
          var item = state.itemByKey[k];
          if (item) schedulePreview(item);
        }
      }, { root: lutGrid, rootMargin: "140px 0px" });
      for (var m = 0; m < list.length; m++) state.observer.observe(list[m]);
    } catch (eObs) {
      for (var q = 0; q < list.length; q++) {
        var item2 = state.itemByKey[list[q].getAttribute("data-key")];
        if (item2) schedulePreview(item2);
      }
    }
  }

  function renderGrid() {
    if (!lutGrid) return;
    disconnectObserver();
    state.cardEls = {};
    clearEl(lutGrid);
    lutGrid.scrollTop = 0;

    if (!state.dir) {
      if (countEl) countEl.textContent = "0";
      setStatus("还没有设置 LUT 目录，点击右上角「LUT库设置」选择文件夹（例如 D:\\LUT）", false, "打开 LUT库设置", openLutSettings);
      return;
    }
    if (state.lastError) {
      if (countEl) countEl.textContent = "0";
      setStatus("扫描 LUT 失败：" + state.lastError, true, "重试", function () { loadLuts(true); });
      return;
    }
    var list = filteredItems();
    if (countEl) countEl.textContent = String(list.length);
    if (!list.length) {
      if (!state.items.length) {
        setStatus("目录里没有找到 .cube 文件（当前只支持 .cube）", false, "重新扫描", function () { loadLuts(true); });
      } else if (state.query) {
        setStatus("没有找到匹配的 LUT", false);
      } else {
        setStatus("这个分组里没有 LUT", false);
      }
      return;
    }
    hideStatus();
    var frag = document.createDocumentFragment();
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      var card = buildCard(item);
      state.cardEls[item.key] = card;
      frag.appendChild(card);
      if (state.viewMode === "preview" && state.previews[item.key]) updateCardPreview(item.key);
    }
    lutGrid.appendChild(frag);
    if (state.viewMode === "preview") observeCards();
  }

  /* ---------------- 扫描 / 加载 ---------------- */
  function loadLuts(manual) {
    if (!getFs() || !getPath()) {
      setStatus("当前环境不支持本地文件扫描", true);
      return;
    }
    if (!state.dir) {
      state.items = [];
      state.itemByKey = {};
      state.loaded = false;
      state.lastError = "";
      rebuildGroups();
      renderGroupUI();
      renderGrid();
      return;
    }
    state.loading = true;
    state.lastError = "";
    if (!state.loaded || manual) setStatus("正在扫描 LUT 目录…", false);
    var items;
    try {
      items = scanLutDir(state.dir);
    } catch (e) {
      state.loading = false;
      state.loaded = false;
      state.lastError = errMsg(e);
      state.items = [];
      state.itemByKey = {};
      state.previews = {};
      rebuildGroups();
      renderGroupUI();
      renderGrid();
      return;
    }
    state.items = items;
    state.itemByKey = {};
    state.previews = {};
    for (var i = 0; i < items.length; i++) state.itemByKey[items[i].key] = items[i];
    rebuildGroups();
    if (!groupExists(state.group)) state.group = ALL_GROUP;
    if (state.activeKey && !state.itemByKey[state.activeKey]) state.activeKey = "";
    state.loading = false;
    state.loaded = true;
    renderGroupUI();
    renderGrid();
    if (manual) toast("已重新扫描 LUT：" + items.length + " 个 .cube");
  }

  /* ---------------- 应用 LUT 到 Photoshop ---------------- */
  function mapHostError(msg) {
    msg = String(msg || "");
    if (msg.indexOf("LUT_NO_DOC") >= 0) return "请先在 Photoshop 里打开一张照片或文档";
    if (msg.indexOf("LUT_NOT_RGB") >= 0) {
      var idx = msg.indexOf("LUT_NOT_RGB");
      var mode = msg.substring(idx + "LUT_NOT_RGB".length).replace(/^:|：/g, "").replace(/^\s+|\s+$/g, "");
      return "当前文档不是 RGB 模式" + (mode ? "（" + mode + "）" : "") + "，颜色查找图层仅支持 RGB 文档";
    }
    if (msg.indexOf("LUT_FILE_MISSING") >= 0) return "LUT 文件不存在或已被移动";
    if (msg.indexOf("LUT_CACHE_MISSING") >= 0) return "LUT 转换缓存丢失，请重试";
    if (msg.indexOf("LUT_READ_CUBE") >= 0 || msg.indexOf("LUT_READ_ICC") >= 0) return "读取 LUT 文件失败（可能被占用或无权限）";
    if (msg.indexOf("LUT_EMPTY") >= 0) return "LUT 文件为空或无法读取";
    if (msg.indexOf("LUT_APPLY:") >= 0) return msg.substring(msg.indexOf("LUT_APPLY:") + "LUT_APPLY:".length);
    return msg || "未知错误";
  }

  async function applyLut(item) {
    if (!item || state.applyingKey) return;
    if (!bridge || !bridge.evalScript || !getFs() || !getPath()) {
      toast("当前环境不支持应用 LUT", true);
      return;
    }
    state.applyingKey = item.key;
    markBusy(item.key, true);
    try {
      if (bridge.ensureHost) {
        var ready = false;
        try { ready = await bridge.ensureHost(); } catch (eReady) { ready = false; }
        if (!ready) throw new Error("PS 联动未就绪，请重载面板后再试");
      }
      var iccPath = ensureProfileFile(item);
      var jsx = "PSL_ApplyCubeLut('" + escJs(item.path) + "','" + escJs(iccPath) + "','" + escJs(item.name) + "','" + escJs(item.fileName) + "')";
      var res = await bridge.evalScript(jsx, 30000);
      var layerName = bridge.payload ? bridge.payload(res) : res;
      state.activeKey = item.key;
      updateActiveCards();
      toast("已添加颜色查找图层：" + (layerName || item.name), false);
      try { refreshCacheInfo(); } catch (eCache) {}
    } catch (e) {
      toast("应用 LUT 失败：" + mapHostError(errMsg(e)), true);
    } finally {
      state.applyingKey = "";
      markBusy(item.key, false);
    }
  }

  /* ---------------- 右键菜单 / 重命名分组 / 删除 LUT / 缩略图大小 ---------------- */
  function hideLutCtx() {
    if (lutGroupCtxMenu) lutGroupCtxMenu.hidden = true;
    if (lutItemCtxMenu) lutItemCtxMenu.hidden = true;
    state.ctxGroup = "";
    state.ctxItem = null;
  }
  function placeLutCtxMenu(menu, x, y, fallbackW, fallbackH) {
    if (!menu) return;
    menu.hidden = false;
    var w = menu.offsetWidth || fallbackW || 168;
    var h = menu.offsetHeight || fallbackH || 40;
    var maxL = (window.innerWidth || 400) - w - 4;
    var maxT = (window.innerHeight || 600) - h - 4;
    var l = Math.max(4, Math.min(x, Math.max(4, maxL)));
    var t = Math.max(4, Math.min(y, Math.max(4, maxT)));
    menu.style.left = l + "px";
    menu.style.top = t + "px";
  }
  function showLutGroupCtx(groupId, x, y) {
    if (!lutGroupCtxMenu || !groupId || groupId === ALL_GROUP) return;
    state.ctxGroup = groupId;
    placeLutCtxMenu(lutGroupCtxMenu, x, y, 168, 40);
  }
  function showLutItemCtx(item, x, y) {
    if (!lutItemCtxMenu || !item) return;
    state.ctxItem = item;
    placeLutCtxMenu(lutItemCtxMenu, x, y, 168, 40);
  }

  function groupAbsPath(groupId) {
    var p = getPath();
    if (!p || !state.dir || !groupId) return "";
    var parts = String(groupId).split("/");
    var cur = state.dir;
    for (var i = 0; i < parts.length; i++) cur = p.join(cur, parts[i]);
    return cur;
  }
  function validateLutGroupName(name) {
    if (!name) return "分组名称不能为空";
    if (name.length > 120) return "分组名称太长";
    if (name === "." || name === "..") return "分组名称不能是 . 或 ..";
    if (name.charAt(0) === ".") return "分组名称不能以 . 开头（隐藏目录不会被扫描）";
    if (/[\\/:*?"<>|]/.test(name) || /[\u0000-\u001f]/.test(name)) return "分组名称不能包含 \\ / : * ? \" < > | 等字符";
    if (/[. ]$/.test(name)) return "分组名称不能以空格或点结尾";
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) return "这是 Windows 保留名称，请换一个";
    return "";
  }
  async function renameLutGroup(groupId) {
    if (!groupId || groupId === ALL_GROUP || state.renaming) return;
    if (!bridge || typeof bridge.askText !== "function") {
      toast("重命名需要重载面板后使用", true);
      return;
    }
    var segs = String(groupId).split("/");
    var oldLeaf = segs[segs.length - 1] || groupId;
    var parent = segs.slice(0, -1).join("/");
    var input;
    try {
      input = await bridge.askText("重命名 LUT 分组", oldLeaf);
    } catch (eAsk) {
      input = null;
    }
    if (input == null) return;
    var newName = String(input).replace(/^\s+|\s+$/g, "");
    if (!newName) { toast("分组名称不能为空", true); return; }
    if (newName === oldLeaf) return;
    var nameErr = validateLutGroupName(newName);
    if (nameErr) { toast(nameErr, true); return; }
    var newId = parent ? (parent + "/" + newName) : newName;
    if (newId === ALL_GROUP) { toast("这是保留分组名，请换一个", true); return; }
    var lowerNew = newId.toLowerCase();
    for (var i = 0; i < state.groups.length; i++) {
      var gid = state.groups[i].id;
      if (gid === ALL_GROUP || gid === groupId) continue;
      if (gid.toLowerCase() === lowerNew) { toast("已存在同名分组", true); return; }
    }
    var fs = getFs(), p = getPath();
    if (!fs || !p || !state.dir) { toast("面板文件组件未加载，请重载面板", true); return; }
    var oldAbs = groupAbsPath(groupId);
    var newSegs = parent ? parent.split("/").concat(newName) : [newName];
    var newAbs = state.dir;
    for (var ns = 0; ns < newSegs.length; ns++) newAbs = p.join(newAbs, newSegs[ns]);
    var sameIgnoringCase = normPathCmp(oldAbs) === normPathCmp(newAbs);
    if (!fs.existsSync(oldAbs)) {
      toast("原分组文件夹不存在，已重新扫描", true);
      loadLuts(false);
      return;
    }
    try {
      if (!fs.statSync(oldAbs).isDirectory()) throw new Error("原路径不是文件夹");
    } catch (eStOld) {
      toast("原分组文件夹无法访问：" + errMsg(eStOld), true);
      return;
    }
    if (!sameIgnoringCase && fs.existsSync(newAbs)) {
      toast("目标文件夹已存在：" + newName, true);
      return;
    }
    state.renaming = true;
    try {
      if (sameIgnoringCase) {
        if (oldAbs !== newAbs) {
          var tmpAbs = oldAbs + ".mumu-rename-" + Date.now();
          fs.renameSync(oldAbs, tmpAbs);
          try {
            fs.renameSync(tmpAbs, newAbs);
          } catch (eSecond) {
            try { fs.renameSync(tmpAbs, oldAbs); } catch (eBack) {}
            throw eSecond;
          }
        }
      } else {
        fs.renameSync(oldAbs, newAbs);
      }
      var oldPrefix = groupId + "/";
      var newPrefix = newId + "/";
      var remapId = function (id) {
        if (id === groupId) return newId;
        if (id.indexOf(oldPrefix) === 0) return newPrefix + id.slice(oldPrefix.length);
        return id;
      };
      // 以当前显示顺序为基准改名，保留该分组原来的位置（即使之前没有自定义顺序文件）
      var currentOrder = [];
      for (var gi = 0; gi < state.groups.length; gi++) {
        if (state.groups[gi].id !== ALL_GROUP) currentOrder.push(state.groups[gi].id);
      }
      var nextOrder = [];
      for (var oi = 0; oi < currentOrder.length; oi++) {
        var mapped = remapId(currentOrder[oi]);
        if (nextOrder.indexOf(mapped) < 0) nextOrder.push(mapped);
      }
      saveGroupOrder(nextOrder);
      if (state.group !== ALL_GROUP) {
        var mappedGroup = remapId(state.group);
        if (mappedGroup !== state.group) {
          state.group = mappedGroup;
          lsSet(LS_GROUP, mappedGroup);
        }
      }
      state.activeKey = "";
      loadLuts(false);
      toast("已重命名为「" + newName + "」，文件夹同步改名");
    } catch (eRename) {
      toast("重命名分组失败：" + errMsg(eRename), true);
    } finally {
      state.renaming = false;
    }
  }

  async function deleteLutItem(item) {
    if (!item || state.deleting) return;
    if (state.applyingKey === item.key) {
      toast("正在应用这个 LUT，请稍后再删除", true);
      return;
    }
    var fs = getFs(), p = getPath();
    if (!fs || !p) { toast("面板文件组件未加载，请重载面板", true); return; }
    var confirmMsg = "将从磁盘直接删除「" + item.fileName + "」" + (item.group ? "（分组：" + item.group + "）" : "") + "，删除后不可恢复。";
    var ok = false;
    if (bridge && typeof bridge.askConfirm === "function") {
      try { ok = await bridge.askConfirm("删除 LUT", confirmMsg); } catch (eAsk) { ok = false; }
    } else if (typeof window.confirm === "function") {
      try { ok = window.confirm(confirmMsg); } catch (eConf) { ok = false; }
    }
    if (!ok) return;
    state.deleting = true;
    try {
      var existed = fs.existsSync(item.path);
      if (existed) fs.unlinkSync(item.path);
      try {
        var icc = profileCachePathFor(item);
        if (icc && fs.existsSync(icc)) fs.unlinkSync(icc);
      } catch (eIcc) {}
      var next = [];
      for (var i = 0; i < state.items.length; i++) {
        if (state.items[i].key !== item.key) next.push(state.items[i]);
      }
      state.items = next;
      delete state.itemByKey[item.key];
      delete state.previews[item.key];
      if (state.activeKey === item.key) state.activeKey = "";
      rebuildGroups();
      if (!groupExists(state.group)) {
        state.group = ALL_GROUP;
        lsSet(LS_GROUP, ALL_GROUP);
      }
      renderGroupUI();
      renderGrid();
      refreshCacheInfo();
      toast(existed ? ("已删除 LUT：" + item.fileName) : ("文件已不存在，已从列表移除：" + item.fileName));
    } catch (eDel) {
      toast("删除 LUT 失败：" + errMsg(eDel), true);
    } finally {
      state.deleting = false;
    }
  }

  function applyLutCardSize(persist) {
    var sz = parseInt(state.cardSize, 10);
    if (!(sz >= SIZE_MIN && sz <= SIZE_MAX)) sz = SIZE_DEFAULT;
    state.cardSize = sz;
    if (lutSizeRange) lutSizeRange.value = String(sz);
    if (lutSizeVal) lutSizeVal.textContent = sz + " px";
    if (lutGrid) lutGrid.style.setProperty("--lut-card-min", sz + "px");
    if (persist) lsSet(LS_SIZE, String(sz));
  }

  /* ---------------- 设置弹窗 ---------------- */
  function openLutSettings() {
    if (lutSetDir) lutSetDir.value = state.dir || "";
    refreshCacheInfo();
    updateReferenceUI();
    if (lutSetMask) lutSetMask.hidden = false;
  }
  function closeLutSettings() {
    if (lutSetMask) lutSetMask.hidden = true;
  }
  function persistLutDirInput() {
    if (!lutSetDir) return false;
    var raw = String(lutSetDir.value || "").replace(/^\s+|\s+$/g, "");
    if (samePath(raw, state.dir) && raw) {
      lutSetDir.value = state.dir;
      return false;
    }
    if (!raw) {
      state.dir = "";
      setSettingValue("lutDir", "");
      state.activeKey = "";
      state.groupOrder = [];
      loadLuts(false);
      refreshCacheInfo();
      return true;
    }
    var fs = getFs(), p = getPath();
    try {
      if (!fs || !p) throw new Error("面板文件组件未加载");
      if (!fs.existsSync(raw)) throw new Error("目录不存在");
      if (!fs.statSync(raw).isDirectory()) throw new Error("这不是文件夹");
      var norm = p.resolve(raw);
      if (samePath(norm, state.dir)) {
        lutSetDir.value = state.dir;
        return false;
      }
      state.dir = norm;
      state.activeKey = "";
      setSettingValue("lutDir", norm);
      lutSetDir.value = norm;
      state.groupOrder = [];
      loadGroupOrder();
      migrateLegacyLutCache();
      loadLuts(false);
      refreshCacheInfo();
      return true;
    } catch (e) {
      toast("LUT 目录无效：" + errMsg(e), true);
      lutSetDir.value = state.dir || "";
      return false;
    }
  }
  async function clearLutCache() {
    var fs = getFs(), p = getPath(), dir = lutCacheRootDir();
    if (!fs || !p || !dir) {
      toast("缓存目录不可用（请先设置 LUT 目录）", true);
      return;
    }
    if (bridge && bridge.askConfirm) {
      var ok = false;
      try { ok = await bridge.askConfirm("清理 LUT 缓存", "将删除 LUT 目录内隐藏的 .mumu-lut-cache 缓存文件夹（转换缓存和当前图片预览副本），不会修改或删除原始 .cube 文件。"); } catch (eAsk) { ok = false; }
      if (!ok) return;
    }
    try {
      removePathRecursive(fs, p, dir);
      refreshCacheInfo();
      toast("已清理 LUT 缓存");
    } catch (eClear) {
      toast("清理 LUT 缓存失败：" + errMsg(eClear), true);
    }
  }

  /* ---------------- 模式切换 ---------------- */
  function setVisible(on) {
    state.visible = !!on;
    lutView.hidden = !state.visible;
    if (!state.visible) {
      disconnectObserver();
      if (lutGroupMenu) lutGroupMenu.hidden = true;
      hideLutCtx();
      clearGroupDragUI();
      return;
    }
    if (state.viewMode === "preview") ensureReferenceForVisible(false);
    if (!state.loaded && !state.loading) {
      loadLuts(false);
    } else if (state.loaded) {
      // 切回 LUT 库时保留已有卡片；预览模式重新观察未生成预览的可见卡片
      if (lutGrid && !lutGrid.children.length) renderGrid();
      else if (state.viewMode === "preview") observeCards();
    }
  }

  /* ---------------- 事件绑定 ---------------- */
  function bindEvents() {
    if (lutGroupTrigger) {
      lutGroupTrigger.addEventListener("click", function () {
        hideLutCtx();
        if (lutGroupMenu) lutGroupMenu.hidden = !lutGroupMenu.hidden;
      });
    }
    document.addEventListener("click", function (e) {
      var t = e.target;
      if (lutGroupDropdown && lutGroupMenu && !lutGroupMenu.hidden) {
        if (!lutGroupDropdown.contains(t)) lutGroupMenu.hidden = true;
      }
      if (lutGroupCtxMenu && !lutGroupCtxMenu.hidden) {
        if (!(t && lutGroupCtxMenu.contains && lutGroupCtxMenu.contains(t))) {
          lutGroupCtxMenu.hidden = true;
          state.ctxGroup = "";
        }
      }
      if (lutItemCtxMenu && !lutItemCtxMenu.hidden) {
        if (!(t && lutItemCtxMenu.contains && lutItemCtxMenu.contains(t))) {
          lutItemCtxMenu.hidden = true;
          state.ctxItem = null;
        }
      }
    });
    if (searchInput) {
      searchInput.addEventListener("input", function () {
        state.query = String(searchInput.value || "");
        renderGrid();
      });
    }
    if (refreshBtn) {
      refreshBtn.addEventListener("click", function () {
        loadLuts(true);
        if (state.previewMode !== "default" && state.viewMode === "preview") captureCurrentReference(false, false);
      });
    }
    if (lutViewToggles) {
      lutViewToggles.addEventListener("click", function (e) {
        var btn = e.target && e.target.closest ? e.target.closest(".sort-key") : null;
        if (!btn) return;
        var v = btn.getAttribute("data-lut-view");
        if (v !== "preview" && v !== "name") return;
        setViewMode(v, true);
      });
    }
    if (lutRefBtn) {
      lutRefBtn.addEventListener("click", function () {
        setPreviewMode("auto", true);
      });
    }
    if (lutPreviewCurrentBtn) {
      lutPreviewCurrentBtn.addEventListener("click", function () {
        setPreviewMode("auto", true);
      });
    }
    if (lutPreviewDefaultBtn) {
      lutPreviewDefaultBtn.addEventListener("click", function () {
        setPreviewMode("default", false);
      });
    }
    if (lutSettingsBtn) lutSettingsBtn.addEventListener("click", openLutSettings);
    if (lutSetMask) {
      lutSetMask.addEventListener("mousedown", function (e) {
        if (e.target === lutSetMask) closeLutSettings();
      });
    }
    if (lutSetDir) {
      lutSetDir.addEventListener("change", function () { persistLutDirInput(); });
      lutSetDir.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { e.preventDefault(); persistLutDirInput(); }
      });
    }
    if (lutSetBrowse) {
      lutSetBrowse.addEventListener("click", async function () {
        if (!bridge || !bridge.evalScript) {
          toast("面板桥接未就绪，请重载面板", true);
          return;
        }
        try {
          if (bridge.ensureHost) { try { await bridge.ensureHost(); } catch (eHostPick) {} }
          var cur = String((lutSetDir && lutSetDir.value) || state.dir || "").replace(/^\s+|\s+$/g, "");
          var res = await bridge.evalScript("PSL_PickLutFolder('" + escJs(cur) + "')", 120000);
          var picked = bridge.payload ? bridge.payload(res) : res;
          if (!picked) return;
          if (picked === "CANCEL") return;
          if (picked.indexOf("OK:") === 0) picked = picked.slice(3);
          if (lutSetDir) lutSetDir.value = picked;
          persistLutDirInput();
        } catch (ePick) {
          var pickMsg = errMsg(ePick);
          if (pickMsg === "CANCEL" || pickMsg === "ERR:CANCEL") return;
          toast("选择 LUT 目录失败：" + pickMsg, true);
        }
      });
    }
    if (lutSetOpen) {
      lutSetOpen.addEventListener("click", function () {
        persistLutDirInput();
        try {
          var fs = getFs(), dir = state.dir;
          if (!fs || !dir || !fs.existsSync(dir)) throw new Error("LUT 目录不存在或无法访问");
          if (bridge.openFolder) bridge.openFolder(dir);
          else if (bridge.revealFile) bridge.revealFile(dir);
        } catch (eOpen) {
          toast("打开 LUT 目录失败：" + errMsg(eOpen), true);
        }
      });
    }
    if (lutCacheClearBtn) {
      lutCacheClearBtn.addEventListener("click", function () { clearLutCache(); });
    }
    if (lutSizeRange) {
      lutSizeRange.addEventListener("input", function () {
        var v = parseInt(lutSizeRange.value, 10);
        if (!(v >= SIZE_MIN && v <= SIZE_MAX)) v = SIZE_DEFAULT;
        state.cardSize = v;
        applyLutCardSize(true);
      });
    }
    function onLutGroupContextMenu(e) {
      var row = e.target && e.target.closest ? e.target.closest(".lut-group-item") : null;
      if (!row) return;
      var g = row.getAttribute("data-group");
      if (!g) return;
      if (e.preventDefault) e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
      hideLutCtx();
      if (lutGroupMenu) lutGroupMenu.hidden = true;
      if (g === ALL_GROUP) return;
      showLutGroupCtx(g, e.clientX || 0, e.clientY || 0);
    }
    if (lutSideList) lutSideList.addEventListener("contextmenu", onLutGroupContextMenu);
    if (lutGroupMenu) lutGroupMenu.addEventListener("contextmenu", onLutGroupContextMenu);
    if (lutGrid) {
      lutGrid.addEventListener("contextmenu", function (e) {
        var card = e.target && e.target.closest ? e.target.closest(".lut-card") : null;
        if (!card) return;
        var it = card.__lutItem;
        if (!it) return;
        if (e.preventDefault) e.preventDefault();
        if (e.stopPropagation) e.stopPropagation();
        hideLutCtx();
        if (lutGroupMenu) lutGroupMenu.hidden = true;
        showLutItemCtx(it, e.clientX || 0, e.clientY || 0);
      });
    }
    if (lutGroupCtxMenu) {
      lutGroupCtxMenu.addEventListener("contextmenu", function (e) {
        if (e.preventDefault) e.preventDefault();
        if (e.stopPropagation) e.stopPropagation();
      });
      lutGroupCtxMenu.addEventListener("click", function (e) {
        var row = e.target && e.target.closest ? e.target.closest(".ctx-item[data-lut-group-act]") : null;
        if (!row) return;
        var act = row.getAttribute("data-lut-group-act");
        var gid = state.ctxGroup;
        hideLutCtx();
        if (!gid) return;
        if (act === "rename") renameLutGroup(gid);
      });
    }
    if (lutItemCtxMenu) {
      lutItemCtxMenu.addEventListener("contextmenu", function (e) {
        if (e.preventDefault) e.preventDefault();
        if (e.stopPropagation) e.stopPropagation();
      });
      lutItemCtxMenu.addEventListener("click", function (e) {
        var row = e.target && e.target.closest ? e.target.closest(".ctx-item[data-lut-item-act]") : null;
        if (!row) return;
        var act = row.getAttribute("data-lut-item-act");
        var it = state.ctxItem;
        hideLutCtx();
        if (!it) return;
        if (act === "delete") deleteLutItem(it);
      });
    }
    document.addEventListener("contextmenu", function (e) {
      var t = e.target;
      if (t && t.closest && (
        t.closest("#lutGroupCtxMenu") || t.closest("#lutItemCtxMenu") ||
        t.closest(".lut-group-item") || t.closest(".lut-card")
      )) return;
      hideLutCtx();
    });
    window.addEventListener("resize", function () {
      hideLutCtx();
      clearGroupDragUI();
    });
    document.addEventListener("keydown", function (e) {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        hideLutCtx();
        if (lutSetMask && !lutSetMask.hidden) closeLutSettings();
        if (lutGroupMenu && !lutGroupMenu.hidden) lutGroupMenu.hidden = true;
      }
    });
  }

  /* ---------------- 初始化 ---------------- */
  if (lutSetMask) lutSetMask.hidden = true;
  if (lutGroupMenu) lutGroupMenu.hidden = true;
  hideLutCtx();
  state.dir = resolveInitialDir();
  state.group = lsGet(LS_GROUP) || ALL_GROUP;
  state.previewMode = getSettingValue("lutPreviewMode", "auto") === "default" ? "default" : "auto";
  if (state.dir) {
    loadGroupOrder();
    migrateLegacyLutCache();
  }
  var savedLutSize = parseInt(lsGet(LS_SIZE), 10);
  state.cardSize = (savedLutSize >= SIZE_MIN && savedLutSize <= SIZE_MAX) ? savedLutSize : SIZE_DEFAULT;
  state.viewMode = normalizeViewMode(lsGet(LS_VIEW));
  applyLutCardSize(false);
  if (lutSetDir) lutSetDir.value = state.dir || "";
  bindEvents();
  refreshCacheInfo();
  applyViewModeUI();
  state.initialized = true;

  window.MumuLutLibrary = {
    setVisible: setVisible,
    reload: function () { loadLuts(true); }
  };
  if (window.__MUMU_LUT_TEST__) {
    window.__mumuLutTest = {
      parseCubeText: parseCubeText,
      buildPsProfile: buildPsProfile,
      makeLutPreview: makeLutPreview,
      scanLutDir: scanLutDir,
      ensureProfileFile: ensureProfileFile,
      profileCachePathFor: profileCachePathFor,
      getReferenceData: getReferenceData,
      makeSyntheticReference: makeSyntheticReference,
      extractRefFromImage: extractRefFromImage,
      applyReferenceData: applyReferenceData,
      applyDefaultReference: applyDefaultReference,
      ensureDefaultPortrait: ensureDefaultPortrait,
      captureCurrentReference: captureCurrentReference,
      setPreviewMode: setPreviewMode,
      ensureReferenceForVisible: ensureReferenceForVisible,
      updateReferenceUI: updateReferenceUI,
      resetPreviewsForNewReference: resetPreviewsForNewReference,
      state: state,
      loadLuts: loadLuts,
      filteredItems: filteredItems,
      setGroup: setGroup,
      renderGrid: renderGrid,
      applyLut: applyLut,
      loadGroupOrder: loadGroupOrder,
      saveGroupOrder: saveGroupOrder,
      reorderLutGroup: reorderLutGroup,
      renameLutGroup: renameLutGroup,
      deleteLutItem: deleteLutItem,
      applyLutCardSize: applyLutCardSize,
      setViewMode: setViewMode,
      applyViewModeUI: applyViewModeUI,
      lutCacheRootDir: lutCacheRootDir,
      lutCacheDir: lutCacheDir,
      lutRefDir: lutRefDir,
      migrateLegacyLutCache: migrateLegacyLutCache,
      clearLutCache: clearLutCache
    };
  }
})();