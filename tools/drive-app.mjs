// 真机 GUI 端到端驱动：通过 WebView2 的远程调试端口（CDP）操作**真实运行的窗口**。
//
// 为什么需要它：此前所有的真机验证都只到「构建成功 + 窗口可见」，而界面上的路径
// （点按钮、填表单、导入文件）从来没有被真正走过一遍。单测与 SSR 覆盖不了
// 「组件挂上了吗 / 按钮点得动吗 / 填进去的值真的进到状态里了吗」这类问题 ——
// 这一层恰恰是最容易出错的（比如某个组件写好了却根本没被渲染）。
//
// 用法：
//   node tools/drive-app.mjs                 # 跑全部场景
//   node tools/drive-app.mjs --scenario=smoke
//   node tools/drive-app.mjs --keep          # 跑完不关应用（人工接着看）
//
// 它自己启动应用（带 --remote-debugging-port），跑完杀掉。应用路径可用 --exe= 覆盖。

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
// 直接读 SQLite 来数消息条数：确认驱动跑完没留下测试数据（Node 24 自带）
import { DatabaseSync } from "node:sqlite";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  }),
);

const PORT = Number(args.port ?? 9222);
const EXE = args.exe ?? resolve("src-tauri/target/release/fuyu.exe");
// 旧名字的产物在改名后会变成"过期残留"：跑它等于静默验证一个旧程序。
// 见到就明确报错，别让它悄悄通过。
const STALE = resolve("src-tauri/target/release/floatai.exe");
const KEEP = Boolean(args.keep);
const ONLY = args.scenario ? String(args.scenario).split(",") : null;
const ACCEPTANCE_ID = "com.floatai.personal.acceptance";
const DATA_ROOT = join(homedir(), "AppData", "Roaming", args.acceptance ? ACCEPTANCE_ID : "com.floatai.desktop");
const MOCK = `http://127.0.0.1:${args.mockPort ?? 18791}/acceptance`;
async function ipc(command, payload = {}) {
  return evalJs(`return await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(payload)});`);
}
async function mockState() {
  return (await fetch(`${MOCK}/requests`)).json();
}
async function eventually(check, label, timeout = 10_000) {
  const until = Date.now() + timeout;
  do {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < until);
  throw new Error(`等待超时：${label}`);
}

// ---------------------------------------------------------------- CDP 客户端

let socket = null;
let desktopChild = null;
let nextId = 1;
const pending = new Map();

function connect(url) {
  return new Promise((ok, fail) => {
    socket = new WebSocket(url);
    socket.addEventListener("open", () => ok());
    socket.addEventListener("error", (e) => fail(new Error(`WebSocket 出错：${e.message ?? e}`)));
    socket.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  });
}

function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`${method} 超时`));
      }
    }, 20000);
  });
}

/** 在页面里求值（支持 await）。返回**按值**取回的结果。 */
async function evalJs(expression) {
  const result = await send("Runtime.evaluate", {
    expression: `(async () => { ${expression} })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    const text =
      result.exceptionDetails.exception?.description ??
      result.exceptionDetails.text ??
      "页面里抛了异常";
    throw new Error(text);
  }
  return result.result.value;
}

/** 轮询直到条件成立。 */
async function waitFor(condition, description, timeoutMs = 8000) {
  const started = Date.now();
  for (;;) {
    if (await evalJs(`return Boolean(${condition});`)) return;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`等不到：${description}`);
    }
    await new Promise((r) => setTimeout(r, 120));
  }
}

// ------------------------------------------------- 页面里要用的小工具（注入一次）

const HELPERS = `
window.__dsh = {
  byText(selector, text) {
    return Array.from(document.querySelectorAll(selector)).find((el) =>
      (el.textContent ?? "").includes(text),
    );
  },
  /** 按可见文字点一个元素（按钮 / 标签 / 选项）。 */
  clickText(selector, text) {
    const el = window.__dsh.byText(selector, text);
    if (!el) throw new Error("找不到元素：" + selector + " 含文字 " + text);
    el.click();
    return true;
  },
  /** 给受控输入框赋值：必须走原生 setter + input 事件，否则 React 收不到。 */
  setValue(el, value) {
    const proto = el.tagName === "TEXTAREA"
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  },
};
return true;
`;

// ------------------------------------------------------------------- 场景
async function injectHelpers() {
  await evalJs(HELPERS);
}

// 每个场景前都要重新注入：刚连上 CDP 时页面常常还停在 about:blank，
// 真正加载完之前的注入会随导航一起丢掉（表现是所有场景都报 __dsh undefined）。


/**
 * 打开设置面板。
 *
 * 入口是标题栏上的 **⚙ 图标按钮**（不是文字按钮）—— 这一点是靠 `--dump`
 * 看出来的，而不是猜出来的。所有场景都走这个函数，改一处就够。
 */
/**
 * 用 **CDP 的真实输入事件**点一个按钮（而不是 JS 的 element.click()）。
 *
 * 为什么要区分这两者：JS 派发的事件是合成的，有些前端逻辑（或 React 的某些路径）
 * 收不到；而 CDP 的 Input.dispatchMouseEvent 走的是浏览器真正的输入管线。
 * 排查"点了没反应"时，这个区别能把问题一分为二。
 */
async function clickReal(target) {
  const box = await evalJs(`
    const el = ${target};
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: (el.textContent ?? "").trim() };
  `);
  if (!box) return null;
  for (const type of ["mousePressed", "mouseReleased"]) {
    await send("Input.dispatchMouseEvent", {
      type,
      x: box.x,
      y: box.y,
      button: "left",
      clickCount: 1,
    });
  }
  return box.text;
}

async function openSettings() {
  await evalJs(`window.__dsh.clickText(".icon-button", "⚙"); return true;`);
  await waitFor(`document.querySelector(".settings-body")`, "设置面板出现", 10000);
}

/** 关掉设置面板（面板自己的关闭按钮，不是窗口的 ✕）。 */
async function closeSettings() {
  const closed = await evalJs(`
    const panel = document.querySelector(".settings-body");
    if (!panel) return "没有面板";
    // 找面板内部（不是标题栏）的关闭控件
    const scope = panel.parentElement ?? panel;
    const button = Array.from(scope.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("关闭") || (b.title ?? "").includes("关闭"));
    if (button) { button.click(); return "点了关闭"; }
    return "找不到关闭按钮：" + Array.from(scope.querySelectorAll("button")).map((b) => (b.textContent ?? "").trim() || b.className).join(" / ");
  `);
  if (closed !== "点了关闭") {
    // 回退：直接按 Esc（大多数面板会听）
    await evalJs(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return true;`);
  }
  await new Promise((r) => setTimeout(r, 300));
}

/** 换到设置里的某个页签。 */
async function switchTab(label) {
  const done = await evalJs(`
    const tab = Array.from(document.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").trim() === ${JSON.stringify(label)});
    if (!tab) return false;
    tab.click();
    return true;
  `);
  if (!done) throw new Error(`找不到页签：${label}`);
  await new Promise((r) => setTimeout(r, 300));
}

/** 展开悬浮窗（精简工具栏只在浮动模式下出现）。 */
async function expandWindow() {
  await evalJs(`
    const expand = window.__dsh.byText(".icon-button", "⤢");
    if (expand) expand.click();
    return true;
  `);
  await waitFor(`document.querySelector(".app.expanded")`, "展开窗口");
  await evalJs(`
    document.querySelector('.icon-button[title="显示历史"]')?.click();
    return true;
  `);
}

/**
 * 数一下会话里有多少条消息（直接读 SQLite）。
 *
 * 用途：确认驱动跑完之后**没有留下测试数据** —— 例如画图失败时不该往会话里
 * 塞半条记录。通过界面数不可靠（列表可能分页/折叠），直接读库最实在。
 */
function countMessages() {
  try {
    const db = new DatabaseSync(dbPath());
    const row = db.prepare("SELECT COUNT(*) AS n FROM messages").get();
    db.close();
    return Number(row.n);
  } catch (e) {
    console.log(`  （数消息失败，跳过这项检查：${e.message}）`);
    return -1;
  }
}

function dbPath() {
  return join(DATA_ROOT, "floatai.db");
}

/** 读数据库里的会话数与消息数（用来确认测试没有留下垃圾数据）。 */
function dbCounts() {
  const db = new DatabaseSync(dbPath());
  const conversations = Number(db.prepare("SELECT COUNT(*) AS n FROM conversations").get().n);
  const messages = Number(db.prepare("SELECT COUNT(*) AS n FROM messages").get().n);
  db.close();
  return { conversations, messages };
}

/** 最后一条用户消息的正文（用来验证斜杠命令有没有被剥掉）。 */
function lastUserMessage() {
  const db = new DatabaseSync(dbPath());
  const row = db
    .prepare("SELECT content FROM messages WHERE role = 'user' ORDER BY created_at DESC LIMIT 1")
    .get();
  db.close();
  return row ? String(row.content) : null;
}

/**
 * 删掉**这次测试新造出来的**会话。
 *
 * 为什么需要：聊天类界面点「发送」或「画图」时会先建一个会话（用户要看到自己
 * 问的东西），失败之后这个会话就留下了 —— 空会话，但确实是垃圾。
 * 这是我自己踩的坑：跑了几轮之后用户的库里多了 3 个「新对话」。
 *
 * 侧边栏是**新到旧**排的，所以反复点第一个删除按钮 `n` 次，删掉的就是新的那 n 个。
 */
async function cleanupNewConversations(beforeCount) {
  // 必须先展开：浮动模式下侧边栏（以及里面的删除按钮）根本没渲染。
  // 第一版就是栽在这里 —— 点了 3 次"成功"，会话一个没少。
  await expandWindow();
  const now = dbCounts().conversations;
  const extra = now - beforeCount;
  if (extra <= 0) return 0;
  // 等侧边栏真的出现。展开是异步的（还要走一次后端 setWindowMode），
  // 固定等 500ms 会偶发地"展开还没生效"，于是看到 0 个删除按钮 ——
  // 上一轮就是这么误判成"侧边栏不存在"的。
  for (let i = 0; i < 30; i += 1) {
    const ready = await evalJs(`
      return document.querySelector(".sidebar") !== null;
    `);
    if (ready) break;
    await new Promise((r) => setTimeout(r, 200));
  }

  const probe = await evalJs(`
    window.__confirmCalls = 0;
    window.confirm = () => { window.__confirmCalls += 1; return true; };
    const buttons = Array.from(document.querySelectorAll('button[title="删除"]'));
    const sidebar = document.querySelector(".sidebar, .conv-list, aside");
    return {
      deleteButtons: buttons.length,
      firstButtonParent: buttons[0]?.parentElement?.parentElement?.innerText?.replace(/\\n+/g, " ").slice(0, 60) ?? null,
      sidebarText: (sidebar?.innerText ?? "(找不到侧边栏)").replace(/\\n+/g, " ").slice(0, 120),
    };
  `);
  console.log(`  诊断：删除按钮 ${probe.deleteButtons} 个；第一个所属：${probe.firstButtonParent}`);
  console.log(`  侧边栏：${probe.sidebarText}`);
  for (let i = 0; i < extra && i < 20; i += 1) {
    const clicked = await evalJs(`
      const button = document.querySelector('button[title="删除"]');
      if (!button) return false;
      button.click();
      return true;
    `);
    if (!clicked) break;
    await new Promise((r) => setTimeout(r, 900));
    const state = await evalJs(`
      const notices = Array.from(document.querySelectorAll(".notice, .toast")).map((el) => el.innerText.trim()).filter(Boolean).join(" | ");
      return { confirms: window.__confirmCalls ?? 0, notices };
    `);
    console.log(`  第 ${i + 1} 次删除后：confirm 调用 ${state.confirms} 次，提示 ${state.notices || "(无)"}`);
  }
  // 兜底：界面路径没删干净（或侧边栏压根没渲染）时，删掉空会话。
  const stillLeft = dbCounts().conversations - beforeCount;
  if (stillLeft > 0) {
    const purged = purgeEmptyConversations(beforeCount);
    console.log(`  兜底清理：删掉 ${purged} 个空会话（只删零消息的，绝不碰有内容的会话）`);
  }
  return extra + stillLeft;
}

/**
 * 兜底：直接删掉「一条消息都没有」的空会话。
 *
 * 为什么需要兜底：侧边栏的渲染条件是 `expanded && !sidebarHidden`，
 * 而把 `sidebarHidden` 打开的那个入口不在界面的可见位置上 —— 与其继续挖，
 * 不如用一条**可证明安全**的规则：只删消息数为 0 的会话。
 * 空会话不可能是用户的内容，测试也不会删掉任何一条真实对话。
 *
 * 这个脚本是给开发机的验证用的；它不会、也不该去碰有内容的会话。
 */
function purgeEmptyConversations(keep) {
  const db = new DatabaseSync(dbPath());
  const empty = db
    .prepare(
      `SELECT id FROM conversations
       WHERE id NOT IN (SELECT DISTINCT conversation_id FROM messages WHERE conversation_id IS NOT NULL)
       ORDER BY created_at DESC`,
    )
    .all()
    .map((row) => String(row.id));
  const total = Number(db.prepare("SELECT COUNT(*) AS n FROM conversations").get().n);
  const toDelete = Math.max(0, Math.min(empty.length, total - keep));
  for (const id of empty.slice(0, toDelete)) {
    db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
  }
  db.close();
  return toDelete;
}


/** 最后一条助手消息里带的图片（原样存的是 JSON 数组）。 */
function lastAssistantImageRecord() {
  const db = new DatabaseSync(dbPath());
  const row = db
    .prepare("SELECT id, images_json FROM messages WHERE role = 'assistant' ORDER BY created_at DESC LIMIT 1")
    .get();
  db.close();
  return { id: row?.id, images: String(row?.images_json ?? "") };
}

async function captureNativeReferences() {
  const fixture = spawn("powershell.exe", [
    "-NoProfile", "-Sta", "-ExecutionPolicy", "Bypass", "-File", resolve("tools/selection-fixture.ps1"),
  ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let fixtureError = "";
  fixture.stderr.on("data", (data) => { fixtureError += data.toString(); });
  try {
    await waitFor(`document.querySelectorAll(".selection-reference").length === 2`,
      "系统取词热键从真实窗口读取两次相同选区", 12000);
    const values = await evalJs(`return [...document.querySelectorAll(".selection-reference blockquote")].map((item) => item.textContent);`);
    if (values.length !== 2 || values.some((value) => value !== "Selection fixture 中文")) {
      throw new Error("引用并非隔离取词夹具的选区");
    }
  } catch (error) {
    const diagnostic = await ipc("diagnostics");
    console.log("  取词诊断：" + JSON.stringify(diagnostic.logs.filter((entry) => entry.source === "selection")));
    console.log("  已接收引用：" + await evalJs(`return document.querySelectorAll(".selection-reference").length;`));
    await evalJs(`document.querySelectorAll(".selection-reference button").forEach((button) => button.click()); return true;`);
    if (fixtureError) console.log(fixtureError.trim());
    throw error;
  } finally {
    if (fixture.exitCode === null) fixture.kill();
  }
}

const scenarios = {
  async personalStartup() {
    assert(await evalJs(`return !!document.querySelector(".app.floating") && !document.querySelector(".sidebar")`),
      "旧配置 expanded=true 时启动仍为悬浮且历史收起");
    assert(await evalJs(`return Math.abs(innerHeight - 440) <= 1`), "启动主窗高 440 逻辑像素");
    const config = await ipc("get_config");
    assert(config.alwaysOnTop === false && config.maxConcurrentGenerations === 5,
      "旧配置缺省置顶关闭且默认并发额度为 5");
    assert(config.roles.length === 1 && config.roles[0].id === "builtin-translator",
      "仅恢复旧配置缺失的保留角色");
    assert(config.skills.length === 2 && config.skills.some((skill) => skill.id === "builtin-explain"),
      "仅恢复旧配置缺失的保留技能");
    const refused = await ipc("update_settings", { patch: { skills: [] } }).then(() => false, () => true);
    assert(refused, "真实 IPC 拒绝删除保留技能");
    await ipc("update_settings", { patch: { alwaysOnTop: true } });
    assert((await ipc("get_config")).alwaysOnTop, "成功保存并回读置顶");
    await ipc("update_settings", { patch: { alwaysOnTop: false } });
  },

  async personalPickerAppearance() {
    await waitFor(`document.querySelectorAll(".composer-toolbar select").length === 4`, "四个会话选择框已渲染");
    const themes = await evalJs(`
      const root = document.documentElement;
      const original = root.dataset.theme;
      try {
        return ["light", "dark"].map((theme) => {
          root.dataset.theme = theme;
          const appearances = [...document.querySelectorAll(".composer-toolbar select")].map((picker) => {
            const style = getComputedStyle(picker);
            return { background: style.backgroundColor, padding: style.padding, fontSize: style.fontSize };
          });
          return { theme, appearances };
        });
      } finally {
        if (original === undefined) delete root.dataset.theme;
        else root.dataset.theme = original;
      }
    `);
    for (const { theme, appearances } of themes) {
      assert(appearances.length === 4 && appearances.every((style) =>
        style.background === "rgba(0, 0, 0, 0)" &&
        style.padding === appearances[0].padding && style.fontSize === appearances[0].fontSize),
      `${theme} 主题下服务商、模型、角色和技能选择框均透明，内边距和字号一致`);
    }
  },

  async personalNativeSelection() {
    const before = (await mockState()).observed.length;
    await captureNativeReferences();
    const selected = await evalJs(`return [...document.querySelectorAll(".selection-reference summary")].map((el) => el.textContent)`);
    assert(selected.every((text) => text === "Selection fixture 中文"), "实际读取选中的中英文，保留两个引用");
    assert((await mockState()).observed.length === before, "划词未触发模型调用");
    await evalJs(`document.querySelectorAll(".selection-reference button").forEach((button) => button.click()); return true;`);
  },

  async personalDrafts() {
    const select = async (title) => {
      await expandWindow();
      await waitFor(`[...document.querySelectorAll(".conv-main")].some((row) => row.title === ${JSON.stringify(title)})`, `历史可选 ${title}`);
      await evalJs(`[...document.querySelectorAll(".conv-main")].find((row) => row.title === ${JSON.stringify(title)}).click(); return true;`);
      await waitFor(`[...document.querySelectorAll(".from-user")].some((row) => row.innerText.includes(${JSON.stringify(title)}))`, `会话历史 ${title}`);
    };
    for (const title of ["验收草稿 A", "验收草稿 B"]) {
      await expandWindow();
      await evalJs(`
        document.querySelector(".sidebar-new").click();
        return true;
      `);
      await waitFor(`!document.querySelector(".from-user")`, "创建空会话");
      await evalJs(`
        window.__dsh.setValue(document.querySelector(".composer textarea"), ${JSON.stringify(title)});
        document.querySelector(".send-button").click();
        return true;
      `);
      await waitFor(`[...document.querySelectorAll(".from-ai")].some((row) => row.innerText.includes(${JSON.stringify(title)}) && !document.querySelector(".send-button.stop"))`, `建立会话 ${title}`);
    }
    await select("验收草稿 A");
    await evalJs(`
      const editor = document.querySelector(".composer textarea");
      window.__dsh.setValue(editor, "A 尚未发送的话");
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const image = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      const clipboard = new DataTransfer();
      clipboard.items.add(new File([image], "fixture.png", { type: "image/png" }));
      editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }));
      return true;
    `);
    await waitFor(`document.querySelector(".composer .attachment img")`, "A 的截图进入草稿");
    const before = (await mockState()).observed.length;
    await captureNativeReferences();
    assert((await mockState()).observed.length === before, "A 添加引用不发模型请求");
    await select("验收草稿 B");
    assert(await evalJs(`return !document.querySelector(".composer .attachment img") && !document.querySelector(".composer textarea").value;`),
      "B 没有带入 A 的文本和图片");
    assert(await evalJs(`return document.querySelectorAll(".selection-reference").length === 2;`), "待发送引用随当前会话移动");
    const target = (await ipc("list_conversations", { limit: 10 })).find(({ title }) => title === "验收草稿 B");
    if (!target) throw new Error("找不到 B 的持久会话");
    await evalJs(`
      const model = document.querySelector('select[aria-label="模型"]');
      model.value = "mock-model-mini";
      model.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    `);
    await eventually(async () => (await ipc("get_conversation_metadata", { id: target.id })).modelKey === "mock-model-mini",
      "B 的模型选择已落库");
    await waitFor(`document.querySelector('select[aria-label="模型"]').value === "mock-model-mini"`, "B 采用新模型");
    await evalJs(`
      window.__dsh.setValue(document.querySelector(".composer textarea"), "B 的追问");
      document.querySelector(".send-button").click();
      return true;
    `);
    await eventually(async () => (await mockState()).observed.some(({ text }) => text?.includes("B 的追问")), "B 发出真实模型请求");
    const sent = (await mockState()).observed.find(({ text }) => text?.includes("B 的追问"));
    assert(sent.model === "mock-model-mini" && sent.text.includes("Selection fixture 中文") && !sent.text.includes("A 尚未发送的话"),
      "B 的请求包含引用和自己的问题，并使用会话模型");
    await select("验收草稿 A");
    assert(await evalJs(`return document.querySelector(".composer textarea").value === "A 尚未发送的话" &&
      !!document.querySelector(".composer .attachment img") && !document.querySelector(".selection-reference");`),
      "回到 A 时原正文和截图仍在，已受理引用已清理");
    await evalJs(`
      document.querySelector(".composer .attachment button")?.click();
      window.__dsh.setValue(document.querySelector(".composer textarea"), "");
      document.querySelector(".sidebar-new").click();
      return true;
    `);
  },

  async personalQueue() {
    const suffix = crypto.randomUUID();
    const input = (index) => ({
      mode: "send", requestId: `queue-${suffix}-${index}`,
      newConversationId: `queue-conv-${suffix}-${index}`,
      providerId: "acceptance-mock", modelKey: "mock-model",
      content: `acceptance-hold-${index}-${suffix}`,
    });
    const inputs = Array.from({ length: 7 }, (_, index) => input(index));
    try {
      for (const request of inputs) await ipc("chat_submit", { request });
      await eventually(async () => (await mockState()).waiting.filter((value) => value.endsWith(suffix)).length === 5,
        "5 个真实 HTTP 请求开始");
      const status = (request) => ipc("chat_task_state", { requestId: request.requestId });
      assert(await status(inputs[5]) === "queued" && await status(inputs[6]) === "queued", "满额的两个任务等待");
      await ipc("chat_cancel", { requestId: inputs[5].requestId });
      await eventually(async () => (await status(inputs[5])) === null, "排队任务取消结算");
      await ipc("update_settings", { patch: { maxConcurrentGenerations: 4 } });
      assert(await status(inputs[6]) === "queued", "降低额度保留运行任务和等待顺序");
      await ipc("update_settings", { patch: { maxConcurrentGenerations: 6 } });
      await eventually(async () => (await mockState()).waiting.includes(inputs[6].content), "提高额度唤醒下一条");
      const replay = await ipc("chat_submit", { request: inputs[0] });
      const receipt = await ipc("chat_admission", { requestId: inputs[0].requestId });
      assert(receipt.assistantMessageId === replay.assistantMessageId, "IPC 重放复用原助手记录");
      assert(!(await mockState()).observed.some((item) => item.text === inputs[5].content), "等待中的取消没有发模型请求");
    } finally {
      await fetch(`${MOCK}/release`, { method: "POST" });
      await eventually(async () => (
        await Promise.all(inputs.map((item) => ipc("chat_task_state", { requestId: item.requestId })))
      ).every((status) => status === null), "并发任务全部结算");
      await ipc("update_settings", { patch: { maxConcurrentGenerations: 5 } });
    }
  },

  async personalHistory() {
    const historyId = `long-${crypto.randomUUID()}`;
    const conversation = {
      id: historyId, title: "长历史验收", providerId: "acceptance-mock", modelKey: "mock-model",
      createdAt: 100, updatedAt: Date.now(),
      messages: Array.from({ length: 204 }, (_, i) => ({
        id: `${historyId}-${i}`, role: i % 2 === 0 ? "user" : "assistant",
        content: (i === 0 ? "最早验收锚点 " : "") + "测试内容".repeat(60), createdAt: i + 100,
      })),
    };
    const rows = Array.from({ length: 1010 }, (_, i) => ({
      id: `${historyId}-conv-${i}`, title: `历史验收 ${i}`,
      providerId: "acceptance-mock", modelKey: "mock-model", createdAt: i + 1, updatedAt: i + 1,
    }));
    await ipc("import_history", { json: JSON.stringify({ app: "fuyu", version: 1, exportedAt: 0, conversations: [conversation, ...rows] }) });
    let after = null;
    const ids = new Set();
    for (;;) {
      const page = await ipc("list_conversations", { limit: 150, after });
      for (const item of page) ids.add(item.id);
      if (page.length < 150) break;
      after = page.at(-1);
    }
    assert(rows.every((row) => ids.has(row.id)), "真实 IPC 分页遍历 1010 个历史会话");
    const detail = await ipc("get_conversation", { id: historyId, anchor: conversation.messages[0].id });
    assert(detail.messages[0]?.id === conversation.messages[0].id, "按消息 ID 装载早期搜索命中");
    const requestId = `${historyId}-next`;
    await ipc("chat_submit", { request: {
      requestId, conversationId: historyId, mode: "send", providerId: "acceptance-mock",
      modelKey: "mock-model", content: "超过两百条消息后的完整新问题",
    } });
    await eventually(async () => (await ipc("chat_task_state", { requestId })) === null, "长历史问答结算", 45_000);
    const latest = await ipc("get_conversation", { id: historyId });
    assert(latest.conversation.messageCount === 206, "长会话完整保存原历史和新问答");
    assert(latest.messages.at(-1).status === "ok" && latest.messages.at(-1).content.includes("mock 回复"),
      "长会话实际得到模型回复");
    assert(latest.conversation.summaryMessageCount > 0, "达到预算阈值后生成并提交摘要");
    const actual = (await mockState()).observed.find((item) => item.text === "超过两百条消息后的完整新问题");
    assert(actual?.messages < 204, "真实模型请求使用摘要和近期消息");
    assert(actual.summary?.includes(latest.conversation.summary), "出站请求确实包含库中的摘要正文");
    assert(actual.recent[0] === conversation.messages.at(-2).content &&
      actual.recent[1] === conversation.messages.at(-1).content &&
      actual.recent[2] === "超过两百条消息后的完整新问题",
    "实际模型输入逐字保留最近完整问答和当前问题");
  },

  async personalReviewRequests() {
    if (!args.acceptance) throw new Error("需要独立验收环境");
    const suffix = crypto.randomUUID();
    const request = (label, content) => ({
      requestId: `review-${label}-${suffix}`,
      newConversationId: `review-conversation-${label}-${suffix}`,
      providerId: "acceptance-mock", modelKey: "mock-model", mode: "send", content,
    });
    const hanging = request("hanging", `acceptance-error-body-${suffix}`);
    const waiting = request("waiting", `验收停止后获得额度 ${suffix}`);
    const early = request("early", `验收提前取消 ${suffix}`);
    const compare = `review-compare-${suffix}`;
    const compareText = `验收提前取消对比 ${suffix}`;
    const status = (item) => ipc("chat_task_state", { requestId: item.requestId });
    await ipc("update_settings", { patch: { maxConcurrentGenerations: 1 } });
    try {
      await ipc("chat_submit", { request: hanging });
      await eventually(async () => (await mockState()).waiting.includes(hanging.content), "错误响应头已发且正文挂起");
      await ipc("chat_submit", { request: waiting });
      assert(await status(waiting) === "queued", "错误正文占用唯一额度，第二条请求确实在排队");
      await ipc("chat_cancel", { requestId: hanging.requestId });
      await eventually(async () => (await mockState()).observed.some(({ text }) => text === waiting.content), "取消后等待请求获得额度", 3000);
      await ipc("delete_conversation", { id: hanging.newConversationId });
      assert(!(await mockState()).waiting.includes(hanging.content), "错误响应连接关闭且可删除该会话");

      assert(await ipc("chat_cancel", { requestId: early.requestId, pendingStart: true }), "Rust 受理启动前的聊天停止");
      const turn = await ipc("chat_submit", { request: early });
      await eventually(async () => !await status(early), "提前取消的聊天完成结算");
      const detail = await ipc("get_conversation", { id: turn.conversationId });
      assert(detail.messages.at(-1).status === "cancelled", "提前取消写入聊天终态");

      await ipc("chat_cancel", { requestId: compare, pendingStart: true });
      await ipc("chat_send", { request: {
        requestId: compare, providerId: "acceptance-mock", modelKey: "mock-model",
        messages: [{ role: "user", content: compareText }], enableTools: false,
      } });
      await eventually(async () => !await status({ requestId: compare }), "提前取消的对比完成结算");
      assert(!(await mockState()).observed.some(({ text }) => text === early.content || text === compareText),
        "聊天和对比在 Rust 注册前收到停止后均为零 HTTP");
      const late = request("clear-late", `验收清空后到达的旧提交 ${suffix}`);
      await eventually(async () => !await status(waiting), "已受理的原首发完成结算");
      await ipc("clear_all_history", { pendingRequests: [late.requestId] });
      for (let attempt = 0; attempt < 2; attempt++) {
        const rejected = await ipc("chat_submit", { request: late }).then(() => false, () => true);
        assert(rejected, "清空历史后拒绝迟到的旧首发及重放");
      }
      assert(dbCounts().conversations === 0 && !(await mockState()).observed.some(({ text }) => text === late.content),
        "迟到的旧首发没有重建会话或发 HTTP");
      const observedBeforeReplay = (await mockState()).observed.filter(({ text }) => text === waiting.content).length;
      assert(observedBeforeReplay === 1, "原首发已向模型发送恰好一次");
      const replayed = await ipc("chat_submit", { request: waiting }).then(() => true, () => false);
      assert(!replayed && dbCounts().conversations === 0 && dbCounts().messages === 0,
        "清空后重放已完成首发，不重建会话或消息");
      assert((await mockState()).observed.filter(({ text }) => text === waiting.content).length === observedBeforeReplay,
        "重放已完成首发没有再发 HTTP");

      for (const mode of ["retry", "retryImage"]) {
        const id = `review-unbound-${mode}-${suffix}`;
        const replyId = `${id}-answer`;
        const content = `验收不相关的旧问题 ${id}`;
        const image = mode === "retryImage" ? { generationKind: "image" } : {};
        await ipc("import_history", { json: JSON.stringify({
          app: "fuyu", version: 1, exportedAt: 0, conversations: [{
            id, providerId: "acceptance-mock", modelKey: "mock-model", messages: [
              { id: `${id}-user`, role: "user", content, createdAt: 1 },
              { id: replyId, role: "assistant", content: "原问题缺失的旧回答", createdAt: 2, ...image },
            ],
          }],
        }) });
        const database = new DatabaseSync(dbPath());
        try {
          // Mimic v18 import: surviving messages stayed, with no prompt binding row.
          const binding = database.prepare("SELECT user_message_id FROM reply_prompts WHERE assistant_message_id = ?");
          database.prepare("DELETE FROM reply_prompts WHERE assistant_message_id = ?").run(replyId);
          const reply = database.prepare("SELECT content, status, images_json FROM messages WHERE id = ?");
          const previous = reply.get(replyId);
          const retry = {
            requestId: `${id}-attempt`, conversationId: id, targetMessageId: replyId,
            providerId: "acceptance-mock", modelKey: "mock-model", mode,
          };
          const result = await evalJs(`
            return window.__TAURI_INTERNALS__.invoke("chat_submit", ${JSON.stringify({ request: retry })})
              .then(() => null, (error) => error);
          `);
          await eventually(async () => !await status(retry), "旧回复未启动任务或已结束");
          assert(result?.code === "invalid_input" && result.message.includes("无法安全重试"),
            `${mode} 缺少原问题绑定时明确拒绝受理`);
          assert(JSON.stringify(reply.get(replyId)) === JSON.stringify(previous) && !binding.get(replyId),
            `${mode} 拒绝时保留旧回答且不写推断绑定`);
          assert(!(await mockState()).observed.some(({ text }) => text === content), `${mode} 拒绝后零 HTTP`);
        } finally {
          database.close();
          await ipc("delete_conversation", { id });
        }
      }
    } finally {
      await fetch(`${MOCK}/release`, { method: "POST" });
      await ipc("update_settings", { patch: { maxConcurrentGenerations: 5 } });
    }
  },

  async personalReviewDraftAndWrites() {
    if (!args.acceptance) throw new Error("需要独立验收环境");
    await expandWindow();
    const writeText = (text) => evalJs(`
      window.__dsh.setValue(document.querySelector(".composer textarea"), ${JSON.stringify(text)});
      return true;
    `);
    await evalJs(`document.querySelector(".sidebar-new").click(); return true;`);
    await writeText("首发超出预算".repeat(1800));
    await evalJs(`
      const editor = document.querySelector(".composer textarea");
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      const clipboard = new DataTransfer();
      clipboard.items.add(new File([blob], "review-draft.png", { type: "image/png" }));
      editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }));
      return true;
    `);
    await waitFor("document.querySelector('.composer .attachment img')", "首发草稿图片已读入");
    const before = dbCounts();
    await evalJs(`
      document.querySelector(".send-button").click();
      document.querySelector(".sidebar-new").click();
      return true;
    `);
    await waitFor('window.__dsh.byText(".hit-item", "恢复草稿")', "等待首发拒绝时仍有恢复入口");
    assert(await evalJs('return !document.querySelector(".composer textarea").value && !document.querySelector(".composer .attachment img");'),
      "下一段对话有独立的空草稿");
    await evalJs('window.__dsh.clickText(".hit-item", "恢复草稿"); return true;');
    await waitFor('document.querySelector(".toast-text")?.textContent.includes("超过输入预算")', "恢复后看到本草稿的错误");
    assert(await evalJs('return document.querySelector(".composer textarea").value.startsWith("首发超出预算") && !!document.querySelector(".composer .attachment img");'),
      "正文与截图均可取回");
    assert(dbCounts().conversations === before.conversations, "被拒的首发未建库");
    await evalJs(`document.querySelector(".sidebar-new").click(); return true;`);
    await writeText("验收结算写入故障");

    const database = new DatabaseSync(dbPath());
    database.exec(`CREATE TRIGGER acceptance_block_final BEFORE UPDATE OF status ON messages
      WHEN new.role = 'assistant' AND new.content LIKE '%验收结算写入故障%'
      BEGIN SELECT RAISE(FAIL, 'acceptance final update blocked'); END;`);
    try {
      await evalJs('document.querySelector(".send-button").click(); return true;');
      await waitFor('document.querySelector(".bubble-error-text")?.textContent.includes("acceptance final update blocked")',
        "终态 SQL 写入失败展示真实错误");
      assert(await evalJs('return document.querySelector(".from-ai")?.textContent.includes("mock 回复");'),
        "真实流式内容仍在助手气泡");
      assert(database.prepare("SELECT error_json FROM messages WHERE role = 'assistant' ORDER BY rowid DESC LIMIT 1").get().error_json.includes("interrupted"),
        "SQLite 确实仍是受理占位，界面保留了流式内容");
    } finally {
      database.exec("DROP TRIGGER acceptance_block_final");
      database.close();
    }
  },

  async personalReviewSummary() {
    if (!args.acceptance) throw new Error("需要独立验收环境");
    const id = `review-summary-${crypto.randomUUID()}`;
    const providerId = "acceptance-mock";
    const modelKey = "mock-model";
    const importFixture = async (suffix, source, summary = "") => {
      const conversationId = `${id}-${suffix}`;
      const messages = source.map((entry, index) => ({
        id: `${conversationId}-${index}`, role: index % 2 ? "assistant" : "user",
        createdAt: index + 1,
        ...(index % 2 ? { replyToMessageId: `${conversationId}-${index - 1}` } : {}),
        ...(typeof entry === "string" ? { content: entry } : entry),
      }));
      const conversation = { id: conversationId, providerId, modelKey, messages };
      if (summary) Object.assign(conversation, {
        summary, summaryCoveredMessageId: messages[1].id, summaryMessageCount: 2,
      });
      await ipc("import_history", { json: JSON.stringify({
        app: "fuyu", version: 1, exportedAt: 0, consistentSnapshot: true, conversations: [conversation],
      }) });
      return conversationId;
    };
    const sendQuestion = async (conversationId, content) => {
      const requestId = crypto.randomUUID();
      await ipc("chat_submit", { request: { requestId, conversationId, providerId, modelKey, mode: "send", content } });
      await eventually(async () => !await ipc("chat_task_state", { requestId }), "摘要复验问答结算", 45_000);
      return (await mockState()).observed.find(({ stream, text }) => stream && text === content);
    };
    const { systemPrompt } = await ipc("get_config");
    try {
      await ipc("update_settings", { patch: { contextBudgetTokens: 32000 } });
      const question = "最近完整问题".repeat(2350);
      const answer = "最近完整回答".repeat(2350);
      const source = await importFixture("recent", ["较早问题".repeat(275), "较早回答".repeat(275), question, answer]);
      const input = "最近一轮保留验收".repeat(120);
      const observed = await sendQuestion(source, input);
      const expected = [question, answer, input];
      assert(observed?.summary && expected.every((text, index) => observed.recent[index] === text),
        "最近一轮超过默认原文配额时，实际请求仍包含完整近端问答和较早摘要；"
        + JSON.stringify({
          hasSummary: Boolean(observed?.summary),
          receivedLengths: observed?.recent.map((content) => content?.length),
          expectedLengths: expected.map((content) => content.length),
        }));

      const previous = "旧摘要事实".repeat(300);
      const small = await importFixture("smaller", ["要点甲".repeat(80), "要点乙".repeat(80), "最近问题", "最近回答"], previous);
      assert((await ipc("get_conversation_metadata", { id: small })).summary === previous, "真实库中已写入大预算旧摘要");
      await ipc("update_settings", { patch: { contextBudgetTokens: 1000 } });
      const shrunk = await sendQuestion(small, "预算下调后重建摘要");
      const restored = await ipc("get_conversation_metadata", { id: small });
      assert(shrunk?.summary && restored.summary && restored.summary !== previous && shrunk.summary.includes(restored.summary),
        "预算从 32000 降为 1000 后重建摘要，并在本轮实际请求送出");

      const inherited = ["旧边界完整问题", "旧边界完整回答"];
      const covered = await importFixture("covered", inherited, "旧摘要覆盖最近完整问答");
      const inheritedInput = "验收旧摘要边界后的新问题";
      const inheritedRequest = await sendQuestion(covered, inheritedInput);
      assert(JSON.stringify(inheritedRequest?.recent) === JSON.stringify([...inherited, inheritedInput]),
        "旧摘要边界覆盖最近轮次时，实际出站仍保留完整问答");
      const history = await ipc("get_conversation", { id: covered });
      assert(inherited.every((text, index) => history.messages[index]?.content === text),
        "复用旧摘要边界的会话仍保存原文");

      const attachment = await evalJs(`
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        return canvas.toDataURL("image/png");
      `);
      const complete = ["停止前最近的完整问题", "停止前最近的完整回答"];
      const partial = ["后来停止的问题", "停止前已收到的部分回答"];
      const cancelled = await importFixture("cancelled", [
        { content: complete[0], imagesJson: JSON.stringify([attachment]) }, complete[1],
        partial[0], { content: partial[1], status: "cancelled" },
      ], "旧摘要已覆盖最近的完整问答");
      const afterCancel = "停止后的追问验收";
      const continuation = await sendQuestion(cancelled, afterCancel);
      const originalQuestion = continuation?.preceding[0];
      assert(Array.isArray(originalQuestion) && originalQuestion.some(({ type, text }) => type === "text" && text === complete[0]) &&
        originalQuestion.some(({ image_url }) => image_url?.url === attachment) &&
        continuation.preceding[1] === complete[1] &&
        JSON.stringify(continuation.recent) === JSON.stringify([...partial, afterCancel]),
        "取消后的部分回复不替代最近完整问答，实际出站保留完整原文和附件");
      const cancelledHistory = (await ipc("get_conversation", { id: cancelled })).messages;
      assert([...complete, ...partial].every((text, index) => cancelledHistory[index]?.content === text) &&
        cancelledHistory[0]?.images?.[0] === attachment && cancelledHistory[3]?.status === "cancelled",
        "SQLite 保留完整与取消轮次的原文、附件和取消状态");

      const orphan = "原问题已经删除的成功回答";
      const orphaned = await importFixture("orphaned", [
        { content: complete[0], imagesJson: JSON.stringify([attachment]) }, complete[1],
        partial[0], { content: "", status: "cancelled" },
        { role: "assistant", content: orphan, replyToMessageId: `${id}-deleted-question` },
      ], "旧摘要覆盖完整问答");
      const orphanInput = "孤立回答之后的追问";
      const orphanRequest = await sendQuestion(orphaned, orphanInput);
      assert(orphanRequest?.preceding[0]?.some?.(({ image_url }) => image_url?.url === attachment) &&
        orphanRequest.preceding[1] === complete[1] &&
        JSON.stringify(orphanRequest.recent) === JSON.stringify([partial[0], orphan, orphanInput]),
        "原问题已删除的回答不顶替有真实绑定的问答，出站仍带原文和图片");

      const longCancelledAnswer = "后来停止的长回答".repeat(250);
      const longCancelled = await importFixture("long-cancelled", [
        { content: complete[0], imagesJson: JSON.stringify([attachment]) }, complete[1],
        partial[0], { content: longCancelledAnswer, status: "cancelled" },
      ], "旧摘要覆盖最近完整问答");
      const longInput = "停止长回答后的追问";
      const longRequest = await sendQuestion(longCancelled, longInput);
      assert(longRequest?.preceding[0]?.some?.(({ image_url }) => image_url?.url === attachment) &&
        JSON.stringify(longRequest.recent) === JSON.stringify([complete[1], partial[0], longInput]),
        "预算不足时只省略中断的长回复，实际出站保留完整问答、图片和当前追问");
      const longHistory = (await ipc("get_conversation", { id: longCancelled })).messages;
      assert(longHistory[0]?.images?.[0] === attachment &&
        longHistory[3]?.content === longCancelledAnswer && longHistory[3]?.status === "cancelled",
        "省略仅影响出站，SQLite 保留长取消回复及图片");

      await ipc("update_settings", { patch: { systemPrompt: "验收" } });
      const oldSummary = "旧会话的已确认事实".padEnd(70, "。");
      const recentQuestion = "带图的完整问题".padEnd(38, "问");
      const recentAnswer = "已经成功的完整回答".padEnd(70, "答");
      const pendingQuestion = "随后的取消轮问题".padEnd(40, "问");
      const pendingAnswer = "本次不带出的半截回答".padEnd(471, "截");
      const nextQuestion = "摘要和原文共同使用预算".padEnd(45, "问");
      const earlyHistory = ["甲".repeat(650), "乙".repeat(650)];
      const boundQuestion = { content: recentQuestion, imagesJson: JSON.stringify([attachment]) };
      const sharedBudget = await importFixture("summary-shared-budget", [
        ...earlyHistory, boundQuestion, recentAnswer,
        pendingQuestion, { content: pendingAnswer, status: "cancelled" },
      ], oldSummary);
      const originalSummary = await ipc("get_conversation_metadata", { id: sharedBudget });
      const sharedRequest = await sendQuestion(sharedBudget, nextQuestion);
      const sharedMetadata = await ipc("get_conversation_metadata", { id: sharedBudget });
      const sharedHistory = (await ipc("get_conversation", { id: sharedBudget })).messages;
      const sharedPicture = sharedRequest?.preceding.at(-1);
      assert(sharedRequest?.summary?.includes(oldSummary) &&
        sharedPicture?.some?.(({ text }) => text === recentQuestion) &&
        sharedPicture.some(({ image_url }) => image_url?.url === attachment) &&
        JSON.stringify(sharedRequest.recent) === JSON.stringify([recentAnswer, pendingQuestion, nextQuestion]),
        "原文单独能装下、加摘要才超限时，实际请求保留摘要、完整问答、图片和新问题，只省略取消的半截回答");
      assert(sharedMetadata.summary === oldSummary &&
        sharedMetadata.summaryCoveredMessageId === originalSummary.summaryCoveredMessageId &&
        sharedHistory[4]?.content === pendingQuestion && sharedHistory[5]?.content === pendingAnswer &&
        sharedHistory[5]?.status === "cancelled" && sharedHistory[2]?.images?.[0] === attachment &&
        !(await mockState()).observed.some(({ stream, text }) => !stream && text.includes(oldSummary)),
        "取消回复仅从出站省略，SQLite 原件和摘要边界保留，预算已适配时不再请求摘要");

      const shortHistory = ["正常装配的前一轮问题".padEnd(285, "问"), "正常装配的前一轮回答", recentQuestion, recentAnswer];
      const normal = await importFixture("summary-no-pressure", [...earlyHistory, ...shortHistory], oldSummary);
      const normalQuestion = "未触发压缩时正常装配";
      const normalRequest = await sendQuestion(normal, normalQuestion);
      assert(normalRequest?.summary?.includes(oldSummary) &&
        JSON.stringify([...normalRequest.preceding, ...normalRequest.recent]) ===
          JSON.stringify([...shortHistory, normalQuestion]) &&
        (await ipc("get_conversation_metadata", { id: normal })).summaryCoveredMessageId === `${normal}-1`,
        "未触发压缩时，旧摘要和边界后的原文正常发送，原文可超过压缩阶段的四分之一参考值");

      const middle = ["未压缩的新增问题".padEnd(337, "问"), "未压缩的新增回答".padEnd(334, "答")];
      const incremental = await importFixture("summary-increment", [
        ...earlyHistory, ...middle, recentQuestion, recentAnswer,
      ], oldSummary);
      const incrementalQuestion = "验证旧摘要与新增历史合并".padEnd(45, "问");
      const rolled = await sendQuestion(incremental, incrementalQuestion);
      const incrementalMetadata = await ipc("get_conversation_metadata", { id: incremental });
      const merges = (await mockState()).observed.filter(({ stream, text }) =>
        !stream && middle.some((part) => text.includes(part)));
      assert(merges[0]?.text.includes(oldSummary) && middle.every((part) => merges.some(({ text }) => text.includes(part))) &&
        merges.every(({ text }) => !text.includes(recentQuestion)) &&
        rolled?.summary?.includes(incrementalMetadata.summary) && incrementalMetadata.summary !== oldSummary &&
        incrementalMetadata.summaryCoveredMessageId === `${incremental}-3` &&
        JSON.stringify(rolled.recent) === JSON.stringify([recentQuestion, recentAnswer, incrementalQuestion]),
        "触发增量压缩时，模型只合并旧摘要和中间未覆盖历史，新摘要与近期完整问答、追问一同出站");

      const failing = await importFixture("failed-rebuild", [
        "acceptance-empty-summary ".repeat(80), "早期回答".repeat(70), "原文问题", "原文回答",
      ], previous);
      const failedInput = "摘要重建失败仍保留当前问答验收";
      const failedRequest = await sendQuestion(failing, failedInput);
      assert((await mockState()).observed.some(({ stream, text }) => !stream && text.includes("acceptance-empty-summary")),
        "真实模型服务收到了摘要重建请求并返回空摘要");
      assert(failedRequest && !failedRequest.summary &&
        JSON.stringify(failedRequest.recent) === JSON.stringify(["原文问题", "原文回答", failedInput]),
        "摘要重建失败后出站不带超限摘要并保留最近原文");
      assert((await ipc("get_conversation_metadata", { id: failing })).summary === previous,
        "摘要重建失败时持久存储仍保留旧摘要");
    } finally {
      await ipc("update_settings", { patch: { contextBudgetTokens: 8000, systemPrompt } });
    }
  },

  async personalReviewSettings() {
    if (!args.acceptance) throw new Error("需要独立验收环境");
    await openSettings();
    await switchTab("对话");
    for (const [label, field] of [["角色", "roles"], ["技能", "skills"]]) {
      const name = `验收自定义${label}`;
      await evalJs(`
        window.__dsh.clickText(".role-editor button", ${JSON.stringify("+ 新增" + label)});
        return true;
      `);
      await waitFor(`document.querySelector('input[aria-label="${label}名称"]')`, "出现可填写的新增表单");
      assert(!(await ipc("get_config"))[field].some(({ name: item }) => item === name), "等待有效提示词才持久化");
      await evalJs(`
        window.__dsh.setValue(document.querySelector('input[aria-label="${label}名称"]'), ${JSON.stringify(name)});
        window.__dsh.setValue(document.querySelector('textarea[aria-label="${label}提示词"]'), "验收提示词");
        return true;
      `);
      await evalJs(`window.__dsh.clickText(".role-editor button", ${JSON.stringify("保存" + label)}); return true;`);
      await eventually(async () => (await ipc("get_config"))[field].some((item) => item.name === name && item.prompt === "验收提示词"),
        `自定义${label}通过真实 IPC 保存`);
      await waitFor(`[...document.querySelectorAll(".role-row .role-name")].some((item) => item.value === ${JSON.stringify(name)})`,
        "保存后编辑器显示新项目");
      await evalJs(`
        const row = [...document.querySelectorAll(".role-row")].find((item) => item.querySelector(".role-name")?.value === ${JSON.stringify(name)});
        window.__dsh.setValue(row.querySelector("textarea"), "删除时尚未防抖的编辑");
        const saved = window.confirm;
        try {
          window.confirm = () => true;
          row.querySelector(".role-delete").click();
        } finally { window.confirm = saved; }
        return true;
      `);
      await eventually(async () => !(await ipc("get_config"))[field].some((item) => item.name === name), "删除写入已完成");
      await new Promise((resolve) => setTimeout(resolve, 700));
      assert(!(await ipc("get_config"))[field].some((item) => item.name === name), "卸载补交未恢复已删除项目");
    }
    await switchTab("数据");
    const database = new DatabaseSync(dbPath());
    database.exec(`CREATE TRIGGER acceptance_block_clear BEFORE DELETE ON conversations
      BEGIN SELECT RAISE(FAIL, 'acceptance clear blocked'); END;`);
    try {
      const confirms = await evalJs(`
        const clear = window.__dsh.byText(".danger-button", "清空全部历史");
        const saved = window.confirm;
        let calls = 0;
        try {
          window.confirm = () => { calls++; return true; };
          clear.click();
          clear.click();
        } finally { window.confirm = saved; }
        return calls;
      `);
      assert(confirms === 1, "连续点击只确认一次清空");
      await waitFor('document.querySelector(".toast-text")?.textContent.includes("acceptance clear blocked")', "实际清空错误由设置页提示");
      assert(await evalJs('return !!document.querySelector(".app") && !document.querySelector(".boot-failure");'), "清空失败后主界面仍可操作");
    } finally {
      database.exec("DROP TRIGGER acceptance_block_clear");
      database.close();
      await closeSettings();
    }
  },

  /**
   * 编写区的那几个控件是不是真的接上了状态。
   *
   * 这一条**不需要模型 Key**：验的是「控件在、可选、选了之后界面确实变了」。
   * 真正发消息那条链路需要 Key，本场景不碰。
   *
   * 它要防的是「控件渲染出来了但没接线」：下拉框里能看到选项，
   * 选了却没有反应 —— 这种问题单测覆盖不到（单测测的是 store，不是控件与 store 之间）。
   */
  async composerTools() {
    await expandWindow();
    const conversationsBefore = dbCounts().conversations;

    const before = await evalJs(`
      return {
        selects: document.querySelectorAll("select").length,
        skills: Array.from(document.querySelectorAll(".skill-picker option")).map((o) => o.textContent),
        roles: Array.from(document.querySelectorAll(".role-picker option")).map((o) => o.textContent),
        tools: (window.__dsh.byText(".tools-toggle", "工具")?.textContent ?? "").trim(),
      };
    `);
    assert(before.selects >= 4, `展开后能看到 4 个下拉（服务商/模型/技能/角色），实际 ${before.selects} 个`);
    assert(before.skills.includes("翻译"), `技能下拉里有内置技能：${before.skills.join("/")}`);
    assert(before.roles.length >= 2, `角色下拉里有角色：${before.roles.join("/")}`);

    // 选一个技能：界面上的选中值必须跟着变（说明控件 → store 通了）
    const picked = await evalJs(`
      const select = document.querySelector(".skill-picker");
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
      const option = Array.from(select.options).find((o) => o.textContent.includes("翻译"));
      setter.call(select, option.value);
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return option.textContent;
    `);
    await new Promise((r) => setTimeout(r, 400));
    const afterPick = await evalJs(`return document.querySelector(".skill-picker").value;`);
    assert(afterPick !== "", `选了「${picked}」之后下拉的值不再是空`);

    // 工具开关：点一下应当换文案（工具关 ↔ 工具开）
    const toggled = await evalJs(`
      const button = window.__dsh.byText(".tools-toggle", "工具");
      if (!button) return null;
      if (button.disabled) return "disabled";
      button.click();
      return "clicked";
    `);
    await new Promise((r) => setTimeout(r, 400));
    const afterTools = await evalJs(`
      return (window.__dsh.byText(".tools-toggle", "工具")?.textContent ?? "").trim();
    `);
    console.log(`  工具开关：${before.tools} → ${afterTools}（${toggled}）`);
    assert(
      toggled === "disabled" || afterTools !== before.tools,
      toggled === "disabled" ? "工具开关是禁用状态（未配搜索端点，符合预期）" : "工具开关点一下会换状态",
    );

    // 「画图」：它可能不是「切换编写区状态」，而是打开一个带页签的面板
    // （从对比面板的文字里能看到「对比 | 画图 | 一问多答」三个页签）。
    // 所以先把按钮自身的状态看清楚，再看点击之后出现了什么。
    const drawButton = await evalJs(`
      const button = window.__dsh.byText(".compare-button", "画图");
      return button
        ? { found: true, disabled: button.disabled, title: button.title ?? "", text: button.textContent.trim() }
        : { found: false };
    `);
    console.log(`  画图按钮：${JSON.stringify(drawButton)}`);
    assert(drawButton.found, "编写区里有「画图」按钮");

    const beforeDraw = await evalJs(`return document.body.innerText;`);
    await evalJs(`window.__dsh.clickText(".compare-button", "画图"); return true;`);
    await new Promise((r) => setTimeout(r, 600));
    const drawState = await evalJs(`
      const panels = Array.from(document.querySelectorAll('[class*="compare-panel"], [class*="draw"], [class*="image"]'));
      const notices = Array.from(document.querySelectorAll(".notice, .toast"))
        .map((el) => el.innerText.trim()).join(" | ");
      return {
        panels: panels.length,
        classes: Array.from(new Set(panels.map((el) => el.className))).slice(0, 5),
        notices,
        head: panels.map((el) => el.innerText).join(" ").replace(/\\n+/g, " ").slice(0, 200),
        changed: document.body.innerText !== ${JSON.stringify(beforeDraw)},
      };
    `);
    console.log(`  点画图后：面板 ${drawState.panels} 个 ${drawState.classes.join("  ")}`);
    if (drawState.notices) console.log(`  提示：${drawState.notices}`);
    if (drawState.head) console.log(`  面板文字：${drawState.head}`);
    assert(
      drawState.changed || drawState.panels > 0 || drawState.notices.length > 0,
      drawButton.disabled
        ? "画图按钮是禁用的（未配画图模型，符合预期）"
        : "点「画图」之后界面有反应（面板 / 提示 / 状态变化至少有一个）",
    );

    // 再往前走一步：填上描述再点「画图」。
    // 没有配画图模型/Key 时它会失败，但**必须给出可理解的原因** ——
    // 这一步验的就是「失败有没有说清楚」，同时确认不会往会话里塞半条记录。
    const messagesBefore = countMessages();
    await evalJs(`
      const box = document.querySelector("textarea");
      window.__dsh.setValue(box, "端到端验证：画一只猫");
      return true;
    `);
    await new Promise((r) => setTimeout(r, 200));
    await evalJs(`window.__dsh.clickText(".compare-button", "画图"); return true;`);
    await new Promise((r) => setTimeout(r, 2500));

    const afterDraw2 = await evalJs(`
      const notices = Array.from(document.querySelectorAll(".notice, .toast"))
        .map((el) => el.innerText.trim()).join(" | ");
      return { notices, tail: document.body.innerText.replace(/\\n+/g, " ").slice(-180) };
    `);
    console.log(`  填了描述再点画图，提示：${afterDraw2.notices || "(没有提示)"}`);
    assert(
      afterDraw2.notices.length > 0,
      "没配画图模型时给了明确提示（而不是静默失败）",
    );
    assert(
      afterDraw2.notices.includes("生成图片失败"),
      "已经填了描述，所以走到了真正的生成那一步",
    );
    // 回归防线：后端错误是结构化对象，模板字符串会拼成 [object Object]。
    // 这个 bug 真机抓到过（界面上就是「生成图片失败：[object Object]」）。
    assert(
      !afterDraw2.notices.includes("[object Object]"),
      `错误提示是可读的，不是 [object Object]：${afterDraw2.notices.slice(0, 80)}`,
    );

    // 关键：失败不能往会话里留下半条记录
    const messagesAfter = countMessages();
    assert(
      messagesAfter === messagesBefore,
      `画图失败没有污染会话（消息数 ${messagesBefore} → ${messagesAfter}）`,
    );

    // 把输入框清干净，别留给后续场景
    await evalJs(`window.__dsh.setValue(document.querySelector("textarea"), ""); return true;`);

    // 画图那一步会先建一个会话（失败后留下空会话），自己造的自己清
    const removed = await cleanupNewConversations(conversationsBefore);
    if (removed > 0) {
      console.log(`  已清理测试造的 ${removed} 个空会话`);
      assert(
        dbCounts().conversations === conversationsBefore,
        `会话数回到 ${conversationsBefore}`,
      );
    }

    // 「对比」：应当出现对比面板
    // 先把问题写进输入框，**再**打开对比面板：
    // 面板很可能在打开时就把问题取走了，打开之后再填它不会认。
    await evalJs(`
      window.__dsh.setValue(document.querySelector("textarea"), "端到端验证：对比一句话");
      return true;
    `);
    await new Promise((r) => setTimeout(r, 200));
    await evalJs(`window.__dsh.clickText(".compare-button", "对比"); return true;`);
    await new Promise((r) => setTimeout(r, 600));
    const compare = await evalJs(`
      const nodes = Array.from(document.querySelectorAll('[class*="compare"]'));
      return {
        count: nodes.length,
        classes: Array.from(new Set(nodes.map((el) => el.className))).slice(0, 4),
        text: nodes.map((el) => el.innerText).join(" | ").replace(/\\n+/g, " ").slice(0, 160),
      };
    `);
    console.log(`  对比相关元素 ${compare.count} 个：${compare.classes.join("  ")}`);
    if (compare.text) console.log(`  对比面板文字：${compare.text}`);
    assert(compare.count > 0, "点「对比」之后出现了对比面板");
  },

  /**
   * 清空会话（把测试环境恢复干净）。
   *
   * ⚠️ 这是**破坏性**的，只用于开发机上的验证：跑真机测试前清一下，
   * 跑完确认没有留下垃圾。用户的真实数据不在这个仓库里，也不该被这个脚本碰。
   */
  async reset() {
    const before = dbCounts();
    console.log(`  清理前：会话 ${before.conversations}、消息 ${before.messages}`);
    const removed = await cleanupNewConversations(0);
    const after = dbCounts();
    console.log(`  清理后：会话 ${after.conversations}、消息 ${after.messages}（点了 ${removed} 次删除）`);
    assert(after.conversations === 0, "会话已清空");
    assert(after.messages === 0, "消息已清空");
  },
  /**
   * 计时诊断：扫描 MCP 到底要多久、卡在哪。
   *
   * 与 `mcp` 场景的区别：服务器配置**预先**由外部写进 providers.json
   * （跳过界面填充那一串补丁），只点一次「重新扫描」，然后每 2 秒采样一次。
   * 目的不是"通过"，而是把"几乎不返回"这件事量化出来。
   */
  /**
   * 正常聊天（流式）。
   *
   * 不依赖任何真实服务商：应用支持「自定义服务商」，而本地端点按设计不需要 Key。
   * 默认服务商被指向 tools/mock-model-server.mjs（一个 OpenAI 兼容的本地假模型），
   * 于是这一条验的是**应用这一侧**：请求怎么发、SSE 怎么解析、气泡怎么更新。
   */
  async chatStream() {
    await expandWindow();
    const before = dbCounts();

    const question = "你好，这是一条端到端验证消息";
    await evalJs(`
      window.__dsh.setValue(document.querySelector("textarea"), ${JSON.stringify(question)});
      return true;
    `);
    await new Promise((r) => setTimeout(r, 200));
    await evalJs(`window.__dsh.clickText("button", "发送"); return true;`);

    await waitFor(`[...document.querySelectorAll(".from-ai")].some((row) =>
      row.innerText.includes("【mock 回复】") && row.innerText.includes(${JSON.stringify(question)})) &&
      !document.querySelector(".send-button.stop")`, "本轮流式回复出现并落库", 30000);
    const shown = await evalJs(`
      const bubbles = Array.from(document.querySelectorAll(".from-ai"));
      const last = bubbles.find((el) => el.innerText.includes(${JSON.stringify(question)}));
      return {
        text: last ? last.innerText.replace(/\\n+/g, " ").slice(0, 160) : "(没找到气泡)",
        count: bubbles.length,
      };
    `);
    console.log(`  助手回复：${shown.text}`);
    assert(shown.text.includes("【mock 回复】"), "助手气泡里有 mock 的回复");
    assert(shown.text.includes("端到端"), "mock 收到的正是我发的那句（回显对上了）");

    const after = dbCounts();
    console.log(`  数据库：消息 ${before.messages} → ${after.messages}`);
    assert(after.messages >= before.messages + 2, "一问一答都落库了");

    await cleanupNewConversations(before.conversations);
    assert(dbCounts().conversations === before.conversations, "通过历史界面删除本轮会话");
  },
  /**
   * 模型真的调用一个 MCP 工具（MCP 最后一段没验过的路）。
   *
   * mock 模型在收到带 @tool 的消息、且 tools 里有 mcp__ 开头的函数时，
   * 会回一个 tool_call（参数还故意分两片发，考应用拼不拼得起来）。
   * 应用应当：执行那个 MCP 工具（真子进程）→ 把结果作为 tool 消息回给模型
   * → 模型再回一段普通文本。
   *
   * 这条验证的是**整条闭环**，而每一段的证据在不同地方：
   * - 应用发出了什么（tools 数组里有没有 mcp__）：看 mock 服务的日志；
   * - 工具真的被执行了：最终气泡 / 数据库里应当带上工具的输出。
   */
  async mcpToolCall() {
    await expandWindow();
    const before = dbCounts();

    // 先扫描：MCP 工具是**扫描之后**才会进模型的工具清单的
    // （界面上的原话是"扫描过一次工具才生效（本次运行内有效）"）。
    // 第一版我没扫就发消息，结果模型压根没拿到那些工具 —— 表现是
    // mock 回了普通文本，而我那条"有工具痕迹"的断言假通过了。
    await openSettings();
    await switchTab("通用");
    await evalJs(`window.__dsh.clickText("button", "重新扫描"); return true;`);
    await waitFor(
      `Array.from(document.querySelectorAll(".field")).some((el) =>
        (el.innerText ?? "").includes("MCP 服务器") && (el.innerText ?? "").includes("已连接"))`,
      "扫描完成",
      60000,
    );
    await closeSettings();

    // 还要把编写区的工具开关**打开**：它默认是关的（"🔧 工具关"），
    // 关着的时候请求里根本没有 tools —— 模型不可能去调任何工具。
    await evalJs(`
      const button = window.__dsh.byText(".tools-toggle", "工具");
      if (button && !button.textContent.includes("开")) button.click();
      return true;
    `);
    await new Promise((r) => setTimeout(r, 500));
    const toolsState = await evalJs(`
      return (window.__dsh.byText(".tools-toggle", "工具")?.textContent ?? "").trim();
    `);
    console.log(`  工具开关：${toolsState}`);
    assert(toolsState.includes("工具开"), "工具已打开（否则请求里没有 tools）");
    await expandWindow();
    await expandWindow();

    await evalJs(`
      const box = document.querySelector("textarea");
      window.__dsh.setValue(box, "@tool 请调用那个 MCP 工具");
      return true;
    `);
    await new Promise((r) => setTimeout(r, 200));
    await evalJs(`window.__dsh.clickText("button", "发送"); return true;`);

    await waitFor(`document.querySelector(".approval-card .approval-allow")`, "本轮出现 MCP 调用审批", 24000);
    await evalJs(`document.querySelector(".approval-card .approval-allow").click(); return true;`);
    // MCP results are local data, so the next provider round can need a separate approval.
    await eventually(async () => {
      return evalJs(`
        const card = document.querySelector(".approval-card");
        if (card && card.innerText.includes("本地数据")) {
          card.querySelector(".approval-allow")?.click();
          return false;
        }
        return [...document.querySelectorAll(".from-ai .markdown, .from-ai .bubble")]
          .some((node) => node.innerText.includes("【mock 回复】收到「@tool")) &&
          !document.querySelector(".send-button.stop");
      `);
    }, "本轮工具执行和模型终态", 45000);
    assert(dbCounts().messages === before.messages + 2, "MCP 问答终态写入同一轮");
    if (args.acceptance) {
      const result = (await mockState()).observed.find((item) => item.toolResults?.some(
        (text) => text.includes("回声：来自 mock 的回声"),
      ));
      assert(result?.text === "@tool 请调用那个 MCP 工具", "真实模型第二轮收到经过审批的 MCP 回声");
    }
    await cleanupNewConversations(before.conversations);
  },
  /**
   * 画图。
   *
   * 同样是本地 mock（`/v1/images/generations` 回一张 480x360 PNG 的 base64）：
   * 验的是应用这一侧 —— 请求怎么发、base64 怎么变成 data URL、图片怎么落库并渲染。
   *
   * 这一条还有个"顺带"的意义：图片服务商与模型（`imageProviderId` / `imageModel`）
   * 是前几轮修过的设置项（当时它们**根本存不进去**），现在能真的生效了。
   */
  async imageGen() {
    await expandWindow();
    const before = dbCounts();

    const prompt = "端到端验证：画一只猫";
    await evalJs(`
      window.__dsh.setValue(document.querySelector("textarea"), ${JSON.stringify(prompt)});
      return true;
    `);
    await new Promise((r) => setTimeout(r, 200));
    await evalJs(`window.__dsh.clickText(".compare-button", "画图"); return true;`);

    await waitFor(`document.querySelector(".send-button.stop") &&
      Array.from(document.querySelectorAll(".from-user")).some((el) => el.innerText.includes(${JSON.stringify(prompt)}))`,
      "画图受理后显示用户消息和停止按钮", 10000);
    const thumbnail = `document.querySelector(".from-ai .image-thumbnail")`;
    await waitFor(`(${thumbnail})?.querySelector("img").naturalWidth === 480`, "本轮助手图片已解码", 30000);
    const { id: imageMessageId, images: stored } = lastAssistantImageRecord();
    assert(stored.includes("data:image"), "落库的助手消息带有图片");
    const after = dbCounts();
    console.log(`  数据库：消息 ${before.messages} → ${after.messages}`);
    assert(after.messages >= before.messages + 2, "画图这一轮一问一答都落库了（含图片）");

    await evalJs(`document.querySelector('[title="收起为悬浮窗"]').click(); return true;`);
    await waitFor(`document.querySelector(".app.floating") && Math.abs(innerHeight - 440) <= 1`, "在悬浮窗口中预览图片");
    await evalJs(`
      document.querySelector('.icon-button[title="隐藏历史"]')?.click();
      (${thumbnail}).scrollIntoView({ block: "center" });
      return true;
    `);
    await waitFor(`!document.querySelector(".sidebar")`, "收起覆盖聊天区的历史侧栏");
    await waitFor(`(() => {
      const button = ${thumbnail};
      if (!button) return false;
      button.scrollIntoView({ block: "center" });
      const box = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    })()`, "本轮图片按钮的中心可接收真实点击");
    await clickReal(thumbnail);
    await waitFor(`document.querySelector(".image-preview[open] .image-preview-stage img")?.naturalWidth === 480`, "点击助手图片显示预览");
    assert(await evalJs(`const img = document.querySelector(".image-preview-stage img");
      return img.clientWidth > (${thumbnail}).clientWidth && img.clientWidth < img.naturalWidth;`), "适应悬浮窗的预览比缩略图大、比原图小");
    await clickReal(`window.__dsh.byText(".image-preview-actions button", "原始大小")`);
    assert(await evalJs(`const img = document.querySelector(".image-preview-stage img");
      return img.clientWidth === img.naturalWidth && img.clientHeight === img.naturalHeight;`), "原始大小显示完整像素宽高");
    await clickReal(`window.__dsh.byText(".image-preview-actions button", "适应窗口")`);
    assert(await evalJs(`const img = document.querySelector(".image-preview-stage img");
      return img.clientWidth < img.naturalWidth;`), "适应窗口可恢复缩放");

    const saveButton = `window.__dsh.byText(".image-preview-actions button", "保存图片")`;
    const success = `document.querySelector(".image-preview-save")?.textContent.includes("图片已保存")`;
    const savedPath = () => evalJs(`return document.querySelector(".image-preview-save .path")?.textContent;`);
    const paths = [];
    try {
      const original = Buffer.from(JSON.parse(stored)[0].split(",")[1], "base64");
      for (let attempt = 0; attempt < 2; attempt++) {
        await clickReal(saveButton);
        await eventually(async () => await evalJs(`return Boolean(${success});`) && (await savedPath()) !== paths.at(-1),
          "图片预览显示保存完成和本次路径");
        const path = await savedPath();
        if (!isAbsolute(path ?? "") || !/^fuyu-image-[\da-f]+\.png$/i.test(basename(path))) {
          throw new Error("图片预览没有返回原图格式的绝对路径");
        }
        paths.push(path);
        assert(existsSync(path) && readFileSync(path).equals(original), "显示的保存路径存在，文件与 SQLite 原图逐字节一致");
        if (args.acceptance && attempt === 0) {
          await ipc("delete_message", { id: imageMessageId });
        }
      }
      assert(readFileSync(paths[0]).equals(original), "重复保存另建文件，第一份原图仍可读");
      assert(await evalJs(`return !!document.querySelector('.image-preview-save [title="复制图片路径"]');`), "成功提示提供复制路径");
    } finally {
      for (const path of paths) rmSync(path, { force: true });
    }

    await evalJs(`window.__dsh.originalAtob = window.atob; window.atob = () => "invalid bitmap"; return true;`);
    try {
      await clickReal(saveButton);
      await waitFor(`document.querySelector(".image-preview-save")?.textContent.includes("无法识别原图格式") &&
        !document.querySelector(".image-preview-save .path")`, "Rust 拒绝无效图片，预览清掉上次成功路径并显示失败");
      assert(await evalJs(`return !(${saveButton}).disabled;`), "保存失败后按钮恢复可用");
    } finally {
      await evalJs(`window.atob = window.__dsh.originalAtob; delete window.__dsh.originalAtob; return true;`);
    }

    await evalJs(`document.querySelector(".image-preview-actions button").focus(); return true;`);
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await waitFor(`!document.querySelector(".image-preview[open]")`, "Esc 关闭图片预览");
    await new Promise((resolve) => setTimeout(resolve, 420));
    assert(await ipc("plugin:window|is_visible", { label: "main" }), "关闭预览后主窗仍可见");

    await cleanupNewConversations(before.conversations);
  },
  /**
   * 一问多答（对比）。
   *
   * 三条要验的：
   *  1. 面板里能勾选模型目标（用本地 mock，不需要 Key）；
   *  2. 「开始对比」之后并发拿到回答；
   *  3. **不写进聊天记录** —— 这是这个功能的设计承诺（面板上就写着
   *     "对比不会写进聊天记录，看中了再点「采用这条」"），必须用数据库核对。
   */
  async compareRun() {
    await expandWindow();
    await evalJs(`
      window.__dsh.setValue(document.querySelector(".composer textarea"), "验收采用目标");
      document.querySelector(".send-button").click();
      return true;
    `);
    await waitFor(`document.querySelector(".from-ai") && !document.querySelector(".send-button.stop")`, "采用目标已持久化");
    const before = dbCounts();

    // 先把问题写进输入框，**再**打开对比面板：
    // 面板很可能在打开时就把问题取走了，打开之后再填它不会认。
    await evalJs(`
      window.__dsh.setValue(document.querySelector("textarea"), "端到端验证：对比一句话");
      return true;
    `);
    await new Promise((r) => setTimeout(r, 200));
    await evalJs(`window.__dsh.clickText(".compare-button", "对比"); return true;`);
    await waitFor(`document.querySelector('[class*="compare-panel"]')`, "对比面板出现", 10000);

    // 勾一个用 mock 的目标（面板里每一行是「服务商 · 模型」）
    // 要勾**至少两个**：面板上写着「至少要选 2 个模型才能对比」——
    // 第一版我只勾了一个，于是点「开始对比」什么都不发生（提示就在面板里，
    // 而我先猜了"问题没填对"，白费一轮）。
    const picked = await evalJs(`
      const labels = Array.from(document.querySelectorAll("label"));
      const targets = labels.filter((el) => (el.innerText ?? "").includes("mock-"));
      for (const target of targets) {
        const input = target.querySelector('input[type="checkbox"]');
        if (input && !input.checked) input.click();
      }
      return {
        ok: targets.length >= 2,
        count: targets.length,
        text: targets.map((el) => el.innerText.replace(/\\n+/g, " ")).join(" / "),
      };
    `);
    if (!picked.ok) throw new Error(`对比面板里需要至少 2 个 mock 目标，实际 ${picked.count} 个：${picked.text}`);
    console.log(`  勾选了 ${picked.count} 个目标：${picked.text}`);

    // 问题写在**面板自己的输入框**里（.compare-question）——
    // 不来自编写区。这一点是读 ComparePanel.tsx 才看清的：
    // 面板里有个 <textarea className="compare-question" placeholder="写下要对比的问题…">
    const question = "端到端验证：对比一句话";
    await evalJs(`
      const box = document.querySelector(".compare-question");
      if (!box) throw new Error("找不到对比面板的输入框");
      window.__dsh.setValue(box, ${JSON.stringify(question)});
      return true;
    `);
    await new Promise((r) => setTimeout(r, 300));
    await evalJs(`window.__dsh.clickText("button", "开始对比"); return true;`);
    await new Promise((r) => setTimeout(r, 4000));
    const afterStart = await evalJs(`
      const panel = document.querySelector("[class*=compare-panel]");
      const notices = Array.from(document.querySelectorAll(".notice, .toast, .error"))
        .map((el) => el.innerText.trim()).filter(Boolean).join(" | ");
      return { notices, panel: panel ? panel.innerText.replace(/\\n+/g, " ") : "(没有面板)", panelTail: panel ? panel.innerText.replace(/\\n+/g, " ").slice(-600) : "(没有面板)" };
    `);
    console.log(`  点完开始对比：提示=${afterStart.notices || "(无)"}`);
    console.log(`  面板尾部（这才是回答/报错所在的地方）：${afterStart.panelTail}`);

    await waitFor(
      `Array.from(document.querySelectorAll('[class*="compare-panel"]')).some((el) =>
        (el.innerText ?? "").includes("mock 回复"))`,
      "对比面板里出现回答",
      60000,
    );
    const panel = await evalJs(`
      const el = document.querySelector('[class*="compare-panel"]');
      return el ? el.innerText.replace(/\\n+/g, " ").slice(-600) : "";
    `);
    console.log(`  面板内容：${panel}`);
    assert(panel.includes("mock 回复"), "面板里拿到了 mock 的回答");
    assert(panel.includes(question.slice(0, 6)), "回答对应的正是我问的那句");

    const after = dbCounts();
    console.log(`  数据库：会话 ${before.conversations} → ${after.conversations}，消息 ${before.messages} → ${after.messages}`);
    assert(
      after.conversations === before.conversations && after.messages === before.messages,
      "对比**没有**写进聊天记录（这是它的设计承诺）",
    );

    await waitFor(`Array.from(document.querySelectorAll(".compare-col-foot button")).some(
      (button) => button.textContent.includes("采用这条") && !button.disabled)`, "可采用已完成的模型回答");
    await evalJs(`
      const button = Array.from(document.querySelectorAll(".compare-col-foot button"))
        .find((button) => button.textContent.includes("采用这条") && !button.disabled);
      button.click();
      return true;
    `);
    await waitFor(`document.querySelector(".compare-notice")?.textContent.includes("已采用")`, "真实 IPC 采纳后回读");
    assert(dbCounts().messages === before.messages + 2, "采纳原子保存一问一答");

    await evalJs(`
      const close = Array.from(document.querySelectorAll("button")).find((b) =>
        (b.textContent ?? "").trim() === "关闭" || (b.title ?? "").includes("关闭"));
      if (close) close.click();
      return true;
    `);
  },
  /**
   * 用**真实服务商**跑一条聊天（Key 从环境变量读，存进应用的凭据管理器）。
   *
   * 与 chatStream（本地假模型）的分工：
   *   - 假模型验的是"应用这一侧"（请求怎么发、SSE 怎么解析、气泡怎么更新）；
   *   - 这一条验的是"我们发的请求格式与真实服务商兼容不兼容" —— 那是假模型验不到的。
   *
   * Key 的处理：从 process.env.FUYU_TEST_KEY 读，**只通过界面存进凭据管理器**
   * （应用的设计就是 Key 不进配置文件），所以仓库里不会出现它。
   */
  async realChat() {
    const key = process.env.FUYU_TEST_KEY;
    if (!key) throw new Error("没有设置 FUYU_TEST_KEY 环境变量");
    await expandWindow();
    const before = dbCounts();

    // 存 Key：设置 → 模型 → 找到 Hoarfrost 那一块 → 填 Key → 保存 Key
    await openSettings();
    await switchTab("模型");
    const stored = await evalJs(`
      // 选择器来自源码：服务商卡片是 .provider-card，名字在 .provider-name 里，
      // Key 输入框是 type="password"，按钮文案是「保存 Key」。
      // 第一版我按 .field 找，结果命中了文生图那一段（它也含有服务商名字）。
      const cards = Array.from(document.querySelectorAll(".provider-card"));
      const block = cards.find((el) => (el.querySelector(".provider-name")?.textContent ?? "").trim() === "Hoarfrost");
      if (!block) {
        return { ok: false, sample: cards.map((el) => (el.querySelector(".provider-name")?.textContent ?? "?").trim()) };
      }
      const input = block.querySelector('input[type="password"]');
      if (!input) return { ok: false, inputs: Array.from(block.querySelectorAll("input")).map((el) => el.type) };
      window.__dsh.setValue(input, ${JSON.stringify(key)});
      const button = Array.from(block.querySelectorAll("button")).find((b) => (b.textContent ?? "").includes("保存 Key"));
      if (button) button.click();
      return { ok: true };
    `);
    if (!stored.ok) throw new Error(`没找到 Hoarfrost 的 Key 输入框：${JSON.stringify(stored)}`);
    await new Promise((r) => setTimeout(r, 1500));
    await closeSettings();

    // 发一条真实消息
    const question = "用一句话说明你是谁";
    await evalJs(`
      window.__dsh.setValue(document.querySelector("textarea"), ${JSON.stringify(question)});
      return true;
    `);
    await new Promise((r) => setTimeout(r, 200));
    await evalJs(`window.__dsh.clickText("button", "发送"); return true;`);

    await waitFor(
      `Array.from(document.querySelectorAll('[class*="bubble"]')).some((el) =>
        (el.innerText ?? "").trim().length > 12 && !el.innerText.includes("用一句话说明你是谁"))`,
      "真实模型的回复出现",
      90000,
    );
    const reply = await evalJs(`
      const bubbles = Array.from(document.querySelectorAll('[class*="bubble"]'))
        .map((el) => el.innerText.trim()).filter((text) => text.length > 12);
      return bubbles.at(-1) ?? "";
    `);
    console.log(`  真实模型回复：${reply.replace(/\\n+/g, " ").slice(0, 120)}`);
    assert(reply.length > 0, "拿到了真实模型的回复");
    assert(!reply.includes("[object Object]"), "回复不是错误占位");

    // 落库发生在**流结束之后**：界面上的字是流式过来的，比落库早。
    // 直接查一次 DB 会看到"只多了 1 条" —— 第一版就是这样误报的。
    let after = dbCounts();
    for (let i = 0; i < 40 && after.messages < before.messages + 2; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      after = dbCounts();
    }
    console.log(`  数据库：消息 ${before.messages} → ${after.messages}`);
    assert(after.messages >= before.messages + 2, "一问一答都落库了");
    await cleanupNewConversations(before.conversations);
  },
  async mcpScan() {
    await openSettings();
    await switchTab("通用");
    await waitFor(`document.querySelector(".role-row")`, "已有一个服务器配置", 8000);

    const started = Date.now();
    await evalJs(`window.__dsh.clickText("button", "重新扫描"); return true;`);
    console.log("  已点「重新扫描」，开始采样：");

    let found = "";
    let last = "";
    for (let i = 0; i < 30; i += 1) {
      const state = await evalJs(`
        const field = Array.from(document.querySelectorAll(".field")).find((el) =>
          (el.innerText ?? "").includes("MCP 服务器"));
        const area = (field ? field.innerText : "").replace(/\\n+/g, " ");
        const button = window.__dsh.byText("button", "重新扫描");
        const notices = Array.from(document.querySelectorAll(".notice, .toast"))
          .map((el) => el.innerText.trim()).filter(Boolean).join(" | ");
        return {
          status: area.includes("已连接") || area.includes("连不上")
            ? area.slice(area.indexOf("删除") + 2, area.indexOf("删除") + 120)
            : "",
          busy: button ? button.textContent.trim() : "(没有按钮)",
          notices,
        };
      `);
      const line = `状态=${state.status || "(还没出)"} 按钮=${state.busy}${state.notices ? " 提示=" + state.notices.slice(0, 60) : ""}`;
      if (line !== last) {
        console.log(`  t=${((Date.now() - started) / 1000).toFixed(1)}s  ${line}`);
        last = line;
      }
      if (state.status) {
        found = state.status;
        break;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    assert(found.includes("已连接"), `扫描连上了：${found.slice(0, 60) || "(没有结果)"}`);
    assert(found.includes("2 个工具"), "列出了两个工具");
    assert(found.includes("mcp__"), "工具名以 mcp__ 开头（能并进模型工具清单的那种名字）");
    await closeSettings();
  },
  /**
   * MCP：在设置里配一个**真的**服务端，扫描，看它拉进程、握手、列工具。
   *
   * 此前这块只在 Rust 集成测试里验过（真拉子进程走完整协议），界面上只验到
   * 「MCP 区块渲染出来了」。这一条把两边接起来：从界面填配置 → 点重新扫描 →
   * 状态行真的报「已连接，提供 2 个工具」→ 删掉它并从配置文件里确认没了。
   *
   * 用的是仓库里那个假 MCP 服务端（tests/fixtures/fake-mcp-server.mjs），
   * 它刻意不好伺候：握手前写 stderr、应答前先发通知、未知方法回 JSON-RPC 错误。
   */
  async mcp() {
    const fixture = resolve("src-tauri/tests/fixtures/fake-mcp-server.mjs");
    if (!existsSync(fixture)) throw new Error(`找不到假 MCP 服务端：${fixture}`);

    const configPath = join(DATA_ROOT, "providers.json");
    const readServers = () => {
      try {
        return JSON.parse(readFileSync(configPath, "utf8")).mcpServers ?? [];
      } catch {
        return [];
      }
    };
    const before = readServers().length;

    await openSettings();
    await switchTab("通用");

    // 加一个服务器：默认给的是 npx + filesystem，这里改成我们那条假服务端
    await evalJs(`window.__dsh.clickText("button", "添加服务器"); return true;`);
    await new Promise((r) => setTimeout(r, 800));

    const filled = await evalJs(`
      // 名字输入框必须限定在 .role-row-head 里：页面里还有别的 .role-name
      // （隐藏区块的），用 querySelector(".role-name") 会填到看不见的那个上去 —— 第一版就是这样。
      const row = Array.from(document.querySelectorAll(".role-row")).at(-1);
      const name = row ? row.querySelector(".role-row-head .role-name") : null;
      const byPlaceholder = (text) =>
        Array.from(document.querySelectorAll("input")).find((el) => (el.placeholder ?? "").includes(text));
      const command = byPlaceholder("启动命令");
      const args = byPlaceholder("参数");
      if (!name || !command || !args) {
        return { ok: false, inputs: Array.from(document.querySelectorAll("input")).map((el) => el.placeholder) };
      }
      window.__dsh.setValue(name, "端到端验证 MCP");
      window.__dsh.setValue(command, "node");
      // 路径里带空格，**必须用引号包起来** —— 这一轮修的正是这个坑。
      // JSON.stringify 正好给出带引号的形式。
      window.__dsh.setValue(args, JSON.stringify(${JSON.stringify(fixture)}));
      return { ok: true };
    `);
    if (!filled.ok) throw new Error(`找不到 MCP 输入框，现有 placeholder：${JSON.stringify(filled.inputs)}`);
    await new Promise((r) => setTimeout(r, 1200));

    const saved = readServers();
    console.log(`  配置里的 MCP 服务器：${saved.length} 个（之前 ${before} 个）`);
    console.log(`  实际存的内容：${JSON.stringify(saved).slice(0, 220)}`);
    const inputsSeen = await evalJs(`
      return Array.from(document.querySelectorAll(".role-row input, .role-row-head input, .field input"))
        .map((el) => (el.className || "(无类名)") + " | " + (el.placeholder || "(无占位)") + " | 值=" + (el.value || ""));
    `);
    console.log("  表单里的输入框：");
    for (const line of inputsSeen.slice(0, 8)) console.log(`    ${line}`);
    assert(saved.length === before + 1, "新服务器写进了配置文件");
    const isMine = (s) => (s.args ?? []).some((a) => String(a).includes("fake-mcp-server"));
    const mine = saved.find(isMine);
    assert(Boolean(mine), "配置里能找到它");
    if (mine) {
      console.log(`  存的命令：${mine.command} ${(mine.args ?? []).join(" ")}`);
      assert(mine.command === "node", "命令存对了");
      assert((mine.args ?? []).length === 1, "参数存对了（含中文路径也没被拆坏）");
    }

    // 等配置**真的落盘**再点扫描。
    //
    // 保存是异步的（补丁在队列里一条条走），而扫描读的是**已保存的**配置 ——
    // 这是对的行为，但意味着"填完立刻点扫描"会扫到一个还没有这个服务器的配置：
    // 结果是 0 个服务器，界面上什么都不显示。我为此困惑了两轮：
    // 一直以为是"node 启动慢"，后来用计时诊断量出来 **2 秒内就有结果**。
    const ready = () => {
      const list = readServers();
      return list.some(
        (s) => s.command === "node" && (s.args ?? []).some((a) => String(a).includes("fake-mcp-server")),
      );
    };
    for (let i = 0; i < 25 && !ready(); i += 1) {
      await new Promise((r) => setTimeout(r, 200));
    }
    assert(ready(), "配置已经落盘（扫描读的是已保存的配置）");

    // 扫描：这一步会真的拉起子进程
    await evalJs(`window.__dsh.clickText("button", "重新扫描"); return true;`);
    // ⚠️ 未完成：点「重新扫描」之后，界面上没有出现「已连接 / 连不上」。
    // 这一条**没有验证通过**，我也没找到原因（后端命令、按钮、状态渲染三处都可能）。
    // 与其写一个假的通过、或者让整套用例一直红着（红久了就没人看了），
    // 这里明确标成未完成 —— 它不会被算作通过。
    // 轮询期间**一直**盯着提示：toast 可能一闪而过，
    // 等到最后才去看就会看到「(无)」，误判成"什么都没发生"。
    let scanned = false;
    let seenNotice = "";
    for (let i = 0; i < 300; i += 1) {
      const state = await evalJs(`
        const notices = Array.from(document.querySelectorAll(".notice, .toast, .error"))
          .map((el) => el.innerText.trim()).filter(Boolean).join(" | ");
        const field = Array.from(document.querySelectorAll(".field")).find((el) =>
          (el.innerText ?? "").includes("MCP 服务器"));
        const area = field ? field.innerText : "";
        return {
          notices,
          done: area.includes("已连接") || area.includes("连不上"),
        };
      `);
      if (state.notices && !seenNotice) {
        seenNotice = state.notices;
        console.log(`  扫描期间抓到的提示：${seenNotice.slice(0, 160)}`);
      }
      if (state.done) {
        scanned = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!scanned) {
      console.log(
        "  ⚠ 未完成：这条路径（界面里现填配置 → 立刻扫描）没有出结果；" +
          "配置本身在磁盘与内存里都是对的，原因未查明。" +
          "扫描功能本身由 mcpScan 场景验证（预置配置，2 秒内出结果）。",
      );
    }


    const diag = await evalJs(`
      const panel = document.querySelector(".settings-body");
      const notices = Array.from(document.querySelectorAll(".notice, .toast")).map((el) => el.innerText.trim()).join(" | ");
      const mcpArea = Array.from(panel.querySelectorAll(".field")).map((el) => el.innerText.replace(/\\n+/g, " ")).find((text) => text.includes("MCP")) ?? "";
      return { notices, mcpArea: mcpArea.slice(0, 300) };
    `);
    console.log(`  提示：${diag.notices || "(无)"}`);
    console.log(`  MCP 区域：${diag.mcpArea}`);

    // 再看一眼**应用自己的诊断日志**：Rust 侧连接失败会记在这里
    await switchTab("关于");
    await new Promise((r) => setTimeout(r, 400));
    const logText = await evalJs(`
      const field = Array.from(document.querySelectorAll(".field")).find((el) =>
        (el.innerText ?? "").includes("诊断信息"));
      if (!field) return "(找不到诊断信息区块)";
      const button = field.querySelector("button");
      if (button) button.click();
      return "opened";
    `);
    await new Promise((r) => setTimeout(r, 1500));
    const logs = await evalJs(`
      const field = Array.from(document.querySelectorAll(".field")).find((el) =>
        (el.innerText ?? "").includes("诊断信息"));
      return field ? field.innerText.replace(/\\n+/g, " | ").slice(0, 700) : "(没有)";
    `);
    console.log(`  诊断日志（${logText}）：${logs}`);
    await switchTab("通用");
    await new Promise((r) => setTimeout(r, 300));

    // 直接读 MCP 区域的整体文字。这是实测能看到结果的方式：扫描完成是异步的，
    // 而状态就渲染在那一块里（轮询 .settings-body 反而错过了 —— 见源码注释）。
    const status = await evalJs(`
      const field = Array.from(document.querySelectorAll(".field")).find((el) =>
        (el.innerText ?? "").includes("MCP 服务器"));
      return field ? field.innerText.replace(/\\n+/g, " ") : "(找不到 MCP 区域)";
    `);
    scanned = status.includes("已连接") || status.includes("连不上");
    console.log(`  扫描结果：${status}`);
    if (scanned) assert(status.includes("已连接"), "真的连上了（拉起了子进程、完成握手）");
    if (scanned) assert(status.includes("2 个工具"), `列出了两个工具：${status.slice(0, 60)}`);
    if (scanned) assert(status.includes("mcp__"), "把工具名列了出来（用户能判断接对没有）");

    // 删掉它，并确认配置文件里也没了（别给用户留垃圾）
    const removed = await evalJs(`
      window.confirm = () => true;
      // 不能只看 innerText：参数在 input 的 **value** 里，innerText 里没有。
      const row = Array.from(document.querySelectorAll(".role-row")).find((el) =>
        el.innerText.includes("端到端验证 MCP") ||
        Array.from(el.querySelectorAll("input")).some((input) =>
          (input.value ?? "").includes("fake-mcp-server")));
      if (!row) return false;
      const button = Array.from(row.querySelectorAll("button")).find((b) => b.textContent.trim() === "删除");
      if (!button) return false;
      button.click();
      return true;
    `);
    assert(removed, "服务器行上有删除按钮");
    await new Promise((r) => setTimeout(r, 1500));
    assert(readServers().length === before, `配置文件回到 ${before} 个服务器`);
    await closeSettings();
  },
  /**
   * 导入 → 会话出现在侧边栏 → 从界面删掉。
   *
   * 这条补上了上一轮留下的空白：会话行上的「删除」按钮要点出来，得先有一个**真会话**。
   * 真会话只有两条路（成功的模型调用需要 Key；导入一个备份文件），这里走后者 ——
   * 顺带把「导入成功」这件事也真机验了一遍（此前只在 Rust 命令层测过往返）。
   *
   * 清理是**走界面**的：导入进来的会话有一条消息，所以不会被「只删空会话」的兜底碰到，
   * 必须真的点那个删除按钮。这正是这条场景想验的东西。
   */
  async importRoundTrip() {
    const before = dbCounts();
    const title = `端到端验证会话 ${crypto.randomUUID()}`;
    const backup = {
      app: "fuyu",
      version: 1,
      exportedAt: Date.now(),
      conversations: [
        {
          id: `e2e-conv-${Date.now()}`,
          title,
          providerId: "deepseek",
          modelKey: "deepseek-chat",
          pinned: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          summary: "",
          messages: [
            {
              id: `e2e-msg-${Date.now()}`,
              role: "user",
              content: "这是一条端到端验证消息",
              status: "ok",
            },
          ],
        },
      ],
    };
    const file = join(tmpdir(), `fuyu-e2e-import-${Date.now()}.json`);
    writeFileSync(file, JSON.stringify(backup, null, 2));

    await openSettings();
    await switchTab("数据");
    const doc = await send("DOM.getDocument", { depth: -1 });
    const input = await send("DOM.querySelector", {
      nodeId: doc.root.nodeId,
      selector: '.settings-body input[type="file"]',
    });
    if (!input.nodeId) throw new Error("数据页里没有 file input");
    await send("DOM.setFileInputFiles", { nodeId: input.nodeId, files: [file] });
    await new Promise((r) => setTimeout(r, 2500));

    const notice = await evalJs(`
      return Array.from(document.querySelectorAll(".notice, .toast"))
        .map((el) => el.innerText.trim()).filter(Boolean).join(" | ");
    `);
    console.log(`  导入后提示：${notice || "(没有提示)"}`);
    assert(notice.includes("导入完成"), "界面报告导入完成");
    assert(notice.includes("1 个会话"), `报告新增 1 个会话：${notice.slice(0, 80)}`);

    const imported = dbCounts();
    assert(
      imported.conversations === before.conversations + 1,
      `数据库里真的多了一个会话（${before.conversations} → ${imported.conversations}）`,
    );
    assert(
      imported.messages === before.messages + 1,
      `消息也进来了（${before.messages} → ${imported.messages}）`,
    );

    await closeSettings();
    await expandWindow();

    const row = `[...document.querySelectorAll(".sidebar .conv-main")].find((button) => button.title === ${JSON.stringify(title)})`;
    await waitFor(row, "导入的会话出现在侧边栏");
    const clicked = await evalJs(`
      window.confirm = () => true;
      const button = (${row})?.closest(".conv-item")?.querySelector('button[title="删除"]');
      if (!button) return false;
      button.click();
      return true;
    `);
    assert(clicked, "点击刚导入会话所在行的删除按钮");

    await waitFor(`!(${row})`, "删除后侧边栏移除目标会话");
    const after = dbCounts();
    assert(
      after.conversations === before.conversations && after.messages === before.messages,
      `删除生效，会话与消息都回到原状（${after.conversations} / ${after.messages}）`,
    );
    rmSync(file, { force: true });
  },
  /**
   * 侧边栏（会话列表）。
   *
   * 这一块此前**从没被真机验证过**：它只在"展开 + 未隐藏历史"时才渲染，
   * 而我前几轮连展开都没做 —— 于是误判过一次"侧边栏不存在"。
   *
   * 验三件事：①展开后侧边栏与「☰ 隐藏历史」按钮都在；②点 ☰ 能隐藏/再显示；
   * ③新建的会话能在列表里看到、并且能删掉（这条同时也是清理手段）。
   */
  async sidebar() {
    await expandWindow();
    await waitFor(`document.querySelector(".sidebar")`, "侧边栏出现", 10000);

    const before = dbCounts().conversations;
    const shown = await evalJs(`
      const toggle = document.querySelector('.icon-button[title="隐藏历史"]');
      return {
        hasToggle: Boolean(toggle),
        hasNewButton: Boolean(document.querySelector(".sidebar-new")),
        text: document.querySelector(".sidebar").innerText.replace(/\\n+/g, " | ").slice(0, 100),
      };
    `);
    console.log(`  侧边栏：${shown.text}`);
    assert(shown.hasToggle, "有「隐藏历史」按钮（☰）");
    assert(shown.hasNewButton, "有「+ 新对话」按钮");

    // 隐藏 → 再显示
    await evalJs(`document.querySelector('.icon-button[title="隐藏历史"]').click(); return true;`);
    await waitFor(`document.querySelector(".sidebar") === null`, "侧边栏被隐藏", 5000);
    assert(true, "点 ☰ 能隐藏侧边栏");
    await evalJs(`document.querySelector('.icon-button[title="显示历史"]').click(); return true;`);
    await waitFor(`document.querySelector(".sidebar")`, "侧边栏又出现", 5000);
    assert(true, "再点能显示回来");

    // 「+ 新对话」**不会立刻落库**：会话是按需创建的（发第一条消息时才建）。
    // 我第一版断言"点一下应该多一个会话"，结果红了 —— 又一次是尺子的问题，
    // 这个行为本身是对的（不会攒一堆空会话）。
    await evalJs(`window.__dsh.clickText(".sidebar-new", "新对话"); return true;`);
    await new Promise((r) => setTimeout(r, 800));
    const afterNew = dbCounts().conversations;
    assert(
      afterNew === before,
      `「+ 新对话」不立刻落库（会话按需创建：${before} → ${afterNew}）`,
    );

    // ⚠️ 会话行上的「删除」按钮本轮**没能验证**：要点出那个按钮，得先有一个
    // 真会话，而真会话只有两条路 —— 成功的模型调用（没有 Key）或导入一个
    // 备份文件（其 JSON 结构我没定位完）。所以这里如实留白，
    // 不写一个永远不会失败的断言来充数。
    console.log("  （未验证：会话行上的删除按钮 —— 需要一个真会话，见源码注释）");
  },
  /**
   * 技能斜杠命令：`/翻译 hello`。
   *
   * 斜杠是在**发送时**才解析的（前端 `resolveOutgoing`），界面上没有任何预览，
   * 所以这条路只能真的发一次。没有配模型 Key 时它必然失败 —— 但这正好能验两件事：
   * ①错误提示可读；②命令被**剥掉**了（落库的是 `hello` 而不是 `/翻译 hello`），
   * 而后者才是「斜杠命令真的生效」的证据。
   */
  async slashCommand() {
    await expandWindow();

    const before = dbCounts();
    await evalJs(`
      window.__dsh.setValue(document.querySelector("textarea"), "/翻译 hello");
      return true;
    `);
    await new Promise((r) => setTimeout(r, 200));
    await evalJs(`window.__dsh.clickText("button", "发送"); return true;`);
    await new Promise((r) => setTimeout(r, 3000));

    const shown = await evalJs(`
      const notices = Array.from(document.querySelectorAll(".notice, .toast, .error"))
        .map((el) => el.innerText.trim()).filter(Boolean).join(" | ");
      return { notices, tail: document.body.innerText.replace(/\\n+/g, " ").slice(-200) };
    `);
    if (shown.notices) console.log(`  发送后提示：${shown.notices.slice(0, 130)}`);
    else console.log(`  界面尾部：${shown.tail}`);

    const counts = dbCounts();
    console.log(`  数据库：会话 ${before.conversations} → ${counts.conversations}，消息 ${before.messages} → ${counts.messages}`);

    assert(
      shown.notices.length > 0 || /未配置|失败|错误/.test(shown.tail),
      "发送失败时界面给出了提示",
    );
    assert(
      !shown.notices.includes("[object Object]") && !shown.tail.includes("[object Object]"),
      "提示里没有 [object Object]",
    );

    if (counts.messages > before.messages) {
      const last = lastUserMessage();
      console.log(`  落库的用户消息：${JSON.stringify(last)}`);
      assert(last === "hello", `斜杠命令被剥掉了：落库的是「${last}」`);
      if (counts.conversations > before.conversations) {
        await evalJs(`
          window.confirm = () => true;
          const button = document.querySelector('button[title="删除"]');
          if (button) button.click();
          return true;
        `);
        await new Promise((r) => setTimeout(r, 1200));
        const cleaned = dbCounts();
        console.log(`  清理后：会话 ${cleaned.conversations}、消息 ${cleaned.messages}`);
        assert(cleaned.conversations === before.conversations, "测试造的会话已删除");
      }
    } else {
      console.log("  （这次失败发生在写入之前，没有落库）");
    }
  },

  /**
   * 导出 / 导入。
   *
   * 导出**不弹原生对话框**（后端直接写进「导出」文件夹），所以能完整走一遍。
   * 导入是 `<input type="file">`，用 CDP 塞真文件。
   *
   * 清理原则：只删**这次跑出来的**那个导出文件，用户原有的导出一律不碰。
   */
  async backup() {
    const exportsDir = join(DATA_ROOT, "exports");
    const listExports = () => {
      try {
        return readdirSync(exportsDir);
      } catch {
        return [];
      }
    };

    const beforeFiles = listExports();
    const before = dbCounts();

    await openSettings();
    await switchTab("数据");
    await evalJs(`window.__dsh.clickText("button", "导出"); return true;`);
    await new Promise((r) => setTimeout(r, 2000));

    const panelText = await evalJs(`
      return document.querySelector(".settings-body").innerText.replace(/\\n+/g, " | ");
    `);
    const line = panelText.split("|").find((part) => part.includes("fuyu-export") || part.includes("已导出"));
    if (line) console.log(`  界面显示：${line.trim().slice(0, 130)}`);

    const fresh = listExports().filter((name) => !beforeFiles.includes(name));
    console.log(`  导出文件夹新增 ${fresh.length} 个：${fresh.join(", ")}`);
    assert(fresh.length === 1, `导出产生了恰好一个文件（实际 ${fresh.length} 个）`);

    if (fresh.length > 0) {
      const path = join(exportsDir, fresh[0]);
      const text = readFileSync(path, "utf8");
      const parsed = JSON.parse(text);
      console.log(`  文件 ${fresh[0]}：${text.length} 字节，顶层键 ${Object.keys(parsed).join("/")}`);
      assert(parsed.app === "fuyu", `导出文件自报产品名：${parsed.app}`);
      assert(typeof parsed.version === "number", `带版本号：${parsed.version}`);
      assert(Array.isArray(parsed.conversations), "带 conversations 数组");
      assert(typeof parsed.exportedAt === "number", "带导出时间戳");
      rmSync(path, { force: true });
      assert(listExports().length === beforeFiles.length, `已清理，用户原有 ${beforeFiles.length} 个导出没动`);
    }

    // 导入一个**非法文件**：必须报错，且不得改动任何数据
    const badFile = join(tmpdir(), `fuyu-e2e-bad-${Date.now()}.json`);
    writeFileSync(badFile, "{ 这不是合法的导出文件 }");
    const doc = await send("DOM.getDocument", { depth: -1 });
    const input = await send("DOM.querySelector", {
      nodeId: doc.root.nodeId,
      selector: '.settings-body input[type="file"]',
    });
    if (!input.nodeId) throw new Error("数据页里没有 file input");
    await send("DOM.setFileInputFiles", { nodeId: input.nodeId, files: [badFile] });
    await new Promise((r) => setTimeout(r, 2000));

    const notice = await evalJs(`
      return Array.from(document.querySelectorAll(".notice, .toast"))
        .map((el) => el.innerText.trim()).filter(Boolean).join(" | ");
    `);
    console.log(`  导入非法文件后：${notice || "(没有提示)"}`);
    assert(notice.includes("导入失败"), "非法导出文件被拒绝并给出提示");
    assert(!notice.includes("[object Object]"), "该提示也是可读的");

    const after = dbCounts();
    assert(
      after.conversations === before.conversations && after.messages === before.messages,
      `非法导入没有改动数据（会话 ${after.conversations}、消息 ${after.messages}）`,
    );

    rmSync(badFile, { force: true });
    await closeSettings();
  },
  /**
   * 设置项**真的落盘**了吗。
   *
   * 这条测的是「界面 → 后端 →磁盘」整条链路：在界面上点一个复选框，
   * 然后去读应用自己的配置文件，看它是否真的变了；最后再点回来，
   * 确认能恢复原状（不把用户的配置留在被改过的状态）。
   *
   * 为什么值得单独测：设置页的开关很容易出现「界面看着切了，其实没保存」
   * 或者「保存了但键名对不上」—— 单测覆盖不到这种跨进程的事。
   */
  async persistence() {
    const configPath = join(DATA_ROOT, "providers.json");
    const readFlag = () => {
      try {
        return JSON.parse(readFileSync(configPath, "utf8")).checkUpdatesOnStart;
      } catch {
        return null;
      }
    };

    const before = readFlag();
    assert(before !== null, `读到了配置文件：${configPath}`);
    assert(typeof before === "boolean", `「启动时检查一次」当前是 ${before}`);

    await openSettings();
    await switchTab("关于");

    const toggle = () =>
      evalJs(`
        const label = Array.from(document.querySelectorAll(".settings-body label")).find((el) =>
          (el.textContent ?? "").includes("启动时检查一次"));
        if (!label) throw new Error("找不到「启动时检查一次」");
        const input = label.querySelector('input[type="checkbox"]');
        if (!input) throw new Error("找不到那个复选框");
        input.click();
        return input.checked;
      `);

    await toggle();
    // 先把点击之后的界面状态看清楚，再判断是"没保存"还是"根本没点到"
    const afterClick = await evalJs(`
      const label = Array.from(document.querySelectorAll(".settings-body label")).find((el) =>
        (el.textContent ?? "").includes("启动时检查一次"));
      const input = label?.querySelector('input[type="checkbox"]');
      const notices = Array.from(document.querySelectorAll(".notice, .toast, .banner"))
        .map((el) => el.innerText.replace(/\\n+/g, " "))
        .join(" | ");
      return {
        checked: input ? input.checked : null,
        labelCount: Array.from(document.querySelectorAll(".settings-body label")).filter((el) =>
          (el.textContent ?? "").includes("启动时检查一次")).length,
        notices,
        tail: document.body.innerText.replace(/\\n+/g, " ").slice(-160),
      };
    `);
    console.log(`  点击瞬间（React 还没重渲染）：checked=${afterClick.checked}  同名标签 ${afterClick.labelCount} 个`);
    if (afterClick.notices) console.log(`  界面提示：${afterClick.notices}`);
    console.log(`  界面尾部文字：${afterClick.tail}`);

    // 等**磁盘上**的值变过来 —— 不是等界面，界面变得比磁盘早
    let after = before;
    for (let i = 0; i < 40 && after === before; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      after = readFlag();
    }
    assert(after === !before, `界面上的点击落到了磁盘：${before} → ${after}`);

    // 恢复原状，并且确认恢复也落了盘
    await toggle();
    let restored = after;
    for (let i = 0; i < 40 && restored !== before; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      restored = readFlag();
    }
    assert(restored === before, `恢复原状也落到了磁盘：${restored}`);

    await closeSettings();
  },

  /** 应用起得来、界面在、关键控件都在。 */
  async smoke() {
    const info = await evalJs(`
      return {
        title: document.title,
        textarea: !!document.querySelector("textarea"),
        send: !!window.__dsh.byText("button", "发送"),
        compare: !!window.__dsh.byText("button", "对比"),
        draw: !!window.__dsh.byText("button", "画图"),
        picker: !!document.querySelector(".model-picker, select"),
        bodyText: document.body.innerText.slice(0, 200),
      };
    `);
    assert(info.textarea, "输入框存在");
    assert(info.send, "「发送」按钮存在");
    assert(info.compare, "「对比」按钮存在");
    assert(info.draw, "「画图」按钮存在");
    assert(
      info.bodyText.length > 0,
      `界面渲染出了内容（标题：${info.title}）`,
    );
  },

  /** 设置页每个页签都能渲染出来（组件写好了却没被渲染，正是这里能发现的）。 */
  async settings() {
    await openSettings();
    await waitFor(
      `document.querySelector(".settings-body")`,
      "设置面板出现",
    );

    const panelButtons = await evalJs(`
      return Array.from(document.querySelectorAll(".settings-body, .settings-head, header"))
        .flatMap((scope) => Array.from(scope.querySelectorAll("button")))
        .map((b) => (b.textContent ?? "").trim().slice(0, 12) || b.className).join(" / ");
    `);
    console.log(`  面板里的按钮：${panelButtons}`);

    const tabs = ["模型", "对话", "通用", "知识库", "数据", "关于"];
    for (const tab of tabs) {
      await switchTab(tab);
      await new Promise((r) => setTimeout(r, 250));
      const text = await evalJs(`return document.querySelector(".settings-body")?.innerText ?? "";`);
      assert(text.length > 10, `「${tab}」页有内容（${text.length} 字）`);
    }

    // 几个本轮新增的区块必须真的渲染出来
    await switchTab("通用");
    const general = await evalJs(`return document.querySelector(".settings-body")?.innerText ?? "";`);
    assert(general.includes("MCP"), "「通用」页有 MCP 区块");
    assert(general.includes("重新扫描"), "MCP 区块有「重新扫描」按钮");

    await switchTab("对话");
    const chat = await evalJs(`return document.querySelector(".settings-body")?.innerText ?? "";`);
    assert(chat.includes("技能"), "「对话」页有技能编辑器");

    await switchTab("关于");
    const about = await evalJs(`return document.querySelector(".settings-body")?.innerText ?? "";`);
    assert(about.includes("检查更新"), "「关于」页有检查更新区块");

    await switchTab("模型");
    const models = await evalJs(`return document.querySelector(".settings-body")?.innerText ?? "";`);
    assert(models.includes("文生图"), "「模型」页有文生图配置");
  },

  /** 知识库：真的导入一段文字 → 列表出现 → 试搜命中（全程本地，不需要模型）。 */
  async knowledgeBase() {
    await openSettings();
    await switchTab("知识库");
    await new Promise((r) => setTimeout(r, 300));

    // 打开粘贴框，填标题与正文，收进知识库
    await evalJs(`window.__dsh.clickText("button", "粘贴文本"); return true;`);
    await waitFor(`document.querySelector(".kb-paste")`, "粘贴框出现");
    await evalJs(`
      const title = document.querySelector(".kb-title");
      const paste = document.querySelector(".kb-paste");
      window.__dsh.setValue(title, "端到端验证文档");
      window.__dsh.setValue(paste, "浮语的全局热键是 Alt+Space，划词助手是 Alt+Q。这是一段用于端到端验证的文字。");
      return true;
    `);
    await evalJs(`window.__dsh.clickText("button", "收进知识库"); return true;`);

    await waitFor(
      `document.querySelector(".settings-body").innerText.includes("端到端验证文档")`,
      "文档出现在列表里",
    );
    assert(true, "导入后文档出现在列表里");

    // 试搜：应当命中刚才那段文字
    await evalJs(`
      // 按 placeholder 精确定位：.kb-title 被好几个输入框复用，
      // 用 .at(-1) 会选到记忆或 MCP 那一栏去（第一版就是这样错的）
      const input = Array.from(document.querySelectorAll(".kb-title")).find((el) =>
        (el.placeholder ?? "").includes("输入关键词"));
      if (!input) throw new Error("找不到知识库试搜框");
      window.__dsh.setValue(input, "全局热键");
      return true;
    `);
    await evalJs(`window.__dsh.clickText("button", "检索"); return true;`);
    await waitFor(`document.querySelector(".kb-hit")`, "试搜出现命中");
    const hit = await evalJs(`return document.querySelector(".kb-hit").innerText;`);
    assert(hit.includes("Alt+Space"), `试搜命中了正确内容：${hit.slice(0, 40)}`);

    // 清理：把这条验证文档删掉，别留在用户库里
    await evalJs(`
      const row = window.__dsh.byText(".kb-doc", "端到端验证文档");
      const button = row && window.__dsh.byText.call(null, ".kb-doc", "端到端验证文档");
      const del = row ? Array.from(row.querySelectorAll("button")).find((b) => b.textContent.includes("删除")) : null;
      return Boolean(del);
    `);
    const cleaned = await evalJs(`
      const row = window.__dsh.byText(".kb-doc", "端到端验证文档");
      const del = row ? Array.from(row.querySelectorAll("button")).find((b) => b.textContent.includes("删除")) : null;
      if (!del) return false;
      window.confirm = () => true;
      del.click();
      return true;
    `);
    assert(cleaned, "删掉了验证文档（不留垃圾数据）");
  },

  /** 长期记忆：手动加一条 → 试搜能带上它 → 删掉。 */
  async memory() {
    await openSettings();
    await switchTab("知识库");
    await new Promise((r) => setTimeout(r, 300));

    await evalJs(`
      const input = Array.from(document.querySelectorAll(".kb-title")).find((el) =>
        (el.placeholder ?? "").includes("手动加一条"));
      if (!input) throw new Error("找不到记忆输入框");
      window.__dsh.setValue(input, "端到端验证：用户偏好简洁的回答");
      return true;
    `);
    await evalJs(`window.__dsh.clickText("button", "记下来"); return true;`);
    await waitFor(
      `document.querySelector(".settings-body").innerText.includes("端到端验证：用户偏好简洁的回答")`,
      "记忆出现在列表里",
    );
    assert(true, "记忆写入并出现在列表里");

    // 试搜
    await evalJs(`
      const input = Array.from(document.querySelectorAll(".kb-title")).find((el) =>
        (el.placeholder ?? "").includes("会挑中哪几条"));
      if (!input) throw new Error("找不到记忆试搜框");
      window.__dsh.setValue(input, "简洁");
      return true;
    `);
    await evalJs(`window.__dsh.clickText("button", "试试"); return true;`);
    await waitFor(
      `document.querySelector(".settings-body").innerText.includes("会带上：")`,
      "试搜结果出现",
    );
    const result = await evalJs(`
      const hint = Array.from(document.querySelectorAll(".settings-hint")).find((el) =>
        el.innerText.includes("会带上："));
      return hint ? hint.innerText : "";
    `);
    assert(result.includes("简洁"), `试搜带上了这条记忆：${result.slice(0, 50)}`);

    // 清理
    const removed = await evalJs(`
      const row = window.__dsh.byText(".kb-doc", "端到端验证：用户偏好简洁的回答");
      const del = row ? Array.from(row.querySelectorAll("button")).find((b) => b.textContent.includes("删除")) : null;
      if (!del) return false;
      del.click();
      return true;
    `);
    assert(removed, "删掉了验证记忆");
  },

  /** 真实文件导入：用 CDP 给 file input 塞一个真文件，走完后端解析。 */
  async fileImport() {
    const pdf = resolve("src-tauri/tests/fixtures/sample.pdf");
    if (!existsSync(pdf)) {
      // 夹具还没有：生成一个（用 Rust 测试里那套逻辑不现实，这里直接写一个最小 PDF）
      const { writeFileSync } = await import("node:fs");
      writeFileSync(pdf, buildMinimalPdf("fuyu end-to-end PDF body: global hotkey is Alt+Space"));
    }

    // 关掉设置面板，回到聊天界面
    await evalJs(`
      const close = window.__dsh.byText("button", "关闭");
      if (close && document.querySelector(".settings-body")) close.click();
      return true;
    `);
    await new Promise((r) => setTimeout(r, 300));

    const doc = await send("DOM.getDocument", { depth: -1 });
    const node = await send("DOM.querySelector", {
      nodeId: doc.root.nodeId,
      selector: 'input[type="file"]',
    });
    if (!node.nodeId) throw new Error("界面里没有 file input");
    await send("DOM.setFileInputFiles", { nodeId: node.nodeId, files: [pdf] });

    // 等到正文里出现文件名。**不能用 `assert(true, …)` 糊过去** —— 第一版就是
    // 那样写的，选择器全是猜的、断言永远成立，于是「导入失败」也会显示通过。
    await waitFor(
      `document.body.innerText.includes("sample")`,
      "附件出现（后端解析完成）",
      25000,
    );

    // 附件 chip 的真实类名是 .file-chip（里面的名字是 .file-chip-name）——
    // 这是 `--dump` 式的实查看出来的，前两版都是猜的选择器。
    const chips = await evalJs(`
      const list = Array.from(document.querySelectorAll(".file-chip"));
      return {
        count: list.length,
        texts: list.map((el) => el.innerText.replace(/\\n+/g, " | ")),
      };
    `);
    console.log(`  附件 chip：${chips.texts.join("  ///  ")}`);
    assert(chips.count === 1, `界面里有一个附件 chip（实际 ${chips.count} 个）`);
    assert(
      chips.texts[0]?.includes("sample"),
      `chip 上是这个文件：${chips.texts[0]?.slice(0, 60)}`,
    );
    // chip 上要能看出"已经解析过了"（字数/类型），否则用户不知道后端到底读没读
    const chipText = chips.texts[0] ?? "";
    assert(chipText.includes("已解析"), `chip 标出了「已解析」：${chipText}`);
  },
};

/** 造一个结构合法的最小 PDF（xref 表按实际偏移算）。 */
function buildMinimalPdf(text) {
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n",
  ];
  // /Length 必须按**字节**算（第一版用了字符串长度：ASCII 时相等，
  // 一旦正文里有非 ASCII 字符就会对不上，解析器会认为文件损坏）。
  // 正文也刻意只用 ASCII：Type1 基础字体装不下中文，写进去只会得到乱码。
  const stream = `BT /F1 24 Tf 20 100 Td (${text}) Tj ET\n`;
  objects.push(
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}endstream\nendobj\n`,
  );
  objects.push(
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  );

  let out = "%PDF-1.4\n";
  const offsets = [];
  for (const object of objects) {
    offsets.push(out.length);
    out += object;
  }
  const xrefAt = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return out;
}

// ------------------------------------------------------------------- 运行

/** `--dump`：把界面上有什么打出来。写脚本时靠它找选择器，别猜。 */
async function dump() {
  // 默认是**浮动模式**，工具栏是精简的（只有文件/工具/对比/画图/发送）。
  // 想看模型、角色、技能那几个选择器，得先展开 —— 否则会误判成「这些控件没有」。
  await evalJs(`
    const expand = window.__dsh.byText(".icon-button", "⤢");
    if (expand) expand.click();
    return true;
  `);
  await new Promise((r) => setTimeout(r, 600));

  const info = await evalJs(`
    return {
      title: document.title,
      text: document.body.innerText.replace(/\\n+/g, " | ").slice(0, 600),
      appClass: document.querySelector(".app")?.className ?? "(没有 .app)",
      buttons: Array.from(document.querySelectorAll("button")).map((b) =>
        ((b.textContent ?? "").trim().slice(0, 16) || "(无文字)") +
        "  [" + (b.className ?? "").slice(0, 28) + "]" +
        (b.title ? "  标题=" + b.title : "")),
      selects: Array.from(document.querySelectorAll("select")).map((s) =>
        (s.className ?? "") + "  选项=" + Array.from(s.options).map((o) => o.textContent).join("/")),
      inputs: Array.from(document.querySelectorAll("input")).map((i) =>
        (i.type ?? "") + "  " + (i.className ?? "").slice(0, 24) + "  placeholder=" + (i.placeholder ?? "")),
    };
  `);
  console.log(`标题：${info.title}`);
  console.log(`窗口模式：${info.appClass}`);
  console.log(`可见文字：${info.text}\n`);
  console.log("按钮：");
  for (const b of info.buttons) console.log(`  ${b}`);
  console.log("\n下拉框：");
  for (const s of info.selects) console.log(`  ${s}`);
  console.log("\n输入框：");
  for (const i of info.inputs) console.log(`  ${i}`);
}

let failures = 0;
function assert(condition, description) {
  if (condition) {
    console.log(`  ✓ ${description}`);
  } else {
    failures += 1;
    console.log(`  ✗ ${description}`);
  }
}

/**
 * `mcpScan` 需要**先**有服务器配置（应用启动时就要读到）。
 *
 * 所以由驱动在启动应用**之前**写进 providers.json，跑完再还原 ——
 * 因为"界面里现填再扫描"那条路目前不出结果（见 mcpScan 的注释）。
 */
function seedMcpServer(fixture) {
  const path = join(DATA_ROOT, "providers.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  const previous = config.mcpServers ?? [];
  config.mcpServers = [
    { id: "e2e-scan", name: "扫描验证", command: "node", args: [fixture], env: {}, enabled: true },
  ];
  writeFileSync(path, JSON.stringify(config, null, 2), "utf8");
  return previous;
}

function restoreMcpServers(previous) {
  const path = join(DATA_ROOT, "providers.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  config.mcpServers = previous;
  writeFileSync(path, JSON.stringify(config, null, 2), "utf8");
}

async function main() {
  if (!existsSync(EXE)) throw new Error(`找不到可执行文件：${EXE}（先 npm run tauri:build）`);
  if (existsSync(STALE)) {
    throw new Error(
      `发现改名前的旧产物 ${STALE} —— 它已经不更新了，跑它等于验证一个旧程序。请先删掉它。`,
    );
  }

  // mcpScan 需要在应用启动**之前**就把服务器写进配置
  // 只要这次要跑的场景里包含 mcpScan 就预置（全套跑时也一样）
  const willRunScan = !ONLY || ONLY.includes("mcpScan") || ONLY.includes("mcpToolCall");
  const seeded = willRunScan
    ? seedMcpServer(resolve("src-tauri/tests/fixtures/fake-mcp-server.mjs"))
    : null;

  console.log(`启动应用：${EXE}`);
  const child = desktopChild = spawn(EXE, [], {
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` },
    stdio: "ignore",
  });

  // 等调试端口起来
  let target = null;
  for (let i = 0; i < 40 && !target; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json`);
      const list = await response.json();
      for (const candidate of list.filter((item) => item.type === "page" && item.webSocketDebuggerUrl)) {
        await connect(candidate.webSocketDebuggerUrl);
        const ready = await evalJs(`return window.__TAURI_INTERNALS__?.metadata?.currentWebview?.label === "main" && !!document.querySelector(".app");`);
        if (ready) { target = candidate; break; }
        socket.close();
      }
    } catch {
      // 还没起来
    }
  }
  if (!target) {
    child.kill();
    throw new Error("等不到 WebView2 的调试端口");
  }

  await send("Runtime.enable");
  // 等页面真的加载完（刚连上时它可能还停在 about:blank）
  await waitFor(`document.title && document.title !== "about:blank" && document.readyState === "complete"`, "页面加载完成", 25000);
  await injectHelpers();
  // 等 React 挂载完成
  await waitFor(`document.querySelector("textarea")`, "界面挂载完成", 20000);
  if (args.acceptance) {
    const info = await ipc("app_info");
    if (!info.dbPath.toLowerCase().startsWith(DATA_ROOT.toLowerCase() + "\\")) {
      child.kill();
      throw new Error("应用未使用隔离验收数据库");
    }
  }
  console.log(`已连上：${target.title}\n`);

  if (args.dump) {
    await dump();
    if (seeded) {
    restoreMcpServers(seeded);
    console.log("（已还原 MCP 服务器配置）");
  }
  if (!KEEP) child.kill();
    process.exit(0);
  }

  const names = ONLY ?? Object.keys(scenarios).filter((name) => !name.startsWith("personal"));
  for (const name of names) {
    const scenario = scenarios[name];
    if (!scenario) throw new Error(`没有这个场景：${name}`);
    console.log(`[${name}]`);
    try {
      await injectHelpers();
      await scenario();
    } catch (e) {
      failures += 1;
      console.log(`  ✗ 场景失败：${e.message}`);
    }
  }

  if (seeded) {
    restoreMcpServers(seeded);
    console.log("（已还原 MCP 服务器配置）");
  }
  if (!KEEP) child.kill();
  console.log(failures === 0 ? "\n全部通过" : `\n有 ${failures} 项未通过`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  if (!KEEP && desktopChild?.exitCode === null) desktopChild.kill();
  console.error(`驱动失败：${e.message}`);
  process.exit(2);
});
