<div align="center">

# 🎨 MuMu助手 · MuMuHelper

**免费开源的 Photoshop 素材库管理扩展**

把散落的素材收进一个「秒开」的素材库 · 一键插入 PS 画布 · 多电脑远程共享 · 自带自动更新

![版本](https://img.shields.io/badge/版本-v32.3.4-2ea44f)
![平台](https://img.shields.io/badge/平台-Windows%20%7C%20macOS-0078d4)
![开源](https://img.shields.io/badge/开源-是-green)
![更新](https://img.shields.io/badge/更新-2026.12-orange)

</div>

---

## ✨ 功能特性

<div align="center">

<table width="75%" align="center">
<thead>
<tr><th align="left">功能</th><th align="left">说明</th></tr>
</thead>
<tbody>
<tr><td><strong>📁 素材库管理</strong></td><td>分类文件夹、缩略图网格、本地索引 <strong>秒开</strong>,万级素材不卡顿</td></tr>
<tr><td><strong>🖱️ 一键插入</strong></td><td>点击或拖拽素材即插入 PS 画布,自动缩放适配目标图层</td></tr>
<tr><td><strong>🧍 插入到人物后方</strong></td><td>右键素材一步垫到人物背后:自动「选择主体」→ 反选 → 加图层蒙版,不用手动抠图</td></tr>
<tr><td><strong>💾 保存素材</strong></td><td>选中多个图层一键合并存为素材,自动生成缩略图</td></tr>
<tr><td><strong>⭐ 加星置顶</strong></td><td>常用素材加星排序,支持手动拖拽调整顺序</td></tr>
<tr><td><strong>🔍 快速搜索</strong></td><td>按名称 / 分类即时过滤,秒级定位素材</td></tr>
<tr><td><strong>🔄 远程素材库</strong></td><td>SMB 同步,多台电脑共享同一个素材库</td></tr>
<tr><td><strong>💻 跨平台</strong></td><td>Windows 与 macOS 同一套代码,部署脚本各自提供</td></tr>
</tbody>
</table>

</div>

---

## ⚖️ 与同类产品对比

> 基于各产品官网 / 公开信息核实(2026-08)

<div align="center">

<table width="75%" align="center">
<thead>
<tr><th align="left" nowrap>对比项</th><th align="left"><strong>MuMu助手</strong>(本仓库)</th><th align="left">某牛</th><th align="left">某定设计</th></tr>
</thead>
<tbody>
<tr><td nowrap><strong>💰 价格</strong></td><td><strong>免费 · 开源 · 无广告</strong></td><td>免费(约九成功能)</td><td>会员订阅(15 天免费体验)</td></tr>
<tr><td nowrap><strong>📦 素材库</strong></td><td><strong>本地素材库</strong>:分类 / 缩略图 / 秒开索引 / 加星 / 多选合并</td><td>素材库:免扣素材 / 电商模板(云端)</td><td>模板素材:本地复用 + 在线模板库</td></tr>
<tr><td nowrap><strong>🔐 素材归属</strong></td><td><strong>100% 本地,数据完全自控</strong></td><td>云端,依赖厂商服务器</td><td>云端,依赖某定服务器</td></tr>
<tr><td nowrap><strong>🖥️ 多电脑同步</strong></td><td><strong>SMB 自建服务器</strong>,不经第三方</td><td>云端上传分享</td><td>云端同步(团队付费)</td></tr>
<tr><td nowrap><strong>💿 平台</strong></td><td>Windows + macOS</td><td>Windows + macOS</td><td>Windows + macOS(PS 2017+)</td></tr>
<tr><td nowrap><strong>🐙 开源</strong></td><td><strong>是(GitHub 公开源码)</strong></td><td>否</td><td>否</td></tr>
</tbody>
</table>

</div>

---

## 🚀 快速开始

### 🪟 Windows

1. 下载最新版 `MuMuHelper-v*.zip` → [Releases](https://github.com/fouliny/layerlibrary/releases)
2. 解压后双击 **【一键部署MuMu助手.bat】**
3. 重启 Photoshop → `窗口 → 扩展(旧版) → MuMu助手`

### 🍎 macOS

1. 下载最新版 `MuMuHelper-v*.zip` → [Releases](https://github.com/fouliny/layerlibrary/releases)
2. 解压后双击 **【一键部署MuMu助手.command】**

   > 若提示没有执行权限,在终端执行:
   > ```bash
   > bash 一键部署MuMu助手.command
   > ```
3. 重启 Photoshop → `窗口 → 扩展(旧版) → MuMu助手`

> 💡 未签名扩展需启用调试模式:Windows 部署脚本自动写注册表;macOS 自动执行 `defaults write` 启用,无需手动操作。

---

## 🔄 远程素材库(多电脑共享)

<div align="center">

<table width="75%" align="center">
<thead>
<tr><th align="left">方式</th><th align="left">填写示例</th><th align="left">说明</th></tr>
</thead>
<tbody>
<tr><td><strong>📁 SMB 共享</strong></td><td><code>smb://服务器/共享/素材库</code> 或 <code>\服务器\共享\素材库</code></td><td>任一台电脑更新素材,其他电脑点「检查素材」即同步</td></tr>
</tbody>
</table>

</div>

- 同步由「检查素材」按钮**手动触发**,不会自动改动本地素材
- 同步 / 重建全程进度条提示,完成自动跳转到新素材

---

## 📜 更新历史

- 🆕 **v32.3.4** — 修复「插入到人物后方」功能正常但仍然弹报错：蒙版判定改为看动作是否抛错（图层组的 `layerMask` 属性在部分 PS 版本返回 null，会把已建成功的蒙版误判成失败）
- 🆕 **v32.3.3** — 修复「插入到人物后方」点了没反应：隐藏素材后活动图层停在隐藏层上，而「选择主体」对隐藏图层不可用（报“命令当前不可用”）；现在先把活动图层切到文档最底层的背景层再选主体
- 🆕 **v32.3.2** — 「选择主体」改按 PS 录制动作形态调用（三种写法依次兜底），全程写日志到临时目录，便于排查卡在哪一步
- 🆕 **v32.3.1** — 新增右键「插入到人物后方」：自动插入素材 → 隐藏素材 → 选择主体 → 反选 → 给素材加图层蒙版 → 显示，一步把素材垫到人物背后，不用手动抠图（需 CC 2018 及以上，低版本会明确提示）
- 🆕 **v32.3.0** — 打开速度大幅提升：素材枚举与校验改走 Node 直读文件系统，不再让 Photoshop 主线程逐个 stat 文件（开面板由 3~5 秒降到毫秒级，实测全量 267ms、日常增量 26ms）；视图加 DOM 缓存、缩略图并发翻倍、启动同步推迟到首次交互；同时修复缓存写满静默丢数据、每次启动整库回写、索引反斜杠路径导致手动排序丢失等问题
- 🆕 **v32.2.9** — 缩略图加载提速：预览图直接 file:// 秒开不再走慢速降级；缺缩略图的存量 psd 后台自动补生成（滚动不再占位割裂、延迟几秒）
- 🆕 **v32.2.8** — 插入细节：单层素材直接复制该层不套组（插入后保持图层形态）；多层素材才编组整体复制不闪烁
- 🆕 **v32.2.7** — 插入不再闪烁：素材 PSD 顶层先整理成单一组再整体复制，目标画布只重绘一次（多层散图层/混合结构也一样）
- 🆕 **v32.2.6** — 远程同步缩略图规则：远程缩略图比本地小才覆盖（远程小图覆盖本地大图，本地已压缩的小图不被远程旧大图覆盖回去）
- 🆕 **v32.2.5** — 缩略图策略定稿：存量超大缩略图一次性全部压缩到 120px（工具直压，不再随重建索引自动压缩）；新素材入库缩略图即 120px，库内缩略图保持轻量，快速滚动预览流畅
- 🆕 **v32.2.4** — 缩略图瘦身：新素材缩略图直接保存 120px；卡片默认 120px 正方形 + 底部名称覆盖条；面板最小宽度 320，设置齿轮并入搜索框
- 🆕 **v32.2.3** — 修复「组 + 普通图层」混合选中保存的素材插入报「非法参数」：嵌套组跨文档复制改递归逐层重建；底部按钮更名「添加入库」；老版 PS（CEF）图标按钮居中兼容
- 🆕 **v32.2.2** — 远程同步/重建索引提速：SMB 检查素材先对比根目录索引，只复制指纹不同的文件（不再全量遍历远程）；重建索引改增量指纹扫描，只处理新增/变化的素材
- 🆕 **v32.2.1** — 排序随库走：分类顺序/素材手动排序固化进库内 `.mu_index.json`，U盘拷贝、换机、远程同步后排序一致（不新增文件）；远程同步改增量更新（只处理新增/更新素材）大幅提速；Windows↔macOS 拷贝素材库自动过滤旧路径条目并恢复排序
- 🆕 **v32.2.0** — 宽面板分类栏拖拽排序、多选保存自动编组、插入整组一次到位不再逐层闪烁

---

## 📄 声明

本项目为个人开源项目,与 Adobe 无关联。Photoshop 为 Adobe 注册商标。

---

## ⚖️ 免责声明

1. 本项目仅为开源的图形编辑器代码工具,项目源代码遵循 **MIT 协议** 开源分发,**仅提供编辑能力,不内置任何受版权保护的第三方模板、图片、字体、插画素材**。

2. 使用本软件进行设计时,由使用者自行上传、导入、引用的图片、字体、海报模板、图标、文案等一切第三方素材,其著作权、商标权、肖像权等相关法律责任全部由**使用者本人承担**。
使用者有义务确认所使用素材具备合法授权、满足商用或非商用使用条件;若因素材侵权引发纠纷,项目作者、贡献者不承担任何连带责任。

3. 本软件按“原样”提供,不提供任何形式的明示或暗示担保,不保证软件无缺陷、无故障、可满足特定业务目标。在法律允许最大范围内,项目版权持有人与贡献者,不对因使用或无法使用本软件所产生的任何直接、间接、附带或衍生损失承担赔偿责任。

4. 本项目仅为技术实现参考,产品功能思路参考市面上同类在线设计产品,**未复制、逆向、盗用任何竞品的源代码、UI资源、模板素材**。

5. 任何人 Fork、二次修改、私有化部署、二次分发本项目,同样需要遵守本免责条款;二次部署后的实例产生的侵权、纠纷,由部署运营方自行承担全部法律责任。

> 提示:如果你需要商用,请自行完成素材版权合规审核,不要直接抓取其他商业平台模板资源用于你的项目。
