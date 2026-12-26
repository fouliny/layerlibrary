/* ============================================================
   MuMu助手 — 画笔分组导出（ABR 子集裁剪）
   - 输入 Photoshop 的 Brushes.psp（ABR 10.x / 9.x 容器）
   - 按分组路径裁出其中一组（含嵌套子分组）的画笔，输出可被 Photoshop
     导入的标准 .abr 文件
   - 只做二进制搬运：不重新编码笔尖采样和图案，直接保留原始数据块；
     只重写 desc 列表数量、phry 分组层级以及 samp / patt 里用到的条目
   - 浏览器挂到 window.MumuBrushAbr；Node 环境走 module.exports，方便测试
   ============================================================ */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.MumuBrushAbr = api;
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : this), function () {
  "use strict";

  function toBytes(input) {
    if (input instanceof Uint8Array) return input;
    if (input && input.buffer) return new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength);
    throw new Error("画笔数据格式无效");
  }

  function Reader(bytes, offset) {
    this.b = bytes;
    this.o = offset || 0;
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  Reader.prototype = {
    u8: function () { return this.b[this.o++]; },
    u16: function () { var v = this.dv.getUint16(this.o); this.o += 2; return v; },
    i16: function () { var v = this.dv.getInt16(this.o); this.o += 2; return v; },
    u32: function () { var v = this.dv.getUint32(this.o); this.o += 4; return v; },
    i32: function () { var v = this.dv.getInt32(this.o); this.o += 4; return v; },
    f32: function () { var v = this.dv.getFloat32(this.o); this.o += 4; return v; },
    f64: function () { var v = this.dv.getFloat64(this.o); this.o += 8; return v; },
    sig: function () {
      var s = "";
      for (var i = 0; i < 4; i++) s += String.fromCharCode(this.b[this.o++]);
      return s;
    },
    skip: function (n) { this.o += n; },
    uni: function () {
      var n = this.u32();
      if (n < 0 || n > 1000000) throw new Error("ABR 文本长度异常");
      var s = "";
      for (var i = 0; i < n; i++) s += String.fromCharCode(this.u16());
      return s;
    },
    classId: function () {
      var n = this.i32();
      if (n === 0) return this.sig();
      if (n < 0 || n > 1000000) throw new Error("ABR 类名长度异常");
      var s = "";
      for (var i = 0; i < n; i++) s += String.fromCharCode(this.b[this.o++]);
      return s;
    },
    classStruct: function () {
      return { name: this.uni(), id: this.classId() };
    },
    desc: function () {
      var cs = this.classStruct();
      var cnt = this.u32();
      var items = [];
      for (var i = 0; i < cnt; i++) {
        var key = this.classId();
        var type = this.sig();
        var val = this.ostype(type);
        items.push({ key: key, type: type, val: val });
      }
      return { cs: cs, items: items };
    },
    ostype: function (t) {
      switch (t) {
        case "Objc":
        case "GlbO":
          return this.desc();
        case "VlLs": {
          var countOffset = this.o;
          var n = this.u32();
          var arr = [];
          for (var i = 0; i < n; i++) {
            var start = this.o;
            var it = this.sig();
            var val = this.ostype(it);
            arr.push({ type: it, start: start, end: this.o, val: val });
          }
          return { kind: "list", countOffset: countOffset, items: arr, end: this.o };
        }
        case "doub":
          return this.f64();
        case "UntF":
          return { units: this.sig(), val: this.f64() };
        case "UnFl":
          return { units: this.sig(), val: this.f32() };
        case "TEXT":
          return this.uni();
        case "enum":
          return this.classId() + "." + this.classId();
        case "long":
          return this.i32();
        case "comp":
          return { lo: this.u32(), hi: this.u32() };
        case "bool":
          return !!this.u8();
        case "type":
        case "GlbC":
          return this.classStruct();
        case "alis": {
          var al = this.i32();
          var s = "";
          for (var j = 0; j < al; j++) s += String.fromCharCode(this.b[this.o++]);
          return s;
        }
        case "tdta": {
          var tl = this.i32();
          var bytes = this.b.subarray(this.o, this.o + tl);
          this.o += tl;
          return bytes;
        }
        case "obj ": {
          // Reference structure: skip without interpreting
          var rn = this.u32();
          for (var k = 0; k < rn; k++) {
            var rt = this.sig();
            switch (rt) {
              case "prop": this.classStruct(); this.classId(); break;
              case "Clss": this.classStruct(); break;
              case "Enmr": this.classStruct(); this.classId(); this.classId(); break;
              case "rele": this.classStruct(); this.u32(); break;
              case "Idnt": case "indx": this.i32(); break;
              case "name": this.classStruct(); this.uni(); break;
              default: throw new Error("不支持的 ABR 引用类型：" + rt);
            }
          }
          return null;
        }
        default:
          throw new Error("不支持的 ABR 字段类型：" + t);
      }
    }
  };

  function trimNul(s) {
    s = String(s == null ? "" : s);
    while (s.length && s.charCodeAt(s.length - 1) === 0) s = s.slice(0, -1);
    return s;
  }

  // 描述符里的字段是 ASCII 键 + 不定长值，TEXT 可能是奇偶任意偏移；
  // 不能整体按 UTF-16 解码，直接按字节查找 UTF-16BE 编码的 UUID。
  function utf16beIdBytes(id) {
    var out = new Uint8Array(id.length * 2);
    for (var i = 0; i < id.length; i++) {
      var c = id.charCodeAt(i);
      out[i * 2] = (c >>> 8) & 255;
      out[i * 2 + 1] = c & 255;
    }
    return out;
  }
  function bytesContains(hay, needle) {
    var n = needle.length;
    if (!n || hay.length < n) return false;
    var first = needle[0];
    var max = hay.length - n;
    for (var i = 0; i <= max; i++) {
      if (hay[i] !== first) continue;
      var ok = true;
      for (var j = 1; j < n; j++) {
        if (hay[i + j] !== needle[j]) { ok = false; break; }
      }
      if (ok) return true;
    }
    return false;
  }

  function normLabel(s) {
    return String(s == null ? "" : s).replace(/\s*\/\s*/g, " / ").replace(/^\s+|\s+$/g, "");
  }

  function parseSections(bytes) {
    if (bytes.length < 16) throw new Error("画笔数据文件过短");
    var major = (bytes[0] << 8) | bytes[1];
    var minor = (bytes[2] << 8) | bytes[3];
    if (major !== 9 && major !== 10) throw new Error("当前 Photoshop 画笔数据格式（ABR " + major + "）暂不支持分组导出");
    if (minor !== 1 && minor !== 2) throw new Error("当前 Photoshop 画笔数据小版本（" + minor + "）暂不支持分组导出");
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var secs = {};
    var o = 4;
    while (o + 12 <= bytes.length) {
      var sig = String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
      if (sig !== "8BIM") { o++; continue; }
      var type = String.fromCharCode(bytes[o + 4], bytes[o + 5], bytes[o + 6], bytes[o + 7]);
      var size = dv.getUint32(o + 8);
      var start = o + 12;
      var end = start + size;
      if (end > bytes.length) end = bytes.length;
      secs[type] = { start: start, size: size, end: end };
      o = end;
      while (o % 4) o++;
    }
    if (!secs.desc || !secs.phry) throw new Error("Photoshop 画笔数据缺少分组/预设信息");
    return { major: major, minor: minor, secs: secs };
  }

  function parseDescSection(bytes, sec) {
    var r = new Reader(bytes, sec.start);
    var version = r.u32();
    if (version !== 16) throw new Error("ABR 预设描述版本不支持（" + version + "）");
    var root = r.desc();
    var brsh = null;
    for (var i = 0; i < root.items.length; i++) {
      if (root.items[i].key === "Brsh") { brsh = root.items[i].val; break; }
    }
    if (!brsh || brsh.kind !== "list") throw new Error("ABR 预设描述里没有画笔列表");
    return { list: brsh, root: root };
  }

  function parsePhrySection(bytes, sec) {
    var r = new Reader(bytes, sec.start);
    var version = r.u32();
    if (version !== 16) throw new Error("ABR 分组描述版本不支持（" + version + "）");
    var root = r.desc();
    var h = null;
    for (var i = 0; i < root.items.length; i++) {
      if (root.items[i].key === "hierarchy") { h = root.items[i].val; break; }
    }
    if (!h || h.kind !== "list") throw new Error("ABR 分组描述里没有 hierarchy 列表");
    return { list: h, root: root };
  }

  function buildTree(bytes, hlist) {
    var roots = [];
    var stack = [];
    var presetIndex = 0;
    var presetCount = 0;
    var looseNode = null;
    for (var i = 0; i < hlist.items.length; i++) {
      var item = hlist.items[i];
      var cls = item.val && item.val.cs ? item.val.cs.id : "";
      var raw = bytes.subarray(item.start, item.end);
      if (cls === "Grup") {
        var nm = "", zuid = "";
        for (var j = 0; j < item.val.items.length; j++) {
          if (item.val.items[j].key === "Nm  ") nm = trimNul(item.val.items[j].val);
          else if (item.val.items[j].key === "zuid") zuid = trimNul(item.val.items[j].val);
        }
        var node = { name: nm, zuid: zuid, grupRaw: raw, groupEndRaw: null, entries: [], brushes: [] };
        if (stack.length) stack[stack.length - 1].entries.push({ type: "group", node: node });
        else roots.push(node);
        stack.push(node);
      } else if (cls === "preset") {
        var owner = stack.length ? stack[stack.length - 1] : null;
        if (!owner) {
          // 某些画笔数据里存在不在任何分组内的根级画笔（PS 面板显示为「未分组」）：
          // 收进一个合成的「未分组」分组，避免整份数据无法导出/上传
          if (!looseNode) {
            looseNode = {
              name: "未分组",
              zuid: "4d554d55-0000-4000-8000-000000000001",
              grupRaw: buildGrupItem("未分组", "4d554d55-0000-4000-8000-000000000001"),
              groupEndRaw: buildGroupEndItem(),
              entries: [],
              brushes: []
            };
            roots.push(looseNode);
          }
          owner = looseNode;
        }
        owner.entries.push({ type: "brush", index: presetIndex, raw: raw });
        owner.brushes.push(presetIndex);
        presetCount++;
        presetIndex++;
      } else if (cls === "groupEnd") {
        if (stack.length) {
          var top = stack.pop();
          top.groupEndRaw = raw;
        }
      }
    }
    if (stack.length) throw new Error("ABR 分组结构异常：分组未闭合");
    return { roots: roots, presetCount: presetCount };
  }

  // 按画笔首次出现的顺序收集“面板会显示的分组”：
  // 只有直接包含画笔的分组才对应面板里的一行（空壳父分组不单独显示），
  // 顺序与 Photoshop 画笔树 / 面板分组顺序一致，用于同会话重命名后的兜底定位。
  function collectGroups(nodes) {
    var out = [];
    function walk(node) {
      var direct = 0, total = 0, listed = false;
      for (var i = 0; i < node.entries.length; i++) {
        var e = node.entries[i];
        if (e.type === "brush") {
          direct++;
          total++;
          if (!listed) { out.push(node); listed = true; }
        } else {
          total += walk(e.node);
        }
      }
      node.directBrushes = direct;
      node.totalBrushes = total;
      return total;
    }
    for (var i = 0; i < nodes.length; i++) walk(nodes[i]);
    return out;
  }

  function assignPaths(nodes, parentLabel) {
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      n.pathLabel = parentLabel ? parentLabel + " / " + n.name : n.name;
      var kids = [];
      for (var j = 0; j < n.entries.length; j++) {
        if (n.entries[j].type === "group") kids.push(n.entries[j].node);
      }
      if (kids.length) assignPaths(kids, n.pathLabel);
    }
  }

  function writeU32(arr, v) {
    arr.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
  }
  function writeAscii(arr, s) {
    for (var i = 0; i < s.length; i++) arr.push(s.charCodeAt(i) & 255);
  }
  function writeClassId(arr, id) {
    id = String(id);
    if (id.length === 4) {
      writeU32(arr, 0);
      writeAscii(arr, id);
    } else {
      writeU32(arr, id.length);
      writeAscii(arr, id);
    }
  }
  function writeUnicode(arr, s) {
    s = String(s == null ? "" : s);
    writeU32(arr, s.length + 1);
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      arr.push((c >>> 8) & 255, c & 255);
    }
    arr.push(0, 0);
  }
  function buildGrupItem(name, zuid) {
    var a = [];
    writeAscii(a, "Objc");
    writeUnicode(a, "");
    writeClassId(a, "Grup");
    writeU32(a, 2);
    writeClassId(a, "Nm  ");
    writeAscii(a, "TEXT");
    writeUnicode(a, name);
    writeClassId(a, "zuid");
    writeAscii(a, "TEXT");
    writeUnicode(a, zuid || "");
    return new Uint8Array(a);
  }
  function buildGroupEndItem() {
    var a = [];
    writeAscii(a, "Objc");
    writeUnicode(a, "");
    writeClassId(a, "groupEnd");
    writeU32(a, 0);
    return new Uint8Array(a);
  }

  function parseSamples(bytes, sec) {
    if (!sec) return [];
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var out = [];
    var o = sec.start, end = sec.end;
    while (o + 4 <= end) {
      var rawLen = dv.getUint32(o);
      var padded = rawLen;
      while (padded & 3) padded++;
      var next = o + 4 + padded;
      if (next > end) next = end;
      if (o + 5 <= end) {
        var idLen = bytes[o + 4];
        var id = "";
        for (var i = 0; i < idLen && o + 5 + i < end; i++) id += String.fromCharCode(bytes[o + 5 + i]);
        if (id) out.push({ id: id, start: o, end: next });
      }
      o = next;
    }
    return out;
  }

  function parsePatterns(bytes, sec) {
    if (!sec) return [];
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var out = [];
    var o = sec.start, end = sec.end;
    while (o + 4 <= end) {
      var rawLen = dv.getUint32(o);
      var padded = rawLen;
      while (padded & 3) padded++;
      var next = o + 4 + padded;
      if (next > end) next = end;
      try {
        var r = new Reader(bytes, o + 4);
        var ver = r.u32();
        if (ver === 1) {
          r.u32(); // color mode
          r.i16(); r.i16(); // bounds x/y
          r.uni(); // name
          var idLen = r.u8();
          var id = "";
          for (var i = 0; i < idLen; i++) id += String.fromCharCode(bytes[r.o++]);
          if (id) out.push({ id: id, start: o, end: next });
        }
      } catch (e) {}
      o = next;
    }
    return out;
  }

  function concat(parts) {
    var total = 0;
    for (var i = 0; i < parts.length; i++) total += parts[i].length;
    var out = new Uint8Array(total);
    var off = 0;
    for (var j = 0; j < parts.length; j++) { out.set(parts[j], off); off += parts[j].length; }
    return out;
  }

  function sectionHeader(type, size) {
    var a = [];
    writeAscii(a, "8BIM");
    writeAscii(a, type);
    writeU32(a, size);
    return new Uint8Array(a);
  }

  function pushSection(parts, type, payload) {
    parts.push(sectionHeader(type, payload.length));
    parts.push(payload);
    var pad = (4 - (payload.length % 4)) % 4;
    if (pad) parts.push(new Uint8Array(pad));
  }

  /**
   * 从一个 Brushes.psp（或任何 ABR 9/10 文件）中裁出指定分组，生成可导入 PS 的 ABR。
   * @param {Uint8Array|ArrayBuffer} input 原始 ABR/Brushes.psp 字节
   * @param {string} groupLabel 分组显示路径（如 "特殊效果画笔" 或 "未标题画笔 / 未标题画笔"）
   * @param {object} [opts] { groupOrdinal, brushCount, displayName, selectedIndices } 用于同会话重命名后的兜底映射与按需裁剪
   * @returns {{bytes: Uint8Array, brushCount: number, sampleCount: number, patternCount: number, groupName: string}}
   */
  function buildGroupAbr(input, groupLabel, opts) {
    opts = opts || {};
    var bytes = toBytes(input);
    var info = parseSections(bytes);
    var desc = parseDescSection(bytes, info.secs.desc);
    var phry = parsePhrySection(bytes, info.secs.phry);
    var tree = buildTree(bytes, phry.list);
    if (tree.presetCount !== desc.list.items.length) {
      throw new Error("画笔预设与分组数据数量不一致（" + desc.list.items.length + " / " + tree.presetCount + "）");
    }
    assignPaths(tree.roots, "");
    var groups = collectGroups(tree.roots);
    var targetLabel = normLabel(groupLabel);
    var target = null;
    for (var i = 0; i < groups.length; i++) {
      if (normLabel(groups[i].pathLabel) === targetLabel) { target = groups[i]; break; }
    }
    if (!target) {
      var ord = parseInt(opts.groupOrdinal, 10);
      if (ord >= 0 && ord < groups.length) {
        var cand = groups[ord];
        if (opts.brushCount == null || cand.directBrushes === parseInt(opts.brushCount, 10)) target = cand;
      }
    }
    if (!target) throw new Error("未在该画笔数据中找到分组「" + targetLabel + "」");

    // 1) 生成新分组层级 + 按层级顺序收集画笔索引
    var newHierarchy = [];
    var brushOrder = [];
    var targetDisplayName = String(opts.displayName || target.name || "").replace(/^\s+|\s+$/g, "");
    if (!targetDisplayName) targetDisplayName = target.name;
    var selected = null;
    if (opts.selectedIndices && opts.selectedIndices.length) {
      selected = {};
      for (var selI = 0; selI < opts.selectedIndices.length; selI++) {
        var selIdx = parseInt(opts.selectedIndices[selI], 10);
        if (selIdx >= 0 && selIdx < desc.list.items.length) selected[selIdx] = true;
      }
    }
    var allRaw = [];
    function collectRaw(node) {
      for (var ci = 0; ci < node.entries.length; ci++) {
        var ce = node.entries[ci];
        if (ce.type === "brush") allRaw[ce.index] = ce.raw;
        else collectRaw(ce.node);
      }
    }
    for (var cr = 0; cr < tree.roots.length; cr++) collectRaw(tree.roots[cr]);
    function hasSelected(node) {
      if (!selected) return true;
      for (var hi = 0; hi < node.entries.length; hi++) {
        var he = node.entries[hi];
        if (he.type === "brush") {
          if (selected[he.index]) return true;
        } else if (hasSelected(he.node)) return true;
      }
      return false;
    }
    function emitGroup(node, isTarget) {
      if (selected && !hasSelected(node)) return false;
      if (isTarget) {
        newHierarchy.push(buildGrupItem(targetDisplayName, node.zuid));
      } else {
        newHierarchy.push(node.grupRaw);
      }
      for (var k = 0; k < node.entries.length; k++) {
        var e = node.entries[k];
        if (e.type === "brush") {
          if (selected && !selected[e.index]) continue;
          newHierarchy.push(e.raw);
          brushOrder.push(e.index);
        } else {
          emitGroup(e.node, false);
        }
      }
      // 把额外的画笔直接追加到目标分组里（用于跨分组移动时重建目标分组）
      if (isTarget && opts.extraIndices && opts.extraIndices.length) {
        for (var xi = 0; xi < opts.extraIndices.length; xi++) {
          var xidx = parseInt(opts.extraIndices[xi], 10);
          if (!(xidx >= 0 && xidx < desc.list.items.length)) continue;
          if (brushOrder.indexOf(xidx) >= 0) continue;
          var xraw = allRaw[xidx];
          if (!xraw) throw new Error("要追加的画笔数据缺失");
          newHierarchy.push(xraw);
          brushOrder.push(xidx);
        }
      }
      if (!node.groupEndRaw) throw new Error("分组层级数据不完整");
      newHierarchy.push(node.groupEndRaw);
      return true;
    }
    if (selected && !hasSelected(target)) throw new Error("所选画笔不在该分组内");
    emitGroup(target, true);
    if (!brushOrder.length) throw new Error("没有可导出的画笔");
    return assembleAbr(bytes, info, desc, phry, newHierarchy, brushOrder, targetDisplayName);
  }

  // 组装最终 ABR：desc 只保留 brushOrder 里的预设，phry 使用 newHierarchy，样本/图案按引用裁剪
  function assembleAbr(bytes, info, desc, phry, newHierarchy, brushOrder, displayName, opts) {
    opts = opts || {};
    // 2) desc 预设列表：仅保留目标分组里的画笔，顺序与新 hierarchy 一致
    var descPrefix = bytes.subarray(info.secs.desc.start, desc.list.countOffset);
    var descParts = [descPrefix];
    var cntArr = [];
    writeU32(cntArr, brushOrder.length);
    descParts.push(new Uint8Array(cntArr));
    for (var bi = 0; bi < brushOrder.length; bi++) {
      var srcItem = desc.list.items[brushOrder[bi]];
      descParts.push(bytes.subarray(srcItem.start, srcItem.end));
    }
    var descPayload = concat(descParts);

    // 3) phry：新的 hierarchy 列表
    var phryPrefix = bytes.subarray(info.secs.phry.start, phry.list.countOffset);
    var phryParts = [phryPrefix];
    var hCnt = [];
    writeU32(hCnt, newHierarchy.length);
    phryParts.push(new Uint8Array(hCnt));
    for (var hi = 0; hi < newHierarchy.length; hi++) phryParts.push(newHierarchy[hi]);
    var phryPayload = concat(phryParts);

    // 4) samp / patt：按新 desc 中实际出现的 UUID 引用裁剪
    //    （descPayload 里文本是 UTF-16BE，键名是 ASCII，统一按字节匹配）
    //    支持传入外部 samp 索引 + 按需读取函数：跨分组移动时不用把 400MB+ 的 Brushes.psp 整体读进内存
    var samples = opts.sampleEntries ? opts.sampleEntries : parseSamples(bytes, info.secs.samp);
    var keptSampleEntries = [];
    for (var si = 0; si < samples.length; si++) {
      if (bytesContains(descPayload, utf16beIdBytes(samples[si].id))) keptSampleEntries.push(samples[si]);
    }
    var patterns = parsePatterns(bytes, info.secs.patt);
    var keptPatternEntries = [];
    for (var pi = 0; pi < patterns.length; pi++) {
      if (bytesContains(descPayload, utf16beIdBytes(patterns[pi].id))) keptPatternEntries.push(patterns[pi]);
    }

    // 超大结果 + fsWrite 时边读样本边流式写盘，避免 400MB+ 输出在内存里复制好几份
    if (opts.fsWrite && opts.fsWrite.fs && opts.fsWrite.path) {
      var fsW = opts.fsWrite.fs;
      var fdOut = fsW.openSync(opts.fsWrite.path, "w");
      var writePos = 0;
      function writeChunk(u8) {
        if (!u8 || !u8.length) return;
        var written = 0;
        while (written < u8.length) {
          var n = fsW.writeSync(fdOut, u8, written, u8.length - written, writePos);
          if (!(n > 0)) throw new Error("写入临时画笔文件失败");
          written += n;
          writePos += n;
        }
      }
      try {
        writeChunk(bytes.subarray(0, 4));
        if (keptSampleEntries.length) {
          if (typeof opts.readSampleBlock !== "function") throw new Error("缺少样本读取器");
          var sampTotal = 0;
          for (var st = 0; st < keptSampleEntries.length; st++) sampTotal += keptSampleEntries[st].end - keptSampleEntries[st].start;
          writeChunk(sectionHeader("samp", sampTotal));
          for (var sw = 0; sw < keptSampleEntries.length; sw++) {
            var se = keptSampleEntries[sw];
            var sblk = opts.readSampleBlock(se);
            if (!sblk || sblk.length !== se.end - se.start) throw new Error("样本数据读取不完整");
            writeChunk(sblk);
          }
          var spad = (4 - (sampTotal % 4)) % 4;
          if (spad) writeChunk(new Uint8Array(spad));
        }
        if (keptPatternEntries.length) {
          var pattPartsW = [];
          var pattTotal = 0;
          for (var pw = 0; pw < keptPatternEntries.length; pw++) {
            var pblk = bytes.subarray(keptPatternEntries[pw].start, keptPatternEntries[pw].end);
            pattPartsW.push(pblk);
            pattTotal += pblk.length;
          }
          writeChunk(sectionHeader("patt", pattTotal));
          for (var pwr = 0; pwr < pattPartsW.length; pwr++) writeChunk(pattPartsW[pwr]);
          var ppad = (4 - (pattTotal % 4)) % 4;
          if (ppad) writeChunk(new Uint8Array(ppad));
        }
        writeChunk(sectionHeader("desc", descPayload.length));
        writeChunk(descPayload);
        var dpad = (4 - (descPayload.length % 4)) % 4;
        if (dpad) writeChunk(new Uint8Array(dpad));
        writeChunk(sectionHeader("phry", phryPayload.length));
        writeChunk(phryPayload);
        var hpad = (4 - (phryPayload.length % 4)) % 4;
        if (hpad) writeChunk(new Uint8Array(hpad));
      } finally {
        try { fsW.closeSync(fdOut); } catch (eCloseW) {}
      }
      return {
        bytes: null,
        filePath: opts.fsWrite.path,
        brushCount: brushOrder.length,
        sampleCount: keptSampleEntries.length,
        patternCount: keptPatternEntries.length,
        groupName: displayName || ""
      };
    }

    var sampParts = [];
    var keptSamples = 0;
    for (var sk = 0; sk < keptSampleEntries.length; sk++) {
      var sa = keptSampleEntries[sk];
      var sblock = null;
      if (typeof opts.readSampleBlock === "function") sblock = opts.readSampleBlock(sa);
      else if (info.secs.samp) sblock = bytes.subarray(sa.start, sa.end);
      if (sblock) {
        sampParts.push(sblock);
        keptSamples++;
      }
    }
    var pattParts = [];
    var keptPatterns = 0;
    for (var pk = 0; pk < keptPatternEntries.length; pk++) {
      pattParts.push(bytes.subarray(keptPatternEntries[pk].start, keptPatternEntries[pk].end));
      keptPatterns++;
    }

    var outParts = [bytes.subarray(0, 4)];
    if (sampParts.length) pushSection(outParts, "samp", concat(sampParts));
    if (pattParts.length) pushSection(outParts, "patt", concat(pattParts));
    pushSection(outParts, "desc", descPayload);
    pushSection(outParts, "phry", phryPayload);
    var out = concat(outParts);

    return {
      bytes: out,
      brushCount: brushOrder.length,
      sampleCount: keptSamples,
      patternCount: keptPatterns,
      groupName: displayName || ""
    };
  }

  // 生成顶层直接放画笔、不带分组的 ABR（用于重建 Photoshop 里用户手动创建的一级分组）
  function buildFlatAbr(input, opts) {
    opts = opts || {};
    var bytes = toBytes(input);
    var info = parseSections(bytes);
    var desc = parseDescSection(bytes, info.secs.desc);
    var phry = parsePhrySection(bytes, info.secs.phry);
    var tree = buildTree(bytes, phry.list);
    if (tree.presetCount !== desc.list.items.length) {
      throw new Error("画笔预设与分组数据数量不一致（" + desc.list.items.length + " / " + tree.presetCount + "）");
    }
    var allRaw = [];
    function collect(node) {
      for (var i = 0; i < node.entries.length; i++) {
        var e = node.entries[i];
        if (e.type === "brush") allRaw[e.index] = e.raw;
        else collect(e.node);
      }
    }
    for (var r = 0; r < tree.roots.length; r++) collect(tree.roots[r]);
    var order = [];
    if (opts.selectedIndices && opts.selectedIndices.length) {
      var seen = {};
      for (var si = 0; si < opts.selectedIndices.length; si++) {
        var idx = parseInt(opts.selectedIndices[si], 10);
        if (idx >= 0 && idx < desc.list.items.length && !seen[idx]) {
          seen[idx] = true;
          order.push(idx);
        }
      }
    } else {
      for (var ai = 0; ai < desc.list.items.length; ai++) order.push(ai);
    }
    if (!order.length) throw new Error("没有可导出的画笔");
    var newHierarchy = [];
    for (var oi = 0; oi < order.length; oi++) {
      var raw = allRaw[order[oi]];
      if (!raw) throw new Error("画笔预设层级数据缺失");
      newHierarchy.push(raw);
    }
    return assembleAbr(bytes, info, desc, phry, newHierarchy, order, opts.displayName || "");
  }

  // 重建整个顶层分组（导入后文件名会成为最外层分组名，ABR 内部保留其子分组层级）
  // 用于跨分组移动时保留任意层级的嵌套结构，可向指定目标分组追加画笔（包括同一顶层下的兄弟分组）
  function buildTopRootAbr(input, topRootLabel, opts) {
    opts = opts || {};
    var bytes = toBytes(input);
    var info = parseSections(bytes);
    var desc = parseDescSection(bytes, info.secs.desc);
    var phry = parsePhrySection(bytes, info.secs.phry);
    var tree = buildTree(bytes, phry.list);
    if (tree.presetCount !== desc.list.items.length) {
      throw new Error("画笔预设与分组数据数量不一致（" + desc.list.items.length + " / " + tree.presetCount + "）");
    }
    assignPaths(tree.roots, "");
    var topLabel = normLabel(topRootLabel);
    var topNode = null;
    for (var ri = 0; ri < tree.roots.length; ri++) {
      if (normLabel(tree.roots[ri].pathLabel) === topLabel) { topNode = tree.roots[ri]; break; }
    }
    if (!topNode) throw new Error("未在该画笔数据中找到顶层分组「" + topLabel + "」");

    var targetLabel = normLabel(opts.targetLabel || topRootLabel);
    var targetNode = null;
    (function findTarget(n) {
      if (!targetNode && normLabel(n.pathLabel) === targetLabel) targetNode = n;
      for (var i = 0; i < n.entries.length; i++) {
        if (n.entries[i].type === "group") findTarget(n.entries[i].node);
      }
    })(topNode);
    if (!targetNode) throw new Error("未在该画笔数据中找到分组「" + targetLabel + "」");

    var allRaw = [];
    (function collect(n) {
      for (var i = 0; i < n.entries.length; i++) {
        var e = n.entries[i];
        if (e.type === "brush") allRaw[e.index] = e.raw;
        else collect(e.node);
      }
    })(topNode);

    var extras = [];
    if (opts.extraIndices && opts.extraIndices.length) {
      for (var xi = 0; xi < opts.extraIndices.length; xi++) {
        var xidx = parseInt(opts.extraIndices[xi], 10);
        if (xidx >= 0 && xidx < desc.list.items.length) extras.push(xidx);
      }
    }
    var newHierarchy = [];
    var brushOrder = [];
    var extrasDone = false;
    function pushBrush(idx) {
      var raw = allRaw[idx];
      if (!raw) throw new Error("画笔预设层级数据缺失");
      newHierarchy.push(raw);
      brushOrder.push(idx);
    }
    function pushExtrasIfNeeded(node) {
      if (node !== targetNode || extrasDone) return;
      extrasDone = true;
      for (var i = 0; i < extras.length; i++) {
        if (!allRaw[extras[i]]) {
          var exRaw = collectBrushRaw(tree, extras[i]);
          if (!exRaw) throw new Error("要追加的画笔数据缺失");
          allRaw[extras[i]] = exRaw;
        }
        pushBrush(extras[i]);
      }
    }
    function emitChildGroup(node) {
      newHierarchy.push(node.grupRaw);
      for (var i = 0; i < node.entries.length; i++) {
        var e = node.entries[i];
        if (e.type === "group") {
          pushExtrasIfNeeded(node);
          emitChildGroup(e.node);
        } else {
          pushBrush(e.index);
        }
      }
      pushExtrasIfNeeded(node);
      if (!node.groupEndRaw) throw new Error("分组层级数据不完整");
      newHierarchy.push(node.groupEndRaw);
    }
    // 顶层分组本身由 Photoshop 用导入文件名自动生成，不能写进 hierarchy，否则会多套一层
    for (var ti = 0; ti < topNode.entries.length; ti++) {
      var te = topNode.entries[ti];
      if (te.type === "group") {
        pushExtrasIfNeeded(topNode);
        emitChildGroup(te.node);
      } else {
        pushBrush(te.index);
      }
    }
    pushExtrasIfNeeded(topNode);
    if (!brushOrder.length) throw new Error("没有可导出的画笔");
    return assembleAbr(bytes, info, desc, phry, newHierarchy, brushOrder, opts.displayName || topNode.name, {
      sampleEntries: opts.sampleEntries,
      readSampleBlock: opts.readSampleBlock,
      fsWrite: opts.fsWrite
    });
  }

  function collectBrushRaw(tree, wantedIndex) {
    var found = null;
    function walk(n) {
      for (var i = 0; i < n.entries.length; i++) {
        var e = n.entries[i];
        if (e.type === "brush") {
          if (e.index === wantedIndex) found = e.raw;
        } else walk(e.node);
      }
    }
    for (var r = 0; r < tree.roots.length; r++) walk(tree.roots[r]);
    return found;
  }

  function descText(val, targetKey) {
    if (!val || !val.items) return "";
    for (var i = 0; i < val.items.length; i++) {
      var it = val.items[i];
      if (it.key === targetKey && typeof it.val === "string") return trimNul(it.val);
      if (it.val && it.val.items) {
        var inner = descText(it.val, targetKey);
        if (inner) return inner;
      }
    }
    return "";
  }
  function findGroupNode(roots, groupLabel, opts) {
    assignPaths(roots, "");
    var groups = collectGroups(roots);
    var targetLabel = normLabel(groupLabel);
    var target = null;
    for (var i = 0; i < groups.length; i++) {
      if (normLabel(groups[i].pathLabel) === targetLabel) { target = groups[i]; break; }
    }
    if (!target) {
      var ord = parseInt(opts && opts.groupOrdinal, 10);
      if (ord >= 0 && ord < groups.length) {
        var cand = groups[ord];
        if (!opts || opts.brushCount == null || cand.directBrushes === parseInt(opts.brushCount, 10)) target = cand;
      }
    }
    return target;
  }
  // 返回某个分组里直接包含的画笔名称（按 ABR 里的顺序），用于校验当前 Brushes.psp 是否与 Photoshop 面板一致
  function listGroupBrushNames(input, groupLabel, opts) {
    var bytes = toBytes(input);
    var info = parseSections(bytes);
    var desc = parseDescSection(bytes, info.secs.desc);
    var phry = parsePhrySection(bytes, info.secs.phry);
    var tree = buildTree(bytes, phry.list);
    var target = findGroupNode(tree.roots, groupLabel, opts);
    if (!target) return [];
    var names = [];
    for (var i = 0; i < target.entries.length; i++) {
      var e = target.entries[i];
      if (e.type !== "brush") continue;
      var item = desc.list.items[e.index];
      names.push(item ? descText(item.val, "Nm  ") : "");
    }
    return names;
  }
  function getGroupBrushIndices(input, groupLabel, opts) {
    var bytes = toBytes(input);
    var info = parseSections(bytes);
    var phry = parsePhrySection(bytes, info.secs.phry);
    var tree = buildTree(bytes, phry.list);
    var target = findGroupNode(tree.roots, groupLabel, opts);
    if (!target) return [];
    var out = [];
    for (var i = 0; i < target.entries.length; i++) {
      var e = target.entries[i];
      if (e.type === "brush") out.push(e.index);
    }
    return out;
  }
  // 在 ABR 中按「分组 + 名称 + 同组内第几个」定位画笔预设索引（用于跨分组移动时取源画笔原始数据）
  function findBrushIndex(input, groupLabel, name, occurrence, opts) {
    var bytes = toBytes(input);
    var info = parseSections(bytes);
    var desc = parseDescSection(bytes, info.secs.desc);
    var phry = parsePhrySection(bytes, info.secs.phry);
    var tree = buildTree(bytes, phry.list);
    var target = findGroupNode(tree.roots, groupLabel, opts);
    if (!target) return -1;
    var wantName = String(name == null ? "" : name);
    var occ = Math.max(0, parseInt(occurrence, 10) || 0);
    var seen = 0;
    for (var i = 0; i < target.entries.length; i++) {
      var e = target.entries[i];
      if (e.type !== "brush") continue;
      var item = desc.list.items[e.index];
      var nm = item ? descText(item.val, "Nm  ") : "";
      if (nm === wantName) {
        if (seen === occ) return e.index;
        seen++;
      }
    }
    return -1;
  }

  return {
    buildGroupAbr: buildGroupAbr,
    buildFlatAbr: buildFlatAbr,
    buildTopRootAbr: buildTopRootAbr,
    listGroupBrushNames: listGroupBrushNames,
    getGroupBrushIndices: getGroupBrushIndices,
    findBrushIndex: findBrushIndex,
    _parseSections: parseSections
  };
});