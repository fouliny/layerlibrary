# BUILD.md · MuMu助手 工程交接文档

> **这份文档是给 AI/开发者接手项目用的，不是给人看的宣传页。**
> 目标：任何人（或任何模型）读完这一篇，能立刻定位代码、安全改动、正确构建发布，且不踩已知的坑。
> 面向用户的介绍看 `README.md`；本文只讲"它怎么运作、改动要注意什么"。

**项目一句话**：一个跑在 Adobe Photoshop 里的 CEP 扩展，把磁盘文件夹当素材库（分类=文件夹、素材=文件），提供秒开浏览、一键插入画布、插到人物后方、SMB 远程同步、自动更新。

**当前版本**：`33.7.1`（真源：`version.json`，由 `scripts/bump-version.ps1` 同步到各代码文件）

---

## 0. 接手先做这 5 件事

1. `git log --oneline -5` 看最近改了什么；`git status` 确认工作区干净。
2. 读 `JSX/hostscript.jsx` 顶部 60 行（常量、`_pslNorm`、版本号）。
3. 读 `main.js` 开头 120 行（`NODEIO` 通道、常量、状态结构）。
4. `node --check main.js` 确认当前代码语法是通过的（这也是你改完之后必须跑的）。
5. 需要动 PS 侧逻辑时，先看第 8 节"版本与热重载"，否则你的改动在 PS 里永远不会生效。

---

## 1. 运行形态（必须先建立的认知）

CEP 扩展是**双进程双层**结构，绝对不要把它当成一个普通网页：

| 层 | 文件 | 跑在哪 | 能力 |
|---|---|---|---|
| 面板层（前端） | `index.html` / `main.js` / `styles.css` | CEF 渲染进程（有 DOM、有 localStorage、**有 Node**） | 界面、渲染、索引、状态、网络 |
| 宿主层 | `JSX/hostscript.jsx` | Photoshop 主线程的 ExtendScript（ES3 语法） | 操作文档/图层、读写文件、选主体 |

两层通过 `evalScript` 字符串桥通信，**宿主层是同步阻塞 PS 主线程的**。任何"让 PS 遍历成千上万文件"的做法都会让 PS 卡死——这正是 v32.3.0 性能重构的起因（详见第 6 节）。

`manifest.xml` 已开启：`--enable-nodejs`、`--mixed-context`、`--allow-file-access-from-files`、`--disable-web-security`、`--allow-file-access`。
→ 前端可以直接 `require('fs')`，缩略图可以直接 `file://` 加载。删这些参数会同时破坏素材扫描与缩略图秒开，别动。

---

## 2. 文件清单与职责

```
CSXS/manifest.xml        CEP 清单：入口、面板尺寸、图标、CEF 参数、PS 版本范围（CSXS 9~13）
JSX/hostscript.jsx       宿主脚本：PS 文档操作、文件搬运、SMB 同步、缩略图生成、画笔操作、LUT（PSL_ApplyCubeLut / PSL_PickLutFolder / PSL_ExportLutReference）
index.html               面板骨架：素材库/画笔库/LUT库三个板块、工具栏、分类栏、网格、右键菜单、弹窗
main.js                  面板逻辑：状态、扫描、渲染、同步、更新；同时暴露 window.__mumuBridge 给独立板块
styles.css               样式
brushes.js / brushes.css 画笔库（beta）板块逻辑与样式
luts.js / luts.css       LUT库（beta）板块逻辑与样式（扫描/解析 .cube、生成 ICC、预览、点击应用）
images/lut-default-preview.jpg  LUT 预览默认人像样片（360×240 JPEG，无文档/非 RGB/导出失败时兜底）
brush-abr.js / brush-shared.js / vendor/ag-psd-abr.js  ABR 解析、共享画笔同步
images/                  面板图标（明/暗两套 PNG）
releases/                打包产物（.gitignore 忽略；只留最近 3 个，其余在 _archive/）
temp/                    临时调试脚本目录，用完即删；不入仓库、不进包
build-release.bat        打包（读版本号 → 生成 zip）
publish-release.ps1      发布（建 GitHub Release + 上传附件）
一键部署MuMu助手.bat       Windows 客户端安装（复制 + 写注册表）
一键部署MuMu助手.command   macOS 客户端安装（复制 + defaults write）
README.md                用户向说明，**同时是 Release 文案的数据源**
BUILD.md                 本文（不进发布包）
```

`.gitattributes` 锁定 `*.command` / `*.sh` 为 LF，别用会转 CRLF 的编辑器改它们。

---

## 3. 数据存在哪（四处，别搞混）

| 位置 | 内容 | 谁写 | 说明 |
|---|---|---|---|
| `localStorage["ps_layer_library_v1"]` | 完整 state：`{categories, items, trash}` | 前端 `saveState()` | 约 400KB（1200 素材时）。**配额写满会丢数据**，见 9.1 |
| `localStorage["ps_layer_library_settings_v1"]` | 设置：素材根目录、点按模式、卡片尺寸、主题、排序、远程路径 | 前端 `saveSettings()` | 很小 |
| `localStorage["ps_layer_library_scan_index_v1"]` | 指纹索引 `{路径: "mtime:size"}` | 前端 `saveScanIndex()` | **跨会话增量扫描用**，键必须与 item.id 同形态（正斜杠） |
| `<素材根>/.mu_index.json` | 数据索引：分类顺序、素材元数据、手动排序 | 前端 `scheduleIndexWrite()` → 宿主 `PSL_WriteIndex` | **随库走**：U 盘拷库、换机后排序/加星不丢 |
| `<psd 同名>.meta.json` | 单条素材的 kind/name/createdAt/star | 宿主 `PSL_WriteMeta` | 随文件搬移，重命名/加星会同步改它 |
| `<配置目录>/settings.json` | 设置：素材根目录、主题、远程路径、`lutDir` 等 | 前端 `saveSettings()` / `bridge.setSetting` | Windows 在 `%APPDATA%\MuMuHelper\settings.json`，macOS 在 `~/Library/Application Support/MuMuHelper/settings.json` |
| `<LUT 目录>/.mumu-lut-cache/profiles/lut_<hash>_<size>.icc` | 由 `.cube` 生成的 Photoshop 颜色查找 profile 缓存 | 前端 `ensureProfileFile()` | 放在 LUT 目录内隐藏文件夹（扫描自动跳过）；文件名 hash 含 `item.key + size + mtimeMs`，源 `.cube` 更新后自动失效；清理缓存只删 `.mumu-lut-cache`，不改原 `.cube` |
| `<LUT 目录>/.mumu-lut-cache/ref/current.jpg` | 当前打开的 PS 文档导出的缩小预览底图（最长边 ≤480 JPEG） | 宿主 `PSL_ExportLutReference()` / 前端 `captureCurrentReference()` | 同样位于 LUT 目录内隐藏文件夹；只在预览时读取，不动原文档；`lutPreviewMode`（`auto`/`default`）存在 `settings.json` |
| `<LUT 目录>/.mumu-lut-order.json` | LUT 分组自定义顺序 `{v:1, groups:[...]}` | 前端 `saveGroupOrder()` | 隐藏文件，扫描会跳过；分组拖动排序/重命名后写入，重启面板/重扫按它恢复顺序；读不到时回退 localStorage `mumu_lut_order_v1_<dirHash>` |

**真相优先级**：磁盘 > `.mu_index.json` > localStorage。
localStorage 是缓存与快速启动层，磁盘永远是真相；索引对不上时以扫描结果为准。

缩略图命名（两套规则，扫描时都要认）：
- 规则 A（本库绝大多数）：`X_t.png`，对应素材 `X.psd`
- 规则 B（新保存生成）：`X_t_<时间戳>.png`，对应 `X_<时间戳>.psd`。新保存时 `_pslUniquePair()` 让 PSD 与 PNG 共用同一个时间戳；扫描优先精确匹配，历史 PSD/PNG 差 1~2ms 时只接受容差（1000ms）内最近的一张，**绝不拿同前缀任意一张**（否则会显示成别的素材的缩略图）

**所有路径统一为正斜杠**（`D:/素材/xx.psd`），与宿主 `_pslNorm()` 完全一致。
历史上混进过反斜杠版本，会造成 id 对不上 → 每条素材被判"删除+新增" → 手动排序丢失、指纹全失配。`migrateState()` 里 `fixPathKeys()` 会一次性修平，`loadScanIndex()` 会修指纹键。**新代码一律产出正斜杠。**

---

## 4. 两层通信约定（改代码前必须遵守）

- 前端发起：`rawEval(code, timeoutMs)` → 返回原始字符串；`evalScript()` 在其上加约定：
  - 宿主返回 `"OK:..."` → 视为成功，`payload()` 去掉前缀
  - 宿主返回 `"ERR:msg"` → 抛 `Error(msg)`
  - 返回 `undefined`/空 → 抛"宿主脚本无返回值（函数可能不存在）"
  - 默认超时 `_EVAL_TIMEOUT = 15000`；长任务（插到人物后方、同步）显式传更大值
- 宿主侧：**每个 `PSL_*` 函数都必须自己 try/catch，永不抛到桥外**，统一 `return "OK:..."` / `return "ERR:..."`。
- 所有字符串参数用 `esc()` 转义（已处理 `\ ' \r \n \t`，其中换行必须转义，否则生成的 JSX 字面量断行 → 语法错误 → 整条链路失效）。**LUT 板块的 `luts.js` 用 `escJs()` 还会把非 ASCII 字符转成 `\uXXXX`**：真实 LUT 文件名多是中文，ExtendScript 对源码编码敏感，直接塞中文可能乱码导致找不到文件；`PSL_ApplyCubeLut` / `PSL_PickLutFolder` 只收转义后的 ASCII 字面量，错误也统一返回 `ERR:LUT_*` 英文错误码，由前端 `mapHostError()` 映射中文，不在 JSX 里写中文提示。
- ExtendScript 是 ES3：不能用 `let/const`、箭头函数、模板字符串、`forEach`（用 for 循环）。`main.js` 是普通 ES2017+，不受限。

---

## 5. 状态模型（localStorage 里的 state）

```js
state = {
  categories: [{ id, name, dir, order }],        // dir = 磁盘文件夹名（可能被 safeDirName 规范化）
  items:      [{ id, name, file, thumb, kind, categoryId, starred, order, createdAt, size, fp }],
  trash:      [{ ...同上, fromCatId, fromCatName, deletedAt }]
}
```

- `id === file`（绝对路径）。**搬移文件时必须同步改 id**，否则下次扫描会把旧 id 判删除、新 id 判新增，表现是"素材消失又出现 + 排序丢失"。见 `moveItemFiles()`。
- `order` 是手动排序权重（数字），`starred` 置顶。两者都是用户资产，**任何重构都不能丢**。
- `migrateState()` 每次启动跑一遍：补齐字段、去重、合并重复分类、剔除假缩略图条目、统一路径。它只在真的改了东西时才 `saveState()`（`dirty` 标志）。

---

## 6. 扫描：两条通道（核心设计，改动重点）

**问题背景**：老实现让 PS 主线程枚举 + stat 2669 个文件，分 60 条一片、每片让出 30ms，共 45 轮 evalScript，耗时 3~5 秒，全程占着 PS。1200 素材就已经这么慢。

**现状**：v32.3.0 起优先走 Node 直读文件系统，PS 链路仅作兜底。

```
runBackgroundSync()            ← 分发器
├─ runBackgroundSyncNode()     ← NODEIO 可用时走这条（几乎全部情况）
└─ runBackgroundSyncPS()       ← 老链路：PSL_ScanBegin + PSL_ScanStep 分片（SCAN_BUDGET=60 / SCAN_GAP_MS=30）
```

两条通道**产出完全相同的行格式**，下游零差异：

```
catName:::file:::thumb:::kind:::name:::createdAt:::size:::fingerprint:::star
```

Node 通道函数（都在 `main.js` 的 Node 区块内）：
- `nodeEntries(dir)` 列目录，兼容老 CEP 的 Node（不支持 `withFileTypes` 时回退 `statSync`）
- `nodeReadMeta(dir, base)` 读 `.meta.json`（**只在指纹变化时调用**）
- `nodeScanCategory(dir, catName, lastIdx, out)` 单分类扫描；用 `psdStems`/`psdPrefix`/`thumbPrefix`/`nameSet` 做 O(1) 缩略图配对
- `nodeScanLibrary(root, mode, lastIdx)` 全库扫描，返回 `{added, modified, deleted, newIdx, seen, unreadable}`
- 指纹：`Math.floor(st.mtimeMs) + ":" + st.size`（与 PS 的 `getTime()+length` 等价）
- `unreadable[]`：本轮读不出的分类**不判删除**，防网络瞬断导致整类素材蒸发

下游：`parseScanLine()` → `applyItemsDelta()` / `applyTrashDelta()`（先删后建，避免幽灵对象）。

实测（1200 素材 / 2669 文件）：全量 **267ms**，日常增量 **26ms**，不碰 PS 主线程。
遇到"扫描没反应"先看 `NODEIO` 是否为 null（顶层 try/catch 里 `require('fs')` 失败会置 null），nul 时会自动回落 PS 链路。

**校验视图**：`verifyView()` 用 `fs.existsSync` 同步判断，**不要**改回分片桥接。

---

## 7. 关键业务流程（改之前先读对应函数）

### 7.1 启动时序
`init()` → `loadSettings` → `applyModuleVisibility()` + `switchMode("assets")`（隐藏关闭模块的标签，不加载其代码）→ `loadState` → `migrateState` → `loadScanIndex` → 先渲染（此时用 localStorage + `.mu_index.json`，**秒开**）→ `loadEnabledModules()`（只加载 `brushEnabled` / `lutEnabled` 为 true 的模块 CSS/JS）→ `ensureHost()` → `whenIdle(() => runBackgroundSync(), 2000)`（首次交互或最多 2 秒后才跑后台校正）。
**渲染绝不能等扫描**，这是"秒开"的关键；扫描只做后台校正。画笔库、LUT库默认开启；全局设置里关闭后重开面板不会请求/执行它们的 JS/CSS（`brushes.js` 约 200KB、`luts.js` 约 86KB、`vendor/ag-psd-abr.js` + `brush-abr.js` + `brush-shared.js` 约 424KB），两个都关时启动只加载素材库核心。

### 7.2 保存素材
选中图层 → `saveCurrentLayers()` → **先弹命名框**（`PSL_SelectedNames()` 取默认名 → `nativeInput()` 让用户改，清空=保持默认，取消=不入库）→ 宿主 `PSL_CaptureSelected(dir, nameOverride)` 存 PSD + 缩略图（120px）+ `.meta.json` → 前端立即插入条目（不等扫描）→ 后台扫描校正。

命名相关约定（改这块别漏）：
- `nameOverride` 为空串 = 用图层原名，是合法状态，不是"没传"。
- 名字同时决定**文件名**（`L_<安全化名字>.psd` + `_t.png`）和**卡片显示名**；重名由 `_pslUniqueFile` 自动加后缀，显示名不跟着变。
- 文件名安全化在宿主 `_pslSafeName()`（去 Windows 非法字符、截 50 字符），前端不要自己拼文件名。

### 7.3 插入素材
`insertItem()` → 宿主 `PSL_InsertLayer(path)`：
- PSD：打开源文档 → 顶层整理为单一组（多层）或直接用该层（单层）→ `duplicate` 到目标文档 → 整体居中 → 关闭源文档
- 图片：`Plc `（置入为智能对象，不栅格化）
失败会 `return "ERR:..."`，前端 toast。

### 7.4 插入到人物后方（`PSL_InsertBehindSubject`，最容易被改坏的功能）
流程：插入 → 隐藏插入层 → **把活动图层切到文档最底层（带锁背景层）** → PS「选择主体」→ 反选 → 给插入层加图层蒙版（显示选区）→ 显示插入层 → 取消选区。

四个必须知道的点：
1. **「选择主体」对隐藏图层不可用**（菜单变灰，报"命令当前不可用"）。所以切活动图层这一步不能省。
2. 「选择主体」是**录制动作**形态：`setd` 动作 + `autoCutout` 对象（内含 `SmpI`），不是直接 `executeAction("autoCutout")`。代码里保留三种写法依次兜底。
3. **蒙版是否成功只看"动作有没有抛错"**，不要用 `layer.layerMask` 反查——图层组（LayerSet）上该属性在部分版本返回 null，会把成功误判成失败，然后重复加蒙版，PS 回"不能完成命令，因为程序错误"。
4. 全流程写日志 `%TEMP%\_mumu_behind.log`（覆盖写，含 hostscript 版本、PS 版本、每步结果）。排查此功能**先读这个文件**。

依赖 PS CC 2018（19.0）以上，`parseInt(app.version) < 19` 直接返回明确错误。

### 7.5 回收站
删除 = 文件搬进 `<根>/_回收站/`（不销毁）；`TRASH_DIR="_回收站"`，视图标识 `TRASH_VIEW="__trash__"`。

⚠ 性能约束（v32.3.14）：删除**只允许一次宿主调用**（`PSL_TrashAsset(root, psd, thumb)` 内部把"建目录 + 搬主文件 + 搬缩略图"做完），界面侧用 `removeCardNode()` 只摘掉那一张卡，**不要恢复成 `renderAll()`**——1200 条库里重建整个网格就是"删除卡半秒"的根因。还原/换分类同理走 `PSL_MoveAssetWithThumb()`。摘卡后必须清 `_viewCache` 并把 `_gridCacheKey` 置空，否则"删除→还原"会命中缺卡的旧节点缓存。
普通扫描与回收站扫描**共享同一份指纹索引**，删除结算必须按路径前缀过滤，否则两边互相把对方判"消失"。

### 7.6 远程同步（SMB）
`syncRemoteSmb()` → 宿主 `PSL_SyncRemoteSmb`，带进度文件轮询（`PSL_ReadSyncProgress`）。
先比对根目录 `.mu_index.json` 指纹，只复制变化的文件；同步完重建索引并跳转到有新素材的分类。

### 7.7 打开/切库
新库带 `.mu_index.json` → `quickAlignNewLibrary()` 直接读索引秒渲染，后台再按磁盘校正；索引缺失/损坏返回 -1，回退全量枚举。
跨平台/换机时索引里的绝对路径必然失配，这类条目**不补全**（否则出现点不开的幽灵素材），交给扫描重建。

### 7.8 LUT库（beta，v33.5.0 起；v33.6.0 补管理能力与缓存迁移；v33.6.1 加预览/名称显示切换）
只支持 `.cube` 3D LUT（`.3dl` / `.look` 直接忽略，1D `.cube`、非 0–1 输入范围、网格不在 2–255 会返回可读错误）。

**扫描与状态**（`luts.js`）
- `resolveInitialDir()`：优先读设置里的 `lutDir`；为空时尝试 `D:\LUT` / `D:/LUT` 和 `~/LUT`，命中就写回 `lutDir`。
- `scanLutDir(dir)`：递归最多 8 层，跳过以 `.` 开头的隐藏文件/目录（因此 `.mumu-lut-cache` 和 `.mumu-lut-order.json` 不会被当成分组或 LUT）、跳过空 `.cube`，按文件名排序；相对子目录即分组名（根目录分组为空串）；只收 `.cube`（大小写不敏感）。
- 状态：`state = { dir, items, itemByKey, groups, group, query, previews, activeKey, loaded, loading, lastError, applyingKey, groupOrder, cardSize, ... }`；`ALL_GROUP = "__all__"`（不是空串）。
- 分组顺序：`loadGroupOrder()` 在初始化/切换 LUT 目录时读 `<LUT 目录>/.mumu-lut-order.json`（失败回退 localStorage `mumu_lut_order_v1_<hash(dir)>`）；`rebuildGroups()` 先按 `state.groupOrder` 过滤出当前存在的分组，新出现分组再按名称排在后面；**不要每次重建都按字母重排，否则用户拖好的顺序会乱跳**。`reorderLutGroup(dragId, refId, before)` 只调整显示顺序并写文件，不移动磁盘文件夹。
- 分组交互：宽面板左侧 `#lutSideList` 的 `.lut-group-item` 支持 HTML5 拖拽（仅真实分组，`全部 LUT` 固定最上不可拖/不可作为落点，drop 时按目标行上下半区决定 before/after）；侧栏和窄面板下拉 `#lutGroupMenu` 都支持右键 `#lutGroupCtxMenu` →「重命名分组…」以及 hover 时的小铅笔 `.lut-group-edit`。`renameLutGroup(groupId)` 用 `bridge.askText` 输入新名字（嵌套分组如 `a/b` 只改最后一级目录名），校验非法字符 / Windows 保留名 / 点开头 / 目标冲突后 `fs.renameSync` 重命名真实文件夹；若为仅大小写改名则走临时名两步 rename；同步更新 `state.group`（当前选中分组或子分组）、`state.groupOrder`（保持原位置）并重新扫描。
- 卡片删除：`#lutGrid` 上的 `.lut-card` 右键弹 `#lutItemCtxMenu` →「删除 LUT…」；`deleteLutItem(item)` 先 `bridge.askConfirm`（标题「删除 LUT」），确认后 `fs.unlinkSync(item.path)` 直接删除 `.cube` 原文件，同时删掉该 LUT 对应的 profile 缓存文件（`profileCachePathFor(item)`），更新 `state.items/itemByKey/previews/activeKey`，重建分组；若当前分组已空则回到「全部 LUT」。**只删 `.cube` 原文件和对应缓存，不删分组文件夹**；正在应用中的 LUT 禁止删除。
- 缩略图大小：底部 `#lutSizeRange`（80–260，step 4，默认 120）→ `applyLutCardSize()` 写 `#lutGrid` CSS 变量 `--lut-card-min` 并把值存 `localStorage["mumu_lut_thumb_size_v1"]`；`.lut-grid` 列宽用 `minmax(var(--lut-card-min, 122px), 1fr)`。
- 显示方式（v33.6.1）：工具栏 `#lutViewToggles` 两个互斥按钮「预览 / 名称」（`data-lut-view="preview|name"`），`state.viewMode` 存 `localStorage["mumu_lut_view_mode_v1"]`（默认 `preview`）。`setViewMode(mode, persist)` 写偏好、切换 `lutView.name-mode` / `lutGrid.name-only`、重绘卡片；`buildCard()` 在名称模式不创建 `.lut-preview`，只渲染 `.lut-meta > .lut-name`（卡片加 `.name-only`，紧凑多列列表，长名称换行）；名称模式不调用 `ensureReferenceForVisible()` / `captureCurrentReference()`，`observeCards()` / `schedulePreview()` / `processPreviewQueue()` 均提前返回，避免白算预览图和导出当前文档；点击名称卡片仍走 `applyLut()`。切回预览时重绘卡片并调用 `ensureReferenceForVisible(false)` 刷新底图。名称模式通过 CSS 隐藏 `#lutRefBtn` 与 `.lut-size-row`，底栏提示改成「名称显示 · 点击 LUT 给当前文档添加颜色查找图层」；`updateReferenceUI()` / `lutRefStatus` 也同步说明当前不加载预览图。
- UI：第三个 tab 为 `button.mode-tab[data-mode="luts"]`；`index.html` 里 `#lutView` / `#lutSide` / `#lutGrid` / `#lutSetMask` / `#lutGroupCtxMenu` / `#lutItemCtxMenu` 等。**模式切换统一由 `main.js` 的 `switchMode()` 负责**（v33.7.0 起；支持 `assets` / `brushes` / `luts`，切 body `mode-lut` / `mode-brush`），它调用 `window.MumuBrushLibrary.setVisible(isBrush)` / `window.MumuLutLibrary.setVisible(isLut)`；`brushes.js` 与 `luts.js` 自己都不绑 tab 点击。顶部标签、全局设置按钮、板块设置按钮 `.module-settings-btn` 的样式已统一在 `styles.css`，这样不加载 `brushes.css` / `luts.css` 时公共 UI 仍正常。

**解析与 ICC 生成**
- `parseCubeText()`：读 `LUT_3D_SIZE`、`DOMAIN_MIN/MAX`，跳过 `TITLE` / `LUT_*` 等关键字行；数据行必须齐全（`n³` 行 × 3 通道）；仅支持 0–1 domain。默认用 `require("buffer").Buffer`，**不要假定 CEP 页面一定有全局 `Buffer`**。
- `buildPsProfile(cube, lutLabel, BufferCtor)` 生成 Photoshop 能直接当 `profile` 用的 ICC：`ADBE`、版本 `0x04000000`、类 `link`、`RGB `→`RGB `、D50，tags `desc` / `cprt` / `pseq` / `D2B0`；`D2B0` 内为 `mpet`（24 字节头）+ `clut`（28 字节头 + float32 BE 数据）。**轴序是这里最容易改错的地方**：`.cube` 文件行序 R 变化最快（`idx = r + g*n + b*n*n`），ICC CLUT 要求 B 变化最快、G 中间、R 最慢，所以写 profile 的循环是 `for r { for g { for b { read (r + g*n + b*n*n)*3 } } }`；预览 `makeLutPreview()` 读 `.cube` 时也按同一行序做三线性插值。脚本曾用 17/21/32/33 格真实文件验证输出与理论值一致。
- `ensureProfileFile(item)`：缓存到 `<LUT 目录>/.mumu-lut-cache/profiles/lut_<hashStr(key|size|mtimeMs)>_<size>.icc`（v33.6.0 起不再写到 C 盘配置目录；`lutCacheRootDir()` / `lutCacheDir()` / `lutRefDir()` 都从 `state.dir` 派生）；已存在且 >128 字节直接复用，否则重新解析 `.cube` 生成并以 `.tmp` → `rename` 写入。**不要把缓存名简化成只按文件名**，否则替换/修改同名 `.cube` 后会继续用旧 profile。设置里「清理缓存」的 `clearLutCache()` 删除整个 `<LUT 目录>/.mumu-lut-cache`（profiles + ref，可再生），**不能删 `<LUT 目录>/.mumu-lut-order.json` 或 `.cube`**。
- 旧缓存迁移：`migrateLegacyLutCache()` 在初始化（已确定 `lutDir`）和切换 LUT 目录后调用，把旧版 `<配置目录>/lut-cache/*.icc` 复制到新 `profiles` 目录后递归删除旧 `lut-cache` 与旧 `lut-ref` 文件夹；不碰配置目录里的 `settings.json`、画笔目录等其他内容。

**点击应用**（`applyLut()` → 宿主 `PSL_ApplyCubeLut(cubePath, iccPath, layerName, lutLabel)`）
1. 校验参数 → 有文档（`LUT_NO_DOC`）→ 文档为 RGB（`LUT_NOT_RGB:<mode>`）→ `.cube` 存在（`LUT_FILE_MISSING`）→ `.icc` 存在（`LUT_CACHE_MISSING`）。**无文档检查必须在文件存在之前**，用户没开文档时应提示先开文档，而不是报缓存文件不存在。
2. 以 `BINARY` 读 cubeData 和 profileData，空文件返回 `LUT_EMPTY`。
3. ActionManager 先 `Mk ` 创建空的 `colorLookup` 调整层（`colorLookupType = 3DLUT`），再 `setd` 写目标层：`lookupType=3DLUT`、`dither=false`、`invert=false`、`LUTFormat=LUTFormatCUBE`、`name=lutLabel`、`LUT3DFileName= cubePath`、`LUT3DFileData=cubeData`、`profile=profileData`（`T   ` 对象类为 `colorLookup`）。这是 PS 2025 / 26.0 真机验证过的序列；`LUT3DFileData` 和自定义 `profile` 必须一起写，PS 才会把该 LUT 挂到调整层上。
4. 把层名设为传入的 `layerName`（显示为卡片名），`app.refresh()`，返回 `OK:<层名>`；任何异常都尝试 `layer.remove()` 回滚并返回 `ERR:LUT_APPLY:<message>`。
5. 前端 `mapHostError()` 把上述错误码映射成中文 toast；成功后 `state.activeKey = item.key` 高亮卡片，并刷新设置里的缓存统计。

**预览（v33.5.1 改为真实照片底图）**
- 预览优先级（`lutPreviewMode` 默认 `"auto"`）：进入 LUT 库 / 点顶栏 `#lutRefBtn`（「当前图片」）时，`ensureReferenceForVisible()` 先让默认人像作为快速兜底，同时异步 `captureCurrentReference()` 调宿主 `PSL_ExportLutReference(outPath, 480, 480)` 把当前 PS 文档导出缩小 JPEG 到 `<LUT 目录>/.mumu-lut-cache/ref/current.jpg`；成功则 `extractRefFromImage()` 用 canvas 缩到最长边 `PREVIEW_MAX=180` 并替换预览底图。无文档（`LUT_NO_DOC`）、非 RGB（`LUT_NOT_RGB`）、空白/导出失败、尚未设置 LUT 目录一律静默回退默认人像，并在设置状态里显示原因（手动点「当前图片」时 toast 提示）。
- `PSL_ExportLutReference` 只操作 `doc.duplicate(name, true)` 副本：副本 `flatten()`、16/32 位转 8 位、按最长边 ≤480 等比 `resizeImage(BICUBIC)`、`JPEGSaveOptions(quality 9)` 保存；`app.displayDialogs=NO` 并在结束/异常恢复，原文档尺寸/图层/激活状态不变。**不要为了预览去修改用户当前文档**（改尺寸/拼合图层/颜色模式都不行）。
- 默认人像 `images/lut-default-preview.jpg` 是随包内置的 3:2 人像样片（360×240）；加载失败（`onerror` / canvas 被污染）才会退到 `makeSyntheticReference()` 的内置色块兜底（现在仅应急，不再直接展示色块）。`DEFAULT_REF_URL` 可被测试钩子 `__MUMU_LUT_DEFAULT_REF_URL__` 覆盖。
- 卡片比例会跟随底图：`applyReferenceData()` 把 `th/tw` 写入 `#lutGrid` 的 CSS 变量 `--lut-preview-pad`（夹在 52%–160%），`.lut-preview` 用 `padding-bottom: var(--lut-preview-pad, 66.67%)`；竖构图当前文档会显示更长的卡片。换底图时 `resetPreviewsForNewReference()` 清 `state.previews`、移除卡片里的旧 `<img>`/错误节点并重观察可见卡片，不重建整个网格，保持滚动位置。
- 缓存底图 hash（`state.currentRefHash`）：同一文档重复进入 LUT 或点刷新时，导出 JPEG 字节 hash 相同则跳过重建预览，避免卡片闪烁；如果文档修改/切换后 hash 变化才刷新。`state.captureVersion` 用于用户切到「默认人像」时作废还在导出的旧请求。
- 预览渲染：`makeLutPreview()` 对底图每个像素做三线性插值（`.cube` 行序 R 最快）后 `canvas.toDataURL("image/jpeg", 0.84)`。网格仍用 `IntersectionObserver`（root `#lutGrid`，`rootMargin: "140px 0px"`）懒加载、每 12ms 生成一张；`_refData` 未就绪时 `processPreviewQueue()` 每 30ms 等待，不闪色块；解析/预览失败显示「无法预览」+ title。
- 设置/UI：`#lutRefStatus` 显示当前预览来源和失败原因；`#lutPreviewCurrentBtn` / `#lutPreviewDefaultBtn` 切换 `auto` / `default` 并写 `lutPreviewMode`；顶栏 `#lutRefBtn` 在 `refSource === "current"` 时加 `.ref-current` 高亮，在 `<=360px` 宽度下隐藏文字只留图标。底部 `#lutFooterTip` 同步显示「预览图：当前打开的图片 / 默认人像 / 内置色图」。

**设置弹窗**
- `#lutSettingsBtn` → `openLutSettings()` 显示 `#lutSetMask`；目录输入 `#lutSetDir` 在 change/Enter 校验并写 `lutDir` 后重扫；「浏览」调 `PSL_PickLutFolder`（ExtendScript `Folder.selectDialog`，返回 `OK:<路径>` / `ERR:CANCEL`）；「打开目录」走 `bridge.openFolder`。
- `#lutCacheSummary` / `#lutCachePath` 展示缓存统计与位置（`#lutCachePath` 显示 `<LUT 目录>/.mumu-lut-cache`，统计只算 `profiles` 里的 `.icc`）；`clearLutCache()` 先 `askConfirm`，删除整个 `.mumu-lut-cache` 隐藏缓存目录，**绝不碰原始 `.cube` 和 `.mumu-lut-order.json`**；清空后摘要显示「尚未生成转换缓存」。
- 缩略图大小滑块放在 LUT 底部固定栏（`.lut-footer` 分两行：预览提示 + `.lut-size-row`），复用画笔库滑块交互；底部区域高度比之前略高。

---

## 8. 版本与热重载（最容易白改的地方）

ExtendScript 的全局环境在 PS 进程内**一直存活**，重开面板不会重新编译 `hostscript.jsx`。所以：

- `PSL_SCRIPT_VERSION`（hostscript）与 `REQUIRED_SCRIPT_VERSION`（main.js）**必须同步**。
- `ensureHost()` 启动时探测 `PSL_Ping` → `PSL_Version()` 拿版本 → 若 `REQUIRED > 实际`，用 `$.evalFile` 重新加载 JSX。
- **只要动了 `hostscript.jsx`，就必须升版本号**，否则 PS 里跑的还是旧函数（表现为"功能没实现"或"函数不存在"）。
- 面板设置底部有 `MuMu助手 vX · 已连接 PS（脚本 vY）`，两个号必须一致——这是判断"改动是否真的加载了"的第一手证据。
- 兜底：彻底退出 PS 再打开，也会重新编译。版本号没升时只能靠这个。

当前约定：**改代码就自动升 Patch 位，不打包、不发布**；打包与发版等用户明确要求。

版本号需要同步的位置（4 处，**统一由脚本改，不要手改**）：

```
pwsh -File scripts\bump-version.ps1 -Version 32.3.16
pwsh -File scripts\check-version.ps1
```

| 位置 | 说明 |
|---|---|
| `version.json` | 唯一真源（打包脚本读它，`check-version.ps1` 拿它比对） |
| `JSX/hostscript.jsx` → `PSL_SCRIPT_VERSION` | 面板启动时据此判断要不要重载宿主脚本 |
| `main.js` → `REQUIRED_SCRIPT_VERSION` | 面板判断是否重载宿主脚本 |
| `CSXS/manifest.xml` → `ExtensionBundleVersion` + `Extension/Version` | CEP 元信息，排查"装的是哪版" |
| `README.md` 徽章 + `📜 更新历史` 首条 | Release 文案从这里自动提取（徽章由脚本改，历史手写） |

---

## 9. 已知的坑（踩过的，别再踩）

### 9.0 面板输入法：不要在 CSS/JS 里修，走宿主原生输入
CEP(CEF) 在 Windows 上会**永久性**丢失输入法上下文：英文、空格正常，中文不出字，拼音候选框也不弹。实测结论（v32.3.5→v32.3.9 共五版验证）：

- 换新 input 节点（`cloneNode` 替换）、显式 `blur()`+`focus()`、`composition` 守卫、`document.hasFocus()` 轮询、吞键检测后重建输入框 —— **全部无效**；
- `location.reload()` 重载整个面板 —— **也无效**（只重建页面，重建不了 Chromium 那层 IME/TSF 绑定，问题在窗口级）；
- 唯一 100% 可靠通道：宿主 ExtendScript 的 `prompt()`（`PSL_Prompt`），它弹的是 PS 自己的窗口，走 Windows 原生输入法。

所以当前实现（**不要退回 HTML 输入框**）：
- `askText()` 优先 `await nativeInput()`（→ `PSL_Prompt`），宿主不可用/演示模式才回退面板弹窗；重命名图层、新建分类、重命名分类、素材改名全走这条。
- 搜索框：**双击**=原生输入框；吞键检测（`watchHungKey`）发现按键被吞时直接 `promptNativeFor("search")`，不再尝试修 DOM。
- 设置里只保留「重载面板」（在「检查更新」旁边，仅用于面板显示异常，对输入法无效）；搜索的原生输入入口是**双击搜索框**，没有面板按钮了（v32.3.10 起删掉了「输入法急救」整块与「系统输入框」按钮）。
- 返回值三态（别混）：`PSL_Prompt` 确认返回 `"OK:"+内容`（内容可能为空串），**取消返回 `"CANCEL"`**；`nativeInput()` 再归一成 —— `undefined`=不可用（调用方兜底）、`null`=用户取消（调用方放弃本次操作）、字符串=确认（可能 `""`）。
- 新增任何需要中文文本输入的 UI，请直接调 `nativeInput(title, def)`，不要再做 HTML 输入框。

### 9.1 localStorage 配额
`saveState()` 原来空 catch，写满会静默丢数据。现为：失败 → `_slimItem` 精简（丢 size 等非必要字段）重试 → 仍失败才 toast。改状态结构时注意别把大字段塞进每一条。

### 9.2 每次启动整库回写
`migrateState()` 以前无条件 `saveState()`，1200 素材每次启动写 400KB。现在有 `dirty` 标志，**新增迁移逻辑记得在真改数据时置 `dirty = true`**，否则改动不会落盘。

### 9.3 路径正/反斜杠
见第 3 节。任何新增的路径比较、索引键、id 生成，都必须先过 `_nrm` / 正斜杠归一。

### 9.4 Git：`skip-worktree` 导致的"改了但没提交"
本仓库 `README.md` **曾**被误置 `skip-worktree`，导致 `git add` 静默忽略它的改动，提交里一直是旧内容（表现为"我明明改了 README，GitHub 上还是旧版"）。
诊断：
```
git ls-files -v README.md      # 前缀 S = skip-worktree，H = 正常
```
修复：`git update-index --no-skip-worktree README.md`。
若 `git add` 报 `paths that exist outside of your sparse-checkout definition`，也是同一个标记在作祟（不是真的稀疏检出）。

### 9.5 Git：远端历史被重写 / 无共同祖先
远端分支曾被 rebase 重写，与本地旧历史**哈希不同但内容等价**。`git push` 报 `fetch first` 时不要直接 `--force`：
```
git fetch origin
git diff --stat HEAD origin/main    # 看谁是谁的超集
git log --oneline HEAD..origin/main # 远端独有提交
```
确认本地是超集后，用底层命令构造"接在远端后面"的提交，可保持快进：
```
git commit-tree <本地tree> -p origin/main -F msg.txt
git update-ref refs/heads/main <新提交>
git push origin main
```

### 9.6 Git：CRLF 导致 checkout 失败
`Entry 'README.md' not uptodate. Cannot merge.` 且 `git status` 显示干净时，是行尾/inode 状态失配。可先 `git update-index --refresh`，仍不行用 `git -c core.autocrlf=false checkout -f ...`。

### 9.7 CEF / PS 侧
- 面板白屏：先看 `%TEMP%\cep_logs`（或 `C:\Users\<用户>\AppData\Local\Temp\cep_logs`），再看 `manifest.xml` 路径与 CSXS 注册表 `PlayerDebugMode=1`。
- 缩略图不显示：检查 `fileUrl()` 与 `--allow-file-access-from-files`；缺缩略图会走 `loadThumbFallback()`。
- 面板最小宽度：`manifest.xml` 的 `MinSize.Width=320` 必须与 `styles.css` 的 `.panel{min-width:320px}` 一致。
- 不要从**开发目录**跑 `一键部署MuMu助手.bat`：它全量复制，会把 `temp/`、`releases/`、`.git/` 一起搬过去。

### 9.8 设置面板是"即时生效"，没有保存按钮（v32.3.11 起）
每个控件的落盘时机（改这些控件时别退回成"点保存统一提交"）：

| 控件 | 触发时机 | 落盘动作 |
|---|---|---|
| `#setClick` 点击方式 | `change` | `settings.clickMode` → `saveSettings()` → `renderGrid()` |
| `#setSize` 缩略图大小 | 拖动 `input` 实时预览；`input` 停 400ms / `change` 时落盘 | `settings.cardSize` |
| `#setRemote` 远程路径 | `change`（失焦/回车） | `settings.remotePath`，清空 `remoteStatus` |
| `#setDir` 素材目录 | `change` 或「浏览」选中后 | `applyDirChange()`：`PSL_EnsureFolder` 校验 → `settings.assetDir` → `rebuildForNewLibrary()` 全量重建 |
| 主题 chip | 点击 | `settings.theme` + 立即 `applyPresetTheme` |

⚠ 素材目录**不能**绑在 `input` 上：每敲一个字符都会走一次全量重建。清空输入框视为无效输入（回填原值 + 提示），不允许把 `assetDir` 改成空。
⚠ 关闭设置面板只有两条路：点遮罩空白处、按 Esc。`#setOk` / `#setCancel` 已删除，别再往 HTML 里加回来。

### 9.9 不要在没有 Photoshop 的情况下声称"功能已验证"

本仓库大量逻辑依赖 PS 运行时（选主体、蒙版、图层复制）。无 PS 时只能做到：`node --check` 语法通过 + 纯 JS 逻辑（扫描/索引/PSD 头解析）在 Node 里跑通 + 极简假 DOM 冒烟测试（能抓 TDZ 与初始化顺序错误）。**汇报时必须区分"语法/逻辑验证"和"真机验证"。**

### 9.10 缩略图补全：优先读 PSD 内嵌图，别再默认"开文档"（v32.3.15 起）

- 旧链路 `PSL_EnsureThumb` 会 `app.open()` 逐个打开 PSD：几百个缺图素材就是几分钟窗口闪烁 + PS 主线程被占。
- 新链路 `readPsdEmbeddedThumb`（main.js，纯 Node）直接解析 PSD 头部的图像资源区，取 8BIM 资源 **1033 / 1036** 的 28 字节头之后的 JPEG/PNG，Canvas 缩到 120px 后写成同名 `_t.png`。实测 60 个真实 PSD 命中 60 个，0.5ms/个。
- 解析要点（踩过的坑）：
  - 文件签名是 **`8BPS`**，不是 `8BIM`（后者是资源块签名）。
  - **不要**因为资源块签名不是 `8BIM` 就退出：PS 会写少量 `MeSa` 签名的块，严格判断会提前中断 → 一个都读不到。
  - 名称字段是 Pascal 串，`(len+1)` 为奇数时要补 1 字节，漏了会整体错位。
  - 1036 资源头里 `format=1` 表示 JPEG；数据从 `dataStart+28` 开始。
- 只有读不到内嵌图（老 PSD 没开"最大化兼容性"）才回落到 PS 链路，且保持 1s 间隔。
- 网络盘（`isNetPath`）上的素材**直接跳过补图**，避免同步 stat 卡死面板。
- **重建缩略图（v33.4.0，v33.4.1 修正）**：素材右键菜单 `#ctxMenu` 的 `data-act="rebuildThumb"` → `rebuildItemThumb(id)`。**不能读 PSD 内嵌预览生成缩略图**：内嵌资源是无 alpha 的白底 JPEG，会导致透明 PSD 缩略图整张变白底（v33.4.0 踩过的坑）。现在重建 PSD 一律调用 `PSL_EnsureThumb(path, true)` 让 Photoshop 重新渲染透明底 PNG 并覆盖规范配套文件；重建后更新 `item.thumb`、清 `_thumbData`/`_thumbFailed`/队列并重新加载 DOM。
- **自动补图的透明度规则（v33.4.1）**：`nodeEnsureThumb(it)` 先用 `psdHasAlphaChannel()` 读 PSD 头通道数，>3（带透明/alpha 通道）直接返回 `""`，由 `genOne()` 回落 `PSL_EnsureThumb` 用 PS 渲染透明底；只有不透明 PSD（<=3 通道）才走 Node 内嵌预览快路径。
- **清理残留（v33.4.2）**：`index.html` 素材库设置新增 `#cleanResidue`（清理残留按钮）和 `#cleanResidueHint`。`collectResidueFiles()` 只按扫描规则找出两类 app 自己产生的碎片：① 同目录有同前缀 PSD、但 `nodeScanCategory` 的 `findThumb` 规则没被任何 PSD 选中的 `_t_<数字>.png`（重复/错配缩略图）；② 同目录没有对应 `.psd` 的 `.meta.json`。会保护 `state.items/trash[].thumb` 引用的缩略图，不碰无同前缀 PSD 的图片文件、PSD、`.mu_index.json` 和普通图片素材。`openSettings()` 调 `refreshResidueHint()` 显示数量与大小；点击先 `askConfirm`，再 `unlinkSync` 逐个删除并提示删除数量/释放空间。
- **旧白底缩略图修复（v33.4.1）**：`repairOpaqueAlphaThumbs()` 在首次后台同步后执行一次（localStorage `psl.thumbAlphaFix.v3341` 标记）。`isOpaqueAlphaThumbToRepair()` 用 `psdHasAlphaChannel` + `pngHasTransparency`（Node zlib 解码 PNG alpha）+ 缩略图 mtime 比 PSD 晚 >6 小时识别 v33.4.0 误生成的白底图，逐张调 `PSL_EnsureThumb(path, true)` 重新生成透明底并刷新卡片。
- `PSL_EnsureThumb` 若发现该 PSD 已在 PS 中打开，直接复用该文档生成缩略图且**绝不关闭用户正在编辑的文档**；`force=true` 时先删旧缩略图再覆盖重写。
- **存量错配自愈**：`migrateState()` 用 `psdThumbIsPlausible()` 检查本地 PSD 的 `item.thumb` 命名是否符合规则 A 或规则 B（±1000ms），明显来自其他素材的引用会被清掉，首帧/进入分类时由 `ensureThumbs()` 按 PSD 内嵌预览重新生成。

### 9.11 在线更新必须"备份 + 校验 + 回滚"（v32.3.15 起）

`buildUpdatePs1` / `buildUpdateSh` 的安装段顺序固定为：

1. 解压到 `$tmp/ex`，校验 5 个必需文件存在且 >500 字节（`manifest.xml / main.js / index.html / styles.css / JSX/hostscript.jsx`）；
2. 把现有扩展目录整体备份到 `$tmp/bak`；
3. `Copy-Item` 覆盖，失败或覆盖后校验不过 → 用 `bak` 回滚，返回 `ERR:COPY`；
4. 成功后只清理 `CSXS/` `JSX/` `images/` 里新版没有的文件（**绝不能**全目录比对删除：扩展目录可能就是 git 仓库，`releases/`、`.git/` 会被误删）。
5. 面板收到 OK 后自动 `location.reload()`；`ensureHost` 会按版本号重新加载宿主脚本，不需要用户重启 PS。

### 9.12 多选与批量宿主函数（v32.3.15 起）

- 选择状态只在内存（`selection` Set），不持久化；换分类会清空。
- 批量操作走 `PSL_MoveAssets` / `PSL_TrashAssets` / `PSL_DeleteAssets` / `PSL_SetStarredBatch`，一次 `evalScript` 处理 N 条。
- 传输格式：多行、每行 `file|thumb`；返回同序 `file|thumb|新file|新thumb|fp`，失败行第二段写 `ERR`。**路径里不会出现 `|` 和换行**，这是能这么传的前提。
- 批量搬移后要让 `it.id` 跟随新路径、并同步 `scanIndex`，否则下次增量扫描会把素材当"已删除"。
- 视图缓存按**累计卡片数**（`VIEW_CACHE_MAX_CARDS = 800`）封顶，单个超过预算的视图直接不缓存。

### 9.13 版本号只有一个来源（v32.3.15 起）

- `version.json` 是唯一来源；`scripts/bump-version.ps1 -Version x.y.z` 会同步 `main.js` / `hostscript.jsx` / `manifest.xml`（两处）/ README 徽章。
- `build-release.bat` 从 `version.json` 取版本，并先跑 `scripts/check-version.ps1`；不一致直接中止打包。
- 不要再手改那些版本号字符串。

### 9.14 画笔库：查重、跨分组移动、共享同步自动导入（v33.0.7 起）

- **查重**（`toggleBrushDedup` / `computeBrushFingerprint`）：按画笔实际内容指纹跨分组比对，不按名称；`normalizeBrushForHash` 排除根级 `group` 和各级 `name`，`sampledData` 用样本 `alpha` 哈希代替；本地画笔缺 `_dataBrush/_sampleCache` 时先 `await attachRealThumbs(state.localAll)`；重复项记在 `state.duplicateKeys`，`buildCard` 命中加 `.duplicate` 和「重复」角标；共享分组和本地都参与比对，但 `mergeVisibleLocal` 隐藏的受管共享 PS 分组不会重复计数。
- **多选批量删除（v33.3.0）**：标题行新增 `#brushMultiBtn`（`多选`/`退出多选`，active 高亮），下方出现 `#brushMultiBar`（`#brushMultiCount`、`#brushMultiAllBtn`、`#brushMultiDeleteBtn`、`#brushMultiCancelBtn`）。状态：`state.multiMode`、`state.selectedKeys`（按 `key` 记住选中项，可跨分组/搜索保留）；`pruneSelectedKeys` 在 `rebuildMergedState` 中剔除已不存在的本地画笔。进入多选后网格加 `.multi-select`，本地卡片始终带 `.brush-check` 勾选框（CSS 仅多选模式显示），选中加 `.selected`；共享卡片带 `.multi-readonly` 只读灰显，点击提示不能选；拖动排序在 `dragstart` 拦截。点击卡片在多选模式切换选中，普通模式 Ctrl/⌘ 点击也会进入多选并选中该支；`toggleSelectAllVisible` 全选/取消全选当前 `filtered()` 列表里的本地画笔（不影响其他分组已选）。`deleteSelectedBrushes` 二次确认后走 `executeLocalBrushBatchDelete`（与删除重复画笔共用：重新 `PSL_GetBrushPresets(true)` 按 `i+path` 校验，再调用 hostscript `PSL_DeleteBrushes` 一次读树倒序 Dlt，返回 `OK:删除数:失败数:首个错误`），成功后 `loadBrushes(false)` 刷新、退出多选并清空选中；删除中禁用多选/删除按钮；切换到素材库会自动退出多选。
- **删除重复画笔（v33.2.0）**：查重完成后 `state.duplicatePeers` 按画笔 key 保存同指纹的其他重复项（本地 + 共享）；右键本地重复画笔卡片时，`showBrushItemCtx` 显示 `#brushItemDeleteDup`（`data-brush-item-act="deleteDuplicates"`），文案「删除重复画笔（其余 N 支）…」，点击调用 `deleteDuplicateBrushes(item)`。语义是保留当前右键这支，二次确认后删除其余本地重复副本；共享画笔只读不删，若其他重复项全是共享会在 toast 中提示。删除前重新 `PSL_GetBrushPresets(true)` 按 `i + path` 校验目标，再一次性调用 `PSL_DeleteBrushes([{i,path},...])`（hostscript 只读一次画笔树、从大到小按索引 Dlt，避免逐支删反复刷新 431 支树卡顿），返回 `OK:删除数:失败数:首个错误`；完成后 `loadBrushes(false)` 刷新列表并自动退出查重状态。若待删目标在 PS 中已变化会跳过/报错，不会误删。
- **画笔删除事件坑（v33.3.1 修复）**：Photoshop Action Manager 删除画笔预设必须用 `executeAction(charIDToTypeID("Dlt "), desc, DialogModes.NO)`，reference 为 `putIndex(stringIDToTypeID("brush"), idx)`（展平后 1-based 索引，分组标题占位）；**不要**用 `stringIDToTypeID("Dlt ")`（数值会变成 4233，不是删除事件 1147958304，PS 会报「发生了常规 Photoshop 错误…命令当前不可用」）。批量删除一次读树后从大到小按索引逐支 Dlt，前面的删除不会让后面的索引偏移；已在 PS 2025 真机用临时新建画笔验证倒序批量删除后总数恢复、无残留。另外 `select` + `delete targetEnum` 对新建顶层画笔没有可靠删除效果，不要改用该方案。
- **ResizeObserver 告警误报（v33.3.3 修复）**：`main.js` 顶部全局 error 监听不能把 Chromium 的 `ResizeObserver loop limit exceeded` 当脚本异常弹致命 toast；素材网格 `recalcCols()` 改为列数不变时不写 `gridTemplateColumns`，ResizeObserver 回调合并到 `requestAnimationFrame` 里执行，避免回调内改布局再次触发观察循环。
- **取消查重红边残留（v33.3.2 修复）**：`.brush-dedup-btn.active` 不要用 1px 外扩 `box-shadow`，CEP 旧内核在按钮文字从「取消查重」切回「查重」后可能残留 1px 红边；只用 `border-color` + 半透明红底 + 白字表示激活态。
- **跨分组移动已取消（v33.1.3）**：用户明确要求取消把画笔卡片拖到左侧分组移动分组的功能；`brushes.js` 已移除 `bindGroupDropTarget`、`clearGroupDropMark`、`canMoveItemToGroup` 及左侧分组拖放绑定，卡片/分组提示不再提移动分组，跨组拖动显示默认禁止图标，不触发 `moveBrushToGroup`。`moveBrushToGroup` 与 `groupOrderOverride` 旧实现暂时保留但无入口；只保留同一分组内拖动排序（`reorderBrushItem`）和单支画笔右键删除（`deleteBrushItem`）、删除重复画笔（`deleteDuplicateBrushes`）。
- **跨分组移动（已停用，历史实现）**（`moveBrushToGroup`，v33.0.8 已重写）：PS 没有可用的「移动到分组」Action Manager 命令，也不能直接改 `brushes` 属性；实现是「按顶层分组重建 + 删除源顶层分组后再删源画笔」。允许拖入任意非内置/非共享分组（包括现有三层嵌套分组），也允许同顶层下的兄弟分组间移动。先用 `readLocalAbrCached` 的选择性元数据和 `validateGroupInPsp` 校验，再用 `getAbrSampleIndex` + `buildSelectiveMetaBytes(cache, true)` 喂给 `buildTopRootAbr(input, topRootLabel, { targetLabel, extraIndices, fsWrite })` 流式写成 `<configDir>/tmp-move-<ts>/<targetTop>.abr`（按需从 `Brushes.psp` 读取样本块写盘，峰值内存低；目标顶层名必须等于文件名，由 PS 导入时补回最外层 wrapper）；`PSL_DeleteBrushGroup(topRoot)` 删除旧顶层分组后调用 `PSL_ImportBrushAbr` 导入新文件，成功后再按源分组+名称+同名序号找到源索引调用 `PSL_DeleteBrush`；失败时用流式生成的原样顶层 ABR 回滚导入。共享分组只读、内置分组不可作目标。大分组（如 588 支）重建 ABR 约 464MB，需要几秒，期间面板会短暂无响应，属预期。共享同步自动导入仍要求 `flat:true` 且 mapping hash 未变才跳过。
- **共享同步自动导入**（`syncSharedBrushes` → `importSharedPackIfNeeded` / `installSharedPackFlatToPs`）：`brush-shared.js` 的文件层同步只复制新增/变化的 `.abr`；随后逐个包按 `state.sharedMappings[pack.id]` 判断：`flat === true`、`wrapper` 仍在当前 PS 画笔树、`hash` 相同 → 完全跳过（不导入、不重解析）；包更新或旧版非 flat mapping → 删除旧 wrapper、`removeLocalWrapperItems` 清本地缓存，再把包内容用 `buildFlatAbr` 生成单层 ABR 导入（临时目录 `<configDir>/tmp-sync-<ts>`，完成后清理），避免 `app.open` 带分组 ABR 产生「外层 wrapper + 内层子分组」越导越嵌套；同名不同作者包由 PS 自动分配 `名称 2`、`名称 3`，以导入前后顶层分组差集确定新 wrapper 并写回 mapping（含 `flat:true`）；共享同步后 `loadBrushes(false)` 刷新本地树，受管分组由 `mergeVisibleLocal` 隐藏，只在共享区展示。`ensureSharedPackLoaded` 点击共享画笔复用同一套逻辑，不再整表重读重绘。
- **清理同步画笔后的分组一致性（v33.7.2 修复）**：`getManagedWrappers()` 只隐藏「当前 `state.sharedManifest.packs` 里仍存在的包」对应的 wrapper；`清理同步画笔`只删本地 `shared` 缓存和 manifest、保留 `state.json` 映射（便于重新同步时跳过重复导入），已导入到 Photoshop 的受管共享分组会继续留在 PS 里并按普通本地分组显示，因此清理后 MuMu 面板分组/总数仍与 PS 实际画笔面板一致；重新点「同步共享画笔」后 manifest 恢复，这 4 个受管 wrapper 重新隐藏并改由共享区只读展示，不产生重复。不要在清理缓存时无脑隐藏 `state.sharedMappings` 里的全部 wrapper，否则面板会少掉这些 PS 实际存在的分组。
- **清理同步画笔后的缩略图一致性（v33.7.3 修复）**：这些受管共享分组是 `installSharedPackFlatToPs` 压平导入 PS 的，PS 的 `Brushes.psp` 在当前会话里可能还没写回这批新画笔，所以一旦清掉 `shared` 缓存并让 wrapper 按本地分组显示，`attachRealThumbs` 找不到样本就会整组落成统一占位白点。现在 `clearSharedBrushCache()` 会在删除 `.abr` 之前调用 `preserveSharedThumbsBeforeClear()`，用 `buildImportedThumbSet(bytes, localPath, { wrapperName })` 把真实笔尖/描边缩略图生成好并按 `wrapper\u0001画笔名` 建索引，合并进 `%APPDATA%/MuMuHelper/brush-import-thumbs.json`（保留原 `state.json` 映射不变）；清理/重建后 `lookupImportedThumb` 能直接命中本地 wrapper 分组。`loadImportedThumbCache()` 载入缓存后会 `clearThumbCachePrefix("local:")` 再刷新可见卡片，避免启动早期先缓存了占位白点导致后续不更新。注意：如果旧版已经把 `shared` 缓存清空且当时还没生成这个缩略图缓存，需要重新同步一次共享画笔把 `.abr` 拉回来后，再清理时才能保存；不要指望从 `Brushes.psp` 反推未写回的新导入画笔。
- 查重/移动临时验证脚本曾放 `temp/`（`test-new-features.js`、`test-move.js`），用 `brush-abr.js` + `brush-shared.js` + 假桥接验证；真正的 `PSL_DeleteBrushGroup` / `PSL_DeleteBrush` 索引必须用 `_pslBrushTree` 展平后的 1-based 索引（分组行也占位），不要在真机 PS 上拿顶层画笔数组下标当索引测试，容易删到别的分组。

### 9.15 画笔库 v33.0.8：CEP 无 Buffer 兼容与性能修复

- **不要假定 CEP 面板页面存在全局 `Buffer`**：`main.js` 自身在 CEP 里可能能 `require("fs")`/`require("crypto")`，但 `brushes.js` 运行在面板网页上下文，`Buffer` 可能未注入；v33.0.7 的 `canSelectiveReadAbr()` 曾因 `Buffer` 未定义直接返回 false，导致退回 `bridge.fs.readFileSync` 全量读 474MB `Brushes.psp` 并同步解析，卡死面板、缩略图全成 fallback、查重无结果。现在选择性读取、ABR 元数据拼接（`buildSelectiveMetaBytes`）、sample/pattern 索引、`loadAbrSampleFromFile`、`sampleRawSignatureFromCache` 全部只用 `Uint8Array`/`DataView`，`Buffer` 只留在有 `typeof Buffer !== "undefined"` 保护的可选分支里。
- **缩略图加载链路**：`readAbrMetaSelective` 只把 desc/phry/可选 patt 拼成小 ABR 交给 `agPsdAbr.readAbr`，样本按 `samp` 索引按需 `openSync/readSync` 单独拼成 mini-ABR 解码；`flushAbrSampleQueue` 每 tick 只解码 1 支并只在成功时 `refreshLoadedThumbs()`；`setThumbImageSrc` 比对 `img.__mumuThumbSrc`，避免给未就绪卡片反复赋相同 fallback `src`。`attachRealThumbs` 当画笔总数相等且名字顺序一致时按顺序匹配；否则 `byKey` 保存同组同名数组队列 `takeBrushByKey`，解决 210 支同名画笔全部落到第一支样本的问题。若以后发现 Photoshop 面板顺序和 `Brushes.psp` 在“同名同组”上仍有偏差，优先怀疑这里，可在真实 PS 中断点或临时 `console.log` 每个 `list[i].name` 的 `_dataBrush.shape.sampledData` 是否重复。
- **查重**：`sampleRawSignatureFromCache(cache, sampleId)` 直接读 `samp` 每条记录的 dataStart..dataEnd（跳过 4 字节长度和样本 UUID 区，避免同内容不同 UUID 被误判不同），先用 `bridge.hashBuffer`（`main.js` 内 `crypto.createHash("sha1").update(buf)`，接受 Uint8Array）算 SHA1，不可用再对 ≤64KB 全量 / 大块首尾各 32KB 兜底，并拼上 `rawLen`；每个 sampleId 结果缓存在 `cache.sampleRawSig`。真实 700 支/608 个唯一样本耗时约 0.6s。`computeBrushFingerprint` 优先用原始样本哈希，selective 缓存不再逐支解压重采样。
- **默认板块**：`loadPrefs()` 无条件返回 `"assets"`；`main.js` 的 `switchMode()` 不写 `activeMode`/`LS_MODE`；`settings.json` 里旧的 `"activeMode":"brushes"` 直接忽略，每次重开面板固定素材库。
- **移动流程**：同 9.14；构建 ABR 时 `assembleAbr({ fsWrite })` 直接边读 `Brushes.psp` 样本边写临时文件，不把 464MB 全部放内存；回滚只在失败路径才触发。真机注意：如果同一 Photoshop 会话里连续移动两次，`Brushes.psp` 可能还没被 PS 写回磁盘，第二次校验会提示重启 PhotoShop；`validateGroupInPsp` 的提示保留。v33.0.9 起，导入新顶层分组后的校验不再要求原有画笔顺序和追加画笔位置完全一致（PS 导入重建 ABR 可能改变相对位置），改为按「分组+名称」计数校验：原有画笔一个不少、目标分组只多出移动的这一支；数量仍严格校验。回滚前仍删除新导入的顶层分组并重导入原样 ABR。
- **查重按钮位置**：v33.0.9 起 `#brushDedupBtn` 从底部 `.brush-footer` 移到 `.content-head` 标题行（`ch-title`/`ch-count` 右侧、`brushSettingsBtn` 左侧），避免底部 toast 遮挡或窄面板不可见；样式在 `brushes.css` 的 `.content-head .brush-dedup-btn` 覆盖。
- **单支画笔右键删除**（v33.1.0）：`#brushItemCtxMenu` 为画笔卡片专用右键菜单（仅「删除画笔…」），`grid` 的 `contextmenu` 事件从 `.brush-card.__brushItem` 取对象；共享画笔 `source !== "local"` 只提示只读不弹删除。点击删除走 `deleteBrushItem(item)`：先 `askConfirm` 二次确认，再 `PSL_GetBrushPresets(true)` 重新读取最新画笔树，按 `i` + `path` 定位目标（防止同名画笔删错），调用 `PSL_DeleteBrush(i, path)` 原生删除，清空当前选中态后 `loadBrushes(false)` 刷新；与删除分组共用 `state.deleting` 互斥。右删除后 `Brushes.psp` 可能尚未写回磁盘，缩略图会暂时按名称兜底，重启 PS 后恢复完全准确；不要为了测试删除用户真实画笔。
- **缩略图多分组匹配**（v33.1.1）：`attachRealThumbs` 不再用全局 `byKey` 共享消费队列。PS 同一会话里移动/删除/导入后，磁盘 `Brushes.psp` 仍是旧分组（如旧 `未标题画笔 / 未标题画笔` 84 支），但 PS 可能已变成 `未标题画笔 3` 85 支和 `未标题画笔 4` 83 支两个分组；旧逻辑第一个分组把 84 个缓存条目 shift 消费完，第二个分组就全白点。现在先按缓存分组建立 `pspGroups`（含名称计数 `counts`），再按 Photoshop 分组整体选择最佳缓存分组：分组路径完全一致直接选；否则用「同名重叠数量 × 1e6 + 重叠比例 × 1000 − 数量差 × 0.01 + 去尾号路径相同 +50000」打分；每个 PS 分组拿到独立的缓存画笔池 `slice()`，因此同一缓存分组可被多个重命名/复制分组复用，各自按名称顺序取样本；组内找不到时用 `nameGroupIndex[name]` 跨缓存分组按同名找样本（适配从别的分组移动过来的单支画笔）；`loadBrushes(false)` 时清 `local:` 前缀缩略图缓存，避免旧占位图缓存残留。验证方法：用真实 `Brushes.psp` 元数据（不读样本区）模拟 `未标题画笔 3` 85 支 + `未标题画笔 4` 83 支，匹配后分别 85/85、83/83 有 `_dataBrush`，`sampledData` UUID 分别 85/83 个唯一值。
- **分组顺序锁定**（v33.1.2）：`rebuildGroups` 默认按 `state.all`（来源于 Photoshop 画笔树）分组首次出现顺序生成；`moveBrushToGroup` 在重建顶层分组前记录 `state.groups` 顺序到 `groupOrderBeforeMove`，成功刷新前 `state.groupOrderOverride = groupOrderBeforeMove`，避免 Photoshop 把 `app.open` 导入的重建顶层分组排到列表末尾导致侧栏分组乱跳。`loadBrushes(true)` 手动刷新时清空 override，恢复严格按 Photoshop 当前顺序；`renameGroupOrder` 同步更新 override 内被重命名的分组路径；删除分组/删除画笔后 override 中不存在的分组自动过滤。注意：Photoshop 自身在跨分组移动完后的原始 `brushes` 树仍是重建分组在末尾，重启 PS/手动刷新后侧栏会按 PS 当前顺序显示；如果以后要连 PS 本身顺序也不变，需要 Photoshop 提供可脚本化的分组移动/排序 API（目前未发现）。

### 9.16 LUT库 v33.5.0 / v33.5.1 / v33.6.0 / v33.6.1：踩坑与验证边界

- **缓存放 LUT 目录，不放 C 盘（v33.6.0）**：用户明确要求缓存不要放 C 盘、直接放 LUT 目录。实现为新 `<LUT 目录>/.mumu-lut-cache/{profiles,ref}` 隐藏目录；根目录用 `.` 开头，所以 `scanLutDir()` 会跳过，不会变成假分组。`%APPDATA%/MuMuHelper/settings.json` 仍保留（设置文件不属于缓存）；旧的 `<配置目录>/lut-cache` 与 `lut-ref` 由 `migrateLegacyLutCache()` 一次性迁移 `.icc` 后清理，只删这两个 LUT 缓存目录，别清整个配置目录。未设置 LUT 目录时预览自动回退默认人像并提示「还没有设置 LUT 目录」，不要退回写 C 盘。
- **分组排序持久化（v33.6.0）**：目录派生的分组没有 Photoshop 那种原生顺序，所以顺序存 `<LUT 目录>/.mumu-lut-order.json`（`{v:1,groups:[...]}`，隐藏文件被扫描跳过；写盘失败时回退 localStorage）。`rebuildGroups()` 必须保留 `state.groupOrder` 里仍存在的分组，再追加新分组（按名），**不要每次扫描按字母全排**；重命名分组时以当前显示顺序为基准 remap 并写回，保持原位置；拖动分组只改顺序，不移动目录。重命名分组是**真实重命名文件夹**（嵌套分组只改最后一级），需要处理同名冲突、非法字符、仅大小写改名两步 rename、更新当前选中分组和 `state.groupOrder`。
- **删除 LUT（v33.6.0）**：卡片右键 → 删除 LUT… → `askConfirm` 二次确认后直接 `fs.unlinkSync` 删 `.cube` 原文件（不可恢复），并删该 LUT 的 profile 缓存；空分组文件夹留在磁盘上，不主动删目录；当前分组变空时界面回退「全部 LUT」。删除和重命名期间要避开正在应用（`state.applyingKey`）/重入（`state.deleting` / `state.renaming`）。
- **缩略图大小（v33.6.0）**：`#lutSizeRange` 80–260（step 4，默认 120）→ CSS 变量 `--lut-card-min`；键 `mumu_lut_thumb_size_v1`，和画笔库 `mumu_brush_thumb_size_v1` 分开。网格列宽是 `minmax(var(--lut-card-min, 122px), 1fr)`，不要写死 122px 导致滑块没效果。
- **预览 / 名称切换（v33.6.1）**：用户要求像画笔库一样能只看名字，不看预览图。两个按钮互斥（不是画笔库那种多选），键 `mumu_lut_view_mode_v1`；名称模式必须彻底跳过预览链路（`ensureReferenceForVisible`、`captureCurrentReference`、`observeCards`、`schedulePreview`、`processPreviewQueue`），否则进 LUT 库仍会导出当前图片/生成队列，失去「只看名字」的意义；`buildCard()` 名称模式没有 `.lut-preview`，`updateCardPreview()` 要先判断 `card._previewEl` 存在。刷新按钮在名称模式只重扫不抓当前图片；切回预览才调用 `ensureReferenceForVisible(false)`。名称模式 `.lut-ref-btn` 隐藏后，CSS 要恢复 `.module-settings-btn { margin-left:auto }`，否则设置按钮会贴到数量后面。
- **v33.6.1 验证记录**：Edge headless 加载真实 `index.html`（注入虚拟 FS + 3 个 `.cube`）22 条断言全过：默认预览显示 3 张预览卡；点「名称」后保存 `name`、生成 3 张 `.name-only` 卡且 0 个 `.lut-preview`、隐藏当前图片/滑块、清空预览队列与 observer；刷新页面仍为名称模式且进入 LUT 库 `exportCalls=0`、`refSource=""`、`previews=0`；名称卡右键菜单可用；名称卡点击仍触发 `PSL_ApplyCubeLut`；搜索过滤正常；切回「预览」恢复 3 张预览卡并触发 `PSL_ExportLutReference`；320px 窄面板和 900px 宽面板切换按钮与搜索栏不重叠、无横向溢出，名称卡 1 列 / 3 列紧凑显示。真实 CEP 面板未点测（本次只改面板前端，宿主脚本未改）。
- **预览用当前图片而不是色块（v33.5.1）**：用户明确说色块不直观，优先用当前打开的 PS 图片，太卡/太难才用默认人像。实现是两条路并存：`PSL_ExportLutReference` 导出副本 + 内置 `images/lut-default-preview.jpg` 兜底。性能实测：真实 PS 2025 导出 1600×1200 文档副本到 480×360 JPEG 正常，原文档 1600×1200/图层数/激活状态不变；预览缩到最长边 180 后每张仍是毫秒级，队列节流 12ms。不要在面板里尝试用 `PSL` 取原始像素或整张大图（会卡爆/超 CEP 字符串上限），必须由宿主缩小后落 JPEG。
- **只动副本**：`PSL_ExportLutReference` 的 `doc.duplicate(name, true)` 必须传 `mergeLayersOnly=true`，随后 `flatten()`、必要时转 8 位、再 resize/save；保存前后恢复 `app.displayDialogs`，异常路径也要 `dup.close(DONOTSAVECHANGES)` 并恢复原 activeDocument。**代码里不能写 `app.activeDocument.close()` 或对原文档 `resizeImage`**，用户可能正开着未保存的修图稿。
- **中文路径/Unicode 逃逸**：导出路径也同样走 `escJs()`（`\uXXXX`），因为 `%APPDATA%` 用户名/目录可能含中文；测试已覆盖中文输出文件名 `test-lut-ref-输出.jpg` 成功保存。宿主返回 `ERR:LUT_NO_DOC` / `ERR:LUT_NOT_RGB:<mode>` / `ERR:LUT_REF_EMPTY` / `ERR:LUT_REF_EXPORT:<msg>`，由 `mapRefError()` 转成人话。
- **默认人像被误删/加载失败**：`images/lut-default-preview.jpg` 必须随包（build-release 整个 `images` 目录打包）；如果以后把它移到别处，要同步 `DEFAULT_REF_URL` 和 BUILD 文件清单。`extractRefFromImage` 依赖 canvas `getImageData`，CEP manifest 已带 `--allow-file-access-from-files` / `--disable-web-security`；如果某环境 canvas 被污染会抛「无法读取预览图像素」并落回合成色块。
- **卡片比例动态变化**：`--lut-preview-pad` 随底图宽高比变化，竖构图当前文档卡片会更高；`.lut-preview` 必须用 CSS 变量而不是写死 63.33%，否则照片会被 `object-fit: cover` 裁掉且预览比例失真。换底图后要调用 `resetPreviewsForNewReference()` 清掉旧 `<img>`（`card._imgEl`）和错误节点（`card._errEl`），否则 `updateCardPreview()` 看到已有 `_imgEl` 会直接 return，界面还显示旧照片。
- **自动抓取与作废**：`setVisible(true)` / 顶栏「当前图片」触发 `captureCurrentReference()`；`setPreviewMode("default")` 必须递增 `state.captureVersion`，避免在途导出回来后把用户刚选的「默认人像」又覆盖成当前图片。`captureCurrentReference()` 内部有 `state.capturing` 防重入 + `captureQueued` 补一次点击；按钮在 `capturing` 时禁用。
- **验证记录（v33.5.1）**：真实 PS 2025 COM 跑 `PSL_ExportLutReference`：无文档→`ERR:LUT_NO_DOC`；360×240 小图原尺寸导出成功且文档数不变；1600×1200 大图导出 480×360、原文档尺寸/图层/激活状态不变；中文输出路径成功；灰度文档→`ERR:LUT_NOT_RGB:DocumentMode.GRAYSCALE`；16 位转换分支已加代码但当时用户正占用 PS 未另跑（通过语法/逻辑检查，风险低）。Edge headless + `mock-bridge.js` UI 测试覆盖：默认人像比例 66.67%、点击「当前图片」变为竖构图 133.33% 且预览换图、设置状态/切换/持久化、清缓存后回退默认+错误 toast、窄屏 340px 顶栏/页签/侧栏无溢出、分组/搜索/应用回归。真实 CEP 面板点击仍受 `omni_device_use` 不可用限制，汇报时如实说明。
- **`.cube` 白底/透明相关**：LUT 预览底图是照片不涉及素材库透明缩略图；不要改素材库 `PSL_EnsureThumb` 路径。清理 LUT 缓存只删 `<LUT 目录>/.mumu-lut-cache`（不会碰 `.mumu-lut-order.json` 和原始 `.cube`）；`images/lut-default-preview.jpg` 是正式资源，清残留/清缓存都不能动它。

- **只支持 `.cube`**：用户明确要求的范围；`.3dl` / `.look` 虽然同目录存在也必须忽略，扫描和设置提示里都要写明「只支持 .cube」。
- **`.cube` → ICC 的轴序**：`parseCubeText()` 保存的 `data` 是 `.cube` 原生行序（R 最快）；`buildPsProfile()` 写 `clut` 时重新按 B 最快重排。任何一处“优化”成直接拷贝都会导致应用/预览颜色不一致；预览抽检与 PS 真机像素都要和独立三线性实现对齐（同一组测试输入 `(180,120,90)`：Candlelight → `(158,104,84)`、彭峰 → `(209,144,99)`、Alcor → `(179,119,90)`、Fuji → `(209,127,85)`）。
- **输入范围与 clip**：当前只接受 0–1 输入范围；Adobe 的 7 个胶片 LUT 输出最大会到 1.127，预览和 PS 内都会 clip 到 [0,1]，不要为了“保留超范围值”去改 ICC 或预览。遇到非 0–1 的 `DOMAIN_MIN/MAX` 直接报错，不要悄悄当 0–1 用。
- **中文路径/名称**：真实 `D:\LUT` 含中文文件名；`luts.js` 的 `escJs()` 会把非 ASCII 转成 `\uXXXX` 再拼 JSX，避免 CEP → ExtendScript 的编码坑；宿主侧 `PSL_ApplyCubeLut` 内不要写中文错误信息，用错误码让前端映射。调 `PSL_ApplyCubeLut` 时参数含反斜杠路径，`escJs()` 会先转义 `\`，别绕过它手拼。
- **PS 2025 / 26.0 真机验证**：`Mk ` 空 `colorLookup` 调整层 + `setd` 写 `LUTFormatCUBE` / `LUT3DFileData` / `profile` 的序列已用中文路径 `_彭峰老师明亮清新4 对比.cube` + 缓存的 32 格 profile 测通，图层 kind 为 `LayerKind.COLORLOOKUP`、名称正确；无文档分支返回 `ERR:LUT_NO_DOC`。更新此流程后至少跑一遍 `temp/test-lut-host.jsx`（PS COM）与 UI 测试，并记得临时脚本用完清理。
- **UI 验证方式**：`temp/ui-test.html`（由真实 `index.html` 替换 `main.js` 为 `mock-bridge.js`）+ Edge headless CDP 已覆盖：第三个 tab 切换、宽/窄面板侧栏与分组下拉、分组筛选、中文搜索、预览图生成（含中文名/子目录）、点击卡片构造的 `PSL_ApplyCubeLut` 参数、缓存写入、设置弹窗展示、清理缓存、切回素材库再切回 LUT 保留状态。没有 `omni_device_use` 时无法自动点真实 CEP 面板，汇报时必须说明真机验证是 COM 宿主测试 + 面板页面模拟，不要把模拟当真实面板点击。
- **缓存清理（v33.6.0 已更新）**：只删 `<LUT 目录>/.mumu-lut-cache`；不要再按旧版 `<配置目录>/lut-cache` 清理（旧目录由迁移逻辑一次性处理）。不要用 `rm -rf` 整个配置目录或 LUT 目录，也不要清 `settings.json`（`lutDir` 需跨重装/升级保留）和 `.mumu-lut-order.json`。`ensureProfileFile` 写缓存时用临时文件 + rename，写入异常时先删 `.tmp` 再直写，避免留半个 `.icc` 导致下次命中坏文件（`statSync.size > 128` 才复用）。
- **v33.6.0 验证记录**：Edge headless + 虚拟文件系统 mock bridge（`__MUMU_LUT_TEST__`）63 条断言全过：旧 C 盘 `lut-cache/lut-ref` 迁移并清理、缓存/预览落 LUT 目录隐藏目录、缩略图滑块实时改 CSS 变量并持久化、DOM 拖拽分组排序与重扫恢复顺序、重命名冲突/非法名/成功/嵌套/当前选中分组跟随/顺序保持、分组右键菜单、卡片右键删除（取消保留、确认删 `.cube` 与 profile 缓存、空分组回退全部）、清理缓存保留顺序文件与 `.cube`、未设 LUT 目录回退默认人像。`node scripts/smoke-main.js` 通过。真实 PS COM/真实 CEP 面板未在本轮重跑（LUT 本轮改动全在面板前端，宿主脚本未改）。
- **打包/更新清单**：`build-release.bat` 的显式文件列表已加 `luts.js`、`luts.css`；以后新增板块文件（HTML 引用到的 JS/CSS）必须同步进这个列表，否则发出去的包新 tab 白屏/404。在线更新是整包覆盖，不需要单独列 LUT 文件，但更新后 `ensureHost()` 会按 `PSL_SCRIPT_VERSION` 重载 hostscript（现在应为 `33.7.1`）。
- **模式默认值**：`loadPrefs()` 仍固定返回 `"assets"`（启动不记忆上次板块）；LUT 的 `lutDir` 存在 `settings`（经 `bridge.getSetting/setSetting`），不要写成 `localStorage` 里自定义 key，保持和 main.js 设置体系一致。

### 9.17 功能模块开关与按需加载（v33.7.0）

- 全局设置弹窗新增两个开关：`#toggleBrushModule`、`#toggleLutModule`，对应 `settings.brushEnabled` / `settings.lutEnabled`，默认均为 `true`（老版本 `settings.json` 没有这两个字段时按开启处理，不能把缺失当关闭）。
- `index.html` **不再静态引入** `brushes.css` / `luts.css` 和 `vendor/ag-psd-abr.js` / `brush-abr.js` / `brush-shared.js` / `brushes.js` / `luts.js`；只保留 `styles.css` 和 `main.js`。`main.js` 的 `loadEnabledModules()` 在首帧渲染后按设置动态 `link`/`script` 注入：画笔库按顺序 `vendor/ag-psd-abr.js → brush-abr.js → brush-shared.js → brushes.js`，LUT库为 `luts.js`；两个模块各自加载 CSS。**不要把这些脚本改回 index.html 的静态 `<script>`**，否则关闭开关也照样加载，失去加速意义。
- 开关行为：关闭时立即隐藏对应 `.mode-tab`、调用模块 `setVisible(false)`，若当前正在该板块则自动切回素材库；已加载的模块代码本次会话仍在内存（无法卸载），**重开面板后不再加载**。开启时若本次会话尚未加载则动态加载，加载完成后自动显示标签并可切换，无需重装/重载。
- 公共样式边界：`.mode-tabs` / `.mode-tab` / `.global-settings-btn` / `.module-settings-btn` 及窄屏媒体查询必须在 `styles.css`，不能留在 `brushes.css` 或 `luts.css`——只开 LUT 或两个都关时仍要正常显示。画笔/LUT 各自专属样式才留在各自 CSS。
- **侧栏默认隐藏（v33.7.1）**：`styles.css` 的 `.side` 在 `@media (min-width:520px)` 会 `display:flex`，所以 **`.brush-side, .lut-side { display:none !important; }` 必须写在 `styles.css`** 里兜底；否则两个模块都关闭、不加载 `brushes.css` / `luts.css` 时，宽面板会多出两个 172px 空侧栏，把素材库挤到右边并出现横向滚动条。进入对应板块时由 `brushes.css` 的 `body.mode-brush .brush-side` / `luts.css` 的 `body.mode-lut .lut-side`（后加载、更高优先级）显示。
- 两个模块的显示契约：`brushes.js` 暴露 `window.MumuBrushLibrary.setVisible(on)`（内部负责首次 `loadBrushes`、保留网格和清理多选/右键菜单）；`luts.js` 原有 `window.MumuLutLibrary.setVisible(on)` 不变。tab 点击由 `main.js` 统一委托，不要再在模块里绑 `#modeTabs` 点击或改 `body.mode-*`。
- 验证记录（v33.7.0 / v33.7.1）：Edge headless CDP 加载真实 `index.html`：30/30 断言 + 8/8 虚拟 FS 断言 + 13/13 宽面板（900×900）断言通过，覆盖默认全开加载 5 个 JS/2 个 CSS、标签切换与 `body.mode-*`、全局设置开关回显/持久化、两个都关后重开面板 0 个模块脚本/CSS 且无库对象、仅开 LUT/仅开画笔只加载各自 JS+CSS、当前页关闭模块自动回素材库、开启时动态按序加载、宽面板下分类/画笔/LUT 侧栏唯一显示且面板始终 x=172 无空白无横向滚动（含运行时关闭两模块）。`node scripts/smoke-main.js` 通过。本次未改宿主脚本。

---

## 10. 构建 / 发布 / 部署

### 10.1 打包
```
build-release.bat
```
做的事：从 `version.json` 取版本 → 跑 `scripts/check-version.ps1` 校验四处版本号一致 → 打包运行时文件 → `releases\MuMuHelper-v<版本>.zip`。
包内固定目录与运行时文件：`CSXS/` `JSX/` `images/` `vendor/` `index.html` `main.js` `styles.css` `brushes.js` `brushes.css` `luts.js` `luts.css` `brush-abr.js` `brush-shared.js` 两个部署脚本 `README.md`（不含 BUILD.md / temp / releases）。
打包后自检：
```
Add-Type -AssemblyName System.IO.Compression.FileSystem
$a=[IO.Compression.ZipFile]::OpenRead((Resolve-Path 'releases\MuMuHelper-v32.3.4.zip').Path)
$a.Entries | % { $_.FullName }; $a.Dispose()
```
条目少一个，装上去就是白屏或脚本加载失败。zip 名不要手改。

### 10.2 发布（GitHub Release）
```
pwsh -File publish-release.ps1
```
1. 定位 git（PATH 优先）
2. `git credential fill` 取 token（本机需先成功 push 过一次）
3. 读版本号
4. **从 README「📜 更新历史」生成说明**：命中当前版本作"本次更新"，再取 5 条更早的作"此前亮点"
5. 建 `v<版本>` Release（已存在则复用，说明不会覆盖）
6. 同名附件先删后传（避免 422）
7. 回读校验

→ **发版文案唯一来源是 README 更新历史**，格式必须保持 `- 🆕 **v32.3.4** — 说明`。

### 10.3 部署到客户端
扩展目录：`%APPDATA%\Adobe\CEP\extensions\com.pslib.layerlibrary`（macOS：`~/Library/Application Support/Adobe/CEP/extensions/`）。
Windows 部署脚本：复制文件 + 写 `HKCU\Software\Adobe\CSXS.9~13\PlayerDebugMode=1`（未签名扩展必需）。
入口：`窗口 → 扩展(旧版) → MuMu助手`。

---

## 11. 调试手段（按优先级）

1. **宿主日志**：`%TEMP%\_mumu_behind.log`（插到人物后方专用，逐步骤记录）。
2. **前端 console**：`console.log("[插入到人物后方] ...")`、`[MuMu助手]` 前缀；需开调试模式才可见。
3. **CEP 日志**：`%TEMP%\cep_logs`。
4. **语法自检**（每次改完必跑）：
   ```
   node --check main.js
   ```
   `hostscript.jsx` 不能直接 check（含 `#target` 预处理行），去掉以 `#` 开头的行再 check：
   ```powershell
   $src = Get-Content -LiteralPath 'JSX\hostscript.jsx' -Raw -Encoding UTF8
   Set-Content -LiteralPath "$env:TEMP\_hs.js" -Value (($src -split "`n" | ? { $_ -notmatch '^\s*#' }) -join "`n") -Encoding UTF8
   node --check "$env:TEMP\_hs.js"
   ```

5. **假 DOM 冒烟**（v32.3.15 起）：`node scripts\smoke-main.js`
   用极简假 DOM 跑一遍 main.js 的加载 + `init()`（演示模式），能抓 5 类致命问题：TDZ（声明晚于使用）、初始化顺序、缺失的 DOM id、顶层未捕获异常、状态迁移崩溃。**它不能替代真机，但能挡住"打开就永久转圈"那一类。**
5. **扫描逻辑单测**（在真实库上跑，不碰 PS）：把 `main.js` 里从 `const ASSET_EXT`（提供 `isAssetName`）与 `const _nrm = (p) =>`（提供扫描实现）两段切出来 `new Function` 执行，注入 `NODEIO`、`TRASH_DIR` 两个外部依赖。脚本放 `temp/`，**用完删除**。
   期望结果：`added` 数 == 索引条目数，`deleted` 为 0，第二遍增量全 0。
6. **版本探针**：面板设置里两个版本号；或 `PSL_Version()`。

---

## 12. 常见故障速查

| 现象 | 先查 |
|---|---|
| 面板白屏 | `cep_logs`；manifest 路径；PlayerDebugMode |
| 提示"宿主脚本未加载/版本不一致" | 两处版本号是否同步；是否彻底重启过 PS |
| 点了功能没反应 | 该 `PSL_*` 函数是否随版本号一起加载（设置里看脚本版本） |
| 素材不显示 / 只显示分类 | `NODEIO` 是否 null；扫描是否抛错；`unreadable` 是否过滤掉了该分类 |
| 排序/加星丢失 | 路径正反斜杠；id 与 file 是否一致；索引是否被写坏 |
| 缩略图空白 | 命名规则 A/B 是否匹配；`file://` 参数；缩略图文件是否存在 |
| 插到人物后方提示"命令当前不可用" | 活动图层是否停在隐藏层（切底图那步） |
| 插到人物后方成功却弹错误 | 蒙版判定是否又改回查 `layerMask` |
| 发布报 422 | 同名附件未删（脚本已处理，检查是否改过脚本） |

---

## 13. 改动守则（给下一个模型）

1. **保持双通道等价**：改扫描行格式/字段顺序，必须同时改 `nodeScanCategory`（前端 Node 通道）、`PSL_ScanCategory` / `PSL_ScanStep`（宿主 PS 通道）、`parseScanLine`（解析）三处。
2. **不要碰用户资产**：`order`、`starred`、`.meta.json`、`.mu_index.json` 是用户数据，任何迁移都要可逆、要有 dirty 标记。
3. **性能红线**：任何"遍历全库"的操作不得放在 PS 主线程；前端循环避免 O(n²)（本项目曾因 `findIndex` 配对在 1200 条时变慢）。
4. **改宿主脚本必升版本号**，否则等于没改。
5. **临时脚本进 `temp/`，用完删除**；根目录不许留 `_tmp_*`。
6. **不擅自打包、不擅自发版**（用户明确要求过）；改代码升 Patch 号即可。
7. **汇报要诚实**：没在 PS 里跑过就写"仅语法/逻辑验证"。

---

## 14. 术语

- **CEP**：Adobe 的扩展宿主（Chromium Embedded Framework + ExtendScript 桥）
- **素材根 / assetRoot**：用户在设置里选的目录，下面一层就是分类文件夹
- **分片（slice/step）**：PS 链路把扫描切成 60 条一片，避免长时间占主线程
- **指纹（fp）**：`mtime:size`，用于增量判断文件是否变化
- **假缩略图**：命名像缩略图、实际被当成素材入库的 PNG；`migrateState` 会剔除
- **幽灵素材**：索引里有、磁盘上已不存在（或路径失配）的条目，点开会报错