# CoReader Rust 阅读预览

项目仅维护 Rust/Tauri 客户端，正式阅读器入口为 `prototypes/tauri-reader/index.html`、`app.jsx`，动态挂载 `src/renderer/main.jsx` 与 `src/renderer/reader-view.js`。Tauri 通过桌面接口调用 Rust 宿主和本机任务服务。PDFium 单 worker 默认绘制页面，PDF.js 提供正文文字层，也可手动切换或在 PDFium 故障时回退。预览从系统文件选择器或原生拖放打开 PDF。

## 构建与启动

Windows 需要 MSVC Rust 1.94 或更新版本、C++ Build Tools 和 WebView2。Tauri 构建使用 `src-tauri/Cargo.lock`。下面的命令都从 CoReader 项目根目录执行。 [Tauri 构建要求](https://v2.tauri.app/start/prerequisites/)

```powershell
npm run build:tauri-preview
cargo build --locked --manifest-path src-tauri/Cargo.toml
npm run dev:tauri-preview
```

启动脚本创建或复用 `node_modules/.coreader-tauri-preview/default/` 内的测试库，内含随项目提供的 *Attention Is All You Need*。如果要测试其他文档，可以在启动命令后用 `--` 传入本地 PDF 路径，文件会导入该测试库。Rust 宿主要求数据目录含有预览专用标记，WebView 配置也保存在此目录下。

Windows Rust 版可在「设置 → 显示设置」切换 PDFium 单、双 worker，以及独立开启「PDFium 高清预渲染」。默认单 worker、关闭预渲染。双 worker 或开启高清预渲染时直接绘制原分辨率。空闲 worker 沿当前方向预绘最多三页，独立位图缓存最多 64 MiB。反向滚动、缩放或切换文档会清理旧任务和缓存。

隔离预览仍可设置 COREADER_PDFIUM_WORKER_EXPERIMENT=1，用于比较关闭低清滚动预览时的表现。

Rust 安装包的 `runtime/translation/` 保留推理引擎。`offline-models-v1` Release 提供两种 GGUF 权重及许可证。模型下载按固定文件名和 SHA-256 校验，默认保存在用户数据目录的 `translation-models/`。设置中可以更改、打开或恢复目录，也可以卸载自己下载的权重。

Windows 过渡包接受旧 Electron 应用内更新传入的 `/SILENT /CLOSEAPPLICATIONS /RESTARTAPPLICATIONS`。安装器优先识别发起更新的进程，旧进程已退出时再从 Inno Setup 注册信息及默认目录寻找原版。它在独立的安装和数据目录中校验并合并旧库。只有 React 界面已启动且 Rust 能读取论文库，安装器才确认升级完成，并切换原先指向 Electron 的 Windows 快捷方式。任何安装、迁移或启动失败都会回滚 Rust 安装文件，保留原库、重新打开旧 Electron，并写入 `electron-transition-error.txt`。

构建此候选包时，将 `COREADER_APP_VERSION` 与 `COREADER_RUST_TRANSITION_VERSION` 设为同一稳定版本号，将 `COREADER_RUST_APP_EXE_A` 指向 Release 模式编译的 Rust 宿主，并运行 `scripts/package-rust-test-win.mjs`。过渡包沿用旧更新器支持的 `CoReader-<version>-Setup-win-x64.exe` 文件名。用于隔离验收的稳定版本号无需发布到 GitHub；旧版启动的 Chromium 可以用专属本机 TLS 测试源检查同样的更新契约。

Windows x64 的 Rust 预发布版采用独立安装和数据目录。安装后先关闭旧版和预发布版，再从 PowerShell 手动迁移旧库。

```powershell
$app = Join-Path $env:LOCALAPPDATA 'Programs/CoReader Rust Test/CoReader-Rust-Test.exe'
$oldLibrary = Join-Path $env:APPDATA 'CoReader'
$migration = Start-Process -FilePath $app -ArgumentList ('--migrate-electron "{0}"' -f $oldLibrary) -PassThru -Wait
if ($migration.ExitCode -ne 0) { throw 'CoReader 旧库迁移失败' }
Start-Process -FilePath $app
```

这一步会把论文和记录合并到 `%APPDATA%/CoReader Rust Test`，保留原库和 Rust 库已有记录。历史旧库可能位于 `%APPDATA%/English Lit Reader`，请按实际位置调整 `$oldLibrary`。

旧预览还开着时，可给新构建和启动命令指定同一个 `CARGO_TARGET_DIR`，并给启动命令设置 `COREADER_TAURI_PROFILE`，例如 `notes`。该配置名会在预览目录下使用独立 SQLite 和 WebView2 配置。

新配置默认使用 PDF.js。可在「设置」的「显示设置」中改用 PDFium 单 worker。要启用原生绘制，先按已有步骤构建 worker 并准备原生库。PDFium 退出或无法加载时由 PDF.js 接手当前页，文字层继续由 PDF.js 提供。 [PDFium 准备步骤](../../docs/rust-migration-pdfium-phase-1.md#启动)

## 笔记

论文阅读页的「笔记」提供本文和全局两个范围，论文库也有独立的「全局笔记」入口。本文笔记加入全局后继续使用同一个 ID、正文和修订号。可在原文关联当前页，在任一入口点击来源回到所关联的论文及页码。

预览沿用现有富文本编辑器和 SQLite 的 `notes` 表。Rust 在保存时校验正文，拒绝过期修订。笔记操作菜单可通过系统保存对话框导出 Markdown，默认打开当前测试库的 `exports` 目录。只更改标题、查看来源或切换范围时，编辑器生成的临时排版调整不会写回旧正文。

## 高亮、批注与定位

- 在 PDF 文字层选中文字，可用划词工具添加四色高亮或批注。相同原文的高亮与批注可独立编辑或删除。批注可在原文悬停预览、双击编辑，也可从「高亮与批注」列表定位回原文。跨页选区保存各页的坐标。
- 「目录」优先读取 PDF 内置书签，缺少书签时根据正文标题生成。正文搜索可通过「搜索」或 `Ctrl+F` 打开，`Enter` 到下一处，`Shift+Enter` 到上一处，`Esc` 关闭。
- Rust 沿用 Electron 的数据读取顺序。优先读取 `reader_data` 中的标记快照，缺少快照时读取旧 `marks` 表。新增、编辑和删除通过事务保存快照，保留旧表和 PDF 文件。像素绘制路径切换时，PDF.js 文字层继续提供搜索与定位。

## 双语对照阅读

在论文中打开「对照阅读」可同步滚动原文和译文。点击译文可定位原文，原译分栏与译文内侧宽度均可调整，译文字号独立保存。预览记住每篇论文的对照开关和阅读页码。

Rust 直接读取隔离库原有的 `parallel_translations`、`parallel_hidden` 和 `parallel_merges`。已有译文显示原模型名。段落菜单支持删除（隐藏）、恢复和取消合并。两段相邻页的已有译文可以归入同一组合并记录，并保留各自的文本、模型与位置。此操作无需模型调用。若旧译文源文本无法与当前段落可靠匹配，可从该页的「旧译文未能定位到原文」展开查看。

对照版面使用现有 ONNX 识别与 PDF.js 的文字、绘图和公式几何分析。ONNX 资源不可用时沿用几何分段。可翻译单段、本页、本章或全文，也可跨页联合翻译。模型返回的分界和公式标记都通过校验后，才一起保存两段译文。对照译文默认跟随通用翻译，在段落菜单可单独选择模型。

## 功能栏与模型

在论文内选择「功能卡片」打开工作区。划词翻译、最近阅读、术语解释、高亮与批注、笔记、论文分析、参考文献、内容解析、阅读助手、相册、白噪音和时钟使用同一套卡片外壳与布局规则。管理抽屉可启用或拖出卡片、切换左侧／右侧／底部停靠。

长按卡片头中间的三点可收成胶囊后拖动，按 Esc 或未移动即松手会恢复。底栏内的胶囊为竖向，离开底栏后切换为横向。侧栏支持单列、同排两列和跨两列停靠，拖走双栏中的一张卡片后，其余卡片立即补位。已有宽卡片时，它上方成排的窄卡片联动调高；其余窄卡片分列调整。将胶囊停留在另一张卡片上可预览合并，最多叠放三张，支持切换和拆分。切卡、折叠和进入对照阅读均保留已启动任务。导入相片保存到隔离库，白噪音收藏组合与时钟显示偏好也随该配置恢复。

工作区可使用深色、浅色或系统外观。启用 Bing 壁纸取色后，卡片和拖动胶囊共用强调色。系统减少动态时，直接呈现交互的最终状态。

用新隔离配置验收旧布局时，可从项目终端运行 `npm run dev:tauri-preview -- --layout <布局 JSON 路径>`。启动器复制快照到该预览配置，首次打开阅读器时读取 Electron 布局字段，之后将修改保存到预览自己的 WebView 配置。原布局文件仍可供其他配置复用。

功能栏「模型设置」接受 OpenAI 兼容 API 的端点和模型 ID，也可选择本地 Hy-MT2 或 Haidass。离线运行复用 `release/runtime/haidass`，版面识别复用 `release/runtime/layout`。Tauri 通过本机受限任务接口复用现有 Node 翻译、分析和 ONNX 模块。每次启动发放新的本地媒体访问凭据。自定义相册及白噪音目录由原生选择器授权，之前只存了目录路径的测试配置需要从选择器重新选择一次。

## 验证范围

在 Windows 项目终端运行 `node prototypes/tauri-reader/verify.mjs`。脚本每轮创建独立测试库，以正式界面验收 PDF 导入、媒体授权、独立模型路由、参考文献与摘要、旧布局及重启恢复、卡片长按取消、旧批注、目录和正文搜索。PDF 验收覆盖默认 PDF.js、单个 PDFium worker，以及终止 worker 和缺少原生库时的回退。可重复添加 `--pdf 路径`，在其他论文上验收对照图表或公式。自动化从原生拖放桥注入隔离 PDF 路径，覆盖 WebView2 到入库，资源管理器的实体鼠标手势需手动复核。

默认同时运行笔记验收，覆盖旧富文本、本地和全局共用记录、原文跳转、系统对话框导出 Markdown、旧修订冲突及重载恢复草稿。脚本核对导出内容和 Electron 转换结果，以及原始 PDF 文件散列。`--notes-only` 单跑笔记，`--official-only` 单跑正式阅读器用例。

`--shell-only` 冒烟测试论文库、模型中心、PDF 和原生全屏。可额外传入 `--headless` 用 Edge 检查界面加载。其余验收需要真实 WebView2。

厂商 OAuth 与订阅接入属于后续批次。当前预览验收平台为 Windows WebView2。日常启动命令为 `npm run dev`（等价于 `npm run dev:tauri-preview`）。
