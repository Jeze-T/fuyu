import React from "react";
import { describeError } from "./lib/errors";
import ReactDOM from "react-dom/client";
import { listen } from "@tauri-apps/api/event";

import App from "./App";
import { api } from "./services/api";
import {
  onShortcutError,
  onWindowPrepareHide,
  onWindowShown,
  startEventBridge,
} from "./services/events";
import { bindChatEvents, useChat } from "./stores/chat";
import { shouldNotify } from "./lib/update";
import { bindCompareEvents, useCompare } from "./stores/compare";
import { applyAppearance, applyTheme, useConfig } from "./stores/config";
import { useProviders } from "./stores/providers";
import { useUi } from "./stores/ui";
import { useDrafts } from "./stores/drafts";
import type { CaptureResult, CaptureStart } from "./types";
// KaTeX 的样式表与字体（woff2 会被 Vite 一起打包，走 `font-src 'self'`）。
// 放在这里而不是组件里：公式的字体是全局资源，只该加载一次。
import "katex/dist/katex.min.css";
import "./styles/globals.css";
import "./styles/personal.css";

/**
 * 最外层的错误出口。**必须在 React 渲染之前装好。**
 *
 * 为什么不能写在 `index.html` 的内联 `<script>` 里：`tauri.conf.json` 的 CSP 是
 * `script-src 'self'`，**内联脚本会被直接拒绝执行**（不报错、不留痕，只是不跑）。
 * 所以这类保障必须放进模块文件 —— 模块属于 `'self'`。
 *
 * 为什么必须有它：`.app` 的初始 `opacity` 是 0（「水浮现」入场动画靠 data-phase
 * 切换才显示），而 React 在渲染期抛异常时会**卸载整棵树** —— 结果是一个
 * 「透明但仍然置顶」的窗口：用户点了图标，看到的是一片空白，
 * 既没有界面也没有报错，只能去猜。
 */
let starting = true;
window.addEventListener("error", (event) => {
  // 只处理真正的 JS 异常；图片之类资源 404 不该弹这个面板。
  if (!starting || !event.error) return;
  showBootFailure(event.error);
});
window.addEventListener("unhandledrejection", (event) => {
  if (starting) showBootFailure(event.reason);
});

/** 退场动画时长。 */
const LEAVE_MS = 200;

/**
 * 退场动画的定时器句柄。
 *
 * 必须能取消：连点两下托盘图标（或快速按两次 Alt+Space）时，第一次的
 * 「隐藏」启动了 200ms 的退场定时器。重新显示时取消旧定时器，
 * 已发出的动画回执也只会结算 Rust 当前等待的那次隐藏。
 */
let leaveTimer = 0;

function cancelLeave() {
  if (leaveTimer) {
    window.clearTimeout(leaveTimer);
    leaveTimer = 0;
  }
}

function playEnter() {
  cancelLeave();
  useUi.getState().setPhase("entering");
  // 下一帧再切到 shown，浏览器才会为 transform / opacity 播过渡
  // （同一帧内改两次 class，起始值会被合并掉，看不到动画）。
  window.requestAnimationFrame(() => {
    window.setTimeout(() => useUi.getState().setPhase("shown"), 16);
  });
}

/**
 * 启动失败时把错误**画到屏幕上**。
 *
 * 为什么必须这么做：`.app` 的初始 `opacity` 是 0，只有切到 `shown` 才会显示
 * （「水浮现」入场动画）。所以启动过程中任何一次异常如果没人管，结果就是
 * **一个透明但仍然置顶的窗口** —— 用户点了图标，看到的是「什么都没发生」，
 * 既没有窗口也没有报错，只能去猜。
 *
 * 这里把 phase 直接设成 shown，再用最朴素的 DOM 写一行错误上去：
 * 不依赖 React（此时它可能根本没挂载成功）、不依赖任何 store。
 */
function showBootFailure(error: unknown) {
  const text = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
  document.documentElement.dataset.phase = "shown";
  const root = document.getElementById("root");
  if (!root) return;
  root.textContent = "";
  const box = document.createElement("div");
  box.className = "boot-failure";
  const title = document.createElement("div");
  title.className = "boot-failure-title";
  title.textContent = "启动失败（请把这段文字反馈给开发者）";
  const body = document.createElement("pre");
  body.textContent = text;
  box.append(title, body);
  root.appendChild(box);
}

async function boot() {
  // 1) 先接上事件桥，再显示任何内容 —— 否则第一段增量可能早于监听器建立。
  //
  // 失败**不阻断**启动：事件通道坏了至少还能看历史、改设置，
  // 总好过整个窗口一片透明。
  try {
    bindChatEvents();
    // 一问多答面板也吃同一份事件流（它按自己的 requestId 过滤）
    bindCompareEvents();
    await startEventBridge();
  } catch (e) {
    useUi.getState().pushNotice(`事件通道初始化失败：${describeError(e)}`);
  }

  onWindowShown((animate) => {
    if (animate) {
      playEnter();
    } else {
      cancelLeave();
      useUi.getState().setPhase("shown");
    }
  });

  onWindowPrepareHide((hideId) => {
    useUi.getState().setPhase("leaving");
    cancelLeave();
    leaveTimer = window.setTimeout(() => {
      leaveTimer = 0;
      // 告诉 Rust 侧「动画播完了」；迟到的兜底强制隐藏会被这一步取消。
      void api.finishHide(hideId);
      useUi.getState().setPhase("hidden");
    }, LEAVE_MS);
  });

  onShortcutError((messages) => {
    if (messages.length > 0) useUi.getState().setNotices(messages);
  });

  const showChat = () => {
    useUi.getState().closeSettings();
    useCompare.getState().closePanel();
    useUi.getState().hideSidebar();
  };
  const addReference = (payload: CaptureResult) => {
    if (!payload.text) return;
    showChat();
    useDrafts.getState().addReference({ captureId: payload.captureId, text: payload.text });
  };
  await Promise.all([
    listen<CaptureStart>("capture-start", ({ payload }) => {
      useUi.getState().startCapture(payload.captureId);
    }, { target: "main" }),
    listen<CaptureResult>("capture-result", ({ payload }) => {
      if (useUi.getState().captureId !== payload.captureId) return;
      showChat();
      if (payload.error) {
        useUi.getState().setCaptureError(payload.captureId, payload.error.message);
        window.setTimeout(() => useUi.getState().setCaptureError(payload.captureId, null), 3000);
      } else {
        addReference(payload);
      }
    }, { target: "main" }),
    listen<CaptureResult>("selection-ask", ({ payload }) => addReference(payload), { target: "main" }),
    listen<CaptureResult>("selection-explain", ({ payload }) => {
      if (!payload.text) return;
      showChat();
      void useChat.getState().explain(payload.text);
    }, { target: "main" }),
  ]);

  // 2) 拉配置与服务商。
  //
  // 这几个 `load()` 内部都自己 try/catch 了，但**不能假设**：
  // 任何漏出来的异常都会让下面「显示窗口」那一步不执行，
  // 于是窗口永远停在 opacity:0 —— 用户看到的是一片空白。
  try {
    await useConfig.getState().load();
    await useProviders.getState().load();
    await useChat.getState().bootstrap();
  } catch (e) {
    useUi.getState().pushNotice(`载入配置失败：${describeError(e)}`);
  }

  // 2.5) 启动时查一次更新。
  //
  // 三件事都想清楚了才这么写：
  // - **不 await**：它要连 GitHub，慢的时候好几秒，绝不能挡住窗口显示；
  // - **失败完全静默**：断网、公司网络挡了 github、GitHub 限流 —— 这些都不是
  //   用户需要知道的事，弹一句「检查更新失败」只会让人以为软件坏了；
  // - **只有「有新版且没被跳过」才提示**：判断在 `lib/update.ts` 里，有测试盯着。
  void (async () => {
    if (!useConfig.getState().config?.checkUpdatesOnStart) return;
    try {
      const check = await api.checkUpdate(false);
      if (shouldNotify(check)) {
        useUi
          .getState()
          .pushNotice(`有新版本 ${check.latest}，可在「设置 → 关于」里查看`);
      }
    } catch {
      // 静默：见上面的理由
    }
  })();

  // 3) 恢复上次的窗口形态，再显示窗口。
  //
  // `tauri.conf.json` 里窗口是 `visible: false` 启动的：先把 React 渲染完、
  // 数据拉好，再 show，用户就不会看到一闪而过的白屏。
  const config = useConfig.getState().config;
  applyTheme(config?.theme ?? "system");
  applyAppearance(config);


  // 开机自启（带 `--minimized`）时**不**主动显示窗口。
  //
  // 自启的真实意图是「它已经在后台待着，按 Alt+Space 就能出来」。不加这一条，
  // 每次开机都会有一个置顶悬浮窗蹦到屏幕中间挡住视线 —— 而且开发时手动启动
  // 永远复现不了这个问题。`playEnter()` 也一起跳过：窗口都不显示，入场动效
  // 只是白跑一遍。
  const startedMinimized = await api.startedMinimized().catch(() => false);
  if (!startedMinimized) {
    await api.showWindow().catch(() => undefined);
    playEnter();
  }

  // 4) 跟随系统主题变化。
  if (typeof window.matchMedia === "function") {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", () => {
      const current = useConfig.getState().config;
      if (current) applyTheme(current.theme);
    });
  }
}

/** 启动入口：任何异常都必须留下可见痕迹，绝不能静默变成一个透明窗口。 */
async function start() {
  try {
    await boot();
  } catch (e) {
    showBootFailure(e);
  } finally {
    starting = false;
  }
}

const root = document.getElementById("root");
if (root) {
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

void start();
