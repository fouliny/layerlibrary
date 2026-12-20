# BUILD.md · MuMu助手 工程交接文档

> **这份文档是给 AI/开发者接手项目用的，不是给人看的宣传页。**
> 目标：任何人（或任何模型）读完这一篇，能立刻定位代码、安全改动、正确构建发布，且不踩已知的坑。
> 面向用户的介绍看 `README.md`；本文只讲"它怎么运作、改动要注意什么"。

**项目一句话**：一个跑在 Adobe Photoshop 里的 CEP 扩展，把磁盘文件夹当素材库（分类=文件夹、素材=文件），提供秒开浏览、一键插入画布、插到人物后方、SMB 远程同步、自动更新。

**当前版本**：`33.0.0`（真源：`version.json`，由 `scripts/bump-version.ps1` 同步到各代码文件）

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
JSX/hostscript.jsx       宿主脚本（2161 行 / 102KB）：PS 文档操作、文件搬运、SMB 同步、缩略图生成
index.html               面板骨架（281 行）：工具栏、分类栏、网格、右键菜单、弹窗
main.js                  面板逻辑（4022 行 / 192KB）：状态、扫描、渲染、同步、更新
styles.css               样式（869 行）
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

**真相优先级**：磁盘 > `.mu_index.json` > localStorage。
localStorage 是缓存与快速启动层，磁盘永远是真相；索引对不上时以扫描结果为准。

缩略图命名（两套规则，扫描时都要认）：
- 规则 A（本库绝大多数）：`X_t.png`，对应素材 `X.psd`
- 规则 B（新保存生成）：`X_t_<时间戳>.png`，对应 `X_<时间戳>.psd`（时间戳不要求相等，同前缀即可配对）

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
- 所有字符串参数用 `esc()` 转义（已处理 `\ ' \r \n \t`，其中换行必须转义，否则生成的 JSX 字面量断行 → 语法错误 → 整条链路失效）。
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
`init()` → `loadSettings` → `loadState` → `migrateState` → `loadScanIndex` → 先渲染（此时用 localStorage + `.mu_index.json`，**秒开**）→ `ensureHost()` → `whenIdle(() => runBackgroundSync(), 2000)`（首次交互或最多 2 秒后才跑后台校正）。
**渲染绝不能等扫描**，这是"秒开"的关键；扫描只做后台校正。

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

---

## 10. 构建 / 发布 / 部署

### 10.1 打包
```
build-release.bat
```
做的事：从 `version.json` 取版本 → 跑 `scripts/check-version.ps1` 校验四处版本号一致 → 打包运行时文件 → `releases\MuMuHelper-v<版本>.zip`。
包内固定目录与运行时文件：`CSXS/` `JSX/` `images/` `vendor/` `index.html` `main.js` `styles.css` `brushes.js` `brushes.css` `brush-abr.js` `brush-shared.js` 两个部署脚本 `README.md`（不含 BUILD.md / temp / releases）。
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