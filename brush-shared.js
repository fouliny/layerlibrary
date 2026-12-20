/* ============================================================
   MuMu助手 — 共享画笔库文件层（浏览器 + Node 通用）
   负责：路径归一化、扫描共享目录、增量同步到本地缓存、manifest 生成。
   不依赖 DOM / canvas / Photoshop，可单独用 Node 测试。
   ============================================================ */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.MumuBrushShared = api;
  if (root) root.MumuBrushShared = api;
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : this), function () {
  "use strict";

  function isWindows(platform) {
    var p = String(platform || "");
    if (p) return /^win/i.test(p);
    if (typeof process !== "undefined" && process.platform) return process.platform === "win32";
    return false;
  }

  function isSmbUrl(raw) {
    return /^smb:\/\//i.test(String(raw || "").trim());
  }

  function normalizeSharePath(raw, platform) {
    var s = String(raw == null ? "" : raw).replace(/^\s+|\s+$/g, "");
    if (!s) return "";
    var win = isWindows(platform);
    if (/^smb:\/\//i.test(s)) {
      var rest = s.replace(/^smb:\/\//i, "");
      try { rest = decodeURIComponent(rest); } catch (eDec) {}
      rest = rest.replace(/^\/+/, "");
      var parts = rest.split("/");
      var host = parts.shift() || "";
      var tailParts = [];
      for (var i = 0; i < parts.length; i++) {
        if (parts[i]) tailParts.push(parts[i]);
      }
      if (!win) return ""; // Mac 上不支持直接给 Node fs 传 smb://，需先挂载到 /Volumes
      if (!host) return "";
      return "\\\\" + host + (tailParts.length ? "\\" + tailParts.join("\\") : "");
    }
    if (win) {
      s = s.replace(/\//g, "\\");
      s = s.replace(/\\+$/g, "");
      if (/^[A-Za-z]:$/.test(s)) s += "\\";
      return s;
    }
    s = s.replace(/\/+$/g, "");
    return s || "/";
  }

  function safeFileName(name) {
    var s = String(name == null ? "" : name).replace(/[\\/:*?"<>|\r\n\t]/g, "_").replace(/^\s+|\s+$/g, "");
    if (!s) s = "画笔分组";
    if (s.length > 80) s = s.slice(0, 80);
    return s;
  }

  function ensureDir(fs, path, dir) {
    if (!dir) return;
    try { if (fs.existsSync(dir)) return; } catch (e0) {}
    try {
      fs.mkdirSync(dir);
      return;
    } catch (e1) {}
    // 递归兜底（老版本 Node 不支持 mkdirSync(..., {recursive:true})）
    var parent = path.dirname(dir);
    if (parent && parent !== dir) ensureDir(fs, path, parent);
    try { if (!fs.existsSync(dir)) fs.mkdirSync(dir); } catch (e2) {}
  }

  function writeFileAtomic(fs, path, dest, data, encoding) {
    ensureDir(fs, path, path.dirname(dest));
    var tmp = dest + ".mumu-" + Date.now() + "-" + Math.floor(Math.random() * 100000) + ".tmp";
    try {
      fs.writeFileSync(tmp, data, encoding);
      try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch (eUnlink) {}
      try {
        fs.renameSync(tmp, dest);
      } catch (eRename) {
        fs.writeFileSync(dest, data, encoding);
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (eTmp) {}
      }
    } finally {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (eFinally) {}
    }
  }

  function hashBufferFallback(buf) {
    var u8;
    if (buf && buf.buffer && typeof buf.byteLength === "number") u8 = new Uint8Array(buf.buffer, buf.byteOffset || 0, buf.byteLength);
    else u8 = buf || new Uint8Array(0);
    var h1 = 2166136261, h2 = 0x811c9dc5;
    for (var i = 0; i < u8.length; i++) {
      h1 ^= u8[i];
      h1 = (h1 + ((h1 << 1) + (h1 << 4) + (h1 << 7) + (h1 << 8) + (h1 << 24))) >>> 0;
      h2 = ((h2 << 5) + h2 + u8[i]) >>> 0;
    }
    return ("00000000" + h1.toString(16)).slice(-8) + ("00000000" + h2.toString(16)).slice(-8) + ":" + u8.length;
  }

  function getMtime(st) {
    if (!st) return 0;
    if (typeof st.mtimeMs === "number") return Math.round(st.mtimeMs);
    if (st.mtime && typeof st.mtime.getTime === "function") return Math.round(st.mtime.getTime());
    return 0;
  }

  function readJson(fs, fp) {
    try {
      if (!fp || !fs.existsSync(fp)) return null;
      var obj = JSON.parse(fs.readFileSync(fp, "utf8"));
      return obj && typeof obj === "object" ? obj : null;
    } catch (e) { return null; }
  }

  function listAbrFiles(fs, path, dir) {
    var out = [];
    try {
      var names = fs.readdirSync(dir);
      for (var i = 0; i < names.length; i++) {
        var nm = String(names[i]);
        if (!/\.abr$/i.test(nm)) continue;
        var full = path.join(dir, nm);
        var st;
        try { st = fs.statSync(full); } catch (eSt) { continue; }
        if (!st || !st.isFile || !st.isFile()) continue;
        out.push({ name: nm, full: full, stat: st });
      }
    } catch (eList) {}
    out.sort(function (a, b) { return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1; });
    return out;
  }

  function manifestSummary(manifest) {
    var packs = manifest && manifest.packs ? manifest.packs : [];
    var arr = [];
    for (var i = 0; i < packs.length; i++) {
      if (packs[i] && packs[i].file) arr.push(packs[i].file + "|" + packs[i].hash + "|" + packs[i].size);
    }
    return arr.join("\n");
  }

  // 扫描共享目录（有 packs 子目录优先用，没有则直接扫根目录的 .abr），生成/更新 manifest.json
  function scanShared(fs, path, root, hashBuffer) {
    if (!root) throw new Error("共享目录为空");
    if (!fs.existsSync(root)) throw new Error("共享目录不存在或无法访问：" + root);
    var packsDir = path.join(root, "packs");
    var usePacks = false;
    try { usePacks = fs.existsSync(packsDir) && fs.statSync(packsDir).isDirectory(); } catch (eP) {}
    var manifestFile = path.join(root, "manifest.json");
    var old = readJson(fs, manifestFile);
    var oldMap = {};
    if (old && old.packs && old.packs.length) {
      for (var oi = 0; oi < old.packs.length; oi++) {
        var op = old.packs[oi];
        if (op && op.file) oldMap[op.file] = op;
      }
    }
    // 同时支持根目录、packs 根目录以及 packs/<电脑名>/ 子目录下的 .abr
    var files = [];
    var rootFiles = listAbrFiles(fs, path, root);
    for (var rf = 0; rf < rootFiles.length; rf++) {
      files.push({ name: rootFiles[rf].name, rel: rootFiles[rf].name, full: rootFiles[rf].full, stat: rootFiles[rf].stat, author: "" });
    }
    if (usePacks) {
      var packFiles = listAbrFiles(fs, path, packsDir);
      for (var pf = 0; pf < packFiles.length; pf++) {
        files.push({ name: packFiles[pf].name, rel: "packs/" + packFiles[pf].name, full: packFiles[pf].full, stat: packFiles[pf].stat, author: "" });
      }
      // 多人上传：packs/<电脑名>/<分组名>.abr
      var authorDirs = [];
      try { authorDirs = fs.readdirSync(packsDir); } catch (eAuthorDirs) {}
      for (var ad = 0; ad < authorDirs.length; ad++) {
        var an = String(authorDirs[ad]);
        if (!an || /\.abr$/i.test(an)) continue;
        var authorFull = path.join(packsDir, an);
        var authorStat;
        try { authorStat = fs.statSync(authorFull); } catch (eAuthorStat) { continue; }
        if (!authorStat || !authorStat.isDirectory || !authorStat.isDirectory()) continue;
        var authorFiles = listAbrFiles(fs, path, authorFull);
        for (var af = 0; af < authorFiles.length; af++) {
          files.push({
            name: authorFiles[af].name,
            rel: "packs/" + an + "/" + authorFiles[af].name,
            full: authorFiles[af].full,
            stat: authorFiles[af].stat,
            author: an
          });
        }
      }
    }
    files.sort(function (a, b) { return a.rel.toLowerCase() < b.rel.toLowerCase() ? -1 : 1; });
    var packs = [];
    var hashFn = hashBuffer || hashBufferFallback;
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var rel = f.rel;
      var st = f.stat;
      var size = Number(st.size) || 0;
      var mtime = getMtime(st);
      var prev = oldMap[rel];
      var hash = "";
      if (prev && prev.hash && Number(prev.size) === size && Number(prev.mtime) === mtime) {
        hash = String(prev.hash);
      } else {
        try { hash = String(hashFn(fs.readFileSync(f.full))); } catch (eHash) { hash = "err:" + size; }
      }
      packs.push({
        id: rel,
        name: f.name.replace(/\.abr$/i, ""),
        file: rel,
        author: f.author || "",
        hash: hash,
        size: size,
        mtime: mtime
      });
    }
    var manifest = { version: 1, updatedAt: Date.now(), packs: packs };
    var changed = !old || manifestSummary(old) !== manifestSummary(manifest);
    if (changed) {
      try { writeFileAtomic(fs, path, manifestFile, JSON.stringify(manifest, null, 2), "utf8"); } catch (eWrite) {}
    }
    return manifest;
  }

  function copyFileVerified(fs, path, src, dest, expectedSize, expectedHash, hashBuffer) {
    ensureDir(fs, path, path.dirname(dest));
    var tmp = dest + ".mumu-" + Date.now() + "-" + Math.floor(Math.random() * 100000) + ".tmp";
    try {
      fs.copyFileSync(src, tmp);
      var st = fs.statSync(tmp);
      if (expectedSize && st && Number(st.size) !== Number(expectedSize)) {
        throw new Error("复制文件大小不一致");
      }
      if (expectedHash) {
        var h = String((hashBuffer || hashBufferFallback)(fs.readFileSync(tmp)));
        if (h !== expectedHash) throw new Error("复制文件校验失败");
      }
      try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch (eUnlink) {}
      try {
        fs.renameSync(tmp, dest);
      } catch (eRename) {
        fs.copyFileSync(tmp, dest);
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (eTmp) {}
      }
    } finally {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (eFinally) {}
    }
  }

  // 清理本地缓存里已经不在共享清单中的 .abr（保留 manifest/state 等 json，兼容 packs/<电脑名>/ 子目录）
  function cleanupAbrCache(fs, path, dir, keepPaths, isRoot) {
    var names = [];
    try { names = fs.readdirSync(dir); } catch (eRead) { return; }
    for (var i = 0; i < names.length; i++) {
      var nm = String(names[i]);
      var full = path.join(dir, nm);
      var st;
      try { st = fs.statSync(full); } catch (eStat) { continue; }
      if (st && st.isDirectory && st.isDirectory()) {
        cleanupAbrCache(fs, path, full, keepPaths, false);
        if (!isRoot) {
          try {
            if (fs.readdirSync(full).length === 0 && typeof fs.rmdirSync === "function") fs.rmdirSync(full);
          } catch (eRmdir) {}
        }
      } else if (/\.abr$/i.test(nm) && !keepPaths[full]) {
        try { fs.unlinkSync(full); } catch (eUnlink) {}
      }
    }
  }

  // 把共享目录增量同步到本地缓存：只复制新增/变化的 .abr，并清理已从清单移除的缓存包
  function syncLocalCache(fs, path, root, cacheDir, hashBuffer, prevManifest) {
    var manifest = scanShared(fs, path, root, hashBuffer);
    ensureDir(fs, path, cacheDir);
    var prevMap = {};
    if (prevManifest && prevManifest.packs && prevManifest.packs.length) {
      for (var pi = 0; pi < prevManifest.packs.length; pi++) {
        var pp = prevManifest.packs[pi];
        if (pp && pp.id) prevMap[pp.id] = pp;
      }
    }
    var keepPaths = {};
    var counts = { added: 0, updated: 0, unchanged: 0, removed: 0, copied: 0 };
    var packs = manifest.packs || [];
    for (var i = 0; i < packs.length; i++) {
      var pack = packs[i];
      // 本地缓存保持与共享目录相同的相对路径（packs/<电脑名>/xxx.abr），不同作者的同名分组不会互相覆盖
      var localPath = path.join(cacheDir, pack.file);
      keepPaths[localPath] = true;
      var remotePath = path.join(root, pack.file);
      var prev = prevMap[pack.id];
      if (!prev) counts.added++;
      else if (prev.hash !== pack.hash || Number(prev.size) !== Number(pack.size)) counts.updated++;
      else counts.unchanged++;

      var needCopy = true;
      if (fs.existsSync(localPath)) {
        try {
          var lst = fs.statSync(localPath);
          if (prev && prev.hash === pack.hash && lst && Number(lst.size) === Number(pack.size)) {
            needCopy = false;
          } else if (!prev) {
            var lh = String((hashBuffer || hashBufferFallback)(fs.readFileSync(localPath)));
            if (lh === pack.hash) needCopy = false;
          }
        } catch (eCheck) { needCopy = true; }
      }
      if (needCopy) {
        copyFileVerified(fs, path, remotePath, localPath, pack.size, pack.hash, hashBuffer);
        counts.copied++;
      }
    }
    // 清理已经不在共享清单里的本地 .abr 缓存（含旧的平铺 packs/xxx.abr 与已移除作者目录）
    cleanupAbrCache(fs, path, cacheDir, keepPaths, true);
    for (var pid in prevMap) {
      if (!Object.prototype.hasOwnProperty.call(prevMap, pid)) continue;
      var found = false;
      for (var j = 0; j < packs.length; j++) {
        if (packs[j].id === pid) { found = true; break; }
      }
      if (!found) counts.removed++;
    }
    var localManifest = {
      version: 1,
      updatedAt: manifest.updatedAt || Date.now(),
      syncedAt: Date.now(),
      packs: packs
    };
    writeFileAtomic(fs, path, path.join(cacheDir, "manifest.json"), JSON.stringify(localManifest, null, 2), "utf8");
    return { manifest: localManifest, counts: counts };
  }

  return {
    isWindows: isWindows,
    isSmbUrl: isSmbUrl,
    normalizeSharePath: normalizeSharePath,
    safeFileName: safeFileName,
    ensureDir: ensureDir,
    writeFileAtomic: writeFileAtomic,
    hashBufferFallback: hashBufferFallback,
    listAbrFiles: listAbrFiles,
    readJson: readJson,
    scanShared: scanShared,
    syncLocalCache: syncLocalCache
  };
});