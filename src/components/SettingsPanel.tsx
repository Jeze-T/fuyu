import { useWindowDrag } from "../lib/window-drag";
import { useEffect, useRef, useState } from "react";
import { describeError } from "../lib/errors";

import {
  clampFontSize,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  MIN_WINDOW_OPACITY,
  opacityFromPercent,
  opacityToPercent,
} from "../lib/appearance";
import { sortModels } from "../lib/models";
import { formatDiagnostics, hasProblems } from "../lib/diagnostics";
import {
  describeDocument,
  describeHit,
  describeMemory,
  describeMemoryStats,
  describeStats,
  kbFileKind,
  previewText,
  titleFromFileName,
} from "../lib/kb";
import { toolLabel } from "../lib/tools";
import {
  barWidth,
  formatCost,
  formatTokens,
  maxDayTokens,
  shortDay,
  totalTokens,
} from "../lib/usage";
import { api } from "../services/api";
import { useChat } from "../stores/chat";
import { applyAppearance, previewAppearance, useConfig } from "../stores/config";
import { useProviders } from "../stores/providers";
import {
  blankMcpServer,
  describeMcpStatus,
  formatArgs,
  mergeServerEdit,
  parseArgs,
  validateMcpServer,
} from "../lib/mcp";
import { describeAsset, describeUpdate, updateStatus } from "../lib/update";
import { useUi } from "../stores/ui";
import type {
  Diagnostics,
  KbDocument,
  KbHit,
  KbStats,
  McpServerConfig,
  McpServerStatus,
  Memory,
  MemoryStats,
  ProviderView,
  UpdateCheck,
  UsageReport,
} from "../types";
import { CopyButton } from "./CopyButton";
import { DebouncedTextarea, NumberField, RangeField, TemperatureField } from "./SettingsFields";
import { RoleEditor, SkillEditor } from "./SettingsPresets";

type Tab = "models" | "appearance" | "general" | "kb" | "data" | "about";

const TABS: { id: Tab; label: string }[] = [
  { id: "models", label: "模型" },
  { id: "appearance", label: "对话" },
  { id: "general", label: "通用" },
  { id: "kb", label: "知识库" },
  { id: "data", label: "数据" },
  { id: "about", label: "关于" },
];

export function SettingsPanel() {
  const onDragStart = useWindowDrag();
  const [tab, setTab] = useState<Tab>("models");
  const close = useUi((s) => s.closeSettings);

  return (
    <div className="settings-backdrop" onClick={close}>
      <div className="settings-panel" onClick={(e) => e.stopPropagation()}>
        <div className="settings-head" onMouseDown={onDragStart}>
          <div className="settings-tabs">
            {TABS.map((t) => (
              <button
                key={t.id}
                className={t.id === tab ? "active" : ""}
                onClick={() => setTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
          <button className="icon-button" onClick={close}>
            ✕
          </button>
        </div>

        <div className="settings-body">
          {tab === "models" ? <ModelsTab /> : null}
          {tab === "appearance" ? <AppearanceTab /> : null}
          {tab === "general" ? <GeneralTab /> : null}
          {tab === "kb" ? <KnowledgeTab /> : null}
          {tab === "data" ? <DataTab /> : null}
          {tab === "about" ? <AboutTab /> : null}
        </div>
      </div>
    </div>
  );
}

/**
 * 文生图的配置：用哪个服务商、哪个模型、多大尺寸。
 *
 * **模型名是手填的**，不从服务商的模型列表里选：能聊天的模型列表里通常没有
 * 画图模型（`gpt-4o` 不是 `gpt-image-1`），把它混进去只会让用户以为
 * 「列表里有就能画」。所以这里是一行明确的文字输入。
 */
function ImageModelField({ providers }: { providers: ProviderView[] }) {
  const config = useConfig((s) => s.config);
  const patch = useConfig((s) => s.patch);
  if (!config) return null;

  return (
    <div className="field">
      <span>文生图 —— 输入框旁的「画图」按钮用它</span>
      <div className="danger-row">
        <select
          className="role-picker"
          value={config.imageProviderId}
          onChange={(e) => void patch({ imageProviderId: e.target.value })}
        >
          <option value="">跟随默认服务商</option>
          {providers.map((provider) => (
            <option key={provider.id} value={provider.id}>
              {provider.name}
            </option>
          ))}
        </select>
        <input
          className="kb-title"
          placeholder="画图模型名，例如 gpt-image-1 / dall-e-3 / cogview-3"
          value={config.imageModel}
          onChange={(e) => void patch({ imageModel: e.target.value })}
        />
        <input
          className="kb-title"
          style={{ maxWidth: 110 }}
          placeholder="1024x1024"
          title="尺寸，写成「宽x高」"
          value={config.imageSize}
          onChange={(e) => void patch({ imageSize: e.target.value })}
        />
      </div>
      <div className="settings-hint">
        用的接口是 OpenAI 兼容的 <code>POST /images/generations</code>
        （智谱、通义、SiliconFlow 等多数服务商都实现了它）。Base URL 与 API Key
        沿用上面那份配置，不需要另填一套。
      </div>
    </div>
  );
}

function ModelsTab() {
  const state = useProviders((s) => s.state);
  const store = useProviders();
  const [keyDraft, setKeyDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<Record<string, string>>({});

  const note = (id: string, text: string) =>
    setMessage((m) => ({ ...m, [id]: text }));

  if (!state) return <div className="settings-hint">载入中…</div>;

  return (
    <div className="settings-section">
      <p className="settings-note">
        API Key 保存在 Windows 凭据管理器里，<b>不写入配置文件</b>，也不会回传给界面 ——
        这里只显示「是否已配置」。
      </p>

      <ImageModelField providers={state.providers} />

      {state.providers.map((provider) => (
        <div className="provider-card" key={provider.id}>
          <div className="provider-head">
            <span className="provider-name">{provider.name}</span>
            <span className={`key-badge ${provider.hasKey ? "ok" : "missing"}`}>
              {provider.hasKey ? "已配置 Key" : "未配置 Key"}
            </span>
            {/* 预设不允许删（后端也会拒），所以按钮只给自定义服务商。
                以前这个入口完全没有：`delete_provider` 和 `useProviders.remove`
                都写好了，却没有任何组件调用它们。 */}
            {provider.isPreset ? null : (
              <button
                className="provider-delete"
                title="删除这个服务商（连同它的 API Key）"
                disabled={busy === provider.id}
                onClick={async () => {
                  if (
                    !window.confirm(
                      `删除服务商「${provider.name}」？它的 API Key 也会一并从凭据管理器里清除。`,
                    )
                  ) {
                    return;
                  }
                  setBusy(provider.id);
                  try {
                    await store.remove(provider.id);
                  } catch (e) {
                    note(provider.id, `删除失败：${String(e)}`);
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                删除
              </button>
            )}
          </div>

          <input
            className="text-input"
            value={keyDraft[provider.id] ?? ""}
            placeholder={provider.hasKey ? "已保存，留空则不改动" : "粘贴 API Key"}
            type="password"
            onChange={(e) =>
              setKeyDraft((d) => ({ ...d, [provider.id]: e.target.value }))
            }
          />

          <BaseUrlEditor providerId={provider.id} initial={provider.baseUrl} />

          <div className="provider-actions">
            <button
              disabled={busy === provider.id}
              onClick={async () => {
                const value = (keyDraft[provider.id] ?? "").trim();
                if (!value) {
                  note(provider.id, "请先填入 Key");
                  return;
                }
                setBusy(provider.id);
                try {
                  await store.setApiKey(provider.id, value);
                  setKeyDraft((d) => ({ ...d, [provider.id]: "" }));
                  note(provider.id, "已保存到系统凭据管理器");
                } catch (e) {
                  note(provider.id, String(e));
                } finally {
                  setBusy(null);
                }
              }}
            >
              保存 Key
            </button>

            <button
              disabled={busy === provider.id}
              onClick={async () => {
                setBusy(provider.id);
                note(provider.id, "拉取中…");
                try {
                  const keys = await store.fetchModels(provider.id);
                  if (keys.length === 0) {
                    note(provider.id, "该服务商没有返回模型列表");
                  } else {
                    await store.addModels(provider.id, keys);
                    note(provider.id, `已加入 ${keys.length} 个模型`);
                  }
                } catch (e) {
                  note(
                    provider.id,
                    `拉取失败（很多厂商不实现 /models，可手动添加）：${String(e)}`,
                  );
                } finally {
                  setBusy(null);
                }
              }}
            >
              拉取模型列表
            </button>

            <button
              disabled={busy === provider.id}
              onClick={async () => {
                const model = provider.models[0]?.key;
                if (!model) {
                  note(provider.id, "先添加一个模型");
                  return;
                }
                setBusy(provider.id);
                note(provider.id, "测试中…");
                try {
                  note(provider.id, await api.testProvider(provider.id, model));
                } catch (e) {
                  note(provider.id, `测试失败：${String(e)}`);
                } finally {
                  setBusy(null);
                }
              }}
            >
              测试连接
            </button>
          </div>

          <AddModelRow providerId={provider.id} />

          <div className="model-tags">
            {provider.models.length === 0 ? (
              <span className="settings-hint">还没有模型</span>
            ) : null}
            {sortModels(provider.models).map((model) => (
              <span
                key={model.key}
                className={`model-tag ${
                  state.defaultProviderId === provider.id &&
                  state.defaultModelKey === model.key
                    ? "active"
                    : ""
                }`}
              >
                <button
                  className={`model-tag-star${model.favorite ? " on" : ""}`}
                  title={
                    model.favorite
                      ? "取消收藏"
                      : "收藏（在输入框上方的下拉里排到前面）"
                  }
                  aria-pressed={model.favorite}
                  onClick={() =>
                    void store.setFavorite(
                      provider.id,
                      model.key,
                      !model.favorite,
                    )
                  }
                >
                  {model.favorite ? "★" : "☆"}
                </button>
                <button
                  className="model-tag-main"
                  title="设为默认"
                  onClick={() => void store.setDefault(provider.id, model.key)}
                >
                  {model.key}
                </button>
                <button
                  className="model-tag-remove"
                  title="移除"
                  onClick={() => void store.removeModel(provider.id, model.key)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>

          {message[provider.id] ? (
            <div className="provider-message">{message[provider.id]}</div>
          ) : null}
        </div>
      ))}

      <AddProviderForm />
    </div>
  );
}

/**
 * 添加一个自定义服务商。
 *
 * 在这之前，用户只能用内置的 9 个预设：`upsert_provider` 早就支持「带一个
 * 新 id 调进来就是新建」，但界面上没有任何入口 —— 想接一个自建 / 中转
 * 服务（New API、One API、公司内网网关之类）就完全没办法。
 */
function AddProviderForm() {
  const upsert = useProviders((s) => s.upsert);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    const trimmedName = name.trim();
    const trimmedUrl = baseUrl.trim();
    if (!trimmedName || !trimmedUrl) {
      setMessage("名称和 Base URL 都要填");
      return;
    }

    setSaving(true);
    setMessage("");
    try {
      await upsert({
        // id 只用于内部索引和凭据存储的键，不需要可读；
        // 加随机后缀是为了避免同一毫秒内连点两次撞成同一个 id。
        id: `custom-${Date.now().toString(36)}-${Math.random()
          .toString(36)
          .slice(2, 6)}`,
        name: trimmedName,
        baseUrl: trimmedUrl,
        models: model.trim() ? [{ key: model.trim(), favorite: false }] : [],
        isPreset: false,
      });
      setName("");
      setBaseUrl("");
      setModel("");
      setMessage("已添加。别忘了给它填一个 API Key。");
    } catch (e) {
      setMessage(`添加失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  if (!open) {
    return (
      <button className="ghost-button" onClick={() => setOpen(true)}>
        + 添加自定义服务商
      </button>
    );
  }

  return (
    <div className="provider-card">
      <div className="provider-head">
        <span className="provider-name">添加自定义服务商</span>
      </div>

      <input
        className="text-input"
        value={name}
        placeholder="名称，例如 公司网关"
        onChange={(e) => setName(e.target.value)}
      />
      <input
        className="text-input"
        value={baseUrl}
        placeholder="Base URL，例如 https://gateway.example.com/v1"
        onChange={(e) => setBaseUrl(e.target.value)}
      />
      <input
        className="text-input"
        value={model}
        placeholder="模型名（可留空，之后再添加）"
        onChange={(e) => setModel(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void submit();
        }}
      />

      <div className="provider-actions">
        <button disabled={saving} onClick={() => void submit()}>
          {saving ? "添加中…" : "添加"}
        </button>
        <button
          className="ghost-button"
          onClick={() => {
            setOpen(false);
            setMessage("");
          }}
        >
          取消
        </button>
      </div>

      {message ? <div className="provider-message">{message}</div> : null}
    </div>
  );
}

function BaseUrlEditor({
  providerId,
  initial,
}: {
  providerId: string;
  initial: string;
}) {
  const upsert = useProviders((s) => s.upsert);
  const state = useProviders((s) => s.state);
  const [value, setValue] = useState(initial);
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => setValue(initial), [initial]);

  const provider = state?.providers.find((p) => p.id === providerId);

  const save = async () => {
    if (!provider || saving) return;
    setSaving(true);
    setMessage("");
    try {
      await upsert({
        id: provider.id,
        name: provider.name,
        baseUrl: value.trim(),
        models: [],
        isPreset: provider.isPreset,
      });
      setMessage("已保存");
    } catch (e) {
      // 以前这里是 `void upsert(...)`：后端拒绝（比如忘了写 http://）
      // 时什么都不显示 —— 输入框留着错的内容、配置也没变，
      // 看起来就是「这个按钮坏了」。
      setMessage(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="base-url-row">
        <input
          className="text-input"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void save();
          }}
          placeholder="Base URL，例如 https://api.deepseek.com/v1"
        />
        <button onClick={() => void save()} disabled={saving}>
          {saving ? "保存中…" : "保存"}
        </button>
      </div>
      {message ? <div className="provider-message">{message}</div> : null}
    </>
  );
}

function AddModelRow({ providerId }: { providerId: string }) {
  const addModels = useProviders((s) => s.addModels);
  const [value, setValue] = useState("");

  return (
    <div className="base-url-row">
      <input
        className="text-input"
        value={value}
        placeholder="手动添加模型名，例如 deepseek-chat"
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && value.trim()) {
            void addModels(providerId, [value.trim()]);
            setValue("");
          }
        }}
      />
      <button
        onClick={() => {
          if (!value.trim()) return;
          void addModels(providerId, [value.trim()]);
          setValue("");
        }}
      >
        添加
      </button>
    </div>
  );
}

function AppearanceTab() {
  const config = useConfig((s) => s.config);
  const patch = useConfig((s) => s.patch);
  if (!config) return <div className="settings-hint">载入中…</div>;

  /**
   * 外观类设置提交失败时，把 CSS 变量退回**配置里的值**。
   *
   * 不退回的话界面会停在一个「看起来生效了、其实没保存」的状态 ——
   * 下次启动又变回去，用户会认为设置不生效。
   */
  const commit = (next: Parameters<typeof patch>[0]) => {
    void patch(next).catch(() => {
      const current = useConfig.getState().config;
      if (current) applyAppearance(current);
    });
  };

  return (
    <div className="settings-section">
      <label className="field">
        <span>主题</span>
        <select
          value={config.theme}
          onChange={(e) =>
            void patch({ theme: e.target.value as "system" | "light" | "dark" })
          }
        >
          <option value="system">跟随系统</option>
          <option value="light">浅色</option>
          <option value="dark">深色</option>
        </select>
      </label>

      <label className="field">
        <span>
          窗口不透明度（{opacityToPercent(config.windowOpacity)}%）——
          只影响背景，文字始终清晰
        </span>
        <RangeField
          value={opacityToPercent(config.windowOpacity)}
          min={Math.round(MIN_WINDOW_OPACITY * 100)}
          max={100}
          step={1}
          onPreview={(percent) =>
            previewAppearance({ windowOpacity: opacityFromPercent(percent) })
          }
          onCommit={(percent) =>
            commit({ windowOpacity: opacityFromPercent(percent) })
          }
        />
      </label>

      <label className="field">
        <span>
          正文字号（{clampFontSize(config.messageFontSize)}px）——
          影响聊天内容与输入框
        </span>
        <RangeField
          value={clampFontSize(config.messageFontSize)}
          min={MIN_FONT_SIZE}
          max={MAX_FONT_SIZE}
          step={0.5}
          onPreview={(px) => previewAppearance({ messageFontSize: px })}
          onCommit={(px) => commit({ messageFontSize: px })}
        />
      </label>

      <label className="field">
        <span>系统提示词</span>
        <DebouncedTextarea
          value={config.systemPrompt}
          rows={4}
          onCommit={(next) => void patch({ systemPrompt: next })}
        />
      </label>

      <RoleEditor />

      <SkillEditor />

      <label className="field">
        <span>temperature（{config.temperature.toFixed(1)}）—— 越高回答越发散</span>
        <TemperatureField
          value={config.temperature}
          onCommit={(next) => void patch({ temperature: next })}
        />
      </label>

      <label className="field">
        <span>max_tokens（0 表示不限制）</span>
        <NumberField
          value={config.maxTokens ?? 0}
          min={0}
          max={1_000_000}
          step={256}
          onCommit={(next) => void patch({ maxTokens: next })}
        />
      </label>

      <label className="field">
        <span>
          上下文预算（token）—— 超出时从最旧的消息开始省略，并在回答上标注
        </span>
        <NumberField
          value={config.contextBudgetTokens}
          min={1_000}
          max={1_000_000}
          step={1_000}
          onCommit={(next) => void patch({ contextBudgetTokens: next })}
        />
      </label>
    </div>
  );
}

function GeneralTab() {
  const config = useConfig((s) => s.config);
  const patch = useConfig((s) => s.patch);
  const setShortcut = useConfig((s) => s.setShortcut);
  const setQuickActionShortcut = useConfig((s) => s.setQuickActionShortcut);
  const [shortcut, setShortcutDraft] = useState("");
  const [quickShortcut, setQuickShortcutDraft] = useState("");
  const [searchEndpoint, setSearchDraft] = useState("");
  const [notice, setNotice] = useState("");

  // 只在**对应的那个字段**变了时才重置草稿。
  //
  // 以前依赖的是整个 `config` 对象，而每次 `patch` 都会换一个新对象
  // （`set({ config })`）—— 于是「粘好 SearXNG 地址还没点应用、顺手勾一下
  // 记住窗口位置」就会把刚粘的地址冲回空值。
  useEffect(() => {
    if (!config) return;
    setShortcutDraft(config.shortcut);
  }, [config?.shortcut]);

  useEffect(() => {
    if (!config) return;
    setQuickShortcutDraft(config.quickActionShortcut);
  }, [config?.quickActionShortcut]);

  useEffect(() => {
    if (!config) return;
    setSearchDraft(config.webSearchEndpoint ?? "");
  }, [config?.webSearchEndpoint]);

  if (!config) return <div className="settings-hint">载入中…</div>;

  const grantedTools = config.alwaysAllowedTools ?? [];

  /** `name` 传 `null` 表示撤销全部。 */
  const revokeTool = async (name: string | null) => {
    const next = name === null ? [] : grantedTools.filter((t) => t !== name);
    try {
      await patch({ alwaysAllowedTools: next });
      setNotice(
        name === null ? "已撤销全部永久授权" : `已撤销「${toolLabel(name)}」的永久授权`,
      );
    } catch (e) {
      setNotice(`撤销失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <div className="settings-section">
      <label className="field">
        <span>唤出快捷键</span>
        <div className="base-url-row">
          <input
            className="text-input"
            value={shortcut}
            onChange={(e) => setShortcutDraft(e.target.value)}
          />
          <button
            onClick={async () => {
              try {
                await setShortcut(shortcut.trim());
                setNotice("已生效");
              } catch (e) {
                setNotice(String(e));
              }
            }}
          >
            应用
          </button>
        </div>
      </label>
      {notice ? <div className="provider-message">{notice}</div> : null}

      <label className="field">
        <span>划词快捷键（默认 Alt+Q，被占用时可在这里改）</span>
        <div className="base-url-row">
          <input
            className="text-input"
            value={quickShortcut}
            onChange={(e) => setQuickShortcutDraft(e.target.value)}
          />
          <button
            onClick={async () => {
              try {
                await setQuickActionShortcut(quickShortcut.trim());
                setNotice("划词快捷键已生效");
              } catch (e) {
                setNotice(String(e));
              }
            }}
          >
            应用
          </button>
        </div>
      </label>

      <AutostartField />

      <label className="field checkbox">
        <input
          type="checkbox"
          checked={config.autoSelectionEnabled}
          onChange={(e) => void patch({ autoSelectionEnabled: e.target.checked }).catch((error) => setNotice(describeError(error)))}
        />
        <span>鼠标划词后显示快捷操作</span>
      </label>

      <label className="field">
        <span>同时生成的任务数</span>
        <input
          key={config.maxConcurrentGenerations}
          className="text-input"
          type="number"
          min={1}
          step={1}
          defaultValue={config.maxConcurrentGenerations}
          onBlur={(e) => {
            const input = e.currentTarget;
            const amount = input.valueAsNumber;
            if (!Number.isSafeInteger(amount) || amount < 1) {
              input.value = String(config.maxConcurrentGenerations);
              setNotice("并发生成额度必须是正整数");
            } else if (amount !== config.maxConcurrentGenerations) {
              void patch({ maxConcurrentGenerations: amount }).catch((error) => {
                input.value = String(config.maxConcurrentGenerations);
                setNotice(describeError(error));
              });
            }
          }}
        />
      </label>

      <McpSection />

      <label className="field checkbox">
        <input
          type="checkbox"
          checked={config.hideOnBlur}
          onChange={(e) => void patch({ hideOnBlur: e.target.checked })}
        />
        <span>未置顶时，失去焦点自动隐藏</span>
      </label>

      <label className="field checkbox">
        <input
          type="checkbox"
          checked={config.rememberWindowPosition}
          onChange={(e) => void patch({ rememberWindowPosition: e.target.checked })}
        />
        <span>记住窗口位置</span>
      </label>

      <label className="field checkbox">
        <input
          type="checkbox"
          checked={config.quickActionEnabled}
          onChange={async (e) => {
            // 先落盘再重新注册：`reapply_shortcuts` 是按配置注册的，
            // 反过来调用会把新的开关状态漏掉。
            await patch({ quickActionEnabled: e.target.checked });
            await api.reapplyShortcuts();
          }}
        />
        <span>启用划词助手（在其他程序里选中文字后按 Alt+Q 取词）</span>
      </label>

      <label className="field">
        <span>
          联网搜索端点（SearXNG，需开启 format=json；留空 = 关闭联网搜索）
        </span>
        <div className="base-url-row">
          <input
            className="text-input"
            placeholder="https://searx.example"
            value={searchEndpoint}
            onChange={(e) => setSearchDraft(e.target.value)}
          />
          <button
            onClick={async () => {
              try {
                await patch({ webSearchEndpoint: searchEndpoint.trim() });
                setNotice(
                  searchEndpoint.trim()
                    ? "已保存，联网搜索工具会在下次提问时可用"
                    : "已关闭联网搜索",
                );
              } catch (e) {
                setNotice(String(e));
              }
            }}
          >
            应用
          </button>
        </div>
      </label>

      <label className="field">
        <span>HTTP 代理（留空表示不使用）</span>
        <input
          className="text-input"
          value={config.proxyUrl ?? ""}
          placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:1080"
          onChange={(e) => void patch({ proxyUrl: e.target.value })}
        />
      </label>

      <label className="field checkbox">
        <input
          type="checkbox"
          checked={config.useSystemProxy}
          onChange={(e) => void patch({ useSystemProxy: e.target.checked })}
        />
        <span>
          使用系统代理
          <em className="field-hint">
            读取系统与环境变量（`HTTP_PROXY` / `HTTPS_PROXY`）里的代理设置；
            上面填了地址时以填的为准
          </em>
        </span>
      </label>

      {/* 「永久允许」的工具只能在这里撤销。
          授权是在审批卡上给出的（写进 providers.json），但之前**没有任何界面**
          能查看或收回它 —— 撤销的唯一办法是手工编辑配置文件。 */}
      <div className="field">
        <span>
          已永久允许的工具
          <em className="field-hint">
            这些工具以后不会再弹审批卡；数据外发型工具本来就不允许永久放行
          </em>
        </span>
        {grantedTools.length === 0 ? (
          <div className="settings-hint">还没有永久允许过任何工具</div>
        ) : (
          <div className="granted-tools">
            {grantedTools.map((name) => (
              <button
                key={name}
                className="granted-chip"
                title="撤销「永久允许」"
                onClick={() => void revokeTool(name)}
              >
                {toolLabel(name)} ×
              </button>
            ))}
            <button
              className="ghost-button"
              onClick={() => void revokeTool(null)}
            >
              全部撤销
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** 把字节数写成人能读的形式。 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(2)} MB`;
}

/**
 * 数据页：备份（导出 / 导入）与危险操作。
 *
 * 导出写成文件、导入选文件，都**不引入额外插件**：
 * - 导入用 `<input type=file>`（WebView 原生支持，能可靠拿到文件内容）；
 * - 导出由后端写到 `<应用数据目录>/exports/`，把完整路径显示出来并允许一键复制。
 *
 * 为什么不做「另存为」对话框：那需要 `tauri-plugin-dialog` 与相应的权限声明。
 * 先把「备份真的能存下来」做扎实，对话框是下一步。
 */
/**
 * 用量与费用估算。
 *
 * 两条「宁可说不知道」的规则，都体现在界面上：
 * - 价格表里认不出来的模型**不猜价**，而是列出来并标明「未计入」——
 *   悄悄按 0 算会给出一个看起来很确定的错数字，那比不给数字更糟；
 * - 费用一律标注「估算，仅供参考」：价格表是内置的、会过时。
 */
function UsagePanel() {
  const [report, setReport] = useState<UsageReport | null>(null);
  const [days, setDays] = useState(14);
  const pushNotice = useUi((s) => s.pushNotice);

  useEffect(() => {
    void api
      .usageReport(days)
      .then(setReport)
      .catch((e) => pushNotice(`读取用量失败：${describeError(e)}`));
  }, [days, pushNotice]);

  const max = report ? maxDayTokens(report.days) : 0;

  return (
    <div className="field">
      <span>用量与费用</span>
      <div className="danger-row">
        <select
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
          className="usage-range"
        >
          <option value={7}>最近 7 天</option>
          <option value={14}>最近 14 天</option>
          <option value={30}>最近 30 天</option>
          <option value={90}>最近 90 天</option>
        </select>
      </div>

      {report ? (
        report.days.length === 0 ? (
          <div className="settings-hint">
            这段时间还没有用量（只有真正报过 token 的回答才计入）。
          </div>
        ) : (
          <>
            <div className="settings-hint">
              合计 {formatTokens(report.totalInputTokens + report.totalOutputTokens)} token
              （输入 {formatTokens(report.totalInputTokens)} / 输出{" "}
              {formatTokens(report.totalOutputTokens)}），{report.totalMessages} 次回答
              {report.totalMessages > 0 ? "。" : "。"}
              估算花费 <b>{formatCost(report.estimatedCost)}</b>
              {report.unpricedModels.length > 0 ? "（不含下面未计价的模型）" : ""}
              。
            </div>

            <div className="usage-bars">
              {report.days.map((d) => (
                <div className="usage-bar-row" key={d.day} title={
                  `${d.day}\n输入 ${formatTokens(d.inputTokens)} / 输出 ${formatTokens(d.outputTokens)}\n` +
                  `${d.hasUnpriced ? "含未计价模型，" : ""}估算 ${formatCost(d.cost)}`
                }>
                  <span className="usage-day">{shortDay(d.day)}</span>
                  <div className="usage-bar">
                    <div
                      className="usage-bar-in"
                      style={{ width: barWidth(totalTokens(d), max) }}
                    />
                  </div>
                  <span className="usage-num">{formatTokens(totalTokens(d))}</span>
                </div>
              ))}
            </div>

            <div className="settings-hint">
              按内置价格表估算，价格会变，**仅供参考**。
              {report.unpricedModels.length > 0
                ? `以下模型不在价格表里、未计入费用：${report.unpricedModels.join("、")}。`
                : ""}
            </div>
          </>
        )
      ) : (
        <div className="settings-hint">读取中…</div>
      )}
    </div>
  );
}

/** 把文件读成 data URL；失败返回 null（不抛，让调用方跳过这个文件）。 */
function readFileAsDataUrl(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

/**
 * 知识库页：导入 / 管理 / 试检索。
 *
 * 三条设计：
 * - **导入后立刻能试检索**：用户不知道 BM25 是什么，但「我搜一下看看有没有
 *   找对」是他能判断的。所以这里放一个检索框，而不是只让他相信索引建好了。
 * - **明确告诉模型能用到它**：导入完给一句「模型在回答时会自动检索」——
 *   否则用户不知道这东西导进去有什么用。
 * - 删除是不可撤销的（会连切片与倒排一起删），所以二次确认。
 */
function KnowledgeTab() {
  const pushNotice = useUi((s) => s.pushNotice);
  const [docs, setDocs] = useState<KbDocument[]>([]);
  const [stats, setStats] = useState<KbStats | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<KbHit[] | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteTitle, setPasteTitle] = useState("");
  const [pasteText, setPasteText] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);

  const refresh = async () => {
    try {
      const [list, overview] = await Promise.all([api.kbList(), api.kbStats()]);
      setDocs(list);
      setStats(overview);
    } catch (e) {
      pushNotice(`读取知识库失败：${describeError(e)}`);
    }
  };

  useEffect(() => {
    void refresh();
    // 只在首次打开时拉一次；增删之后自己再调 refresh
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const importFiles = async (picked: File[]) => {
    setBusy(true);
    for (const file of picked) {
      const kind = kbFileKind(file.name);
      if (kind === null) {
        pushNotice(`「${file.name}」不能收进知识库（支持 Office 文档与常见纯文本）`);
        continue;
      }
      try {
        if (kind === "office") {
          const dataUrl = await readFileAsDataUrl(file);
          if (dataUrl === null) {
            pushNotice(`「${file.name}」读取失败`);
            continue;
          }
          await api.kbAddDocument(file.name, dataUrl);
        } else {
          const text = await file.text();
          await api.kbAddText(titleFromFileName(file.name), file.name, text);
        }
      } catch (e) {
        pushNotice(`「${file.name}」导入失败：${describeError(e)}`);
      }
    }
    setBusy(false);
    await refresh();
  };

  return (
    <div className="settings-section">
      <div className="settings-hint">{describeStats(stats)}</div>

      <div className="field">
        <span>导入文档</span>
        <div className="danger-row">
          <button
            className="ghost-button"
            disabled={busy}
            onClick={() => fileInput.current?.click()}
          >
            {busy ? "处理中…" : "选择文件"}
          </button>
          <button className="ghost-button" onClick={() => setPasteOpen((v) => !v)}>
            {pasteOpen ? "取消粘贴" : "粘贴文本"}
          </button>
        </div>
        <input
          ref={fileInput}
          type="file"
          multiple
          style={{ display: "none" }}
          onChange={(e) => {
            const picked = Array.from(e.target.files ?? []);
            if (picked.length > 0) void importFiles(picked);
            // 清掉 value，否则再选同一个文件不触发 change
            e.target.value = "";
          }}
        />
        <div className="settings-hint">
          支持 Word / Excel / PPT 与 txt、md、代码、csv 等纯文本。
          导入后在聊天里打开<b>工具开关</b>，模型就能自己检索这些资料。
        </div>

        {pasteOpen ? (
          <>
            <input
              className="kb-title"
              placeholder="标题（用来在回答里标来源）"
              value={pasteTitle}
              onChange={(e) => setPasteTitle(e.target.value)}
            />
            <textarea
              className="kb-paste"
              rows={5}
              placeholder="把要收进知识库的文字粘到这里…"
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
            />
            <button
              className="ghost-button"
              disabled={busy || pasteText.trim().length === 0}
              onClick={async () => {
                setBusy(true);
                try {
                  await api.kbAddText(
                    pasteTitle.trim() || `粘贴的文本 ${new Date().toLocaleString()}`,
                    "",
                    pasteText,
                  );
                  setPasteText("");
                  setPasteTitle("");
                  setPasteOpen(false);
                  await refresh();
                } catch (e) {
                  pushNotice(`导入失败：${describeError(e)}`);
                } finally {
                  setBusy(false);
                }
              }}
            >
              收进知识库
            </button>
          </>
        ) : null}
      </div>

      <div className="field">
        <span>试搜一下（看看索引建得对不对）</span>
        <div className="danger-row">
          <input
            className="kb-title"
            placeholder="输入关键词，例如「全局热键」"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                void api
                  .kbSearch(query, 5)
                  .then(setHits)
                  .catch((err) => pushNotice(`检索失败：${describeError(err)}`));
              }
            }}
          />
          <button
            className="ghost-button"
            disabled={query.trim().length === 0}
            onClick={() =>
              void api
                .kbSearch(query, 5)
                .then(setHits)
                .catch((err) => pushNotice(`检索失败：${describeError(err)}`))
            }
          >
            检索
          </button>
        </div>
        {hits !== null ? (
          hits.length === 0 ? (
            <div className="settings-hint">没有命中。换个说法试试（检索是按词匹配的）。</div>
          ) : (
            <div className="kb-hits">
              {hits.map((hit) => (
                <div className="kb-hit" key={hit.chunkId}>
                  <div className="kb-hit-head">{describeHit(hit)}</div>
                  <div className="kb-hit-text">{previewText(hit.text)}</div>
                </div>
              ))}
            </div>
          )
        ) : null}
      </div>

      <div className="field">
        <span>已收录（{docs.length}）</span>
        {docs.length === 0 ? (
          <div className="settings-hint">还没有文档。</div>
        ) : (
          <div className="kb-docs">
            {docs.map((doc) => (
              <div className="kb-doc" key={doc.id}>
                <span className="kb-doc-title" title={doc.title}>
                  {doc.title}
                </span>
                <span className="kb-doc-meta">{describeDocument(doc)}</span>
                <button
                  className="role-delete"
                  title="从知识库里删除（不可撤销）"
                  onClick={async () => {
                    if (
                      !window.confirm(
                        `从知识库删除「${doc.title}」？\n\n它的切片与索引会一起删除，不可撤销。`,
                      )
                    ) {
                      return;
                    }
                    try {
                      await api.kbDelete(doc.id);
                      await refresh();
                    } catch (e) {
                      pushNotice(`删除失败：${describeError(e)}`);
                    }
                  }}
                >
                  删除
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <MemorySection />
    </div>
  );
}

/**
 * 长期记忆。
 *
 * 开关放在知识库页而不是「通用」页：记忆与知识库是同一件事的两面
 * （都是「回答时能用上的本地资料」），放在一起用户才容易理解
 * 「打开它意味着什么」。
 */
function MemorySection() {
  const config = useConfig((s) => s.config);
  const patch = useConfig((s) => s.patch);
  const pushNotice = useUi((s) => s.pushNotice);
  const [list, setList] = useState<Memory[]>([]);
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [draft, setDraft] = useState("");
  const [probe, setProbe] = useState("");
  const [hits, setHits] = useState<Memory[] | null>(null);

  const refresh = async () => {
    try {
      const [memories, overview] = await Promise.all([
        api.memoryList(),
        api.memoryStats(),
      ]);
      setList(memories);
      setStats(overview);
    } catch (e) {
      pushNotice(`读取记忆失败：${describeError(e)}`);
    }
  };

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 配置还没读回来时先不画开关：显示一个「关着」的复选框会让人以为
  // 自己没打开过（其实只是还没读到）。
  if (config === null) {
    return <div className="field"><span>长期记忆</span></div>;
  }

  return (
    <div className="field">
      <span>长期记忆</span>

      <label className="field checkbox">
        <input
          type="checkbox"
          checked={config.memoryEnabled}
          onChange={(e) => void patch({ memoryEnabled: e.target.checked })}
        />
        <span>让模型记住关于我的长期信息</span>
      </label>
      <div className="settings-hint">
        打开后：模型在对话里遇到长期有用的事实时会自己记下来；你提问时，
        相关的几条会随请求**一并发给模型服务商**（所以默认关闭）。存在本机，
        可以随时在这里查看和删除。
      </div>

      <div className="settings-hint">{describeMemoryStats(stats)}</div>

      <div className="danger-row">
        <input
          className="kb-title"
          placeholder="手动加一条，例如「我偏好简洁的回答」"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && draft.trim()) {
              void api
                .memoryAdd(draft)
                .then(async (outcome) => {
                  setDraft("");
                  if (outcome.merged) pushNotice("和已有的一条几乎一样，已合并更新");
                  await refresh();
                })
                .catch((err) => pushNotice(`添加失败：${describeError(err)}`));
            }
          }}
        />
        <button
          className="ghost-button"
          disabled={draft.trim().length === 0}
          onClick={() =>
            void api
              .memoryAdd(draft)
              .then(async (outcome) => {
                setDraft("");
                if (outcome.merged) pushNotice("和已有的一条几乎一样，已合并更新");
                await refresh();
              })
              .catch((err) => pushNotice(`添加失败：${describeError(err)}`))
          }
        >
          记下来
        </button>
      </div>

      {list.length === 0 ? null : (
        <div className="kb-docs">
          {list.map((memory) => (
            <div className="kb-doc" key={memory.id}>
              <span className="kb-doc-title" title={memory.text}>
                {memory.text}
              </span>
              <span className="kb-doc-meta">{describeMemory(memory)}</span>
              <button
                className="role-delete"
                title="删掉这条记忆"
                onClick={() =>
                  void api
                    .memoryDelete(memory.id)
                    .then(refresh)
                    .catch((e) => pushNotice(`删除失败：${describeError(e)}`))
                }
              >
                删除
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="danger-row">
        <input
          className="kb-title"
          placeholder="试试这句话会挑中哪几条记忆"
          value={probe}
          onChange={(e) => setProbe(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && probe.trim()) {
              void api
                .memoryRelevant(probe)
                .then(setHits)
                .catch((err) => pushNotice(`试搜失败：${describeError(err)}`));
            }
          }}
        />
        <button
          className="ghost-button"
          disabled={probe.trim().length === 0}
          onClick={() =>
            void api
              .memoryRelevant(probe)
              .then(setHits)
              .catch((err) => pushNotice(`试搜失败：${describeError(err)}`))
          }
        >
          试试
        </button>
      </div>
      {hits !== null ? (
        <div className="settings-hint">
          {hits.length === 0
            ? "这句话不会带上任何记忆。"
            : `会带上：${hits.map((m) => m.text).join("；")}`}
        </div>
      ) : null}
    </div>
  );
}

function DataTab() {
  const refreshConversations = useChat((s) => s.refreshConversations);
  const clearHistory = useChat((s) => s.clearHistory);
  const pushNotice = useUi((s) => s.pushNotice);
  const fileInput = useRef<HTMLInputElement>(null);

  const [busy, setBusy] = useState(false);
  const clearing = useRef(false);
  const [clearingHistory, setClearingHistory] = useState(false);
  const [exported, setExported] = useState<{
    path: string;
    bytes: number;
    conversations: number;
    messages: number;
  } | null>(null);
  const [report, setReport] = useState<{
    imported: number;
    skipped: number;
    messages: number;
  } | null>(null);

  const onExport = async () => {
    setBusy(true);
    try {
      setExported(await api.exportHistory());
    } catch (e) {
      pushNotice(`导出失败：${describeError(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const onPickFile = async (file: File) => {
    setBusy(true);
    setReport(null);
    try {
      // 先读成文本再交给后端：WebView 里拿不到文件的真实路径，
      // 而为了一个导入功能引入 fs 插件与权限并不划算。
      const text = await file.text();
      const result = await api.importHistory(text);
      setReport(result);
      await refreshConversations();
      pushNotice(
        `导入完成：新增 ${result.imported} 个会话、${result.messages} 条消息` +
          (result.skipped > 0 ? `，跳过 ${result.skipped} 个已存在的会话` : ""),
      );
    } catch (e) {
      pushNotice(`导入失败：${describeError(e)}`);
    } finally {
      setBusy(false);
      // 清掉 input 的值，否则再选**同一个文件**不会触发 change
      if (fileInput.current) fileInput.current.value = "";
    }
  };

  return (
    <div className="settings-section">
      <UsagePanel />

      <div className="field">
        <span>导出全部历史（含图片，JSON 格式）</span>
        <button className="ghost-button" disabled={busy} onClick={() => void onExport()}>
          {busy ? "处理中…" : "导出到文件"}
        </button>
        {exported ? (
          <div className="settings-hint">
            已导出 {exported.conversations} 个会话 / {exported.messages} 条消息，
            共 {formatBytes(exported.bytes)}：
            <div className="path-row">
              <code className="path">{exported.path}</code>
              <CopyButton text={exported.path} idle="复制路径" title="复制文件路径" />
            </div>
          </div>
        ) : (
          <div className="settings-hint">
            文件会写到应用数据目录下的 <code>exports/</code> 里，文件名带时间戳。
          </div>
        )}
      </div>

      <div className="field">
        <span>从备份文件导入</span>
        <input
          ref={fileInput}
          type="file"
          accept="application/json,.json"
          disabled={busy}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void onPickFile(file);
          }}
        />
        <div className="settings-hint">
          只新增，**不会覆盖**已有会话：备份里 id 已存在的会话会被跳过，
          所以同一个文件导两次也不会产生重复。
        </div>
        {report ? (
          <div className="settings-hint">
            上次导入：新增 {report.imported} 个会话、{report.messages} 条消息，
            跳过 {report.skipped} 个。
          </div>
        ) : null}
      </div>

      <div className="field">
        <span>危险操作</span>
        <div className="danger-row">
          <button
            className="danger-button"
            disabled={clearingHistory}
            onClick={async () => {
              if (clearing.current) return;
              if (!window.confirm("清空全部会话历史？此操作不可撤销。")) return;
              clearing.current = true;
              setClearingHistory(true);
              try {
                await clearHistory();
              } catch (error) {
                pushNotice(`清空历史失败：${describeError(error)}`);
              } finally {
                clearing.current = false;
                setClearingHistory(false);
              }
            }}
          >
            {clearingHistory ? "正在清空历史…" : "清空全部历史"}
          </button>
          <button
            className="danger-button"
            title="把偏好恢复成默认值；服务商与 API Key 会保留"
            onClick={async () => {
              if (
                !window.confirm(
                  "重置全部设置？\n\n外观、提示词、角色、工具白名单、代理等会恢复默认值。\n服务商与 API Key 会保留。",
                )
              ) {
                return;
              }
              await useConfig.getState().resetSettings();
              pushNotice("设置已重置（服务商与密钥保留）");
            }}
          >
            重置设置
          </button>
          <button
            className="danger-button"
            title="从系统凭据管理器里删除全部服务商的 API Key"
            onClick={async () => {
              if (
                !window.confirm(
                  "删除全部 API Key？\n\n密钥从系统凭据管理器里删除，不可恢复，需要重新填写。",
                )
              ) {
                return;
              }
              const removed = await api.deleteAllApiKeys();
              await useProviders.getState().load();
              pushNotice(`已删除 ${removed} 个服务商的密钥`);
            }}
          >
            删除全部密钥
          </button>
        </div>
      </div>

      <DiagnosticsPanel />
    </div>
  );
}

/**
 * 诊断信息面板。
 *
 * 以前出错只能「从命令行启动 exe 看 stderr」—— 对普通用户等于没有。
 * 这里把环境与最近的错误汇总成一段可以直接复制的文本，用户反馈问题时
 * 粘给开发者就行。**刻意不含消息内容与密钥**：它天然是一条外发通道。
 */
/**
 * 开机自启。
 *
 * 勾选框显示的是**系统里的真实状态**，不是配置里的值：用户可能用任务管理器
 * 或注册表把自启项删掉了。显示配置值的话会出现「勾还打着、开机却没启动」，
 * 而用户完全不知道去哪儿查。
 *
 * 另外自启会带 `--minimized`：开机时只在后台待着，不弹悬浮窗（见 `main.tsx`）。
 */
function AutostartField() {
  const config = useConfig((s) => s.config);
  const pushNotice = useUi((s) => s.pushNotice);
  const [actual, setActual] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api
      .autostartStatus()
      .then(setActual)
      .catch(() => setActual(null));
  }, []);

  if (!config) return null;

  const toggle = async (next: boolean) => {
    setBusy(true);
    try {
      const updated = await api.setAutostart(next);
      useConfig.setState({ config: updated });
      setActual(await api.autostartStatus().catch(() => next));
    } catch (e) {
      // 系统那边没成功就**不**改界面状态：否则会出现「勾上了、其实没生效」。
      pushNotice(`设置开机自启失败：${describeError(e)}`);
      setActual(await api.autostartStatus().catch(() => null));
    } finally {
      setBusy(false);
    }
  };

  return (
    <label className="field checkbox">
      <input
        type="checkbox"
        disabled={busy}
        // 读不到系统状态（命令失败）时退回配置里的值，至少不是空白。
        checked={actual ?? config.autostart}
        onChange={(e) => void toggle(e.target.checked)}
      />
      <span>
        开机时自动启动
        {actual !== null && actual !== config.autostart
          ? "（系统里已是这个状态，与设置不一致，已按系统为准）"
          : ""}
      </span>
    </label>
  );
}

function DiagnosticsPanel() {
  const [data, setData] = useState<Diagnostics | null>(null);
  const [open, setOpen] = useState(false);
  const pushNotice = useUi((s) => s.pushNotice);

  const load = async () => {
    try {
      setData(await api.diagnostics());
    } catch (e) {
      pushNotice(`读取诊断信息失败：${describeError(e)}`);
    }
  };

  useEffect(() => {
    if (open && !data) void load();
    // data 不进依赖：只在首次展开时拉一次，之后的刷新靠「重新读取」按钮。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  return (
    <div className="field">
      <span>诊断信息</span>
      <div className="danger-row">
        <button className="ghost-button" onClick={() => setOpen((v) => !v)}>
          {open ? "隐藏" : "显示诊断信息"}
          {!open && hasProblems(data) ? "（有错误记录）" : ""}
        </button>
        {open ? (
          <>
            <button className="ghost-button" onClick={() => void load()}>
              重新读取
            </button>
            <button
              className="ghost-button"
              onClick={async () => {
                const removed = await api.clearLogs();
                await load();
                pushNotice(`已清空 ${removed} 条日志`);
              }}
            >
              清空日志
            </button>
          </>
        ) : null}
      </div>

      {open ? (
        data ? (
          <div className="diagnostics">
            <div className="path-row">
              <CopyButton
                text={formatDiagnostics(data)}
                idle="复制诊断信息"
                title="复制成一段可直接粘贴的文本"
              />
            </div>
            <pre className="diagnostics-text">{formatDiagnostics(data)}</pre>
          </div>
        ) : (
          <div className="settings-hint">读取中…</div>
        )
      ) : null}
    </div>
  );
}

/**
 * MCP 服务器。
 *
 * 三条设计：
 * - **扫描要用户手动点**：MCP 服务端常见的形态是 npx -y …，首次运行会去下载包，
 *   可能几十秒。绝不放在启动路径或发消息路径上（那会变成「软件偶尔卡住几十秒」）。
 * - **不自动保存错误配置**：名字与命令必填、id 不能重复，先在前端拦一道并当场
 *   说明原因 —— 后端的校验是最后一道防线，不是给用户看的报错渠道。
 * - **把工具名列出来**：只显示「3 个工具」用户没法判断接对了没有；列出
 *   mcp__服务__工具 才能一眼看出是不是自己想要的那个服务。
 */
function McpSection() {
  const config = useConfig((s) => s.config);
  const patch = useConfig((s) => s.patch);
  const pushNotice = useUi((s) => s.pushNotice);
  const [statuses, setStatuses] = useState<McpServerStatus[] | null>(null);
  const [busy, setBusy] = useState(false);

  if (!config) return null;
  const servers = config.mcpServers ?? [];
  /**
   * 保存 MCP 服务器列表。
   *
   * 这里有个真实的竞态：每次编辑发的都是**整表补丁**，而补丁是按当前渲染出的
   * `servers` 拼的。用户连着改两个字段（先改名字、再改命令）时，第二次补丁可能
   * 还在按**旧的**列表拼，于是第一次的修改被覆盖 —— 表现是「我明明填了名字，
   * 它却变回去了」。（真机验证时我一次填了三个字段，存下来的名字就是旧的。）
   *
   * 曾经想过去抖：**那是错的方向** —— 一串连续编辑被合并成一次保存，而那次保存
   * 用的还是旧列表，前面的编辑会全丢，比原来更糟。
   *
   * 正确做法：以 store 里的**最新**列表为基准，把这次相对快照的改动合并进去；
   * 只搬真正变了的字段，未参与的条目原样保留（见 `mergeServerEdit`）。
   */
  // 串行化：三个字段在一次交互里连着改时，三个补丁会**同时在飞**，
  // 后端按顺序落地、最后一个覆盖前两个 —— 表现就是"只有最后改的那个生效"。
  // 而且 `latest` 必须在**排队执行时**才读，否则读到的还是前一个补丁落地前的状态。
  const queue = useRef<Promise<void>>(Promise.resolve());
  const save = (next: McpServerConfig[]) => {
    queue.current = queue.current.then(() => {
      const latest = useConfig.getState().config?.mcpServers ?? [];
      const merged = mergeServerEdit(servers, next, latest);
      return patch({ mcpServers: merged }).catch(() => undefined);
    });
  };

  const scan = async () => {
    setBusy(true);
    try {
      setStatuses(await api.mcpStatus());
    } catch (e) {
      pushNotice(`扫描 MCP 服务器失败：${describeError(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="field">
      <span>MCP 服务器（本地的 MCP 服务端，它的工具会并进模型的工具清单）</span>
      <div className="settings-hint">
        走 stdio：这里填的是要启动的命令。扫描过一次工具才生效（本次运行内有效）。
        MCP 服务端可以是任意本地程序，所以它的工具一律需要你逐次同意。
      </div>

      <div className="danger-row">
        <button className="ghost-button" disabled={busy} onClick={() => void scan()}>
          {busy ? "扫描中…" : "重新扫描"}
        </button>
        <button
          className="ghost-button"
          onClick={() => save([...servers, blankMcpServer(servers.length + 1)])}
        >
          + 添加服务器
        </button>
      </div>

      {servers.length === 0 ? (
        <div className="settings-hint">还没有配置服务器。</div>
      ) : (
        <div className="role-editor">
          {servers.map((server) => {
            const status = statuses?.find((s) => s.id === server.id) ?? null;
            const problem = validateMcpServer(server, servers);
            return (
              <div className="role-row" key={server.id}>
                <div className="role-row-head">
                  <input
                    className="role-name"
                    value={server.name}
                    onChange={(e) =>
                      save(
                        servers.map((s) =>
                          s.id === server.id ? { ...s, name: e.target.value } : s,
                        ),
                      )
                    }
                  />
                  <label className="compare-chip">
                    <input
                      type="checkbox"
                      checked={server.enabled}
                      onChange={() =>
                        save(
                          servers.map((s) =>
                            s.id === server.id ? { ...s, enabled: !s.enabled } : s,
                          ),
                        )
                      }
                    />
                    <span>启用</span>
                  </label>
                  <button
                    className="role-delete"
                    onClick={() => {
                      if (window.confirm(`删除 MCP 服务器「${server.name}」？`)) {
                        save(servers.filter((s) => s.id !== server.id));
                      }
                    }}
                  >
                    删除
                  </button>
                </div>

                <input
                  className="role-name"
                  placeholder="启动命令，例如 npx"
                  value={server.command}
                  onChange={(e) =>
                    save(
                      servers.map((s) =>
                        s.id === server.id ? { ...s, command: e.target.value } : s,
                      ),
                    )
                  }
                />
                <input
                  className="role-name"
                  placeholder="参数，用空格分隔；含空格的路径请用引号包起来"
                  value={formatArgs(server.args)}
                  onChange={(e) =>
                    save(
                      servers.map((s) =>
                        s.id === server.id
                          ? { ...s, args: parseArgs(e.target.value) }
                          : s,
                      ),
                    )
                  }
                />
                <input
                  className="role-name"
                  placeholder="环境变量，形如 KEY=值，多项空格分隔"
                  value={Object.entries(server.env)
                    .map(([k, v]) => `${k}=${v}`)
                    .join(" ")}
                  onChange={(e) => {
                    const env: Record<string, string> = {};
                    for (const pair of e.target.value.split(/\s+/).filter(Boolean)) {
                      const at = pair.indexOf("=");
                      if (at > 0) env[pair.slice(0, at)] = pair.slice(at + 1);
                    }
                    save(servers.map((s) => (s.id === server.id ? { ...s, env } : s)));
                  }}
                />

                {problem !== null ? (
                  <div className="settings-hint">这条配置还不能用：{problem}</div>
                ) : status !== null ? (
                  <>
                    <div className="settings-hint">{describeMcpStatus(status)}</div>
                    {status.tools.length > 0 ? (
                      <div className="settings-hint">
                        工具：{status.tools.map((t) => t.name).join("、")}
                      </div>
                    ) : null}
                  </>
                ) : (
                  <div className="settings-hint">点「重新扫描」看看它提供什么工具</div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * 检查更新。
 *
 * 刻意**只做检查 + 告知 + 打开下载页**：没有代码签名的情况下，「自动下载并运行
 * 一个新版本」等于把「用户信任这个应用」换成「用户信任应用访问的每一个环节」。
 * 库里也没有引入 `tauri-plugin-updater`（它要求签名密钥）。这条取舍写在界面上，
 * 而不是藏着 —— 用户看到「不会自动安装」比看到「检查更新」更该被告知。
 */
function UpdateSection() {
  const config = useConfig((s) => s.config);
  const patch = useConfig((s) => s.patch);
  const pushNotice = useUi((s) => s.pushNotice);
  const [check, setCheck] = useState<UpdateCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!config) return null;

  const run = async (force: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setCheck(await api.checkUpdate(force));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const openPage = async (url: string) => {
    try {
      await api.openUpdatePage(url);
    } catch (e) {
      // 打不开浏览器至少要把话说清楚，用户还能自己复制地址
      pushNotice(`打不开浏览器：${describeError(e)}`);
    }
  };

  const status = check ? updateStatus(check) : null;

  return (
    <div className="field">
      <span>检查更新</span>
      <label className="field checkbox">
        <input
          type="checkbox"
          checked={config.checkUpdatesOnStart}
          onChange={(e) => void patch({ checkUpdatesOnStart: e.target.checked })}
        />
        <span>启动时检查一次</span>
      </label>

      <div className="danger-row">
        <button className="ghost-button" disabled={busy} onClick={() => void run(true)}>
          {busy ? "检查中…" : "检查更新"}
        </button>
        {status?.kind === "available" || status?.kind === "skipped" ? (
          <button
            className="ghost-button"
            onClick={() => void openPage(check?.pageUrl ?? "")}
          >
            打开下载页
          </button>
        ) : null}
        {status?.kind === "available" ? (
          <button
            className="ghost-button"
            title="以后不再提示这个版本"
            onClick={async () => {
              await patch({ skippedVersion: check?.latest ?? "" });
              await run(true);
            }}
          >
            跳过这个版本
          </button>
        ) : null}
        {status?.kind === "skipped" ? (
          <button
            className="ghost-button"
            onClick={async () => {
              await patch({ skippedVersion: "" });
              await run(true);
            }}
          >
            取消跳过
          </button>
        ) : null}
      </div>

      {error !== null ? (
        <div className="settings-hint">检查失败：{error}</div>
      ) : check ? (
        <>
          <div className="settings-hint">{describeUpdate(check)}</div>
          {describeAsset(check) ? (
            <div className="settings-hint">安装包：{describeAsset(check)}</div>
          ) : null}
          {check.notes ? <pre className="update-notes">{check.notes}</pre> : null}
        </>
      ) : (
        <div className="settings-hint">
          还没检查过。只会读取 GitHub 上的发布信息，**不会**自动下载或安装 ——
          新版本要你自己去下载页取。
        </div>
      )}

      <input
        className="kb-title"
        placeholder="更新仓库：用户名/仓库名"
        title="从哪个仓库查更新（fork 之后改这里）"
        value={config.updateRepo}
        onChange={(e) => void patch({ updateRepo: e.target.value })}
      />
    </div>
  );
}

function AboutTab() {
  const info = useConfig((s) => s.info);
  const [totals, setTotals] = useState({ inputTokens: 0, outputTokens: 0 });

  useEffect(() => {
    void api
      .tokenTotals()
      .then(setTotals)
      .catch(() => undefined);
  }, []);

  return (
    <div className="settings-section">
      <div className="field">
        <span>版本</span>
        <div className="settings-hint">{info?.version ?? "–"}</div>
      </div>

      <UpdateSection />
      <div className="field">
        <span>累计 token 用量</span>
        <div className="settings-hint">
          输入 {totals.inputTokens} · 输出 {totals.outputTokens}
        </div>
      </div>
      <div className="field">
        <span>数据库</span>
        <div className="settings-hint path">{info?.dbPath ?? "–"}</div>
      </div>
      <div className="field">
        <span>配置文件</span>
        <div className="settings-hint path">{info?.configPath ?? "–"}</div>
      </div>
      <p className="settings-note">
        所有会话历史、模型配置都在本机；API Key 在 Windows 凭据管理器。
        除了你自己配置的模型服务商，不请求任何第三方服务。
      </p>
    </div>
  );
}
