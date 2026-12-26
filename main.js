/* ============================================================
   MuMu助手 — CEP 版 main.js
   通过 window.__adobe_cep__.evalScript() 调用 JSX/hostscript.jsx 读写 PS 图层
   无 CEP 环境时降级为浏览器演示模式 (mock)
   界面风格：Photoshop 2025 原生暗色面板（无明暗切换）
   ============================================================ */
(function () {
  "use strict";

  /* ---------- 顶层错误兜底（必须放在最前） ----------
     面板脚本只要在模块初始化阶段抛一次错，后面所有代码（包括 init、
     隐藏"正在扫描素材库"覆盖层的定时器）都不会执行，用户看到的就是
     永久转圈、整个面板报废。这里先挂监听，任何未捕获错误都：
       1) 把覆盖层收掉，至少让界面可点（提示去重开面板）
       2) 在控制台留下完整堆栈，便于定位
     注意：这段自身不能依赖后面才定义的任何变量。 */
  window.addEventListener("error", function (ev) {
    try {
      var msg = ev && ev.message ? ev.message : "未知脚本错误";
      // Chromium 的 ResizeObserver loop 提示是浏览器自身告警，不代表脚本损坏；
      // 不能据此弹「脚本异常」吓人，也不该遮住初始化遮罩。
      if (/ResizeObserver loop/i.test(msg)) return;
      var ov = document.getElementById("initLoading");
      if (ov) ov.hidden = true;
      console.error("[MuMu助手] 启动脚本异常：", msg, ev && ev.filename, ev && ev.lineno);
      if (typeof window.__mumuFatalToast === "function") window.__mumuFatalToast(msg);
    } catch (e) { /* 兜底里再出错就只能放弃 */ }
  });

  /* ---------- 环境探测 ---------- */
  const cep = window.__adobe_cep__ || null;
  const isCEP = !!cep;
  const MOCK = !isCEP;

  const STORE_KEY = "ps_layer_library_v1";
  const SET_KEY = "ps_layer_library_settings_v1";
  const SCAN_INDEX_KEY = "ps_layer_library_scan_index_v1";   // path→fp，跨会话用于增量扫描
  const DEFAULT_CAT_NAME = "未分类";   // 默认分类名恒定，不允许被改
  const TRASH_DIR = "_回收站";         // 素材根目录下的保留文件夹（须与 hostscript 的 _PSL_TRASH 一致）
  const TRASH_VIEW = "__trash__";      // filterCat 取该值时进入回收站视图

  /* ---------- Node 文件系统通道（32.3.0 起） ----------
     背景：素材扫描/存在性校验过去全部走 cep.evalScript → ExtendScript，
     由 Photoshop 主线程逐文件 getFiles()/stat，2669 个文件要 45 轮往返、
     3~5 秒，期间 PS 做图会卡。CEP 面板自带 Node（manifest 已开
     --enable-nodejs），这里直接把文件枚举搬到面板进程：
       · 一次 readdir 拿全库，2669 文件实测 30~60ms
       · PS 完全不参与扫描，做图不被打断
     拿不到 require（老 CEP / node 未启用）时 NODEIO 为 null，
     所有调用点自动回退到原来的 PS 桥接链路，功能不缺。            */
  let NODEIO = null;
  try {
    const _fs = require("fs");
    const _path = require("path");
    let _cp = null, _zlib = null;
    try { _cp = require("child_process"); } catch (eCp) { _cp = null; }
    try { _zlib = require("zlib"); } catch (eZl) { _zlib = null; }
    // 冒烟测试：确保不是空的 require 壳（部分环境 require 存在但不可用）
    if (_fs && typeof _fs.readdirSync === "function" && _path && typeof _path.join === "function") {
      NODEIO = { fs: _fs, path: _path, cp: _cp, zlib: _zlib };
    }
  } catch (e) {
    NODEIO = null;
  }
  // 素材扩展名（须与 hostscript 的 _pslIsAssetName 保持一致）
  const ASSET_EXT = [".psd", ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".tif", ".tiff", ".webp"];
  // PSD 与配套缩略图的时间戳命名允许 1~2ms 偏差（历史保存 PSD/PNG 分别取时间）；
  // 仅接受邻近时间戳，避免以前“同前缀任意一张”把别的素材缩略图错配过来
  const THUMB_PAIR_TOLERANCE_MS = 1000;
  function isAssetName(low) {
    if (low.charAt(0) === ".") return false;
    for (let i = 0; i < ASSET_EXT.length; i++) {
      const e = ASSET_EXT[i];
      if (low.lastIndexOf(e) === low.length - e.length) return true;
    }
    return false;
  }

  /* ---------- 状态 ---------- */
  let state = { categories: [], items: [], trash: [] };
  let settings = { assetDir: "", clickMode: "single", cardSize: 120, theme: "midgray", sortKey: "manual", sortDir: "desc", lastFilter: "", remotePath: "", brushSaveDir: "", brushSharedPath: "", lutDir: "", globalSearch: false, trashDays: 0, brushEnabled: true, lutEnabled: true };
  // 磁盘扫描索引：{ "C:/.../foo.psd": "1735000000000:12345", ... }  用于增量扫描
  // 只存指纹（mtime+size），不存其它元数据，体积很小（~50 字节/素材）
  let scanIndex = {};
  // 已扫过的分类 id（内存，不持久化；切分类时按需扫）
  // allScanned 标记"全量增量扫描已完成"，完成后所有分类都会进 scannedCats
  const scannedCats = new Set();
  let allScanned = false;

  // 磁盘上已不存在的素材 id（不持久化，每次打开/切换文件夹时重新校验）
  const missingIds = new Set();
  let _verifyToken = 0;   // 防止快速切换文件夹时旧校验结果覆盖新视图

  let filterCat = "";   // 空字符串 = 欢迎界面（首次打开或上次分类丢失）
  let searchTerm = "";
  let dragItemId = null, dragHandled = false, suppressClick = false;
  let ctxItemId = null;
  let hostReady = false;   // hostscript.jsx 是否已成功加载
  let dragDepth = 0;       // 外部文件拖拽的进出计数

  /* ============================================================
     存储层（索引存 localStorage；PNG 存 settings.assetDir）
     ============================================================ */
  function loadState() {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      try { state = JSON.parse(raw); } catch (e) { state = seedDefault(); }
      if (!state || !state.categories) state = seedDefault();
    } else {
      state = MOCK ? seedMock() : seedDefault();
    }
    migrateState();
  }
  // ⚠ 曾经是空 catch：localStorage 配额（约 5MB）写满后，所有增删改全部静默丢失，
  //    用户完全无感知。按 399KB/1200 条推算，1.5 万条素材就会撞线，
  //    因此改为：① 失败先打日志 ② 按精简字段重试一次 ③ 仍失败必须弹提示
  let _stateSaveFail = 0;
  let _quotaWarned = false;
  function _slimItem(it) {
    const o = {};
    const keep = ["id", "name", "file", "thumb", "kind", "starred", "createdAt", "order",
                  "deletedAt", "fromCatId", "fromCatName", "categoryId"];
    for (let i = 0; i < keep.length; i++) {
      const k = keep[i];
      if (it[k] !== undefined && it[k] !== null && it[k] !== "") o[k] = it[k];
    }
    return o;                      // size 丢弃：下次扫描会自动补回
  }
  function saveState() {
    let json;
    try { json = JSON.stringify(state); }
    catch (e) { console.error("[MuMu助手] 状态序列化失败:", e); return; }
    try {
      localStorage.setItem(STORE_KEY, json);
      _stateSaveFail = 0;
      return;
    } catch (e) {
      _stateSaveFail++;
      console.error("[MuMu助手] 本地缓存写入失败（第 " + _stateSaveFail + " 次，" +
                    Math.round(json.length / 1024) + "KB）:", e);
    }
    // 配额超限：丢掉可再生的字段重试一次
    try {
      const slim = {
        categories: state.categories,
        items: state.items.map(_slimItem),
        trash: state.trash.map(_slimItem)
      };
      localStorage.setItem(STORE_KEY, JSON.stringify(slim));
      _stateSaveFail = 0;
      console.warn("[MuMu助手] 缓存已满，已按精简字段保存（kind/size 下次扫描自动补回）");
      if (!_quotaWarned) {
        _quotaWarned = true;
        toast("素材太多，本地缓存写满：已自动精简保存。建议清空回收站，或把素材库拆成两个", true);
      }
      return;
    } catch (e2) {
      console.error("[MuMu助手] 精简保存仍失败:", e2);
      if (!_quotaWarned) {
        _quotaWarned = true;
        toast("本地缓存写不进去（素材库过大）：本次改动只在内存里，重启面板会丢。请拆分素材库", true);
      }
    }
  }

  // 分类文件夹名安全化（须与 hostscript.jsx 的 _pslSafeDir 保持一致）
  function safeDirName(n) {
    let s = String(n == null ? "" : n)
      .replace(/[\\/:*?"<>|]/g, "_")
      .replace(/^\s+/, "").replace(/\s+$/, "")
      .replace(/[.\s]+$/, "");
    if (!s) s = "未命名";
    return s.slice(0, 60);
  }

  // 老数据修正：
  //  1) 默认分类曾被允许改名（比如被改成 "111"），一律强制改回"未分类"
  //  2) 给每个分类补上对应的磁盘文件夹名，并保证互不重名
  function migrateState() {
    // ⚠ dirty 追踪：以前这里无条件 saveState()，等于每次打开面板都全量序列化写盘一次
    //    （1200 条约 400KB），而绝大多数打开其实什么都没变
    let dirty = false;
    if (!state.categories || !state.categories.length) {
      state.categories = seedDefault().categories;
      dirty = true;
    }
    if (!state.items) { state.items = []; dirty = true; }
    if (!state.trash) { state.trash = []; dirty = true; }   // 老数据没有回收站字段
    let def = state.categories.find((c) => c.id === "uncat" || c.def === true);
    if (!def) {
      def = { id: "uncat", name: DEFAULT_CAT_NAME, color: "#9aa3bd", def: true };
      state.categories.unshift(def);
      dirty = true;
    }
    if (def.id !== "uncat" || def.def !== true || def.name !== DEFAULT_CAT_NAME || def.dir !== DEFAULT_CAT_NAME) dirty = true;
    def.id = "uncat";
    def.def = true;
    def.name = DEFAULT_CAT_NAME;
    def.dir = DEFAULT_CAT_NAME;

    // 默认分类固定排在最前
    if (state.categories[0] !== def) dirty = true;
    state.categories = [def].concat(state.categories.filter((c) => c !== def));

    const used = {};
    used[TRASH_DIR.toLowerCase()] = true;   // 回收站是保留文件夹名，分类不得占用
    state.categories.forEach((c) => {
      let base = c.dir ? safeDirName(c.dir) : safeDirName(c.name);
      let d = base, n = 2;
      while (used[d.toLowerCase()]) { d = base + "_" + n; n++; }
      if (c.dir !== d) dirty = true;
      c.dir = d;
      used[d.toLowerCase()] = true;
    });

    // ⚠ 去重：同一目录名只允许一个分类对象（重复是"面板里分类/素材两份"的根因：
    //    旧状态里同名分类的 dir 曾被加 _2 后缀 → 与磁盘文件夹失配 → 反向同步又建一个）。
    //    保留先出现（通常持有素材）的，重复者的素材/回收站记录全部归并过去
    const byDir = {};
    const mergedIds = {};                  // 被合并掉的 id → 保留者 id
    state.categories = state.categories.filter((c) => {
      const k = String(c.dir || "").toLowerCase();
      if (!byDir[k]) { byDir[k] = c; return true; }
      mergedIds[c.id] = byDir[k].id;
      dirty = true;
      console.warn("[MuMu助手] 合并重复分类「" + c.name + "」→「" + byDir[k].name + "」");
      return false;
    });
    if (Object.keys(mergedIds).length) {
      state.items.forEach((it) => { if (mergedIds[it.categoryId]) it.categoryId = mergedIds[it.categoryId]; });
      state.trash.forEach((it) => { if (mergedIds[it.fromCatId]) it.fromCatId = mergedIds[it.fromCatId]; });
      if (mergedIds[filterCat]) filterCat = mergedIds[filterCat];
      if (mergedIds[settings.lastFilter]) settings.lastFilter = mergedIds[settings.lastFilter];
    }

    // ⚠ 条目去重：id（=文件路径）相同只保留一条。历史状态里可能存过同一路径两条记录，
    //    增量同步的 upsert 只会更新其中一条，另一条永远留着 → "两份同样素材"直接根因
    /* ⚠ 路径统一为正斜杠（与 hostscript 的 _pslNorm 完全一致）
       历史数据里混进过反斜杠路径（D:\素材\...），后果是：
         · 与扫描产出的 D:/素材/... 对不上 → 每条都被判成"旧删新增" →
           手动排序 order 丢失、每次打开整库重排
         · scanIndex 的指纹 key 也对不上 → 每次打开都把所有 meta.json 重读一遍
       这里一次性修平，改动会写回缓存。 */
    const fixPathKeys = (obj) => {
      const keys = ["id", "file", "thumb"];
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = obj[k];
        if (typeof v === "string" && v.indexOf("\\") >= 0) {
          obj[k] = v.replace(/\\/g, "/").replace(/\/+$/, "");
          dirty = true;
        }
      }
    };
    state.items.forEach(fixPathKeys);
    state.trash.forEach(fixPathKeys);

    // 错配缩略图修复：旧扫描在找不到精确时间戳时会退回“同前缀任意一张”，
    // 把别的 PSD 的缩略图写进了 item.thumb。加载时清掉这类明显错配的引用，
    // 首帧渲染/进入分类时会按 PSD 自身内嵌预览重新生成正确的配套缩略图。
    const dropStalePsdThumb = (it) => {
      if (!it || !it.thumb || !/\.psd$/i.test(String(it.file || ""))) return;
      if (isNetPath(String(it.file || ""))) return;
      if (psdThumbIsPlausible(it.file, it.thumb)) return;
      console.warn("[MuMu助手] 清理错配缩略图引用:", it.file, "→", it.thumb);
      delete it.thumb;
      delete it._thumb;
      dirty = true;
    };
    state.items.forEach(dropStalePsdThumb);
    state.trash.forEach(dropStalePsdThumb);

    const seenItem = {};
    const _n0 = state.items.length, _t0 = state.trash.length;
    state.items = state.items.filter((it) => {
      const k = String(it.id || "");
      if (seenItem[k]) return false;
      seenItem[k] = 1;
      return true;
    });
    const seenTrash = {};
    state.trash = state.trash.filter((it) => {
      const k = String(it.id || "");
      if (seenTrash[k]) return false;
      seenTrash[k] = 1;
      return true;
    });
    if (state.items.length !== _n0 || state.trash.length !== _t0) dirty = true;

    // ⚠ 假条目清理：历史扫描曾把 psd 的配套缩略图当素材入库（每个素材显示两份）。
    //    磁盘真实命名规律（与宿主侧 _pslIsThumbOfPsd 一致）：
    //      规则 A：X_t.png ↔ X.psd（老命名）
    //      规则 B：X_t_<时间戳>.png ↔ X_<任意时间戳>.psd（新命名，_t 在时间戳前面）
    //    加载即清，不等同步，旧缓存里的假卡片立刻消失
    const psdStems = {};
    for (const it of state.items) {
      const p = String(it.file || "").replace(/\\/g, "/");
      if (/\.psd$/i.test(p)) {
        const dir = p.slice(0, p.lastIndexOf("/") + 1).toLowerCase();
        const stem = p.slice(p.lastIndexOf("/") + 1).replace(/\.psd$/i, "").toLowerCase();
        psdStems[dir + stem] = 1;
      }
    }
    const isFakeThumb = (it) => {
      const p = String(it.file || "").replace(/\\/g, "/");
      if (!/\.png$/i.test(p)) return false;
      const name = p.slice(p.lastIndexOf("/") + 1);
      const stemFull = name.replace(/\.png$/i, "");
      const dir = p.slice(0, p.lastIndexOf("/") + 1).toLowerCase();
      // 规则 A：X_t.png → 存在 X.psd 即假条目
      if (/_t$/i.test(stemFull) && psdStems[dir + stemFull.substring(0, stemFull.length - 2).toLowerCase()]) return true;
      // 规则 B：X_t_<数字>.png → 存在 X_<数字>.psd 即假条目
      const m = /^(.+)_t_(\d+)$/i.exec(stemFull);
      if (m) {
        const pre = (dir + m[1] + "_").toLowerCase();
        for (const k in psdStems) {
          if (k.length > pre.length && k.indexOf(pre) === 0 && /^\d+$/.test(k.substring(pre.length))) return true;
        }
      }
      return false;
    };
    const _n1 = state.items.length, _t1 = state.trash.length;
    state.items = state.items.filter((it) => !isFakeThumb(it));
    state.trash = state.trash.filter((it) => !isFakeThumb(it));
    if (state.items.length !== _n1 || state.trash.length !== _t1) dirty = true;

    // 手动排序 order 补充：旧数据没有 → 用创建时间兜底，顺序不乱（仅本地状态字段）
    state.items.forEach((it) => { if (!it.order) { it.order = it.createdAt || Date.now(); dirty = true; } });
    state.trash.forEach((t) => { if (!t.order) { t.order = t.createdAt || Date.now(); dirty = true; } });

    // 只在真的改过东西时写盘：打开面板不再无条件付 400KB 序列化 + 写盘
    if (dirty) saveState();
  }

  /* ---------- 分类 ↔ 文件夹 路径工具 ---------- */
  function assetRoot() {
    return String(settings.assetDir || "").replace(/\\/g, "/").replace(/\/+$/, "");
  }
  // 网络路径（UNC / smb / 已挂载的网络盘卷）判断：
  // 这类路径上任何一次 stat 都可能几百毫秒起，绝不能同步阻塞面板线程
  function isNetPath(p) {
    const s = String(p == null ? "" : p).replace(/\\/g, "/");
    if (!s) return false;
    if (s.indexOf("//") === 0) return true;                 // \\服务器\共享
    if (/^smb:/i.test(s)) return true;
    if (/^\/(Volumes|net|Network)\//i.test(s)) return true; // Mac 挂载点
    return false;
  }
  function catOf(catId) {
    return state.categories.find((c) => c.id === catId) ||
           state.categories.find(isDefaultCat) || null;
  }
  function catDirOf(catId) {
    const c = catOf(catId);
    return c ? (c.dir || safeDirName(c.name)) : DEFAULT_CAT_NAME;
  }
  // 分类对应的磁盘目录；root 可选（不传则用当前 assetRoot，传则用新根目录）
  function catPath(catId, root) {
    const base = root === undefined ? assetRoot() : String(root).replace(/\\/g, "/").replace(/\/+$/, "");
    return base + "/" + catDirOf(catId);
  }
  // 回收站目录
  function trashPath(root) {
    const base = root === undefined ? assetRoot() : String(root).replace(/\\/g, "/").replace(/\/+$/, "");
    return base + "/" + TRASH_DIR;
  }
  // 分类文件夹改名后，批量改写素材路径前缀
  function repath(p, from, to) {
    const s = String(p || "").replace(/\\/g, "/");
    return s.toLowerCase().indexOf(from.toLowerCase() + "/") === 0 ? to + s.slice(from.length) : p;
  }

  /* ---------- 设置持久化（双保险，32.3.18） ----------
     以前设置只存在 localStorage → 实际落在 CEP 的临时缓存目录
     （Windows：C:\Users\<用户>\AppData\Local\Temp\cep_cache\PHXS_<PS版本>_...\Local Storage\leveldb）。
     清临时文件/系统清理、PS 升级（目录名带 PS 版本）、重装 PS 都会让它消失，
     素材库地址 / 远程路径就“莫名其妙丢了”。
     现在额外写一份稳定 JSON 文件（与 PS 版本、插件目录、Temp 都无关）：
       Windows：%APPDATA%\MuMuHelper\settings.json
       Mac：    ~/Library/Application Support/MuMuHelper/settings.json
     启动时文件优先于 localStorage；首次升级自动把 localStorage 里的旧设置迁移过去。 */
  const CFG_DIR_NAME = "MuMuHelper";
  function settingsFilePath() {
    try {
      if (!NODEIO || !NODEIO.fs || !NODEIO.path) return "";
      const p = NODEIO.path;
      const ua = (typeof navigator !== "undefined" && (navigator.platform || navigator.userAgent)) || "";
      let base = "";
      if (/mac|iphone|ipad/i.test(ua)) {
        const home = (typeof process !== "undefined" && process.env && process.env.HOME) || "";
        if (!home) return "";
        base = p.join(home, "Library", "Application Support");
      } else {
        let appdata = (typeof process !== "undefined" && process.env && process.env.APPDATA) || "";
        if (!appdata) {
          const prof = (typeof process !== "undefined" && process.env && process.env.USERPROFILE) || "";
          if (!prof) return "";
          appdata = p.join(prof, "AppData", "Roaming");
        }
        base = appdata;
      }
      return p.join(base, CFG_DIR_NAME, "settings.json");
    } catch (e) { return ""; }
  }
  function readSettingsFile() {
    try {
      const fp = settingsFilePath();
      if (!fp) return null;
      const fs = NODEIO.fs;
      if (!fs.existsSync(fp)) return null;
      const obj = JSON.parse(fs.readFileSync(fp, "utf8"));
      return obj && typeof obj === "object" ? obj : null;
    } catch (e) {
      console.warn("[MuMu助手] 读取设置文件失败:", e && e.message);
      return null;
    }
  }
  function writeSettingsFile() {
    try {
      const fp = settingsFilePath();
      if (!fp) return false;
      const fs = NODEIO.fs, p = NODEIO.path;
      const dir = p.dirname(fp);
      try { if (!fs.existsSync(dir)) fs.mkdirSync(dir); } catch (e0) {}
      const txt = JSON.stringify({ version: 1, updatedAt: Date.now(), settings: settings }, null, 2);
      const tmp = fp + ".tmp";
      try {
        fs.writeFileSync(tmp, txt, "utf8");
        fs.renameSync(tmp, fp);                 // 原子替换，写一半断电也不会坏掉旧配置
        return true;
      } catch (eR) {
        try { fs.unlinkSync(tmp); } catch (eU) {}
        fs.writeFileSync(fp, txt, "utf8");
        return true;
      }
    } catch (e) {
      console.warn("[MuMu助手] 写入设置文件失败:", e && e.message);
      return false;
    }
  }
  function loadSettings() {
    try {
      const raw = localStorage.getItem(SET_KEY);
      if (raw) {
        const s = JSON.parse(raw);
        if (s && typeof s === "object") settings = Object.assign(settings, s);
      }
    } catch (e) {}
    // 稳定配置文件优先（localStorage 被清空/换 PS 版本后仍能恢复素材库地址、远程路径等全部设置）
    const cfg = readSettingsFile();
    if (cfg && cfg.settings && typeof cfg.settings === "object") {
      for (const k in cfg.settings) {
        if (Object.prototype.hasOwnProperty.call(cfg.settings, k) && cfg.settings[k] !== undefined) {
          settings[k] = cfg.settings[k];
        }
      }
    } else if (settingsFilePath()) {
      // 首次升级到独立配置文件：把现有 localStorage 里的设置立即落一份稳定文件
      if (settings.assetDir || settings.remotePath || localStorage.getItem(SET_KEY)) writeSettingsFile();
    }
    // 老版本里 lastFilter 可能存的是 "__all__"（已废弃的"全部图层"），统一清空 → 显示欢迎界面
    if (settings.lastFilter === "__all__") settings.lastFilter = "";
    if (MOCK && !settings.assetDir) settings.assetDir = "（演示模式）C:/Users/…/Documents/ps-layer-library/assets";
    applyCardSize();
  }
  function saveSettings() {
    try { localStorage.setItem(SET_KEY, JSON.stringify(settings)); } catch (e) {}
    writeSettingsFile();
  }
  function applyCardSize() {
    const px = Math.max(80, Math.min(260, Number(settings.cardSize) || 120));
    document.documentElement.style.setProperty("--card-min", px + "px");
  }

  // 缩略图：真实模式直接用 file:// 指向本地 PNG（比 base64 走桥接快且无长度限制）
  function fileUrl(p) {
    if (!p) return null;
    let s = String(p).replace(/\\/g, "/");
    if (s.charAt(0) !== "/") s = "/" + s;      // C:/x → /C:/x
    return "file://" + encodeURI(s).replace(/#/g, "%23").replace(/\?/g, "%3F");
  }
  // 缺缩略图占位图标（内联 SVG data URI：即时显示不占懒加载队列；
  // 真实素材后台补生成缩略图成功后自动换成真图）
  const NO_THUMB_ICON = "data:image/svg+xml;utf8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#8a8f9c" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.6"/>' +
    '<path d="M21 15l-5-5L5 21"/></svg>'
  );
  // 运行时 base64 缩略图缓存（file:// 加载失败时由 Node 直读兜底，只存内存不写 localStorage，
  // 避免几百张图把本地缓存 5MB 配额撑爆；键 = item.id）
  const _thumbData = {};
  // Node 直读文件转 data URL：不经过 PS/CEF 的 file:// 通道，PS 再忙也能拿到；
  // 只读小文件（缩略图 ~几十 KB），网络盘 / 超大原图直接跳过，避免阻塞面板线程
  function nodeFileDataUrl(p) {
    try {
      if (!p || !NODEIO || !NODEIO.fs) return "";
      const s = String(p);
      if (isNetPath(s)) return "";
      const fs = NODEIO.fs;
      let st;
      try { st = fs.statSync(s); } catch (eSt) { return ""; }
      if (!st || !st.isFile() || st.size <= 0 || st.size > 6 * 1024 * 1024) return "";
      const buf = fs.readFileSync(s);
      const m = /\.([a-z0-9]+)$/i.exec(s);
      const ext = m ? m[1].toLowerCase() : "png";
      const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg"
        : ext === "webp" ? "image/webp"
        : ext === "gif" ? "image/gif"
        : ext === "bmp" ? "image/bmp" : "image/png";
      return "data:" + mime + ";base64," + buf.toString("base64");
    } catch (e) { return ""; }
  }
  function thumbFor(item) {
    if (item._thumb) return item._thumb;                 // base64 降级方案（已缓存）
    if (_thumbData[item.id]) return _thumbData[item.id];
    if (item.file) {
      // 真实模式：优先缩略图（小 png 秒开）。必须转 file://——
      // 裸 Windows 路径当 img.src 浏览器必然加载失败，每个卡片都会退回
      // evalScript 读 base64 慢链路，滚动快时几十个同时挤在桥接队列 → 延迟几秒
      if (item.thumb) return fileUrl(item.thumb);
      // psd 没有配套缩略图：绝不能把 psd 原文件当图片源（几十 MB 读不动，
      // 慢任务占满懒加载队列 → 其他缩略图全部排队 → 占位符割裂）
      if (/\.psd$/i.test(item.file)) return null;
      return fileUrl(item.file);                         // 图片素材：原图即预览
    }
    if (item.thumb) return item.thumb;                   // mock（data URL / 生成图）
    return null;
  }

  /* ============================================================
     ExtendScript 桥接
     ============================================================ */
  // 原始调用：永远 resolve，返回原始字符串（含 CEP 自身的 "EvalScript error."）
  // ⚠ 旧版 PS（尤其 PS2020）中 cep.evalScript 偶发不回调 → Promise 永挂 →
  //    init() 卡在 await ensureHost() → "正在扫描素材库" 永不消失。
  //    加 15 秒超时兜底，超时后 resolve("EvalScript timeout.") 让流程继续。
  var _EVAL_TIMEOUT = 15000;
  function rawEval(jsx, timeout) {
    return new Promise((resolve) => {
      var done = false;
      var ms = timeout || _EVAL_TIMEOUT;
      var timer = setTimeout(function () {
        if (!done) { done = true; resolve("EvalScript timeout."); }
      }, ms);
      try {
        cep.evalScript(jsx, function (r) {
          if (!done) { done = true; clearTimeout(timer); resolve(String(r == null ? "" : r)); }
        });
      } catch (e) {
        if (!done) { done = true; clearTimeout(timer); resolve("EvalScript error."); }
      }
    });
  }
  // 业务调用：ERR: / EvalScript error 一律 reject
  // ⚠ timeout 参数：远程同步（SMB 枚举 + 分块复制）可能远超默认 15 秒，
  //   必须显式传长超时（120s），否则会被超时兜底误报“脚本未加载”
  async function evalScript(jsx, timeout) {
    const s = await rawEval(jsx, timeout);
    if (s.indexOf("EvalScript timeout") >= 0)
      throw new Error("宿主脚本执行超时（远程同步较慢或 PS 被对话框阻塞，请重试）");
    if (s.indexOf("EvalScript error") >= 0)
      throw new Error("宿主脚本执行失败（hostscript.jsx 未加载或语法错误）");
    if (s === "undefined" || s === "")
      throw new Error("宿主脚本无返回值（函数可能不存在）");
    if (s.indexOf("ERR:") === 0) throw new Error(s.slice(4));
    return s;
  }
  function esc(s) {
    // ⚠ 必须同时转义换行/回车/制表符：增量扫描索引（serializeScanIndex）含真实的
    //    \n 和 \t，不转义会让生成的 JSX 字符串字面量直接断行 → evalScript 语法错误 →
    //    整个后台同步管道失效（删除/还原后状态无法回推的深层原因之一）
    return String(s == null ? "" : s)
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "\\'")
      .replace(/\r/g, "\\r")
      .replace(/\n/g, "\\n")
      .replace(/\t/g, "\\t");
  }
  function payload(res) {              // 去掉 "OK:" 前缀
    return res.indexOf("OK:") === 0 ? res.slice(3) : res;
  }

  // 启动时确认 hostscript 已加载且是最新版；没加载/版本旧就 $.evalFile 重新加载
  // ⚠ 版本检测必要：ExtendScript 全局在 PS 运行期间一直保留，重开面板不会更新旧脚本，
  //    旧版脚本缺新函数 → 扫描静默失败（只显分类不显素材）
  // 内部重试 3 次：CEP 偶发时序问题（CEF 加载完但 ExtendScript 还没编译好 hostscript）
  const REQUIRED_SCRIPT_VERSION = "33.7.1";   // 须与 hostscript.jsx 的 PSL_SCRIPT_VERSION 同步
  let hostScriptVersion = "";                 // 检测到的 hostscript 实际版本（设置面板展示）

  // 语义化版本比较：'32.1.1' > '32.1' > '32'（缺段补 0）；返回 a > b
  function verGt(a, b) {
    const pa = String(a || "").match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
    const pb = String(b || "").match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
    if (!pa || !pb) return false;
    for (let i = 1; i <= 3; i++) {
      const x = parseInt(pa[i] || "0", 10), y = parseInt(pb[i] || "0", 10);
      if (x !== y) return x > y;
    }
    return false;
  }
  async function _loadHostJsx() {
    try {
      let ext = "";
      try { ext = String(cep.fs.getSystemPath(cep.fs.EXTENSION)); } catch (eFs) {}
      if (!ext) { try { ext = String(cep.getSystemPath("extension")); } catch (e2) {} }
      if (!ext) return;
      ext = decodeURI(String(ext)).replace(/^file:\/{2,3}/, "").replace(/\\/g, "/");
      const base = ext.replace(/\/+$/, "");
      for (const sep of ["/", "\\"]) {
        const jsxPath = base + sep + "JSX" + sep + "hostscript.jsx";
        try { await rawEval("$.evalFile(new File('" + esc(jsxPath) + "'))", 5000); } catch (eEval) {}
      }
    } catch (e) { console.error("[MuMu助手] 加载 hostscript 异常:", e); }
  }
  async function _probeScriptVersion() {
    const vRaw = await rawEval("typeof PSL_Version === 'function' ? PSL_Version() : 'OK:0'", 5000);
    return payload(vRaw) || "0";
  }
  async function ensureHost() {
    if (!isCEP) return false;
    const probe = "typeof PSL_Ping === 'function' ? PSL_Ping() : 'ERR:NOFUNC'";
    // 探针用 5 秒超时（比业务调用短），确保旧版 PS 不回调时快速失败而非卡死
    const PROBE_TO = 5000;
    let staleReloads = 0;   // 版本过旧且重载失败的次数：超过阈值就硬失败，绝不拿旧脚本硬跑
    for (let i = 0; i < 3; i++) {
      const r = await rawEval(probe, PROBE_TO);
      if (r.indexOf("OK:") === 0) {
        // 已加载：检查版本。旧版（PS 内存里残留的老脚本）→ 强制重加载最新 JSX
        const v = await _probeScriptVersion();
        if (verGt(REQUIRED_SCRIPT_VERSION, v)) {
          console.log("[MuMu助手] hostscript 版本过旧(" + v + "<" + REQUIRED_SCRIPT_VERSION + ")，重新加载最新 JSX");
          await _loadHostJsx();
          const v2 = await _probeScriptVersion();
          if (!verGt(REQUIRED_SCRIPT_VERSION, v2)) { hostScriptVersion = v2; return true; }
          // ⚠ 重载后仍是旧版：记日志并继续重试，但绝不提前硬失败返回 false
          //    （返回 false 会让整个扫描链路不跑，两个库全部空白 —— 比旧脚本跑起来更糟）
          staleReloads++;
          console.error("[MuMu助手] JSX 重载未生效，PS 内存仍是 v" + v2 + "（第 " + staleReloads + " 次）");
          if (staleReloads === 2) toast("脚本更新未生效，若素材不显示请重启 PS", true);
        } else {
          if (i > 0) console.log("[MuMu助手] hostscript 第 " + (i + 1) + " 次探测成功");
          hostScriptVersion = v;
          return true;
        }
      }
      // 未加载：手动补载一次，后续重试只等时序稳定
      if (i === 0) { await _loadHostJsx(); }
      await new Promise((rs) => setTimeout(rs, 300));
    }
    console.error("[MuMu助手] ensureHost 重试 3 次仍失败, probe 末次 =", await rawEval(probe, PROBE_TO));
    return false;
  }

  /* ============================================================
     PS 操作
     ============================================================ */
  // 新素材要落进哪个分类：欢迎界面/回收站视图下一律归入默认分类
  function targetCategory() {
    if (filterCat === "" || filterCat === TRASH_VIEW) return "uncat";
    return state.categories.some((c) => c.id === filterCat) ? filterCat : "uncat";
  }

  async function saveCurrentLayers() {
    const target = targetCategory();

    if (MOCK) {
      const sample = seededNames[state.items.length % seededNames.length];
      state.items.unshift({
        id: uid(), name: sample, categoryId: target,
        thumb: generateMockThumb(sample, pickColor()),
        source: "演示文档.psd", createdAt: Date.now()
      });
      saveState(); renderAll(); toast("已保存（演示模式）");
      return;
    }

    if (!await needHost()) { toast("宿主脚本未加载，无法读取图层", true); return; }

    // 每次入库都先问一句名字：输入框里预填当前图层名（多选则是拼接名）。
    //   回车/确定 → 用输入框里的名字（清空则回退默认名）
    //   点「取消」→ 直接放弃，不入库
    // ⚠ 这段必须在切分类之前：用户取消时不应该顺手把界面切走
    let nameOverride = "";
    try {
      const defName = payload(await evalScript("PSL_SelectedNames()")) || "";
      const typed = await nativeInput("给素材命名（取消=不入库）", defName);
      if (typed === null) { toast("已取消，未入库"); return; }   // 用户取消 → 不入库
      if (typed) nameOverride = typed;       // 空串=保持默认名
    } catch (e) {
      console.warn("[MuMu助手] 取名失败，改用默认名：", e && e.message);
    }

    // 欢迎界面下点保存：先切到目标分类（默认 uncat），否则 grid 是隐藏的，
    // 用户保存完看不到结果，会以为功能失效。
    if (filterCat === "") setFilter(target);

    let res;
    // 多选合并存：选中几个图层就合并存成一份素材（保持堆叠顺序，插入时整组还原）；
    // 只选 1 个时 hostscript 内部自动走单层保存
    try { res = await evalScript("PSL_CaptureSelected('" + esc(catPath(target)) + "','" + esc(nameOverride) + "')"); }
    catch (e) {
      // 旧版脚本没有 PSL_CaptureSelected → 退回单层保存，功能不断
      try { res = await evalScript("PSL_CaptureLayer('" + esc(catPath(target)) + "','" + esc(nameOverride) + "')"); }
      catch (e2) { toast("保存失败：" + e2.message, true); return; }
    }

    // ERR 返回（背景层/空组/无文档等）→ 直接提示，不当成功解析
    if (!res || res.indexOf("OK:") !== 0) {
      toast(String(res || "保存失败").replace(/^ERR:/, "") || "保存失败", true);
      return;
    }
  
    // 返回格式两种都认：
    //   新（多选）："OK:n\npsdPath:::pngPath:::name:::kind\n..."（首行是数量）
    //   旧（单层）："OK:psdPath:::pngPath:::name:::kind"
    const lines = String(payload(res)).split("\n").filter((s) => s.length);
    const dataLines = (/^\d+$/.test(lines[0] || "")) ? lines.slice(1) : lines;
  
    // 立即把新素材加入 state.items（不等 runBackgroundSync），让用户马上看到卡片+角标
    // 用文件路径作 id（与 parseScanLine 一致），避免扫描后重复
    let savedCount = 0, lastName = "图层";
    for (const ln of dataLines) {
      const parts = ln.split(":::");
      const psdPath   = _nrm(parts[0] || "");
      const pngPath   = _nrm(parts[1] || "");
      const savedName = parts[2] || "图层";
      const kind      = parts[3] || "";
      if (!psdPath) continue;
      const newItem = {
        id: psdPath,
        name: savedName,
        categoryId: target,
        file: psdPath,
        thumb: pngPath || undefined,
        kind: kind || undefined,          // 角标来源：text/adjustment/group/smart/shape
        starred: 0,                       // 新素材默认不加星
        order: Date.now(),                // 手动排序位置（新素材放最前）
        createdAt: Date.now(),
        size: 0
      };
      // ⚠ 宿主返回的 fsName 是反斜杠（D:\素材\...），扫描/索引里的 id 是正斜杠
      //   （D:/素材/...）。不统一就匹配不上 → 立即多出一张重复卡片，刷新面板
      //   时 loadState 的正斜杠去重又会把它修好（“加完双份、刷新正常”的根因）。
      //   这里按统一路径先清掉同路径旧条目，再放新条目。
      const prevSame = state.items.filter((it) => _nrm(it.id) === psdPath);
      if (prevSame.length) {
        state.items = state.items.filter((it) => _nrm(it.id) !== psdPath);
        if (prevSame[0] && prevSame[0].starred) newItem.starred = prevSame[0].starred;
      }
      state.items.unshift(newItem);
      savedCount++;
      lastName = savedName;
    }
    if (savedCount > 0) { saveState(); scheduleIndexWrite(); }
  
    // 后台增量校正（fire-and-forget）：新条目已在本地 state 里，同步只做磁盘对齐，不阻塞提示
    if (!MOCK && hostReady) runBackgroundSync({ silent: true });
    renderAll();
    if (savedCount > 1) toast("已添加入库 " + savedCount + " 个图层");
    else toast("已添加入库「" + lastName + "」");
  }

  // 缩略图兜底：file:// 失败时优先 Node 直读（毫秒级，不依赖 PS）；Node 不可用/读不到
  // 且宿主已就绪才回落到 ExtendScript 读 base64；都拿不到返回 false（由调用方继续重试/占位）
  async function loadThumbFallback(item, img) {
    if (!item || MOCK) return false;
    // 保真素材是 .psd，缩略图应读同目录的 .png；没有 thumb 且是 psd 就跳过
    const src = item.thumb || item.file;
    if (!src) return false;
    if (!item.thumb && /\.psd$/i.test(item.file || "")) return false;
    const apply = (dataUrl) => {
      if (!dataUrl) return false;
      _thumbData[item.id] = dataUrl;
      if (img) {
        img.dataset.fb = "1";
        delete img.dataset.lastSrc;
        delete img.dataset.queued;
        thumbLoad(img, dataUrl, item);
      }
      return true;
    };
    if (item._thumb) return apply(item._thumb);
    if (_thumbData[item.id]) return apply(_thumbData[item.id]);
    const viaNode = nodeFileDataUrl(src);
    if (viaNode) return apply(viaNode);
    if (!hostReady) return false;
    try {
      const r = await evalScript("PSL_GetAsset('" + esc(src) + "')");
      if (r.indexOf("DATA:") === 0) return apply("data:image/png;base64," + r.slice(5));
    } catch (e) { /* 缩略图失败不影响主流程 */ }
    return false;
  }

  async function insertItem(item) {
    if (!item) return;
    if (MOCK) { toast("演示模式：已模拟插入「" + item.name + "」到画布"); return; }
    if (!await needHost()) { toast("宿主脚本未加载，无法插入", true); return; }
    try {
      await evalScript("PSL_InsertLayer('" + esc(item.file) + "')");
      toast("已插入「" + item.name + "」");
    } catch (e) { toast("插入失败：" + e.message, true); }
  }

  // 右键「插入到人物后方」：插入素材 → 隐藏素材 → PS 选择主体 → 反选 → 素材加蒙版 → 显示素材
  // 原理：反选后的蒙版把人物位置遮住，素材就"落在"人物身后（不用手动抠图）
  // 依赖 PS 的「选择主体」（CC 2018 / 19.0 起），版本过低由宿主脚本返回明确提示
  async function insertBehindSubject(item) {
    if (!item) return;
    if (MOCK) { toast("演示模式：已模拟「插入到人物后方」"); return; }
    if (!await needHost()) { toast("宿主脚本未加载，无法插入", true); return; }
    // 先确认宿主脚本里真有这个函数：PS 内存里残留旧脚本时这里会返回 0
    try {
      const has = await evalScript("typeof PSL_InsertBehindSubject === 'function' ? 'OK:1' : 'OK:0'");
      if (payload(has) !== "1") {
        toast("宿主脚本还是旧版（内存里残留），请完全退出 Photoshop 再重开", true);
        return;
      }
    } catch (e0) { /* 探测失败就继续，让正式调用给出真实错误 */ }
    toast("正在选择主体，请稍候…");
    try {
      // 选择主体在大图上要几秒，超时给到 60 秒（比普通插入宽松）
      const res = await evalScript("PSL_InsertBehindSubject('" + esc(item.file) + "')", 60000);
      console.log("[插入到人物后方] " + payload(res));
      toast("已插入「" + item.name + "」到人物后方");
    } catch (e) {
      toast(e.message, true);
    }
  }

  /* ============================================================
     回收站：删除 = 搬进 _回收站 文件夹；还原 = 搬回分类文件夹
     ============================================================ */

  // 删除素材 → 移入回收站（文件不销毁，只换文件夹）
  // ⚠ 本地状态必须立即更新（items → trash），不能只依赖后台增量扫描回推：
  //    扫描是异步的，期间界面状态不对，且扫描失败时素材会"凭空消失"。
  // ⚠ 性能：整条链路只做 1 次宿主调用（PSL_TrashAsset 内部完成建目录+搬两次文件），
  //    然后只把这一张卡片从 DOM 里摘掉，不重建整个网格（1200 条库里重建一次
  //    要几百毫秒，这就是"删除有点卡"的主要原因）。
  async function deleteItem(itemId) {
    const idx = state.items.findIndex((i) => i.id === itemId);
    if (idx < 0) return;
    const it = state.items[idx];
    const cat = state.categories.find((c) => c.id === it.categoryId);

    // 快照原分类，供还原时定位（分类可能之后被改名或删除）
    const rec = Object.assign({}, it, {
      fromCatId: it.categoryId,
      fromCatName: cat ? cat.name : DEFAULT_CAT_NAME,
      deletedAt: Date.now()
    });

    if (!MOCK && hostReady && it.file) {
      const ok = await trashItemFiles(rec);
      if (!ok) {
        toast("移入回收站失败：文件可能已被手动删除", true);
        // 文件没了也不该让条目卡在库里，记录照样进回收站供后续清理
      }
    }

    // 立即更新本地状态：从当前分类移除 → 出现在回收站
    state.items.splice(idx, 1);
    missingIds.delete(itemId);
    rec.id = rec.file || rec.id;          // 文件搬移后路径变了，id 跟随（trashItemFiles 已更新）
    state.trash.unshift(rec);
    saveState();
    scheduleIndexWrite();

    // 视图更新：能精确定位到这张卡就只摘掉它，否则完整重绘
    if (!removeCardNode(itemId)) renderAll();
    else syncCountsAfterRemove();

    toast("已移入回收站（可还原）");

    // 后台增量校正（磁盘即真相），不阻塞界面
    if (!MOCK && hostReady) runBackgroundSync({ silent: true });
  }

  // 把一张素材的文件搬进回收站：优先用合并版宿主函数（1 次往返），
  // 旧版宿主没这个函数时退回原来"建目录 + 逐个搬"的写法
  async function trashItemFiles(rec) {
    if (MOCK || !hostReady || !rec.file) return true;
    try {
      const r = payload(await evalScript(
        'PSL_TrashAsset("' + esc(assetRoot()) + '","' + esc(rec.file) + '","' + esc(rec.thumb || "") + '")',
        30000
      ));
      const seg = String(r || "").split(":::");
      const np = seg[0] || "";
      if (!np) return false;
      // 扫描索引跟着换钥匙，下次增量同步零变更（缩略图不进索引，忽略）
      delete scanIndex[rec.file];
      if (seg[2]) scanIndex[np] = seg[2];
      rec.file = np;
      if (seg[1]) rec.thumb = seg[1]; else delete rec.thumb;
      rec.id = rec.file;
      delete rec._thumb;
      return true;
    } catch (e) {
      // 旧宿主（没有 PSL_TrashAsset）→ 退回逐次调用
      console.warn("[MuMu助手] PSL_TrashAsset 不可用，退回逐次搬移：", e && e.message);
      try { await evalScript("PSL_TrashFolder('" + esc(assetRoot()) + "')"); } catch (e2) {}
      return await moveItemFiles(rec, trashPath());
    }
  }

  // 只摘掉一张卡片（不重建网格）。返回 false 表示没找到 → 调用方走完整重绘
  function removeCardNode(itemId) {
    if (!grid || grid.style.display === "none") return false;
    const cards = grid.querySelectorAll(".card");
    for (let i = 0; i < cards.length; i++) {
      if (cards[i].dataset.id === itemId) {
        cards[i].remove();
        // ⚠ 节点缓存按"视图签名"存的，这里改了 DOM 就等于让缓存与签名对不上：
        //   不清理的话，删完再还原（签名变回原样）会命中缺一张卡的旧节点。
        cacheClearAll();
        return true;
      }
    }
    return false;
  }

  // 摘掉卡片后同步计数与空状态，避免为了一个数字重绘整个列表
  function syncCountsAfterRemove() {
    try {
      const n = grid.querySelectorAll(".card").length;
      if (filterCat === TRASH_VIEW) {
        let bytes = 0;
        for (const t of state.trash) bytes += Number(t.size) || 0;
        itemCount.textContent = n + " 项 · " + fmtSize(bytes);
      } else {
        itemCount.textContent = n;
      }
      if (!n) { renderAll(); return; }          // 删空了 → 交给完整渲染去显示空状态
      emptyState.style.display = "none";
    } catch (e) { renderAll(); }
  }

  // 还原：原分类 → 同名分类 → 默认分类，三级回退
  async function restoreItem(trashId) {
    const idx = state.trash.findIndex((i) => i.id === trashId);
    if (idx < 0) return;
    const rec = state.trash[idx];

    let cat = state.categories.find((c) => c.id === rec.fromCatId);
    let note = "";
    if (!cat && rec.fromCatName) {
      cat = state.categories.find((c) => c.name === rec.fromCatName);
    }
    if (!cat) {
      cat = state.categories.find(isDefaultCat) || state.categories[0];
      note = "（原分类「" + (rec.fromCatName || "未知") + "」已不存在）";
    }
    const catId = cat ? cat.id : "uncat";
    const catName = cat ? cat.name : DEFAULT_CAT_NAME;

    if (!MOCK && hostReady && rec.file) {
      const ok = await moveItemFiles(rec, catPath(catId));
      if (!ok) { toast("还原失败：文件可能已被手动删除", true); return; }
    }

    // 立即更新本地状态：回收站移除 → 回到目标分类
    state.trash.splice(idx, 1);
    const restored = Object.assign({}, rec);
    restored.id = restored.file || restored.id;
    restored.categoryId = catId;
    delete restored.fromCatId;
    delete restored.fromCatName;
    delete restored.deletedAt;
    state.items = state.items.filter((i) => i.id !== restored.id);  // 防重复
    state.items.unshift(restored);
    saveState();
    scheduleIndexWrite();
    renderAll();
    toast("已还原到「" + catName + "」" + note);

    if (!MOCK && hostReady) runBackgroundSync({ silent: true });
  }

  // 彻底删除单个素材（仅限回收站内执行，带确认弹窗）
  async function purgeItem(trashId) {
    const rec = state.trash.find((i) => i.id === trashId);
    if (!rec) return;
    const ok = await askConfirm("彻底删除",
      "「" + rec.name + "」将从磁盘永久删除，无法恢复。");
    if (!ok) return;

    if (!MOCK && hostReady && rec.file) {
      try {
        await evalScript("PSL_DeleteAsset('" + esc(rec.file) + "','" + esc(rec.thumb || "") + "')");
      } catch (e) {}
    }
    state.trash = state.trash.filter((i) => i.id !== trashId);
    if (rec.file) delete scanIndex[rec.file];   // 同步清理扫描索引，避免下次同步复活
    saveState();
    scheduleIndexWrite();
    renderAll();
    toast("已彻底删除");

    if (!MOCK && hostReady) runBackgroundSync({ silent: true });
  }

  // 文件已在磁盘上被删（资源管理器里手动删），只清理这条库记录
  async function removeMissing(itemId) {
    const idx = state.items.findIndex((i) => i.id === itemId);
    if (idx < 0) return;
    const it = state.items[idx];
    const ok = await askConfirm("移出库",
      "「" + it.name + "」的素材文件已不存在，要从 MuMu助手 记录里移除这条吗？（仅删记录，磁盘文件早已删除）");
    if (!ok) return;
    state.items.splice(idx, 1);
    missingIds.delete(itemId);
    if (it.file) delete scanIndex[it.file];
    saveState();
    scheduleIndexWrite();
    renderAll();
    toast("已移出记录");

    if (!MOCK && hostReady) runBackgroundSync({ silent: true });
  }

  // 一键清空回收站
  async function emptyTrash() {
    const n = state.trash.length;
    if (!n) { toast("回收站是空的"); return; }
    const ok = await askConfirm("清空回收站",
      "回收站里的 " + n + " 个素材将从磁盘永久删除，无法恢复。");
    if (!ok) return;

    let files = 0;
    if (!MOCK && hostReady) {
      try {
        files = Number(payload(await evalScript("PSL_EmptyTrash('" + esc(assetRoot()) + "')"))) || 0;
      } catch (e) { toast("清空失败：" + e.message, true); return; }
    }
    state.trash.forEach((t) => { if (t.file) delete scanIndex[t.file]; });
    state.trash = [];
    saveState();
    scheduleIndexWrite();
    renderAll();
    toast("回收站已清空" + (files ? "（删除 " + files + " 个文件）" : ""));

    if (!MOCK && hostReady) runBackgroundSync({ silent: true });
  }

  /* ============================================================
     外部图片拖入 → 导入素材库
     ============================================================ */
  function isFileDrag(e) {
    const t = e.dataTransfer && e.dataTransfer.types;
    if (!t) return false;
    for (let i = 0; i < t.length; i++) if (t[i] === "Files") return true;
    return false;
  }

  // 从 drop 事件里尽可能提取本地文件绝对路径
  function pathsFromDrop(e) {
    const out = [];
    const files = e.dataTransfer.files;
    if (files && files.length) {
      for (let i = 0; i < files.length; i++) {
        if (files[i].path) out.push(files[i].path);   // CEF 开了 nodejs 才有 .path
      }
    }
    if (!out.length) {
      // 降级：从 uri-list 里解析 file:// 链接
      let uri = "";
      try { uri = e.dataTransfer.getData("text/uri-list") || e.dataTransfer.getData("text/plain") || ""; }
      catch (err) {}
      uri.split(/[\r\n]+/).forEach((line) => {
        const s = line.trim();
        if (!s || s.charAt(0) === "#") return;
        if (s.toLowerCase().indexOf("file://") === 0) {
          let p = decodeURI(s.replace(/^file:\/{2,3}/, ""));
          if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);   // /C:/x → C:/x
          out.push(p);
        }
      });
    }
    return out;
  }

  async function importDroppedFiles(e) {
    const target = targetCategory();

    // 欢迎界面下拖入文件：先切到目标分类（默认 uncat），否则导入完看不到结果
    if (filterCat === "") setFilter(target);

    if (MOCK) {
      const files = e.dataTransfer.files;
      if (!files || !files.length) { toast("演示模式：未取到文件", true); return; }
      let n = 0;
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        if (f.type.indexOf("image/") !== 0) continue;
        const dataUrl = await new Promise((res) => {
          const rd = new FileReader();
          rd.onload = () => res(rd.result);
          rd.onerror = () => res(null);
          rd.readAsDataURL(f);
        });
        if (!dataUrl) continue;
        state.items.unshift({
          id: uid(), name: f.name.replace(/\.[^.]+$/, ""), categoryId: target,
          thumb: dataUrl, createdAt: Date.now()
        });
        n++;
      }
      saveState(); renderAll();
      toast(n ? "已导入 " + n + " 个文件（演示模式）" : "没有可导入的图片", !n);
      return;
    }

    if (!await needHost()) { toast("宿主脚本未加载，无法导入", true); return; }

    const paths = pathsFromDrop(e);
    if (!paths.length) { toast("没取到文件路径，请从资源管理器拖入图片", true); return; }

    // 库内文件拖入判断用的路径基准（小写 + 正斜杠，避免 Windows 大小写/分隔符差异）
    const rootL = assetRoot().replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
    const destDirL = catPath(target).replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
    let ok = 0, skipped = 0; const errs = [];
    for (const p of paths) {
      try {
        const normL = String(p).replace(/\\/g, "/").toLowerCase();
        // ⚠ 文件本身就在素材库里：绝不能复制第二份（"素材两份"的另一根因）
        //   - 已在目标分类 → 跳过
        //   - 在其他分类/回收站 → 移动到目标分类（原件会被清掉）
        if (rootL && normL.indexOf(rootL + "/") === 0) {
          const dirL = normL.slice(0, normL.lastIndexOf("/"));
          if (dirL === destDirL) { skipped++; continue; }
          await evalScript(
            "PSL_MoveAsset('" + esc(p) + "','" + esc(catPath(target)) + "')"
          );
          ok++;
          continue;
        }
        await evalScript(
          "PSL_ImportFile('" + esc(p) + "','" + esc(catPath(target)) + "')"
        );
        ok++;
      } catch (err) { errs.push(err.message); }
    }
    // 增量同步
    if (ok && !MOCK && hostReady) { await runBackgroundSync({ silent: true }); }
    renderAll();
    if (ok) toast("已导入 " + ok + " 个素材" + (skipped ? "（" + skipped + " 个已在本分类）" : "") + (errs.length ? "（" + errs.length + " 个失败）" : ""));
    else if (skipped && !errs.length) toast("这些素材已在本分类中");
    else toast("导入失败：" + (errs[0] || "未知原因"), true);
  }

  /* ============================================================
     种子数据（仅 mock 演示用）
     ============================================================ */
  const seededNames = ["主图背景", "促销角标", "图标_箭头", "文字_包邮", "边框装饰", "产品抠图", "渐变光效", "Logo水印"];
  const catPalette = ["#6d5efc", "#ff7a59", "#23c4a7", "#ffb020", "#ff5470", "#4d9bff"];
  function pickColor() { return catPalette[Math.floor(Math.random() * catPalette.length)]; }

  function seedDefault() {
    return {
      categories: [{ id: "uncat", name: DEFAULT_CAT_NAME, dir: DEFAULT_CAT_NAME, color: "#9aa3bd", def: true }],
      items: []
    };
  }
  function seedMock() {
    const cats = [
      { id: "uncat", name: DEFAULT_CAT_NAME, dir: DEFAULT_CAT_NAME, color: "#9aa3bd", def: true },
      { id: "c1", name: "电商素材", dir: "电商素材", color: "#6d5efc" },
      { id: "c2", name: "图标", dir: "图标", color: "#23c4a7" },
      { id: "c3", name: "文字", dir: "文字", color: "#ff7a59" }
    ];
    const items = [];
    const catIds = ["uncat", "c1", "c2", "c3", "c1", "c2"];
    for (let i = 0; i < 6; i++) {
      items.push({
        id: uid(), name: seededNames[i], categoryId: catIds[i],
        thumb: generateMockThumb(seededNames[i], pickColor()),
        source: "示例.psd", createdAt: Date.now() - i * 1000
      });
    }
    return { categories: cats, items };
  }
  function generateMockThumb(name, color) {
    try {
      const c = document.createElement("canvas");
      c.width = 200; c.height = 200;
      const x = c.getContext("2d");
      const g = x.createLinearGradient(0, 0, 200, 200);
      g.addColorStop(0, color); g.addColorStop(1, shade(color, -30));
      x.fillStyle = g; x.fillRect(0, 0, 200, 200);
      x.fillStyle = "rgba(255,255,255,0.92)";
      x.font = "bold 22px sans-serif";
      x.textAlign = "center"; x.textBaseline = "middle";
      const lines = name.split("_");
      lines.forEach((ln, i) => x.fillText(ln, 100, 100 - (lines.length - 1) * 16 + i * 32));
      return c.toDataURL("image/png");
    } catch (e) { return null; }
  }
  function shade(hex, amt) {
    const n = parseInt(hex.slice(1), 16);
    let r = (n >> 16) + amt, g = ((n >> 8) & 255) + amt, b = (n & 255) + amt;
    r = Math.max(0, Math.min(255, r)); g = Math.max(0, Math.min(255, g)); b = Math.max(0, Math.min(255, b));
    return "#" + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
  }
  function uid() { return "i" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  /* ============================================================
     DOM 引用
     ============================================================ */
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const grid = $("#grid");
  const content = $("#content");
  const dropzone = $("#dropzone");
  const dzCat = $("#dzCat");
  const emptyState = $("#emptyState");
  const currentCatName = $("#currentCatName");
  const itemCount = $("#itemCount");
  let searchInput = $("#searchInput");   // let：输入法上下文失效时会被整体替换（见 IME 模块）

  /* ---------- 输入法（IME）状态：必须在任何 bindIme 调用之前完成初始化 ----------
     这里踩过一次坑：这些声明原本放在文件末尾 IME 模块里，而弹窗的
     bindModalInput(modalInput) 在模块初始化阶段就会调用 → 命中 TDZ，
     抛 ReferenceError，导致整个 main.js 停止执行、面板永久卡在"正在扫描"。 */
  const IME_ROLES = { search: null, modal: null, dir: null, remote: null };  // 角色 → 当前节点
  let _imeDirty = true;      // 冷启动也换一次：首帧时 IME 上下文常常尚未就绪
  let _imeRebuilding = false;
  const catLabel = $("#catLabel");
  const catMenu = $("#catMenu");
  const catMenuList = $("#catMenuList");
  const catCountTrash = $("#catCountTrash");
  const catTrash = $("#catTrash");
  const catDropdown = $("#catDropdown");
  const catTrigger = $("#catTrigger");
  // 宽面板左侧常驻分类列表（窄面板由 CSS 隐藏，逻辑照常维护）
  const catSideList = $("#catSideList");
  const sideCountTrash = $("#sideCountTrash");
  const emptyTitle = $("#emptyTitle");
  const emptyHint = $("#emptyHint");
  const welcomeState = $("#welcomeState");
  const welcomeNewCat = $("#welcomeNewCat");
  const saveBtn = $("#saveBtn");
  const ctxMenu = $("#ctxMenu");
  const ctxMoveSub = $("#ctxMoveSub");
  const app = $("#app");

  function renderAll() { renderDropdown(); renderGrid(); }

  /* ============================================================
     分类下拉
     ============================================================ */
  function isDefaultCat(c) { return !!(c && (c.def === true || c.id === "uncat")); }

  function renderDropdown() {
    const cur = filterCat === TRASH_VIEW ? "回收站"
      : filterCat === "" ? "选择分类"
      : (state.categories.find((c) => c.id === filterCat) || {}).name || "选择分类";
    catLabel.textContent = cur;
    catCountTrash.textContent = state.trash.length;
    catTrash.classList.toggle("active", filterCat === TRASH_VIEW);

    // 一次遍历算出各分类计数（原写法每个分类都全量 filter 一遍，O(C×N) → O(C+N)）
    const counts = {};
    for (const it of state.items) counts[it.categoryId] = (counts[it.categoryId] || 0) + 1;

    if (sideCountTrash) sideCountTrash.textContent = state.trash.length;

    catMenuList.innerHTML = "";
    if (catSideList) catSideList.innerHTML = "";
    state.categories.forEach((c) => {
      const count = counts[c.id] || 0;
      const row = document.createElement("div");
      row.className = "dd-item" + (filterCat === c.id ? " active" : "");
      row.dataset.cat = c.id;
      // 默认分类受保护：只显示，不挂重命名/删除按钮
      const acts = isDefaultCat(c)
        ? ""
        : `<span class="dd-acts">` +
            `<button class="dd-act" data-act="edit" title="重命名（文件夹同步改名）">✎</button>` +
            `<button class="dd-act" data-act="del" title="删除（需先清空分类）">🗑</button>` +
          `</span>`;
      row.title = "素材文件夹：" + (c.dir || safeDirName(c.name));
      row.innerHTML =
        `<span class="dd-name">${escapeHtml(c.name)}</span>` +
        `<span class="dd-count">${count}</span>` + acts;
      bindCatDropTarget(row, c.id);
      catMenuList.appendChild(row);
      // 侧栏同步一份（结构/交互完全一致）；宽面板下分类行可拖拽排序
      // （下拉菜单是临时浮层，拖拽体验差，不支持排序）
      if (catSideList) {
        const srow = row.cloneNode(true);
        bindCatDropTarget(srow, c.id);
        srow.draggable = true;
        srow.addEventListener("dragstart", (e) => {
          catDragId = c.id;
          srow.classList.add("dragging");
          e.dataTransfer.setData("text/plain", c.id);
          e.dataTransfer.effectAllowed = "move";
        });
        srow.addEventListener("dragend", () => {
          srow.classList.remove("dragging");
          catDragId = null;
          if (catDragHover) {
            catDragHover.classList.remove("drop-before", "drop-after");
            catDragHover = null;
          }
        });
        catSideList.appendChild(srow);
      }
    });
  }

  // 让分类行成为「拖卡片进来即归类」的落点；
  // 分类自身拖拽（catDragId）时同一行变成排序落点，上下半区决定插入位置
  function bindCatDropTarget(el, catId) {
    el.addEventListener("dragover", (e) => {
      if (dragItemId) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        el.classList.add("drop-hover");
        return;
      }
      if (catDragId && catDragId !== catId) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        const r = el.getBoundingClientRect();
        const before = e.clientY < r.top + r.height / 2;
        if (catDragHover && catDragHover !== el) {
          catDragHover.classList.remove("drop-before", "drop-after");
        }
        catDragHover = el;
        el.classList.remove("drop-before", "drop-after");
        el.classList.add(before ? "drop-before" : "drop-after");
      }
    });
    el.addEventListener("dragleave", (e) => {
      if (e.relatedTarget && el.contains(e.relatedTarget)) return;   // 移入子元素不算离开
      el.classList.remove("drop-hover");
      if (catDragId) el.classList.remove("drop-before", "drop-after");
      if (catDragHover === el) catDragHover = null;
    });
    el.addEventListener("drop", (e) => {
      el.classList.remove("drop-hover");
      if (catDragId) el.classList.remove("drop-before", "drop-after");
      if (dragItemId) {
        e.preventDefault(); e.stopPropagation();
        dragHandled = true;
        moveItemToCategory(dragItemId, catId);
        closeCatMenu();
        return;
      }
      if (catDragId && catDragId !== catId) {
        e.preventDefault(); e.stopPropagation();
        const r = el.getBoundingClientRect();
        reorderCategory(catDragId, catId, e.clientY < r.top + r.height / 2);
      }
    });
  }

  function openCatMenu() { catMenu.hidden = false; }
  function closeCatMenu() { catMenu.hidden = true; }

  catMenuList.addEventListener("click", (e) => {
    const row = e.target.closest(".dd-item");
    if (!row) return;
    const id = row.dataset.cat;
    const actBtn = e.target.closest(".dd-act");
    if (actBtn) {
      e.stopPropagation();
      const act = actBtn.dataset.act;
      closeCatMenu();
      if (act === "edit") renameCategory(id);
      else if (act === "del") deleteCategory(id);
      else if (act === "open") openCategoryFolder(id);
      return;
    }
    setFilter(id); closeCatMenu();
  });

  // 宽面板侧栏：交互与下拉菜单一致（选择/重命名/删除）
  if (catSideList) {
    catSideList.addEventListener("click", (e) => {
      const row = e.target.closest(".dd-item");
      if (!row) return;
      const actBtn = e.target.closest(".dd-act");
      if (actBtn) {
        e.stopPropagation();
        const act = actBtn.dataset.act;
        const id = row.dataset.cat;
        if (act === "edit") renameCategory(id);
        else if (act === "del") deleteCategory(id);
        else if (act === "open") openCategoryFolder(id);
        return;
      }
      setFilter(row.dataset.cat);
    });
  }
  const sideNewCat = $("#sideNewCat");
  if (sideNewCat) sideNewCat.addEventListener("click", (e) => { e.stopPropagation(); newCategory(); });
  const sideTrash = $("#sideTrash");
  if (sideTrash) sideTrash.addEventListener("click", (e) => { e.stopPropagation(); setFilter(TRASH_VIEW); });

  catTrigger.addEventListener("click", (e) => {
    e.stopPropagation();
    if (catMenu.hidden) openCatMenu(); else closeCatMenu();
  });
  $("#catNew").addEventListener("click", (e) => { e.stopPropagation(); closeCatMenu(); newCategory(); });
  // 欢迎界面里的「新建第一个分类」按钮：和下拉里的+新建分类走同一条路径
  if (welcomeNewCat) {
    welcomeNewCat.addEventListener("click", () => { newCategory(); });
  }
  catTrash.addEventListener("click", (e) => {
    e.stopPropagation();
    setFilter(TRASH_VIEW); closeCatMenu();
  });

  // 切分类：先看缓存，缓存命中秒切；未扫过的分类走按需扫描（毫秒级）
  // 异步但不阻塞调用方（fire-and-forget），内部已完成必要 renderAll
  function setFilter(id) {
    filterCat = id;
    settings.lastFilter = id;
    saveSettings();
    // 换分类/进回收站时清空多选，避免把上一屏的选中项带过去
    if (typeof clearSelection === "function") clearSelection();
    // 立即用缓存渲染（已扫过的分类或特殊视图直接命中）
    renderAll();
    // 切到具体未扫过的分类 → 后台按需扫
    if (id !== "" && id !== TRASH_VIEW && id !== "uncat" &&
        !scannedCats.has(id) && !allScanned && hostReady && settings.assetDir) {
      const cat = state.categories.find((c) => c.id === id);
      if (cat) {
        scanOneCategory(id).then((added) => {
          if (added > 0 && filterCat === id) renderAll();
        });
      }
    }
  }  /* ============================================================
     卡片网格
     ============================================================ */
  // 动态重算 grid 列数，让卡片均分填满宽度
  function recalcCols(cardSize) {
    const g = $("#grid");
    if (!g || g.clientWidth <= 0) return;
    const cs = cardSize || Math.max(80, Math.min(260, Number(settings.cardSize) || 120));
    const cols = Math.max(1, Math.floor(g.clientWidth / cs));
    const nextCols = "repeat(" + cols + ", 1fr)";
    // 只在列数实际变化时写样式，避免 ResizeObserver 回调里反复触发自身循环
    if (g.style.gridTemplateColumns !== nextCols) g.style.gridTemplateColumns = nextCols;
  }
  // 面板尺寸变化时自动重算
  // ⚠ ResizeObserver 在 PS2020（Chromium 61）中不存在，必须做特性检测，
  //    否则此行抛 ReferenceError → 整个 IIFE 崩溃 → init() 不执行 →
  //    "正在扫描素材库" 覆盖层永远不消失（PS2020 下无限加载的根因）。
  if (typeof ResizeObserver !== "undefined") {
    try {
      let _gridRORaf = 0;
      const _gridRO = new ResizeObserver(() => {
        if (_gridRORaf) return;
        _gridRORaf = requestAnimationFrame(() => {
          _gridRORaf = 0;
          recalcCols();
        });
      });
      const _gridEl = $("#grid");
      if (_gridEl) _gridRO.observe(_gridEl);
    } catch (eRO) {}
  } else {
    // 旧版 CEP 降级：监听 window resize 事件重算列数
    window.addEventListener("resize", () => recalcCols());
    // 首次布局后补算一次列数（无 ResizeObserver 时面板初次显示可能不触发 resize）
    setTimeout(() => recalcCols(), 200);
  }

  // 缩略图懒加载：卡片只存 dataset.src，进视口才真正设 img.src
  // 避免一次渲染 900+ 张卡片时所有图片同时解码导致卡顿
  // ⚠ Observer 全生命周期复用一个（旧写法每次渲染重建，大列表下开销可观），
  //    每次渲染前 disconnect() 清掉旧观察对象即可，不会泄漏
  let lazyObserver = null;
  // 懒加载并发限制：图片素材的预览就是原图（可能几 MB），快速滚动时同时解码
  // 几十张大图会把 CEF 渲染线程打满 → 预览迟迟不出、界面卡顿。
  // 用简单队列：同时最多 THUMB_LOAD_CAP 张在加载，其余排队，避免解码洪峰
  const THUMB_LOAD_CAP = 12;   // 120px 的缩略图解码极便宜，6 张并发纯属自我限流
  const _thumbQueue = [];
  let _thumbLoading = 0;

  // 缩略图加载状态机（32.3.16）：
  //   · 加载中/排队中/失败重试中 → img 隐藏 + 卡片上显示“正在加载...”，绝不露出破图图标
  //   · file:// 失败 → 先用 Node 直读转 dataURL（不依赖 PS/CEF，PS 忙也能立刻出图）
  //   · 再不行按退避间隔重试；宿主就绪(full)且仍失败 → 最后一次走 PS base64 兜底
  //   · 用尽重试 / 文件确实不存在 → 换占位图标（不是破图）
  const THUMB_RETRY_DELAYS = [400, 1000, 2000, 4000, 8000, 12000];
  function thumbLoadingBar(img) {
    const w = img && img.parentNode;
    return w && w.querySelector ? w.querySelector(".thumb-loading") : null;
  }
  function thumbBeginLoading(img) {
    if (!img) return;
    img.classList.add("thumb-pending");
    img.classList.remove("thumb-none");
    const ld = thumbLoadingBar(img);
    if (ld) ld.hidden = false;
  }
  function thumbShowPlaceholder(img) {
    if (!img) return;
    img.onload = null;
    img.onerror = null;
    if (img._thumbTimer) { clearTimeout(img._thumbTimer); img._thumbTimer = null; }
    delete img.dataset.lastSrc;
    delete img.dataset.queued;
    img.dataset.failed = "";
    img.removeAttribute("data-src");
    img.className = "card-thumb thumb-none";
    img.style.visibility = "";
    img.src = NO_THUMB_ICON;
    const ld = thumbLoadingBar(img);
    if (ld) ld.hidden = true;
  }
  // 加载失败：隐藏破图，保持“正在加载...”，依次尝试 Node 兜底 / 退避重试 / PS 兜底
  function thumbHandleError(img, item, src) {
    if (!img) return;
    if (!img.parentNode) return;                 // 节点已被移除（视图缓存/重绘），重挂时会重新加载
    img.dataset.failed = "1";
    thumbBeginLoading(img);
    delete img.dataset.lastSrc;
    delete img.dataset.queued;
    img.removeAttribute("src");                  // 关键：移除失败源，Chromium 不再显示破图图标
    // data URL 本身都解不出来（文件损坏/不是图片）→ 直接占位，避免死循环
    if (String(src || "").indexOf("data:") === 0) {
      if (item) item._thumbFailed = true;
      thumbShowPlaceholder(img);
      return;
    }
    const fb = item ? (item.thumb || item.file || "") : "";
    // ① 文件确实已被删掉：直接占位图标，不无限转圈
    if (fb && NODEIO && NODEIO.fs && !isNetPath(fb)) {
      try {
        if (!NODEIO.fs.existsSync(String(fb))) {
          if (item) item._thumbFailed = true;
          thumbShowPlaceholder(img);
          return;
        }
      } catch (eEx) {}
    }
    // ② 立刻试 Node 直读兜底（同步、毫秒级、不经过 PS）
    if (item && fb) {
      const du = _thumbData[item.id] || nodeFileDataUrl(fb);
      if (du) {
        _thumbData[item.id] = du;
        thumbLoad(img, du, item);
        return;
      }
    }
    // ③ 退避重试；用尽后再试一次 PS base64 兜底，仍失败才占位图标
    const n = Number(img.dataset.retry || 0);
    if (n >= THUMB_RETRY_DELAYS.length) {
      if (hostReady && item) {
        loadThumbFallback(item, img).then(function (ok) {
          if (!ok) { if (item) item._thumbFailed = true; thumbShowPlaceholder(img); }
        });
      } else {
        if (item) item._thumbFailed = true;
        thumbShowPlaceholder(img);
      }
      return;
    }
    img.dataset.retry = String(n + 1);
    const delay = THUMB_RETRY_DELAYS[n];
    if (img._thumbTimer) clearTimeout(img._thumbTimer);
    img._thumbTimer = setTimeout(function () {
      img._thumbTimer = null;
      if (!img.parentNode || !img.classList.contains("thumb-pending")) return;
      // 每次重试前都再探一次 Node（文件可能刚同步/生成好）
      const f2 = item ? (item.thumb || item.file || "") : "";
      if (item && f2) {
        const du2 = _thumbData[item.id] || nodeFileDataUrl(f2);
        if (du2) { _thumbData[item.id] = du2; thumbLoad(img, du2, item); return; }
      }
      thumbLoad(img, src, item);
    }, delay);
  }
  function thumbLoadNext() {
    while (_thumbLoading < THUMB_LOAD_CAP && _thumbQueue.length) {
      const job = _thumbQueue.shift();
      const img = job.img;
      if (!img) continue;
      delete img.dataset.queued;
      if (!img.parentNode) continue;
      // 已经在显示同一张图 → 不再重复解码（DOM 缓存复用时会大量走到这里）
      if (img.dataset.lastSrc === job.src && img.getAttribute("src") && !img.classList.contains("thumb-pending")) continue;
      _thumbLoading++;
      // 用 onload/onerror 属性而不是 addEventListener：同一张 img 反复入队
      // （补生成缩略图后替换）不会累积重复监听；onload/onerror 各自独立处理
      img.onload = function () {
        _thumbLoading--;
        if (img._thumbTimer) { clearTimeout(img._thumbTimer); img._thumbTimer = null; }
        img.dataset.retry = "";
        img.dataset.failed = "";
        delete img.dataset.fb;
        img.classList.remove("thumb-pending");
        img.classList.remove("thumb-none");
        const ld = thumbLoadingBar(img);
        if (ld) ld.hidden = true;
        thumbLoadNext();
      };
      img.onerror = function () {
        _thumbLoading--;
        thumbHandleError(img, job.item || img._thumbItem, job.src);
        thumbLoadNext();
      };
      img.dataset.lastSrc = job.src;
      thumbBeginLoading(img);
      img.src = job.src;
    }
  }
  function thumbLoad(img, src, item) {
    if (!img || !src) return;
    if (item) img._thumbItem = item;
    img._thumbSrc = src;
    if (img.dataset.lastSrc === src && img.getAttribute("src") && !img.classList.contains("thumb-pending")) return;   // 已在显示
    if (img.dataset.queued === src) return;                                                                        // 同源已在队列
    img.dataset.queued = src;
    thumbBeginLoading(img);
    _thumbQueue.push({ img: img, src: src, item: item || img._thumbItem });
    thumbLoadNext();
  }
  // 宿主/PS 就绪后：把还在等或已失败待重试的缩略图立刻再催一遍，不用等下一次重绘
  function wakePendingThumbs() {
    if (!grid) return;
    const imgs = grid.querySelectorAll("img.card-thumb.thumb-pending");
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      if (img.getAttribute("src") || img.dataset.queued) continue;
      const item = img._thumbItem;
      const src = img._thumbSrc || img.dataset.src || (item ? thumbFor(item) : "");
      if (!src) continue;
      if (img._thumbTimer) { clearTimeout(img._thumbTimer); img._thumbTimer = null; }
      if (item) {
        const f = item.thumb || item.file || "";
        const du = _thumbData[item.id] || (f ? nodeFileDataUrl(f) : "");
        if (du) { _thumbData[item.id] = du; thumbLoad(img, du, item); continue; }
      }
      if (img.dataset.failed === "1") { delete img.dataset.lastSrc; thumbLoad(img, src, item); }
    }
  }
  function getLazyObserver() {
    // 老 CEP（Chromium <51）没 IntersectionObserver，返回 null 让卡片走立即加载分支
    if (typeof IntersectionObserver === "undefined") return null;
    if (!lazyObserver) {
      lazyObserver = new IntersectionObserver((entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const img = e.target;
          const it = img._thumbItem;
          const src = (it && thumbFor(it)) || img.dataset.src;
          if (src) thumbLoad(img, src, it);  // 入队限并发，而不是一次性全部设 src
          lazyObserver.unobserve(img);     // 加载过就不再观察
        }
      }, { root: grid, rootMargin: "400px 0px" });
    }
    return lazyObserver;
  }

  // 缺缩略图 psd 的后台补生成（32.3.15 起优先走 Node，不碰 PS）
  // ① 先读 PSD 文件头里内嵌的缩略图（8BIM 资源 1033/1036，默认「最大化兼容性」保存的 PSD 都有）：
  //    只读几十字节的头 + 一小段 JPEG，约 5~10ms，完全不打开文档、不抢 PS 主线程。
  // ② 只有没内嵌缩略图的 PSD 才回落到 PSL_EnsureThumb（开文档、合并、裁剪，几百毫秒）。
  //    老链路对上百个素材就是几分钟的窗口闪烁，现在绝大多数素材一次都不会碰 PS。
  const THUMB_GEN_GAP = 1000;      // PS 回落链路：相邻两次生成的最小间隔（ms）
  let _genQueue = [];
  let _genBusy = false;

  // PSD 配套缩略图命名（须与 hostscript 的 PSL_EnsureThumb / _pslFindThumb 一致）：
  //   X.psd → X_t.png；X_<时间戳>.psd → X_t_<时间戳>.png
  function thumbPathFor(file) {
    const p = String(file == null ? "" : file).replace(/\\/g, "/");
    const slash = p.lastIndexOf("/");
    const dot = p.lastIndexOf(".");
    const stem = dot > slash ? p.slice(0, dot) : p;
    const dir = stem.slice(0, stem.lastIndexOf("/") + 1);
    const base = stem.slice(stem.lastIndexOf("/") + 1);
    const m = /^(.+)_(\d+)$/.exec(base);
    return m ? dir + m[1] + "_t_" + m[2] + ".png" : stem + "_t.png";
  }

  // 判断 item.thumb 是否确实可能是这个 PSD 的配套缩略图（只比命名，不读盘）：
  //   X.psd ↔ X_t.png；X_<ts>.psd ↔ X_t_<ts±容差>.png
  // 用于识别旧版本“同前缀任意一张”配对落下的错图，避免继续显示别人的缩略图。
  function psdThumbIsPlausible(psdFile, thumbFile) {
    const p = String(psdFile == null ? "" : psdFile).replace(/\\/g, "/");
    const t = String(thumbFile == null ? "" : thumbFile).replace(/\\/g, "/");
    if (!t) return true;
    if (!/\.psd$/i.test(p) || !/\.png$/i.test(t)) return false;
    const pi = p.lastIndexOf("/"), ti = t.lastIndexOf("/");
    if (pi < 0 || ti < 0) return false;
    if (p.slice(0, pi).toLowerCase() !== t.slice(0, ti).toLowerCase()) return false;
    const pb = p.slice(pi + 1).replace(/\.psd$/i, "");
    const tb = t.slice(ti + 1).replace(/\.png$/i, "");
    if (tb.toLowerCase() === (pb + "_t").toLowerCase()) return true;
    const pm = /^(.+)_(\d+)$/.exec(pb);
    const tm = /^(.+)_t_(\d+)$/.exec(tb);
    if (!pm || !tm || pm[1].toLowerCase() !== tm[1].toLowerCase()) return false;
    return Math.abs(Number(pm[2]) - Number(tm[2])) <= THUMB_PAIR_TOLERANCE_MS;
  }

  // 从 PSD 二进制里取内嵌缩略图；读不到返回 null（不是 PSD / 没内嵌 / 格式不认识）
  function readPsdEmbeddedThumb(file) {
    if (!NODEIO || !NODEIO.fs) return null;
    const fs = NODEIO.fs;
    let fd = null;
    try {
      fd = fs.openSync(file, "r");
      const head = Buffer.alloc(26);
      if (fs.readSync(fd, head, 0, 26, 0) < 26) return null;
      if (head.toString("ascii", 0, 4) !== "8BPS") return null;   // PSD/PSB 文件签名
      const four = Buffer.alloc(4);
      // 跳过「颜色模式数据」区：26 字节头 + 4 字节长度 + 数据
      fs.readSync(fd, four, 0, 4, 26);
      let off = 30 + four.readUInt32BE(0);
      // 「图像资源」区起点
      fs.readSync(fd, four, 0, 4, off);
      const irLen = four.readUInt32BE(0);
      const irEnd = off + 4 + irLen;
      off += 4;
      const idb = Buffer.alloc(2), nlen = Buffer.alloc(1), szb = Buffer.alloc(4);
      while (off + 12 <= irEnd) {
        // 不校验资源块签名：Photoshop 会写少量 "MeSa" 签名的块，按 8BIM 严格判断会提前中断
        fs.readSync(fd, idb, 0, 2, off + 4);
        const id = idb.readUInt16BE(0);
        fs.readSync(fd, nlen, 0, 1, off + 6);
        let p = off + 6 + 1 + nlen[0];
        if ((nlen[0] + 1) % 2) p += 1;                             // Pascal 串按偶数对齐
        fs.readSync(fd, szb, 0, 4, p);
        const size = szb.readUInt32BE(0);
        const dataStart = p + 4;
        if (dataStart + size > irEnd + 2) return null;             // 越界说明块结构坏了，放弃
        if ((id === 1033 || id === 1036) && size > 68 && size < 2 * 1024 * 1024) {
          // 缩略图资源前 28 字节是（format/width/height/widthBytes/totalSize/
          // compressedSize/bitsPerPixel/planes）头，之后才是图像数据（多为 JPEG）
          const body = size - 28;
          const buf = Buffer.alloc(body);
          fs.readSync(fd, buf, 0, body, dataStart + 28);
          if (buf[0] === 0xFF && buf[1] === 0xD8) return { buf: buf, mime: "image/jpeg" };
          if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E) return { buf: buf, mime: "image/png" };
          return null;
        }
        off = dataStart + size + (size % 2);
      }
      return null;
    } catch (e) {
      return null;
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch (e2) {} }
    }
  }

  // JPEG/PNG 字节 → 120px 内的 PNG data URL（卡片缩略图统一 PNG，与 _t.png 命名一致）
  function bufToThumbPng(buf, mime) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      try {
        const img = new Image();
        img.onload = function () {
          try {
            const m = Math.max(img.width, img.height) || 1;
            const s = Math.min(1, 120 / m);
            const c = document.createElement("canvas");
            c.width = Math.max(1, Math.round(img.width * s));
            c.height = Math.max(1, Math.round(img.height * s));
            c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
            done(c.toDataURL("image/png"));
          } catch (e) { done(""); }
        };
        img.onerror = function () { done(""); };
        img.src = "data:" + mime + ";base64," + buf.toString("base64");
      } catch (e) { done(""); }
    });
  }

  // PSD 头里的通道数 > 3（RGB + alpha / 透明通道）：内嵌预览 JPEG 会把透明区域合成成白色，
  // 这种素材不能走 Node 内嵌预览补图/重建，必须交给 Photoshop 渲染透明底 PNG
  function psdHasAlphaChannel(file) {
    if (!NODEIO || !NODEIO.fs) return false;
    try {
      const fd = NODEIO.fs.openSync(file, "r");
      const b = Buffer.alloc(26);
      const n = NODEIO.fs.readSync(fd, b, 0, 26, 0);
      NODEIO.fs.closeSync(fd);
      if (n < 26 || b.toString("ascii", 0, 4) !== "8BPS") return false;
      return b.readUInt16BE(12) > 3;
    } catch (e) { return false; }
  }

  // 粗查 PNG 是否有透明像素：true=有透明，false=全不透明，null=读不了/格式不支持
  // 只用于 v33.4.1 自动识别旧版用白底内嵌预览重建过的透明素材缩略图
  function pngHasTransparency(file) {
    if (!NODEIO || !NODEIO.fs || !NODEIO.zlib) return null;
    try {
      const b = NODEIO.fs.readFileSync(file);
      if (b.length < 33 || b[0] !== 0x89 || b.toString("ascii", 1, 4) !== "PNG") return null;
      const width = b.readUInt32BE(16), height = b.readUInt32BE(20);
      const bitDepth = b[24], colorType = b[25];
      if (bitDepth !== 8 || b[28] !== 0 || width <= 0 || height <= 0) return null;
      const ch = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
      if (!ch) return null;
      let off = 8; const idat = [];
      while (off + 8 <= b.length) {
        const len = b.readUInt32BE(off);
        const typ = b.toString("ascii", off + 4, off + 8);
        if (typ === "IDAT") idat.push(b.subarray(off + 8, off + 8 + len));
        if (typ === "IEND") break;
        off += 12 + len;
      }
      if (!idat.length) return null;
      const raw = NODEIO.zlib.inflateSync(Buffer.concat(idat));
      const stride = width * ch;
      if (raw.length < (stride + 1) * height) return null;
      if (ch === 1 || ch === 3) return false;   // 无 alpha 通道 = 全不透明
      let prev = Buffer.alloc(stride), cur = Buffer.alloc(stride), pos = 0;
      for (let y = 0; y < height; y++) {
        const ft = raw[pos++];
        for (let x = 0; x < stride; x++) {
          const v = raw[pos++];
          const a = x >= ch ? cur[x - ch] : 0;
          const bb = prev[x];
          const c = x >= ch ? prev[x - ch] : 0;
          let out;
          if (ft === 0) out = v;
          else if (ft === 1) out = (v + a) & 255;
          else if (ft === 2) out = (v + bb) & 255;
          else if (ft === 3) out = (v + ((a + bb) >> 1)) & 255;
          else if (ft === 4) {
            const p = a + bb - c;
            const pa = Math.abs(p - a), pb = Math.abs(p - bb), pc = Math.abs(p - c);
            out = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? bb : c)) & 255;
          } else return null;
          cur[x] = out;
        }
        const alphaOff = ch === 4 ? 3 : 1;   // RGBA / Gray+Alpha
        for (let x = alphaOff; x < stride; x += ch) {
          if (cur[x] < 250) return true;
        }
        const t = prev; prev = cur; cur = t;
      }
      return false;
    } catch (e) { return null; }
  }

  // 用 Node 给不透明 PSD 补缩略图（成功返回 png 路径，失败返回 ""）
  // 带透明通道的 PSD 直接返回 ""，由调用方回落 Photoshop 生成透明底 PNG
  function nodeEnsureThumb(it) {
    return new Promise((resolve) => {
      try {
        if (!NODEIO || !it.file || !/\.psd$/i.test(it.file)) return resolve("");
        const target = thumbPathFor(it.file);
        try { if (NODEIO.fs.existsSync(target)) return resolve(target); } catch (e0) {}
        if (psdHasAlphaChannel(it.file)) return resolve("");
        const emb = readPsdEmbeddedThumb(it.file);
        if (!emb) return resolve("");
        bufToThumbPng(emb.buf, emb.mime).then((dataUrl) => {
          if (!dataUrl) return resolve("");
          const b64 = String(dataUrl).split(",")[1] || "";
          if (!b64) return resolve("");
          try {
            NODEIO.fs.writeFileSync(target, Buffer.from(b64, "base64"));
            resolve(target);
          } catch (e2) { resolve(""); }
        }).catch(() => resolve(""));
      } catch (e) { resolve(""); }
    });
  }

  // 处理一条补图任务：先 Node（via=node，快，不依赖 PS），Node 拿不到且宿主未就绪时
  // 先挂起（via=wait，等 hostReady 后再走 PS 兜底），最后才回落 PS（via=ps，慢）
  const _deferredThumbs = [];
  function genOne(it) {
    // 网络盘素材：补图要么开网络 PSD（极慢），要么同步 stat 卡面板，直接跳过
    if (isNetPath(it.file)) return Promise.resolve({ path: "", via: "node" });
    return nodeEnsureThumb(it).then((p) => {
      if (p) return { path: p, via: "node" };
      if (!hostReady) return { path: "", via: "wait" };
      return evalScript("PSL_EnsureThumb('" + esc(it.file) + "')").then((r) => {
        return { path: r.indexOf("OK:") === 0 ? r.slice(3) : "", via: "ps" };
      }).catch(() => ({ path: "", via: "ps" }));
    });
  }

  // 补图失败：若卡片还在“正在加载...”，换成占位图标（不是破图），并记住本会话不再重试
  function applyNoThumb(it) {
    if (!it) return;
    it._thumbFailed = true;
    // 清掉视图缓存里可能仍处于“正在加载”的旧节点，下次渲染按 _thumbFailed 直接出占位图标
    try { cacheClearAll(); } catch (e) {}
    if (!grid) return;
    const img = grid.querySelector('.card[data-id="' + it.id + '"] .card-thumb');
    if (img && img.classList.contains("thumb-pending")) thumbShowPlaceholder(img);
  }

  function applyGeneratedThumb(it, path) {
    it.thumb = path;
    delete it._thumbFailed;
    delete _thumbData[it.id];
    saveState();
    scheduleIndexWrite();
    const img = grid.querySelector('.card[data-id="' + it.id + '"] .card-thumb');
    if (img) {
      const u = fileUrl(it.thumb);
      img._thumbItem = it;
      img._thumbSrc = u;
      img.dataset.src = u;
      delete img.dataset.fb;
      delete img.dataset.lastSrc;
      delete img.dataset.queued;
      img.dataset.retry = "";
      img.classList.remove("thumb-none");
      thumbBeginLoading(img);
      thumbLoad(img, u, it);
    }
  }

  function dropQueuedThumbJobs(img) {
    for (let i = _thumbQueue.length - 1; i >= 0; i--) {
      if (_thumbQueue[i] && _thumbQueue[i].img === img) _thumbQueue.splice(i, 1);
    }
  }

  // 把新的缩略图源立即刷到当前卡片上（跳过懒加载队列里的旧任务和旧缓存）
  function applyThumbDom(it, src) {
    if (!grid || !it || !src) return;
    const img = grid.querySelector('.card[data-id="' + it.id + '"] .card-thumb');
    if (!img) return;
    dropQueuedThumbJobs(img);
    if (img._thumbTimer) { clearTimeout(img._thumbTimer); img._thumbTimer = null; }
    img._thumbItem = it;
    img._thumbSrc = src;
    img.dataset.src = src;
    delete img.dataset.fb;
    delete img.dataset.failed;
    delete img.dataset.lastSrc;
    delete img.dataset.queued;
    img.dataset.retry = "";
    img.classList.remove("thumb-none");
    thumbLoad(img, src, it);
  }

  // 素材右键「重建缩略图」：强制让 Photoshop 重新渲染该 PSD 的真实外观（保留透明底），
  // 不能用 PSD 内嵌 JPEG 预览（它会把透明区域合成成白底），覆盖旧图并清掉旧缓存
  async function rebuildItemThumb(id) {
    const it = state.items.find((i) => i.id === id);
    if (!it || !it.file) { toast("素材不存在", true); return; }
    if (MOCK) { toast("演示模式无需重建缩略图"); return; }

    const isPsd = /\.psd$/i.test(it.file);
    const sel = '.card[data-id="' + it.id + '"] .card-thumb';
    const oldImg = grid ? grid.querySelector(sel) : null;
    if (oldImg) thumbBeginLoading(oldImg);

    let path = "", errMsg = "";
    try {
      if (isPsd) {
        if (!await needHost()) errMsg = "PS 联动未就绪，请重开面板后重试";
        else {
          const r = await evalScript("PSL_EnsureThumb('" + esc(it.file) + "', true)");
          const p = payload(r);
          if (p && /\.png$/i.test(p)) path = p;
        }
        if (!path && !errMsg) errMsg = "PS 重建缩略图失败";
      } else {
        // 图片素材的缩略图就是原图本身，只需丢掉旧缓存重新加载
        path = it.file;
      }
    } catch (e) {
      errMsg = e && e.message ? e.message : String(e);
    }

    if (!path) {
      if (oldImg) {
        const back = thumbFor(it);
        if (back) thumbLoad(oldImg, back, it); else thumbShowPlaceholder(oldImg);
      }
      toast("重建缩略图失败：" + (errMsg || "未知原因"), true);
      return;
    }

    const normPath = _nrm(path);
    if (isPsd) it.thumb = normPath;
    delete it._thumb;
    delete it._thumbFailed;
    delete it._thumbQueued;
    const fresh = NODEIO ? nodeFileDataUrl(isPsd ? normPath : (it.thumb || it.file)) : "";
    if (fresh) _thumbData[it.id] = fresh; else delete _thumbData[it.id];
    saveState();
    scheduleIndexWrite();
    applyThumbDom(it, fresh || (fileUrl(isPsd ? it.thumb : it.file) + (isPsd ? "?r=" + Date.now() : "")));
    toast(isPsd ? "缩略图已重建" : "已刷新缩略图");
  }

  // 旧版 v33.4.0 的「重建缩略图」/自动补图用的是 PSD 白底内嵌预览，会把透明 PSD 的缩略图
  // 弄成不透明白底。v33.4.1 启动后一次性找出这种图（带 alpha 通道的 PSD + 全不透明 PNG +
  // 缩略图明显晚于 PSD 保存时间），交给 Photoshop 重新渲染透明底缩略图并覆盖。
  function isOpaqueAlphaThumbToRepair(it) {
    if (!NODEIO || !NODEIO.zlib || !it || !it.file || !it.thumb) return false;
    if (!/\.psd$/i.test(it.file) || !/\.png$/i.test(it.thumb)) return false;
    if (isNetPath(it.file)) return false;
    if (!psdHasAlphaChannel(it.file)) return false;
    let stP = null, stT = null;
    try {
      stP = NODEIO.fs.statSync(it.file);
      stT = NODEIO.fs.statSync(it.thumb);
    } catch (e) { return false; }
    if (stT.mtimeMs - stP.mtimeMs <= 6 * 3600 * 1000) return false;
    return pngHasTransparency(it.thumb) === false;
  }

  async function repairOpaqueAlphaThumbs() {
    if (MOCK || !isCEP || !hostReady || !NODEIO || !NODEIO.zlib) return;
    const flag = "psl.thumbAlphaFix.v3341";
    try { if (localStorage.getItem(flag) === "1") return; } catch (e0) {}
    const targets = state.items.filter(isOpaqueAlphaThumbToRepair);
    if (!targets.length) {
      try { localStorage.setItem(flag, "1"); } catch (e1) {}
      return;
    }
    console.log("[MuMu助手] 修复透明底缩略图: " + targets.length + " 张");
    let restored = 0, fail = 0;
    for (let i = 0; i < targets.length; i++) {
      const it = targets[i];
      try {
        setSyncPill("修复透明缩略图 " + (i + 1) + "/" + targets.length + "…");
        const r = await evalScript("PSL_EnsureThumb('" + esc(it.file) + "', true)");
        const p = payload(r);
        if (!p || !/\.png$/i.test(p)) throw new Error(String(p || "未返回缩略图路径"));
        const norm = _nrm(p);
        it.thumb = norm;
        delete it._thumb;
        delete it._thumbFailed;
        delete it._thumbQueued;
        const fresh = nodeFileDataUrl(norm);
        if (fresh) _thumbData[it.id] = fresh; else delete _thumbData[it.id];
        applyThumbDom(it, fresh || (fileUrl(norm) + "?r=" + Date.now()));
        saveState();
        scheduleIndexWrite();
        // 只有确实渲染出透明像素才提示“恢复”；有些 PSD 本身画面就是不透明的
        if (pngHasTransparency(norm) === true) restored++;
      } catch (e) {
        fail++;
        console.warn("[MuMu助手] 透明缩略图修复失败:", it.file, e);
      }
      if (i < targets.length - 1) await new Promise((res) => setTimeout(res, 700));
    }
    try { setSyncPill(null); } catch (e2) {}
    if (restored > 0) toast("已恢复 " + restored + " 张透明底缩略图");
    if (fail === 0) {
      try { localStorage.setItem(flag, "1"); } catch (e3) {}
    }
  }

  function thumbGenNext() {
    if (_genBusy || !_genQueue.length) return;
    _genBusy = true;
    const it = _genQueue.shift();
    genOne(it).then((r) => {
      if (r.path) applyGeneratedThumb(it, r.path);
      else if (r.via === "wait") _deferredThumbs.push(it);
      else applyNoThumb(it);
      _genBusy = false;
      if (!_genQueue.length) return;
      // Node 链路纯本地读，几乎瞬时；回落 PS 的那一条要等 1 秒，别打断用户做图
      setTimeout(thumbGenNext, r.via === "ps" ? THUMB_GEN_GAP : 20);
    }).catch(() => {
      _genBusy = false;
      if (_genQueue.length) setTimeout(thumbGenNext, 200);
    });
  }
  // hostReady 后：把之前因 PS 未就绪挂起的补图任务重新入队走 PS 兜底
  function flushDeferredThumbs() {
    if (!hostReady || !_deferredThumbs.length) return;
    const arr = _deferredThumbs.splice(0);
    for (const it of arr) { it._thumbQueued = false; }
    for (const it of arr) ensureThumbs([it]);
  }
  function ensureThumbs(items) {
    if (MOCK) return;
    // Node 直读 PSD 内嵌图完全不经过 PS：就算 hostReady 还没就绪也先补图，不等 PS 握手；
    // 只有 Node 补不出来、需要回落 PSL_EnsureThumb（在 PS 里开文档）时才要求 hostReady
    for (const it of items) {
      if (it._thumbQueued || it.thumb || it._thumbFailed || !it.file) continue;
      if (!/\.psd$/i.test(it.file)) continue;
      it._thumbQueued = true;   // 入队即标记：本次会话不再重复排队（失败走占位图标）
      _genQueue.push(it);
    }
    thumbGenNext();
  }

  // 磁盘存在性校验防抖：搜索/排序/切分类都会触发 renderGrid，
  // 没防抖时每次渲染都立刻发一轮 PSL_CheckFiles 桥接调用，旧版 PS 上明显卡顿
  let _verifyTimer = null;
  function scheduleVerify() {
    clearTimeout(_verifyTimer);
    _verifyTimer = setTimeout(verifyView, 350);
  }

  // 渲染序号：分批渲染期间若发生了新的完整渲染，旧批次直接丢弃
  let _renderToken = 0;

  // 当前视图的过滤 + 排序（renderGrid 与拖拽重排共用同一份顺序）
  // 排序规则：加星置顶永远在最前；组内按 sortKey（manual=手动顺序 / time / name / size）
  function computeSortedView() {
    const term = searchTerm.trim().toLowerCase();
    const isTrash = filterCat === TRASH_VIEW;
    const isWelcome = filterCat === "";   // 欢迎界面：无上次分类时显示
    // 全库搜索：开着「全库」且有搜索词时，不受当前分类限制
    const isGlobal = !isTrash && !isWelcome && !!settings.globalSearch && !!term;

    // 分类 id→对象 缓存：搜索过滤/卡片渲染里不再反复 find（O(N×C) → O(N)）
    const catById = {};
    for (const c of state.categories) catById[c.id] = c;

    let items = isTrash ? state.trash.slice() : state.items.slice();
    if (!isTrash && !isWelcome && !isGlobal) {
      items = items.filter((i) => i.categoryId === filterCat);
    }
    if (term) {
      items = items.filter((i) => {
        const cn = isTrash
          ? (i.fromCatName || "")
          : ((catById[i.categoryId] || {}).name || "");
        return (i.name || "").toLowerCase().indexOf(term) >= 0 ||
               cn.toLowerCase().indexOf(term) >= 0;
      });
    }
    items.sort((a, b) => {
      // 回收站视图：固定按删除时间（不参与手动排序/置顶）
      if (isTrash) {
        const sign = settings.sortDir === "asc" ? 1 : -1;
        return ((a.deletedAt || 0) - (b.deletedAt || 0)) * sign;
      }
      // 加星置顶：星星永远排在最前面
      const sa = a.starred ? 1 : 0, sb = b.starred ? 1 : 0;
      if (sa !== sb) return sb - sa;
      const key = settings.sortKey || "manual";
      const dir = settings.sortDir || "desc";
      const sign = dir === "asc" ? 1 : -1;
      if (key === "manual") {
        // 手动排序：order 大者在前（新建时 order=Date.now()，新素材自动排最前；
        // 拖拽后重写 order 保持视觉顺序）
        return (b.order || 0) - (a.order || 0);
      }
      let cmp = 0;
      if (key === "name") {
        cmp = (a.name || "").localeCompare(b.name || "", "zh-Hans-CN");
      } else if (key === "size") {
        cmp = (a.size || 0) - (b.size || 0);
      } else {                                          // time（默认）
        cmp = (a.createdAt || 0) - (b.createdAt || 0);
      }
      return cmp * sign;
    });
    return { items: items, isTrash: isTrash, isWelcome: isWelcome, catById: catById, isGlobal: isGlobal };
  }

  /* 视图缓存（32.3.0）
     以前每次切分类都 grid.innerHTML="" 把一百多张卡片全部重造一遍
     （每张一次 innerHTML 解析 + 重新绑定 4~6 个监听 + 重放入场动画）。
     现在把「离开视图时的节点」按签名存起来，切回同一视图直接 append 复用，
     切分类从 40~80ms 降到 5ms 以内，且完全没有动画闪烁。
     签名里带上 starred / missing / name / thumb，任何卡片内容变化都会自动失效重建。 */
  const _viewCache = new Map();
  const VIEW_CACHE_MAX = 4;
  // 32.3.15：缓存上限从"几个视图"改成"累计多少张卡片"。
  // 只按视图数封顶时，4 个大分类（每个几百张）会让几万个 DOM 节点常驻内存，
  // PS 开一整天不下来；按卡片数封顶后，小分类照样秒切，大分类不占内存。
  const VIEW_CACHE_MAX_CARDS = 800;
  let _viewCacheCards = 0;
  let _gridCacheKey = "";
  function cacheStoreView(key, nodes) {
    _viewCache.set(key, nodes);
    _viewCacheCards += nodes.length;
    while ((_viewCache.size > VIEW_CACHE_MAX || _viewCacheCards > VIEW_CACHE_MAX_CARDS) && _viewCache.size > 1) {
      const oldest = _viewCache.keys().next().value;
      if (oldest === key) break;                 // 别把刚存的自己淘汰掉
      const gone = _viewCache.get(oldest) || [];
      _viewCacheCards -= gone.length;
      _viewCache.delete(oldest);
    }
  }
  function cacheClearAll() {
    _viewCache.clear();
    _viewCacheCards = 0;
    _gridCacheKey = "";
  }
  function viewSignature(items, isTrash, isGlobal, catById) {
    const parts = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      // 全库搜索时卡片上多显示一行分类名，分类改名也要让缓存失效
      const cn = isGlobal ? "\u0002" + (((catById || {})[it.categoryId] || {}).name || "") : "";
      parts.push(it.id + "\u0002" + (it.starred ? 1 : 0) + (missingIds.has(it.id) ? 1 : 0) + "\u0002" + it.name + "\u0002" + (it.thumb || "") + cn);
    }
    return (isTrash ? "T" : "A") + (isGlobal ? "G" : "") + "|" + (settings.clickMode || "single") + "|" + parts.join("\u0001");
  }
  // 复用节点时重新挂懒加载（原观察器在每次渲染前都会 disconnect）
  function reobserveLazy(lazy) {
    if (!lazy) return;
    const imgs = grid.querySelectorAll("img.card-thumb[data-src]");
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      // 已加载成功的不再观察；仍在“正在加载...”或还没 src 的（含之前失败的）重新挂观察
      if (img.classList.contains("thumb-pending") || !img.getAttribute("src")) {
        if (!img.dataset.queued) lazy.observe(img);
      }
    }
  }

  function renderGrid(keepScroll) {
    const token = ++_renderToken;
    // 拖拽重排/置顶等场景传入 keepScroll：渲染完成后恢复滚动位置，避免视野跳到别处
    const prevScroll = keepScroll ? grid.scrollTop : 0;
    const v = computeSortedView();
    const items = v.items, isTrash = v.isTrash, isWelcome = v.isWelcome, catById = v.catById, isGlobal = v.isGlobal;

    currentCatName.textContent = isTrash ? "回收站"
      : isWelcome ? "欢迎使用"
      : isGlobal ? "全库搜索"
      : (catById[filterCat] || {}).name || "图层";
    if (isTrash) {
      // 回收站头部顺带显示占用体积，方便判断该不该清
      let bytes = 0;
      for (let i = 0; i < items.length; i++) bytes += Number(items[i].size) || 0;
      itemCount.textContent = items.length + " 项 · " + fmtSize(bytes);
    } else {
      itemCount.textContent = items.length;
    }
    pruneSelection(items);

    // 回收站视图：底部按钮变身「清空回收站」（红色）；普通视图：恢复为「添加入库」
    // 只在模式变化时重写 innerHTML（每次渲染都重写会无谓触发 DOM 重建）
    const btnMode = isTrash ? "trash" : "normal";
    if (btnMode !== _saveBtnMode) {
      _saveBtnMode = btnMode;
      if (isTrash) {
        saveBtn.className = "btn-danger block";
        saveBtn.title = "彻底删除回收站里的全部素材，无法恢复";
        saveBtn.innerHTML = "清空回收站";
      } else {
        saveBtn.className = "btn-primary block";
        saveBtn.title = "把 PS 中选中的图层存入当前分类";
        saveBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M12 3v12m0-12 4 4m-4-4-4 4M5 21h14"/></svg>\n        添加入库';
      }
    }

    const sig = viewSignature(items, isTrash, isGlobal, catById);

    // 先把当前视图的节点存档（不销毁），切回来直接复用
    if (_gridCacheKey && grid.childNodes.length) {
      const arch = Array.prototype.slice.call(grid.childNodes);
      // 单个视图就超过总预算（几百张的大分类）：不缓存，免得一次吃光内存
      if (arch.length <= VIEW_CACHE_MAX_CARDS) cacheStoreView(_gridCacheKey, arch);
    }
    const cachedNodes = (!isWelcome && items.length) ? _viewCache.get(sig) : null;

    grid.innerHTML = "";
    // 大列表关闭入场动画，旧版 CEP 上明显更流畅
    // 阈值从 120 降到 40：60 张卡片同时播放 0.22s 动画，在老 CEP 上就是掉帧源
    grid.classList.toggle("no-anim", items.length > 40);
    if (lazyObserver) { try { lazyObserver.disconnect(); } catch (e) {} }
    const lazy = getLazyObserver();
    // 欢迎界面：隐藏 grid + emptyState，单独显示 welcomeState
    if (isWelcome) {
      emptyState.style.display = "none";
      welcomeState.hidden = false;
      grid.style.display = "none";
    } else {
      welcomeState.hidden = true;
      grid.style.display = "";
      emptyState.style.display = items.length ? "none" : "flex";
    }
    if (isTrash) {
      emptyTitle.textContent = "回收站是空的";
      emptyHint.innerHTML = "删除的素材会先放到这里<br>可以随时还原回原来的分类";
    } else if (isGlobal) {
      emptyTitle.textContent = "没有匹配的素材";
      emptyHint.innerHTML = "全库搜索没找到「" + escapeHtml(searchTerm.trim()) + "」<br>换个关键词，或关掉「全库」只搜当前分类";
    } else if (!isWelcome) {
      emptyTitle.textContent = "还没有保存的图层";
      emptyHint.innerHTML = "在 PS 中选中图层后点下方按钮收藏<br>也可以直接把图片文件拖进这里";
    }

    const single = settings.clickMode !== "double";
    const o = { isTrash: isTrash, single: single, lazy: lazy, catById: catById, showCat: isGlobal };

    if (cachedNodes) {
      // 命中缓存：直接复用节点，不重建、不重放入场动画
      grid.classList.add("no-anim");
      const frag = document.createDocumentFragment();
      for (let k = 0; k < cachedNodes.length; k++) frag.appendChild(cachedNodes[k]);
      grid.appendChild(frag);
      _gridCacheKey = sig;
      reobserveLazy(lazy);
      if (keepScroll) grid.scrollTop = prevScroll;
    } else {
      _gridCacheKey = "";
      // 分批渲染：每批 CHUNK 张卡片后让出主线程，大库（几百张）不卡 UI
      const CHUNK = 80;
      let i = 0;
      const appendChunk = () => {
        if (token !== _renderToken) return;   // 已被更新的渲染取代，丢弃
        const frag = document.createDocumentFragment();
        const end = Math.min(i + CHUNK, items.length);
        for (; i < end; i++) frag.appendChild(buildCard(items[i], o));
        grid.appendChild(frag);
        if (i < items.length) { setTimeout(appendChunk, 0); return; }
        _gridCacheKey = sig;                  // 渲染完成，归属这个签名，离开视图时存档
        // 全部批次渲染完成后再恢复滚动位置（此时内容高度已定型，位置才准确）
        if (keepScroll && token === _renderToken) grid.scrollTop = prevScroll;
      };
      if (items.length && !isWelcome) appendChunk();
      else if (keepScroll) grid.scrollTop = prevScroll;   // 空视图：无卡片可恢复，直接复位
    }

    // 动态计算列数：让卡片均分填满宽度，不留右侧空白
    recalcCols();
    // 复用缓存节点时，多选状态要重新贴到 DOM 上
    syncSelectionDom();

    // 延后校验当前视图素材是否还在磁盘上（防抖，避免频繁渲染时重复发桥接调用）
    scheduleVerify();
    // 缺缩略图的 psd 入后台补生成队列（回收站/欢迎页不触发；切分类/搜索时增量补齐）
    if (!isTrash && !isWelcome) ensureThumbs(items);
  }
  let _saveBtnMode = "";

  /* ============================================================
     多选（32.3.15）
     Ctrl/⌘/Shift + 点击进入多选；一旦有选中项，单击卡片就是勾选（不会误插入）。
     批量操作走宿主批量函数（一次桥接搬完/删完），不逐张往返。
     ============================================================ */
  const selection = new Set();
  let selBar = null, selCountEl = null;      // 在 init 后按需取（HTML 里存在）

  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
    return (n / 1024 / 1024 / 1024).toFixed(2) + " GB";
  }
  function updateSelBar() {
    if (!selBar) selBar = document.getElementById("selBar");
    if (!selCountEl) selCountEl = document.getElementById("selCount");
    if (!selBar) return;
    const n = selection.size;
    selBar.hidden = n === 0;
    if (selCountEl) selCountEl.textContent = "已选 " + n + " 项";
  }
  // 视图变化后清掉已经不在视图里的选中项，避免"选中了看不见的素材"
  function pruneSelection(items) {
    if (!selection.size) return;
    const alive = new Set();
    for (let i = 0; i < items.length; i++) alive.add(items[i].id);
    let changed = false;
    selection.forEach((id) => { if (!alive.has(id)) { selection.delete(id); changed = true; } });
    if (changed) updateSelBar();
  }
  function syncSelectionDom() {
    if (!grid) return;
    const cards = grid.querySelectorAll(".card");
    for (let i = 0; i < cards.length; i++) {
      cards[i].classList.toggle("selected", selection.has(cards[i].dataset.id));
    }
    updateSelBar();
  }
  function toggleSelect(id, card) {
    if (!id) return;
    if (selection.has(id)) selection.delete(id); else selection.add(id);
    if (card) card.classList.toggle("selected", selection.has(id));
    updateSelBar();
  }
  function clearSelection() {
    if (!selection.size) { updateSelBar(); return; }
    selection.clear();
    syncSelectionDom();
  }

  // 批量动作的分类选择弹窗（动态创建，避免为一个选择框往 HTML 里塞结构）
  function askCategory(title) {
    return new Promise((resolve) => {
      const mask = document.createElement("div");
      mask.className = "modal-mask";
      const list = state.categories.map((c) =>
        '<div class="pick-item" data-cat="' + escapeHtml(c.id) + '">' + escapeHtml(c.name) + '</div>').join("");
      mask.innerHTML = '<div class="modal wide"><h3>' + escapeHtml(title) + '</h3>' +
        '<div class="pick-list">' + list + '</div>' +
        '<div class="modal-actions"><button class="btn-flat" data-act="cancel" type="button">取消</button></div></div>';
      const done = (v) => { try { document.body.removeChild(mask); } catch (e) {} resolve(v); };
      mask.addEventListener("click", (e) => {
        if (e.target === mask) return done(null);
        const it = e.target.closest(".pick-item");
        if (it) return done(it.dataset.cat);
        if (e.target.closest('[data-act="cancel"]')) return done(null);
      });
      document.body.appendChild(mask);
      const first = mask.querySelector(".pick-item");
      if (first) first.focus && first.focus();
    });
  }

  // 批量移动：优先一次宿主调用（PSL_MoveAssets），失败再逐张搬
  async function batchMoveSelected() {
    const ids = Array.from(selection);
    if (!ids.length) return;
    const catId = await askCategory("移动 " + ids.length + " 项到分类");
    if (!catId) return;
    const c = state.categories.find((x) => x.id === catId);
    const items = state.items.filter((i) => selection.has(i.id) && i.categoryId !== catId);
    const skipped = ids.length - items.length;

    if (items.length && !MOCK && hostReady) {
      const spec = items.map((i) => (i.file || "") + "|" + (i.thumb || "")).join("\n");
      let parsed = null;
      try {
        parsed = String(payload(await evalScript(
          'PSL_MoveAssets("' + esc(catPath(catId)) + '","' + esc(spec) + '")', 60000
        ))).split("\n");
      } catch (e) {
        console.warn("[MuMu助手] PSL_MoveAssets 不可用，逐张搬移：", e && e.message);
      }
      if (parsed) {
        for (let i = 0; i < items.length && i < parsed.length; i++) {
          const f = String(parsed[i] || "").split("|");
          if (f[1] === "ERR" || !f[2]) continue;      // 这一条搬失败：保持原分类
          const it = items[i];
          delete scanIndex[it.file];
          if (f[4]) scanIndex[f[2]] = f[4];
          it.file = f[2];
          if (f[3]) it.thumb = f[3]; else delete it.thumb;
          delete it._thumb;
          it.id = it.file;
          it.categoryId = catId;
        }
        // 宿主失败的条目回落到逐张搬（保证最终一致）
        for (const it of items) {
          if (it.categoryId !== catId && it.file) {
            try {
              const ok = await moveItemFiles(it, catPath(catId));
              if (ok) it.categoryId = catId;
            } catch (e2) {}
          }
        }
      } else {
        for (const it of items) {
          try {
            if (await moveItemFiles(it, catPath(catId))) it.categoryId = catId;
          } catch (e3) {}
        }
      }
    }

    const movedCount = items.filter((i) => i.categoryId === catId).length;
    clearSelection();
    saveState();
    scheduleIndexWrite();
    renderAll();
    toast("已移动 " + movedCount + " 项到「" + (c ? c.name : DEFAULT_CAT_NAME) + "」" +
          (skipped ? "（" + skipped + " 项本来就在该分类）" : "") +
          (movedCount < items.length ? "（" + (items.length - movedCount) + " 项搬运失败，仍在原分类）" : ""));
    if (!MOCK && hostReady) runBackgroundSync({ silent: true });
  }

  // 批量加星 / 取消置顶
  async function batchStarSelected() {
    const items = state.items.filter((i) => selection.has(i.id));
    if (!items.length) return;
    const on = items.some((i) => !i.starred) ? 1 : 0;   // 有没点亮的就全点亮，否则全取消
    items.forEach((i) => { i.starred = on; });
    if (!MOCK && hostReady) {
      const spec = items.map((i) => i.file || "").join("|");
      try { await evalScript('PSL_SetStarredBatch("' + esc(spec) + '",' + on + ')', 30000); }
      catch (e) { console.warn("[MuMu助手] 批量加星写入失败：", e && e.message); }
    }
    saveState();
    scheduleIndexWrite();
    clearSelection();
    renderGrid(true);
    toast(on ? "已置顶 " + items.length + " 项" : "已取消置顶 " + items.length + " 项");
  }

  // 批量移入回收站
  async function batchTrashSelected() {
    const ids = Array.from(selection);
    const targets = state.items.filter((i) => selection.has(i.id));
    if (!targets.length) return;
    const ok = await askConfirm("移入回收站", targets.length + " 个素材会移入回收站，可以随时还原。");
    if (!ok) return;

    // 先一次性把文件搬进回收站（PSL_TrashAssets 内部循环，只有一次跨进程往返）
    const moved = {};       // 旧路径 → {file, thumb}
    if (!MOCK && hostReady) {
      const spec = targets.map((i) => (i.file || "") + "|" + (i.thumb || "")).join("\n");
      try {
        const lines = String(payload(await evalScript(
          'PSL_TrashAssets("' + esc(assetRoot()) + '","' + esc(spec) + '")', 60000
        ))).split("\n");
        for (let i = 0; i < targets.length && i < lines.length; i++) {
          const f = String(lines[i] || "").split("|");
          if (f[1] === "ERR" || !f[2]) continue;
          moved[targets[i].id] = { file: f[2], thumb: f[3] || "" };
        }
      } catch (e) {
        console.warn("[MuMu助手] PSL_TrashAssets 不可用，逐张搬移：", e && e.message);
      }
    }

    let n = 0;
    for (const it of targets) {
      const idx = state.items.findIndex((x) => x.id === it.id);
      if (idx < 0) continue;
      const cat = state.categories.find((c) => c.id === it.categoryId);
      const rec = Object.assign({}, it, {
        fromCatId: it.categoryId,
        fromCatName: cat ? cat.name : DEFAULT_CAT_NAME,
        deletedAt: Date.now()
      });
      if (moved[it.id]) {
        delete scanIndex[it.file];
        rec.file = moved[it.id].file;
        if (moved[it.id].thumb) rec.thumb = moved[it.id].thumb; else delete rec.thumb;
        rec.id = rec.file;
        delete rec._thumb;
      } else if (!MOCK && hostReady && it.file) {
        try { await trashItemFiles(rec); } catch (e) {}
      }
      state.items.splice(idx, 1);
      missingIds.delete(it.id);
      state.trash.unshift(rec);
      n++;
    }
    clearSelection();
    saveState();
    scheduleIndexWrite();
    renderAll();
    toast("已移入回收站 " + n + " 项（可还原）");
    if (!MOCK && hostReady) runBackgroundSync({ silent: true });
  }

  function bindSelectionBar() {
    selBar = document.getElementById("selBar");
    if (!selBar) return;
    const on = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
    };
    on("selMove", () => { batchMoveSelected(); });
    on("selStar", () => { batchStarSelected(); });
    on("selDelete", () => { batchTrashSelected(); });
    on("selClear", () => clearSelection());
  }
  bindSelectionBar();


  // 构建单张卡片（从 renderGrid 拆出，便于分批渲染）
  function buildCard(it, o) {
    const isTrash = o.isTrash, single = o.single, lazy = o.lazy;
    const missing = !isTrash && missingIds.has(it.id);
    const card = document.createElement("div");
    card.className = "card" + (isTrash ? " card-trashed" : "") + (missing ? " card-missing" : "") +
                     (!isTrash && selection.has(it.id) ? " selected" : "");
    card.draggable = !isTrash && !missing;
    card.dataset.id = it.id;
    card.title = isTrash
      ? "已删除 · 点「还原」放回原分类 · 右键可彻底删除"
      : missing
        ? "素材文件已删除（在资源管理器里删了）· 右键「移出库」清理记录"
        : (single ? "单击插入到画布" : "双击插入到画布") + " · Ctrl+点击多选 · 右键更多操作 · 拖动可归类";
    const thumb = thumbFor(it);
    const bd = BADGES[it.kind];
    const starBtn = (isTrash || missing)
      ? ""
      : '<button class="card-star' + (it.starred ? " on" : "") + '" title="' +
        (it.starred ? "取消置顶" : "点亮后永远置顶") + '">' +
        '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M12 2.6l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.4l-5.8 3.1 1.1-6.5L2.6 9.4l6.5-.9z"/></svg>' +
      '</button>';
    const badge = isTrash
      ? '<button class="card-restore" title="还原到原分类">↩ 还原</button>'
      : missing
        ? '<span class="card-badge b-miss" title="素材文件已被手动删除（在资源管理器里删了）">缺</span>'
        : (bd ? '<span class="card-badge ' + bd[0] + '" title="' + bd[2] + '">' + bd[1] + '</span>' : "");
    const sub = isTrash ? "原属：" + (it.fromCatName || DEFAULT_CAT_NAME)
      : (o.showCat ? "分类：" + (((o.catById || {})[it.categoryId] || {}).name || DEFAULT_CAT_NAME) : "");
    const missingOverlay = missing
      ? '<div class="card-missing-ov">⚠ 文件已删除</div>' : "";
    card.innerHTML =
      '<button class="card-menu" title="更多操作">' +
        '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="19" cy="12" r="1.6" fill="currentColor"/></svg>' +
      '</button>' +
      starBtn +
      badge +
      '<div class="thumb-wrap"><span class="thumb-loading">正在加载...</span><img class="card-thumb" alt="' + escapeHtml(it.name) + '" draggable="false" /></div>' +
      missingOverlay +
      '<span class="card-drop-bar"></span>' +
      '<div class="card-meta">' +
        '<div class="card-name" title="' + escapeHtml(it.name) + '">' + escapeHtml(it.name) + '</div>' +
        (isTrash ? '<div class="card-cat" title="' + escapeHtml(sub) + '">' + escapeHtml(sub) + '</div>' : "") +
        (!isTrash && sub ? '<div class="card-cat" title="' + escapeHtml(sub) + '">' + escapeHtml(sub) + '</div>' : "") +
      '</div>';

    const img = card.querySelector(".card-thumb");
    img.decoding = "async";   // 解码不阻塞主线程（Chromium 64+；老 CEP 忽略）
    img._thumbItem = it;
    if (thumb) {
      // 加载失败统一由缩略图队列的 onerror 处理（隐藏破图 → Node 直读兜底 → 退避重试 → 占位图标）
      // 懒加载：进视口才真正加载图片。老版本 CEP（无 IntersectionObserver）直接加载。
      if (lazy) {
        img.dataset.src = thumb;
        thumbBeginLoading(img);       // 视口内/外都先显示“正在加载...”，不露空图/破图
        lazy.observe(img);
      } else {
        thumbLoad(img, thumb, it);    // 老 CEP 也走并发队列，避免一次解码几十张大图
      }
    } else if (!MOCK && /\.psd$/i.test(it.file || "") && !it._thumbFailed) {
      // 无缩略图（缺 _t.png 的 psd）：显示“正在加载...”，后台补生成成功后换成真图；
      // 补图失败/不可补时 applyNoThumb 会换回占位图标（不是破图）
      thumbBeginLoading(img);
    } else {
      // 明确没有预览（文件已删/网络盘跳过/补图失败）：占位图标
      thumbShowPlaceholder(img);
    }

    card.querySelector(".card-menu").addEventListener("click", (e) => {
      e.stopPropagation();
      const r = e.currentTarget.getBoundingClientRect();
      openCtx(r.right, r.bottom, it.id);
    });
    card.addEventListener("contextmenu", (e) => {
      e.preventDefault(); e.stopPropagation();
      openCtx(e.clientX, e.clientY, it.id);
    });

    if (isTrash) {
      // 回收站：只能还原 / 彻底删除，不能插入，也不参与拖拽归类
      card.querySelector(".card-restore").addEventListener("click", (e) => {
        e.stopPropagation();
        restoreItem(it.id);
      });
      card.addEventListener("click", (e) => {
        if (e.target.closest(".card-menu") || e.target.closest(".card-restore")) return;
        toast("回收站中的素材需先还原才能插入");
      });
      return card;
    }

    // 文件已删除：不可插入/不可拖拽，引导用户移出库
    if (missing) {
      card.addEventListener("click", (e) => {
        if (e.target.closest(".card-menu")) return;
        toast("素材文件已删除，右键「移出库」可清理这条记录", true);
      });
      return card;
    }

    // 置顶加星（右上角星星）：点亮后永远排最前
    const starEl = card.querySelector(".card-star");
    if (starEl) {
      starEl.addEventListener("click", (e) => {
        e.stopPropagation(); e.preventDefault();
        toggleStar(it);
      });
    }

    // 多选：Ctrl/⌘/Shift + 点击 勾选；已有选中项时单击也是勾选（避免误插入）
    card.addEventListener("click", (e) => {
      if (e.target.closest(".card-menu") || e.target.closest(".card-star")) return;
      if (e.ctrlKey || e.metaKey || e.shiftKey) {
        e.preventDefault();
        toggleSelect(it.id, card);
        return;
      }
      if (selection.size) { toggleSelect(it.id, card); return; }
      if (!single) return;                  // 双击模式：单击不插入
      if (suppressClick) return;
      insertItem(it);
    });
    if (!single) {
      card.addEventListener("dblclick", (e) => {
        if (e.target.closest(".card-menu") || e.target.closest(".card-name")) return;
        insertItem(it);
      });
      card.querySelector(".card-name").addEventListener("dblclick", (e) => {
        e.stopPropagation(); renameItem(it.id);
      });
    }

    card.addEventListener("dragstart", (e) => {
      dragItemId = it.id; dragHandled = false; suppressClick = true;
      clearDropIndicator();
      card.classList.add("dragging");
      e.dataTransfer.setData("text/plain", it.id);
      e.dataTransfer.effectAllowed = "move";
      openCatMenu();          // 自动展开分类，方便直接拖过去归类
    });
    card.addEventListener("dragend", (e) => {
      card.classList.remove("dragging");
      // 清理拖拽排序的插入指示（无论是否成功落点都要清理干净）
      clearDropIndicator();
      if (!dragHandled) {
        const r = app.getBoundingClientRect();
        const outside = e.clientX < r.left || e.clientX > r.right ||
                        e.clientY < r.top || e.clientY > r.bottom;
        if (outside) insertItem(it);   // 拖出面板 = 插入画布
      }
      dragItemId = null;
      closeCatMenu();
      setTimeout(() => { suppressClick = false; }, 60);
    });
    return card;
  }

  /* ============================================================
     置顶加星 + 手动排序（拖拽换位置）
     ============================================================ */
  // 点亮/熄灭星星：立即置顶/取消置顶；持久化到 meta.json（随库走）+ 磁盘索引
  async function toggleStar(item) {
    item.starred = item.starred ? 0 : 1;
    saveState();
    scheduleIndexWrite();
    renderGrid(true);   // 立即重排（置顶立刻生效）；保持滚动视野
    if (MOCK || !hostReady || !item.file) return;
    try {
      await evalScript("PSL_SetStarred('" + esc(item.file) + "'," + (item.starred ? 1 : 0) + ")");
    } catch (e) { toast("加星写入失败：" + e.message, true); }
  }

  // 手动排序：把 itemId 移到 refId 之前/之后（按当前视图顺序），重写 order。
  // 拖拽后自动切到「手动」排序，位置立即生效
  function reorderItem(itemId, refId, before) {
    const v = computeSortedView();
    const view = v.items;
    const si = view.findIndex((x) => x.id === itemId);
    const ri = view.findIndex((x) => x.id === refId);
    if (si < 0 || ri < 0 || si === ri) return;
    const it = state.items.find((x) => x.id === itemId);
    if (!it) return;
    view.splice(si, 1);
    let ni = view.findIndex((x) => x.id === refId);
    if (ni < 0) ni = view.length;
    if (!before) ni += 1;
    view.splice(ni, 0, it);
    view.forEach((x, i) => { x.order = view.length - i; });   // 视觉第 1 位 order 最大
    if (settings.sortKey !== "manual") {
      settings.sortKey = "manual";
      saveSettings();
      try { markSort(); } catch (e) {}   // 拖拽自动切手动后同步按钮高亮
    }
    saveState();
    scheduleIndexWrite(0);   // 拖拽后立刻写盘索引，不等 800ms 节流（避免关面板/同步冲掉顺序）
    renderGrid(true);   // 保持滚动位置，重排后视野不跳
  }

  // 分类拖拽排序（仅宽面板侧栏）：只调整 state.categories 顺序并持久化，
  // 磁盘文件夹不移动（分类顺序是面板级配置，随库状态一起保存）
  function reorderCategory(catId, refId, before) {
    const ci = state.categories.findIndex((x) => x.id === catId);
    const ri = state.categories.findIndex((x) => x.id === refId);
    if (ci < 0 || ri < 0 || ci === ri) return;
    const c = state.categories.splice(ci, 1)[0];
    let ni = state.categories.findIndex((x) => x.id === refId);
    if (ni < 0) ni = state.categories.length;
    if (!before) ni += 1;
    state.categories.splice(ni, 0, c);
    saveState();
    renderDropdown();
    scheduleIndexWrite();   // 分类顺序写进磁盘索引（随库走的排序真相）
  }

  // 相对素材库根目录的 "分类/文件名"（正斜杠），排序按库可移植匹配用
  function relKeyOf(filePath) {
    // 取路径最后两段（分类目录/文件名）：Windows(D:\库\分类\a.psd) 与 Mac(/库/分类/a.psd)
    // 提取出的 key 完全一致，跨平台/换机拷贝后排序也能对上；不依赖根路径前缀
    const segs = String(filePath || "").replace(/\\/g, "/").split("/").filter(Boolean);
    if (segs.length < 2) return "";
    return (segs[segs.length - 2] + "/" + segs[segs.length - 1]).toLowerCase();
  }

  // 路径是否位于当前素材根目录下（正斜杠+小写比较）：索引里的路径是写索引那台机器的
  // 绝对路径，换机/跨平台后必然失配 → 这类条目不能补全，交由增量扫描按磁盘真相重建
  function isUnderRoot(filePath) {
    const root = String(assetRoot() || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const p = String(filePath || "").replace(/\\/g, "/");
    return !!(root && p.toLowerCase().indexOf(root + "/") === 0);
  }

  // 应用索引 JSON 里的排序：分类顺序（cats）+ 素材手动排序（items[].order，相对路径匹配）。
  // 索引随库走：U盘拷贝/换机/远程同步后打开，排序与源端一致
  function applyOrderFromParsed(idx, force) {
    if (!idx || !idx.v) return false;
    let changed = false;
    // 分类顺序：文件里有的分类按索引顺序前置，索引外的（本地新建）保持原相对位置在后
    if (Array.isArray(idx.cats) && idx.cats.length) {
      const byDir = {};
      state.categories.forEach((c) => { byDir[(c.dir || safeDirName(c.name)).toLowerCase()] = c; });
      const ordered = [];
      idx.cats.forEach((d) => {
        const c = byDir[String(d).toLowerCase()];
        if (c) { ordered.push(c); delete byDir[String(d).toLowerCase()]; }
      });
      if (ordered.length) {
        const merged = ordered.concat(state.categories.filter((c) => ordered.indexOf(c) < 0));
        if (merged.length !== state.categories.length ||
            merged.some((c, i) => c !== state.categories[i])) {
          state.categories = merged;
          changed = true;
        }
      }
    }
    // 素材手动排序：按相对路径恢复 order（索引里没有的新素材保持 createdAt 兜底）
    if (Array.isArray(idx.items)) {
      const byRel = {};
      for (const e of idx.items) {
        if (!e || !e.file) continue;
        const rel = relKeyOf(e.file);
        if (rel && e.order) byRel[rel] = Number(e.order);
      }
      for (const it of state.items) {
        const rel = relKeyOf(it.file);
        if (!rel) continue;
        const v = byRel[rel];
        // force=true 才用磁盘索引覆盖已有 order（远程同步显式要求以远程为准）；
        // 本地后台同步只补缺失 order，绝不拿可能还没落盘的旧索引覆盖用户刚拖好的排序
        if (v !== undefined && v > 0 && (force || !it.order) && it.order !== v) {
          it.order = v;
          changed = true;
        }
      }
    }
    return changed;
  }

  // 读本地磁盘索引并应用排序（本地库/切库/重建后的恢复路径）
  async function applyOrderFromIndex(force) {
    const idx = await readDiskIndex();
    if (!idx) return;
    if (applyOrderFromParsed(idx, force)) saveState();
  }

  // 按 file 路径合并一组素材条目（远程同步增量更新用）：已有覆盖字段，没有则新增
  function mergeItems(arr) {
    let changed = 0;
    const byId = new Map();
    for (const it of state.items) byId.set(it.id, it);
    for (const it of arr) {
      if (!it || !it.id) continue;
      const old = byId.get(it.id);
      if (old) {
        old.name = it.name; old.thumb = it.thumb; old.kind = it.kind;
        old.createdAt = it.createdAt; old.size = it.size;
        old.categoryId = it.categoryId; old.starred = it.starred;
        if (it.order) old.order = it.order;
        changed++;
      } else {
        state.items.push(it);
        byId.set(it.id, it);
        changed++;
      }
    }
    return changed;
  }

  // 网格级拖拽排序：卡片拖到另一张卡片上（左右半区）→ 换位置；
  // 拖出面板仍是插入画布（dragend 原逻辑）；搜索/回收站视图不允许手动排序
  let _dropHover = null;   // 当前高亮的插入目标卡片 id
  let catDragId = null;    // 侧栏分类拖拽中的分类 id（卡片拖拽仍走 dragItemId）
  let catDragHover = null; // 分类拖拽时当前高亮的插入目标行

  function clearDropIndicator() {
    const marked = grid.querySelectorAll(".card.drop-before, .card.drop-after");
    for (let i = 0; i < marked.length; i++) {
      marked[i].classList.remove("drop-before", "drop-after");
    }
    _dropHover = null;
  }

  grid.addEventListener("dragover", (e) => {
    if (!dragItemId || searchTerm.trim()) return;
    const c = e.target && e.target.closest ? e.target.closest(".card") : null;
    if (!c || c.dataset.id === dragItemId) { clearDropIndicator(); return; }
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const r = c.getBoundingClientRect();
    const before = e.clientX < r.left + r.width / 2;
    if (_dropHover !== c.dataset.id) {
      if (_dropHover) {
        const old = grid.querySelector('.card[data-id="' + _dropHover + '"]');
        if (old) old.classList.remove("drop-before", "drop-after");
      }
      _dropHover = c.dataset.id;
    }
    c.classList.remove("drop-before", "drop-after");
    c.classList.add(before ? "drop-before" : "drop-after");
  });
  grid.addEventListener("dragleave", (e) => {
    const to = e.relatedTarget;
    if (to && grid.contains(to)) return;   // 仍在网格内，交给下一次 dragover 更新目标
    clearDropIndicator();
  });
  grid.addEventListener("drop", (e) => {
    if (!dragItemId) return;
    const c = e.target && e.target.closest ? e.target.closest(".card") : null;
    clearDropIndicator();                  // 先清掉插入提示，再执行排序
    if (!c || c.dataset.id === dragItemId) return;   // 没落到其它卡上 → 走原逻辑（拖出面板=插入）
    e.preventDefault(); e.stopPropagation();
    dragHandled = true;                              // 阻止 dragend 触发"拖出=插入画布"
    const r = c.getBoundingClientRect();
    reorderItem(dragItemId, c.dataset.id, e.clientX < r.left + r.width / 2);
  });

  // 图层类型角标定义（提到循环外，避免每张卡片都重建一遍对象）
  const BADGES = {
    text:       ["b-text", "文", "文字图层（插入后仍是可编辑文字）"],
    adjustment: ["b-adj",  "调", "调整图层（插入后仍可改参数）"],
    group:      ["b-grp",  "组", "图层组（含全部子图层）"],
    smart:      ["b-smt",  "智", "智能对象（插入后仍可无损缩放）"],
    shape:      ["b-shp",  "形", "形状／填充图层（插入后仍是矢量）"]
  };

  // 批量校验当前视图素材磁盘存在性；缺失的标灰并提示，可移出库
  // 网络路径上的存在性校验：异步 stat + 并发上限 + 单文件超时
  // 返回 flags 数组；视图已被切换（token 过期）时返回 null
  function statFlagsAsync(checkable, token) {
    return new Promise((resolve) => {
      const out = new Array(checkable.length).fill("1");
      let next = 0, running = 0, settledAll = false, aborted = false;
      const CONCURRENCY = 8, TIMEOUT = 1500;
      const finishAll = (v) => { if (!settledAll) { settledAll = true; resolve(v); } };
      const step = () => {
        if (aborted || settledAll) return;
        if (next >= checkable.length && running === 0) { finishAll(out); return; }
        while (running < CONCURRENCY && next < checkable.length) {
          const i = next++;
          running++;
          let settled = false;
          const finish = (ok) => {
            if (settled) return;
            settled = true;
            out[i] = ok ? "1" : "0";
            running--;
            if (token !== _verifyToken) { aborted = true; finishAll(null); return; }  // 视图已切换，结果作废
            step();
          };
          // 超时按"存在"处理：网络抖动不该把整屏素材标成已删除
          const timer = setTimeout(() => finish(true), TIMEOUT);
          try {
            NODEIO.fs.stat(String(checkable[i].file || checkable[i].thumb), (err) => {
              clearTimeout(timer);
              finish(!err || err.code !== "ENOENT");
            });
          } catch (e) {
            clearTimeout(timer);
            finish(true);
          }
        }
      };
      step();
    });
  }

  async function verifyView() {
    if (MOCK || !hostReady) return;
    if (filterCat === "") return;   // 欢迎界面：无需校验
    const token = ++_verifyToken;
    const isTrash = filterCat === TRASH_VIEW;
    // 全库搜索时视图里是"所有分类的命中项"，校验也必须覆盖全库，
    // 否则搜出来的卡片永远不会被标记"文件已删除"
    const globalSearch = !isTrash && settings.globalSearch && !!searchTerm.trim();
    let src = isTrash ? state.trash.slice() : state.items.slice();
    if (!isTrash && !globalSearch) {
      src = src.filter((i) => i.categoryId === filterCat);
    }
    const checkable = src.filter((it) => it.file || it.thumb);
    if (!checkable.length) { missingIds.clear(); return; }

    // 分片校验：素材多时一次性传几千个路径，PS 主线程要长时间 stat 全库，
    // 打开面板/切分类会明显卡顿；每批 60 个 + 让出 30ms，PS 与面板都保持可响应
    let flags = new Array(checkable.length).fill("1");
    if (NODEIO && isNetPath(assetRoot())) {
      // ⚠ 网络路径（\\服务器\共享、SMB 挂载）：existsSync 会卡住整个面板线程，
      //    几百个素材就是几秒白屏。改成异步 stat + 并发 8 + 单文件 1.5s 超时；
      //    超时按"存在"处理，宁可漏报一个缺失，也不要把可用素材标成已删除。
      flags = await statFlagsAsync(checkable, token);
      if (flags === null) return;                 // 视图已切换，结果作废
    } else if (NODEIO) {
      // ⚠ Node 通道：本地 stat 整个视图（160 个素材约 1~3ms），PS 完全不参与。
      //    原来的桥接方式每 60 个素材就要一次 evalScript + 30ms 等待，
      //    切分类会让 PS 主线程闪卡，现在彻底消失。
      for (let i = 0; i < checkable.length; i++) {
        const p = checkable[i].file || checkable[i].thumb;
        try { flags[i] = NODEIO.fs.existsSync(String(p)) ? "1" : "0"; }
        catch (e) { flags[i] = "1"; }    // stat 出错（权限/网络瞬时）不误判为丢失
      }
      if (token !== _verifyToken) return;
    } else {
      for (let k = 0; k < checkable.length; k += 60) {
        const chunk = checkable.slice(k, k + 60);
        const spec = chunk.map((it) => it.id + "::" + (it.file || it.thumb)).join("|");
        let res;
        try { res = await evalScript("PSL_CheckFiles('" + esc(spec) + "')"); }
        catch (e) { return; }   // 中途失败放弃本轮，下轮 renderGrid 再校验
        if (token !== _verifyToken) return;   // 视图已切换，丢弃过期结果
        const fl = payload(res).split("|");
        for (let j = 0; j < fl.length && k + j < checkable.length; j++) flags[k + j] = fl[j];
        await new Promise((rs) => setTimeout(rs, 30));
      }
    }
    const newMissing = new Set();
    let changed = false;
    checkable.forEach((it, i) => {
      const ok = flags[i] === "1";
      if (!ok) newMissing.add(it.id);
      if (ok !== !missingIds.has(it.id)) changed = true;  // 状态与上次不同
    });
    missingIds.clear();
    newMissing.forEach((id) => missingIds.add(id));
    if (changed) renderGrid();
  }

  /* ============================================================
     磁盘索引缓存（.mu_index.json，位于素材根目录，随库走）
     图牛式秒开的底气：打开面板/切库时一次桥接读回全量索引直接渲染，
     不用等全量枚举；磁盘文件仍是唯一真相，后台增量扫描持续校正。
     索引随素材库文件夹走，换机/重装/拷库后也能秒恢复。
     ============================================================ */
  let _indexWriteTimer = null;

  function buildIndexPayload() {
    const one = (it) => ({
      id: it.id, file: it.file, thumb: it.thumb, cat: it.categoryId,
      name: it.name, kind: it.kind || "", size: it.size || 0,
      createdAt: it.createdAt || 0, order: it.order || 0,
      star: it.starred ? 1 : 0,
      fp: scanIndex[it.file] || 0    // 指纹（mtime:size）：远程同步/重建索引对比用，相同即跳过
    });
    const tOne = (t) => ({
      id: t.id, file: t.file, thumb: t.thumb, cat: t.fromCatId,
      name: t.name, kind: t.kind || "", size: t.size || 0,
      createdAt: t.createdAt || 0, deletedAt: t.deletedAt || 0,
      order: t.order || 0, star: t.starred ? 1 : 0,
      fp: scanIndex[t.file] || 0
    });
    return JSON.stringify({
      v: 1, ts: Date.now(),
      cats: state.categories.map((c) => c.dir || safeDirName(c.name)),   // 分类顺序（随库走的排序真相）
      items: state.items.map(one),
      trash: state.trash.map(tOne)
    });
  }

  // 节流写盘：所有素材增删改点调用；失败静默（索引只是加速缓存，磁盘才是真相）
  function scheduleIndexWrite(delay) {
    if (MOCK || !hostReady || !settings.assetDir) return;
    clearTimeout(_indexWriteTimer);
    const ms = delay === 0 ? 0 : 800;
    _indexWriteTimer = setTimeout(async () => {
      try {
        const r = await evalScript(
          "PSL_WriteIndex('" + esc(settings.assetDir) + "','" + esc(buildIndexPayload()) + "')"
        );
        if (String(r).indexOf("OK:") !== 0) console.warn("[MuMu助手] 磁盘索引写盘失败:", String(r));
      } catch (e) { /* 索引写失败不影响主流程 */ }
    }, ms);
  }

  // 读回磁盘索引；不存在/损坏返回 null
  async function readDiskIndex() {
    if (MOCK || !hostReady || !settings.assetDir) return null;
    try {
      const r = await evalScript("PSL_ReadIndex('" + esc(settings.assetDir) + "')");
      const s = payload(r);
      if (!s || String(s).indexOf("ERR:") === 0) return null;
      return JSON.parse(s);
    } catch (e) { return null; }
  }

  // 磁盘索引快速对齐：把索引里本地 state 没有的条目补进来（只增不减）。
  // 删除/修改类差异由后台增量扫描结算（磁盘即真相），这里只管"补全"。
  // 返回补入的条数；索引缺失时返回 0（调用方继续走原流程）
  async function alignFromDiskIndex() {
    const idx = await readDiskIndex();
    if (!idx || !Array.isArray(idx.items)) return 0;
    const exist = new Set(state.items.map((it) => it.id));
    const news = [];
    for (const e of idx.items) {
      if (!e || !e.id) continue;
      // 索引里的路径可能是反斜杠（老版本写的）→ 统一成正斜杠，和扫描/state 对齐
      e.id = _nrm(e.id); e.file = _nrm(e.file); e.thumb = _nrm(e.thumb);
      // 旧版本写进索引的错配缩略图引用不能带回来，交给首帧/扫描重新生成
      const cleanThumb = (e.thumb && /\.psd$/i.test(e.file || "") && !psdThumbIsPlausible(e.file, e.thumb)) ? "" : e.thumb;
      if (exist.has(e.id)) continue;
      // 索引路径是写索引机器的绝对路径：换机/跨平台后必然失配，不能补全（否则出现
      // 点不开的幽灵素材），统一交给增量扫描按磁盘真相重建
      if (!isUnderRoot(e.file)) continue;
      const catOk = state.categories.some((c) => c.id === e.cat);
      news.push({
        id: e.id, name: e.name || "未命名",
        categoryId: catOk ? e.cat : "uncat",
        file: e.file, thumb: cleanThumb || undefined, kind: e.kind || undefined,
        starred: e.star ? 1 : 0,
        order: e.order || e.createdAt || Date.now(),
        createdAt: e.createdAt || 0, size: e.size || 0
      });
      exist.add(e.id);
    }
    const tExist = new Set(state.trash.map((it) => it.id));
    const tNews = [];
    for (const t of (idx.trash || [])) {
      if (!t || !t.id) continue;
      t.id = _nrm(t.id); t.file = _nrm(t.file); t.thumb = _nrm(t.thumb);
      const cleanThumb = (t.thumb && /\.psd$/i.test(t.file || "") && !psdThumbIsPlausible(t.file, t.thumb)) ? "" : t.thumb;
      if (tExist.has(t.id)) continue;
      if (!isUnderRoot(t.file)) continue;   // 同 items：换机/跨平台的旧路径条目不补全
      tNews.push({
        id: t.id, name: t.name || "未命名",
        fromCatId: t.fromCatId, fromCatName: "",
        file: t.file, thumb: cleanThumb || undefined, kind: t.kind || undefined,
        starred: t.star ? 1 : 0,
        order: t.order || t.createdAt || Date.now(),
        createdAt: t.createdAt || 0, size: t.size || 0, deletedAt: t.deletedAt || 0
      });
      tExist.add(t.id);
    }
    const n = news.length + tNews.length;
    if (n > 0) {
      state.items = state.items.concat(news);
      state.trash = state.trash.concat(tNews);
      saveState();
    }
    return n;
  }

  // 切库专用：用新库磁盘索引整体替换 state（旧库状态全部作废原则），秒渲染。
  // 返回替换的素材数；新库没有索引/索引损坏返回 -1（调用方回退全量枚举）
  async function quickAlignNewLibrary() {
    const idx = await readDiskIndex();
    if (!idx || !Array.isArray(idx.items)) return -1;
    const items = [];
    for (const e of idx.items) {
      if (!e || !e.id) continue;
      e.id = _nrm(e.id); e.file = _nrm(e.file); e.thumb = _nrm(e.thumb);
      // 切库后索引里的路径可能来自另一台机器/另一个盘符（如 Windows 写的库拷到 Mac），
      // 路径已失配 → 不补全，交给切库后的后台增量扫描按磁盘真相重建
      if (!isUnderRoot(e.file)) continue;
      // 旧版本写进索引的错配缩略图引用不能带回来
      const cleanThumb = (e.thumb && /\.psd$/i.test(e.file || "") && !psdThumbIsPlausible(e.file, e.thumb)) ? "" : e.thumb;
      // ⚠ 切库后分类 id 是重新生成的（c+时间戳），索引里的旧 cat id 必然失配；
      //   直接落 uncat 会把整个库的素材全变“未分类” → 按文件所在文件夹名反查分类
      //   （文件夹已在 syncCategoryFolders 阶段同步成面板分类）
      let catId = "uncat";
      const catOk = state.categories.some((c) => c.id === e.cat);
      if (catOk) {
        catId = e.cat;
      } else if (e.file) {
        const p = String(e.file).replace(/\\/g, "/");
        const dir = p.slice(0, p.lastIndexOf("/"));
        const dirName = dir.slice(dir.lastIndexOf("/") + 1);
        if (dirName) {
          const cat = state.categories.find((c) => c.dir && c.dir.toLowerCase() === dirName.toLowerCase()) ||
                      state.categories.find((c) => c.name && c.name.toLowerCase() === dirName.toLowerCase());
          if (cat) catId = cat.id;
        }
      }
      items.push({
        id: e.id, name: e.name || "未命名",
        categoryId: catId,
        file: e.file, thumb: cleanThumb || undefined, kind: e.kind || undefined,
        starred: e.star ? 1 : 0,
        order: e.order || e.createdAt || Date.now(),
        createdAt: e.createdAt || 0, size: e.size || 0
      });
    }
    const trash = [];
    for (const t of (idx.trash || [])) {
      if (!t || !t.id) continue;
      t.id = _nrm(t.id); t.file = _nrm(t.file); t.thumb = _nrm(t.thumb);
      if (!isUnderRoot(t.file)) continue;   // 同 items：跨机器/盘符的旧路径条目不补全
      const cleanThumb = (t.thumb && /\.psd$/i.test(t.file || "") && !psdThumbIsPlausible(t.file, t.thumb)) ? "" : t.thumb;
      trash.push({
        id: t.id, name: t.name || "未命名",
        fromCatId: t.fromCatId, fromCatName: "",
        file: t.file, thumb: cleanThumb || undefined, kind: t.kind || undefined,
        starred: t.star ? 1 : 0,
        order: t.order || t.createdAt || Date.now(),
        createdAt: t.createdAt || 0, size: t.size || 0, deletedAt: t.deletedAt || 0
      });
    }
    state.items = items;
    state.trash = trash;
    allScanned = true;
    scannedCats.clear();
    state.categories.forEach((c) => scannedCats.add(c.id));
    saveState();
    renderAll();
    // 后台静默校正：索引只是加速缓存，磁盘仍是真相（外部增删改都会被修正）
    if (!MOCK && hostReady) runBackgroundSync({ silent: true });
    console.log("[MuMu助手] 切库秒渲染（磁盘索引）: 素材=" + items.length + " 回收站=" + trash.length);
    return items.length;
  }

  /* ============================================================
     外部文件拖放（资源管理器 → 面板）
     ============================================================ */
  function showDropzone() {
    const c = catOf(targetCategory());
    const name = c ? c.name : DEFAULT_CAT_NAME;
    dzCat.textContent = "将加入分类：" + name + "（存入文件夹 " + catDirOf(targetCategory()) + "）";
    dropzone.hidden = false;
  }
  function hideDropzone() { dropzone.hidden = true; dragDepth = 0; }

  content.addEventListener("dragenter", (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepth++;
    showDropzone();
  });
  content.addEventListener("dragover", (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  });
  content.addEventListener("dragleave", (e) => {
    if (!isFileDrag(e)) return;
    dragDepth--;
    if (dragDepth <= 0) hideDropzone();
  });
  content.addEventListener("drop", (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault(); e.stopPropagation();
    hideDropzone();
    importDroppedFiles(e);
  });
  // 兜底：别让文件落到面板其他地方时被 CEF 当成"打开网页"
  ["dragover", "drop"].forEach((t) => {
    document.addEventListener(t, (e) => {
      if (isFileDrag(e) && !content.contains(e.target)) { e.preventDefault(); hideDropzone(); }
    });
  });

  /* ============================================================
     右键菜单（插入 / 重命名 / 移动到 / 删除）
     ============================================================ */
  function openCtx(x, y, itemId) {
    ctxItemId = itemId;
    const isTrash = filterCat === TRASH_VIEW;
    const missing = !isTrash && missingIds.has(itemId);

    // 三组菜单项按状态切换：trash / missing / normal
    ctxMenu.querySelectorAll("[data-grp]").forEach((el) => {
      const g = el.dataset.grp;
      el.hidden = g === "trash" ? !isTrash
                : g === "missing" ? !missing
                : (isTrash || missing);   // normal 组：非回收站且非缺失才显示
    });

    ctxMoveSub.innerHTML = "";
    if (!isTrash) {
      const add = (id, name) => {
        const d = document.createElement("div");
        d.className = "ctx-item"; d.textContent = name; d.dataset.cat = id;
        ctxMoveSub.appendChild(d);
      };
      // 默认分类已固定排在首位，直接按顺序列出
      state.categories.forEach((c) => add(c.id, c.name));
    }

    ctxMenu.hidden = false;
    const w = ctxMenu.offsetWidth, h = ctxMenu.offsetHeight;
    let px = x, py = y;
    if (px + w > window.innerWidth - 8) px = Math.max(4, window.innerWidth - 8 - w);
    if (py + h > window.innerHeight - 8) py = Math.max(4, window.innerHeight - 8 - h);
    ctxMenu.style.left = px + "px";
    ctxMenu.style.top = py + "px";
  }
  function closeCtx() { ctxMenu.hidden = true; ctxItemId = null; }

  ctxMenu.addEventListener("click", (e) => {
    const sub = e.target.closest("#ctxMoveSub .ctx-item");
    if (sub) {
      const id = sub.dataset.cat;
      const target = ctxItemId;
      closeCtx();
      if (target) moveItemToCategory(target, id);
      return;
    }
    const item = e.target.closest(".ctx-item");
    if (!item || item.classList.contains("ctx-sub")) return;
    const act = item.dataset.act;
    const id = ctxItemId;
    closeCtx();
    if (!id) return;
    if (act === "insert") insertItem(state.items.find((i) => i.id === id));
    else if (act === "insertBehind") insertBehindSubject(state.items.find((i) => i.id === id));
    else if (act === "rename") renameItem(id);
    else if (act === "rebuildThumb") rebuildItemThumb(id);
    else if (act === "delete") deleteItem(id);
    else if (act === "restore") restoreItem(id);
    else if (act === "purge") purgeItem(id);
    else if (act === "remove") removeMissing(id);
  });

  /* ============================================================
     业务动作
     ============================================================ */
  // 把素材的 psd 原件 + png 缩略图物理搬到目标文件夹；返回是否成功
  // PSL_MoveAsset 返回 "新路径:::新指纹"：同步更新 scanIndex，
  // 避免后台增量扫描把旧路径报为删除、新路径报为新增（导致条目丢失/重建）
  async function moveItemFiles(it, destDir) {
    if (MOCK || !hostReady || !destDir) return true;
    let ok = true;
    const moveOne = async (p) => {
      const pl = payload(await evalScript(
        "PSL_MoveAsset('" + esc(p) + "','" + esc(destDir) + "')"
      ));
      const seg = String(pl || "").split(":::");
      const np = seg[0];
      if (!np) throw new Error("move failed");
      // 扫描索引只跟踪 .psd 主文件（缩略图不进索引，避免污染增量扫描）
      if (/\.psd$/i.test(p)) {
        delete scanIndex[p];             // 旧路径从索引移除
        if (seg[1]) scanIndex[np] = seg[1];  // 新路径带新指纹，下次同步零变更
      }
      return np;
    };
    // 快路径：主文件 + 缩略图在一次宿主调用里搬完（还原/换分类不再等两轮）
    if (it.file && it.thumb) {
      try {
        const r = payload(await evalScript(
          'PSL_MoveAssetWithThumb("' + esc(it.file) + '","' + esc(it.thumb) + '","' + esc(destDir) + '")'
        ));
        const seg = String(r || "").split(":::");
        if (seg[0]) {
          delete scanIndex[it.file];
          if (seg[2]) scanIndex[seg[0]] = seg[2];
          it.file = seg[0];
          if (seg[1]) it.thumb = seg[1]; else delete it.thumb;
          delete it._thumb;
          it.id = it.file;
          return true;
        }
      } catch (e) {
        // 旧宿主没有这个函数（或调用异常）→ 落到下面的逐个搬移
        console.warn("[MuMu助手] PSL_MoveAssetWithThumb 不可用，退回逐个搬移：", e && e.message);
      }
    }
    if (it.file) {
      try { it.file = await moveOne(it.file); } catch (e) { ok = false; }
    }
    if (it.thumb) {
      try { it.thumb = await moveOne(it.thumb); } catch (e) { /* 缩略图丢了不影响主文件 */ }
    }
    delete it._thumb;
    // id 就是文件路径：搬移后必须跟随，否则同步后旧 id 会被当"已删除"清掉
    if (it.file) it.id = it.file;
    return ok;
  }

  // 换分类 = 文件真的换文件夹
  async function moveItemToCategory(itemId, catId) {
    const it = state.items.find((i) => i.id === itemId);
    if (!it || it.categoryId === catId) return;
    const c = state.categories.find((x) => x.id === catId);

    if (!MOCK && hostReady && it.file) {
      const ok = await moveItemFiles(it, catPath(catId));
      if (!ok) { toast("分类已改，但文件搬运失败（原文件可能已丢失）", true); return; }
    }
    // 立即更新本地分类（meta.json 随文件一起搬，后台同步只做校正）
    it.categoryId = catId;
    missingIds.delete(itemId);
    saveState();
    scheduleIndexWrite();
    renderAll();
    toast("已移动到「" + (c ? c.name : DEFAULT_CAT_NAME) + "」");

    if (!MOCK && hostReady) runBackgroundSync({ silent: true });
  }
  async function renameItem(itemId) {
    const it = state.items.find((i) => i.id === itemId);
    if (!it) return;
    const name = await askText("重命名图层", it.name);
    if (name && name.trim()) {
      it.name = name.trim();
      // 同步 meta.json.name 字段，拷贝素材库后改名也跟着走
      if (!MOCK && hostReady && it.file) {
        try {
          await evalScript("PSL_WriteMeta('" + esc(it.file) + "','" + esc(it.kind || "") + "','" + esc(name.trim()) + "')");
        } catch (e) { console.error("[MuMu助手] 写 meta 失败:", e); }
      }
      scheduleIndexWrite();   // 重命名也刷新磁盘索引（name 变了）
      renderAll();
    }
  }
  // 新建分类 → 同时在素材根目录下创建同名文件夹
  async function newCategory() {
    const name = await askText("新建分类", "");
    const nm = (name || "").trim();
    if (!nm) return;
    if (state.categories.some((c) => c.name === nm)) { toast("已存在同名分类", true); return; }
    if (safeDirName(nm).toLowerCase() === TRASH_DIR.toLowerCase()) {
      toast("「" + TRASH_DIR + "」是回收站的保留名称，请换一个", true); return;
    }

    // 文件夹名冲突时自动加后缀
    const taken = {};
    taken[TRASH_DIR.toLowerCase()] = 1;   // 不能占用回收站文件夹
    state.categories.forEach((c) => { if (c.dir) taken[c.dir.toLowerCase()] = 1; });
    let base = safeDirName(nm), dir = base, n = 2;
    while (taken[dir.toLowerCase()]) { dir = base + "_" + n; n++; }

    if (!MOCK && hostReady) {
      try {
        dir = payload(await evalScript(
          "PSL_MakeCatDir('" + esc(assetRoot()) + "','" + esc(dir) + "')"
        ));
      } catch (e) { toast("新建分类失败：" + e.message, true); return; }
    }

    const newId = "c" + Date.now().toString(36);
    state.categories.push({ id: newId, name: nm, dir: dir, color: pickColor() });
    saveState();
    // 自动切到新建的分类（从欢迎界面进来时尤其重要，否则会停在欢迎界面）
    setFilter(newId);
    toast("已新建分类「" + nm + "」，文件夹已同步创建");
  }

  // 重命名分类 → 文件夹同步改名，并改写该分类下所有素材的路径
  async function renameCategory(catId) {
    const c = state.categories.find((x) => x.id === catId);
    if (!c) return;
    if (isDefaultCat(c)) { toast("默认分类不可重命名", true); return; }

    const name = await askText("重命名分类", c.name);
    const nm = (name || "").trim();
    if (!nm || nm === c.name) return;
    if (state.categories.some((x) => x.id !== catId && x.name === nm)) {
      toast("已存在同名分类", true); return;
    }
    if (safeDirName(nm).toLowerCase() === TRASH_DIR.toLowerCase()) {
      toast("「" + TRASH_DIR + "」是回收站的保留名称，请换一个", true); return;
    }

    const oldDir = c.dir || safeDirName(c.name);
    let newDir = safeDirName(nm);

    if (!MOCK && hostReady) {
      try {
        newDir = payload(await evalScript(
          "PSL_RenameCatDir('" + esc(assetRoot()) + "','" + esc(oldDir) + "','" + esc(newDir) + "')"
        ));
      } catch (e) { toast("重命名失败：" + e.message, true); return; }

      const from = assetRoot() + "/" + oldDir;
      const to = assetRoot() + "/" + newDir;
      state.items.forEach((it) => {
        if (it.file) it.file = repath(it.file, from, to);
        if (it.thumb) it.thumb = repath(it.thumb, from, to);
      });
    }

    c.name = nm; c.dir = newDir;
    saveState(); renderAll();
    toast("已重命名为「" + nm + "」，文件夹同步改名");
  }

  // 删除分类 → 分类下有素材时拒绝；空分类则连同文件夹一起删掉
  async function deleteCategory(catId) {
    const c = state.categories.find((x) => x.id === catId);
    if (!c) return;
    if (isDefaultCat(c)) { toast("默认分类不可删除", true); return; }

    const n = state.items.filter((i) => i.categoryId === catId).length;
    if (n > 0) {
      toast("「" + c.name + "」下还有 " + n + " 个素材，请先移走或删除后再删分类", true);
      return;
    }

    if (!MOCK && hostReady) {
      try {
        await evalScript(
          "PSL_RemoveCatDir('" + esc(assetRoot()) + "','" + esc(c.dir || safeDirName(c.name)) + "')"
        );
      } catch (e) {
        const m = String(e.message || "");
        if (m.indexOf("BUSY:") === 0) {
          toast("文件夹里还有 " + m.slice(5) + " 个文件（面板外放进去的），请先清空文件夹", true);
        } else {
          toast("删除失败：" + m, true);
        }
        return;
      }
    }

    state.categories = state.categories.filter((x) => x.id !== catId);
    // 删的正好是当前分类：切到默认分类（始终存在），避免落到欢迎界面打断操作
    if (filterCat === catId) setFilter("uncat");
    saveState(); renderAll();
    toast("已删除分类「" + c.name + "」及其文件夹");
  }

  /* ---------- 启动时的目录同步 ---------- */

  // 1) 每个分类在磁盘上都得有文件夹（用户可能手动删过）
  // 2) 反向：磁盘上手动新建的文件夹，自动同步成面板里的分类
  async function syncCategoryFolders(ignoreLimit) {
    if (MOCK || !hostReady || !assetRoot()) return;

    for (const c of state.categories) {
      try {
        const d = payload(await evalScript(
          "PSL_MakeCatDir('" + esc(assetRoot()) + "','" + esc(c.dir || safeDirName(c.name)) + "')"
        ));
        if (d) c.dir = d;
      } catch (e) { /* 单个失败不阻断启动 */ }
    }

    try {
      const list = payload(await evalScript("PSL_ListCatDirs('" + esc(assetRoot()) + "')"));
      const known = {};
      // 每个分类都计入已知：目录名缺失时用名字兼容（避免 MakeCatDir 调用失败时
      // 磁盘文件夹被当"陌生文件夹"再建一个同名分类 → 分类重复的根因）
      state.categories.forEach((c) => { known[(c.dir || safeDirName(c.name)).toLowerCase()] = 1; });

      // 回收站是保留文件夹，绝不能被同步成分类（宿主侧已过滤，这里再兜一层）
      const dirs = list.split("|")
        .filter((d) => String(d || "").trim())
        .filter((d) => String(d).trim().toLowerCase() !== TRASH_DIR.toLowerCase());
      const unknown = dirs.filter((d) => !known[String(d).trim().toLowerCase()]);
      // 保护：万一保存位置被指到了一个塞满文件夹的目录，别把它们全变成分类
      // 远程素材库同步时传 ignoreLimit=true：用户主动配置的远程库分类多属正常情况
      if (!ignoreLimit && unknown.length > 40) {
        console.warn("[MuMu助手] 素材根目录下有 " + unknown.length + " 个陌生文件夹，已跳过自动同步");
        saveState(); renderAll();
        return;
      }

      let added = 0;
      dirs.forEach((raw) => {
        const nm = String(raw || "").trim();
        if (!nm || known[nm.toLowerCase()]) return;
        // 名称兜底：已有同名分类（dir 失配的旧数据）就认领该文件夹，不再新建
        const dup = state.categories.find((c) => c.name && c.name.toLowerCase() === nm.toLowerCase());
        if (dup) { dup.dir = nm; known[nm.toLowerCase()] = 1; return; }
        state.categories.push({
          id: "c" + Date.now().toString(36) + added,
          name: nm, dir: nm, color: pickColor()
        });
        known[nm.toLowerCase()] = 1;
        added++;
      });
      if (added) toast("已从素材文件夹同步 " + added + " 个分类");
    } catch (e) { /* 列目录失败就跳过反向同步 */ }

    // 排序随库走：磁盘索引里有排序（cats/items[].order）就按其恢复分类顺序
    try { await applyOrderFromIndex(); } catch (e) { console.warn("[MuMu助手] 应用索引排序失败:", e); }

    saveState(); renderAll();
  }

  // 老版本的素材直接躺在根目录，按所属分类归位到子文件夹（只跑一次）
  async function relocateStrays() {
    if (MOCK || !hostReady || !assetRoot()) return;
    const root = assetRoot().toLowerCase();
    const strays = state.items.filter((it) => {
      const p = String(it.file || "").replace(/\\/g, "/");
      if (!p) return false;
      const dir = p.slice(0, p.lastIndexOf("/")).toLowerCase();
      return dir === root;
    });
    if (!strays.length) return;

    for (const it of strays) await moveItemFiles(it, catPath(it.categoryId));
    saveState(); renderGrid();
    toast("已把 " + strays.length + " 个旧素材归入分类文件夹");
  }

  // 解析一条 scan 输出行（cat:::psd:::png:::kind:::name:::createdAt:::size[:::fp]）为 item 对象
  // 旧版 7 段兼容；新版 8 段末尾是 fp
  function parseScanLine(line, opts) {
    opts = opts || {};
    const p = line.split(":::");
    if (p.length < 3) return null;
    const catName = p[0];
    const file = p[1];
    const thumb = p[2];
    const kind = p[3] || "";
    const name = p[4] || "";
    const createdAt = p[5] ? Number(p[5]) : undefined;
    const size = p[6] ? Number(p[6]) : 0;                // 文件字节数（用于大小排序）
    const fp = p[7] || undefined;                         // mtime:size 指纹（增量扫描用）
    // 优先按目录名归类（扫描行的 catName 就是磁盘文件夹名）；
    // 旧数据兼容才回退按分类显示名匹配，避免把素材挂到同名但不同文件夹的分类上
    let cat = state.categories.find((c) =>
      c.dir && c.dir.toLowerCase() === catName.toLowerCase()
    );
    if (!cat) {
      cat = state.categories.find((c) =>
        c.name && c.name.toLowerCase() === catName.toLowerCase()
      );
    }
    const catId = cat ? cat.id : "uncat";
    // 显示名：trash 用 basename；普通素材优先用 meta.name，否则 basename
    let displayName;
    if (opts.trash) {
      displayName = name || file.split(/[\\\/]/).pop().replace(/\.psd$/i, "");
    } else {
      const base = file.split(/[\\\/]/).pop().replace(/\.psd$/i, "");
      displayName = name || base;
    }
    return {
      id: file,                                          // 用文件路径作 id（唯一、稳定、可移植）
      name: displayName,
      categoryId: catId,
      file: file,
      thumb: thumb || undefined,
      kind: kind || undefined,                           // 空字符串→undefined（无角标）
      starred: (p[8] === "1" ? 1 : 0),                  // 置顶加星（meta.json 的 star 字段）
      createdAt: createdAt || Date.now(),
      size: size,
      _fp: fp                                             // mtime:size 指纹（增量扫描用，不显示）
    };
  }

  /* ============================================================
     增量扫描 / 按需扫描
     - 启动时：秒开（用 localStorage 缓存的 state 立即渲染）→ 后台异步增量
     - 切分类：未扫过的分类走 PSL_ScanCategory 单扫（毫秒级）
     ============================================================ */

  // 把 scanIndex 序列化为 "path\tfp\n..." 字符串，传给 hostscript
  function serializeScanIndex(idx) {
    const lines = [];
    for (const p in idx) lines.push(p + "\t" + idx[p]);
    return lines.join("\n");
  }

  function loadScanIndex() {
    let idx = {};
    try {
      const raw = localStorage.getItem(SCAN_INDEX_KEY);
      if (raw) {
        const obj = JSON.parse(raw);
        if (obj && typeof obj === "object") idx = obj;
      }
    } catch (e) { idx = {}; }
    // 指纹 key 统一成正斜杠（历史数据里混过反斜杠 key，永远匹配不上 →
    // 每次打开都把整库 meta.json 重读一遍，是"打开要等几秒"的直接原因之一）
    {
      let needFix = false;
      for (const k in idx) { if (k.indexOf("\\") >= 0) { needFix = true; break; } }
      if (needFix) {
        const fixed = {};
        for (const k in idx) fixed[k.replace(/\\/g, "/").replace(/\/+$/, "")] = idx[k];
        idx = fixed;
        try { localStorage.setItem(SCAN_INDEX_KEY, JSON.stringify(idx)); } catch (e2) {}
      }
    }
    // ⚠ 脚本版本升级（插件更新/重新部署后）：旧索引可能来自旧版扫描链路
    //   （如异步复制时代留下的缺口、脏指纹），直接清空 → 启动的后台增量扫描
    //   自动退化为全量重建，磁盘上所有素材必然重新入库（upsert 保留加星/手动排序）
    const prevV = Number(localStorage.getItem("psl.lastScriptVersion") || 0);
    if (prevV !== REQUIRED_SCRIPT_VERSION) {
      console.log("[MuMu助手] 脚本版本 " + prevV + " → " + REQUIRED_SCRIPT_VERSION + "，清空索引，启动后自动全量重建");
      idx = {};
      try { localStorage.setItem(SCAN_INDEX_KEY, "{}"); } catch (e) {}
      localStorage.setItem("psl.lastScriptVersion", String(REQUIRED_SCRIPT_VERSION));
    }
    return idx;
  }
  function saveScanIndex() {
    try { localStorage.setItem(SCAN_INDEX_KEY, JSON.stringify(scanIndex)); } catch (e) {}
  }

  /* ============================================================
     Node 扫描通道（32.3.0）
     —— 一次性枚举整库，输出与 PS 扫描完全相同的行格式，
        所以 parseScanLine / applyItemsDelta 等下游逻辑一行都不用改。

     旧链路：2669 个文件 → 45 轮 evalScript，每轮 PS 主线程 getFiles + stat，
             外加 30ms 让出，共 3~5 秒，期间 PS 明显卡顿。
     新链路：面板进程 readdirSync + statSync，实测 80~150ms，PS 零参与。
     取不到 node 时所有调用点自动回退旧链路。
     ============================================================ */
  const _nrm = (p) => String(p == null ? "" : p).replace(/\\/g, "/");

  // 读 psd 同名 .meta.json（只在该文件指纹变化时调用）
  function nodeReadMeta(dir, base) {
    const out = { kind: "", name: "", createdAt: "", star: "" };
    try {
      const raw = NODEIO.fs.readFileSync(dir + "/" + base + ".meta.json", "utf8");
      const m = JSON.parse(raw);
      if (m) {
        if (m.kind !== undefined) out.kind = String(m.kind);
        if (m.name !== undefined) out.name = String(m.name);
        if (m.createdAt !== undefined) out.createdAt = String(m.createdAt);
        if (m.star !== undefined) out.star = String(m.star);
      }
    } catch (e) { /* 没有 meta / 解析失败：按空处理，同 PS 版行为 */ }
    return out;
  }

  // 扫描一个分类目录（含缩略图配对），返回行数组 + 本目录指纹
  // 关键提速点：目录只枚举一次，psd/缩略图配对全部走 Map，O(1)
  // （PS 版 _pslIsThumbOfPsd 规则 B 是「每个 png 都 getFiles() 一遍」，O(n²)）
  // 列目录（兼容老版 CEP 的 Node：不支持 withFileTypes 时会返回字符串数组）
  function nodeEntries(dir) {
    const fs = NODEIO.fs;
    const list = fs.readdirSync(dir, { withFileTypes: true }) || [];
    if (!list.length || typeof list[0] !== "string") return list;
    return list.map((nm) => {
      let isDir = false, isFile = false;
      try { const st = fs.statSync(dir + "/" + nm); isDir = !!st.isDirectory(); isFile = !!st.isFile(); } catch (e) {}
      return { name: nm, isDirectory: () => isDir, isFile: () => isFile };
    });
  }

  function nodeScanCategory(dir, catName, lastIdx, out) {
    const fs = NODEIO.fs;
    let entries;
    try { entries = nodeEntries(dir); }
    catch (e) {
      // 目录不可读（权限/网络瞬断）：跳过，并登记为"本轮不可信"，
      // 后面结算删除时跳过这个分类 —— 否则一次瞬时读失败会把整个分类的素材判成已删
      out.unreadable.push(_nrm(dir).toLowerCase() + "/");
      return;
    }

    const names = [], nameSet = new Set();
    const psdStems = new Set();
    const psdPrefix = new Map();                // X → Set(时间戳)
    const thumbPrefix = new Map();              // x_t_ → Map(时间戳 → 文件名)
    for (const f of entries) {
      if (!f.isFile()) continue;
      const nm = f.name, low = nm.toLowerCase();
      names.push(nm);
      nameSet.add(low);
      if (low.lastIndexOf(".psd") === low.length - 4) {
        const stem = nm.slice(0, -4);
        psdStems.add(stem.toLowerCase());
        const m = /^(.+)_(\d+)$/.exec(stem);
        if (m) {
          const k = m[1].toLowerCase();
          if (!psdPrefix.has(k)) psdPrefix.set(k, new Set());
          psdPrefix.get(k).add(m[2]);
        }
      } else if (low.lastIndexOf(".png") === low.length - 4) {
        const m = /^(.+)_t_(\d+)$/.exec(nm.slice(0, -4));
        if (m) {
          const k = (m[1] + "_t_").toLowerCase();
          if (!thumbPrefix.has(k)) thumbPrefix.set(k, new Map());
          thumbPrefix.get(k).set(m[2], nm);
        }
      }
    }

    // 判断 png 是否某个 psd 的配套缩略图（规则 A/规则 B，与 hostscript 一致）
    const isThumbOfPsd = (nm) => {
      const low = nm.toLowerCase();
      if (low.lastIndexOf(".png") !== low.length - 4) return false;
      const stem = nm.slice(0, -4);
      if (/_t$/.test(stem)) {
        return psdStems.has(stem.slice(0, -2).toLowerCase());
      }
      const m = /^(.+)_t_(\d+)$/.exec(stem);
      if (m) {
        const s = psdPrefix.get(m[1].toLowerCase());
        return !!(s && s.size);
      }
      return false;
    };
    // 给 psd 找配套缩略图：优先时间戳完全一致；历史保存的 PSD/PNG 时间戳可能差 1~2ms，
    // 仅接受容差内的最近一张，绝不拿同前缀其他素材的缩略图凑数
    const findThumb = (base) => {
      const a = (base + "_t.png").toLowerCase();
      if (nameSet.has(a)) return dir + "/" + base + "_t.png";
      const m = /^(.+)_(\d+)$/.exec(base);
      if (!m) return "";
      const map = thumbPrefix.get((m[1] + "_t_").toLowerCase());
      if (!map || !map.size) return "";
      const exact = map.get(m[2]);
      if (exact) return dir + "/" + exact;
      const targetTs = Number(m[2]);
      let best = "", bestDiff = Infinity;
      map.forEach((nm, ts) => {
        const diff = Math.abs(Number(ts) - targetTs);
        if (diff <= THUMB_PAIR_TOLERANCE_MS && diff < bestDiff) { bestDiff = diff; best = nm; }
      });
      return best ? dir + "/" + best : "";
    };

    for (const nm of names) {
      const low = nm.toLowerCase();
      if (low.charAt(0) === ".") continue;          // 隐藏文件 / AppleDouble
      if (!isAssetName(low)) continue;
      const isPsd = low.lastIndexOf(".psd") === low.length - 4;
      if (!isPsd && isThumbOfPsd(nm)) continue;     // psd 配套缩略图不是素材

      const full = _nrm(dir) + "/" + nm;
      let st;
      try { st = fs.statSync(dir + "/" + nm); } catch (e) { continue; }
      const fp = Math.floor(st.mtimeMs) + ":" + st.size;
      out.newIdx[full] = fp;
      out.seen[full] = 1;
      if (lastIdx && lastIdx[full] === fp) continue;  // 指纹没变：直接跳过（不读 meta）

      const dot = nm.lastIndexOf(".");
      const base = dot > 0 ? nm.slice(0, dot) : nm;
      const thumb = isPsd ? _nrm(findThumb(base)) : full;
      const meta = nodeReadMeta(_nrm(dir), base);
      const line = catName + ":::" + full + ":::" + thumb + ":::" +
                   meta.kind + ":::" + meta.name + ":::" + meta.createdAt + ":::" +
                   st.size + ":::" + fp + ":::" + meta.star;
      if (lastIdx && lastIdx[full]) out.modified.push(line);
      else out.added.push(line);
    }
  }

  // 扫全库（assets=所有分类 / trash=仅回收站），返回与 PS 扫描一致的 delta
  function nodeScanLibrary(root, mode, lastIdx) {
    const fs = NODEIO.fs;
    const out = { added: [], modified: [], deleted: [], newIdx: {}, seen: {}, unreadable: [] };
    const rootN = _nrm(root).replace(/\/+$/, "");
    const isTrashScan = mode === "trash";
    let kids;
    try { kids = nodeEntries(rootN); }
    catch (e) { throw new Error("素材根目录不可用：" + (e && e.message ? e.message : e)); }

    let cats;
    if (isTrashScan) {
      cats = kids.filter((d) => d.isDirectory() && d.name === TRASH_DIR)
                 .map((d) => ({ name: "_TRASH_", dir: rootN + "/" + d.name }));
    } else {
      cats = kids.filter((d) => d.isDirectory() && d.name.charAt(0) !== "." && d.name !== TRASH_DIR)
                 .map((d) => ({ name: d.name, dir: rootN + "/" + d.name }));
    }
    for (const c of cats) nodeScanCategory(c.dir, c.name, lastIdx, out);

    // 删除结算：上次有、这次没见到，且属于本次扫描范围
    // （普通素材和回收站共享同一份索引，必须按归属过滤，否则两边互相"消失"）
    if (lastIdx) {
      const trashPrefix = (rootN + "/" + TRASH_DIR + "/").toLowerCase();
      for (const p in lastIdx) {
        if (out.seen[p]) continue;
        const lowP = p.toLowerCase();
        // 本轮读不出来的分类：不判删除（防止网络瞬断导致整类素材消失）
        let skip = false;
        for (let i = 0; i < out.unreadable.length; i++) {
          if (lowP.indexOf(out.unreadable[i]) === 0) { skip = true; break; }
        }
        if (skip) continue;
        const inTrash = lowP.indexOf(trashPrefix) === 0;
        if (inTrash !== isTrashScan) continue;
        out.deleted.push(p);
        delete out.newIdx[p];
      }
    }
    return out;
  }

  // 解析 "OK:added|...||modified|...||deleted|..." 三段
  function parseDelta(raw) {
    const empty = { added: [], modified: [], deleted: [] };
    if (!raw || raw.indexOf("ERR:") === 0 || raw.indexOf("OK:") !== 0) return empty;
    const body = raw.substring(3);
    const parts = body.split("||");
    const splitLines = (s) => (s && s.length) ? s.split("|").filter((x) => x.length) : [];
    return {
      added:    splitLines(parts[0] || ""),
      modified: splitLines(parts[1] || ""),
      deleted:  splitLines(parts[2] || "")
    };
  }

  // 把增量结果应用到 state.items（普通素材）
  // 注意：line 里 catName 还是 "未分类/xxx" 这样的文件夹名，需要按 catName → catId 映射
  function applyItemsDelta(delta) {
    let changed = 0;
    // 删（先删，再建 id 映射：旧写法先建映射，被删掉的条目对象还留在 Map 里，
    //     后续 upsert 命中它只会改一个已经不在 state.items 里的孤儿对象）
    if (delta.deleted.length) {
      const dels = new Set(delta.deleted);
      const before = state.items.length;
      state.items = state.items.filter((it) => !dels.has(it.id));
      changed += before - state.items.length;
      for (const p of dels) delete scanIndex[p];
    }
    const byId = new Map();
    for (const it of state.items) byId.set(it.id, it);
    // 改/增（合并到同一逻辑：按 file 路径覆盖/新建）
    const upserts = delta.modified.concat(delta.added);
    for (const line of upserts) {
      const it = parseScanLine(line, { trash: false });
      if (!it) continue;
      scanIndex[it.file] = it._fp;
      delete it._fp;
      if (byId.has(it.id)) {
        // 修改：保留 id，update 字段（手动排序 order/加星 starred 保留本地值）
        const old = byId.get(it.id);
        old.name = it.name; old.thumb = it.thumb; old.kind = it.kind;
        old.createdAt = it.createdAt; old.size = it.size;
        old.categoryId = it.categoryId;
        old.starred = it.starred;                        // 磁盘 meta 是加星真相，同步回填
        if (!old.order) old.order = it.createdAt || Date.now();
        changed++;
      } else {
        // 新扫到的素材也要带 order（与 createdAt 对齐）：缺 order 时手动排序
        // 会把它当 0 排到最底，刚添加完顺序就“记不住/乱跳”，刷新后才补回来
        if (!it.order) it.order = it.createdAt || Date.now();
        state.items.push(it);
        byId.set(it.id, it);
        changed++;
      }
    }
    return changed;
  }

  function applyTrashDelta(delta) {
    let changed = 0;
    // 同 applyItemsDelta：先删再建映射，避免命中孤儿对象
    if (delta.deleted.length) {
      const dels = new Set(delta.deleted);
      const before = state.trash.length;
      state.trash = state.trash.filter((it) => !dels.has(it.id));
      changed += before - state.trash.length;
      for (const p of dels) delete scanIndex[p];
    }
    const byId = new Map();
    for (const it of state.trash) byId.set(it.id, it);
    // trash 行格式：cat(=="_TRASH_"):::psd:::png:::kind:::name:::createdAt:::size:::fp
    // parseScanLine 会把 p[0] 当 catName（找不到则 fallback uncat），但 id 用 file 绝对路径绝对唯一
    const upserts = delta.modified.concat(delta.added);
    for (const line of upserts) {
      const it = parseScanLine(line, { trash: true });
      if (!it) continue;
      scanIndex[it.file] = it._fp;
      delete it._fp;
      it.deletedAt = it.createdAt;
      it.fromCatName = "";
      if (byId.has(it.id)) {
        const old = byId.get(it.id);
        old.name = it.name; old.thumb = it.thumb; old.kind = it.kind;
        old.size = it.size;
        old.starred = it.starred;
        changed++;
      } else {
        state.trash.push(it);
        byId.set(it.id, it);
        changed++;
      }
    }
    return changed;
  }

  /* ============================================================
     分片增量同步（性能修复核心）
     ExtendScript 跑在 Photoshop 主线程上：一次性扫全库 + 逐个读 meta.json，
     素材多时会把 PS 锁死数十秒（"同步中…"卡死 PS 的根因）。
     现改为 Begin + 多次 Step：每个 Step 只处理一小批文件（约几十毫秒），
     面板在分片之间让出片刻 → 同步期间 PS 与面板都保持可响应。
     ============================================================ */
  const SCAN_BUDGET = 60;   // 每个分片最多处理的文件条目数
  const SCAN_GAP_MS = 30;   // 分片之间的让出时间（毫秒）
  let _syncRunning = false; // 是否有同步在跑
  let _syncPending = null;  // 运行中又收到同步请求 → 结束时补跑一次（合并，避免叠加大扫描）
  let _syncSeq = 0;         // 同步序号：递增即可让在途分片循环作废（可中断）
  let _rescueInFlight = false;  // 简单枚举救回是否在进行中（防叠加）
  let _rebuildRunning = false;  // 全量重建（simpleRebuildAssets）是否进行中：兜底救回需跳过，避免互踩作废
  let _rebuildFailCats = 0;     // 最近一次全量重建中枚举失败的分类数（>0 时同步收尾要提示）
  let _syncPillEl = null;
  function setSyncPill(text) {
    if (!_syncPillEl) _syncPillEl = document.getElementById("syncPill");
    if (!_syncPillEl) return;
    if (text) { _syncPillEl.textContent = text; _syncPillEl.hidden = false; }
    else      { _syncPillEl.hidden = true; }
  }

  // 解析一个分片的返回："added|...||modified|...||deleted|...||MORE/DONE"
  function _parseSliceDelta(body) {
    const parts = String(body || "").split("||");
    const lines = (s) => (s && s.length) ? s.split("|").filter((x) => x.length) : [];
    return {
      delta: { added: lines(parts[0] || ""), modified: lines(parts[1] || ""), deleted: lines(parts[2] || "") },
      done: (parts[3] === "DONE")
    };
  }

  // 跑一轮分片扫描（mode = "assets" | "trash"），合并所有分片 delta 后一次返回
  // idxStr：完整索引串；传 "__REUSE__" 复用宿主侧上次解析结果（免重发超大字符串）
  // seq 不等于当前 _syncSeq 时返回 null（被更新的扫描作废，如切换素材目录）
  async function _runSliceScan(mode, seq, idxStr) {
    const b0 = payload(await evalScript(
      "PSL_ScanBegin('" + esc(settings.assetDir) + "','" + esc(idxStr) + "','" + mode + "')"
    ));
    if (!b0 || String(b0).indexOf("ERR:") === 0) throw new Error(String(b0 || "ScanBegin 失败"));
    if (seq !== _syncSeq) return null;
    const acc = { added: [], modified: [], deleted: [] };
    for (;;) {
      if (seq !== _syncSeq) return null;
      const raw = payload(await evalScript("PSL_ScanStep(" + SCAN_BUDGET + ")"));
      if (seq !== _syncSeq) return null;
      if (!raw || String(raw).indexOf("ERR:") === 0) throw new Error(String(raw || "ScanStep 失败"));
      const r = _parseSliceDelta(raw);
      acc.added = acc.added.concat(r.delta.added);
      acc.modified = acc.modified.concat(r.delta.modified);
      acc.deleted = acc.deleted.concat(r.delta.deleted);
      if (r.done) break;
      await new Promise((rs) => setTimeout(rs, SCAN_GAP_MS));   // 让出：给 PS/UI 喘口气
    }
    return acc;
  }

  // 后台异步同步入口：优先走 Node 通道（<150ms），拿不到 node 时回退 PS 分片扫描
  function runBackgroundSync(opts) {
    opts = opts || {};
    if (MOCK || !hostReady || !settings.assetDir) return Promise.resolve();
    if (_syncRunning) { _syncPending = opts; return Promise.resolve(); }   // 合并：结束后再补一轮
    if (NODEIO) return runBackgroundSyncNode(opts);
    return runBackgroundSyncPS(opts);
  }

  // Node 版：一次枚举整库，PS 完全不参与
  async function runBackgroundSyncNode(opts) {
    opts = opts || {};
    _syncRunning = true;
    const seq = ++_syncSeq;
    const t0 = Date.now();
    let fallback = false;
    if (!opts.silent) setSyncPill("同步中…");
    try {
      const root = settings.assetDir;
      const d1 = nodeScanLibrary(root, "assets", scanIndex);
      if (seq !== _syncSeq) return;
      const d2 = nodeScanLibrary(root, "trash", scanIndex);
      if (seq !== _syncSeq) return;
      const c1 = applyItemsDelta(d1);
      const c2 = applyTrashDelta(d2);
      // 跨平台/换机兜底：清掉 file 不在当前素材根目录下的残留条目
      const g1 = state.items.filter((it) => it.file && !isUnderRoot(it.file));
      if (g1.length) state.items = state.items.filter((it) => !it.file || isUnderRoot(it.file));
      const g2 = state.trash.filter((t) => t.file && !isUnderRoot(t.file));
      if (g2.length) state.trash = state.trash.filter((t) => !t.file || isUnderRoot(t.file));
      if (g1.length || g2.length) {
        console.warn("[MuMu助手] 清理跨环境幽灵条目: 素材=" + g1.length + " 回收站=" + g2.length);
        for (const p of g1.concat(g2)) delete scanIndex[p.id];
      }
      allScanned = true;
      state.categories.forEach((c) => scannedCats.add(c.id));
      try { await applyOrderFromIndex(); } catch (e) { console.warn("[MuMu助手] 同步后恢复排序失败:", e); }
      saveState();
      saveScanIndex();
      if (c1 + c2 > 0 || g1.length || g2.length || opts.forceRender) renderAll();
      if (!opts.silent) {
        const total = c1 + c2;
        setSyncPill(total > 0 ? "已同步 (" + total + ")" : "已是最新");
        setTimeout(() => { if (!_syncRunning) setSyncPill(null); }, 1500);
      } else {
        setSyncPill(null);
      }
      console.log("[MuMu助手] Node 扫描完成: " + (Date.now() - t0) + "ms, items Δ=" + c1 +
                  " trash Δ=" + c2 + " 文件 " + Object.keys(d1.newIdx).length);
      scheduleIndexWrite();   // 同步完成后重建磁盘索引（覆盖外部增删改）
    } catch (e) {
      console.error("[MuMu助手] Node 扫描失败，改走 PS 分片链路:", e);
      fallback = true;
    } finally {
      _syncRunning = false;
      if (_syncPending) {
        const p = _syncPending; _syncPending = null;
        setTimeout(() => { runBackgroundSync(p); }, 120);  // 合并后补跑一轮
      }
    }
    if (fallback) { try { return await runBackgroundSyncPS(opts); } catch (e2) { console.error(e2); } }
  }

  // PS 版（旧链路）：分片执行，不卡 PS；Node 不可用时的回退
  async function runBackgroundSyncPS(opts) {
    opts = opts || {};
    if (MOCK || !hostReady || !settings.assetDir) return;
    if (_syncRunning) { _syncPending = opts; return; }   // 合并：结束后再补一轮
    _syncRunning = true;
    const seq = ++_syncSeq;
    if (!opts.silent) setSyncPill("同步中…");
    try {
      const idxStr = serializeScanIndex(scanIndex);
      // 1) 全量素材增量扫描（分片，不锁 PS）
      const d1 = await _runSliceScan("assets", seq, idxStr);
      if (d1 === null) return;                            // 被更新的扫描作废
      // 2) 回收站增量扫描：__REUSE__ 复用宿主侧已解析的索引，
      //    避免把超大索引串再传一遍（桥通信量减半）
      const d2 = await _runSliceScan("trash", seq, "__REUSE__");
      if (d2 === null) return;
      // 3) 应用 diff
      const c1 = applyItemsDelta(d1);
      const c2 = applyTrashDelta(d2);
      // 4) 跨平台/换机兜底：清掉 file 不在当前素材根目录下的残留条目
      //    （旧版本在别台机器/盘符写索引后，换环境打开可能补进“幽灵素材”，增量扫描不会删）
      const g1 = state.items.filter((it) => it.file && !isUnderRoot(it.file));
      if (g1.length) state.items = state.items.filter((it) => !it.file || isUnderRoot(it.file));
      const g2 = state.trash.filter((t) => t.file && !isUnderRoot(t.file));
      if (g2.length) state.trash = state.trash.filter((t) => !t.file || isUnderRoot(t.file));
      if (g1.length || g2.length) {
        console.warn("[MuMu助手] 清理跨环境幽灵条目: 素材=" + g1.length + " 回收站=" + g2.length);
        for (const p of g1.concat(g2)) delete scanIndex[p.id];
      }
      // 5) 标记"全量已扫"——后续切分类无需再按需扫
      allScanned = true;
      state.categories.forEach((c) => scannedCats.add(c.id));
      // 排序随库走：新库首次扫描（U盘拷贝/换机）条目刚入库，从磁盘索引恢复排序
      try { await applyOrderFromIndex(); } catch (e) { console.warn("[MuMu助手] 同步后恢复排序失败:", e); }
      // 6) 持久化
      saveState();
      saveScanIndex();
      // 7) 视图：仅在有变化时刷新（轻量）
      if (c1 + c2 > 0 || g1.length || g2.length || opts.forceRender) {
        renderAll();
      }
      if (!opts.silent) {
        const total = c1 + c2;
        setSyncPill(total > 0 ? "已同步 (" + total + ")" : "已是最新");
        setTimeout(() => { if (!_syncRunning) setSyncPill(null); }, 1500);
      } else {
        setSyncPill(null);
      }
      console.log("[MuMu助手] 后台同步完成(分片): items Δ=" + c1 + " trash Δ=" + c2);
      scheduleIndexWrite();   // 同步完成后重建磁盘索引（覆盖外部增删改）
    } catch (e) {
      console.error("[MuMu助手] 后台同步失败:", e);
      if (!opts.silent) {
        setSyncPill("同步失败");
        setTimeout(() => { if (!_syncRunning) setSyncPill(null); }, 2000);
      }
    } finally {
      _syncRunning = false;
      if (_syncPending) {
        const p = _syncPending; _syncPending = null;
        setTimeout(() => { runBackgroundSync(p); }, 120);  // 合并后补跑一轮
      } else if (!_rescueInFlight && !_rebuildRunning && !state.items.length && hostReady && settings.assetDir && !MOCK) {
        // ⚠ 兜底救回：同步跑完了但素材仍是 0 条（分片扫描链路异常/旧脚本残留等）
        //    → 稍后用无状态的简单枚举通道强制重建一次，确保磁盘上有的素材一定显示得出来
        //    _rebuildRunning 检查：全量重建进行中时跳过（重建完素材自然就有，避免互踩作废）
        _rescueInFlight = true;
        setTimeout(async () => {
          try {
            if (!state.items.length && !_rebuildRunning) {
              console.warn("[MuMu助手] 同步后仍无素材，启用简单枚举救回");
              const n = await simpleRebuildAssets();
              if (n > 0) renderAll();
            }
          } catch (e) { console.error("[MuMu助手] 救回重建失败:", e); }
          finally { _rescueInFlight = false; }
        }, 1500);
      }
    }
  }

  // 单分类按需扫描：毫秒级，扫完把结果并入 state.items
  async function scanOneCategory(catId) {
    if (MOCK || !hostReady || !settings.assetDir) return;
    if (scannedCats.has(catId)) return;
    const dir = catPath(catId);
    try {
      const raw = payload(await evalScript("PSL_ScanCategory('" + esc(dir) + "')"));
      if (!raw || raw.indexOf("ERR:") === 0) { scannedCats.add(catId); return; }
      const body = raw.indexOf("OK:") === 0 ? raw.substring(3) : raw;
      const lines = body.split("|").filter((s) => s.length);
      let added = 0;
      // ⚠ 原来用 state.items.findIndex 逐条找 → O(n²)，几千条素材会卡住主线程
      const pos = new Map();
      for (let i = 0; i < state.items.length; i++) pos.set(state.items[i].id, i);
      for (const line of lines) {
        const it = parseScanLine(line, { trash: false });
        if (!it) continue;
        // parseScanLine 按 catName 找 catId；如果该 catId 跟当前扫描的对不上就纠正一下
        if (it.categoryId !== catId) it.categoryId = catId;
        if (it._fp) { scanIndex[it.file] = it._fp; delete it._fp; }
        const idx = pos.get(it.id);
        if (idx !== undefined) state.items[idx] = it;
        else { pos.set(it.id, state.items.length); state.items.push(it); added++; }
      }
      scannedCats.add(catId);
      saveState();
      saveScanIndex();
      console.log("[MuMu助手] 按需扫描分类", catId, "新增", added);
      return added;
    } catch (e) { console.error("[MuMu助手] 按需扫描分类失败:", e); }
  }

  // 旧 API 兼容：force full scan，保留给"重置索引/异常修复"用（现同样走分片，大库不卡）
  async function discoverAssets() {
    if (MOCK || !hostReady || !settings.assetDir) return;
    _syncPending = null;
    const seq = ++_syncSeq;                 // 作废正在进行的后台同步
    try {
      // 全量 = 给个空 lastIndex，让宿主把所有现存文件都报为 added
      const d1 = await _runSliceScan("assets", seq, "");
      if (d1 === null) return;
      // 清空 items + scanIndex 重建
      state.items = [];
      for (const p in scanIndex) delete scanIndex[p];
      const c1 = applyItemsDelta(d1);

      const d2 = await _runSliceScan("trash", seq, "__REUSE__");
      if (d2 === null) return;
      state.trash = [];
      const c2 = applyTrashDelta(d2);

      scannedCats.clear();
      allScanned = true;
      state.categories.forEach((c) => scannedCats.add(c.id));
      saveState();
      saveScanIndex();
      renderAll();
      scheduleIndexWrite();   // 全量扫描后重建磁盘索引
      console.log("[MuMu助手] 全量扫描完成(分片): items=" + c1 + " trash=" + c2);
    } catch (e) { console.error("[MuMu助手] 全量扫描失败:", e); }
  }

  // 旧 API 兼容：单扫回收站（分片）
  async function discoverTrash() {
    if (MOCK || !hostReady || !settings.assetDir) return;
    _syncPending = null;
    const seq = ++_syncSeq;
    try {
      const idxStr = serializeScanIndex(scanIndex);
      const d = await _runSliceScan("trash", seq, idxStr);
      if (d === null) return;
      const c = applyTrashDelta(d);
      if (c > 0) { saveState(); saveScanIndex(); renderAll(); }
    } catch (e) { console.error("[MuMu助手] 扫描回收站失败:", e); }
  }

  /* ============================================================
     简单枚举重建（无状态通道，不依赖分片扫描的全局游标）
     逐分类调 PSL_ListCatAssets，一次性拿全量 → 清空重建 items。
     切库强制重建的首选通道；分片扫描异常时的可靠兜底。
     ============================================================ */
  async function simpleRebuildAssets(onProgress) {
    if (MOCK || !hostReady || !settings.assetDir) return 0;
    _syncPending = null;
    const seq = ++_syncSeq;                 // 作废在途的分片扫描，避免两套通道互踩
    _rebuildRunning = true;                 // 重建进行中：兜底救回跳过，避免 1.5s 后互踩作废本次重建
    let failedCats = 0;
    try {
      // 遍历源以磁盘为准：先列素材根目录的真实文件夹（JSX 侧已排除回收站），
      // 不依赖 state.categories —— 否则 syncCategoryFolders 静默失败时，
      // 同步下载到新文件夹的素材不在 state 分类里 → 重建扫不到 → “磁盘有、面板无”
      let dirs = [];
      try {
        const dl = payload(await evalScript("PSL_ListCatDirs('" + esc(settings.assetDir) + "')"));
        if (dl) dirs = String(dl).split("|").filter((d) => String(d || "").trim());
      } catch (e) { /* 枚举磁盘分类失败 → 回退 state.categories */ }
      const catList = dirs.length ? dirs : state.categories.map((c) => c.dir || safeDirName(c.name));
      // 磁盘文件夹补全进面板分类（保留已有分类的颜色/名称配置，只补新分类）
      if (dirs.length) {
        const known = {};
        state.categories.forEach((c) => { known[(c.dir || safeDirName(c.name)).toLowerCase()] = 1; });
        let added = 0;
        for (const d of dirs) {
          const nm = String(d).trim();
          const key = nm.toLowerCase();
          if (known[key]) continue;
          const dup = state.categories.find((c) => c.name && c.name.toLowerCase() === key);
          if (dup) { dup.dir = nm; known[key] = 1; continue; }
          state.categories.push({ id: "c" + Date.now().toString(36) + added, name: nm, dir: nm, color: pickColor() });
          known[key] = 1;
          added++;
        }
        if (added) toast("已从素材文件夹同步 " + added + " 个分类");
      }
      // 增量重建：分片指纹扫描（与后台同步同通道），指纹相同自动跳过，只处理新增/变化文件，
      // 远快于全量枚举；scanIndex 缺失/损坏时自然退化为全量（全部判新增）
      // compress=true：每次重建索引都检查 psd 配套缩略图，超 120px 就压缩覆盖（图片原图不碰）
      if (onProgress) onProgress(2, "正在增量重建索引（只处理变化文件）…");
      let c1 = 0, c2 = 0;
      try {
        const d1 = await _runSliceScan("assets", seq, serializeScanIndex(scanIndex));
        if (d1 === null) return -1;
        const d2 = await _runSliceScan("trash", seq, "__REUSE__");
        if (d2 === null) return -1;
        c1 = applyItemsDelta(d1);
        c2 = applyTrashDelta(d2);
      } catch (eIncr) {
        // 回退：分片链路异常（旧脚本残留等）→ 用无状态枚举通道逐分类全量重建（原能力保留）
        console.warn("[MuMu助手] 增量重建失败，回退全量枚举:", eIncr);
        const items2 = [];
        for (const dirName of catList) {
          if (seq !== _syncSeq) return -1;
          if (onProgress)
            onProgress(Math.round((catList.indexOf(dirName) + 1) / catList.length * 100), "正在重建索引 " + (catList.indexOf(dirName) + 1) + "/" + catList.length + "：" + dirName);
          try {
            const body = payload(await evalScript(
              "PSL_ListCatAssets('" + esc(settings.assetDir) + "','" + esc(dirName) + "')",
              120000
            ));
            if (seq !== _syncSeq) return -1;
            if (body) {
              for (const ln of String(body).split("|")) {
                if (!ln) continue;
                const it = parseScanLine(ln);
                if (it) {
                  if (it._fp) { scanIndex[it.file] = it._fp; delete it._fp; }
                  items2.push(it);
                }
              }
            }
          } catch (e) {
            console.error("[MuMu助手] 简单枚举分类失败 " + dirName + ":", e);
            failedCats++;
          }
        }
        if (seq !== _syncSeq) return -1;
        state.items = items2;                // 磁盘即真相：整体替换，绝不与旧条目合并
        c1 = items2.length;
      }
      if (seq !== _syncSeq) return -1;
      allScanned = true;
      scannedCats.clear();
      state.categories.forEach((c) => scannedCats.add(c.id));
      _rebuildFailCats = failedCats;
      // 排序随库走：重建会丢失手动排序，从磁盘索引恢复
      try { await applyOrderFromIndex(); } catch (e) { console.warn("[MuMu助手] 重建后恢复排序失败:", e); }
      saveState();
      saveScanIndex();
      scheduleIndexWrite();   // 重建完成后把磁盘真相固化进索引
      console.log("[MuMu助手] 重建完成: 素材=" + state.items.length + " Δ=" + (c1 + c2) + (failedCats ? " 失败分类=" + failedCats : ""));
      return state.items.length;
    } finally {
      _rebuildRunning = false;
    }
  }

  /* ============================================================
     切换素材库：强制全量重建
     原则：旧库的一切状态全部作废，磁盘即唯一真相。
     分类重置为默认分类，由新库磁盘文件夹反向同步生成；
     素材/回收站/扫描索引全部从新库磁盘重扫，不复用任何旧缓存。
     ============================================================ */
  async function rebuildForNewLibrary() {
    // 1) 彻底清空旧库状态（含 missingIds，避免旧路径残留干扰新库显示）
    state.items = [];
    state.trash = [];
    for (const p in scanIndex) delete scanIndex[p];
    missingIds.clear();
    scannedCats.clear();
    allScanned = false;
    filterCat = "";
    settings.lastFilter = "";
    // 2) 分类重置：只留默认分类，绝不把旧分类结构带进新库
    state.categories = [{
      id: "uncat", name: DEFAULT_CAT_NAME, color: "#9aa3bd", def: true, dir: DEFAULT_CAT_NAME
    }];
    saveState();
    saveScanIndex();

    if (!isCEP || !hostReady || !settings.assetDir) {
      renderAll();
      return 0;
    }
    // 3) 以新库磁盘为唯一来源重建：分类 ← 文件夹；素材/回收站 ← 索引文件或全量枚举
    //    新库带 .mu_index.json → 直接读索引秒渲染（后台静默增量校正磁盘真相），
    //    无索引 → 回退全量枚举重建（首选举简单枚举通道，扫出 0 条再用分片扫描补）
    try { await syncCategoryFolders(); } catch (e) { console.error("[MuMu助手] 切库重建 syncCategoryFolders:", e); }
    let n = 0;
    try { n = await quickAlignNewLibrary(); } catch (e) { console.error("[MuMu助手] 切库重建 quickAlignNewLibrary:", e); }
    if (n < 0) {
      try { n = await simpleRebuildAssets(); } catch (e) { console.error("[MuMu助手] 切库重建 simpleRebuildAssets:", e); }
      if (n <= 0) {
        try { await discoverAssets(); } catch (e) { console.error("[MuMu助手] 切库重建 discoverAssets:", e); }
      }
      try { await discoverTrash(); }     catch (e) { console.error("[MuMu助手] 切库重建 discoverTrash:", e); }
    }
    console.log("[MuMu助手] 切库重建完成: 分类=" + state.categories.length +
                " 素材=" + state.items.length + " 回收站=" + state.trash.length);
    return state.items.length;
  }

  // 在资源管理器中打开该分类的文件夹
  async function openCategoryFolder(catId) {
    if (MOCK) { toast("演示模式无法打开本地目录"); return; }
    if (!await needHost()) { toast("宿主脚本未加载，可重开面板刷新", true); return; }
    try { await evalScript("PSL_OpenFolder('" + esc(catPath(catId)) + "')"); }
    catch (e) { toast("打开失败：" + e.message, true); }
  }

  /* ============================================================
     文本输入弹窗
     ============================================================ */
  const modalMask = $("#modalMask");
  const modalTitle = $("#modalTitle");
  let modalInput = $("#modalInput");   // let：每次弹窗重建节点，修复 CEF 输入法上下文问题
  let modalResolve = null;

  // 输入弹窗的键盘处理：组合中（e.isComposing / keyCode 229）不拦截不提交，
  // 否则拼音选字的 Enter/空格被当确定/取消，候选字上不去、弹窗被误关
  function modalKeydown(e) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") { e.preventDefault(); finishModal(modalInput.value); }
    else if (e.key === "Escape") { e.preventDefault(); finishModal(null); }
  }

  async function askText(title, def) {
    // ⚠ 优先用 PS 原生输入框，而不是面板里的 HTML 弹窗。
    // 实测结论：CEP 面板的输入法上下文一旦失效，换节点、显式 blur、甚至
    // 重载整个面板都救不回来（重载只重建页面，重建不了 Chromium 那层 IME 绑定）。
    // ExtendScript 的 prompt() 是 Photoshop 自己的窗口，走 Windows 原生输入法
    // 通道，中文一定打得出来 —— 所以改名/新建分类这类"一次性输入"直接走原生。
    // 宿主不可用（演示模式 / 还没连上）时，才退回下面的面板弹窗。
    if (hostReady && !MOCK) {
      const v = await nativeInput(title, def);
      // undefined = 原生框不可用 → 落到下面的面板弹窗兜底
      if (v !== undefined) return (v === null || v === "") ? null : v;
    }
    return new Promise((resolve) => {
      // 上一个弹窗若还挂着，先结掉，避免 resolve 泄漏
      if (modalResolve) { const r = modalResolve; modalResolve = null; r(null); }
      modalResolve = resolve;
      modalTitle.textContent = title;
      modalInput.value = def || "";
      modalMask.hidden = false;
      setTimeout(() => {
        // ⚠ 重建全新 input 节点：CEF 老版本对「hidden 反复切换的同一 input」
        //   偶发不建立输入法(TSF)上下文，表现为拼音打不出中文；
        //   新节点强制重新初始化（Vue 等 SPA 的弹窗 input 每次打开都是新节点，所以正常）
        const prevVal = modalInput.value;
        const fresh = modalInput.cloneNode(false);
        modalInput.parentNode.replaceChild(fresh, modalInput);
        modalInput = fresh;
        modalInput.value = prevVal;
        bindModalInput(modalInput);     // 内部会挂 keydown + IME 自愈
        modalInput.focus();
        modalInput.select();
      }, 30);
    });
  }
  function finishModal(value) {
    modalMask.hidden = true;
    if (modalResolve) { const r = modalResolve; modalResolve = null; r(value); }
  }
  function bindModalInput(el) {
    modalInput = el;
    el.addEventListener("keydown", modalKeydown);
    bindIme(el, "modal");
  }
  $("#modalOk").addEventListener("click", () => finishModal(modalInput.value));
  $("#modalCancel").addEventListener("click", () => finishModal(null));
  bindModalInput(modalInput);
  modalMask.addEventListener("mousedown", (e) => {
    if (e.target === modalMask) finishModal(null);  // 点遮罩空白处关闭
  });

  /* ---------- 确认弹窗（不可逆操作专用） ---------- */
  const confMask = $("#confMask");
  const confTitle = $("#confTitle");
  const confMsg = $("#confMsg");
  let confResolve = null;

  function askConfirm(title, msg) {
    return new Promise((resolve) => {
      if (confResolve) { const r = confResolve; confResolve = null; r(false); }
      confResolve = resolve;
      confTitle.textContent = title;
      confMsg.textContent = msg;
      confMask.hidden = false;
    });
  }
  function finishConfirm(v) {
    confMask.hidden = true;
    if (confResolve) { const r = confResolve; confResolve = null; r(v); }
  }
  $("#confOk").addEventListener("click", () => finishConfirm(true));
  $("#confCancel").addEventListener("click", () => finishConfirm(false));
  confMask.addEventListener("mousedown", (e) => {
    if (e.target === confMask) finishConfirm(false);
  });

  /* ============================================================
     设置弹窗
     ============================================================ */
  const setMask = $("#setMask");
  const globalSetMask = $("#globalSetMask");
  let setDir = $("#setDir");       // let：IME 自愈时会整节点替换（见 IME 模块）
  const setClick = $("#setClick");
  const setSize = $("#setSize");
  const setSizeVal = $("#setSizeVal");
  const setTrashDays = $("#setTrashDays");
  const trashSizeText = $("#trashSizeText");
  const cleanResidue = $("#cleanResidue");
  const cleanResidueHint = $("#cleanResidueHint");
  const themeGrid = $("#themeGrid");
  let setRemote = $("#setRemote"); // 同上：远程路径里常有中文目录名
  const remoteCheck = $("#remoteCheck");
  const rebuildIndex = $("#rebuildIndex");
  const remoteStatusEl = $("#remoteStatus");
  const syncProgress = $("#syncProgress");
  const syncFill = $("#syncFill");
  const syncStepText = $("#syncStepText");
  const updateCheck = $("#updateCheck");
  const updateProgress = $("#updateProgress");
  const updFill = $("#updFill");
  const updStepText = $("#updStepText");
  const updDir = $("#updDir");
  const updStatus = $("#updStatus");

  function markThemeChips(key) {
    themeGrid.querySelectorAll(".theme-chip").forEach((el) => {
      el.classList.toggle("active", el.dataset.theme === key);
    });
  }

  function openSettings() {
    setDir.value = settings.assetDir || "";
    setClick.value = settings.clickMode === "double" ? "double" : "single";
    setSize.value = settings.cardSize || 120;
    setSizeVal.textContent = setSize.value + " px";
    setRemote.value = settings.remotePath || "";
    setRemoteStatus("");
    markGlobalSearch();
    if (setTrashDays) setTrashDays.value = String(Number(settings.trashDays) || 0);
    if (trashSizeText) {
      let bytes = 0;
      for (const t of state.trash) bytes += Number(t.size) || 0;
      trashSizeText.textContent = "回收站当前 " + state.trash.length + " 项 · " + fmtSize(bytes);
    }
    refreshResidueHint();
    setMask.hidden = false;
  }
  function closeSettings() { setMask.hidden = true; }

  /* ---------- 素材库残留清理（设置面板「清理残留」） ----------
     只清理 app 自己产生、且扫描时根本用不上的碎片：
       1) 同目录存在同前缀 PSD，但按扫描配对规则没有被任何 PSD 选中的 _t_<数字>.png
          （重复缩略图 / 错配残留）
       2) 没有同目录对应 PSD 的 .meta.json
     不会动 PSD、图片素材、正常缩略图、.mu_index.json，也不删被 state 引用的缩略图。 */
  function collectResidueFiles() {
    if (!NODEIO || !NODEIO.fs) return { files: [], bytes: 0, error: "当前环境不支持读取素材目录" };
    const root = assetRoot();
    if (!root) return { files: [], bytes: 0, error: "请先设置素材保存位置" };
    const fs = NODEIO.fs;
    const out = [];
    const protectedThumbs = new Set();
    const addProtected = (arr) => {
      for (const it of (arr || [])) {
        if (it && it.thumb) protectedThumbs.add(_nrm(it.thumb).toLowerCase());
      }
    };
    addProtected(state.items);
    addProtected(state.trash);
    let rootEntries = [];
    try { rootEntries = nodeEntries(root); }
    catch (e) { return { files: [], bytes: 0, error: "读取素材目录失败：" + (e && e.message ? e.message : e) }; }
    for (const de of rootEntries) {
      if (!de || !de.isDirectory() || !de.name || de.name.charAt(0) === ".") continue;
      const dir = _nrm(root + "/" + de.name);
      let entries = [];
      try { entries = nodeEntries(dir); } catch (e2) { continue; }
      const nameSet = new Set();
      const psds = [], pngs = [], metas = [];
      const thumbPrefix = new Map();   // 前缀小写 → Map(时间戳 → 文件名)，保持目录枚举顺序与扫描一致
      const psdPrefix = new Map();     // 前缀小写 → true（用于判断 _t_数字.png 是否属于配套缩略图）
      for (const f of entries) {
        if (!f || !f.isFile()) continue;
        const nm = f.name || "";
        if (!nm || nm.charAt(0) === ".") continue;
        const low = nm.toLowerCase();
        nameSet.add(low);
        if (low.lastIndexOf(".psd") === low.length - 4) {
          const stem = nm.slice(0, -4);
          psds.push(stem);
          const m = /^(.+)_(\d+)$/.exec(stem);
          if (m) psdPrefix.set(m[1].toLowerCase(), true);
        } else if (low.lastIndexOf(".png") === low.length - 4) {
          pngs.push(nm);
          const m = /^(.+)_t_(\d+)$/.exec(nm.slice(0, -4));
          if (m) {
            const k = (m[1] + "_t_").toLowerCase();
            if (!thumbPrefix.has(k)) thumbPrefix.set(k, new Map());
            thumbPrefix.get(k).set(m[2], nm);
          }
        } else if (low.lastIndexOf(".meta.json") === low.length - 10) {
          metas.push(nm);
        }
      }
      // 按 nodeScanCategory 的 findThumb 规则算出每个 PSD 实际会用的那张缩略图
      const usedThumbs = new Set();
      for (const base of psds) {
        const aLow = (base + "_t.png").toLowerCase();
        if (nameSet.has(aLow)) { usedThumbs.add((dir + "/" + aLow).toLowerCase()); continue; }
        const m = /^(.+)_(\d+)$/.exec(base);
        if (!m) continue;
        const map = thumbPrefix.get((m[1] + "_t_").toLowerCase());
        if (!map || !map.size) continue;
        let chosen = map.get(m[2]);
        if (!chosen) {
          const targetTs = Number(m[2]);
          let best = "", bestDiff = Infinity;
          map.forEach((nm, ts) => {
            const diff = Math.abs(Number(ts) - targetTs);
            if (diff <= THUMB_PAIR_TOLERANCE_MS && diff < bestDiff) { bestDiff = diff; best = nm; }
          });
          chosen = best;
        }
        if (chosen) usedThumbs.add((dir + "/" + chosen).toLowerCase());
      }
      for (const nm of pngs) {
        const m = /^(.+)_t_(\d+)$/.exec(nm.slice(0, -4));
        if (!m) continue;
        if (!psdPrefix.has(m[1].toLowerCase())) continue;   // 无同前缀 PSD：扫描会当普通图片素材，不能删
        const full = dir + "/" + nm;
        const lowFull = full.toLowerCase();
        if (usedThumbs.has(lowFull) || protectedThumbs.has(lowFull)) continue;
        let size = 0;
        try { size = fs.statSync(full).size || 0; } catch (e3) {}
        out.push({ path: full, rel: de.name + "/" + nm, size: size, kind: "thumb" });
      }
      for (const nm of metas) {
        const base = nm.slice(0, -10);
        if (nameSet.has((base + ".psd").toLowerCase())) continue;
        const full = dir + "/" + nm;
        let size = 0;
        try { size = fs.statSync(full).size || 0; } catch (e4) {}
        out.push({ path: full, rel: de.name + "/" + nm, size: size, kind: "meta" });
      }
    }
    let bytes = 0;
    for (const f of out) bytes += Number(f.size) || 0;
    return { files: out, bytes: bytes };
  }

  function refreshResidueHint() {
    if (!cleanResidueHint) return;
    if (MOCK) { cleanResidueHint.textContent = "演示模式不支持清理残留"; return; }
    if (!NODEIO || !NODEIO.fs) { cleanResidueHint.textContent = "当前环境不支持自动清理残留"; return; }
    if (!settings.assetDir) { cleanResidueHint.textContent = "请先设置素材保存位置"; return; }
    const res = collectResidueFiles();
    if (res.error) { cleanResidueHint.textContent = res.error; return; }
    if (!res.files.length) { cleanResidueHint.textContent = "未发现残留文件"; return; }
    cleanResidueHint.textContent = "发现 " + res.files.length + " 个残留文件（" + fmtSize(res.bytes) + "），点击清理";
  }

  if (cleanResidue) {
    cleanResidue.addEventListener("click", async () => {
      if (MOCK) { toast("演示模式无法清理残留"); return; }
      if (!NODEIO || !NODEIO.fs) { toast("当前环境不支持自动清理，请重开面板重试", true); return; }
      if (!settings.assetDir) { toast("请先设置素材保存位置", true); return; }
      const res = collectResidueFiles();
      if (res.error) { toast(res.error, true); return; }
      if (!res.files.length) { toast("没有发现残留文件"); refreshResidueHint(); return; }
      const ok = await askConfirm("清理残留文件",
        "发现 " + res.files.length + " 个无用碎片文件（" + fmtSize(res.bytes) + "），包括未使用的旧缩略图和没有对应 PSD 的 meta 文件。只会删除这些残留，不会动 PSD 和图片素材，确认清理？");
      if (!ok) return;
      const oldText = cleanResidue.textContent;
      cleanResidue.disabled = true;
      cleanResidue.textContent = "清理中…";
      let deleted = 0, failed = 0, freed = 0;
      try {
        for (const f of res.files) {
          try {
            NODEIO.fs.unlinkSync(f.path);
            deleted++;
            freed += Number(f.size) || 0;
          } catch (eDel) {
            failed++;
            console.warn("[MuMu助手] 删除残留文件失败:", f.path, eDel);
          }
        }
        refreshResidueHint();
        if (failed > 0) toast("已清理 " + deleted + " 个残留文件（" + fmtSize(freed) + "），另有 " + failed + " 个删除失败", true);
        else toast("已清理 " + deleted + " 个残留文件，释放 " + fmtSize(freed));
        console.log("[MuMu助手] 清理残留文件: 删除=" + deleted + " 失败=" + failed + " 释放=" + freed + " bytes");
      } finally {
        cleanResidue.disabled = false;
        cleanResidue.textContent = oldText;
      }
    });
  }

  function openGlobalSettings() {
    const verEl = $("#verText");
    if (verEl) {
      verEl.textContent = "MuMu助手 v" + REQUIRED_SCRIPT_VERSION +
        (hostScriptVersion
          ? " · 已连接 PS（脚本 v" + hostScriptVersion + "）"
          : " · 未连接 PS（脚本未加载）");
    }
    markThemeChips(settings.theme || "midgray");
    syncModuleToggles();
    if (_availableUpdateVersion && !_updating) {
      const curStatus = updStatus ? String(updStatus.textContent || "") : "";
      if (!curStatus) {
        setUpdateStatus("发现新版本 v" + _availableUpdateVersion + "（当前 v" + REQUIRED_SCRIPT_VERSION + "），点击「检查更新」下载并安装。", "");
      }
    }
    if (globalSetMask) globalSetMask.hidden = false;
  }
  function closeGlobalSettings() { if (globalSetMask) globalSetMask.hidden = true; }

  $("#settingsBtn").addEventListener("click", openSettings);
  setMask.addEventListener("mousedown", (e) => { if (e.target === setMask) closeSettings(); });
  const globalSettingsBtn = $("#globalSettingsBtn");
  if (globalSettingsBtn) globalSettingsBtn.addEventListener("click", openGlobalSettings);
  if (globalSetMask) globalSetMask.addEventListener("mousedown", (e) => { if (e.target === globalSetMask) closeGlobalSettings(); });

  // 全局设置：画笔库 / LUT库 独立开关（关闭后隐藏板块，下次开面板不加载对应代码）
  const toggleBrushModuleBtn = $("#toggleBrushModule");
  if (toggleBrushModuleBtn) toggleBrushModuleBtn.addEventListener("click", () => {
    setModuleEnabled("brushes", !isModuleEnabled("brushes"));
  });
  const toggleLutModuleBtn = $("#toggleLutModule");
  if (toggleLutModuleBtn) toggleLutModuleBtn.addEventListener("click", () => {
    setModuleEnabled("luts", !isModuleEnabled("luts"));
  });

  // 作者 VX：点击复制到剪贴板
  const authorVx = $("#authorVx");
  if (authorVx) {
    authorVx.addEventListener("click", async () => {
      const text = authorVx.textContent.trim();
      try {
        await navigator.clipboard.writeText(text);
        authorVx.classList.add("copied");
        toast("已复制 VX：" + text);
        setTimeout(() => authorVx.classList.remove("copied"), 1400);
      } catch (e) {
        // 兼容旧 CEP/无 clipboard API：用临时 input 兜底
        try {
          const tmp = document.createElement("input");
          tmp.value = text;
          document.body.appendChild(tmp);
          tmp.select();
          document.execCommand("copy");
          document.body.removeChild(tmp);
          authorVx.classList.add("copied");
          toast("已复制 VX：" + text);
          setTimeout(() => authorVx.classList.remove("copied"), 1400);
        } catch (e2) {
          toast("复制失败，请手动复制：" + text, true);
        }
      }
    });
  }

  // 实时预览缩略图大小
  setSize.addEventListener("input", () => {
    setSizeVal.textContent = setSize.value + " px";
    document.documentElement.style.setProperty("--card-min", setSize.value + "px");
    // 实时重算列数；卡片是正方形，.thumb-wrap 用 top/left/right/bottom:0 自动铺满，
    // 不能再把滑块像素值写成它的内联 height：列宽由 1fr 均分通常比 cardSize 大，
    // 写死高度会让缩略图只铺上半截，下半截露出卡片深色底（拖动滑块后出现“不透明遮罩”的根因）。
    recalcCols(Number(setSize.value));
    const wraps = grid.querySelectorAll(".thumb-wrap");
    for (let i = 0; i < wraps.length; i++) {
      if (wraps[i].style.height) wraps[i].style.height = "";
    }
  });

  // 主题选择：点选即即时预览 + 立刻落盘（设置面板没有保存按钮，不存重启就回默认）
  themeGrid.querySelectorAll(".theme-chip").forEach((el) => {
    el.addEventListener("click", () => {
      const key = el.dataset.theme;
      settings.theme = key;
      saveSettings();
      markThemeChips(key);
      applyPresetTheme(key);   // 即时预览
    });
  });

  // 通用工具：需要 hostscript 时自动重试一次（cover 偶发时序问题）
  async function needHost() {
    if (hostReady) return true;
    console.log("[MuMu助手] hostReady=false, 重试 ensureHost…");
    if (await ensureHost()) { hostReady = true; return true; }
    return false;
  }

  $("#setBrowse").addEventListener("click", async () => {
    if (MOCK) { toast("演示模式无法调用系统目录选择框"); return; }
    if (!await needHost()) { toast("宿主脚本未加载，可重开面板刷新", true); return; }
    try {
      const r = await evalScript("PSL_PickFolder('" + esc(setDir.value) + "')");
      setDir.value = payload(r);
      await applyDirChange();      // 选完目录立刻生效，不需要再点保存
    } catch (e) {
      if (e.message !== "CANCEL") toast("选择目录失败：" + e.message, true);
    }
  });

  $("#setOpen").addEventListener("click", async () => {
    if (MOCK) { toast("演示模式无法打开本地目录"); return; }
    if (!await needHost()) { toast("宿主脚本未加载，可重开面板刷新", true); return; }
    try { await evalScript("PSL_OpenFolder('" + esc(setDir.value) + "')"); }
    catch (e) { toast("打开失败：" + e.message, true); }
  });

  /* ---------- 设置面板：改完即生效（没有保存/取消按钮） ----------
     每个控件改动后立刻写 settings + 落盘，不需要点保存；
     素材目录特殊：只在输入框失焦/回车（change）时才校验并换库，
     否则每敲一个字符就会触发一次全量重建。 */
  const normDir = (s) => String(s || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");

  let _applyingDir = false;
  async function applyDirChange() {
    if (_applyingDir) return;
    const oldDir = normDir(settings.assetDir);
    const rawDir = String(setDir.value || "").trim();
    let newDir = normDir(rawDir);
    if (newDir === oldDir) return;
    if (!newDir) {                                  // 清空输入框不算换库
      setDir.value = settings.assetDir || "";
      toast("素材保存位置不能为空", true);
      return;
    }
    _applyingDir = true;
    try {
      if (!MOCK && hostReady) {
        // 校验目录可写（不存在就创建）
        try { newDir = payload(await evalScript("PSL_EnsureFolder('" + esc(newDir) + "')")); }
        catch (e) { toast("保存位置无效：" + e.message, true); setDir.value = settings.assetDir || ""; return; }
      }
      // ⚠ 换库 = 纯粹切到另一个库：旧库的分类结构绝不带进新库（由 rebuildForNewLibrary 统一处理）
      settings.assetDir = newDir;
      saveSettings();
      setDir.value = newDir;
      await rebuildForNewLibrary();

      if (isCEP && hostReady) {
        // 自动进入第一个有素材的分类（没有则回欢迎界面/空状态）
        const counts = {};
        for (const it of state.items) counts[it.categoryId] = (counts[it.categoryId] || 0) + 1;
        const first = state.categories.find((c) => counts[c.id] > 0);
        if (first) {
          filterCat = first.id;
          settings.lastFilter = first.id;
          saveSettings();
        }
        // 兜底：重建后仍是 0 条（扫描中途异常/脚本时序问题）→ 静默重试，最多 3 次
        if (!state.items.length) {
          let tries = 0;
          const retryRebuild = async () => {
            if (state.items.length || tries >= 3) return;
            tries++;
            console.warn("[MuMu助手] 换库重建后仍为 0 条，第 " + tries + " 次重试");
            try { await rebuildForNewLibrary(); renderAll(); } catch (e) { console.error("[MuMu助手] 重试重建失败:", e); }
            if (!state.items.length) setTimeout(retryRebuild, 3000);
          };
          setTimeout(retryRebuild, 3000);
        }
        renderGrid();
        toast("已切换到新素材库");
      } else {
        toast("已切换保存位置（重开面板后重新联动 PS）");
      }
    } finally {
      _applyingDir = false;
    }
  }
  setDir.addEventListener("change", applyDirChange);
  setDir.addEventListener("keydown", (e) => { if (e.key === "Enter") setDir.blur(); });

  // 点击方式：改完即生效
  setClick.addEventListener("change", () => {
    settings.clickMode = setClick.value === "double" ? "double" : "single";
    saveSettings();
    renderGrid();
  });

  /* ---------- 回收站自动清理（32.3.15） ----------
     按 deletedAt 判断（不用文件 mtime，拷贝/move 会改时间），只删 state 里登记过的条目，
     不会碰用户手动丢进 _回收站 文件夹的文件。0 = 不自动清理（默认，删除不可逆，谨慎为先）。 */
  async function purgeOldTrash(days) {
    const d = Number(days) || 0;
    if (d <= 0) return 0;
    const cutoff = Date.now() - d * 86400000;
    const old = state.trash.filter((t) => Number(t.deletedAt) > 0 && Number(t.deletedAt) < cutoff);
    if (!old.length) return 0;
    if (!MOCK && hostReady) {
      const spec = old.map((t) => (t.file || "") + "|" + (t.thumb || "")).join("\n");
      try { await evalScript('PSL_DeleteAssets("' + esc(spec) + '")', 60000); }
      catch (e) { console.warn("[MuMu助手] 自动清理回收站失败：", e && e.message); return 0; }
    }
    const ids = new Set(old.map((t) => t.id));
    old.forEach((t) => { if (t.file) delete scanIndex[t.file]; });
    state.trash = state.trash.filter((t) => !ids.has(t.id));
    saveState();
    scheduleIndexWrite();
    return old.length;
  }

  if (setTrashDays) {
    setTrashDays.addEventListener("change", async () => {
      const days = Number(setTrashDays.value) || 0;
      if (days > 0) {
        const ok = await askConfirm("开启自动清理",
          "回收站里超过 " + days + " 天的素材会被永久删除（无法恢复）。以后每次打开面板自动执行。");
        if (!ok) { setTrashDays.value = String(Number(settings.trashDays) || 0); return; }
      }
      settings.trashDays = days;
      saveSettings();
      if (days > 0) {
        const n = await purgeOldTrash(days);
        if (n > 0) {
          renderGrid();
          toast("已清理回收站 " + n + " 项（超过 " + days + " 天）");
        }
      }
      if (trashSizeText) {
        let bytes = 0;
        for (const t of state.trash) bytes += Number(t.size) || 0;
        trashSizeText.textContent = "回收站当前 " + state.trash.length + " 项 · " + fmtSize(bytes);
      }
    });
  }

  // 缩略图尺寸：拖动实时预览，停下 400ms 后落盘
  let _sizeSaveTimer = null;
  setSize.addEventListener("input", () => {
    clearTimeout(_sizeSaveTimer);
    _sizeSaveTimer = setTimeout(() => {
      settings.cardSize = Number(setSize.value) || 120;
      saveSettings();
    }, 400);
  });
  setSize.addEventListener("change", () => {
    settings.cardSize = Number(setSize.value) || 120;
    saveSettings();
  });

  // 远程路径：输入即防抖落盘（防止打完字没点别处直接关面板/PS，change 事件不触发就丢），
  // 失焦/回车时立即再存一次
  let _remoteSaveTimer = null;
  function persistRemoteInput() {
    const v = String(setRemote.value || "").trim();
    if (v === String(settings.remotePath || "")) return false;
    settings.remotePath = v;
    saveSettings();
    return true;
  }
  setRemote.addEventListener("input", () => {
    clearTimeout(_remoteSaveTimer);
    _remoteSaveTimer = setTimeout(() => { try { persistRemoteInput(); } catch (e) {} }, 300);
  });
  setRemote.addEventListener("change", () => {
    clearTimeout(_remoteSaveTimer);
    if (persistRemoteInput()) setRemoteStatus("");
  });
  setRemote.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      clearTimeout(_remoteSaveTimer);
      if (persistRemoteInput()) setRemoteStatus("");
    }
  });

  /* ============================================================
     远程路径素材库（SMB / HTTP，仅手动检查时同步，不自动更新）
     ============================================================ */
  function setRemoteStatus(text, ok) {
    if (!remoteStatusEl) return;
    remoteStatusEl.textContent = text || "";
    remoteStatusEl.className = "remote-status" + (ok === undefined ? "" : ok ? " ok" : " err");
  }

  // 操作进度条（「检查远程素材」「重建本地索引」共用）：pct 传 null 隐藏，0-100 显示
  function setSyncProgress(pct, text) {
    if (!syncProgress) return;
    if (pct == null) { syncProgress.hidden = true; return; }
    syncProgress.hidden = false;
    syncFill.style.width = (pct < 0 ? 0 : pct > 100 ? 100 : pct) + "%";
    syncStepText.textContent = text || "";
  }

  let _syncPollTimer = null;
  function stopSyncPoll() {
    if (_syncPollTimer) { clearInterval(_syncPollTimer); _syncPollTimer = null; }
  }
  // SMB 同步是单次桥接调用（JSX 端复制文件），期间拿不到返回 → 轮询 JSX 写的进度文件
  function startSyncPoll() {
    stopSyncPoll();
    _syncPollTimer = setInterval(async () => {
      try {
        const m = /^OK:(.*)$/.exec(String(await evalScript("PSL_ReadSyncProgress()") || ""));
        if (!m) return;
        const parts = String(m[1]).split("|");
        if (parts[0] === "STEP:SCAN") {
          const cur = Number(parts[1]), tot = Number(parts[2]);
          if (tot > 0 && cur >= 0) {
            setSyncProgress(Math.min(99, Math.round(cur / tot * 100)), "正在扫描素材 " + cur + "/" + tot + " 个分类");
          } else {
            setSyncProgress(0, "正在对比远程素材…");
          }
        } else if (parts[0] === "STEP:COPY") {
          const cur = Number(parts[1]) || 0, tot = Number(parts[2]) || 1;
          const pct = Math.round(cur / tot * 100);
          setSyncProgress(pct, "正在复制素材 " + cur + "/" + tot + " 个分类" + (parts[3] ? "：" + parts[3] : ""));
        } else if (parts[0] === "STEP:DONE") {
          setSyncProgress(100, "复制完成，正在更新本地索引…");
        }
      } catch (e) { /* 轮询失败忽略，下次再试 */ }
    }, 500);
  }

  // 解析远程路径：smb:// 、\\ 、// 前缀 → { type, path }（仅支持 SMB，HTTP 已移除）；
  // POSIX 绝对路径（Mac 上 SMB 挂载点 /Volumes/共享名/素材库）原样放行，
  // smb:// 转换出的 //server/share 只对 Windows UNC 有效，Mac 需用挂载后的路径
  function normRemotePath(p) {
    const s = String(p || "").trim();
    if (/^smb:\/\//i.test(s)) return { type: "smb", path: "//" + s.slice(6).replace(/\/+/g, "/") };
    if (/^\\/.test(s)) return { type: "smb", path: s.replace(/\\/g, "/") };
    if (/^\/\//.test(s)) return { type: "smb", path: s };
    if (/^\/[^\/]/.test(s)) return { type: "smb", path: s };   // Mac：/Volumes/…（已挂载）
    return null;
  }

  function pathJoin(a, b) {
    return String(a).replace(/\/+$/, "") + "/" + String(b);
  }

  // GitHub 更新检查用：CEP 的 fetch 可直接查询 API（默认 20s 超时兜底，防网络卡死面板）
  async function fetchRemote(url, timeoutMs) {
    const ctrl = window.AbortController ? new AbortController() : null;
    const ms = (Number(timeoutMs) > 0) ? Number(timeoutMs) : 20000;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), ms) : null;
    try {
      return await fetch(url, { cache: "no-store", signal: ctrl ? ctrl.signal : undefined });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // 统一入口：设置面板「检查远程素材」按钮
  async function syncRemoteAssets() {
    if (MOCK) { toast("演示模式不支持远程同步", true); return; }
    if (!hostReady) { toast("PS 联动未就绪，请重开面板后重试", true); return; }
    if (!settings.assetDir) { toast("请先在设置里确定素材保存位置", true); return; }
    const raw = (setRemote.value || settings.remotePath || "").trim();
    if (!raw) { toast("请先填写远程路径（smb://、\\\\服务器\\共享；Mac 用 /Volumes/…）", true); return; }
    const norm = normRemotePath(raw);
    if (!norm) { toast("无法识别的远程路径格式（支持 smb://、\\\\服务器\\共享；Mac 用 /Volumes/…）", true); return; }
    settings.remotePath = raw;
    saveSettings();
    remoteCheck.disabled = true;
    rebuildIndex.disabled = true;
    try {
      await syncRemoteSmb(norm.path);
    } finally {
      remoteCheck.disabled = false;
      rebuildIndex.disabled = false;
    }
  }

  /* ---------- 远程素材库同步（Node 直连，32.3.19） ----------
     旧链路在 ExtendScript 里同步跑：① 每个素材都 _pslFindThumb 枚举一次远程目录 → O(N²) 次 SMB 请求；
     ② 远程索引指纹(mtime:size) 与本地指纹对比，本地复制后 mtime 变成复制时间永远对不上 → 等于每次都全量校验；
     ③ 全程占用 PS 主线程，PS 卡死、面板只能轮询进度文件；evalScript 还有 120 秒超时。
     新链路：面板 Node 异步读写远程（不经过 PS 主线程）：
       1) 先校验：优先读远程 .mu_index.json，没有才列远程目录；每条素材与本地同步清单
          .mu_sync_manifest.json（记录上次同步的远程指纹）对比，再核对本地文件存在且大小一致；
       2) 只把有差异的素材加入待更新队列（先校验完再开始复制）；
       3) 流式复制（先写 .mumu_tmp 再改名，失败不破坏旧文件），主文件 + 配套缩略图/meta 一起更新；
       4) 同步清单与远程索引指纹保持一致，下次同样的库校验秒过。
     Node 不可用时回落 PSL_SyncRemoteSmb（JSX 端也已修掉 O(N²)）。 */
  function nodeRemotePath(root) {
    let r = String(root || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (!r) return "";
    const mac = /mac|iphone|ipad/i.test((typeof navigator !== "undefined" && (navigator.platform || navigator.userAgent)) || "");
    if (!mac && r.indexOf("//") === 0) return r.replace(/\//g, "\\");   // Windows UNC：\\server\share\...
    return r;
  }
  async function nodeSyncRemote(remoteRoot, localRoot) {
    const fs = NODEIO && NODEIO.fs, pt = NODEIO && NODEIO.path;
    if (!fs || !pt || typeof fs.createReadStream !== "function" || typeof fs.readdir !== "function") {
      return "ERR:NodeUnsupported";
    }
    const rf = nodeRemotePath(remoteRoot);
    const locBase = String(localRoot || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (!rf) return "ERR:无法访问远程路径（路径为空）";
    if (!locBase) return "ERR:本地素材根目录不可用";

    const pReaddir = (d) => new Promise((resolve, reject) => {
      try {
        fs.readdir(d, { withFileTypes: true }, (err, list) => {
          if (err) return reject(err);
          const out = [];
          for (const de of (list || [])) {
            if (typeof de === "string") out.push({ name: de, isDir: null });
            else out.push({ name: de.name, isDir: (typeof de.isDirectory === "function" ? de.isDirectory() : null) });
          }
          resolve(out);
        });
      } catch (eOpt) {
        try {
          fs.readdir(d, (err, list) => {
            if (err) return reject(err);
            resolve((list || []).map((n) => ({ name: n, isDir: null })));
          });
        } catch (e2) { reject(e2); }
      }
    });
    const pStat = (p) => new Promise((resolve, reject) => { fs.stat(p, (e, st) => e ? reject(e) : resolve(st)); });
    const pReadFile = (p) => new Promise((resolve, reject) => { fs.readFile(p, "utf8", (e, s) => e ? reject(e) : resolve(s)); });
    const pWriteFile = (p, d) => new Promise((resolve, reject) => { fs.writeFile(p, d, "utf8", (e) => e ? reject(e) : resolve()); });
    const pRename = (a, b) => new Promise((resolve, reject) => { fs.rename(a, b, (e) => e ? reject(e) : resolve()); });
    const pUnlink = (p) => new Promise((resolve) => { try { fs.unlink(p, () => resolve()); } catch (e) { resolve(); } });
    // 流式复制：先写临时文件再改名，复制中途失败/断网不会留下半截文件
    function nodeCopyFile(src, dst) {
      // tmp 必须声明在 Promise 外层：后面的 .then/.catch 都要用，
      // 放在 executor 里会变成局部变量 → ReferenceError: tmp is not defined → 每次复制全失败
      const tmp = dst + ".mumu_tmp";
      return new Promise((resolve, reject) => {
        let done = false, rs, ws;
        const fail = (e) => {
          if (done) return;
          done = true;
          try { rs && rs.destroy(); } catch (x) {}
          try { ws && ws.destroy(); } catch (x) {}
          try { fs.unlink(tmp, function () {}); } catch (x) {}
          reject(e);
        };
        try {
          rs = fs.createReadStream(src);
          ws = fs.createWriteStream(tmp);
        } catch (e) { return fail(e); }
        rs.on("error", fail);
        ws.on("error", fail);
        // 用 close 而不是 finish：Windows 上 finish 时文件句柄可能还没释放，紧接着 rename 会偶发 EBUSY
        ws.on("close", function () { if (done) return; done = true; resolve(); });
        rs.pipe(ws);
      }).then(function () {
        return new Promise((resolve, reject) => {
          fs.rename(tmp, dst, function (e) {
            if (!e) return resolve();
            // Windows 上目标已存在时 rename 可能失败：先删旧文件再改名
            try { fs.unlink(dst, function () { fs.rename(tmp, dst, (e2) => e2 ? reject(e2) : resolve()); }); }
            catch (eU) { reject(eU); }
          });
        });
      }).catch(function (e) { try { fs.unlink(tmp, function () {}); } catch (x) {} throw e; });
    }

    // 远程分类清单（根目录层级列表；没权限/路径错直接报错）
    let rootEntries;
    try { rootEntries = await pReaddir(rf); }
    catch (eRoot) { return "ERR:无法访问远程路径（" + (eRoot && eRoot.code ? eRoot.code : eRoot.message) + "）"; }
    const catNames = [];
    for (const de of rootEntries) {
      if (!de.name || de.name.charAt(0) === "." || de.name === TRASH_DIR) continue;
      let isDir = de.isDir;
      if (isDir === null) { try { isDir = (await pStat(pt.join(rf, de.name))).isDirectory(); } catch (e) { continue; } }
      if (isDir) catNames.push(de.name);
    }

    // 先校验：收集远程素材清单（relKey → {cat,name,rfAbs,remoteFp,remoteSize,remoteMtime,thumbName,metaName,meta}）
    setSyncProgress(0, "正在校验远程素材…");
    let entries = [];
    let remoteIndex = null;
    try {
      const o = JSON.parse(await pReadFile(pt.join(rf, ".mu_index.json")));
      if (o && Array.isArray(o.items)) remoteIndex = o;
    } catch (eIdx) {}

    if (remoteIndex) {
      for (const e of remoteIndex.items) {
        if (!e || !e.file) continue;
        const parts = String(e.file).replace(/\\/g, "/").split("/");
        if (parts.length < 2) continue;
        const name = parts.pop();
        const cat = parts.pop();
        if (!name || !cat || cat.charAt(0) === "." || cat === TRASH_DIR) continue;
        const low = name.toLowerCase();
        if (!isAssetName(low)) continue;
        const dot = name.lastIndexOf(".");
        const base = dot > 0 ? name.substring(0, dot) : name;
        let thumbName = "";
        if (e.thumb) {
          const tp = String(e.thumb).replace(/\\/g, "/").split("/");
          thumbName = tp[tp.length - 1] || "";
        }
        let fp = String(e.fp || "");
        const fm = /^(\d+):(\d+)$/.exec(fp);
        if (!fm) fp = "";
        entries.push({
          cat: cat, name: name, base: base,
          rfAbs: pt.join(rf, cat, name),
          remoteFp: fp,
          remoteSize: fm ? Number(fm[2]) : Number(e.size || 0),
          remoteMtime: fm ? Number(fm[1]) : 0,
          thumbName: thumbName,
          metaName: base + ".meta.json",
          meta: { kind: e.kind || "", name: e.name || "", createdAt: e.createdAt || 0, star: e.star ? 1 : 0 },
          hasMeta: true
        });
      }
    } else {
      // 远程没有索引（或索引损坏）：列目录 + 按文件名规则配对缩略图（每个分类只列一次，绝不 O(N²)）
      for (const cat of catNames) {
        let list;
        try { list = await pReaddir(pt.join(rf, cat)); } catch (e) { continue; }
        const names = [];
        for (const de of list) {
          if (de.isDir === true || !de.name || de.name.charAt(0) === ".") continue;
          names.push(de.name);
        }
        const nameSet = {}, psdStems = {}, psdPrefix = {}, thumbPrefix = {};
        for (const nm of names) {
          const low = nm.toLowerCase();
          nameSet[low] = 1;
          if (low.length > 4 && low.lastIndexOf(".psd") === low.length - 4) {
            const stem = nm.substring(0, nm.length - 4);
            psdStems[stem.toLowerCase()] = 1;
            const pm = /^(.+)_(\d+)$/.exec(stem);
            if (pm) {
              const pk = pm[1].toLowerCase();
              if (!psdPrefix[pk]) psdPrefix[pk] = {};
              psdPrefix[pk][pm[2]] = 1;
            }
          } else if (low.length > 4 && low.lastIndexOf(".png") === low.length - 4) {
            const mp = /^(.+)_t_(\d+)$/.exec(nm.substring(0, nm.length - 4));
            if (mp) {
              const tk = (mp[1] + "_t_").toLowerCase();
              if (!thumbPrefix[tk]) thumbPrefix[tk] = {};
              thumbPrefix[tk][mp[2]] = nm;
            }
          }
        }
        const isThumbOfPsd = (pngName) => {
          const low = pngName.toLowerCase();
          if (low.lastIndexOf(".png") !== low.length - 4) return false;
          const stem = pngName.substring(0, pngName.length - 4);
          if (/_t$/.test(stem)) return !!psdStems[stem.substring(0, stem.length - 2).toLowerCase()];
          const m2 = /^(.+)_t_(\d+)$/.exec(stem);
          if (m2) { const o = psdPrefix[m2[1].toLowerCase()]; return !!(o && Object.keys(o).length); }
          return false;
        };
        const findThumb = (base0) => {
          if (nameSet[(base0 + "_t.png").toLowerCase()]) return base0 + "_t.png";
          const m2 = /^(.+)_(\d+)$/.exec(base0);
          if (!m2) return "";
          const map = thumbPrefix[(m2[1] + "_t_").toLowerCase()];
          if (!map) return "";
          if (map[m2[2]]) return map[m2[2]];
          const targetTs = Number(m2[2]);
          let best = "", bestDiff = Infinity;
          const ks = Object.keys(map);
          for (let ki = 0; ki < ks.length; ki++) {
            const diff = Math.abs(Number(ks[ki]) - targetTs);
            if (diff <= THUMB_PAIR_TOLERANCE_MS && diff < bestDiff) { bestDiff = diff; best = map[ks[ki]]; }
          }
          return best;
        };
        for (const nm of names) {
          const low = nm.toLowerCase();
          if (!isAssetName(low)) continue;
          if (isThumbOfPsd(nm)) continue;
          const dot = nm.lastIndexOf(".");
          const base = dot > 0 ? nm.substring(0, dot) : nm;
          const rfAbs = pt.join(rf, cat, nm);
          let st;
          try { st = await pStat(rfAbs); } catch (e) { continue; }
          if (!st.isFile()) continue;
          entries.push({
            cat: cat, name: nm, base: base, rfAbs: rfAbs,
            remoteFp: Math.floor(st.mtimeMs) + ":" + st.size,
            remoteSize: st.size, remoteMtime: Math.floor(st.mtimeMs),
            thumbName: findThumb(base), metaName: base + ".meta.json",
            meta: null, hasMeta: false
          });
        }
      }
    }

    // 读本地同步清单（记住上次成功同步的远程指纹，避免每次把“复制时间≠远程 mtime”误判成更新）
    const manifestPath = pt.join(locBase, ".mu_sync_manifest.json");
    let manifest = { v: 1, remote: remoteRoot, files: {} };
    try {
      const mo = JSON.parse(await pReadFile(manifestPath));
      if (mo && typeof mo === "object" && String(mo.remote || "") === String(remoteRoot) && mo.files && typeof mo.files === "object") manifest = mo;
    } catch (eM) {}
    const oldFiles = manifest.files || {};
    const newFiles = {};
    const toCopy = [];
    let failed = 0, skipped = 0;

    for (const e of entries) {
      const key = (e.cat + "/" + e.name).toLowerCase();
      const lfAbs = pt.join(locBase, e.cat, e.name);
      if (!e.remoteFp) {
        try {
          const rst = await pStat(e.rfAbs);
          e.remoteFp = Math.floor(rst.mtimeMs) + ":" + rst.size;
          e.remoteSize = rst.size;
          e.remoteMtime = Math.floor(rst.mtimeMs);
        } catch (eSt) { failed++; if (oldFiles[key]) newFiles[key] = oldFiles[key]; continue; }
      }
      let lst = null;
      try { const st = await pStat(lfAbs); if (st && st.isFile()) lst = st; } catch (eLs) {}
      let needCopy = false;
      let isNew = false;
      if (!lst) {
        needCopy = true; isNew = true;
      } else {
        const oldFp = oldFiles[key];
        if (oldFp) {
          // 有同步记录：远程指纹变了，或本地文件大小与记录不一致 → 重新拉
          if (String(oldFp) !== String(e.remoteFp)) needCopy = true;
          else if (e.remoteSize > 0 && lst.size !== e.remoteSize) needCopy = true;
        } else {
          // 首次升级/新文件没有同步记录：本地已有且大小一致、修改时间不早于远程 → 视为早已同步，只补登记
          if (!(lst.size === e.remoteSize && Math.floor(lst.mtimeMs) >= (e.remoteMtime || 0))) needCopy = true;
        }
      }
      if (needCopy) {
        toCopy.push({ e: e, lfAbs: lfAbs, key: key, isNew: isNew });
      } else {
        newFiles[key] = e.remoteFp;
        skipped++;
      }
    }

    // 校验完成后再更新：只复制有差异的文件
    let added = 0, updated = 0;
    const changedLines = [];
    const totalCopy = toCopy.length;
    if (!totalCopy) setSyncProgress(100, "校验完成：全部 " + entries.length + " 个素材已是最新，无需更新");
    for (let ci = 0; ci < totalCopy; ci++) {
      const job = toCopy[ci];
      const e = job.e;
      setSyncProgress(Math.round(ci / totalCopy * 100),
        "校验完成，正在更新 " + (ci + 1) + "/" + totalCopy + "：" + e.cat + "/" + e.name + "（跳过 " + skipped + " 个）");
      try {
        const localCatDir = pt.join(locBase, e.cat);
        try { if (!fs.existsSync(localCatDir)) fs.mkdirSync(localCatDir); } catch (eMk) {}
        await nodeCopyFile(e.rfAbs, job.lfAbs);
        // 配套缩略图：本地没有，或远程更小才复制（保留较小预览图的既有规则）
        let localThumb = "";
        if (e.thumbName) {
          const rThumb = pt.join(rf, e.cat, e.thumbName);
          const lThumb = pt.join(locBase, e.cat, e.thumbName);
          try {
            const rst = await pStat(rThumb);
            let ltSt = null;
            try { ltSt = await pStat(lThumb); } catch (eT1) {}
            if (!ltSt || rst.size < ltSt.size) await nodeCopyFile(rThumb, lThumb);
            localThumb = _nrm(lThumb);
          } catch (eT2) {
            try { if (fs.existsSync(lThumb)) localThumb = _nrm(lThumb); } catch (eT3) {}
          }
        }
        // 配套 meta.json
        if (e.metaName) {
          try {
            const rMeta = pt.join(rf, e.cat, e.metaName);
            const rst = await pStat(rMeta);
            if (rst.isFile()) await nodeCopyFile(rMeta, pt.join(locBase, e.cat, e.metaName));
          } catch (eMt) {}
        }
        if (job.isNew) added++; else updated++;
        newFiles[job.key] = e.remoteFp;
        // 增量条目行（与扫描行同格式），面板直接解析入列免全量重建
        const lst2 = await pStat(job.lfAbs);
        const localFp = Math.floor(lst2.mtimeMs) + ":" + lst2.size;
        let meta = e.meta || {};
        if (!e.hasMeta && e.metaName) {
          try {
            const mo2 = JSON.parse(await pReadFile(pt.join(locBase, e.cat, e.metaName)));
            if (mo2 && typeof mo2 === "object") meta = mo2;
          } catch (eR2) {}
        }
        changedLines.push(e.cat + ":::" + _nrm(job.lfAbs) + ":::" + localThumb + ":::" +
          (meta.kind || "") + ":::" + (meta.name || "") + ":::" + (meta.createdAt || 0) + ":::" +
          (lst2.size || 0) + ":::" + localFp + ":::" + (meta.star ? 1 : 0));
      } catch (eCopy) {
        failed++;
        // 失败时保留旧清单指纹，下次校验会继续判定为“有差异”并重试
        if (oldFiles[job.key]) newFiles[job.key] = oldFiles[job.key];
        console.warn("[MuMu助手] 同步复制失败:", e.cat + "/" + e.name, eCopy && eCopy.message);
      }
    }
    // 落盘同步清单（原子替换）
    try {
      manifest.v = 1;
      manifest.remote = remoteRoot;
      manifest.ts = Date.now();
      manifest.files = newFiles;
      const mtxt = JSON.stringify(manifest);
      const mtmp = manifestPath + ".mumu_tmp";
      await pWriteFile(mtmp, mtxt);
      try { await pRename(mtmp, manifestPath); }
      catch (eRm) { await pUnlink(mtmp); await pWriteFile(manifestPath, mtxt); }
    } catch (eMf) { console.warn("[MuMu助手] 写同步清单失败:", eMf && eMf.message); }

    return "OK:added=" + added + ",updated=" + updated + ",failed=" + failed +
      (catNames.length ? "\nCATS:" + catNames.join("\u0001") : "") +
      (changedLines.length ? "\n" + changedLines.join("\n") : "");
  }

  // SMB / UNC：优先面板 Node 异步直连（不卡 PS）；Node 不可用/不支持时回落 JSX 端
  async function syncRemoteSmb(remoteRoot) {
    setRemoteStatus("正在连接远程素材库…");
    setSyncProgress(0, "正在连接远程素材库…");
    let res = null;
    let viaNode = false;
    if (NODEIO && NODEIO.fs && NODEIO.path && typeof NODEIO.fs.createReadStream === "function") {
      try {
        res = await nodeSyncRemote(remoteRoot, settings.assetDir);
        viaNode = res !== "ERR:NodeUnsupported";
      } catch (eNode) {
        console.warn("[MuMu助手] Node 同步失败，回落 PS 脚本：", eNode && eNode.message);
        res = null;
      }
    }
    if (!viaNode) {
      startSyncPoll();
      try {
        res = await evalScript(
          "PSL_SyncRemoteSmb('" + esc(remoteRoot) + "','" + esc(settings.assetDir) + "')",
          1800000
        );
      } finally {
        stopSyncPoll();
      }
    }
    try {
      const m = /added=(\d+),updated=(\d+),failed=(\d+)/.exec(res);
      if (!m) throw new Error(res);
      const failedN = Number(m[3]);
      // 同步返回里附带了远程分类清单（CATS: 行）与实际复制的素材行：
      // 面板据此增量合并（免全量重建）+ 删除对齐（远程改名/删除的分类本地不保留）
      const allLines = String(res).split("\n").filter((l) => l.trim());
      let catLine = "";
      const lines = allLines.filter((l) => {
        if (l.indexOf("CATS:") === 0) { catLine = l.slice(5); return false; }
        return true;
      });
      const remoteCats = catLine ? catLine.split("\u0001").filter((x) => x) : [];
      setSyncProgress(100, "复制完成，正在更新面板…");
      // 磁盘已变化：先同步分类文件夹（补新分类），再增量合并复制的素材
      try { await syncCategoryFolders(true); } catch (e) { console.error("[MuMu助手] 同步后同步分类失败:", e); }
      if (lines.length) {
        const its = [];
        for (const ln of lines) {
          const it = parseScanLine(ln);
          if (it) { delete it._fp; its.push(it); }
        }
        if (its.length) { mergeItems(its); saveState(); saveScanIndex(); }
      }
      // 删除对齐：远程已改名/删除的分类 → 本地对应文件夹移入回收站（防"改名后两份素材"）
      try { await pruneLocalCats(remoteCats); } catch (e) { console.error("[MuMu助手] 同步后删除对齐失败:", e); }
      // 排序随库走（单向，以远程为准）：读远程 .mu_index.json 的排序应用到本地
      try {
        const ris = await evalScript("PSL_ReadIndex('" + esc(remoteRoot) + "')");
        const rs = payload(ris);
        if (rs && String(rs).indexOf("ERR:") !== 0) {
          if (applyOrderFromParsed(JSON.parse(rs), true)) saveState();
        }
      } catch (eR) { /* 远程无索引或读取失败：跳过排序同步 */ }
      reclassifyItems();
      renderAll();
      jumpToCategoryWithItems();
      scheduleIndexWrite();
      setSyncProgress(null);
      setRemoteStatus(
        "完成：新增 " + m[1] + " 个，更新 " + m[2] + " 个" +
        (failedN ? "，失败 " + m[3] + " 个" : ""),
        failedN === 0
      );
    } catch (e) {
      setSyncProgress(null);
      setRemoteStatus("检查失败：" + e.message, false);
    } finally {
      stopSyncPoll();
    }
  }

  // 远程同步删除对齐：远程已不存在的本地分类文件夹 → 整体移入回收站（可恢复，不物理删除），
  // 面板同步移除对应分类与素材条目；仅远程清单非空时执行（远程路径填错/空库不误删本地）
  async function pruneLocalCats(remoteCatNames) {
    if (MOCK || !hostReady || !assetRoot()) return 0;
    const remote = new Set((remoteCatNames || []).map((n) => String(n || "").trim().toLowerCase()));
    if (!remote.size) return 0;
    let list;
    try {
      list = payload(await evalScript("PSL_ListCatDirs('" + esc(assetRoot()) + "')"));
    } catch (e) {
      console.error("[MuMu助手] 删除对齐列目录失败:", e);
      return 0;
    }
    const dirs = String(list || "").split("|")
      .map((d) => String(d || "").trim())
      .filter((d) => d && d.toLowerCase() !== TRASH_DIR.toLowerCase());
    const goneDirs = dirs.filter((d) => !remote.has(d.toLowerCase()));
    if (!goneDirs.length) return 0;
    let removed = 0;
    for (const d of goneDirs) {
      try {
        const r = payload(await evalScript("PSL_TrashCatDir('" + esc(assetRoot()) + "','" + esc(d) + "')"));
        if (String(r).indexOf("ERR:") === 0) { console.warn("[MuMu助手] 回收分类失败:", d, r); continue; }
        removed++;
      } catch (e) { console.warn("[MuMu助手] 回收分类失败:", d, e); }
    }
    if (removed) {
      const gone = new Set(goneDirs.map((d) => d.toLowerCase()));
      const beforeC = state.categories.length;
      state.categories = state.categories.filter((c) => !gone.has((c.dir || safeDirName(c.name)).toLowerCase()));
      const beforeI = state.items.length;
      state.items = state.items.filter((it) => {
        const p = String(it.file || "").replace(/\\/g, "/");
        const dir = p.slice(0, p.lastIndexOf("/"));
        const dn = dir.slice(dir.lastIndexOf("/") + 1);
        return !gone.has(dn.toLowerCase());
      });
      const nDel = beforeC - state.categories.length + beforeI - state.items.length;
      if (nDel > 0) {
        saveState();
        saveScanIndex();
        toast("远程已删除 " + removed + " 个分类，本地对应分类已移入回收站");
      }
    }
    return removed;
  }





  // 同步完成后面板仍停在看不到素材的视图时，自动跳到一个有素材的分类：
  // ① 欢迎界面（filterCat 空）：直接跳第一个非空分类；
  // ② 停在具体分类且该分类恰好没有素材（同步的素材进了别的分类）：
  //    ⚠ 也跳——否则用户看到的就是“磁盘有素材、面板没有”
  function jumpToCategoryWithItems() {
    if (filterCat === TRASH_VIEW) return;   // 回收站视图不打扰
    const counts = {};
    for (const it of state.items) counts[it.categoryId] = (counts[it.categoryId] || 0) + 1;
    if (filterCat) {
      if ((counts[filterCat] || 0) > 0) return;   // 当前分类有素材，不打扰
      const first = state.categories.find((c) => counts[c.id] > 0);
      if (first) {
        setFilter(first.id);
        toast("素材已同步到「" + first.name + "」，当前分类无素材，已自动切换");
      }
      return;
    }
    const first = state.categories.find((c) => counts[c.id] > 0);
    if (first) {
      setFilter(first.id);
      toast("素材已同步，自动切到「" + first.name + "」");
    }
  }

  // 纠正存量条目的分类：磁盘文件夹已在（如远程同步的素材），但 state 里被标成
  // 未分类（parseScanLine 找不到分类时的 fallback）→ 按文件所在文件夹重新归类
  function reclassifyItems() {
    const uncatDir = DEFAULT_CAT_NAME.toLowerCase();
    let changed = 0;
    for (const it of state.items) {
      const p = String(it.file || "").replace(/\\/g, "/");
      const dir = p.slice(0, p.lastIndexOf("/"));
      const dirName = dir.slice(dir.lastIndexOf("/") + 1);
      if (!dirName || dirName.toLowerCase() === uncatDir) continue;
      const cat = state.categories.find((c) => c.dir && c.dir.toLowerCase() === dirName.toLowerCase()) ||
                  state.categories.find((c) => c.name && c.name.toLowerCase() === dirName.toLowerCase());
      if (cat && it.categoryId !== cat.id) { it.categoryId = cat.id; changed++; }
    }
    if (changed) {
      console.log("[MuMu助手] 重新归类 " + changed + " 个素材");
      saveState();
      renderGrid();
    }
    return changed;
  }

  // 手动「重建索引」：以磁盘为准强制全量重建（分类 ← 文件夹，素材 ← 枚举），
  // 远程同步后面板仍不显示素材时的手动兜底（用户点设置里的「重建索引」按钮）
  async function rebuildIndexNow() {
    if (MOCK) { toast("演示模式无法重建索引"); return; }
    if (!hostReady) { toast("PS 联动未就绪，请重开面板后重试", true); return; }
    if (!settings.assetDir) { toast("请先在设置里确定素材保存位置", true); return; }
    if (_rebuildRunning) { toast("重建正在进行中，请稍候", true); return; }
    rebuildIndex.disabled = true;
    rebuildIndex.textContent = "重建中…";
    remoteCheck.disabled = true;
    setSyncProgress(0, "正在准备重建索引…");
    startSyncPoll();   // 增量扫描分片进度走轮询（STEP:SCAN|已扫分类|总分类）
    try {
      try { await syncCategoryFolders(true); } catch (e) { console.error("[MuMu助手] 重建索引同步分类失败:", e); }
      const n = await simpleRebuildAssets((p, t) => setSyncProgress(p, t));
      stopSyncPoll();
      reclassifyItems();
      renderAll();
      jumpToCategoryWithItems();
      setSyncProgress(null);
      if (n < 0) toast("重建被并发的同步打断，请稍后重试", true);
      else if (_rebuildFailCats > 0)
        toast("重建完成：共 " + n + " 个素材（有 " + _rebuildFailCats + " 个分类枚举失败，可能缺失）", true);
      else toast("重建完成：共 " + n + " 个素材（增量扫描）");
    } catch (e) {
      stopSyncPoll();
      setSyncProgress(null);
      toast("重建失败：" + e.message, true);
    } finally {
      stopSyncPoll();
      rebuildIndex.disabled = false;
      rebuildIndex.textContent = "重建本地索引";
      remoteCheck.disabled = false;
    }
  }

  remoteCheck.addEventListener("click", () => syncRemoteAssets());
  rebuildIndex.addEventListener("click", () => rebuildIndexNow());
  
    /* ============================================================
       检查更新：查询 GitHub Releases，有新版本则静默下载并覆盖部署
       链路：fetch API 查最新版本 → 生成 ps1（下载/解压/覆盖/写结果）
         → JSX 落盘 + vbs 隐藏窗口启动 → 轮询 result.txt → toast 结果
       ============================================================ */
    let _updating = false;
  
    // 平台检测（更新脚本按平台生成：Windows → ps1 + VBS；Mac → sh + nohup）
    const IS_MAC = /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || "");
  
    // 插件安装目录（与 _loadHostJsx 相同的取法，正斜杠、去尾斜杠）
    function getExtDir() {
      try {
        let ext = "";
        try { ext = String(cep.fs.getSystemPath(cep.fs.EXTENSION)); } catch (eFs) {}
        if (!ext) { try { ext = String(cep.getSystemPath("extension")); } catch (e2) {} }
        if (!ext) return "";
        ext = decodeURI(String(ext)).replace(/^file:\/{2,3}/, "").replace(/\\/g, "/");
        return ext.replace(/\/+$/, "");
      } catch (e) { return ""; }
    }
  
    // 生成更新脚本（全 ASCII；ps1 由 PowerShell 执行，单引号字符串避免转义地狱）
    // 阶段进度写 progress.txt：DOWNLOAD <pct>（流式下载真实百分比）→ EXTRACT → INSTALL
    function buildUpdatePs1(tag, extDir, wantVer) {
      return [
        "$ErrorActionPreference = 'Stop'",
        "$tmp = Join-Path $env:TEMP 'MuMuHelper_update'",
        "$zip = Join-Path $tmp 'update.zip'",
        "$ex  = Join-Path $tmp 'ex'",
        "$res = Join-Path $tmp 'result.txt'",
        "$prg = Join-Path $tmp 'progress.txt'",
        "$url = 'https://github.com/fouliny/layerlibrary/releases/download/" + tag + "/MuMuHelper-" + tag + ".zip'",
        "$ext = '" + extDir + "'",
        "$want = '" + String(wantVer || "").replace(/[^0-9.]/g, "") + "'",
        // 最先把上一轮遗留的结果/进度清掉（JSX 启动前也清过一次，双保险）：防止面板读到旧 OK 假成功
        "if (-not (Test-Path $tmp)) { New-Item -ItemType Directory -Path $tmp | Out-Null }",
        "if (Test-Path $res) { Remove-Item $res -Force -ErrorAction SilentlyContinue }",
        "if (Test-Path $prg) { Remove-Item $prg -Force -ErrorAction SilentlyContinue }",
        "Start-Sleep -Seconds 1",
        "'STEP:START' | Out-File $prg -Encoding ascii",
        "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12",
        "$err = ''",
        // ① 流式下载：每 64KB 写一次真实百分比 + 已下载/总大小（KB），面板进度条实时反映
        "try {",
        "  'STEP:DOWNLOAD 0' | Out-File $prg -Encoding ascii",
        "  $req = [System.Net.HttpWebRequest]::Create($url)",
        "  $req.Timeout = 180000",
        "  $resp = $req.GetResponse()",
        "  try {",
        "    $total = [int64]$resp.ContentLength",
        "    $stream = $resp.GetResponseStream()",
        "    $fs = [System.IO.File]::Create($zip)",
        "    try {",
        "      $buf = New-Object byte[] 65536",
        "      $done = [int64]0",
        "      while (($n = $stream.Read($buf, 0, $buf.Length)) -gt 0) {",
        "        $fs.Write($buf, 0, $n)",
        "        $done = $done + $n",
        "        if ($total -gt 0) {",
        "          $pct = [int](100 * $done / $total)",
        "          'STEP:DOWNLOAD ' + $pct + ' ' + [int]($done / 1024) + ' ' + [int]($total / 1024) | Out-File $prg -Encoding ascii",
        "        }",
        "      }",
        "    } finally { $fs.Close() }",
        "  } finally { $resp.Close() }",
        "  if ((Get-Item $zip).Length -lt 10000) { throw 'size' }",
        "} catch { $err = 'DOWNLOAD' }",
        // ② 解压 + 校验（必需文件齐全且体积正常，防止半个包直接盖上去）
        "if (-not $err) {",
        "  try {",
        "    'STEP:EXTRACT' | Out-File $prg -Encoding ascii",
        "    if (Test-Path $ex) { Remove-Item $ex -Recurse -Force }",
        "    Expand-Archive -Path $zip -DestinationPath $ex -Force",
        "    foreach ($need in @('CSXS/manifest.xml','main.js','index.html','styles.css','JSX/hostscript.jsx')) {",
        "      $np = Join-Path $ex $need",
        "      if (-not (Test-Path $np)) { throw 'manifest' }",
        "      if ((Get-Item $np).Length -lt 500) { throw 'manifest' }",
        "    }",
        "  } catch { $err = 'EXTRACT' }",
        "}",
        // ③ 备份 → 覆盖 → 校验 → 失败回滚（32.3.15）
        //    以前直接 Copy-Item 覆盖运行中的扩展目录：复制到一半失败就是半新半旧、插件报废。
        "if (-not $err) {",
        "  try {",
        "    'STEP:INSTALL' | Out-File $prg -Encoding ascii",
        "    $bak = Join-Path $tmp 'bak'",
        "    if (Test-Path $bak) { Remove-Item $bak -Recurse -Force -ErrorAction SilentlyContinue }",
        "    if (Test-Path $ext) { Copy-Item (Join-Path $ext '*') $bak -Recurse -Force -ErrorAction SilentlyContinue }",
        "    $copyOk = $true",
        "    try { Copy-Item (Join-Path $ex '*') $ext -Recurse -Force -ErrorAction Stop } catch { $copyOk = $false }",
        "    if ($copyOk) {",
        "      foreach ($need in @('CSXS/manifest.xml','main.js','index.html','styles.css','JSX/hostscript.jsx')) {",
        "        $np = Join-Path $ext $need",
        "        if ((-not (Test-Path $np)) -or ((Get-Item $np).Length -lt 500)) { $copyOk = $false }",
        "      }",
        "    }",
        // 真正校验安装后的版本号：文件都在但内容还是旧版（拷贝未生效/路径不对）必须判失败，绝不假成功
        "    if ($copyOk) {",
        "      $instMain = ''; $instJsx = ''",
        "      try { $mtxt = [IO.File]::ReadAllText((Join-Path $ext 'main.js')); if ($mtxt -match 'REQUIRED_SCRIPT_VERSION\\s*=\\s*\"([0-9.]+)\"') { $instMain = $Matches[1] } } catch {}",
        "      try { $jtxt = [IO.File]::ReadAllText((Join-Path $ext 'JSX\\hostscript.jsx')); if ($jtxt -match 'PSL_SCRIPT_VERSION\\s*=\\s*\"([0-9.]+)\"') { $instJsx = $Matches[1] } } catch {}",
        "      if ($want -and (($instMain -ne $want) -or ($instJsx -ne $want))) { $copyOk = $false }",
        "    }",
        "    if (-not $copyOk) {",
        "      if (Test-Path $bak) { Copy-Item (Join-Path $bak '*') $ext -Recurse -Force -ErrorAction SilentlyContinue }",
        "      throw 'COPY'",
        "    }",
        // 清掉上一版遗留的插件文件（只动 CSXS/JSX/images 三个插件目录，绝不碰 releases/.git）
        "    foreach ($sub in @('CSXS','JSX','images')) {",
        "      $na = Join-Path $ex $sub; $ob = Join-Path $ext $sub",
        "      if ((Test-Path $na) -and (Test-Path $ob)) {",
        "        Get-ChildItem $ob -Recurse -File | ForEach-Object {",
        "          $rel = $_.FullName.Substring($ob.Length).TrimStart([char]92)",
        "          if (-not (Test-Path (Join-Path $na $rel))) { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue }",
        "        }",
        "      }",
        "    }",
        "    Remove-Item $bak -Recurse -Force -ErrorAction SilentlyContinue",
        "  } catch { $err = 'COPY' }",
        "}",
        "if ($err) { ('ERR:' + $err) | Out-File $res -Encoding ascii } else { 'OK' | Out-File $res -Encoding ascii }",
        "Remove-Item $zip -Force -ErrorAction SilentlyContinue",
        "Remove-Item $ex -Recurse -Force -ErrorAction SilentlyContinue",
        "Remove-Item $prg -Force -ErrorAction SilentlyContinue"
      ].join("\n");
    }
    
    // 生成 Mac 更新脚本（全 ASCII；/bin/sh 执行，单引号字符串避免转义地狱）
    // 与 ps1 同构：curl 后台下载 + stat 轮询文件大小算真实百分比 → 解压 → 覆盖 → 写 result.txt
    // stat -f%z 是 BSD（macOS）语法；本脚本只在 Mac 上运行
    function buildUpdateSh(tag, extDir, wantVer) {
      const safeExt = String(extDir).replace(/'/g, "'\\''");
      const safeWant = String(wantVer || "").replace(/[^0-9.]/g, "");
      return [
        "#!/bin/sh",
        "sleep 1",
        "D=\"${TMPDIR:-/tmp}/MuMuHelper_update\"",
        "ZIP=\"$D/update.zip\"",
        "EX=\"$D/ex\"",
        "RES=\"$D/result.txt\"",
        "PRG=\"$D/progress.txt\"",
        "URL='https://github.com/fouliny/layerlibrary/releases/download/" + tag + "/MuMuHelper-" + tag + ".zip'",
        "EXT='" + safeExt + "'",
        "rm -f \"$RES\" \"$PRG\"",
        "mkdir -p \"$D\"",
        "err=''",
        "echo 'STEP:START' > \"$PRG\"",
        "echo 'STEP:DOWNLOAD 0' > \"$PRG\"",
        "LEN=$(curl -sIL \"$URL\" | awk 'tolower($1)==\"content-length:\"{n=$2} END{gsub(\"\\r\",\"\",n); print n+0}')",
        "curl -sL --fail -o \"$ZIP\" \"$URL\" &",
        "CPID=$!",
        "while kill -0 $CPID 2>/dev/null; do",
        "  if [ -f \"$ZIP\" ]; then DONE=$(stat -f%z \"$ZIP\" 2>/dev/null || echo 0); else DONE=0; fi",
        "  if [ \"$LEN\" -gt 0 ] 2>/dev/null; then",
        "    PCT=$((DONE*100/LEN))",
        "    [ \"$PCT\" -gt 100 ] && PCT=100",
        "    echo \"STEP:DOWNLOAD $PCT $((DONE/1024)) $((LEN/1024))\" > \"$PRG\"",
        "  fi",
        "  sleep 1",
        "done",
        "wait $CPID",
        "SZ=$(stat -f%z \"$ZIP\" 2>/dev/null || echo 0)",
        "if [ \"$SZ\" -lt 10000 ]; then err='DOWNLOAD'; fi",
        "if [ -z \"$err\" ]; then",
        "  echo 'STEP:EXTRACT' > \"$PRG\"",
        "  rm -rf \"$EX\"",
        "  if ! unzip -q \"$ZIP\" -d \"$EX\" 2>/dev/null; then err='EXTRACT'; fi",
        "  for f in CSXS/manifest.xml main.js index.html styles.css JSX/hostscript.jsx; do",
        "    if [ ! -s \"$EX/$f\" ]; then err='EXTRACT'; fi",
        "  done",
        "fi",
        // 备份 → 覆盖 → 校验 → 失败回滚（与 Windows 版同构）
        "if [ -z \"$err\" ]; then",
        "  echo 'STEP:INSTALL' > \"$PRG\"",
        "  BK=\"$D/bak\"",
        "  rm -rf \"$BK\"; mkdir -p \"$BK\"",
        "  cp -R \"$EXT\"/. \"$BK\"/ 2>/dev/null",
        "  if ! cp -R \"$EX\"/. \"$EXT\"/ 2>/dev/null; then",
        "    cp -R \"$BK\"/. \"$EXT\"/ 2>/dev/null; err='COPY'",
        "  fi",
        "  if [ -z \"$err\" ]; then",
        "    for f in CSXS/manifest.xml main.js index.html JSX/hostscript.jsx; do",
        "      if [ ! -s \"$EXT/$f\" ]; then cp -R \"$BK\"/. \"$EXT\"/ 2>/dev/null; err='COPY'; fi",
        "    done",
        "  fi",
        "  if [ -z \"$err\" ]; then",
        "    WANT='" + safeWant + "'",
        "    IM=$(grep -o 'REQUIRED_SCRIPT_VERSION = \"[0-9.]*\"' \"$EXT/main.js\" 2>/dev/null | head -1 | sed 's/.*\"\\(.*\\)\"/\\1/')",
        "    IJ=$(grep -o 'PSL_SCRIPT_VERSION = \"[0-9.]*\"' \"$EXT/JSX/hostscript.jsx\" 2>/dev/null | head -1 | sed 's/.*\"\\(.*\\)\"/\\1/')",
        "    if [ -n \"$WANT\" ] && { [ \"$IM\" != \"$WANT\" ] || [ \"$IJ\" != \"$WANT\" ]; }; then cp -R \"$BK\"/. \"$EXT\"/ 2>/dev/null; err='COPY'; fi",
        "  fi",
        "  rm -rf \"$BK\"",
        "fi",
        "if [ -n \"$err\" ]; then echo \"ERR:$err\" > \"$RES\"; else echo 'OK' > \"$RES\"; fi",
        "rm -f \"$ZIP\"",
        "rm -rf \"$EX\"",
        "rm -f \"$PRG\""
      ].join("\n");
    }
    
    // 常驻更新状态区（设置面板内）：正在检查/下载到哪一步/下载位置/成功或失败原因都留在这里
    function setUpdateStatus(text, kind) {
      if (!updStatus) return;
      updStatus.hidden = !text;
      updStatus.textContent = text || "";
      updStatus.className = "upd-status" + (kind ? " " + kind : "");
    }
    // 更新进度条 UI：START → 启动；DOWNLOAD pct doneKB totalKB → 百分比+大小；EXTRACT/INSTALL → 阶段
    function updateProgressUi(s) {
      const t = String(s || "");
      if (t.indexOf("STEP:START") === 0) {
        updFill.style.width = "2%";
        updStepText.textContent = "（1/4）更新程序已启动，正在连接 GitHub…";
      } else if (t.indexOf("STEP:DOWNLOAD") === 0) {
        const parts = t.split(" ");
        const pct = parseInt(parts[1], 10);
        const p = isNaN(pct) ? 0 : Math.max(0, Math.min(100, pct));
        updFill.style.width = p + "%";
        const done = parseInt(parts[2], 10);
        const total = parseInt(parts[3], 10);
        const sizeTxt = (!isNaN(done) && !isNaN(total) && total > 0) ? "（" + done + " KB / " + total + " KB）" : "";
        updStepText.textContent = "（2/4）正在下载更新包… " + p + "%" + sizeTxt;
      } else if (t.indexOf("STEP:EXTRACT") === 0) {
        updFill.style.width = "70%";
        updStepText.textContent = "（3/4）正在解压并校验更新包…";
      } else if (t.indexOf("STEP:INSTALL") === 0) {
        updFill.style.width = "90%";
        updStepText.textContent = "（4/4）正在备份并覆盖安装插件文件…";
      }
      return t;
    }
    // 面板 Node 直接拉起 ps1（不依赖 VBS）：万一 VBS 被安全软件拦截，10 秒没动静时兜底重试
    function nodeLaunchUpdatePs1(dir) {
      try {
        if (IS_MAC || !NODEIO || !NODEIO.path) return false;
        const cp = require("child_process");
        const ps1 = NODEIO.path.join(String(dir || ""), "apply_update.ps1");
        if (!NODEIO.fs.existsSync(ps1)) return false;
        const child = cp.spawn("powershell.exe",
          ["-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", ps1],
          { detached: true, stdio: "ignore", windowsHide: true });
        child.unref();
        return true;
      } catch (e) { return false; }
    }
    // 轮询更新：每轮先读进度更新进度条，再读结果；有结果或超时(180s)返回
    function pollUpdate(updDirPath) {
      return new Promise((resolve) => {
        let tries = 0;
        let sawProgress = false;
        let fallbackTried = false;
        const timer = setInterval(async () => {
          tries++;
          try {
            const p = await evalScript("PSL_ReadUpdateProgress()");
            const pClean = updateProgressUi(String(p).replace(/^OK:/, ""));
            if (pClean && pClean !== "NONE") sawProgress = true;
            if (!sawProgress && !fallbackTried && tries >= 10 && !IS_MAC) {
              fallbackTried = true;
              setUpdateStatus("更新程序 10 秒没有响应，可能启动被拦截，正在改用直接方式重试…", "err");
              if (nodeLaunchUpdatePs1(updDirPath)) setUpdateStatus("已改用直接方式启动更新程序，继续等待…", "");
            }
            const r = await evalScript("PSL_ReadUpdateResult()");
            if (r.indexOf("PENDING") >= 0 && tries < 180) return;   // 还在跑，继续等
            clearInterval(timer);
            resolve(r);
          } catch (e) {
            if (tries < 180) return;   // 宿主瞬时忙，再等一轮
            clearInterval(timer);
            resolve("ERR:TIMEOUT");
          }
        }, 1000);
      });
    }
    function shownUpdateError(msg) {
      const e = new Error(msg);
      e._shown = true;      // 状态区已经写过，不让外层 catch 覆盖成“检查更新失败”
      return e;
    }
    // 下载并覆盖部署：状态区 + 进度条实时展示 下载/解压/安装 每一步；结果常驻不消失
    async function applyUpdate(tag, latestVer) {
      const extDir = getExtDir();
      if (!extDir) throw shownUpdateError("无法定位插件目录，请手动下载 zip 安装");
      if (!hostReady) throw shownUpdateError("PS 联动未就绪，请重开面板后重试");
      let updDirPath = "";
      try {
        const d = await evalScript("PSL_GetUpdateDir()");
        updDirPath = String(d).replace(/^OK:/, "");
        if (updDir) {
          updDir.textContent = "安装包下载位置：" + updDirPath + (IS_MAC ? "/" : "\\") + "update.zip（更新结束自动删除）";
          updDir.title = updDir.textContent;
        }
      } catch (e) {}
      updateProgress.hidden = false;
      updFill.style.width = "0%";
      updStepText.textContent = "（1/4）正在启动更新程序…";
      setUpdateStatus("更新状态：正在启动更新程序（目标 v" + (latestVer || tag) + "）…", "");
      const script = IS_MAC ? buildUpdateSh(tag, extDir, latestVer) : buildUpdatePs1(tag, extDir, latestVer);
      const r = await evalScript("PSL_ApplyUpdate('" + esc(script) + "')");
      if (String(r).indexOf("ERR:") === 0) {
        const em = String(r).slice(4);
        updateProgress.hidden = true;
        setUpdateStatus("❌ 更新失败：无法启动更新程序（" + em + "）", "err");
        throw shownUpdateError("无法启动更新程序：" + em);
      }
      setUpdateStatus("更新程序已启动，正在连接 GitHub 下载安装包…（下载位置：" + (updDirPath || "系统临时目录/MuMuHelper_update") + "）", "");
      const res = await pollUpdate(updDirPath);
      const m = String(res || "").replace(/^OK:/, "");
      if (m === "OK") {
        updFill.style.width = "100%";
        updStepText.textContent = "（4/4）更新安装完成";
        setUpdateStatus("✅ 更新成功：已安装 v" + (latestVer || tag) + "，正在重载面板…", "ok");
        toast("升级完成，正在重载面板…");
        setTimeout(() => { try { location.reload(); } catch (e) {} }, 1500);
        return;
      }
      updateProgress.hidden = true;
      let errText = "";
      if (m === "ERR:DOWNLOAD") errText = "更新失败（阶段 2/4 下载）：无法从 GitHub 下载安装包（网络不可达 / 需要开启代理 / 被安全软件拦截）。请确认网络后重试，或到 Releases 页面手动下载 zip。";
      else if (m === "ERR:EXTRACT") errText = "更新失败（阶段 3/4 解压校验）：更新包损坏或文件不全，请重新检查更新或手动下载。";
      else if (m === "ERR:COPY") errText = "更新失败（阶段 4/4 覆盖安装）：已自动回滚到旧版本；可稍后重试或手动下载 zip 部署。";
      else if (m === "ERR:TIMEOUT") errText = "更新超时（180 秒）：更新程序可能被安全软件拦截，或下载太慢。可到下载位置查看 update.zip 是否完整，或手动下载 zip 安装。";
      else errText = "更新失败（" + (m || "未知原因") + "）";
      setUpdateStatus("❌ " + errText, "err");
      throw shownUpdateError(errText);
    }
  
    let _availableUpdateVersion = "";
    let _autoUpdateChecked = false;

    // 全局设置按钮更新提示：文字变成「有可用更新」，按钮切到醒目橙红色
    function setGlobalUpdateBadge(latest) {
      _availableUpdateVersion = String(latest || "");
      const btn = $("#globalSettingsBtn");
      if (!btn) return;
      const label = btn.querySelector("span");
      if (label) label.textContent = "有可用更新";
      btn.classList.add("has-update");
      btn.title = "发现新版本 v" + _availableUpdateVersion + "，点击打开全局设置下载更新";
    }
    function clearGlobalUpdateBadge() {
      _availableUpdateVersion = "";
      const btn = $("#globalSettingsBtn");
      if (!btn) return;
      const label = btn.querySelector("span");
      if (label) label.textContent = "全局设置";
      btn.classList.remove("has-update");
      btn.title = "全局设置（主题 / 检查更新 / 重载面板 / 关于）";
    }

    // 面板打开时静默检查一次 GitHub 最新版本：只发一次请求、6 秒超时，失败不重试不打扰
    async function autoCheckForUpdateOnce() {
      if (_autoUpdateChecked) return;
      _autoUpdateChecked = true;
      if (MOCK || !isCEP) return;
      try {
        if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      } catch (eOnline) {}
      try {
        const resp = await fetchRemote("https://api.github.com/repos/fouliny/layerlibrary/releases/latest", 6000);
        if (!resp || !resp.ok) return;
        const data = await resp.json();
        const tag = String((data && data.tag_name) || "");
        const latest = String(tag).replace(/^v/i, "");
        if (!/^\d+(\.\d+){0,2}$/.test(latest)) return;
        if (verGt(latest, REQUIRED_SCRIPT_VERSION)) {
          setGlobalUpdateBadge(latest);
          console.log("[MuMu助手] 启动检查发现新版本 v" + latest);
        }
      } catch (eAutoCheck) {
        // 网不好/超时只请求这一次：静默放弃，不重试、不弹窗、不影响面板
        console.log("[MuMu助手] 启动检查更新失败（已跳过，不重试）：" + ((eAutoCheck && eAutoCheck.message) || eAutoCheck));
      }
    }

    async function checkForUpdate() {
      if (MOCK) { toast("演示模式无法检查更新", true); return; }
      if (_updating) return;
      _updating = true;
      _autoUpdateChecked = true;   // 用户手动检查过，启动时不再重复发请求
      updateCheck.disabled = true;
      updateCheck.textContent = "检查中…";
      updateProgress.hidden = true;
      setUpdateStatus("（1/4）正在连接 GitHub 检查最新版本…", "");
      try {
        // GitHub API 支持 CORS，CEP 的 fetch 可直接查询（fetchRemote 内部超时兜底）
        const resp = await fetchRemote("https://api.github.com/repos/fouliny/layerlibrary/releases/latest");
        if (!resp.ok) throw new Error("查询失败（HTTP " + resp.status + "）");
        const data = await resp.json();
        const tag = String(data.tag_name || "");
        // 语义化版本：v32.1.1 → "32.1.1"（兼容老格式 v32 → "32"）
        const latest = String(tag).replace(/^v/i, "");
        if (!/^\d+(\.\d+){0,2}$/.test(latest)) throw new Error("版本号解析失败（" + tag + "）");
        if (!verGt(latest, REQUIRED_SCRIPT_VERSION)) {
          clearGlobalUpdateBadge();
          setUpdateStatus("✅ 已是最新版本 v" + REQUIRED_SCRIPT_VERSION + "，无需更新。", "ok");
          toast("已是最新版本 v" + REQUIRED_SCRIPT_VERSION);
          return;
        }
        setGlobalUpdateBadge(latest);
        setUpdateStatus("发现新版本 v" + latest + "（当前 v" + REQUIRED_SCRIPT_VERSION + "），准备下载更新…", "");
        toast("发现新版本 v" + latest + "，正在下载更新…");
        updateCheck.textContent = "更新中…";
        await applyUpdate(tag, latest);
      } catch (e) {
        const msg = String((e && e.message) || e || "");
        if (e && e.name === "AbortError") {
          const mt = "无法访问 GitHub：连接超时（网络不可达或需要开启代理/VPN）。请检查网络后重试。";
          setUpdateStatus("❌ 检查更新失败：" + mt, "err");
          toast(mt, true);
        } else if (/failed to fetch|networkerror|load failed|net::|dns|resolve|ERR_/i.test(msg)) {
          const mt = "无法访问 GitHub（网络不可达或需开启代理/VPN），检查更新失败。请检查网络后重试。";
          setUpdateStatus("❌ 检查更新失败：" + mt, "err");
          toast(mt, true);
        } else if (e && e._shown) {
          toast(msg, true);   // 失败原因已由 applyUpdate 写进常驻状态区
        } else {
          setUpdateStatus("❌ 检查更新失败：" + msg, "err");
          toast(msg, true);
        }
      } finally {
        _updating = false;
        updateCheck.disabled = false;
        updateCheck.textContent = "检查更新";
      }
    }
  
    updateCheck.addEventListener("click", () => checkForUpdate());

  /* ============================================================
     Toast
     ============================================================ */
  const toastEl = $("#toast");
  let toastTimer = null;
  function toast(msg, err, action) {
    let hold = err ? 4000 : 2200;
    toastEl.innerHTML = "";
    const txt = document.createElement("span");
    txt.textContent = msg;
    toastEl.appendChild(txt);
    if (action && action.label && typeof action.onClick === "function") {
      const actBtn = document.createElement("button");
      actBtn.type = "button";
      actBtn.className = "toast-act";
      actBtn.textContent = action.label;
      actBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        try { action.onClick(); } catch (eAct) {}
        toastEl.className = "toast";
        toastEl.innerHTML = "";
      });
      toastEl.appendChild(actBtn);
      hold = 6000;
    }
    toastEl.className = "toast show" + (err ? " err" : "") + (action ? " has-act" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.className = "toast"; toastEl.innerHTML = ""; }, hold);
  }
  // 顶层错误兜底用（定义在文件最前，那时 toast 还没就绪，所以走这个钩子）
  window.__mumuFatalToast = function (m) { toast("脚本异常：" + m + "（请重开面板）", true); };

  /* ============================================================
     全局事件
     ============================================================ */
  $("#saveBtn").addEventListener("click", () => {
    if (filterCat === TRASH_VIEW) emptyTrash();   // 回收站视图：底部按钮即「清空回收站」
    else saveCurrentLayers();                     // 普通视图：保存选中图层（多选多存）
  });
  /* ============================================================
     输入法（IME）韧性处理
     —— CEP/CEF（Windows）会丢失"输入法上下文"：拼音打不出来，英文和空格正常
        （英文走普通按键事件，不需要 IME 上下文）。
        最容易死的时机是实测出来的：Alt+Tab 切到桌面 / 点别的程序再切回 PS。
        此时输入框往往仍是"聚焦"状态，不会再触发 focus 事件 ——
        所以只监听 focus 是修不好的（v32.3.5 就是这么失效的）。
        三层兜底：
          1) 每 400ms 轮询 document.hasFocus()：false→true（切回来）时，
             若正好有输入框处于聚焦态，立刻换新节点重建上下文
          2) 吞键检测：文本框里按下可打印字符，90ms 内 value 没变化
             → 这次按键被系统吞了，立刻换节点，下一个键就能出中文
          3) 拼音组合（选词）期间不重建、不搜索，避免打断候选
     ============================================================ */
  // 状态变量（IME_ROLES / _imeDirty / _imeRebuilding）已上移到文件前段，
  // 因为 bindModalInput 在模块初始化阶段就会被调用，放在这里会命中 TDZ。

  // 用同属性的新节点替换 el，保留 value 与光标，再交给 rebind 重新挂监听
  function renewImeNode(el, rebind) {
    if (_imeRebuilding || !el || !el.parentNode) return el;
    _imeRebuilding = true;
    const val = el.value;
    const pos = el.selectionStart, posEnd = el.selectionEnd;
    const fresh = el.cloneNode(false);          // 只复制属性，不带旧监听器
    fresh.value = val;
    // 先显式 blur 再换节点：某些 CEF 版本只有收到真正的 blur/focus 事件，
    // 才会把"输入法组合状态"复位（单纯替换节点不一定触发）
    try { el.blur(); } catch (e) {}
    el.parentNode.replaceChild(fresh, el);
    _imeRebuilding = false;
    rebind(fresh);
    fresh.focus();
    try {
      fresh.setSelectionRange(pos == null ? val.length : pos, posEnd == null ? val.length : posEnd);
    } catch (e) { /* 该 input 类型不支持选区，忽略 */ }
    return fresh;
  }

  /* ---------- PS 原生输入框（唯一 100% 可靠的输入通道） ----------
     ExtendScript 的 prompt() 弹的是 Photoshop 自己的窗口，走 Windows 原生
     输入法通道，不受 CEP/Chromium 影响。返回值约定（三态，别混）：
       undefined = 不可用（演示模式 / 宿主未连接 / 出错）→ 调用方自行兜底
       null      = 用户点了「取消」→ 调用方放弃本次操作
       "" / 文本 = 用户确认了，内容是输入框里的值（可能是空串） */
  let _nativeInputBusy = false;
  async function nativeInput(title, def) {
    if (MOCK || !hostReady || _nativeInputBusy) return undefined;
    _nativeInputBusy = true;
    try {
      // 原生对话框会阻塞 PS 主线程直到用户确认，超时给足
      const r = await evalScript(
        'PSL_Prompt("' + esc(title || "输入") + '","' + esc(def == null ? "" : String(def)) + '")',
        1800000
      );
      if (r === "CANCEL" || r.indexOf("CANCEL") === 0) return null;   // 取消
      if (r.indexOf("OK:") !== 0) return undefined;                   // 意料外返回
      return r.slice(3);
    } catch (e) {
      console.warn("[IME] 原生输入框不可用：", e && e.message);
      return undefined;
    } finally {
      _nativeInputBusy = false;
    }
  }

  // 把某个输入框的输入动作转交原生对话框（面板输入法已失效时用）
  async function promptNativeFor(role) {
    const el = IME_ROLES[role];
    if (!el || _nativeInputBusy) return;
    const titles = { search: "搜索图层", dir: "素材保存目录", remote: "远程素材库路径" };
    const v = await nativeInput(titles[role] || "输入", el.value || "");
    if (v === undefined) { toast("PS 原生输入框暂时不可用，请重开面板", true); return; }
    if (v === null || v === "") return;         // 取消 / 没填
    el.value = v;
    if (role === "search") {
      searchTerm = v;
      clearTimeout(_searchTimer);
      renderGrid();
    }
  }

  // 按角色修复：换节点 + 重新绑定
  function repairIme(role) {
    const cur = IME_ROLES[role];
    if (!cur || !cur.isConnected) return;
    console.log("[IME] 重建输入节点：" + role);
    if (role === "search") renewImeNode(cur, bindSearchInput);
    else if (role === "modal") renewImeNode(cur, bindModalInput);
    else if (role === "dir") renewImeNode(cur, (n) => { setDir = n; bindIme(n, role); });
    else if (role === "remote") renewImeNode(cur, (n) => { setRemote = n; bindIme(n, role); });
  }

  function roleOf(el) {
    for (const k in IME_ROLES) if (IME_ROLES[k] === el) return k;
    return null;
  }

  // 吞键检测：可打印字符按下后 90ms 内 value 没变 → 判定输入法上下文失效
  let _hungTimer = null;
  function watchHungKey(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.isComposing || e.keyCode === 229) return;      // 组合中，正常
    if (!e.key || e.key.length !== 1) return;            // 只看可打印字符
    const el = e.target;
    const role = roleOf(el);
    if (!role) return;
    const before = el.value;
    clearTimeout(_hungTimer);
    _hungTimer = setTimeout(() => {
      const cur = IME_ROLES[role];
      if (!cur || document.activeElement !== cur) return;
      if (cur.value !== before) return;                  // 值变了 = 正常上屏
      // 值没变 = 这次按键被系统吞了，说明面板输入法已经断开。
      // 实测这种断开重载面板也救不回来，所以不再折腾 DOM，
      // 直接把这一格交给 PS 原生输入框（能打中文，且带出当前值）。
      console.log("[IME] 检测到按键被吞，转交原生输入框：" + role);
      promptNativeFor(role);
    }, 90);
  }

  // 统一挂载：注册角色 + 吞键检测 + "失焦回来后首次聚焦"换节点
  function bindIme(el, role) {
    IME_ROLES[role] = el;
    el.addEventListener("keydown", watchHungKey);
    el.addEventListener("focus", () => {
      if (!_imeDirty) return;
      _imeDirty = false;
      // 延后一拍：在 focus 事件里直接摘掉刚获得焦点的节点，CEF 上会丢焦点
      setTimeout(() => {
        if (IME_ROLES[role] !== el || document.activeElement !== el) return;
        repairIme(role);
      }, 0);
    });
  }

  // 焦点轮询：CEP 里 window 的 blur/focus 经常不触发，只能自己看 hasFocus()
  let _lastHasFocus = document.hasFocus();
  setInterval(function () {
    const f = document.hasFocus();
    if (f && !_lastHasFocus) {
      _imeDirty = true;
      const role = roleOf(document.activeElement);
      if (role) { _imeDirty = false; repairIme(role); }   // 切回来时输入框还聚焦着：立刻修
    }
    _lastHasFocus = f;
  }, 400);
  window.addEventListener("blur", () => { _imeDirty = true; });

  /* ---------- 搜索框 ---------- */
  let _searchTimer = null;
  let _searchComposing = false;

  function bindSearchInput(el) {
    searchInput = el;
    bindIme(el, "search");
    el.addEventListener("input", (e) => {
      // 拼音还没上屏时不搜索，否则卡片会跟着拼音字母乱跳
      if (_searchComposing) return;
      const v = e.target.value;
      clearTimeout(_searchTimer);
      _searchTimer = setTimeout(() => { searchTerm = v; renderGrid(); }, 120);
    });
    el.addEventListener("compositionstart", () => { _searchComposing = true; });
    el.addEventListener("compositionend", (e) => {
      _searchComposing = false;
      clearTimeout(_searchTimer);
      searchTerm = e.target.value;
      renderGrid();
    });
    // 双击搜索框 = 用 PS 原生输入框输入（面板输入法不可用时的可靠通道）
    el.addEventListener("dblclick", () => { promptNativeFor("search"); });
  }

  // 「全库」开关：有搜索词时不再限制在当前分类，卡片上多显示一行分类名
  function markGlobalSearch() {
    const b = document.getElementById("searchAll");
    if (b) {
      b.classList.toggle("active", !!settings.globalSearch);
      b.title = settings.globalSearch
        ? "当前：搜索整个素材库（点击改回只搜当前分类）"
        : "当前：只搜当前分类（点击改为搜索整个素材库）";
    }
  }
  const searchAllBtn = document.getElementById("searchAll");
  if (searchAllBtn) {
    searchAllBtn.addEventListener("click", () => {
      settings.globalSearch = !settings.globalSearch;
      saveSettings();
      markGlobalSearch();
      renderGrid();
    });
  }

  bindSearchInput(searchInput);
  bindIme(setDir, "dir");        // 设置里两个文本框也要输中文路径
  bindIme(setRemote, "remote");

  /* ---------- 重载面板（设置里，位于「检查更新」旁边） ----------
     只用于面板显示异常时重新加载页面：数据都在 localStorage，重载不丢。
     注意：输入法失效重载也没用（Chromium 窗口级 IME 绑定），中文输入走
     下方的原生对话框通道（askText / 双击搜索框 / 吞键自动弹出）。 */
  const imeReloadBtn = $("#imeReload");
  if (imeReloadBtn) imeReloadBtn.addEventListener("click", () => {
    try { saveState(); saveSettings(); } catch (e) {}
    console.log("[IME] 用户触发重载面板");
    location.reload();
  });

  // 排序：3 个 key 互斥（点谁亮谁）+ 方向按钮切换 asc/desc
  const sortKeys = $$(".sort-key");
  const sortDirBtn = $("#sortDirBtn");
  function markSort() {
    sortKeys.forEach((b) => b.classList.toggle("active", b.dataset.key === settings.sortKey));
    sortDirBtn.classList.toggle("asc", settings.sortDir === "asc");
    sortDirBtn.title = settings.sortDir === "asc" ? "当前升序，点击切换为降序" : "当前降序，点击切换为升序";
  }
  sortKeys.forEach((b) => b.addEventListener("click", () => {
    const k = b.dataset.key;
    if (!k) return;
    settings.sortKey = k;
    saveSettings(); markSort(); renderGrid();
  }));
  sortDirBtn.addEventListener("click", () => {
    settings.sortDir = settings.sortDir === "asc" ? "desc" : "asc";
    saveSettings(); markSort(); renderGrid();
  });
  markSort();

  document.addEventListener("click", (e) => {
    if (!catDropdown.contains(e.target) && !dragItemId) closeCatMenu();
    if (!ctxMenu.contains(e.target)) closeCtx();
  });
  document.addEventListener("contextmenu", (e) => {
    if (!e.target.closest(".card") && !e.target.closest(".ctx-menu")) {
      e.preventDefault();   // 屏蔽 CEF 默认右键菜单
      closeCtx();
    }
  });
  document.addEventListener("keydown", (e) => {
    // 拼音输入法组合中的按键不参与任何全局快捷键处理（Escape 取消拼音会误关弹窗）
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      closeCatMenu(); closeCtx();
      if (!setMask.hidden) closeSettings();
      if (globalSetMask && !globalSetMask.hidden) closeGlobalSettings();
      if (!confMask.hidden) finishConfirm(false);
      // 输入弹窗焦点不在输入框内时，Escape 也应能关闭（原来关不掉）
      if (!modalMask.hidden) finishModal(null);
    }
  });

  /* ============================================================
     主题（配色）方案
     —— 预设 4 档，对应 Photoshop 首选项「界面 → 颜色方案」的 4 种：
        深黑 / 深灰 / 中灰 / 浅灰。在「设置」里手动选择，启动即套用，
        不再运行时去读 PS appSkinInfo（之前每次开面板桥接检测会卡）。
     ============================================================ */
  // 每档只给一个基准背景色，其余颜色由它派生，保证整体系调统一。
  // 数值参考 PS 对应方案的面板背景（中灰=实测 rgb(83,83,83)）。
  var THEMES = {
    black:    { label: "深黑", base: [38 / 255, 38 / 255, 38 / 255] },   // 方案1
    darkgray: { label: "深灰", base: [54 / 255, 54 / 255, 54 / 255] },   // 方案2
    midgray:  { label: "中灰", base: [83 / 255, 83 / 255, 83 / 255] },   // 方案3（实测）
    light:    { label: "浅灰", base: [223 / 255, 223 / 255, 223 / 255] } // 方案4
  };
  var THEME_ORDER = ["black", "darkgray", "midgray", "light"];

  function applyPresetTheme(key) {
    var t = THEMES[key] ? THEMES[key] : THEMES.black;
    var panel = t.base;

    function clamp01(x) { return x < 0 ? 0 : (x > 1 ? 1 : x); }
    function toCss(a) {
      return "rgb(" + Math.round(clamp01(a[0]) * 255) + "," +
                      Math.round(clamp01(a[1]) * 255) + "," +
                      Math.round(clamp01(a[2]) * 255) + ")";
    }
    function lum(a) {
      function f(x) { return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }
      return 0.2126 * f(a[0]) + 0.7152 * f(a[1]) + 0.0722 * f(a[2]);
    }
    function mix(a, b, tt) { return [a[0] + (b[0] - a[0]) * tt, a[1] + (b[1] - a[1]) * tt, a[2] + (b[2] - a[2]) * tt]; }
    function darken(a, tt) { return mix(a, [0, 0, 0], tt); }
    function lighten(a, tt) { return mix(a, [1, 1, 1], tt); }

    var L = lum(panel);
    var isLight = L > 0.4;
    var text      = isLight ? [0.13, 0.13, 0.15] : [0.93, 0.93, 0.96];
    var textDim   = isLight ? [0.40, 0.40, 0.45] : [0.62, 0.62, 0.66];
    var textFaint = isLight ? [0.58, 0.58, 0.62] : [0.42, 0.42, 0.46];

    var bg      = panel;
    var bg2     = darken(panel, 0.10);                    // 顶/底栏
    var bg3     = lighten(panel, isLight ? 0.06 : 0.14);  // 悬浮/弹层
    var bgInput = isLight ? lighten(panel, 0.10) : darken(panel, 0.18);

    var border  = isLight ? "rgba(0,0,0,0.16)" : "rgba(255,255,255,0.10)";
    var border2 = isLight ? "rgba(0,0,0,0.28)" : "rgba(255,255,255,0.16)";

    var cardHover = isLight ? "rgba(0,0,0,0.07)" : toCss(lighten(panel, 0.18));
    var thumbBg   = isLight ? "#ffffff" : toCss(lighten(panel, 0.10));
    var checker   = isLight ? "rgba(0,0,0,0.05)" : "rgba(255,255,255,0.06)";
    var scroll    = isLight ? "rgba(0,0,0,0.30)" : toCss(lighten(panel, 0.45));
    var scrollH   = isLight ? "rgba(0,0,0,0.45)" : toCss(lighten(panel, 0.6));

    var s = document.documentElement.style;
    s.setProperty("--bg", toCss(bg));
    s.setProperty("--bg-2", toCss(bg2));
    s.setProperty("--bg-3", toCss(bg3));
    s.setProperty("--bg-input", toCss(bgInput));
    s.setProperty("--border", border);
    s.setProperty("--border-2", border2);
    s.setProperty("--text", toCss(text));
    s.setProperty("--text-dim", toCss(textDim));
    s.setProperty("--text-faint", toCss(textFaint));
    s.setProperty("--card-hover", cardHover);
    s.setProperty("--thumb-bg", thumbBg);
    s.setProperty("--checker", checker);
    s.setProperty("--scroll-thumb", scroll);
    s.setProperty("--scroll-thumb-hover", scrollH);

    document.documentElement.classList.remove("theme-light");
    // 标记当前主题，便于样式/调试区分
    document.documentElement.setAttribute("data-theme", key);
    console.log("[MuMu助手] 套用主题：" + t.label + " (" + key + ") bg=" + toCss(bg));
  }

  /* ============================================================
     启动
     ============================================================ */
  /* 首次交互或空闲后再跑后台同步（32.3.0）
     以前打开面板 60ms 就开扫，用户想第一时间点素材却被扫描抢 CPU。
     现在先让面板可用，用户第一次点击/滚动/按键，或最多等 2 秒，再开扫。 */
  function whenIdle(fn, maxDelay) {
    let fired = false;
    let timer = null;
    const run = () => {
      if (fired) return;
      fired = true;
      document.removeEventListener("pointerdown", onUser, true);
      document.removeEventListener("keydown", onUser, true);
      document.removeEventListener("wheel", onUser, true);
      if (timer) { clearTimeout(timer); timer = null; }
      fn();
    };
    const onUser = () => run();
    document.addEventListener("pointerdown", onUser, true);
    document.addEventListener("keydown", onUser, true);
    document.addEventListener("wheel", onUser, true);
    timer = setTimeout(run, maxDelay || 2000);
  }

  /* ============================================================
     功能模块按需加载（画笔库 / LUT库）
     - 全局设置可关闭：关闭后顶部标签隐藏
     - 面板启动只加载开启模块的 CSS/JS；两个都关时不加载任何模块代码
     - brushes.js / luts.js 仍自初始化，由这里统一负责板块切换
     ============================================================ */
  var MODULE_DEFS = {
    brushes: {
      label: "画笔库",
      css: ["brushes.css"],
      js: ["vendor/ag-psd-abr.js", "brush-abr.js", "brush-shared.js", "brushes.js"]
    },
    luts: { label: "LUT库", css: ["luts.css"], js: ["luts.js"] }
  };
  var moduleLoadState = { brushes: "idle", luts: "idle" };
  var currentMode = "assets";

  function isModuleEnabled(name) {
    if (name === "brushes") return settings.brushEnabled !== false;
    if (name === "luts") return settings.lutEnabled !== false;
    return true;
  }

  function syncModuleToggles() {
    var defs = [["toggleBrushModule", "brushes"], ["toggleLutModule", "luts"]];
    for (var i = 0; i < defs.length; i++) {
      var btn = document.getElementById(defs[i][0]);
      if (!btn) continue;
      var on = isModuleEnabled(defs[i][1]);
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-checked", on ? "true" : "false");
    }
  }

  function applyModuleVisibility() {
    var tabs = document.querySelectorAll("#modeTabs .mode-tab");
    for (var i = 0; i < tabs.length; i++) {
      var m = tabs[i].getAttribute("data-mode");
      if (m === "brushes") tabs[i].hidden = !isModuleEnabled("brushes");
      else if (m === "luts") tabs[i].hidden = !isModuleEnabled("luts");
    }
    if (!isModuleEnabled("brushes") && window.MumuBrushLibrary && typeof window.MumuBrushLibrary.setVisible === "function") {
      try { window.MumuBrushLibrary.setVisible(false); } catch (eHB) {}
    }
    if (!isModuleEnabled("luts") && window.MumuLutLibrary && typeof window.MumuLutLibrary.setVisible === "function") {
      try { window.MumuLutLibrary.setVisible(false); } catch (eHL) {}
    }
    if ((currentMode === "brushes" && !isModuleEnabled("brushes")) ||
        (currentMode === "luts" && !isModuleEnabled("luts"))) {
      switchMode("assets");
    }
    syncModuleToggles();
  }

  function switchMode(mode) {
    if (mode !== "brushes" && mode !== "luts") mode = "assets";
    if (mode === "brushes" && !isModuleEnabled("brushes")) mode = "assets";
    if (mode === "luts" && !isModuleEnabled("luts")) mode = "assets";
    currentMode = mode;
    var isBrush = mode === "brushes";
    var isLut = mode === "luts";
    document.body.classList.toggle("mode-brush", isBrush);
    document.body.classList.toggle("mode-lut", isLut);
    var bv = document.getElementById("brushView");
    var lv = document.getElementById("lutView");
    if (bv) bv.hidden = !isBrush;
    if (lv) lv.hidden = !isLut;
    var tabs = document.querySelectorAll("#modeTabs .mode-tab");
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].classList.toggle("active", tabs[i].getAttribute("data-mode") === mode);
    }
    try {
      if (window.MumuBrushLibrary && typeof window.MumuBrushLibrary.setVisible === "function") {
        window.MumuBrushLibrary.setVisible(isBrush);
      }
      if (window.MumuLutLibrary && typeof window.MumuLutLibrary.setVisible === "function") {
        window.MumuLutLibrary.setVisible(isLut);
      }
    } catch (eMode) { console.warn("[MuMu助手] 切换板块失败:", eMode); }
  }

  var modeTabsEl = document.getElementById("modeTabs");
  if (modeTabsEl) modeTabsEl.addEventListener("click", function (e) {
    var btn = e.target && e.target.closest ? e.target.closest(".mode-tab") : null;
    if (!btn) return;
    switchMode(btn.getAttribute("data-mode"));
  });

  function loadModuleCss(href) {
    try {
      var links = document.querySelectorAll("link[data-mumu-module-css]");
      for (var i = 0; i < links.length; i++) {
        if (links[i].getAttribute("data-mumu-module-css") === href) return;
      }
      var link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = href;
      link.setAttribute("data-mumu-module-css", href);
      (document.head || document.documentElement).appendChild(link);
    } catch (eCss) {}
  }

  function loadModuleScript(src, done) {
    try {
      var s = document.createElement("script");
      s.src = src;
      s.async = false;
      s.setAttribute("data-mumu-module-src", src);
      var finished = false;
      function fin(err) { if (finished) return; finished = true; done(err); }
      s.onload = function () { fin(null); };
      s.onerror = function () { fin(new Error("无法加载 " + src)); };
      (document.body || document.head || document.documentElement).appendChild(s);
    } catch (e) { done(e); }
  }

  function onModuleReady(name) {
    applyModuleVisibility();
    switchMode(currentMode);
    console.log("[MuMu助手] 功能模块已加载:", MODULE_DEFS[name].label);
  }

  function loadModuleAssets(name) {
    var def = MODULE_DEFS[name];
    if (!def || !isModuleEnabled(name)) return;
    if (moduleLoadState[name] === "loading" || moduleLoadState[name] === "loaded" || moduleLoadState[name] === "error") return;
    moduleLoadState[name] = "loading";
    for (var c = 0; c < def.css.length; c++) loadModuleCss(def.css[c]);
    var idx = 0;
    function next() {
      if (idx >= def.js.length) {
        moduleLoadState[name] = "loaded";
        onModuleReady(name);
        return;
      }
      var src = def.js[idx++];
      loadModuleScript(src, function (err) {
        if (err) {
          moduleLoadState[name] = "error";
          console.error("[MuMu助手] 加载功能模块失败:", name, src, err);
          toast(def.label + "加载失败，请重载面板", true);
          return;
        }
        next();
      });
    }
    next();
  }

  function loadEnabledModules() {
    if (isModuleEnabled("brushes")) loadModuleAssets("brushes");
    if (isModuleEnabled("luts")) loadModuleAssets("luts");
  }

  function setModuleEnabled(name, on) {
    var enabled = !!on;
    if (!MODULE_DEFS[name]) return;
    if (isModuleEnabled(name) === enabled) { syncModuleToggles(); return; }
    settings[name === "brushes" ? "brushEnabled" : "lutEnabled"] = enabled;
    try { saveSettings(); } catch (eSave) {}
    if (!enabled && currentMode === name) switchMode("assets");
    applyModuleVisibility();
    if (enabled) {
      loadModuleAssets(name);
      toast(MODULE_DEFS[name].label + "已开启");
    } else {
      toast(MODULE_DEFS[name].label + "已关闭，重开面板后不再加载");
    }
  }

  async function init() {
    // 保险：确保所有弹层初始是关闭的（不依赖 HTML 上的 hidden 属性）
    modalMask.hidden = true;
    setMask.hidden = true;
    if (globalSetMask) globalSetMask.hidden = true;
    confMask.hidden = true;
    ctxMenu.hidden = true;
    catMenu.hidden = true;
    dropzone.hidden = true;

    // 启动时显示"扫描中"覆盖层，init 完成后才 renderAll，避免"先全部分类再闪到上次分类"
    const initLoadingEl = $("#initLoading");
    if (initLoadingEl) initLoadingEl.hidden = false;
    // ⚠ 安全兜底：无论 init 流程是否卡住（旧版 PS 的 cep.evalScript 可能不回调），
    //    20 秒后强制隐藏"正在扫描素材库"覆盖层，避免永久卡在加载状态。
    setTimeout(function () { if (initLoadingEl) initLoadingEl.hidden = true; }, 20000);

    loadSettings();
    applyModuleVisibility();
    switchMode("assets");
    try { markSort(); } catch (eMS) {}   // 排序按钮高亮必须按已保存的 sortKey/sortDir 回显
    markGlobalSearch();
    loadState();
    scanIndex = loadScanIndex();
    // 启动时把全部分类默认标记为"已扫"（因为 state.items 是上次完整结果）
    // runBackgroundSync 完成后会做增量校正（删已不存在的、新增新文件）
    allScanned = true;
    state.categories.forEach((c) => scannedCats.add(c.id));

    // 把 filterCat 提前设成 lastFilter（先做合法性兜底），下面唯一一次 renderAll 用的就是它
    // lastFilter 为空（首次打开）或非法时，filterCat 留空 → 显示欢迎界面
    filterCat = settings.lastFilter || "";

    // 套用设置里选中的主题预设（固定 4 档之一，无需运行时读 PS 配色，开面板不卡）
    applyPresetTheme(settings.theme);

    // ⚠ 立即首帧渲染：直接用 localStorage 缓存的 state 渲染，不等任何 PS 桥调用。
    //    ensureHost / 目录对齐 / 孤儿归位 / 增量同步全部放到后面后台执行，
    //    彻底避免"开面板 = 一串串行 evalScript"导致的卡顿
    renderAll();
    if (initLoadingEl) initLoadingEl.hidden = true;

    // 素材库首帧出来后再按需加载开启的功能模块（画笔库 / LUT库）；关闭的模块不加载任何代码
    loadEnabledModules();

    // 首帧渲染完成后静默检查一次 GitHub 最新版本（只发一次请求，失败不重试，避免网差拖慢面板）
    if (isCEP && !MOCK) {
      whenIdle(function () { autoCheckForUpdateOnce(); }, 1800);
    }

    if (!isCEP) return;

    hostReady = await ensureHost();
    if (!hostReady) {
      toast("PS 联动初始化中…（可重开面板刷新）", true);
      console.warn("[MuMu助手] hostscript 初次探测失败（不依赖 PS 的功能仍可用）");
      return;
    }
    console.log("[MuMu助手] hostscript 就绪");
    // PS 通道一就绪：立刻唤醒等待中的缩略图重试 + 挂起的补图任务，不用等背景同步重绘
    try { wakePendingThumbs(); } catch (eWT) {}
    try { flushDeferredThumbs(); } catch (eFT) {}

    // 首次运行：把默认素材目录写入设置
    if (!settings.assetDir) {
      try {
        settings.assetDir = payload(await evalScript("PSL_DefaultFolder()"));
        saveSettings();
        console.log("[MuMu助手] 素材目录:", settings.assetDir);
      } catch (e) { console.error("[MuMu助手] 取默认目录失败", e); }
    }

    // 以下全部后台化：分类↔文件夹双向对齐 → 孤儿归位 → 增量同步
    // 不再阻塞面板任何操作；同步本身也是分片的，不卡 PS
    setTimeout(async () => {
      try { await syncCategoryFolders(); } catch (e) { console.error("[MuMu助手] syncCategoryFolders:", e); }
      try { await relocateStrays(); }       catch (e) { console.error("[MuMu助手] relocateStrays:", e); }
      // 磁盘对齐后再校验 lastFilter：上次选的分类被外部删掉 → 回欢迎界面
      const last = settings.lastFilter || "";
      const lastValid = last === TRASH_VIEW || last === "uncat" ||
                        state.categories.some((c) => c.id === last);
      if (!lastValid) {
        if (last) console.warn("[MuMu助手] 上次分类已不存在, 进入欢迎界面:", last);
        filterCat = "";
        settings.lastFilter = "";
        saveSettings();
        renderAll();
      }
      if (settings.assetDir) {
        // 磁盘索引快速对齐：一次桥接读回索引（localStorage 丢失/换机后也能秒恢复），
        // 新条目直接补进 state；删除/移动等磁盘真相校正交给随后的增量扫描
        try {
          const aligned = await alignFromDiskIndex();
          if (aligned > 0) { saveState(); renderAll(); }
        } catch (e) { console.error("[MuMu助手] alignFromDiskIndex:", e); }
        // 回收站自动清理：按 deletedAt 清理超过设定天数的条目（0 = 关闭）
        if (Number(settings.trashDays) > 0) {
          try {
            const n = await purgeOldTrash(settings.trashDays);
            if (n > 0) {
              renderAll();
              toast("已自动清理回收站 " + n + " 项（超过 " + settings.trashDays + " 天）");
            }
          } catch (ePC) { console.warn("[MuMu助手] purgeOldTrash:", ePC); }
        }
        // 32.3.0：不再打开就开扫。先让面板可点，用户首次交互或最多 2 秒后再跑
        whenIdle(async () => {
          try { await runBackgroundSync({ silent: false }); } catch (eSync) {}
          // v33.4.1 一次性修复：把旧版用白底内嵌预览重建过的透明 PSD 缩略图重新用 PS 渲染
          try { await repairOpaqueAlphaThumbs(); } catch (eRep) { console.warn("[MuMu助手] repairOpaqueAlphaThumbs:", eRep); }
        }, 2000);
      }
    }, 60);
  }

  // 供独立功能板块（如 brushes.js 画笔库）复用的最小桥接；不改变素材库任何逻辑
  try {
    window.__mumuBridge = {
      evalScript: evalScript,
      payload: payload,
      esc: esc,
      toast: toast,
      askText: askText,
      askConfirm: askConfirm,
      ensureHost: function () { return ensureHost(); },
      mock: MOCK,
      isCEP: isCEP,
      fs: NODEIO && NODEIO.fs ? NODEIO.fs : null,
      path: NODEIO && NODEIO.path ? NODEIO.path : null,
      platform: (function () {
        try { return (typeof process !== "undefined" && process.platform) || ""; } catch (ePlat2) { return ""; }
      })(),
      hostname: function () {
        try {
          const osMod = require("os");
          if (osMod && typeof osMod.hostname === "function") return String(osMod.hostname() || "");
        } catch (eHostName) {}
        try {
          return String((typeof process !== "undefined" && process.env && (process.env.COMPUTERNAME || process.env.HOSTNAME)) || "");
        } catch (eHostName2) { return ""; }
      },
      getSetting: function (key, fallback) {
        try {
          if (key && Object.prototype.hasOwnProperty.call(settings, key) && settings[key] !== undefined) return settings[key];
        } catch (eGet) {}
        return fallback;
      },
      setSetting: function (key, value) {
        try {
          if (!key) return false;
          settings[key] = value;
          saveSettings();
          return true;
        } catch (eSet) { return false; }
      },
      hashBuffer: function (buf) {
        try {
          const crypto2 = require("crypto");
          return crypto2.createHash("sha1").update(buf).digest("hex");
        } catch (eHash) {
          try {
            const u8 = new Uint8Array(buf.buffer, buf.byteOffset || 0, buf.byteLength || buf.length || 0);
            let h = 2166136261;
            for (let i = 0; i < u8.length; i++) { h ^= u8[i]; h = Math.imul(h, 16777619) >>> 0; }
            return ("00000000" + h.toString(16)).slice(-8) + ":" + u8.length;
          } catch (eHash2) { return ""; }
        }
      },
      openFolder: function (folderPath) {
        try {
          const fp = String(folderPath || "");
          if (!fp || !NODEIO || !NODEIO.cp) return false;
          const cp3 = NODEIO.cp;
          let plat = "";
          try { plat = (typeof process !== "undefined" && process.platform) || ""; } catch (ePlat3) {}
          if (plat === "win32") cp3.execFile("explorer.exe", [NODEIO.path ? NODEIO.path.normalize(fp) : fp]);
          else if (plat === "darwin") cp3.execFile("open", [fp]);
          else cp3.execFile("xdg-open", [fp]);
          return true;
        } catch (eOpen) { return false; }
      },
      configDir: function () {
        try {
          const fp = settingsFilePath();
          return fp && NODEIO && NODEIO.path ? NODEIO.path.dirname(fp) : "";
        } catch (eCfg) { return ""; }
      },
      revealFile: function (filePath) {
        try {
          const fp = String(filePath || "");
          if (!fp || !NODEIO || !NODEIO.fs || !NODEIO.fs.existsSync(fp)) return false;
          const cp2 = NODEIO.cp || require("child_process");
          let plat = "";
          try { plat = (typeof process !== "undefined" && process.platform) || ""; } catch (ePlat) {}
          if (plat === "win32") {
            cp2.execFile("explorer.exe", ["/select,", NODEIO.path ? NODEIO.path.normalize(fp) : fp]);
          } else if (plat === "darwin") {
            cp2.execFile("open", ["-R", fp]);
          } else {
            cp2.execFile("xdg-open", [NODEIO.path ? NODEIO.path.dirname(fp) : "."]);
          }
          return true;
        } catch (eReveal) { return false; }
      }
    };
  } catch (eBridge) {}

  try {
    init();
  } catch (e) {
    console.error("[MuMu助手] init 顶层错误（已兜住）:", e);
    toast("面板初始化异常：" + e.message, true);
  }
})();
