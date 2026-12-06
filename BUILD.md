# BUILD · MuMu助手 构建与发布说明

> 给未来的自己和协作者看：改完代码怎么打包、怎么发版、装到哪。
> 版本号只有**一个真源**，其余全部由脚本自动读取。

---

## 一、版本号规则

语义化三段：`主版本.次版本.修订号`（如 `32.2.9`）。小改动只升最后一位，功能级改动升中间位，大改升首位。

| 位置 | 谁维护 | 说明 |
|---|---|---|
| `JSX/hostscript.jsx` 的 `PSL_SCRIPT_VERSION` | **手动改，唯一真源** | 打包和发版脚本都从这里读版本号 |
| `main.js` 的 `REQUIRED_SCRIPT_VERSION` | 手动同步 | 面板启动时比对 host 脚本版本，不一致会提示重装 |
| `README.md` 顶部徽章 + `📜 更新历史` 首条 | 手动改 | 发版说明从这里自动提取，格式必须保持 `- 🆕 **v32.2.9** — 说明文字` |
| `CSXS/manifest.xml` 的 `ExtensionBundleVersion` | 可选同步 | CEP 元信息，只用于排查"装的是哪版"，不影响更新检测 |
| `releases\MuMuHelper-v<版本>.zip` | build-release.bat 自动命名 | 不要手动改名 |

发版前检查清单：

1. 改 `PSL_SCRIPT_VERSION`
2. 同步 `main.js` 的 `REQUIRED_SCRIPT_VERSION`
3. 在 README 更新历史顶部加一条 `- 🆕 **v新版本** — 改了什么`
4. 打包 → 发布

---

## 二、打包

双击或在命令行运行：

```
build-release.bat
```

脚本做的事：

- 从 `JSX/hostscript.jsx` 正则读取版本号
- 把运行时文件压进 `releases\MuMuHelper-v<版本>.zip`：
  `CSXS\`、`JSX\`、`images\`、`index.html`、`main.js`、`styles.css`、所有 `*.bat`（除 `build-release.bat`）、所有 `*.command`、`README.md`
- 不包含：`temp\`、`releases\`、`.git\`、`*.md` 构建文档本身

打完先自检一次：

```
Expand-Archive releases\MuMuHelper-v32.2.9.zip -DestinationPath $env:TEMP\mumu_check -Force
Get-ChildItem $env:TEMP\mumu_check -Recurse -Depth 1
```

压缩包里应能看到 `CSXS`、`JSX`、`images` 三个目录和 `index.html`、`main.js`、`styles.css`、两个部署脚本、`README.md`。缺一个装上去就是白屏或脚本加载失败。

---

## 三、发布（GitHub Releases）

前置：本机 git 已经保存过 GitHub 凭据（成功 push 过一次即可），且已经跑过 `build-release.bat`。

```
pwsh -File publish-release.ps1
```

脚本流程：

1. 定位 git（PATH 优先，回退 `C:\Program Files\Git\cmd\git.exe`）
2. 从 git credential store 取 token
3. 读 `PSL_SCRIPT_VERSION`
4. **从 README「📜 更新历史」自动生成 Release 说明**：命中当前版本的条目作为"本次更新"，再取 5 条更早的作为"此前版本亮点"，末尾追加固定部署说明
5. 按 tag `v<版本>` 建 Release（已存在则复用，不覆盖）
6. 同名附件先删后传，避免 GitHub 422
7. 回读校验附件列表

所以**发版文案不用再手写**——只要 README 更新历史写对了，Release 说明就是对的。

> 仓库地址写在脚本里：`$repo = "fouliny/layerlibrary"`，仓库改名或迁移时改这一行。

---

## 四、部署（本机/客户端安装）

扩展目录固定为：

```
%APPDATA%\Adobe\CEP\extensions\com.pslib.layerlibrary
```

- Windows：`一键部署MuMu助手.bat` → xcopy 到上面目录 + 写 `HKCU\Software\Adobe\CSXS.9~13` 的 `PlayerDebugMode=1`（未签名扩展必需）
- macOS：`一键部署MuMu助手.command` → 复制到 `~/Library/Application Support/Adobe/CEP/extensions/` + `defaults write` 打开调试模式

装完重启 Photoshop，入口在 `窗口 → 扩展(旧版) → MuMu助手`。

⚠️ 部署脚本用的是全量复制，**不要在开发目录里直接跑它**——会把 `temp\`、`releases\`、`.git\` 一起搬到扩展目录。要本地调试，直接把本目录当作扩展目录用（它本来就是），改完重开面板即可。

---

## 五、目录约定

```
CSXS\manifest.xml        CEP 清单：入口、尺寸、图标、CEF 参数
JSX\hostscript.jsx       扩展宿主脚本（在 PS 的 ExtendScript 里跑）：保存/插入图层、生成缩略图、读写磁盘
index.html               面板结构
main.js                  面板逻辑：渲染、搜索、索引、同步、更新
styles.css               面板样式
images\                  面板图标（明/暗两版）
releases\                打包产物（.gitignore 已忽略，只有最近 3 个留在这里，旧的进 releases\_archive\）
temp\                    临时脚本目录：调试用的小脚本随手丢这里，**用完直接删**。不入仓库、不参与打包
build-release.bat        打包
publish-release.ps1      发布
一键部署MuMu助手.bat/.command   客户端安装
README.md                对用户：功能、安装、更新历史（发版文案的来源）
BUILD.md                 对开发者：就是本文
```

---

## 六、已知的坑

- **CEF 参数**：`manifest.xml` 开了 `--disable-web-security`、`--allow-file-access-from-files`，是为了缩略图直接走 `file://` 秒开。要改这块，先确认 `main.js` 里 `fileUrl()`、`thumbLoad()` 的降级链路还能走通。
- **跨平台换行**：`*.command` / `*.sh` 必须 LF（`.gitattributes` 已锁定），改这两个文件别用会转 CRLF 的编辑器，否则 Mac 上 bash 直接报错。
- **面板最小宽度**：`manifest.xml` 的 `MinSize.Width=320` 必须和 `styles.css` 里 `.panel` 的 `min-width: 320px` 保持一致，否则拖窄会控件堆叠。
- **PS 里调试**：脚本报错看 `C:\Users\<用户>\AppData\Local\Temp\cep_logs` 或 PS 的 `Help → System Info`；面板里的 `console.log` 只在开启调试模式时可见。
- **版本错位提示**：用户升级后若提示脚本版本不一致，是 `REQUIRED_SCRIPT_VERSION` 和 `PSL_SCRIPT_VERSION` 没同步，或装的是旧包。