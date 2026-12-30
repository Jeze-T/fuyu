# 浮语测试指南

自动化测试覆盖前端状态、请求归属、上下文和数据库逻辑。划词、剪贴板、窗口拖动和切换焦点需要在 Windows 桌面上验收。

## 实际跑过的检查

以下结果按产生它们的构建记录。Windows 桌面自动化启动了真实的浮语、WebView2 和 SQLite。划词、剪贴板和窗口专项还操作了 Windows 原生窗口。模型响应由本机测试服务返回，可以核对浮语实际发出的请求与写入的数据。商业模型的连通性和回答质量需要另外验证。

| 验证版本 | 实际结果 | 原始日志 |
| --- | --- | --- |
| 23 项修复复审版 | 类型检查、Vite、Rust 格式和严格 Clippy、NSIS 构建通过。Vitest 359 项通过，Rust 394 项通过、1 项默认忽略。Windows 重试记录合计 25 个场景通过，包括普通聊天、停发、草稿、历史、图片、对比采纳、MCP 审批、备份往返、Chrome、剪贴板和两项 SQLite 并发测试。Chrome 此前有间歇超时。 | `review-repair-final-gates.json`、`vitest-review-repair-final.log`、`rust-test-review-repair-final.log`、`acceptance-one-click-review-repair-retry.log` |
| 滚动摘要修复版 | 类型检查、Vite、Rust 格式和严格 Clippy 通过。Vitest 366 项通过，Rust 397 项通过、1 项默认忽略。下文列出的 8 个桌面场景在同一轮通过。摘要专项实际核对了出站正文与图片、合并旧摘要、压缩失败回退，以及 SQLite 原文和附件保留。 | `supplemental/summary-budget-repair-bldl5Bib/` 中的 `typecheck.log`、`Build-results.json`、`Rust-results.json`、`vitest.log`、`rust-test.log`、`desktop-summary-and-regression.log` |
| 共享窗口拖动修复版 | Vite、Rust 格式和严格 Clippy 通过。窗口专项首轮未通过，复跑在真实窗口验证了主窗拖动、译文固定前后与取消固定后的拖动、切窗以及 Esc。同一个隔离构建的模型对比与采纳、MCP 配置与扫描各复跑 3 次，均通过。前一版的 366/397 项单测计数归属前一版。 | `supplemental/fuyu-shared-window-drag-9cr42n/` 中的 `Build-results.json`、`clippy.log`、`desktop-shared-window-drag*.log`，以及 `supplemental/fuyu-docs-stability-liZwfe/` 中的 `repeat-results.json`、`repeat-*.log` |
| 安装与旧库升级 | 早期正式版实测 v18→v19。最新拖动修复版的 Windows x64 NSIS 安装包也已在本机实装，从 v19 升到 v20。校验了安装后程序，确认主窗能打开、会话原文和附件及模型配置保持一致，SQLite 检查通过。历史完整降级演练使用的是 v18。 | `FuyuBackups/Before-ReviewRepair-20261228-153003/database-after.json`、`FuyuBackups/Before-SharedDrag-20261230-220855/database-after.json`、`supplemental/fuyu-windows-release-VQ8uYz/bundle.log`、`desktop-full-rollback-final.log` |

原始验收日志保存在开发机的 `D:\FuyuBuild\fuyu-personal-selection-chat`。`FuyuBackups` 位于同盘 `D:\FuyuBuild` 下。早期音标验收实际查到了 `apple` 的英式和美式音标，朗读验证了 Windows 播放完成与取消事件，验收时使用静音。VS Code 编辑区和集成终端在早期版本有取词记录，下方的直接粘贴步骤供按安装版复测。

README 的三张截图来自当前拖动修复版的隔离程序。截取时重新走了浏览器划词、翻译、在线音标查询、Esc 和「问 AI」带入引用。译文由本地测试服务提供，音标来自真实词典接口。

## 复测方法

下面的命令和手动清单用于开发时按改动范围复测。`npm run mock` 的手动配置、静态渲染预览截图、重新生成 Office 文件，以及干净系统首次联网安装 WebView2，都属于可选复测项。本次核对依据上面的原始日志。

### 自动化检查

在装好项目依赖的仓库根目录依次运行以下命令。Rust 命令建议在目标 Windows 工具链上执行。

```bash
npm exec -- tsc --noEmit
npm run build
npm test -- --maxWorkers=1 --minWorkers=1
cd src-tauri
cargo fmt --check
cargo test -- --test-threads=1
cargo clippy --all-targets -- -D warnings
```

Vitest 检查草稿、对比、设置和事件等前端行为。Rust 测试覆盖对话终态、历史与备份、摘要预算及存储等行为。依赖网络的用例按测试自身的忽略标记处理。

如果单独运行 Cargo 时提示缺少前端资源，先在仓库根目录运行 `npm run build` 生成 `dist/`。Tauri 的配置通过 `script-src 'self'` 约束脚本来源，启动逻辑放在前端模块中。

### 用本地模拟模型手动测试

在仓库根目录运行 `npm run mock`。在「设置 → 模型」添加自定义服务商，填入地址 `http://127.0.0.1:8791/v1` 和模型名 `mock-model`，API Key 留空。用测试内容发消息，发送「慢」可以留出点停止的时间。模拟服务会在终端记录请求，便于核对输入和结果。

### Windows 隔离端到端测试

使用 Node.js 22.13 或更高版本、已安装的 Windows WebView2 和对应的 Rust 工具链。以下 PowerShell 命令将测试应用与正式版使用的数据目录分开。自动化脚本会为测试应用准备临时配置，并启动本地模型服务，使用虚构的会话内容和图片。

```powershell
$acceptConfig = Join-Path $env:TEMP ("fuyu-acceptance-" + [guid]::NewGuid().ToString("N") + ".json")
'{"identifier":"com.floatai.personal.acceptance"}' | Set-Content -LiteralPath $acceptConfig -Encoding Ascii
npm run tauri -- build --no-bundle --config $acceptConfig -- --locked
if ($LASTEXITCODE -ne 0) { throw "隔离版构建失败" }

$target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { 'src-tauri\target' }
$bin = Join-Path $target 'release'
New-Item -ItemType Directory -Force -Path acceptance | Out-Null
Copy-Item (Join-Path $bin 'fuyu.exe') 'acceptance\fuyu-acceptance.exe'
$loader = Join-Path $bin 'WebView2Loader.dll'
if (Test-Path -LiteralPath $loader) { Copy-Item $loader acceptance }

powershell -NoProfile -File tools\accept-personal.ps1 -Scenarios personalReviewRequests,personalReviewSummary,personalReviewDraftAndWrites,compareRun,mcpToolCall,imageGen,backup,importRoundTrip
```

验收脚本会启动真实的 Tauri、WebView2 和 SQLite，记录模型 HTTP 请求与存储结果。可按需选用更小的场景集，例如只填 `personalReviewSummary` 复查摘要和图片是否按预期发给模型。

调查间歇性失败时，用同一个隔离构建逐轮重复相关场景，分开保存各次日志。模型对比使用 `compareRun`，MCP 配置和扫描使用 `mcp`，模型实际调用 MCP 工具使用 `mcpToolCall`。

### 渲染和文档夹具

在仓库根目录运行 `npm run build` 后，用 [render-preview.tsx](../tools/render-preview.tsx) 生成高亮和公式的预览页，用 [build-preview.mjs](../tools/build-preview.mjs) 生成 Mermaid 预览页。可用 Edge 无头模式截图，再用 [check-preview.py](../tools/check-preview.py) 检查结果。[make-office-fixtures.py](../tools/make-office-fixtures.py) 用来重新生成文档解析测试所用的 Office 文件。

### Windows 手动验收

使用虚构选文、测试会话和测试档案。用在干净的 Windows 测试账号或虚拟机验证安装包。涉及正式旧库升级前先备份。

| 场景 | 操作 | 通过标准 |
| --- | --- | --- |
| 安装与启动 | 运行 x64 安装包，从开始菜单启动，按 Alt+Space | 托盘出现，聊天窗可反复唤出与隐藏。在缺少 WebView2 的系统上，安装程序能联网完成运行时安装 |
| 划词 | 在浏览器选一段虚构文字，分别用自动工具栏和 Alt+Q | 工具栏可用，Esc 可关闭，手动取词将选中的文字完整带入聊天框 |
| 解释与问 AI | 在划词小窗分别点「解释」和「问 AI」 | 解释会打开主窗并请求解释，问 AI 只带入引用，等用户发送 |
| VS Code 粘贴 | 在 VS Code 选中文字并唤出主窗。若没有出现引用，先在输入框按 Ctrl+V。粘贴出的内容有误时，回到 VS Code 复制一次 | 粘贴后能用选文继续提问 |
| 译文朗读与音标 | 选中单个英文单词并翻译，点击「朗读原文」「朗读译文」和「联网查音标」，再点击音标旁的「朗读」 | 原文和译文由系统语音播放，可手动停止。词典有结果时显示音标，并可朗读单词 |
| 剪贴板 | 预先复制测试文字，触发一次剪贴板回退取词，再粘贴核对 | 返回选文准确。原来剪贴板内容在符合恢复条件时得到保留 |
| 窗口拖动 | 拖动聊天窗，再分别拖动未固定、已固定和取消固定后的译文窗 | 各窗可独立移动。切到别的应用时，未固定译文收起，固定译文保留。Esc 能关闭译文 |
| 会话与备份 | 发起并停止测试请求，保存一张图片，导出并导入会话 | 停止和失败状态清晰，历史及附件可回读，重复导入不会产生重复会话 |
| 升级 | 使用可丢弃的旧版本测试档案安装新版，回读测试会话和配置 | 旧会话、附件和模型配置保持可读。单独记录旧版、新版、迁移结果及回滚结果 |

用实际测试版本、环境、场景、结果和日志记录每次验收。区分自动化检查、真机专项和完整安装验收。
