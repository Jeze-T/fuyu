# 浮语 fuyu · 桌面悬浮窗 AI 助手

浮语是一款桌面 AI 助手。选中文字后，可以直接翻译、解释，或带进聊天继续问 AI。

目前仅支持 Windows，提供 x64 安装包。macOS 敬请期待。

## 划词小窗

选中文字后，划词小窗会显示三个入口。

![划词小窗的三个按钮：翻译、解释、问 AI](docs/images/selection-toolbar.png)

- **翻译**直接在小窗显示译文。点「朗读原文」或「朗读译文」可以听内容。选中单个英文单词时，还可点「联网查音标」并听单词发音。词典有英式、美式标注时，会和音标一起显示。
- **解释**打开聊天主窗，让 AI 直接解释选中的文字、代码或报错，可以接着追问。
- **问 AI**把选中的文字作为引用带到聊天输入框。补上自己的问题，再点击发送。

| 翻译、音标与朗读 | 问 AI 带入选文 |
| --- | --- |
| <img src="docs/images/selection-translation.png" alt="apple 的译文、英美音标与朗读按钮" width="340"> | <img src="docs/images/ask-ai-reference.png" alt="聊天输入框上方显示待发送的 apple 引用" width="340"> |

在任何时候按 `Alt+Space` 可以唤出聊天窗。选中文字后按 `Alt+Q` 可以手动取词。

**VS Code 用法**　划词后如果浮语只打开主窗，输入框里没有引用，直接按 `Ctrl+V` 粘贴选文。粘贴出来的内容有误时，再回 VS Code 复制一次。

## 下载、安装与首次使用

1. 在 [GitHub Releases](https://github.com/Jeze-T/fuyu/releases) 下载 Windows x64 的 `*-setup.exe` 并运行。应用使用系统 WebView2，缺少运行时的电脑会在安装时联网下载。
2. 打开浮语，在「设置 → 模型」选择提供商并配置 API Key、模型。使用本地兼容服务时，填写自己的服务地址和模型名。
3. 在网页选一小段文字，试一下划词小窗里的「翻译」。

个人版安装包目前没有代码签名，Windows 可能显示未知发布者。可用 PowerShell 的 `Get-FileHash -Algorithm SHA256` 核对发布页提供的校验值。

已有会话的用户，升级前可在「设置 → 数据」点击「导出到文件」，备份聊天记录和图片。需要恢复时，在同一页选择「从备份文件导入」。

---

## 其他功能

| 分类 | 能做什么 |
| --- | --- |
| 桌面窗口 | 全局热键、失焦自动隐藏、置顶、托盘、悬浮与完整模式 |
| 聊天与模型 | 多服务商切换、流式回答、停止与重试、编辑重发、一问多答并采纳结果、角色和技能 |
| 历史与数据 | 会话管理、全文搜索、滚动摘要、历史和图片备份、用量统计 |
| 附件与展示 | 输入图片、解析 Office 和 PDF 文字、文生图及保存原图。支持代码高亮、公式和 Mermaid 图表 |
| 工具与知识库 | 联网搜索、MCP、本地知识库和长期记忆。敏感工具可按提示审批 |
| 设置与维护 | 模型收藏、代理、字体和主题、系统凭据保存 API Key、诊断和检查更新 |

开发资料见[架构设计](docs/01-架构设计.md)。

---

## 从源码运行

Windows 开发环境需要 Node.js 22.13 或更高版本、Rust、WebView2 和对应的 Windows C/C++ 构建工具。使用 MSVC 时，安装 Visual Studio Build Tools 的「使用 C++ 的桌面开发」工作负载。

在仓库根目录运行：

```bash
npm ci
npm run tauri:dev
```

`npm ci` 按锁文件安装前端依赖。`npm run tauri:dev` 启动 Vite 并打开 Tauri 开发窗口。

需要生成 Windows 安装包时运行 `npm run tauri:build`。默认产物在 `src-tauri/target/release/bundle/nsis/`。设置了 `CARGO_TARGET_DIR` 时，在该目录下的 `release/bundle/nsis/` 查看。

自动化检查、本地模拟模型、桌面端到端测试和 Windows 手动验收见[测试指南](docs/testing.md)。

---

## 项目结构

```text
src/                              React 和 TypeScript 界面
  main.tsx                        按窗口加载主窗或划词界面
  main-window.tsx                 主窗装配、聊天事件和选文引用
  selection-window.tsx           划词操作栏、译文状态和固定操作
  components/                    聊天气泡、输入框、设置、译文卡片
  stores/                        聊天、草稿、对比、模型和界面状态
  services/                      Tauri 命令和事件
  lib/、styles/                   附件、渲染、拖动逻辑和样式
src-tauri/
  capabilities/                  主窗与划词窗各自的 IPC 权限
  src/commands/                  会话受理、历史、图片、备份等命令
  src/commands/chat/             提交、历史上下文与模型工具装配
  src/api/、src/agent/            模型协议、流式响应、预算估算与摘要模板
  src/generation/                请求排队、生成额度和会话写入协调
  src/window/selection/          Windows 选区、剪贴板回退、划词及翻译
  src/storage/                   SQLite、历史分页、问答关联、备份与凭据
  src/tools/、src/mcp/、src/kb/    内置工具、MCP 和知识库
tools/                            模拟模型及桌面验收工具
docs/                             架构、测试指南和使用截图
```

---

## 隐私

- 会话历史、模型配置保存在本机（SQLite + `providers.json`）；
- 使用远程模型时，本次输入及所需上下文会发送给所选服务商；
- API Key 保存在 Windows 凭据管理器，**不写入配置文件、不回传前端、不写日志**；
- 在划词翻译中点击「联网查音标」时，只将该英文单词发送给 Free Dictionary API。朗读由系统语音处理。

启用**工具**后的额外说明（默认关闭，需要你主动打开输入框上的「工具开关」）：

- 敏感工具（剪贴板读写、联网抓取、联网搜索）执行前一定会弹审批卡，
  卡片上显示**完整参数**（联网工具即完整 URL），你看到可疑内容可以直接拒绝；
- 「永久允许」写进 `providers.json`，可以随时在设置里清掉；
  **外发型工具不提供「永久允许」**，最多记住到本次会话结束；
- 一旦某个工具读过本地数据，这一轮的上下文再发给模型服务商之前，
  会**再**问一次；
- 联网工具走 SSRF 白名单：只允许公网 `http(s)`，`file:`、本机、内网、
  云元数据地址（`169.254.169.254`）在发请求前就被拒绝。

关于图片：

- 图片以 data URL 存在**本机 SQLite** 里（`messages.images_json`），
  删会话时随外键级联一起删掉，不会留下孤儿文件；
- 只接受 png / jpeg / webp / gif；`data:text/html` 与 `data:image/svg+xml`
  这类能执行脚本的形态**在落库前**就被拒绝（图片最终要进 WebView 的 `<img>`）；
- 图片只在**你发送的那一轮**随请求发给模型服务商，和你打的字同等对待。

---

## 开源许可

项目采用 [MIT 许可证](LICENSE)。原版权声明保留在许可证中，第三方依赖沿用各自的许可证。
