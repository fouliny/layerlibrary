// ============================================================
//  Photoshop Layer Library — host script (ExtendScript / ES3)
//  由 CEP 面板通过 __adobe_cep__.evalScript("PSL_xxx(...)") 调用
//  素材目录可由面板设置传入；为空时回落到 ~/Documents/ps-layer-library/assets
//  约定：所有函数返回 "OK:..." 或 "ERR:..." 字符串
// ============================================================

// 探针：面板启动时调用，用于确认 hostscript 是否已被加载
function PSL_Ping() {
    return "OK:PSL_READY";
}

// 回收站文件夹名（素材根目录下的保留文件夹，不参与分类同步）
// 必须与 main.js 的 TRASH_DIR 完全一致
var _PSL_TRASH = "_回收站";
// 磁盘索引缓存文件名（位于素材根目录，随库走；_pslIsAssetName 不认 .json，不会被扫成素材）
// 面板打开/切库时一次桥接读回全量索引 → 秒渲染；磁盘文件仍是唯一真相，后台增量扫描校正
var _PSL_INDEX_NAME = ".mu_index.json";

// 脚本版本号：每次改动 hostscript 后 +1。
// 面板启动时用它检测 PS 内存里是否还是旧版脚本：ExtendScript 全局在 PS 运行期间
// 一直保留，旧函数不会自动更新 —— 不重加载新函数就不存在 → 扫描静默失败（只显分类不显素材）
var PSL_SCRIPT_VERSION = "33.6.1";
function PSL_Version() {
    return "OK:" + PSL_SCRIPT_VERSION;
}

// ------------------------------------------------------------
// 画笔库：读取当前 Photoshop 画笔预设树 + 按索引/路径切换画笔
// 注意：这里的“索引”是 Photoshop 画笔预设树展平后的 1 基序号，
// 分组标题行也占一个位置（与 Action Manager select brush 的索引一致）。
// 只读取/切换当前工具预设，不改文档内容；全部用 ES3 写法兼容老版 ExtendScript。
// ------------------------------------------------------------
function _pslBrushJsonEsc(s) {
    s = String(s == null ? "" : s);
    var out = "";
    for (var i = 0; i < s.length; i++) {
        var c = s.charCodeAt(i);
        if (c === 34) out += "\\\"";
        else if (c === 92) out += "\\\\";
        else if (c === 10) out += "\\n";
        else if (c === 13) out += "\\r";
        else if (c === 9) out += "\\t";
        else if (c < 32) {
            var hx = c.toString(16);
            while (hx.length < 4) hx = "0" + hx;
            out += "\\u" + hx;
        } else out += s.charAt(i);
    }
    return out;
}

// 画笔树/预设 JSON 缓存：画笔多时 executeActionGet + eval 很慢，
// 同一轮操作里会多次读取画笔树（选画笔、导入共享笔画、重命名/删除前后等），缓存后只读一次；
// 导入/重命名/删除后主动失效，面板手动刷新时传 force=true 强制重读。
var _PSL_BRUSH_TREE_CACHE = null;
var _PSL_BRUSH_PRESETS_JSON = null;
function _pslBrushCacheInvalidate() {
    _PSL_BRUSH_TREE_CACHE = null;
    _PSL_BRUSH_PRESETS_JSON = null;
}

function _pslBrushTree(force) {
    if (!force && _PSL_BRUSH_TREE_CACHE) return _PSL_BRUSH_TREE_CACHE;
    var ref = new ActionReference();
    ref.putProperty(charIDToTypeID("Prpr"), stringIDToTypeID("brushes"));
    ref.putEnumerated(charIDToTypeID("capp"), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
    var raw = executeActionGet(ref).getString(stringIDToTypeID("brushes"));
    var root = eval("(" + raw + ")").brushes;
    var list = [];
    function walk(nodes, prefix, groupLabel) {
        if (!nodes) return;
        for (var i = 0; i < nodes.length; i++) {
            var nd = nodes[i];
            var nm = String(nd.name == null ? "" : nd.name);
            if (nd.children) {
                list.push({ set: true, name: nm, path: prefix + nm });
                var nextGroup = groupLabel ? (groupLabel + " / " + nm) : nm;
                walk(nd.children, prefix + nm + "\\", nextGroup);
            } else {
                list.push({ i: list.length + 1, name: nm, group: groupLabel, path: prefix + nm });
            }
        }
    }
    walk(root, "", "");
    _PSL_BRUSH_TREE_CACHE = list;
    _PSL_BRUSH_PRESETS_JSON = null;
    return list;
}

// 画笔库缩略图数据源：定位当前 Photoshop 的 Brushes.psp（内含画笔预设的真实形状数据）
// 路径随 PS 版本年份变化（PS 2025 → Adobe Photoshop 2025），优先按 app.version 推算，再扫描兜底
function PSL_GetBrushDataPath() {
    try {
        var ud = Folder.userData.fsName;
        var major = parseInt(String(app.version).split(".")[0], 10);
        var year = major + 1999;
        var direct = ud + "/Adobe/Adobe Photoshop " + year + "/Adobe Photoshop " + year + " Settings/Brushes.psp";
        if (new File(direct).exists) return "OK:" + direct;
        var adobe = new Folder(ud + "/Adobe");
        if (adobe.exists) {
            var items = adobe.getFiles();
            for (var i = 0; i < items.length; i++) {
                var f = items[i];
                if (!(f instanceof Folder)) continue;
                if (!/^Adobe Photoshop/i.test(f.name)) continue;
                var p = f.fsName + "/" + f.name + " Settings/Brushes.psp";
                if (new File(p).exists) return "OK:" + p;
                // 个别版本设置目录名不带年份后缀，直接拼 Settings
                var p2 = f.fsName + "/Settings/Brushes.psp";
                if (new File(p2).exists) return "OK:" + p2;
            }
        }
        return "ERR:未找到 Photoshop 画笔数据文件 Brushes.psp（" + direct + "）";
    } catch (e) {
        return "ERR:定位画笔数据文件失败：" + (e && e.message ? e.message : e);
    }
}

function PSL_GetBrushPresets(force) {
    try {
        if (force) _pslBrushTree(true);
        if (_PSL_BRUSH_PRESETS_JSON !== null) return "OK:[" + _PSL_BRUSH_PRESETS_JSON + "]";
        var tree = _pslBrushTree();
        var parts = [];
        for (var i = 0; i < tree.length; i++) {
            var e = tree[i];
            if (e.set) continue;
            parts.push('{"i":' + e.i + ',"name":"' + _pslBrushJsonEsc(e.name) +
                '","group":"' + _pslBrushJsonEsc(e.group) +
                '","path":"' + _pslBrushJsonEsc(e.path) + '"}');
        }
        var json = parts.join(",");
        _PSL_BRUSH_PRESETS_JSON = json;
        return "OK:[" + json + "]";
    } catch (e) {
        return "ERR:读取画笔列表失败：" + (e && e.message ? e.message : e);
    }
}

function _pslFindBrushIndex(tree, wanted) {
    if (!wanted) return -1;
    for (var i = 0; i < tree.length; i++) {
        if (!tree[i].set && tree[i].path === wanted) return i + 1;
    }
    return -1;
}

function PSL_SelectBrush(idx, path) {
    try {
        idx = parseInt(idx, 10);
        if (!(idx > 0)) return "ERR:画笔索引无效";
        var tree = _pslBrushTree();
        var wanted = String(path == null ? "" : path);
        var target = -1;
        // 优先使用面板刚读取到的索引；若树顺序变了，则按完整路径重新查找
        if (idx <= tree.length && tree[idx - 1] && !tree[idx - 1].set &&
            (!wanted || tree[idx - 1].path === wanted)) {
            target = idx;
        }
        if (target < 0 && wanted) target = _pslFindBrushIndex(tree, wanted);
        if (target < 0) {
            // 缓存可能落后于 PS 里手动改动：强制刷新一次画笔树再找
            tree = _pslBrushTree(true);
            if (idx <= tree.length && tree[idx - 1] && !tree[idx - 1].set &&
                (!wanted || tree[idx - 1].path === wanted)) {
                target = idx;
            }
            if (target < 0 && wanted) target = _pslFindBrushIndex(tree, wanted);
        }
        if (target < 0) return "ERR:未找到该画笔（画笔列表可能已变化，请点刷新按钮）";
        try { app.currentTool = "paintbrushTool"; } catch (eTool) {}
        var d = new ActionDescriptor();
        var r = new ActionReference();
        r.putIndex(stringIDToTypeID("brush"), target);
        d.putReference(stringIDToTypeID("null"), r);
        executeAction(stringIDToTypeID("select"), d, DialogModes.NO);
        return "OK:" + target;
    } catch (e) {
        return "ERR:切换画笔失败：" + (e && e.message ? e.message : e);
    }
}

// 重命名 Photoshop 画笔分组（原生 Action Manager，直接改 PS 里的分组名）
// groupPath 与面板分组标签一致：顶层为 "分组名"，嵌套为 "父分组 / 子分组"。
// 注意：同一次 PS 会话里改名后 Brushes.psp 磁盘文件可能尚未刷新，
// 面板侧要按索引顺序兜底匹配缩略图与导出分组。
function PSL_RenameBrushGroup(groupPath, newName) {
    try {
        var target = String(groupPath == null ? "" : groupPath);
        newName = String(newName == null ? "" : newName).replace(/^\s+|\s+$/g, "");
        if (!target) return "ERR:不能重命名「全部分组」";
        if (!newName) return "ERR:分组名称不能为空";
        if (newName.length > 255) return "ERR:分组名称过长";

        // 展平序号与 _pslBrushTree 一致：分组标题行也占 1 个序号
        var tree = _pslBrushTree();
        var foundIndex = 0, oldName = "";
        for (var ti = 0; ti < tree.length; ti++) {
            var te = tree[ti];
            if (!te.set) continue;
            var labelPath = String(te.path || "").split("\\").join(" / ");
            if (labelPath === target) { foundIndex = ti + 1; oldName = te.name; break; }
        }
        if (!foundIndex) return "ERR:未找到该画笔分组（请刷新画笔列表后重试）";
        if (newName === oldName) return "OK:UNCHANGED";

        var d = new ActionDescriptor();
        var r = new ActionReference();
        r.putIndex(stringIDToTypeID("brush"), foundIndex);
        d.putReference(stringIDToTypeID("null"), r);
        d.putString(stringIDToTypeID("to"), newName);
        executeAction(stringIDToTypeID("rename"), d, DialogModes.NO);
        _pslBrushCacheInvalidate();
        return "OK:" + newName;
    } catch (e) {
        return "ERR:重命名画笔分组失败：" + (e && e.message ? e.message : e);
    }
}

// 删除 Photoshop 画笔分组（原生 Action Manager delete，连同分组内画笔一起删除）
// groupPath 与面板分组标签一致：顶层为 "分组名"，嵌套为 "父分组 / 子分组"。
// 面板侧必须先做二次确认再调用；此操作直接作用于 PS，无法撤销。
function PSL_DeleteBrushGroup(groupPath) {
    try {
        var target = String(groupPath == null ? "" : groupPath);
        if (!target) return "ERR:不能删除「全部分组」";

        var tree = _pslBrushTree();
        var foundIndex = 0, foundName = "";
        for (var ti = 0; ti < tree.length; ti++) {
            var te = tree[ti];
            if (!te.set) continue;
            var labelPath = String(te.path || "").split("\\").join(" / ");
            if (labelPath === target) { foundIndex = ti + 1; foundName = te.name; break; }
        }
        if (!foundIndex) return "ERR:未找到该画笔分组（请刷新画笔列表后重试）";

        var d = new ActionDescriptor();
        var r = new ActionReference();
        r.putIndex(stringIDToTypeID("brush"), foundIndex);
        d.putReference(charIDToTypeID("null"), r);
        executeAction(charIDToTypeID("Dlt "), d, DialogModes.NO);
        _pslBrushCacheInvalidate();
        return "OK:" + foundName;
    } catch (e) {
        return "ERR:删除画笔分组失败：" + (e && e.message ? e.message : e);
    }
}

// 删除 Photoshop 里指定展平索引的单支画笔（Action Manager delete，按全树索引定位）
// 注意：事件必须是 charIDToTypeID("Dlt ")；不能用 stringIDToTypeID("Dlt ")（会被解析成未知命令），
// 否则 PS 会报「发生了常规 Photoshop 错误…命令当前不可用」。
function _pslDeleteBrushByIndex(idx) {
    var d = new ActionDescriptor();
    var r = new ActionReference();
    r.putIndex(stringIDToTypeID("brush"), idx);
    d.putReference(charIDToTypeID("null"), r);
    executeAction(charIDToTypeID("Dlt "), d, DialogModes.NO);
}

// 删除 Photoshop 里单支画笔（按全树展平索引）
// 面板侧必须先做二次确认再调用；此操作直接作用于 PS，无法撤销。
function PSL_DeleteBrush(index, expectedPath) {
    try {
        var idx = parseInt(index, 10);
        if (!(idx > 0)) return "ERR:无效的画笔索引";
        var tree = _pslBrushTree();
        if (idx > tree.length) return "ERR:画笔索引超出范围";
        var node = tree[idx - 1];
        if (!node || node.set) return "ERR:该索引不是单支画笔";
        if (expectedPath && String(node.path) !== String(expectedPath)) {
            return "ERR:画笔位置已变化，请刷新画笔列表后重试";
        }
        _pslDeleteBrushByIndex(idx);
        _pslBrushCacheInvalidate();
        return "OK:" + node.name;
    } catch (e) {
        return "ERR:删除画笔失败：" + (e && e.message ? e.message : e);
    }
}

// 批量删除 Photoshop 画笔（查重后一次删除多支重复画笔）
// items: [{i: 展平索引, path: 完整路径}, ...]；面板侧必须先二次确认再调用。
// 一次读取画笔树，从大到小按索引删除（避免前面的删除导致后面的索引偏移），返回 "OK:删除数:失败数:首个错误"
function PSL_DeleteBrushes(items) {
    var changed = false;
    try {
        if (!items || !items.length) return "ERR:没有要删除的画笔";
        var tree = _pslBrushTree(true);
        var valid = [];
        var failed = 0;
        var firstErr = "";
        for (var a = 0; a < items.length; a++) {
            var one = items[a] || {};
            var idx = parseInt(one.i, 10);
            var exp = String(one.path == null ? "" : one.path);
            if (!(idx > 0) || idx > tree.length) {
                failed++;
                if (!firstErr) firstErr = "画笔索引超出范围";
                continue;
            }
            var node = tree[idx - 1];
            if (!node || node.set) {
                failed++;
                if (!firstErr) firstErr = "该索引不是单支画笔";
                continue;
            }
            if (exp && String(node.path) !== exp) {
                failed++;
                if (!firstErr) firstErr = "画笔位置已变化，请刷新画笔列表后重试";
                continue;
            }
            valid.push({ i: idx, path: node.path });
        }
        valid.sort(function (x, y) { return y.i - x.i; });
        var deleted = 0;
        for (var k = 0; k < valid.length; k++) {
            try {
                _pslDeleteBrushByIndex(valid[k].i);
                deleted++;
                changed = true;
                _pslBrushCacheInvalidate();
            } catch (eDel) {
                failed++;
                if (!firstErr) firstErr = (eDel && eDel.message) ? eDel.message : String(eDel);
            }
        }
        if (changed) _pslBrushCacheInvalidate();
        if (deleted === 0) return "ERR:" + (firstErr || "没有删除任何画笔");
        return "OK:" + deleted + ":" + failed + ":" + (firstErr || "");
    } catch (e) {
        if (changed) _pslBrushCacheInvalidate();
        return "ERR:删除重复画笔失败：" + (e && e.message ? e.message : e);
    }
}

// 兜底保存对话框：面板侧优先用 CEP 的 showSaveDialogEx，不可用时才调用这里
function PSL_PickBrushExportPath(defaultName) {
    try {
        var name = String(defaultName == null ? "" : defaultName);
        if (!name) name = "画笔分组.abr";
        var f = new File(name);
        f = f.saveDialog("导出画笔分组（.abr）", "ABR:*.abr");
        if (!f) return "CANCEL";
        var p = f.fsName;
        if (!/\.abr$/i.test(p)) p += ".abr";
        return "OK:" + p;
    } catch (e) {
        return "ERR:打开保存对话框失败：" + (e && e.message ? e.message : e);
    }
}

// 选择要导入的 .abr 画笔文件（返回绝对路径）
function PSL_PickBrushImportPath() {
    try {
        var f = File.openDialog("导入画笔（.abr）", "ABR:*.abr");
        if (!f) return "CANCEL";
        var p = f.fsName;
        if (!/\.abr$/i.test(p)) return "ERR:请选择 .abr 画笔文件";
        return "OK:" + p;
    } catch (e) {
        return "ERR:打开文件对话框失败：" + (e && e.message ? e.message : e);
    }
}

// 导入 .abr 画笔文件到 Photoshop 当前画笔预设
// 注意：PS 2025 的 app.open(.abr) 有时会抛出“打开选项不正确”，但画笔实际上已经导入成功，
// 因此以导入前后画笔树数量变化为准，只要新增了画笔/分组就视为成功。
function PSL_ImportBrushAbr(path) {
    var oldDialogs = null;
    try {
        var p = String(path == null ? "" : path);
        if (!p) return "ERR:未选择画笔文件";
        var f = new File(p);
        if (!f.exists) return "ERR:找不到画笔文件：" + p;
        if (!/\.abr$/i.test(f.fsName)) return "ERR:只支持导入 .abr 画笔文件";

        var beforeTree = _pslBrushTree();
        var beforeBrushes = 0, beforeSets = 0;
        for (var i = 0; i < beforeTree.length; i++) {
            if (beforeTree[i].set) beforeSets++;
            else beforeBrushes++;
        }

        var openErr = "";
        oldDialogs = app.displayDialogs;
        try {
            app.displayDialogs = DialogModes.NO;
            app.open(f);
        } catch (eOpen) {
            openErr = (eOpen && eOpen.message) ? eOpen.message : String(eOpen);
        } finally {
            try { app.displayDialogs = oldDialogs; } catch (eReset) {}
        }

        var afterTree = _pslBrushTree(true);
        var afterBrushes = 0, afterSets = 0;
        for (var j = 0; j < afterTree.length; j++) {
            if (afterTree[j].set) afterSets++;
            else afterBrushes++;
        }
        var added = afterBrushes - beforeBrushes;
        var addedSets = afterSets - beforeSets;
        if (added > 0) return "OK:" + added;
        if (addedSets > 0) return "OK:1";
        return "ERR:导入画笔失败" + (openErr ? "：" + openErr : "（文件可能不是有效的 .abr 画笔文件）");
    } catch (e) {
        try { if (oldDialogs !== null) app.displayDialogs = oldDialogs; } catch (e2) {}
        return "ERR:导入画笔失败：" + (e && e.message ? e.message : e);
    }
}

// ------------------------------------------------------------
// 自动更新：落盘更新脚本并静默启动（Win / Mac 双平台）
// 面板按平台生成 ps1（Windows）或 sh（Mac），本函数负责落盘并启动：
//   Windows：ps1（UTF-8 BOM，防中文路径乱码）+ vbs 隐藏窗口启动
//   Mac：sh（ASCII）+ system("nohup … &") 后台启动
// 面板随后轮询 PSL_ReadUpdateResult 获取结果。
// 脚本内容须为 ASCII（面板侧保证）。
// ------------------------------------------------------------
function PSL_ApplyUpdate(scriptText) {
    try {
        var dir = new Folder(_pslTempDir() + "/MuMuHelper_update");
        if (!dir.exists) dir.create();
        // 关键：启动更新前先删掉上一次留下的 result.txt / progress.txt。
        // 否则面板第一次轮询会读到最后一次更新残留的 OK → 立刻显示“更新成功”，
        // 实际新脚本可能还在下载/根本没跑（“假更新、重启还是老版本”的根因）。
        try { var oldRes = new File(dir.fsName + "/result.txt"); if (oldRes.exists) oldRes.remove(); } catch (eRst) {}
        try { var oldPrg = new File(dir.fsName + "/progress.txt"); if (oldPrg.exists) oldPrg.remove(); } catch (ePst) {}
        if (_pslIsMac()) {
            // Mac：写 shell 脚本，nohup 后台静默执行（system 立即返回，不阻塞面板）
            var sh = new File(dir.fsName + "/apply_update.sh");
            sh.encoding = "UTF-8";
            sh.open("w");
            sh.write(scriptText);
            sh.close();
            var safe = String(dir.fsName + "/apply_update.sh").replace(/'/g, "'\\''");
            system("nohup sh '" + safe + "' >/dev/null 2>&1 &");
            return "OK";
        }
        var ps1 = new File(dir.fsName + "/apply_update.ps1");
        ps1.encoding = "UTF-8";
        ps1.open("w");
        ps1.write("\uFEFF" + scriptText);   // BOM：PS 5.1 才能按 UTF-8 读，避免路径中文乱码
        ps1.close();
        var vbs = new File(dir.fsName + "/launch_update.vbs");
        vbs.encoding = "UTF-8";
        vbs.open("w");
        // vbs 全 ASCII；用 FSO 取自身所在目录拼 ps1 路径，不硬编码 TEMP
        // VBScript 中双引号需要成对写两次（""）；旧版写法错误导致运行时「类型不匹配」，
        // vbs.execute() 静默失败、ps1 从未启动，点检查更新永远没反应。
        // 这里用 fromCharCode 拼 CR/LF/引号/反斜杠：老版 ExtendScript 解析字符串转义
        // （尤其反斜杠加字母、回车换行转义）容易出错导致整个脚本无法加载（PS 2020 实测）。
        var _crlf = String.fromCharCode(13, 10);
        var _q = String.fromCharCode(34);
        var _bs = String.fromCharCode(92);
        vbs.write('Set sh = CreateObject("WScript.Shell")' + _crlf +
                  'sh.Run "powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ' + _q + _q + _q + ' & ' +
                  'CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName) & ' +
                  _q + _bs + 'apply_update.ps1' + _q + _q + _q + ', 0, False' + _crlf);
        vbs.close();
        vbs.execute();
        return "OK";
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// 读取更新结果：OK:PENDING（还没完成）/ OK:OK / OK:ERR:<阶段码>
function PSL_ReadUpdateResult() {
    try {
        var f = new File(_pslTempDir() + "/MuMuHelper_update/result.txt");
        if (!f.exists) return "OK:PENDING";
        f.encoding = "UTF-8";
        f.open("r");
        var t = f.read();
        f.close();
        return "OK:" + (t || "").replace(/[\r\n]+$/, "");
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// 读取更新进度（面板轮询进度条）：OK:NONE / OK:STEP:DOWNLOAD <pct> / OK:STEP:EXTRACT / OK:STEP:INSTALL
function PSL_ReadUpdateProgress() {
    try {
        var f = new File(_pslTempDir() + "/MuMuHelper_update/progress.txt");
        if (!f.exists) return "OK:NONE";
        f.encoding = "UTF-8";
        f.open("r");
        var t = f.read();
        f.close();
        return "OK:" + (t || "").replace(/[\r\n]+$/, "");
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// 更新下载目录（面板在进度条下展示，用户可自行找到安装包）
function PSL_GetUpdateDir() {
    try {
        return "OK:" + new Folder(_pslTempDir() + "/MuMuHelper_update").fsName;
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 路径工具
// ------------------------------------------------------------
function _pslNorm(p) {
    if (!p) return "";
    return String(p).replace(/\\/g, "/").replace(/\/+$/, "");
}

// 跨平台临时目录：Mac 上 $.getenv("TEMP") 可能为空（未设置环境变量），回退 Folder.temp
function _pslTempDir() {
    var t = $.getenv("TEMP");
    if (t) return _pslNorm(t);
    try { return _pslNorm(Folder.temp.fsName); } catch (e) { return "/tmp"; }
}

// 平台判断：$.os 在 Mac 返回 "Macintosh"（Apple Silicon 带 -arm 后缀），Windows 返回 "Windows"
function _pslIsMac() {
    return String($.os || "").toLowerCase().indexOf("mac") >= 0;
}

function _pslDefaultDir() {
    return _pslNorm(Folder.myDocuments.fsName) + "/ps-layer-library/assets";
}

// 递归创建目录（Folder.create() 不会自动建父级）
function _pslMkdirs(folder) {
    if (folder.exists) return true;
    var parent = folder.parent;
    if (parent && !parent.exists) {
        if (!_pslMkdirs(parent)) return false;
    }
    return folder.create();
}

// 解析并确保目录存在，返回 Folder 对象；失败返回 null
function _pslDir(dir) {
    var path = _pslNorm(dir);
    if (path === "") path = _pslDefaultDir();
    var f = new Folder(path);
    if (!f.exists && !_pslMkdirs(f)) return null;
    return f;
}

function _pslSafeName(n) {
    if (!n) n = "layer";
    return String(n).replace(/[\\\/:\*\?"<>\|]/g, "_").substring(0, 50);
}

// 分类文件夹名安全化（保留中文，去掉 Windows 非法字符与结尾的点/空格）
function _pslSafeDir(n) {
    var s = String(n === undefined || n === null ? "" : n);
    s = s.replace(/[\\\/:\*\?"<>\|]/g, "_");
    s = s.replace(/^\s+/, "").replace(/\s+$/, "");
    s = s.replace(/[\.\s]+$/, "");
    if (s === "") s = "未命名";
    return s.substring(0, 60);
}

// 生成不重名的目标文件
function _pslUniqueFile(folder, base, ext) {
    var stamp = new Date().getTime();
    var f = new File(folder.fsName + "/" + base + "_" + stamp + ext);
    var n = 1;
    while (f.exists) {
        f = new File(folder.fsName + "/" + base + "_" + stamp + "_" + n + ext);
        n++;
    }
    return f;
}

// 保存素材时 PSD（X_<ts>.psd）与缩略图（X_t_<ts>.png）必须共用同一个时间戳：
// 旧写法各调一次 _pslUniqueFile，跨毫秒时 PSD 与 PNG 时间戳差 1~2ms，
// 扫描按精确时间戳找不到就会错配成同前缀别的素材的缩略图。
function _pslUniquePair(folder, base) {
    var stamp = new Date().getTime();
    var psd = new File(folder.fsName + "/" + base + "_" + stamp + ".psd");
    var png = new File(folder.fsName + "/" + base + "_t_" + stamp + ".png");
    while (psd.exists || png.exists) {
        stamp++;
        psd = new File(folder.fsName + "/" + base + "_" + stamp + ".psd");
        png = new File(folder.fsName + "/" + base + "_t_" + stamp + ".png");
    }
    return { psd: psd, png: png };
}

// ------------------------------------------------------------
// 图层类型判定
// 注意：ExtendScript 的 LayerKind 里没有 ADJUSTMENT 这个统一值，
// 调整层是 LEVELS / CURVES / HUESATURATION 等十几个独立枚举，
// 这里逐个安全比对（某些枚举在低版本可能不存在，故 try 包裹）。
// ------------------------------------------------------------
function _pslIsKind(layer, name) {
    try {
        var k = LayerKind[name];
        if (k === undefined || k === null) return false;
        return layer.kind === k;
    } catch (e) { return false; }
}

function _pslLayerKind(layer) {
    try {
        if (layer.typename === "LayerSet") return "group";
    } catch (eG) {}

    if (_pslIsKind(layer, "TEXT")) return "text";
    if (_pslIsKind(layer, "SMARTOBJECT")) return "smart";

    // 形状 / 填充层
    var fills = ["SOLIDFILL", "GRADIENTFILL", "PATTERNFILL"];
    for (var i = 0; i < fills.length; i++) {
        if (_pslIsKind(layer, fills[i])) return "shape";
    }

    // 调整层的全部枚举
    var adj = [
        "LEVELS", "CURVES", "COLORBALANCE", "BRIGHTNESSCONTRAST",
        "HUESATURATION", "SELECTIVECOLOR", "CHANNELMIXER", "GRADIENTMAP",
        "INVERSION", "THRESHOLD", "POSTERIZE", "PHOTOFILTER",
        "EXPOSURE", "BLACKANDWHITE", "VIBRANCE", "COLORLOOKUP"
    ];
    for (var j = 0; j < adj.length; j++) {
        if (_pslIsKind(layer, adj[j])) return "adjustment";
    }

    return "pixel";
}

// ------------------------------------------------------------
// 返回默认素材目录（面板首次启动时用来初始化设置）
// ------------------------------------------------------------
function PSL_DefaultFolder() {
    return "OK:" + _pslDefaultDir();
}

// ------------------------------------------------------------
// 确保目录存在（设置里保存路径时调用，用于校验路径可写）
// ------------------------------------------------------------
function PSL_EnsureFolder(dir) {
    try {
        var f = _pslDir(dir);
        if (!f) return "ERR:无法创建该目录（路径非法或没有写入权限）";
        // 试写一个探针文件，确认真的可写
        var probe = new File(f.fsName + "/.psl_write_test");
        if (!probe.open("w")) return "ERR:该目录不可写入（请换一个位置或以管理员运行 PS）";
        probe.write("ok");
        probe.close();
        probe.remove();
        return "OK:" + _pslNorm(f.fsName);
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 弹出系统目录选择框
// ------------------------------------------------------------
function PSL_PickFolder(initial) {
    try {
        var start = null;
        var p = _pslNorm(initial);
        if (p !== "") {
            var f = new Folder(p);
            if (f.exists) start = f;
        }
        var picked = start ? start.selectDlg("选择 MuMu助手 素材保存位置")
                           : Folder.selectDialog("选择 MuMu助手 素材保存位置");
        if (!picked) return "ERR:CANCEL";
        return "OK:" + _pslNorm(picked.fsName);
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 原生文本输入框（输入法兜底）
// 面板是 Chrome 内核，偶尔丢失系统输入法（英文能打、中文不出字），
// 这里用 ExtendScript 的 prompt()，它弹的是 PS 原生对话框，
// 走的是 Windows 自己的输入法通道，一定能打中文。
// 取消返回 "OK:"（空串），前端按"未输入"处理。
// ------------------------------------------------------------
function PSL_Prompt(title, def) {
    try {
        var r = prompt(String(title || "输入"), String(def == null ? "" : def));
        // ⚠ 取消与"确定但没输入"必须区分开：取消返回 "CANCEL"，
        //   前端据此判断"用户放弃本次操作"（例如取消就不入库）
        if (r === null || r === undefined) return "CANCEL";
        return "OK:" + String(r);
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 在资源管理器 / 访达中打开素材目录
// ------------------------------------------------------------
function PSL_OpenFolder(dir) {
    try {
        var f = _pslDir(dir);
        if (!f) return "ERR:目录不存在";
        f.execute();
        return "OK:" + _pslNorm(f.fsName);
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ============================================================
//  分类 ↔ 资源管理器文件夹 一一对应
//  每个分类对应素材根目录下的一个同名子文件夹
// ============================================================

// 新建分类文件夹；已存在则直接复用。返回实际文件夹名
function PSL_MakeCatDir(root, name) {
    try {
        var r = _pslDir(root);
        if (!r) return "ERR:素材根目录不可用，请先在设置里检查保存位置";
        var dn = _pslSafeDir(name);
        var f = new Folder(r.fsName + "/" + dn);
        if (!f.exists && !_pslMkdirs(f)) {
            return "ERR:无法创建分类文件夹「" + dn + "」（没有写入权限？）";
        }
        return "OK:" + dn;
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// 重命名分类文件夹，返回新的文件夹名
function PSL_RenameCatDir(root, oldName, newName) {
    try {
        var r = _pslDir(root);
        if (!r) return "ERR:素材根目录不可用";
        var od = _pslSafeDir(oldName);
        var nd = _pslSafeDir(newName);
        if (od === nd) return "OK:" + nd;

        var src = new Folder(r.fsName + "/" + od);
        var dst = new Folder(r.fsName + "/" + nd);
        if (dst.exists) return "ERR:磁盘上已存在同名文件夹「" + nd + "」，请换个名字";

        if (!src.exists) {
            // 原文件夹丢了（被手动删过），直接建新的
            if (!_pslMkdirs(dst)) return "ERR:无法创建分类文件夹「" + nd + "」";
            return "OK:" + nd;
        }
        if (!src.rename(nd)) {
            return "ERR:重命名文件夹失败（文件夹可能正被资源管理器占用，关掉窗口再试）";
        }
        return "OK:" + nd;
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// 删除分类文件夹；里面还有文件时拒绝删除，返回 ERR:BUSY:<数量>
function PSL_RemoveCatDir(root, name) {
    try {
        var r = _pslDir(root);
        if (!r) return "ERR:素材根目录不可用";
        var dn = _pslSafeDir(name);
        var f = new Folder(r.fsName + "/" + dn);
        if (!f.exists) return "OK:GONE";

        var kids = f.getFiles();
        var n = 0;
        for (var i = 0; i < kids.length; i++) {
            var nm = kids[i].name;
            try { nm = decodeURI(nm); } catch (eD) {}
            if (nm === "." || nm === "..") continue;
            if (nm.charAt(0) === ".") continue;   // 忽略隐藏的探针文件
            n++;
        }
        if (n > 0) return "ERR:BUSY:" + n;

        if (!f.remove()) {
            return "ERR:删除文件夹失败（可能正被资源管理器打开，关掉窗口再试）";
        }
        return "OK:REMOVED";
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// 把本地分类文件夹整体移入回收站（远程同步删除对齐用：远程已改名/删除的分类本地不再保留）
// 移动而非物理删除，素材可从回收站找回；回收站已有同名文件夹时加时间戳后缀避免覆盖
function PSL_TrashCatDir(root, name) {
    try {
        var r = _pslDir(root);
        if (!r) return "ERR:素材根目录不可用";
        var dn = _pslSafeDir(name);
        var f = new Folder(r.fsName + "/" + dn);
        if (!f.exists) return "OK:GONE";
        var trash = new Folder(r.fsName + "/" + _PSL_TRASH);
        if (!trash.exists && !_pslMkdirs(trash)) return "ERR:无法创建回收站文件夹";
        var target = new Folder(trash.fsName + "/" + dn);
        if (target.exists) target = new Folder(trash.fsName + "/" + dn + "_" + (new Date()).getTime());
        if (!f.move(target)) return "ERR:移动失败（文件可能被占用）";
        return "OK:1";
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// 列出素材根目录下的所有子文件夹，用 | 分隔（面板据此把磁盘上手动建的文件夹同步成分类）
// 回收站是保留文件夹，必须排除，否则会被当成一个普通分类同步进面板
function PSL_ListCatDirs(root) {
    try {
        var r = _pslDir(root);
        if (!r) return "ERR:素材根目录不可用";
        var kids = r.getFiles();
        var out = [];
        for (var i = 0; i < kids.length; i++) {
            if (!(kids[i] instanceof Folder)) continue;
            var nm = kids[i].name;
            try { nm = decodeURI(nm); } catch (eD) {}
            if (nm.charAt(0) === ".") continue;
            if (nm === _PSL_TRASH) continue;      // 跳过回收站
            out.push(nm);
        }
        return "OK:" + out.join("|");
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ============================================================
//  回收站
//  删除素材 = 把 psd/png 搬进 <素材根目录>/_回收站（走 PSL_MoveAsset）
//  还原     = 再搬回目标分类文件夹（同样走 PSL_MoveAsset）
//  这里只提供「一键清空」：物理删除回收站里的全部文件
// ============================================================

// 确保回收站文件夹存在，返回其完整路径
function PSL_TrashFolder(root) {
    try {
        var r = _pslDir(root);
        if (!r) return "ERR:素材根目录不可用，请先在设置里检查保存位置";
        var f = new Folder(r.fsName + "/" + _PSL_TRASH);
        if (!f.exists && !_pslMkdirs(f)) {
            return "ERR:无法创建回收站文件夹（没有写入权限？）";
        }
        return "OK:" + _pslNorm(f.fsName);
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// 清空回收站：删掉里面所有文件（含子文件夹），返回删除的文件数
function PSL_EmptyTrash(root) {
    try {
        var r = _pslDir(root);
        if (!r) return "ERR:素材根目录不可用";
        var f = new Folder(r.fsName + "/" + _PSL_TRASH);
        if (!f.exists) return "OK:0";
        var n = _pslPurgeInside(f);
        return "OK:" + n;
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// 递归删除文件夹内的全部内容（保留文件夹本身），返回删除的文件数
function _pslPurgeInside(folder) {
    var n = 0;
    var kids = folder.getFiles();
    for (var i = 0; i < kids.length; i++) {
        var k = kids[i];
        var nm = k.name;
        try { nm = decodeURI(nm); } catch (eD) {}
        if (nm === "." || nm === "..") continue;
        try {
            if (k instanceof Folder) {
                n += _pslPurgeInside(k);
                k.remove();
            } else {
                if (k.remove()) n++;
            }
        } catch (eR) { /* 单个删不掉就跳过，不中断整体清空 */ }
    }
    return n;
}

// ------------------------------------------------------------
// 批量检查素材文件是否还存在（用户可能在资源管理器里手动删了）
// spec: "id1::path1|id2::path2|..."（path 用 / 或 \ 均可；id 不含 | 与 ::）
// 返回 "OK:1|0|1|..."，顺序与入参一一对应，1=存在 0=已删除
// 一次性批量检查，避免每个素材各发一次 CEP 调用导致卡顿
// ------------------------------------------------------------
function PSL_CheckFiles(spec) {
    try {
        var segs = String(spec || "").split("|");
        var out = [];
        for (var i = 0; i < segs.length; i++) {
            var seg = segs[i];
            if (!seg) { out.push("0"); continue; }
            var idx = seg.indexOf("::");
            if (idx < 0) { out.push("0"); continue; }
            var p = seg.substring(idx + 2);
            if (!p) { out.push("0"); continue; }
            var f = new File(_pslNorm(p));
            out.push((f && f.exists) ? "1" : "0");
        }
        return "OK:" + out.join("|");
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 写入/更新单个素材的 meta.json
// meta: { kind, name, createdAt, star } — 角标 + 显示名 + 创建时间 + 是否置顶加星
// 跟 PSD 同目录同名（base.meta.json），拷贝素材库到任何电脑角标都跟着走
// star 传 1/0 写 "star" 字段；不传则省略（兼容旧数据）
// ------------------------------------------------------------
function _pslWriteMeta(psdPath, kind, name, createdAt, star) {
    try {
        var p = _pslNorm(psdPath);
        var dot = p.lastIndexOf(".");
        if (dot < 0) return;
        var base = p.substring(0, dot);
        var metaPath = base + ".meta.json";
        var f = new File(metaPath);
        f.encoding = "UTF-8";
        f.open("w");
        var k = (kind === undefined || kind === null) ? "" : String(kind).replace(/["\\]/g, "");
        var n = (name === undefined || name === null) ? "" : String(name).replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
        var ts = (createdAt === undefined || createdAt === null) ? new Date().getTime() : Number(createdAt);
        var starJson = "";
        if (star !== undefined && star !== null) starJson = ",\"star\":" + (star ? 1 : 0);
        f.write('{"kind":"' + k + '","name":"' + n + '","createdAt":' + ts + starJson + "}");
        f.close();
    } catch (e) { /* meta 写失败不影响主流程 */ }
}

// ------------------------------------------------------------
// 置顶加星/取消置顶：读旧 meta 的 kind/name/createdAt，只改 star 字段写回
// star: 1 = 置顶（星星点亮），0 = 取消置顶
// ------------------------------------------------------------
function PSL_SetStarred(psdPath, star) {
    try {
        var p = _pslNorm(psdPath);
        var dot = p.lastIndexOf(".");
        if (dot < 0) return "ERR:路径无效";
        var base = p.substring(0, dot);
        var metaPath = base + ".meta.json";
        var kind = "", name = "", createdAt = "";
        var f = new File(metaPath);
        if (f.exists) {
            try {
                f.encoding = "UTF-8";
                f.open("r");
                var raw = f.read();
                f.close();
                try {
                    var meta = eval("(" + raw + ")");
                    if (meta && meta.kind !== undefined) kind = String(meta.kind);
                    if (meta && meta.name !== undefined) name = String(meta.name);
                    if (meta && meta.createdAt !== undefined) createdAt = String(meta.createdAt);
                } catch (eEval) {}
            } catch (eMeta) {}
        }
        _pslWriteMeta(p, kind, name, createdAt, (star === "1" || star === 1) ? 1 : 0);
        return "OK:1";
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 磁盘索引缓存：读取素材根目录下的 .mu_index.json
// 返回 "OK:" + 索引 JSON 全文；文件不存在/不可用返回 "ERR:NOINDEX"
// 索引只是加速缓存：打开面板/切库时先用它秒渲染，后台增量扫描负责校正磁盘真相
// ------------------------------------------------------------
function PSL_ReadIndex(root) {
    try {
        var r = _pslDir(root);
        if (!r) return "ERR:素材根目录不可用";
        var f = new File(r.fsName + "/" + _PSL_INDEX_NAME);
        if (!f.exists) return "ERR:NOINDEX";
        f.encoding = "UTF-8";
        f.open("r");
        var raw = f.read();
        f.close();
        if (!raw) return "ERR:NOINDEX";
        return "OK:" + raw;
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 磁盘索引缓存：把面板维护的索引 JSON 写入素材根目录 .mu_index.json
// 所有素材增删改（保存/删除/还原/移分类/重命名/导入/清空回收站）后由面板节流调用
// ------------------------------------------------------------
function PSL_WriteIndex(root, json) {
    try {
        var r = _pslDir(root);
        if (!r) return "ERR:素材根目录不可用";
        var f = new File(r.fsName + "/" + _PSL_INDEX_NAME);
        f.encoding = "UTF-8";
        f.open("w");
        f.write(String(json === undefined || json === null ? "" : json));
        f.close();
        return "OK:1";
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 远程素材库同步（SMB / UNC 共享）
// 单向同步：远程 → 本地。远程素材不存在 → 复制；远程修改时间更新 → 覆盖
// 每个素材连带复制配套缩略图（_t 前缀配对）与 meta.json
// 返回 "OK:added=N,updated=N,failed=N"
// ------------------------------------------------------------
// ⚠ 同步复制用 _pslCopyFile（手动逐块读写）而非 File.copy：
//   ExtendScript 的 File.copy 是异步的，函数返回时复制可能还在后台进行，
//   紧接着的增量扫描会扫不到刚复制的文件 → 素材不进面板（磁盘有、面板无）
function _pslCopyFile(srcFs, dstFs) {
    try {
        var src = new File(srcFs);
        if (!src.exists) return false;
        if (!src.open("r")) return false;
        src.encoding = "BINARY";
        var dst = new File(dstFs);
        if (!dst.open("w")) { src.close(); return false; }
        dst.encoding = "BINARY";
        var chunk = 8388608;
        while (!src.eof) {
            var s = src.read(chunk);
            if (!s || s.length === 0) break;
            dst.write(s);
        }
        dst.close();
        src.close();
        return true;
    } catch (e) {
        return false;
    }
}

function _pslSyncRemoteThumbFile(remoteCatFs, localCatFs, thumbName) {
    var th = new File(remoteCatFs + "/" + thumbName);
    if (!th.exists) return false;
    var thd = new File(localCatFs + "/" + th.name);
    if (!thd.exists) {
        var lc = new Folder(localCatFs);
        if (!lc.exists && !_pslMkdirs(lc)) return false;
        return _pslCopyFile(th.fsName, thd.fsName);
    }
    try {
        if (th.length < thd.length) return _pslCopyFile(th.fsName, thd.fsName);
    } catch (e) {}
    return false;
}

// 远程同步的缩略图覆盖规则：远程缩略图比本地小才覆盖（本地保留较小者）。
// 目的：远程小图（已压缩 120px）覆盖本地大图；本地已压缩的小图不被远程旧大图覆盖回去。
// 只处理 psd 配套缩略图；图片素材原图是素材本体，不参与。
function _pslSyncRemoteThumb(remoteCatFs, localCatFs, base0) {
    var th = _pslFindThumb(remoteCatFs, base0);
    if (!th) return false;
    return _pslSyncRemoteThumbFile(remoteCatFs, localCatFs, th.name);
}

// 同步进度落盘（SMB 同步是单次桥接调用，面板侧用轮询读这个文件显示进度条）
function _pslWriteSyncProg(text) {
    try {
        var f = new File(_pslTempDir() + "/mumu_sync_progress.txt");
        f.encoding = "UTF-8";
        f.open("w");
        f.writeln(text);
        f.close();
    } catch (e) {}
}

// 读取同步进度（面板轮询）：OK:NONE / OK:STEP:SCAN / OK:STEP:COPY|curCat|totalCats|分类名 / OK:STEP:DONE
function PSL_ReadSyncProgress() {
    try {
        var f = new File(_pslTempDir() + "/mumu_sync_progress.txt");
        if (!f.exists) return "OK:NONE";
        f.encoding = "UTF-8";
        f.open("r");
        var t = f.read();
        f.close();
        return "OK:" + (t || "").replace(/[\r\n]+$/, "");
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 相对路径 key：取路径最后两段（分类目录/文件名），跨机器/跨平台一致，
// 用于远程同步索引对比（Windows D:\库\分类\a.psd 与 Mac /库/分类/a.psd 提取结果相同）
// ------------------------------------------------------------
function _pslRelKey(p) {
    var s = String(p || "").replace(/\\/g, "/");
    var parts = s.split("/");
    while (parts.length && !parts[parts.length - 1]) parts.pop();
    if (parts.length < 2) return "";
    return (parts[parts.length - 2] + "/" + parts[parts.length - 1]).toLowerCase();
}

function PSL_SyncRemoteSmb(remoteRoot, localRoot) {
    try {
        var rr = _pslNorm(remoteRoot);
        var rem = new Folder(rr);
        if (!rem.exists) return "ERR:无法访问远程路径（网络不可达、共享未连接或没有访问权限）";
        var loc = _pslDir(localRoot);
        if (!loc) return "ERR:本地素材根目录不可用";
        // 提速：先读远程/本地 .mu_index.json 做指纹对比，只复制差异文件（避免全量遍历远程 stat）。
        // 任意一侧索引缺失/损坏 → 回退全量遍历（老库兼容）。diffMap: relKey -> 1（需要复制）
        var diffMap = null;
        try {
            var rf = new File(rem.fsName + "/" + _PSL_INDEX_NAME);
            var lf = new File(loc.fsName + "/" + _PSL_INDEX_NAME);
            if (rf.exists && lf.exists) {
                rf.encoding = "UTF-8"; rf.open("r"); var rraw = rf.read(); rf.close();
                lf.encoding = "UTF-8"; lf.open("r"); var lraw = lf.read(); lf.close();
                if (rraw && lraw) {
                    var ridx = eval("(" + rraw + ")");
                    var lidx = eval("(" + lraw + ")");
                    if (ridx && lidx && ridx.items && lidx.items) {
                        var lmap = {};
                        for (var li = 0; li < lidx.items.length; li++) {
                            var le = lidx.items[li];
                            if (!le || !le.file) continue;
                            var lk = _pslRelKey(le.file);
                            if (lk) lmap[lk] = le;
                        }
                        diffMap = {};
                        for (var ri = 0; ri < ridx.items.length; ri++) {
                            var re = ridx.items[ri];
                            if (!re || !re.file) continue;
                            var rk = _pslRelKey(re.file);
                            if (!rk) continue;
                            var le2 = lmap[rk];
                            if (!le2) { diffMap[rk] = 1; continue; }   // 本地索引没有 → 新增
                            var same = false;
                            if (re.fp && le2.fp) same = (String(re.fp) === String(le2.fp));  // 指纹相同 → 跳过
                            else same = (Number(re.size || 0) === Number(le2.size || 0));     // 旧索引回退大小对比
                            if (!same) diffMap[rk] = 1;               // 指纹/大小不同 → 更新
                        }
                    }
                }
            }
        } catch (eDiff) { diffMap = null; }
        var cats = rem.getFiles();
        // 先统计有效分类文件夹数（进度条按分类粒度显示），同时收集远程分类清单
        // （面板据此做删除对齐：远程已改名/删除的分类 → 本地对应文件夹移入回收站）
        var totalCats = 0;
        var remoteCatNames = [];
        for (var t = 0; t < cats.length; t++) {
            var ct = cats[t];
            if (!(ct instanceof Folder)) continue;
            var ctn = ct.name;
            try { ctn = decodeURI(ctn); } catch (eDT) {}
            if (ctn.charAt(0) === ".") continue;
            if (ctn === _PSL_TRASH) continue;
            totalCats++;
            remoteCatNames.push(ctn);
        }
        var added = 0, updated = 0, failed = 0, curCat = 0;
        var changedLines = [];   // 实际复制的素材行（面板据此增量更新，免全量重建）
        _pslWriteSyncProg("STEP:SCAN");
        for (var i = 0; i < cats.length; i++) {
            var c = cats[i];
            if (!(c instanceof Folder)) continue;
            var cname = c.name;
            try { cname = decodeURI(cname); } catch (eD) {}
            if (cname.charAt(0) === ".") continue;
            if (cname === _PSL_TRASH) continue;
            curCat++;
            _pslWriteSyncProg("STEP:COPY|" + curCat + "|" + totalCats + "|" + cname);
            var localCat = new Folder(loc.fsName + "/" + cname);   // 用解码后的分类名，与面板/diffMap 保持一致
            var files = c.getFiles();
            // 每个分类只建一次配对索引（32.3.19）：旧版对每个 png 调 _pslIsThumbOfPsd、
            // 对每个 psd 调 _pslFindThumb，各自在远程 SMB 目录里再 getFiles() 一遍 → O(N²) 次网络请求，
            // 这是「每次同步等很久、卡死」的头号元凶
            var pairIdx = _pslBuildPairIdx(files);
            for (var j = 0; j < files.length; j++) {
                var f = files[j];
                if (f instanceof Folder) continue;
                var nm = f.name;
                try { nm = decodeURI(nm); } catch (eD2) {}
                var low = nm.toLowerCase();
                if (!_pslIsAssetName(low)) continue;
                if (_pslIsThumbOfPsdIdx(pairIdx, nm)) continue;   // psd 配套缩略图不是素材
                var dot0 = nm.lastIndexOf(".");
                var base0 = dot0 > 0 ? nm.substring(0, dot0) : nm;
                // 索引对比快路径：本地已有相同指纹 → 跳过（不再 stat 远程文件）
                if (diffMap) {
                    var rk2 = (cname + "/" + nm).toLowerCase();
                    if (!diffMap[rk2]) continue;
                }
                if (!localCat.exists && !_pslMkdirs(localCat)) { failed++; continue; }
                var dst = new File(localCat.fsName + "/" + f.name);
                var isNew = !dst.exists;
                var needCopy = false;
                if (!dst.exists) {
                    needCopy = true;
                } else {
                    // 远程修改时间比本地新才覆盖
                    try { needCopy = (f.modified.getTime() > dst.modified.getTime()); } catch (eT) { needCopy = true; }
                }
                if (!needCopy) continue;
                var ok = _pslCopyFile(f.fsName, dst.fsName);
                if (!ok) { failed++; continue; }
                // 配套缩略图：只对真正要更新的素材处理（远程更小才覆盖，保留较小预览图）
                try {
                    var thName = _pslFindThumbIdx(pairIdx, base0);
                    if (thName) _pslSyncRemoteThumbFile(c.fsName, localCat.fsName, thName);
                } catch (eT0) {}
                // 配套 meta.json
                var mf = new File(c.fsName + "/" + base0 + ".meta.json");
                if (mf.exists) {
                    try {
                        var md = new File(localCat.fsName + "/" + base0 + ".meta.json");
                        _pslCopyFile(mf.fsName, md.fsName);
                    } catch (eT3) {}
                }
                if (isNew) added++; else updated++;
                // 构造增量条目行（与扫描行同格式）：面板直接解析入列，无需全量重建
                var meta2 = _pslReadMeta(localCat.fsName, base0);
                var thumbN = "";
                var tf = _pslFindThumb(localCat.fsName, base0);
                if (tf) thumbN = _pslNorm(tf.fsName);
                changedLines.push(cname + ":::" + _pslNorm(dst.fsName) + ":::" + thumbN + ":::" +
                                 meta2.kind + ":::" + meta2.name + ":::" + meta2.createdAt + ":::" +
                                 (dst.length || 0) + ":::" + _pslFp(dst) + ":::" + meta2.star);
            }
        }
        _pslWriteSyncProg("STEP:DONE");
        return "OK:added=" + added + ",updated=" + updated + ",failed=" + failed +
               (remoteCatNames.length ? "\nCATS:" + remoteCatNames.join("\u0001") : "") +
               (changedLines.length ? "\n" + changedLines.join("\n") : "");
    } catch (e) {
        try { _pslWriteSyncProg("STEP:DONE"); } catch (eW) {}
        return "ERR:" + e.message;
    }
}


// ------------------------------------------------------------
// 公开写入单个素材的 meta.json（素材重命名/远程同步收尾时调用）
// ------------------------------------------------------------
function PSL_WriteMeta(psdPath, kind, name, createdAt, star) {
    try {
        _pslWriteMeta(psdPath, kind, name, createdAt, star);
        return "OK:1";
    } catch (e) {
        return "ERR:" + e.message;
    }
}


// ------------------------------------------------------------
// 扫描素材根目录（除 _回收站），列出所有「psd + 同名 _t.png + 可选 meta.json」的有效素材
// 返回 "OK:" + 每行 "分类名:::psd绝对路径:::png绝对路径:::kind:::name:::createdAt"
// kind/name/createdAt 从同名 .meta.json 读；缺失则为空，调用方按需兜底
// 这是「磁盘即真相」架构的核心：面板每次启动都从这里拿全部素材
// ------------------------------------------------------------
// ------------------------------------------------------------
// 扫描辅助：把 main.js 传过来的 lastIndex 字符串解析为 { path: fp }
// fp = mtime + ":" + size，构成唯一指纹
// 格式：path\tfp\npath2\tfp2\n...
// ------------------------------------------------------------
function _pslParseIndex(str) {
    var idx = {};
    if (!str) return idx;
    var lines = String(str).split("\n");
    for (var i = 0; i < lines.length; i++) {
        var ln = lines[i];
        if (!ln) continue;
        var tab = ln.indexOf("\t");
        if (tab < 0) continue;
        var p = ln.substring(0, tab);
        var fp = ln.substring(tab + 1);
        if (p) idx[p] = fp;
    }
    return idx;
}

function _pslFp(f) {
    try {
        var t = f.modified.getTime();
        return t + ":" + (f.length || 0);
    } catch (e) { return "0:0"; }
}

// 判断 png 是否是某个 psd 的配套缩略图。磁盘上的真实命名规律：
//   规则 A（D:\\素材 老命名）：psd = X.psd       ↔ 缩略图 = X_t.png
//   规则 B（新保存命名）：    psd = X_<时间戳>.psd ↔ 缩略图 = X_t_<时间戳>.png
//     ⚠ 规则 B 里 _t 在时间戳前面，且两个时间戳可能差 1~2 毫秒，
//       所以不能拿 png 名去精确拼 psd 名，只能按前缀 X_ + 纯数字 去配对
function _pslIsThumbOfPsd(folderFs, pngName) {
    var lowP = pngName.toLowerCase();
    if (lowP.lastIndexOf(".png") !== lowP.length - 4) return false;
    var stem = pngName.substring(0, pngName.length - 4);   // 去掉 .png
    // 规则 A：X_t.png → 存在 X.psd 即配套
    if (/_t$/.test(stem)) {
        var pA = new File(folderFs + "/" + stem.substring(0, stem.length - 2) + ".psd");
        if (pA.exists) return true;
    }
    // 规则 B：X_t_<数字>.png → 存在 X_<数字>.psd 即配套（时间戳不要求相等）
    var mB = /^(.+)_t_(\d+)$/.exec(stem);
    if (mB) {
        var pre = mB[1] + "_";
        var fold = new Folder(folderFs);
        if (fold.exists) {
            var fs = fold.getFiles();
            for (var k = 0; k < fs.length; k++) {
                var pf = fs[k];
                if (pf instanceof Folder) continue;
                var pn = pf.name;
                try { pn = decodeURI(pn); } catch (eDP) {}
                var plow = pn.toLowerCase();
                if (plow.lastIndexOf(".psd") !== plow.length - 4) continue;
                if (pn.length > pre.length + 4 &&
                    pn.substring(0, pre.length) === pre &&
                    /^\d+$/.test(pn.substring(pre.length, pn.length - 4))) {
                    return true;
                }
            }
        }
    }
    return false;
}

// 给 psd 素材找配套预览缩略图（与 _pslIsThumbOfPsd 配对规则一致）：
//   规则 A：base_t.png ；规则 B：psd = X_<ts>.psd → 找 X_t_<ts>.png
// 历史 PSD/PNG 时间戳可能差 1~2ms：只接受容差内最近的一张，绝不退回“同前缀任意一张”
// 都没有返回 null（psd 照常入库，面板用占位图/自动补图）
var _PSL_THUMB_PAIR_TOLERANCE_MS = 1000;
function _pslFindThumb(folderFs, base) {
    // 规则 A：base_t.png
    var t1 = new File(folderFs + "/" + base + "_t.png");
    if (t1.exists) return t1;
    // 规则 B：base = X_<ts>，缩略图 = X_t_<数字>.png
    var m = /^(.+)_(\d+)$/.exec(base);
    if (!m) return null;
    var pre = m[1] + "_t_";
    var targetTs = Number(m[2]);
    var fold = new Folder(folderFs);
    if (!fold.exists) return null;
    var fs = fold.getFiles();
    var best = null, bestDiff = -1;
    for (var k = 0; k < fs.length; k++) {
        var tf = fs[k];
        if (tf instanceof Folder) continue;
        var tn = tf.name;
        try { tn = decodeURI(tn); } catch (eDT) {}
        if (tn.length > pre.length + 4 &&
            tn.substring(0, pre.length) === pre &&
            tn.toLowerCase().lastIndexOf(".png") === tn.length - 4 &&
            /^\d+$/.test(tn.substring(pre.length, tn.length - 4))) {
            var tsTxt = tn.substring(pre.length, tn.length - 4);
            if (tsTxt === m[2]) return tf;   // 时间戳一致：最准
            var diff = Math.abs(Number(tsTxt) - targetTs);
            if (diff <= _PSL_THUMB_PAIR_TOLERANCE_MS && (best === null || diff < bestDiff)) {
                best = tf;
                bestDiff = diff;
            }
        }
    }
    return best;
}

// ------------------------------------------------------------
// 目录配对索引（32.3.0 性能修复）
// 旧实现的问题：_pslIsThumbOfPsd 的规则 B 会对**每一个 png** 调一次
// Folder.getFiles() 做全目录枚举，_pslFindThumb 对每个 psd 又枚举一次，
// 一个 320 文件的分类 = 数十万次目录项访问，扫描直接卡死。
// 现在每个目录只枚举一次，建好索引后所有配对都是 O(1) 查表。
// ------------------------------------------------------------
function _pslBuildPairIdx(files) {
    var idx = { psdStems: {}, psdPrefix: {}, thumbPrefix: {}, nameSet: {} };
    for (var i = 0; i < files.length; i++) {
        var f = files[i];
        if (f instanceof Folder) continue;
        var nm = f.name;
        try { nm = decodeURI(nm); } catch (eBI) {}
        var low = nm.toLowerCase();
        idx.nameSet[low] = 1;
        if (low.lastIndexOf(".psd") === low.length - 4) {
            var stem = nm.substring(0, nm.length - 4);
            idx.psdStems[stem.toLowerCase()] = 1;
            var m = /^(.+)_(\d+)$/.exec(stem);
            if (m) {
                var k = m[1].toLowerCase();
                if (!idx.psdPrefix[k]) idx.psdPrefix[k] = {};
                idx.psdPrefix[k][m[2]] = 1;
            }
        } else if (low.lastIndexOf(".png") === low.length - 4) {
            var mp = /^(.+)_t_(\d+)$/.exec(nm.substring(0, nm.length - 4));
            if (mp) {
                var kp = (mp[1] + "_t_").toLowerCase();
                if (!idx.thumbPrefix[kp]) idx.thumbPrefix[kp] = {};
                idx.thumbPrefix[kp][mp[2]] = nm;
            }
        }
    }
    return idx;
}

function _pslHasKey(o) {
    for (var k in o) { if (o.hasOwnProperty(k)) return true; }
    return false;
}

// 判断 png 是否是某个 psd 的配套缩略图（规则 A / 规则 B，用索引查表）
function _pslIsThumbOfPsdIdx(idx, pngName) {
    if (!idx) return false;
    var low = pngName.toLowerCase();
    if (low.lastIndexOf(".png") !== low.length - 4) return false;
    var stem = pngName.substring(0, pngName.length - 4);
    if (/_t$/.test(stem)) {
        return !!idx.psdStems[stem.substring(0, stem.length - 2).toLowerCase()];
    }
    var m = /^(.+)_t_(\d+)$/.exec(stem);
    if (m) return _pslHasKey(idx.psdPrefix[m[1].toLowerCase()] || {});
    return false;
}

// 给 psd 找配套缩略图，返回文件名（不带路径，找不到返回 ""）
function _pslFindThumbIdx(idx, base) {
    if (!idx) return "";
    var a = (base + "_t.png").toLowerCase();
    if (idx.nameSet[a]) return base + "_t.png";
    var m = /^(.+)_(\d+)$/.exec(base);
    if (!m) return "";
    var map = idx.thumbPrefix[(m[1] + "_t_").toLowerCase()];
    if (!map) return "";
    if (map[m[2]]) return map[m[2]];          // 时间戳一致：最准
    var targetTs = Number(m[2]);
    var best = "", bestDiff = -1;
    for (var k in map) {
        if (!map.hasOwnProperty(k)) continue;
        var diff = Math.abs(Number(k) - targetTs);
        if (diff <= _PSL_THUMB_PAIR_TOLERANCE_MS && (best === "" || diff < bestDiff)) {
            best = map[k];
            bestDiff = diff;
        }
    }
    return best;
}

// 判断文件名是否是可入库的素材（psd 或常见图片格式）
// ⚠ 不能只扫 psd：用户换到其它素材库后，png/jpg 等图片素材也必须能显示
function _pslIsAssetName(low) {
    // 隐藏文件与 Mac AppleDouble（._xxx，随文件复制到共享盘时生成）不是素材
    if (low.charAt(0) === ".") return false;
    if (low.lastIndexOf(".psd") === low.length - 4) return true;
    // 图片格式须与 PSL_ImportFile 支持的保持一致
    var exts = [".png", ".jpg", ".jpeg", ".gif", ".bmp", ".tif", ".tiff", ".webp"];
    for (var i = 0; i < exts.length; i++) {
        if (low.lastIndexOf(exts[i]) === low.length - exts[i].length) return true;
    }
    return false;
}

// 判断路径是否位于回收站文件夹内
// 传了 rootPath 时锚定根目录（root/_回收站/...），避免用户素材根目录本身
// 就含"_回收站"字样时误判
function _pslInTrash(p, rootPath) {
    var s = String(p || "");
    if (rootPath) {
        return s.indexOf(_pslNorm(rootPath) + "/" + _PSL_TRASH + "/") === 0;
    }
    return s.indexOf("/" + _PSL_TRASH + "/") >= 0;
}

// ------------------------------------------------------------
// 扫描单个分类目录的内部实现
// 返回 { added:[line], modified:[line], deleted:[path], newIdx:{path:fp} }
// lastIdx 是上次扫描的索引（path→fp），可选
// isTrashScan：true=扫的是回收站。lastIdx 是全库共享索引（普通+回收站都在），
// 删除检测必须只报「属于本次扫描范围」的缺失路径，否则普通扫描会把回收站
// 文件报为已删、回收站扫描会把普通文件报为已删 → 素材两边互相"消失"
// ------------------------------------------------------------
function _pslScanCatImpl(catFolder, catName, lastIdx, isTrashScan, rootPath) {
    var outAdded = [];
    var outMod = [];
    var newIdx = {};
    if (!catFolder || !catFolder.exists) return { added: outAdded, modified: outMod, deleted: [], newIdx: newIdx };
    var files = catFolder.getFiles();
    var pairIdx = _pslBuildPairIdx(files);   // 目录只枚举一次，下面全部查表
    for (var j = 0; j < files.length; j++) {
        var f = files[j];
        if (f instanceof Folder) continue;
        var nm = f.name;
        try { nm = decodeURI(nm); } catch (eD2) {}
        var low = nm.toLowerCase();
        if (!_pslIsAssetName(low)) continue;
        if (_pslIsThumbOfPsdIdx(pairIdx, nm)) continue;   // psd 配套缩略图不是素材
        var isPsd = (low.lastIndexOf(".psd") === low.length - 4);
        var dot0 = nm.lastIndexOf(".");
        var base0 = dot0 > 0 ? nm.substring(0, dot0) : nm;
        // 缩略图：psd 找配套缩略图（两种命名，没有也照常入库，面板用占位图）；图片素材直接用自己当预览
        var thumbNorm = "";
        if (isPsd) {
            var thumbName = _pslFindThumbIdx(pairIdx, base0);
            if (thumbName) thumbNorm = _pslNorm(catFolder.fsName + "/" + thumbName);
        } else {
            thumbNorm = _pslNorm(f.fsName);
        }
        var normPath = _pslNorm(f.fsName);
        var fp = _pslFp(f);
        newIdx[normPath] = fp;
        // 指纹未变 → 跳过（不读 meta）
        if (lastIdx && lastIdx[normPath] === fp) continue;
        // 变了 → 读 meta
        var kind = "", name = "", createdAt = "", star = "";
        var metaFile = new File(catFolder.fsName + "/" + base0 + ".meta.json");
        if (metaFile.exists) {
            try {
                metaFile.encoding = "UTF-8";
                metaFile.open("r");
                var raw = metaFile.read();
                metaFile.close();
                try {
                    var meta = eval("(" + raw + ")");
                    if (meta && meta.kind !== undefined) kind = String(meta.kind);
                    if (meta && meta.name !== undefined) name = String(meta.name);
                    if (meta && meta.createdAt !== undefined) createdAt = String(meta.createdAt);
                    if (meta && meta.star !== undefined) star = String(meta.star);
                } catch (eEval) {}
            } catch (eMeta) {}
        }
        var line = catName + ":::" + normPath + ":::" + thumbNorm + ":::" +
                   kind + ":::" + name + ":::" + createdAt + ":::" + (f.length || 0) + ":::" + fp + ":::" + star;
        if (lastIdx && lastIdx[normPath]) outMod.push(line);
        else outAdded.push(line);
    }
    // 删除检测：上次有这次没见到的（仅限本扫描范围内的路径）
    var del = [];
    if (lastIdx) {
        for (var p in lastIdx) {
            if (newIdx[p]) continue;                       // 本次还在
            if (_pslInTrash(p, rootPath) !== !!isTrashScan) continue; // 不属于本次范围
            del.push(p);
        }
    }
    return { added: outAdded, modified: outMod, deleted: del, newIdx: newIdx };
}

// ------------------------------------------------------------
// 扫描整个素材根目录的所有分类（增量版）
// lastIndexStr：可选，上次扫描的索引（"path\tfp\n..."）
// 返回 "OK:added_lines|...||modified_lines|...||deleted_paths|..."
// - 三段用 "||" 分隔
// - 段内用 "|" 分隔行
// - added/modified 行格式：cat:::psd:::png:::kind:::name:::createdAt:::size:::fp
// - deleted 段：是上次有过这次不在的 psd 绝对路径（| 分隔）
// lastIndexStr 为空 → 全量输出（全部进 added，deleted 为空）
// ------------------------------------------------------------
function PSL_ScanAssets(root, lastIndexStr) {
    try {
        var r = _pslDir(root);
        if (!r) return "ERR:素材根目录不可用";
        var cats = r.getFiles();
        var lastIdx = _pslParseIndex(lastIndexStr);
        var allAdded = [];
        var allMod = [];
        var allDel = [];
        var seenAny = {};
        for (var i = 0; i < cats.length; i++) {
            var c = cats[i];
            if (!(c instanceof Folder)) continue;
            var cname = c.name;
            try { cname = decodeURI(cname); } catch (eD) {}
            if (cname.charAt(0) === ".") continue;
            if (cname === _PSL_TRASH) continue;
            var r2 = _pslScanCatImpl(c, cname, lastIdx, false, r.fsName);
            if (r2.added.length)   allAdded = allAdded.concat(r2.added);
            if (r2.modified.length) allMod  = allMod.concat(r2.modified);
            if (r2.deleted.length)  allDel  = allDel.concat(r2.deleted);
            for (var k in r2.newIdx) seenAny[k] = r2.newIdx[k];
        }
        // 上次索引里出现在 seenAny 之外的（即整个分类目录都不见了）也算删除
        // ⚠ 跳过回收站里的路径：它们归 PSL_ScanTrash 管，不在本次范围
        if (lastIndexStr) {
            for (var p2 in lastIdx) {
                if (seenAny[p2]) continue;
                if (_pslInTrash(p2, r.fsName)) continue;
                allDel.push(p2);
            }
        }
        return "OK:" + allAdded.join("|") + "||" + allMod.join("|") + "||" + allDel.join("|");
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 扫描单个分类目录（按需扫描用，毫秒级返回）
// 返回 "OK:line1|line2|..."  普通格式（不区分 add/mod）
// ------------------------------------------------------------
function PSL_ScanCategory(catDir) {
    try {
        var c = new Folder(_pslNorm(catDir));
        if (!c.exists) return "OK:";
        var cname = c.name;
        try { cname = decodeURI(cname); } catch (eD) {}
        var r = _pslScanCatImpl(c, cname, null, false);
        return "OK:" + r.added.concat(r.modified).join("|");
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 扫描回收站（增量版）
// lastIndexStr 同 PSL_ScanAssets
// 返回 "OK:added|...||modified|...||deleted|..."
// 行格式：base:::psd:::png:::kind:::name:::createdAt:::size:::fp
// ------------------------------------------------------------
function PSL_ScanTrash(root, lastIndexStr) {
    try {
        var r = _pslDir(root);
        if (!r) return "ERR:素材根目录不可用";
        var f = new Folder(r.fsName + "/" + _PSL_TRASH);
        if (!f.exists) return "OK:|||";            // 三段都空
        var lastIdx = _pslParseIndex(lastIndexStr);
        var r2 = _pslScanCatImpl(f, "_TRASH_", lastIdx, true, r.fsName);
        return "OK:" + r2.added.join("|") + "||" + r2.modified.join("|") + "||" + r2.deleted.join("|");
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 分片增量扫描（Begin + Step 两段式，性能修复核心）
// ExtendScript 运行在 Photoshop 主线程上：一次调用扫全库 + 逐个读 meta.json，
// 素材多时会把 PS 锁死数秒到数十秒（面板"同步中…"卡死 PS 的根因）。
// 拆分方案：
//   Begin —— 一次性解析旧索引、建立扫描游标（状态存在全局 _PSL_Scan 中，
//            ExtendScript 全局变量在多次 evalScript 调用之间会保留）
//   Step  —— 每次最多处理 budget 个文件条目（约几十毫秒），面板在分片之间
//            让出片刻 → PS 有机会响应用户操作，同步全程不卡死
// lastIndexStr 可传 "__REUSE__"：复用上一次的解析结果，避免超大索引串重复过桥
// ------------------------------------------------------------
var _PSL_Scan = null;
var _PSL_LASTIDX = null;

// 读取 psd 同名 .meta.json 的 kind/name/createdAt/star（缺失或出错返回空）
function _pslReadMeta(dirFs, base) {
    var out = { kind: "", name: "", createdAt: "", star: "" };
    var metaFile = new File(dirFs + "/" + base + ".meta.json");
    if (!metaFile.exists) return out;
    try {
        metaFile.encoding = "UTF-8";
        metaFile.open("r");
        var raw = metaFile.read();
        metaFile.close();
        try {
            var meta = eval("(" + raw + ")");
            if (meta && meta.kind !== undefined) out.kind = String(meta.kind);
            if (meta && meta.name !== undefined) out.name = String(meta.name);
            if (meta && meta.createdAt !== undefined) out.createdAt = String(meta.createdAt);
            if (meta && meta.star !== undefined) out.star = String(meta.star);
        } catch (eEval) {}
    } catch (eMeta) {}
    return out;
}

// mode: "assets"=所有分类文件夹（不含回收站）  "trash"=仅回收站
// 返回 "OK:<分类数>"（0 也正常：面板继续调 Step 结算删除项）
function PSL_ScanBegin(root, lastIndexStr, mode) {
    try {
        var r = _pslDir(root);
        if (!r) return "ERR:素材根目录不可用";
        var lastIdx;
        if (lastIndexStr === "__REUSE__" && _PSL_LASTIDX) {
            lastIdx = _PSL_LASTIDX;
        } else {
            lastIdx = _pslParseIndex(lastIndexStr);
            _PSL_LASTIDX = lastIdx;
        }
        var cats = [];
        if (mode === "trash") {
            var f = new Folder(r.fsName + "/" + _PSL_TRASH);
            if (f.exists) cats.push({ folder: f, name: "_TRASH_" });
        } else {
            var kids = r.getFiles();
            for (var i = 0; i < kids.length; i++) {
                if (!(kids[i] instanceof Folder)) continue;
                var cname = kids[i].name;
                try { cname = decodeURI(cname); } catch (eD) {}
                if (cname.charAt(0) === ".") continue;
                if (cname === _PSL_TRASH) continue;
                cats.push({ folder: kids[i], name: cname });
            }
        }
        _PSL_Scan = {
            mode: mode, rootFs: r.fsName, lastIdx: lastIdx,
            cats: cats, ci: 0, files: null, fi: 0,
            added: [], mod: [], seen: {}
        };
        return "OK:" + cats.length;
    } catch (e) {
        _PSL_Scan = null;
        return "ERR:" + e.message;
    }
}

// ============================================================
//  简单枚举通道（无状态、一次调用返回一个分类的全部素材）
//  专供“切库强制重建/启动兜底救回”使用：不依赖 Begin/Step 全局游标，
//  不会与分片扫描互相干扰，任何一步失败也只影响当前分类
//  行格式与 PSL_ScanStep 一致（不带指纹段），面板用同一个 parseScanLine 解析
// ============================================================
function PSL_ListCatAssets(root, catName) {
    try {
        var r = _pslDir(root);
        if (!r) return "ERR:素材根目录不可用";
        var fold = new Folder(r.fsName + "/" + catName);
        if (!fold.exists) return "OK:";
        var files = fold.getFiles();
        var pairIdx = _pslBuildPairIdx(files);   // 同 _pslScanCatImpl：只枚举一次
        var out = [];
        for (var i = 0; i < files.length; i++) {
            var f = files[i];
            if (f instanceof Folder) continue;
            var nm = f.name;
            try { nm = decodeURI(nm); } catch (eDL) {}
            var low = nm.toLowerCase();
            if (!_pslIsAssetName(low)) continue;
            if (_pslIsThumbOfPsdIdx(pairIdx, nm)) continue;   // psd 配套缩略图不是素材
            var isPsd = (low.lastIndexOf(".psd") === low.length - 4);
            var dot0 = nm.lastIndexOf(".");
            var base0 = dot0 > 0 ? nm.substring(0, dot0) : nm;
            var thumbNorm = "";
            if (isPsd) {
                var thumbName2 = _pslFindThumbIdx(pairIdx, base0);
                if (thumbName2) thumbNorm = _pslNorm(fold.fsName + "/" + thumbName2);
            } else {
                thumbNorm = _pslNorm(f.fsName);
            }
            var meta = _pslReadMeta(fold.fsName, base0);
            var fpL = _pslFp(f);   // 带上指纹，重建后 scanIndex 直接就位，增量同步不会重复报 added
            out.push(catName + ":::" + _pslNorm(f.fsName) + ":::" + thumbNorm + ":::" +
                     meta.kind + ":::" + meta.name + ":::" + meta.createdAt + ":::" + (f.length || 0) + ":::" + fpL + ":::" + meta.star);
        }
        return "OK:" + out.join("|");
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// 每次最多处理 budget 个文件条目
// 返回 "OK:added|...||modified|...||deleted|...||MORE" 或 "...||DONE"
// deleted 在 DONE 时结算（只报属于本次扫描范围的缺失路径）
function PSL_ScanStep(budget) {
    try {
        var S = _PSL_Scan;
        if (!S) return "ERR:NO_SCAN";
        var n = Number(budget) || 40;
        var worked = 0;
        var isTrash = (S.mode === "trash");
        while (worked < n && S.ci < S.cats.length) {
            var c = S.cats[S.ci];
            if (!S.files) {
                S.files = c.folder.exists ? c.folder.getFiles() : [];
                S.pairIdx = _pslBuildPairIdx(S.files);   // 每个分类建一次索引
                S.fi = 0;
            }
            if (S.fi >= S.files.length) { S.ci++; S.files = null; continue; }
            var f = S.files[S.fi++];
            worked++;
            if (f instanceof Folder) continue;
            var nm = f.name;
            try { nm = decodeURI(nm); } catch (eD2) {}
            var low = nm.toLowerCase();
            if (!_pslIsAssetName(low)) continue;
            if (_pslIsThumbOfPsdIdx(S.pairIdx, nm)) continue;   // psd 配套缩略图不是素材
            var isPsd = (low.lastIndexOf(".psd") === low.length - 4);
            var dot0 = nm.lastIndexOf(".");
            var base0 = dot0 > 0 ? nm.substring(0, dot0) : nm;
            // 缩略图：psd 找配套缩略图（两种命名，没有也照常入库）；图片素材用自己当预览
            var thumbNorm = "";
            if (isPsd) {
                var thumbName3 = _pslFindThumbIdx(S.pairIdx, base0);
                if (thumbName3) thumbNorm = _pslNorm(c.folder.fsName + "/" + thumbName3);
            } else {
                thumbNorm = _pslNorm(f.fsName);
            }
            var normPath = _pslNorm(f.fsName);
            var fp = _pslFp(f);
            S.seen[normPath] = fp;
            // 指纹未变 → 跳过 meta 读取（增量扫描的热路径）
            if (S.lastIdx[normPath] === fp) continue;
            var meta = _pslReadMeta(c.folder.fsName, base0);
            var line = c.name + ":::" + normPath + ":::" + thumbNorm + ":::" +
                       meta.kind + ":::" + meta.name + ":::" + meta.createdAt + ":::" + (f.length || 0) + ":::" + fp + ":::" + meta.star;
            if (S.lastIdx[normPath]) S.mod.push(line);
            else S.added.push(line);
        }
        var outA = S.added.splice(0, S.added.length);
        var outM = S.mod.splice(0, S.mod.length);
        var outD = [];
        if (S.ci >= S.cats.length) {
            // 遍历完毕 → 结算删除（上次有、本次没见到，且属于本扫描范围）
            for (var p in S.lastIdx) {
                if (S.seen[p]) continue;
                if (_pslInTrash(p, S.rootFs) !== isTrash) continue;
                outD.push(p);
            }
            _PSL_Scan = null;
            return "OK:" + outA.join("|") + "||" + outM.join("|") + "||" + outD.join("|") + "||DONE";
        }
        // 分片进度汇报（面板重建索引时轮询展示：已扫分类/总分类）
        // 32.3.0：原来每个分片都写一次临时文件（一轮同步 45 次纯磁盘 IO），
        //          改为最多每 500ms 写一次，进度条照样能看，IO 降一个数量级
        try {
            var nowP = new Date().getTime();
            if (!S.tProg || nowP - S.tProg > 500) {
                S.tProg = nowP;
                _pslWriteSyncProg("STEP:SCAN|" + S.ci + "|" + S.cats.length);
            }
        } catch (eP) {}
        return "OK:" + outA.join("|") + "||" + outM.join("|") + "||" + outD.join("|") + "||MORE";
    } catch (e) {
        _PSL_Scan = null;
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 保存当前选中图层为 PNG
// 流程：新建透明临时文档 → 把图层 duplicate 过去 → 删掉底部空层
//       → 按透明像素裁切 → 存 PNG → 关闭临时文档
// ------------------------------------------------------------
// ------------------------------------------------------------
// 添加入库时，前端要拿"默认名字"弹命名框（用户可改可留空=保持默认）
//   单选/多层：返回图层名；多选：用「、」拼接（与合并保存的显示名一致）
// 返回 "OK:<默认名>"
// ------------------------------------------------------------
function _pslTrimStr(s) {
    if (s === undefined || s === null) return "";
    return String(s).replace(/^\s+/, "").replace(/\s+$/, "");
}

function PSL_SelectedNames() {
    try {
        if (app.documents.length === 0) return "ERR:请先在 Photoshop 中打开一个文档";
        var doc = app.activeDocument;
        var ids = [];
        try { ids = _pslSelectedLayerIds(doc) || []; } catch (e1) { ids = []; }
        if (ids.length > 1) {
            var selLayers = [];
            _pslCollectSelLayers(doc.layers, ids, selLayers);
            var names = [];
            for (var i = 0; i < selLayers.length; i++) {
                try { if (selLayers[i].isBackgroundLayer) continue; } catch (eBg) {}
                names.push(selLayers[i].name || "图层");
            }
            if (names.length > 1) return "OK:" + names.join("、");
        }
        var ly = doc.activeLayer;
        return "OK:" + ((ly && ly.name) ? ly.name : "图层");
    } catch (e) {
        return "ERR:" + e.message;
    }
}

function PSL_CaptureLayer(dir, nameOverride) {
    var savedUnits = null, temp = null, srcDoc = null, prevDlg = null;
    try {
        if (app.documents.length === 0) return "ERR:请先在 Photoshop 中打开一个文档";

        var folder = _pslDir(dir);
        if (!folder) return "ERR:素材目录不可用，请在设置里换一个保存位置";

        savedUnits = app.preferences.rulerUnits;
        app.preferences.rulerUnits = Units.PIXELS;
        prevDlg = app.displayDialogs;
        app.displayDialogs = DialogModes.NO;   // 跳过字体缺失/保存确认等弹窗，避免卡死

        srcDoc = app.activeDocument;
        var layer = srcDoc.activeLayer;
        if (!layer) return "ERR:当前没有选中的图层";

        var layerName = _pslTrimStr(nameOverride) || layer.name || "图层";
        var base = "L_" + _pslSafeName(layerName);
        var pair = _pslUniquePair(folder, base);
        var psdFile = pair.psd;
        var pngFile = pair.png;

        // 透明临时文档（同源尺寸）
        temp = app.documents.add(
            srcDoc.width, srcDoc.height, srcDoc.resolution,
            "PSL_Temp", NewDocumentMode.RGB, DocumentFill.TRANSPARENT
        );

        // duplicate 前必须让源文档处于激活状态，否则 layer 引用失效
        app.activeDocument = srcDoc;
        var dup = layer.duplicate(temp, ElementPlacement.PLACEATBEGINNING);

        app.activeDocument = temp;

        // 源图层若是隐藏的，复制过去也是隐藏的，强制显示便于裁切
        try { if (dup) dup.visible = true; } catch (eVis) {}

        // 删掉临时文档自带的那个空白底层（复制进来的在最上层）
        try {
            if (temp.layers.length > 1) {
                temp.layers[temp.layers.length - 1].remove();
            }
        } catch (eRm) { /* 删不掉也不影响，只是留一层全透明 */ }

        // 判定图层类型，用于面板角标与插入逻辑
        var kind = _pslLayerKind(layer);

        // 先存 PSD（保真：文字/调整层/组都原样保留，存的是未裁切的原始位置）
        // 注意：ExtendScript 里没有 PSDSaveOptions，保存 PSD 用的是 PhotoshopSaveOptions
        var psdOpts = new PhotoshopSaveOptions();
        psdOpts.layers = true;               // 关键：保留分层，否则文字会被拍平
        psdOpts.embedColorProfile = true;
        psdOpts.alphaChannels = true;
        psdOpts.annotations = false;
        psdOpts.spotColors = false;
        psdOpts.maximizeCompatibility = true;
        // asCopy 用 false：temp 只是临时文档，直接落盘更稳（asCopy+分层在部分版本会异常）
        temp.saveAs(psdFile, psdOpts, false, Extension.LOWERCASE);

        // 生成缩略图（PSD 已存好，这里可以放心裁切/合并临时文档）
        var trimmed = false;
        try { temp.trim(TrimType.TRANSPARENT); trimmed = true; } catch (eTrim) { trimmed = false; }

        if (!trimmed) {
            // 调整层 / 空组没有可见像素，垫一层中性灰再合并，方便看清作用范围
            try {
                var fillL = temp.artLayers.add();
                fillL.name = "PSL_fill";
                var sc = new SolidColor();
                sc.rgb.red = 130; sc.rgb.green = 130; sc.rgb.blue = 130;
                temp.activeLayer = fillL;
                temp.selection.selectAll();
                temp.selection.fill(sc, ColorBlendMode.NORMAL, 100, false);
                temp.selection.deselect();
                fillL.move(temp.layers[temp.layers.length - 1], ElementPlacement.PLACEATEND);
                temp.mergeVisibleLayers();
                try { temp.trim(TrimType.TRANSPARENT); } catch (eT2) {}
            } catch (eGray) {}
        }

        // 缩略图控制在 120px（用户要求最小画质：卡片默认 120px，解码快滚动不卡，磁盘只留一个 PNG）
        try {
            var tw1 = temp.width, th1 = temp.height;
            var mT1 = Math.max(tw1, th1);
            if (mT1 > 120) {
                var sT1 = 120 / mT1;
                // 分辨率参数必须传数值（null 在部分版本会抛“参数无效”导致缩略图不缩小）
                var res1 = temp.resolution || 72;
                temp.resizeImage(Math.round(tw1 * sT1), Math.round(th1 * sT1), res1, ResampleMethod.BICUBIC);
            }
        } catch (eRs1) {}

        var pngOpts = new PNGSaveOptions();
        pngOpts.compression = 6;
        pngOpts.interlaced = false;
        temp.saveAs(pngFile, pngOpts, true, Extension.LOWERCASE);

        temp.close(SaveOptions.DONOTSAVECHANGES);
        temp = null;
        app.activeDocument = srcDoc;

        // 写入 meta.json（角标 + 显示名 + 创建时间，跟 psd 同目录，拷走素材库就跟着走）
        _pslWriteMeta(psdFile.fsName, kind, layerName, new Date().getTime());

        return "OK:" + psdFile.fsName + ":::" + pngFile.fsName + ":::" + layerName + ":::" + kind;
    } catch (e) {
        try { if (temp !== null) temp.close(SaveOptions.DONOTSAVECHANGES); } catch (e2) {}
        try { if (srcDoc !== null) app.activeDocument = srcDoc; } catch (e3) {}
        return "ERR:" + e.message;
    } finally {
        try { if (savedUnits !== null) app.preferences.rulerUnits = savedUnits; } catch (e4) {}
        try { if (prevDlg !== null) app.displayDialogs = prevDlg; } catch (e5) {}
    }
}

// ------------------------------------------------------------
// 保存当前选中的图层为一份素材（多选合并存，下次插入整组还原）：
//   选 1 个 → 存这 1 个；选 N 个 → N 个图层（含文字/调整层/组）合并存成 1 份素材，
//   保持原有堆叠顺序，插入时这些图层全部回来
// 返回与 PSL_CaptureLayer 一致的单行 "OK:psd:::png:::name:::kind"
// ------------------------------------------------------------

// 自底向上遍历图层树，收集选中的图层引用（保持原文档堆叠顺序）
function _pslCollectSelLayers(layers, ids, out) {
    for (var i = layers.length - 1; i >= 0; i--) {
        var ly = layers[i];
        if (ly.typename === "LayerSet") {
            _pslCollectSelLayers(ly.layers, ids, out);   // 先收组内（更靠下）
        }
        try {
            for (var j = 0; j < ids.length; j++) {
                if (ly.id === ids[j]) { out.push(ly); break; }
            }
        } catch (eC) {}
    }
}

function PSL_CaptureSelected(dir, nameOverride) {
    var savedUnits = null, temp = null, srcDoc = null, prevDlg = null;
    try {
        if (app.documents.length === 0) return "ERR:请先在 Photoshop 中打开一个文档";
        srcDoc = app.activeDocument;

        var ids = _pslSelectedLayerIds(srcDoc);
        // 取不到多选或只选了 1 个 → 走原单层保存流程
        if (ids.length <= 1) return PSL_CaptureLayer(dir, nameOverride);

        var folder = _pslDir(dir);
        if (!folder) return "ERR:素材目录不可用，请在设置里换一个保存位置";

        savedUnits = app.preferences.rulerUnits;
        app.preferences.rulerUnits = Units.PIXELS;
        prevDlg = app.displayDialogs;
        app.displayDialogs = DialogModes.NO;

        // 按文档堆叠顺序收集选中图层；跳过背景层
        var selLayers = [];
        _pslCollectSelLayers(srcDoc.layers, ids, selLayers);
        var kept = [];
        for (var s = 0; s < selLayers.length; s++) {
            try { if (selLayers[s].isBackgroundLayer) continue; } catch (eBg) {}
            kept.push(selLayers[s]);
        }
        if (kept.length === 0) return "ERR:选中的图层无法保存（可能是背景层）";
        if (kept.length === 1) return PSL_CaptureLayer(dir, nameOverride);

        // 文件名用第一个选中图层名；显示名拼接全部选中图层
        // 用户填了自定义名字 → 文件名与显示名都用它
        var override = _pslTrimStr(nameOverride);
        var fileName = override || kept[kept.length - 1].name || "图层";
        var dispNames = [];
        for (var n = 0; n < kept.length; n++) dispNames.push(kept[n].name || "图层");
        var displayName = override || dispNames.join("、");

        var base = "L_" + _pslSafeName(fileName);
        var pair = _pslUniquePair(folder, base);
        var psdFile = pair.psd;
        var pngFile = pair.png;

        temp = app.documents.add(
            srcDoc.width, srcDoc.height, srcDoc.resolution,
            "PSL_Temp", NewDocumentMode.RGB, DocumentFill.TRANSPARENT
        );

        // 自底向上逐个 duplicate：后复制的落在上面，堆叠顺序与原文档一致
        for (var d = 0; d < kept.length; d++) {
            app.activeDocument = srcDoc;
            var dup = kept[d].duplicate(temp, ElementPlacement.PLACEATBEGINNING);
            try { if (dup) dup.visible = true; } catch (eVis) {}
        }
        app.activeDocument = temp;

        // 删掉临时文档自带的空白底层
        try {
            if (temp.layers.length > 1) {
                temp.layers[temp.layers.length - 1].remove();
            }
        } catch (eRm) {}

        // 多选素材保存为「组」：全部图层编进一个组再存 PSD，
        // 插入时整组一次复制，不会逐层闪烁
        try {
            var grp = temp.layerSets.add();
            grp.name = _pslSafeName(displayName) || "MuMu素材";
            // 从最底层开始依次移入组内（PLACEATEND），保持原堆叠顺序；
            // 新组位于顶层，循环会取到它自身，跳过避免"把组移进自己"导致编组失败；
            // 个别层（如空组）move 可能报"非法参数"，跳过它不拖累整组
            for (var g = temp.layers.length - 1; g >= 0; g--) {
                var lyG = temp.layers[g];
                if (lyG === grp) continue;
                try { lyG.move(grp, ElementPlacement.PLACEATEND); } catch (eMvG) {}
            }
        } catch (eGrp) { /* 编组失败退化为散图层保存，插入时逐个复制兜底 */ }

        // 多层素材角标用组图标
        var kind = "group";

        // 先存 PSD（保真：文字/调整层/组原样保留）
        var psdOpts = new PhotoshopSaveOptions();
        psdOpts.layers = true;
        psdOpts.embedColorProfile = true;
        psdOpts.alphaChannels = true;
        psdOpts.annotations = false;
        psdOpts.spotColors = false;
        psdOpts.maximizeCompatibility = true;
        temp.saveAs(psdFile, psdOpts, false, Extension.LOWERCASE);

        // 生成缩略图（合并可见图层；全调整层无像素时垫中性灰）
        var trimmed = false;
        try { temp.trim(TrimType.TRANSPARENT); trimmed = true; } catch (eTrim) { trimmed = false; }

        if (!trimmed) {
            try {
                var fillL = temp.artLayers.add();
                fillL.name = "PSL_fill";
                var sc = new SolidColor();
                sc.rgb.red = 130; sc.rgb.green = 130; sc.rgb.blue = 130;
                temp.activeLayer = fillL;
                temp.selection.selectAll();
                temp.selection.fill(sc, ColorBlendMode.NORMAL, 100, false);
                temp.selection.deselect();
                fillL.move(temp.layers[temp.layers.length - 1], ElementPlacement.PLACEATEND);
                temp.mergeVisibleLayers();
                try { temp.trim(TrimType.TRANSPARENT); } catch (eT2) {}
            } catch (eGray) {}
        }

        try { temp.mergeVisibleLayers(); } catch (eMg) {}

        // 缩略图控制在 120px（用户要求最小画质：卡片默认 120px，解码快滚动不卡，磁盘只留一个 PNG）
        try {
            var tw2 = temp.width, th2 = temp.height;
            var mT2 = Math.max(tw2, th2);
            if (mT2 > 120) {
                var sT2 = 120 / mT2;
                // 分辨率参数必须传数值（null 在部分版本会抛“参数无效”导致缩略图不缩小）
                var res2 = temp.resolution || 72;
                temp.resizeImage(Math.round(tw2 * sT2), Math.round(th2 * sT2), res2, ResampleMethod.BICUBIC);
            }
        } catch (eRs2) {}

        var pngOpts = new PNGSaveOptions();
        pngOpts.compression = 6;
        pngOpts.interlaced = false;
        temp.saveAs(pngFile, pngOpts, true, Extension.LOWERCASE);

        temp.close(SaveOptions.DONOTSAVECHANGES);
        temp = null;
        app.activeDocument = srcDoc;

        _pslWriteMeta(psdFile.fsName, kind, displayName, new Date().getTime());

        return "OK:" + psdFile.fsName + ":::" + pngFile.fsName + ":::" + displayName + ":::" + kind;
    } catch (e) {
        try { if (temp !== null) temp.close(SaveOptions.DONOTSAVECHANGES); } catch (e2) {}
        try { if (srcDoc !== null) app.activeDocument = srcDoc; } catch (e3) {}
        return "ERR:" + e.message;
    } finally {
        try { if (savedUnits !== null) app.preferences.rulerUnits = savedUnits; } catch (e4) {}
        try { if (prevDlg !== null) app.displayDialogs = prevDlg; } catch (e5) {}
    }
}
function _pslSelectedLayerIds(doc) {
    try {
        var ref = new ActionReference();
        ref.putProperty(charIDToTypeID("Prpr"), stringIDToTypeID("targetLayers"));
        ref.putEnumerated(charIDToTypeID("Dcmn"), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
        var d = executeActionGet(ref);
        if (!d.hasKey(stringIDToTypeID("targetLayers"))) return [];
        var list = d.getList(stringIDToTypeID("targetLayers"));
        var out = [];
        for (var i = 0; i < list.count; i++) {
            var r = list.getReference(i);
            out.push(r.getIdentifier());
        }
        return out;
    } catch (e) { return []; }
}

// 用图层 id 直接选中该图层（不按名字找，同名图层不会拿错）
function _pslSelectLayerById(id) {
    try {
        var ref = new ActionReference();
        ref.putIdentifier(charIDToTypeID("Lyr "), id);
        var desc = new ActionDescriptor();
        desc.putReference(charIDToTypeID("null"), ref);
        desc.putBoolean(stringIDToTypeID("makeVisible"), false);
        executeAction(charIDToTypeID("slct"), desc, DialogModes.NO);
        return true;
    } catch (e) { return false; }
}


// ------------------------------------------------------------
// 从外部拖入的图片文件导入素材库（复制一份到素材目录）
// ------------------------------------------------------------
function PSL_ImportFile(src, dir) {
    try {
        var s = new File(_pslNorm(src));
        if (!s.exists) return "ERR:文件不存在：" + src;

        var folder = _pslDir(dir);
        if (!folder) return "ERR:素材目录不可用，请在设置里换一个保存位置";

        var full = s.name;
        try { full = decodeURI(full); } catch (eDe) {}
        var dot = full.lastIndexOf(".");
        var base = dot > 0 ? full.substring(0, dot) : full;
        var ext = dot > 0 ? full.substring(dot).toLowerCase() : ".png";

        var ok = (ext === ".png" || ext === ".jpg" || ext === ".jpeg" ||
                  ext === ".gif" || ext === ".bmp" || ext === ".tif" ||
                  ext === ".tiff" || ext === ".webp" || ext === ".psd");
        if (!ok) return "ERR:不支持的文件类型（" + ext + "）";

        var dst = _pslUniqueFile(folder, _pslSafeName(base), ext);
        if (!s.copy(dst)) return "ERR:复制文件失败（目标目录可能不可写）";

        // 导入文件无图层类型信息，kind 留空（无角标）；name 用原文件名
        if (ext === ".psd") _pslWriteMeta(dst.fsName, "", base, new Date().getTime());

        return "OK:" + dst.fsName + ":::" + base;
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 把单个素材文件 + 同名 .meta.json 一起搬到目标目录
// 复用：删除到回收站 / 跨分类移动 / 还原 / 孤立素材归位
// 返回 "OK:新路径:::新指纹(mtime:size)"，面板据此同步增量扫描索引
// ------------------------------------------------------------
// ------------------------------------------------------------
// 删除一张素材：建回收站目录 + 搬主文件 + 搬缩略图，全部在一次 IPC 里做完。
// 原来要 3 次 evalScript（TrashFolder → Move psd → Move png），每次往返
// 都要等 ExtendScript，删除手感就是"点了半秒没反应"。
// 返回 "OK:<新psd路径>:::<新png路径>:::<主文件指纹>"
// ------------------------------------------------------------
// ------------------------------------------------------------
// 搬一张素材（主文件 + 缩略图）到指定目录，一次 IPC 完成。
// 还原/换分类用它，避免"搬 psd 一次、搬 png 再一次"的双份等待。
// 返回 "OK:<新psd>:::<新png>:::<主文件指纹>"；主文件失败返回 ERR
// ------------------------------------------------------------
function PSL_MoveAssetWithThumb(file, thumb, newDir) {
    try {
        var folder = _pslDir(newDir);
        if (!folder) return "ERR:目标目录不可用";

        var outPsd = "", outThumb = "", outFp = "";
        if (file) {
            var r1 = PSL_MoveAsset(file, folder.fsName);
            if (r1.indexOf("OK:") !== 0) return r1;
            var s1 = r1.substring(3).split(":::");
            outPsd = s1[0] || "";
            outFp = s1[1] || "";
        }
        if (thumb) {
            var r2 = PSL_MoveAsset(thumb, folder.fsName);
            if (r2.indexOf("OK:") === 0) outThumb = r2.substring(3).split(":::")[0] || "";
        }
        return "OK:" + outPsd + ":::" + outThumb + ":::" + outFp;
    } catch (e) {
        return "ERR:" + e.message;
    }
}

function PSL_TrashAsset(root, file, thumb) {
    try {
        var r = _pslDir(root);
        if (!r) return "ERR:素材根目录不可用，请先在设置里检查保存位置";

        var t = new Folder(r.fsName + "/" + _PSL_TRASH);
        if (!t.exists && !_pslMkdirs(t)) return "ERR:无法创建回收站文件夹（没有写入权限？）";

        var outPsd = "", outThumb = "", outFp = "";
        if (file) {
            var res1 = PSL_MoveAsset(file, t.fsName);
            if (res1.indexOf("OK:") !== 0) return res1;      // 主文件搬不动 = 整体失败
            var seg1 = res1.substring(3).split(":::");
            outPsd = seg1[0] || "";
            outFp = seg1[1] || "";
        }
        if (thumb) {
            var res2 = PSL_MoveAsset(thumb, t.fsName);
            if (res2.indexOf("OK:") === 0) {
                outThumb = res2.substring(3).split(":::")[0] || "";
            }
            // 缩略图搬失败不算失败：主文件已进回收站，缩略图丢了只是卡片没图
        }
        return "OK:" + outPsd + ":::" + outThumb + ":::" + outFp;
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 批量操作（32.3.15）：一次 evalScript 处理 N 条，多选后不再几十次跨进程往返
// 入参 spec：每行一条 "file|thumb"（Windows/macOS 路径都不允许 | 和换行）
// 返回同序每行 "file|thumb|新psd|新缩略图|指纹"；单条失败写 "file|ERR|原因"
// ------------------------------------------------------------
function PSL_MoveAssets(destDir, spec) {
    var out = [];
    try {
        var lines = String(spec || "").split("\n");
        for (var i = 0; i < lines.length; i++) {
            if (!lines[i]) continue;
            var f = String(lines[i]).split("|");
            var oldFile = f[0] || "", oldThumb = f[1] || "";
            if (!oldFile) continue;
            var r = PSL_MoveAssetWithThumb(oldFile, oldThumb, destDir);
            if (r.indexOf("OK:") === 0) {
                var s = r.substring(3).split(":::");
                out.push(oldFile + "|" + oldThumb + "|" + (s[0] || "") + "|" + (s[1] || "") + "|" + (s[2] || ""));
            } else {
                out.push(oldFile + "|ERR|" + r.replace(/\|/g, " "));
            }
        }
        return "OK:" + out.join("\n");
    } catch (e) {
        return "ERR:" + e.message;
    }
}

function PSL_TrashAssets(root, spec) {
    var out = [];
    try {
        var lines = String(spec || "").split("\n");
        for (var i = 0; i < lines.length; i++) {
            if (!lines[i]) continue;
            var f = String(lines[i]).split("|");
            var oldFile = f[0] || "", oldThumb = f[1] || "";
            if (!oldFile) continue;
            var r = PSL_TrashAsset(root, oldFile, oldThumb);
            if (r.indexOf("OK:") === 0) {
                var s = r.substring(3).split(":::");
                out.push(oldFile + "|" + oldThumb + "|" + (s[0] || "") + "|" + (s[1] || "") + "|" + (s[2] || ""));
            } else {
                out.push(oldFile + "|ERR|" + r.replace(/\|/g, " "));
            }
        }
        return "OK:" + out.join("\n");
    } catch (e) {
        return "ERR:" + e.message;
    }
}

function PSL_DeleteAssets(spec) {
    var n = 0, bad = 0;
    try {
        var lines = String(spec || "").split("\n");
        for (var i = 0; i < lines.length; i++) {
            if (!lines[i]) continue;
            var f = String(lines[i]).split("|");
            if (!f[0]) continue;
            var r = PSL_DeleteAsset(f[0], f[1] || "");
            if (r.indexOf("OK") === 0) n++; else bad++;
        }
        return "OK:" + n + ":::" + bad;
    } catch (e) {
        return "ERR:" + e.message;
    }
}

function PSL_SetStarredBatch(spec, star) {
    var ok = 0, bad = 0;
    try {
        var list = String(spec || "").split("|");
        for (var i = 0; i < list.length; i++) {
            if (!list[i]) continue;
            var r = PSL_SetStarred(list[i], star);
            if (r.indexOf("ERR") === 0) bad++; else ok++;
        }
        return "OK:" + ok + ":::" + bad;
    } catch (e) {
        return "ERR:" + e.message;
    }
}

function PSL_MoveAsset(src, newDir) {    try {
        var s = new File(_pslNorm(src));
        if (!s.exists) return "ERR:NO_FILE";

        var folder = _pslDir(newDir);
        if (!folder) return "ERR:目标目录不可用";

        // 已经在目标目录里就不动
        if (_pslNorm(s.parent.fsName) === _pslNorm(folder.fsName)) {
            return "OK:" + s.fsName + ":::" + _pslFp(s);
        }

        var dst = new File(folder.fsName + "/" + s.name);
        if (dst.exists) {
            var full = s.name;
            var dot = full.lastIndexOf(".");
            var base = dot > 0 ? full.substring(0, dot) : full;
            var ext = dot > 0 ? full.substring(dot) : ".png";
            dst = _pslUniqueFile(folder, base, ext);
        }

        if (!s.copy(dst)) return "ERR:复制失败";
        // ⚠ 必须删掉原件：删不掉就会在磁盘上留下同一素材的两份
        //    （原分类一份 + 目标/回收站一份，素材重复的根因）。
        //    删不掉时回滚复制并报失败，绝不留下两份。
        var removed = false;
        try { removed = s.remove(); } catch (eRm) { removed = false; }
        if (!removed) {
            try { dst.remove(); } catch (eRb) {}
            return "ERR:原件被占用无法删除，已取消移动以避免重复";
        }

        // meta.json 跟 PSD/PNG 一起搬（同名 base.meta.json）
        try {
            var sp = _pslNorm(s.fsName);
            var dp = _pslNorm(dst.fsName);
            var sDot = sp.lastIndexOf(".");
            var dDot = dp.lastIndexOf(".");
            if (sDot > 0 && dDot > 0) {
                var srcMeta = new File(sp.substring(0, sDot) + ".meta.json");
                if (srcMeta.exists) {
                    var dstMeta = new File(dp.substring(0, dDot) + ".meta.json");
                    if (!dstMeta.exists) srcMeta.copy(dstMeta);
                    try { srcMeta.remove(); } catch (eRmM) {}
                }
            }
        } catch (eMv) { /* meta 跟丢不影响主流程 */ }

        return "OK:" + dst.fsName + ":::" + _pslFp(dst);
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// 把 srcDoc 的图层 ly（图层或组，任意嵌套）复制进 tgtDoc：
//   parentGrp 传 null 表示复制到 tgtDoc 顶层，否则复制进该组内；
//   图层用 duplicate 直接指定目标（文档顶部或组内末尾），无需逐层 move；
//   复制时保持源文档激活，目标文档在后台更新不重绘屏幕 → 插入不闪烁
function _pslDupLayerToDoc(ly, srcDoc, tgtDoc, parentGrp) {
    if (ly.typename === "LayerSet") {
        // 创建组必须在目标文档激活时进行（闪一次），组内子层全部后台复制
        app.activeDocument = tgtDoc;
        var ng = tgtDoc.layerSets.add();
        ng.name = ly.name;
        if (parentGrp) {
            // 嵌套组：同文档 move 进父组（仅嵌套结构需要，一次）
            try { ng.move(parentGrp, ElementPlacement.PLACEATEND); } catch (eMv2) {}
        }
        // 子层自底向上顺序复制进新组（PLACEATEND = 组内末尾，保持原堆叠顺序）
        for (var si = 0; si < ly.layers.length; si++) {
            _pslDupLayerToDoc(ly.layers[si], srcDoc, tgtDoc, ng);
        }
        return ng;
    }
    app.activeDocument = srcDoc;
    var target = parentGrp || tgtDoc;
    // 组内：插到末尾保持顺序；文档顶层：插到顶部保持顺序
    var pos = parentGrp ? ElementPlacement.PLACEATEND : ElementPlacement.PLACEATBEGINNING;
    return ly.duplicate(target, pos);
}

// ------------------------------------------------------------
// 插入素材到当前画布 —— 保持素材原有图层属性（用户明确不要栅格化）：
//   PSD：打开 → 把图层原样复制进当前文档（保留文字/调整层/组的属性）
//   图片：置入嵌入对象（保留矢量属性，可无损缩放）
// 注意：Document 对象没有 place() 方法，必须用 placeEvent 动作描述符
// ------------------------------------------------------------
function PSL_InsertLayer(p) {
    var prevDlg = null, srcDoc = null, savedUnits = null;
    try {
        prevDlg = app.displayDialogs;
        app.displayDialogs = DialogModes.NO;   // 跳过字体缺失/链接确认等弹窗，避免卡死

        if (app.documents.length === 0) return "ERR:请先在 Photoshop 中打开一个文档";
        var f = new File(_pslNorm(p));
        if (!f.exists) return "ERR:素材文件不存在（可能已被移动或删除）";

        var lower = f.name.toLowerCase();
        var isPsd = lower.lastIndexOf(".psd") === (lower.length - 4);

        if (isPsd) {
            savedUnits = app.preferences.rulerUnits;
            app.preferences.rulerUnits = Units.PIXELS;

            // 保真插入：打开 PSD → 把里面的图层（文字/调整层/组）原样复制进当前文档 → 关闭 PSD
            var tgt = app.activeDocument;
            srcDoc = app.open(f);
            app.activeDocument = srcDoc;   // duplicate 跨文档时源必须是激活文档

            // 整组插入：素材 PSD 顶层整理成单一组后整体复制，目标画布只重绘一次不闪烁。
            // 顶层已是单个组（多选保存的素材）直接复用；多层散图层/混合结构在源文档内
            // 编成组（后台整理不碰目标画布），再整组一次 duplicate 进当前文档
            var tops = [];
            for (var li = srcDoc.layers.length - 1; li >= 0; li--) {
                var lyT = srcDoc.layers[li];
                try { if (lyT.isBackgroundLayer) continue; } catch (eBg2) {}
                tops.push(lyT);
            }
            if (tops.length === 0) return "ERR:素材文件里没有可用图层";

            var d2s = [];
            if (tops.length === 1) {
                // 单层素材直接复制该层（普通图层/组都行），不额外编组 → 插入后保持图层形态
                app.activeDocument = srcDoc;
                var cpOne = null;
                try {
                    cpOne = tops[0].duplicate(tgt, ElementPlacement.PLACEATBEGINNING);
                } catch (eOneDup) {
                    cpOne = _pslDupLayerToDoc(tops[0], srcDoc, tgt);
                }
                if (cpOne) d2s.push(cpOne);
            } else {
                // 多层散图层/混合结构：源文档内编组（后台整理不碰目标画布），
                // 再整组一次复制进目标文档（不闪烁、保留组结构）；
                // 个别组（含空组/特殊层）跨文档复制会报"非法参数"，自动回退逐层后台复制（可靠兜底）
                var srcGrp = srcDoc.layerSets.add();
                srcGrp.name = f.name.replace(/\.psd$/i, "");
                for (var mi = 0; mi < tops.length; mi++) {
                    try { tops[mi].move(srcGrp, ElementPlacement.PLACEATBEGINNING); } catch (eMv3) {}
                }
                app.activeDocument = srcDoc;
                var cpG = null;
                try {
                    cpG = srcGrp.duplicate(tgt, ElementPlacement.PLACEATBEGINNING);
                } catch (eGrpDup) {
                    cpG = _pslDupLayerToDoc(srcGrp, srcDoc, tgt);
                }
                if (cpG) d2s.push(cpG);
            }
            if (d2s.length === 0) return "ERR:素材文件里没有可复制的图层";

            srcDoc.close(SaveOptions.DONOTSAVECHANGES);
            srcDoc = null;
            app.activeDocument = tgt;

            // 所有复制结果合并居中到画布（相互位置不变，一次整体平移）
            var minX = null, minY = null, maxX = null, maxY = null;
            for (var bi = 0; bi < d2s.length; bi++) {
                try {
                    var bb = d2s[bi].bounds;
                    var b0 = bb[0].value, b1 = bb[1].value, b2 = bb[2].value, b3 = bb[3].value;
                    if (minX === null || b0 < minX) minX = b0;
                    if (minY === null || b1 < minY) minY = b1;
                    if (maxX === null || b2 > maxX) maxX = b2;
                    if (maxY === null || b3 > maxY) maxY = b3;
                } catch (eB) {}
            }
            if (minX !== null && maxX > minX && maxY > minY) {
                var dx = tgt.width.value / 2 - (minX + maxX) / 2;
                var dy = tgt.height.value / 2 - (minY + maxY) / 2;
                for (var ti = 0; ti < d2s.length; ti++) {
                    try { d2s[ti].translate(dx, dy); } catch (eT) {}
                }
            }
            try { tgt.activeLayer = d2s[d2s.length - 1]; } catch (eAL2) {}

            return "OK";
        }

        // 图片：作为嵌入对象置入（保留原有属性，不栅格化），以画布中心为参考点自动居中
        var desc = new ActionDescriptor();
        desc.putPath(charIDToTypeID("null"), f);
        desc.putEnumerated(
            charIDToTypeID("FTcs"),
            charIDToTypeID("QCSt"),
            charIDToTypeID("Qcsa")   // 以画布中心为参考点
        );
        var ofs = new ActionDescriptor();
        ofs.putUnitDouble(charIDToTypeID("Hrzn"), charIDToTypeID("#Pxl"), 0);
        ofs.putUnitDouble(charIDToTypeID("Vrtc"), charIDToTypeID("#Pxl"), 0);
        desc.putObject(charIDToTypeID("Ofst"), charIDToTypeID("Ofst"), ofs);
        desc.putBoolean(charIDToTypeID("Lnkd"), false); // 嵌入而非链接

        executeAction(charIDToTypeID("Plc "), desc, DialogModes.NO);
        return "OK";
    } catch (e) {
        return "ERR:" + e.message + " @" + (e.line || "?");
    } finally {
        // 出错时兜底关闭临时打开的 PSD，避免残留文档堆在 PS 里
        try { if (srcDoc !== null) srcDoc.close(SaveOptions.DONOTSAVECHANGES); } catch (e7) {}
        try { if (savedUnits !== null) app.preferences.rulerUnits = savedUnits; } catch (e8) {}
        try { if (prevDlg !== null) app.displayDialogs = prevDlg; } catch (e6) {}
    }
}

// ------------------------------------------------------------
// 插入到人物后方（一键：插入 → 隐藏 → 选择主体 → 反选 → 蒙版 → 显示）
// 依赖 PS 的「选择主体」动作 autoCutout，需 CC 2018 (19.0) 及以上
// 全流程写日志：临时目录/_mumu_behind.log（排查用，覆盖写）
// ------------------------------------------------------------
function _pslHasSelection(doc) {
    try {
        var b = doc.selection.bounds;   // 无选区时这里会抛错
        return !!(b && b.length === 4);
    } catch (e) { return false; }
}

var _pslBehindLog = "";
function _pslBLog(msg, reset) {
    try {
        var f = new File(Folder.temp.fsName + "/_mumu_behind.log");
        f.encoding = "UTF8";
        f.open(reset ? "w" : "a");
        f.writeln((new Date()).getTime() + "  " + msg);
        f.close();
    } catch (eL) {}
    _pslBehindLog += msg + " | ";
}

function PSL_InsertBehindSubject(p) {
    var prevDlg = null, doc = null, layer = null, hidden = false, step = 0;
    try {
        _pslBLog("=== 开始 ===", true);
        _pslBLog("hostscript=" + PSL_SCRIPT_VERSION + "  PS=" + app.version);
        _pslBLog("参数=" + p);

        step = 1;
        var verMajor = parseInt(String(app.version).split(".")[0], 10);
        if (isNaN(verMajor) || verMajor < 19) {
            _pslBLog("STEP1 版本过低 " + app.version);
            return "ERR:Photoshop 版本过低（当前 " + app.version + "），需要 CC 2018 (19.0) 及以上才能使用「选择主体」";
        }
        if (app.documents.length === 0) return "ERR:请先在 Photoshop 中打开一个文档";

        prevDlg = app.displayDialogs;
        app.displayDialogs = DialogModes.NO;

        // 1. 正常插入素材（沿用统一的插入逻辑，图层结构/居中完全一致）
        step = 2;
        var r = PSL_InsertLayer(p);
        _pslBLog("STEP2 InsertLayer 返回=" + r);
        if (r !== "OK") return r;

        doc = app.activeDocument;
        app.activeDocument = doc;
        layer = doc.activeLayer;
        _pslBLog("STEP2 文档=" + doc.name + " 活动层=" + layer.name +
                 " 是否组=" + (layer.typename === "LayerSet"));
        if (!layer) return "ERR:插入后拿不到图层";

        // 2. 先清掉可能存在的旧选区，再隐藏素材：让「选择主体」只针对底图
        step = 3;
        try { if (_pslHasSelection(doc)) doc.selection.deselect(); } catch (eDs1) {}
        // 记下素材层在顶层数组里的位置（隐藏后数组顺序不变，但先取更稳）
        var tops = doc.layers, myIdx = -1;
        try {
            for (var i0 = 0; i0 < tops.length; i0++) { if (tops[i0] === layer) { myIdx = i0; break; } }
        } catch (eTops) {}
        layer.visible = false;
        hidden = true;
        _pslBLog("STEP3 素材已隐藏 顶层位置=" + myIdx + "/" + (tops ? tops.length : "?"));

        // 3. ⚠ 关键：隐藏素材后必须把活动图层切到下面的底图。
        //    「选择主体」对隐藏图层不可用（菜单会变灰，报"命令当前不可用"），
        //    而插入后活动图层恰好就是刚隐藏的素材层 —— 这是点了没反应的根本原因。
        step = 4;
        var baseLyr = null, baseNote = "";
        try {
            // 「选择主体」针对文档最底层那个默认带锁的背景层（不是素材层）
            var _deepest = function (cont) {
                var arr = cont.layers;
                for (var i = arr.length - 1; i >= 0; i--) {
                    var L = arr[i];
                    if (!L.visible) continue;
                    if (L.typename === "LayerSet") {
                        var inner = _deepest(L);
                        if (inner) return inner;
                        continue;
                    }
                    return L;
                }
                return null;
            };
            baseLyr = _deepest(doc);
            if (baseLyr) {
                baseNote = "最底层" + (baseLyr.isBackgroundLayer ? "(背景)" : "");
                doc.activeLayer = baseLyr;
            } else {
                // 兜底：从上往下第一个可见、非组的图层
                for (var i3 = 0; i3 < tops.length; i3++) {
                    var L3 = tops[i3];
                    if (!L3.visible || L3.typename === "LayerSet") continue;
                    baseLyr = L3; baseNote = "可见兜底"; break;
                }
                if (baseLyr) doc.activeLayer = baseLyr;
            }
        } catch (eBase) {
            _pslBLog("STEP4 切底图失败=" + eBase.message);
        }
        _pslBLog("STEP4 底图活动层=" + (baseLyr ? baseLyr.name + " " + baseNote : "未找到"));

        // 4. 选择主体：按 PS 录制动作的形式调用（三种写法依次兜底）
        step = 5;
        var cutTried = "";
        for (var vi = 0; vi < 3; vi++) {
            if (_pslHasSelection(doc)) break;
            try {
                if (vi === 0) {
                    // 写法一（PS 自身录制出来的形态）：把 autoCutout 对象设置到选区
                    var ds0 = new ActionDescriptor();
                    var rf0 = new ActionReference();
                    rf0.putProperty(charIDToTypeID("Chnl"), charIDToTypeID("fsel"));
                    ds0.putReference(charIDToTypeID("null"), rf0);
                    var dIn0 = new ActionDescriptor();
                    dIn0.putBoolean(charIDToTypeID("SmpI"), true);
                    ds0.putObject(charIDToTypeID("T   "), stringIDToTypeID("autoCutout"), dIn0);
                    executeAction(charIDToTypeID("setd"), ds0, DialogModes.NO);
                } else if (vi === 1) {
                    // 写法二：直接执行 autoCutout + 采样全部图层
                    var ds1 = new ActionDescriptor();
                    ds1.putBoolean(charIDToTypeID("SmpI"), true);
                    try { ds1.putBoolean(stringIDToTypeID("sampleAllLayers"), true); } catch (eSm1) {}
                    executeAction(stringIDToTypeID("autoCutout"), ds1, DialogModes.NO);
                } else {
                    // 写法三：带目标图层引用
                    var ds2 = new ActionDescriptor();
                    var rf2 = new ActionReference();
                    rf2.putEnumerated(charIDToTypeID("Lyr "), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
                    ds2.putReference(charIDToTypeID("null"), rf2);
                    ds2.putBoolean(charIDToTypeID("SmpI"), true);
                    executeAction(stringIDToTypeID("autoCutout"), ds2, DialogModes.NO);
                }
                cutTried += "v" + (vi + 1) + ":成功; ";
            } catch (eCut) {
                cutTried += "v" + (vi + 1) + ":失败(" + String(eCut.message || eCut) + "); ";
            }
        }
        var hasSel = _pslHasSelection(doc);
        _pslBLog("STEP5 选择主体 " + cutTried + " 有选区=" + hasSel);
        if (!hasSel) {
            layer.visible = true; hidden = false;
            try { doc.selection.deselect(); } catch (eDs0) {}
            return "ERR:没能识别到主体或此版本不支持「选择主体」（" + cutTried +
                   "），需要 CC 2018 及以上；也可能是底图主体不够清晰";
        }

        // 5. 反选：从"人物"变成"人物以外的区域"
        step = 6;
        doc.selection.invert();
        _pslBLog("STEP6 已反选");

        // 6. 给素材图层（组也行）加图层蒙版：蒙版用反选区域 → 人物身上被遮住 = 素材位于人物后方
        step = 7;
        try { doc.activeLayer = layer; } catch (eAct) { _pslBLog("STEP7 设活动层失败=" + eAct.message); }
        var mkErr = "";
        var _addMask = function (form) {
            if (form === 1) {
                // 录制动作形态：putClass("Nw  ", "Chnl")
                var m1 = new ActionDescriptor();
                m1.putClass(charIDToTypeID("Nw  "), charIDToTypeID("Chnl"));
                var a1 = new ActionReference();
                a1.putEnumerated(charIDToTypeID("Chnl"), charIDToTypeID("Chnl"), charIDToTypeID("Msk "));
                m1.putReference(charIDToTypeID("At  "), a1);
                m1.putEnumerated(charIDToTypeID("Usng"), charIDToTypeID("UsrM"), charIDToTypeID("RvlS"));
                executeAction(charIDToTypeID("Mk  "), m1, DialogModes.NO);
            } else {
                // 引用形态
                var m2 = new ActionDescriptor();
                var rNw = new ActionReference();
                rNw.putClass(charIDToTypeID("Chnl"));
                m2.putReference(charIDToTypeID("Nw  "), rNw);
                var a2 = new ActionReference();
                a2.putEnumerated(charIDToTypeID("Chnl"), charIDToTypeID("Chnl"), charIDToTypeID("Msk "));
                m2.putReference(charIDToTypeID("At  "), a2);
                m2.putEnumerated(charIDToTypeID("Usng"), charIDToTypeID("UsrM"), charIDToTypeID("RvlS"));
                executeAction(charIDToTypeID("Mk  "), m2, DialogModes.NO);
            }
        };
        // ⚠ 判定只看"动作有没有抛错"，不再用 layer.layerMask 反查：
        //    对图层组（LayerSet）该属性在部分版本返回 null，蒙版明明建成功了也会被误判成失败，
        //    于是又去试第二种写法，撞上"已有蒙版"→ PS 报"不能完成命令，因为程序错误"
        var hasMask = false;
        for (var mi = 1; mi <= 2 && !hasMask; mi++) {
            try {
                _addMask(mi);
                hasMask = true;
                _pslBLog("STEP7 加蒙版 写法" + mi + " 成功");
            } catch (eMkx) {
                mkErr = "写法" + mi + ":" + String(eMkx.message || eMkx);
                _pslBLog("STEP7 加蒙版 写法" + mi + " 失败 " + mkErr);
                // 抛错也可能只是"已存在蒙版"，用 DOM 再确认一次（取新引用，旧引用可能已失效）
                try { layer = doc.activeLayer; } catch (eLy) {}
                try { if (layer.layerMask) hasMask = true; } catch (eLMx) {}
            }
        }

        if (!hasMask) {
            // 隐藏状态下个别版本不给建蒙版：先显示再试一次
            _pslBLog("STEP7 重试：先显示图层再加蒙版");
            try { layer.visible = true; hidden = false; } catch (eV0) {}
            try { doc.activeLayer = layer; } catch (eAct2) {}
            for (var mj = 1; mj <= 2 && !hasMask; mj++) {
                try {
                    _addMask(mj);
                    hasMask = true;
                    _pslBLog("STEP7 重试 写法" + mj + " 成功");
                } catch (eMky) {
                    mkErr = "重试写法" + mj + ":" + String(eMky.message || eMky);
                    _pslBLog("STEP7 重试 写法" + mj + " 失败 " + mkErr);
                    try { layer = doc.activeLayer; } catch (eLz) {}
                    try { if (layer.layerMask) hasMask = true; } catch (eLMy) {}
                }
            }
        }
        if (!hasMask) {
            try { layer.visible = true; } catch (eV1) {}
            return "ERR:蒙版创建失败（" + (mkErr || "未知原因") + "）";
        }

        // 7. 显示素材 + 取消选区
        step = 8;
        layer.visible = true;
        hidden = false;
        try { doc.selection.deselect(); } catch (eDs) {}
        _pslBLog("STEP8 完成，素材已显示");

        return "OK:" + _pslBehindLog;
    } catch (e) {
        // 失败时别把素材留在隐藏状态：用户看不到会以为没插进去
        _pslBLog("异常 第" + step + "步 " + e.message + " @" + (e.line || "?"));
        try { if (hidden && layer) layer.visible = true; } catch (eV) {}
        try { if (app.documents.length) app.activeDocument.selection.deselect(); } catch (eD2) {}
        return "ERR:第" + step + "步出错：" + e.message + " @" + (e.line || "?");
    } finally {
        try { if (prevDlg !== null) app.displayDialogs = prevDlg; } catch (e6) {}
    }
}

// ------------------------------------------------------------
// 删除素材文件
// ------------------------------------------------------------
function PSL_DeleteAsset(p, thumb) {
    try {
        var f = new File(_pslNorm(p));
        if (f.exists) f.remove();
        if (thumb) {
            var t = new File(_pslNorm(thumb));
            if (t.exists) t.remove();
        }
        // 同步删 meta.json（角标跟随文件走，文件删了角标也没意义）
        try {
            var pp = _pslNorm(p);
            var dot = pp.lastIndexOf(".");
            if (dot > 0) {
                var mf = new File(pp.substring(0, dot) + ".meta.json");
                if (mf.exists) mf.remove();
            }
        } catch (eM) {}
        return "OK";
    } catch (e) {
        return "ERR:" + e.message;
    }
}

// ------------------------------------------------------------
// 给存量 psd 素材补生成配套缩略图 _t.png（老素材 / 远程同步缺缩略图时后台调用）：
//   打开 psd → 临时副本合并可见 → 透明裁剪 → 缩到 120px → 存配套 _t.png → 关闭不保存
//   命名与 _pslFindThumb 一致（规则 A：X.psd→X_t.png；规则 B：X_<ts>.psd→X_t_<ts>.png）
//   默认已有缩略图直接返回 "OK:pngPath"；force=true（右键「重建缩略图」）时强制覆盖重做
// 窗口最小化 + 无弹窗执行，尽量不打扰用户当前画布；结束后恢复原活动文档
// 如果该 PSD 本来就在 PS 里打开着：直接用它生成，绝不关闭用户正在编辑的文档
// ------------------------------------------------------------
function PSL_EnsureThumb(fsPath, force) {
    var savedUnits = null, prevDlg = null, prevDoc = null, doc = null, temp = null;
    var docWasOpen = false;
    try {
        var f = new File(_pslNorm(fsPath));
        if (!f.exists) return "ERR:文件不存在";
        var stem = f.fsName.replace(/\.psd$/i, "");
        var mB = /^(.+)_(\d+)$/.exec(stem);
        var pngPath = (mB ? mB[1] + "_t_" + mB[2] : stem + "_t") + ".png";
        if (!force && new File(pngPath).exists) return "OK:" + pngPath;
        savedUnits = app.preferences.rulerUnits;
        prevDlg = app.displayDialogs;
        try { prevDoc = app.activeDocument; } catch (ePd) { prevDoc = null; }
        app.preferences.rulerUnits = Units.PIXELS;
        app.displayDialogs = DialogModes.NO;
        for (var di = 0; di < app.documents.length; di++) {
            try {
                if (app.documents[di].fullName.fsName === f.fsName) {
                    doc = app.documents[di];
                    docWasOpen = true;
                    break;
                }
            } catch (eD0) {}
        }
        if (doc === null) doc = app.open(f);
        try { doc.windows[0].minimize(); } catch (eWin) {}
        temp = doc.duplicate("psl_thumb", true);
        try { temp.windows[0].minimize(); } catch (eWin2) {}
        try { temp.mergeVisibleLayers(); } catch (eMv) {}
        var trimmed = false;
        try { temp.trim(TrimType.TRANSPARENT); trimmed = true; } catch (eTrim) {}
        if (!trimmed) {
            // 全透明/无可见像素：垫一层中性灰再合并（与保存素材逻辑一致）
            try {
                var fillL = temp.artLayers.add();
                fillL.name = "PSL_fill";
                var sc = new SolidColor();
                sc.rgb.red = 130; sc.rgb.green = 130; sc.rgb.blue = 130;
                temp.activeLayer = fillL;
                temp.selection.selectAll();
                temp.selection.fill(sc, ColorBlendMode.NORMAL, 100, false);
                temp.selection.deselect();
                fillL.move(temp.layers[temp.layers.length - 1], ElementPlacement.PLACEATEND);
                temp.mergeVisibleLayers();
                try { temp.trim(TrimType.TRANSPARENT); } catch (eT2) {}
            } catch (eGray) {}
        }
        // 缩略图控制在 120px（与保存素材一致：卡片 120px 解码快，磁盘只留一个小 PNG）
        try {
            var tw = temp.width, th = temp.height;
            var mT = Math.max(tw, th);
            if (mT > 120) {
                var sT = 120 / mT;
                var res = temp.resolution || 72;
                temp.resizeImage(Math.round(tw * sT), Math.round(th * sT), res, ResampleMethod.BICUBIC);
            }
        } catch (eRs) {}
        var pngOpts = new PNGSaveOptions();
        pngOpts.compression = 6;
        pngOpts.interlaced = false;
        var outFile = new File(pngPath);
        if (force && outFile.exists) {
            try { outFile.remove(); } catch (eRmOld) {}
        }
        temp.saveAs(outFile, pngOpts, true, Extension.LOWERCASE);
        temp.close(SaveOptions.DONOTSAVECHANGES);
        temp = null;
        if (!docWasOpen && doc !== null) {
            doc.close(SaveOptions.DONOTSAVECHANGES);
            doc = null;
        }
        if (prevDoc !== null && prevDoc !== undefined) {
            try { if (prevDoc.valid) app.activeDocument = prevDoc; } catch (eAct) {}
        }
        return "OK:" + pngPath;
    } catch (e) {
        try { if (temp !== null) temp.close(SaveOptions.DONOTSAVECHANGES); } catch (e2) {}
        try { if (!docWasOpen && doc !== null) doc.close(SaveOptions.DONOTSAVECHANGES); } catch (e3) {}
        if (prevDoc !== null && prevDoc !== undefined) {
            try { if (prevDoc.valid) app.activeDocument = prevDoc; } catch (e4) {}
        }
        return "ERR:" + e.message;
    } finally {
        try { if (savedUnits !== null) app.preferences.rulerUnits = savedUnits; } catch (e5) {}
        try { if (prevDlg !== null) app.displayDialogs = prevDlg; } catch (e6) {}
    }
}

// ------------------------------------------------------------
// 备用：读 PNG 返回 base64（file:// 缩略图不可用时的降级方案）
// ------------------------------------------------------------
function PSL_GetAsset(p) {
    try {
        var f = new File(_pslNorm(p));
        if (!f.exists) return "ERR:NO_FILE";
        f.encoding = "BINARY";
        f.open("r");
        var data = f.read();
        f.close();
        return "DATA:" + _pslB64(data);
    } catch (e) {
        return "ERR:" + e.message;
    }
}

var _PSL_B64C = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function _pslB64(input) {
    var out = "", i = 0, len = input.length;
    while (i < len) {
        var c1 = input.charCodeAt(i++) & 0xff;
        if (i === len) {
            out += _PSL_B64C.charAt(c1 >> 2) + _PSL_B64C.charAt((c1 & 0x3) << 4) + "==";
            break;
        }
        var c2 = input.charCodeAt(i++);
        if (i === len) {
            out += _PSL_B64C.charAt(c1 >> 2)
                 + _PSL_B64C.charAt(((c1 & 0x3) << 4) | ((c2 & 0xf0) >> 4))
                 + _PSL_B64C.charAt((c2 & 0xf) << 2) + "=";
            break;
        }
        var c3 = input.charCodeAt(i++);
        out += _PSL_B64C.charAt(c1 >> 2)
             + _PSL_B64C.charAt(((c1 & 0x3) << 4) | ((c2 & 0xf0) >> 4))
             + _PSL_B64C.charAt(((c2 & 0xf) << 2) | ((c3 & 0xc0) >> 6))
             + _PSL_B64C.charAt(c3 & 0x3f);
    }
    return out;
}

// ============================================================
// LUT库（beta）：选择目录 + 给当前文档添加颜色查找调整图层
// profile 数据由面板（luts.js）根据 .cube 生成并缓存为 .icc 文件；
// 这里只负责读取 cube/icc 文件并在 PS 中创建/设置 ColorLookup 调整层。
// 错误码由面板转换成中文提示，避免 JSX 中文编码差异。
// ============================================================
function PSL_PickLutFolder(initial) {
    try {
        var start = null;
        var p = _pslNorm(initial);
        if (p !== "") {
            var f = new Folder(p);
            if (f.exists) start = f;
        }
        var title = "\u9009\u62e9 LUT \u6587\u4ef6\u5939\uff08.cube\uff09";
        var picked = start ? start.selectDlg(title) : Folder.selectDialog(title);
        if (!picked) return "ERR:CANCEL";
        return "OK:" + _pslNorm(picked.fsName);
    } catch (e) {
        return "ERR:" + e.message;
    }
}

function PSL_ApplyCubeLut(cubePath, iccPath, layerName, lutLabel) {
    var layer = null;
    try {
        if (!cubePath || !iccPath) return "ERR:LUT_BAD_ARGS";
        if (!app.documents || app.documents.length < 1) return "ERR:LUT_NO_DOC";
        var doc = app.activeDocument;
        if (doc.mode != DocumentMode.RGB) return "ERR:LUT_NOT_RGB:" + String(doc.mode);
        var cf = new File(String(cubePath));
        if (!cf.exists) return "ERR:LUT_FILE_MISSING";
        var pf = new File(String(iccPath));
        if (!pf.exists) return "ERR:LUT_CACHE_MISSING";

        cf.encoding = "BINARY";
        if (!cf.open("r")) return "ERR:LUT_READ_CUBE";
        var cubeData = cf.read();
        cf.close();
        pf.encoding = "BINARY";
        if (!pf.open("r")) return "ERR:LUT_READ_ICC";
        var profileData = pf.read();
        pf.close();
        if (!cubeData || !profileData || cubeData.length < 1 || profileData.length < 1) return "ERR:LUT_EMPTY";

        var cT = charIDToTypeID;
        var sT = stringIDToTypeID;

        // 先创建空颜色查找调整层（实测 PS 2025 / 26.0 可用）
        var mk = new ActionDescriptor();
        var rf = new ActionReference();
        rf.putClass(sT("adjustmentLayer"));
        mk.putReference(cT("null"), rf);
        var usingDesc = new ActionDescriptor();
        var typeDesc = new ActionDescriptor();
        typeDesc.putEnumerated(sT("lookupType"), sT("colorLookupType"), sT("3DLUT"));
        usingDesc.putObject(cT("Type"), sT("colorLookup"), typeDesc);
        mk.putObject(cT("Usng"), sT("adjustmentLayer"), usingDesc);
        executeAction(cT("Mk  "), mk, DialogModes.NO);
        try { layer = doc.activeLayer; } catch (eLayer) { layer = null; }

        // 写入 LUT 文件数据与自定义 profile
        var sd = new ActionDescriptor();
        var sr = new ActionReference();
        sr.putEnumerated(sT("adjustmentLayer"), cT("Ordn"), cT("Trgt"));
        sd.putReference(cT("null"), sr);
        var to = new ActionDescriptor();
        to.putEnumerated(sT("lookupType"), sT("colorLookupType"), sT("3DLUT"));
        to.putBoolean(sT("dither"), false);
        to.putBoolean(sT("invert"), false);
        to.putEnumerated(sT("LUTFormat"), sT("LUTFormatType"), sT("LUTFormatCUBE"));
        to.putString(sT("name"), String(lutLabel || layerName || "LUT"));
        to.putString(sT("LUT3DFileName"), String(cubePath));
        to.putData(sT("LUT3DFileData"), cubeData);
        to.putData(sT("profile"), profileData);
        sd.putObject(cT("T   "), sT("colorLookup"), to);
        executeAction(cT("setd"), sd, DialogModes.NO);

        try {
            if (!layer) layer = doc.activeLayer;
            if (layer) layer.name = String(layerName || lutLabel || "LUT");
        } catch (eName) {}
        try { app.refresh(); } catch (eRefresh) {}
        return "OK:" + (layer && layer.name ? layer.name : String(layerName || "LUT"));
    } catch (e) {
        if (layer) { try { layer.remove(); } catch (eRm) {} }
        return "ERR:LUT_APPLY:" + String(e.message || e);
    }
}

// 把当前打开的文档导出成一张小尺寸 JPEG，供 LUT 库做预览底图。
// 只操作文档副本，不修改用户正在编辑的原文档；没有文档/非 RGB 时返回错误码，由面板回退到默认人像。
function PSL_ExportLutReference(outPath, maxW, maxH) {
    var dup = null;
    var orig = null;
    var prevDialogs = app.displayDialogs;
    try {
        if (!outPath) return "ERR:LUT_REF_BAD_ARGS";
        if (!app.documents || app.documents.length < 1) return "ERR:LUT_NO_DOC";
        orig = app.activeDocument;
        if (orig.mode != DocumentMode.RGB) return "ERR:LUT_NOT_RGB:" + String(orig.mode);
        var ow = orig.width.as("px"), oh = orig.height.as("px");
        if (!ow || !oh) return "ERR:LUT_REF_EMPTY";
        var mw = Number(maxW) || 480, mh = Number(maxH) || 480;
        if (mw < 32) mw = 32;
        if (mh < 32) mh = 32;
        var scale = Math.min(mw / ow, mh / oh);
        if (scale > 1) scale = 1;
        var tw = Math.max(1, Math.round(ow * scale));
        var th = Math.max(1, Math.round(oh * scale));

        var outFile = new File(String(outPath));
        try {
            if (outFile.parent && !outFile.parent.exists) outFile.parent.create();
        } catch (eMk) {}
        try { if (outFile.exists) outFile.remove(); } catch (eRm) {}

        app.displayDialogs = DialogModes.NO;
        dup = orig.duplicate("__mumu_lut_ref__", true);
        app.activeDocument = dup;
        try { dup.flatten(); } catch (eFlat) {}
        // 16/32 位 RGB 文档 JPEG 直接保存可能失败，副本统一转 8 位（不动原文档）
        try { if (dup.bitsPerChannel != BitsPerChannelType.EIGHT) dup.bitsPerChannel = BitsPerChannelType.EIGHT; } catch (eBits) {}
        if (tw !== Math.round(ow) || th !== Math.round(oh)) {
            dup.resizeImage(UnitValue(tw, "px"), UnitValue(th, "px"), orig.resolution, ResampleMethod.BICUBIC);
        }
        var opt = new JPEGSaveOptions();
        opt.quality = 9;
        opt.embedColorProfile = false;
        opt.formatOptions = FormatOptions.STANDARDBASELINE;
        dup.saveAs(outFile, opt, true, Extension.LOWERCASE);
        try { dup.close(SaveOptions.DONOTSAVECHANGES); } catch (eClose) {}
        dup = null;
        try { app.activeDocument = orig; } catch (eAct) {}
        app.displayDialogs = prevDialogs;
        return "OK:" + _pslNorm(outFile.fsName);
    } catch (e) {
        try { if (dup) dup.close(SaveOptions.DONOTSAVECHANGES); } catch (eC) {}
        try { if (orig) app.activeDocument = orig; } catch (eA) {}
        try { app.displayDialogs = prevDialogs; } catch (eD) {}
        return "ERR:LUT_REF_EXPORT:" + String(e.message || e);
    }
}
