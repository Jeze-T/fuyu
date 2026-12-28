import { modelLabel, sortModels } from "../lib/models";
import { currentTarget, useProviders } from "../stores/providers";
import { currentConversation, useChat } from "../stores/chat";
import { useUi } from "../stores/ui";

export function ModelPicker() {
  const state = useProviders((s) => s.state);
  const selectModel = useChat((s) => s.selectModel);
  const saving = useChat((s) => s.activeId ? s.savingModel[s.activeId] : undefined);
  const admissionTarget = useChat((s) => s.admissionTarget(s.activeId ?? s.draftId));
  const saved = useChat((s) => s.activeId
    ? currentConversation(s)
    : s.draftModel);
  const target = admissionTarget ?? saving ?? saved ?? currentTarget();
  const pushNotice = useUi((s) => s.pushNotice);

  if (!state || state.providers.length === 0) {
    return <span className="picker-empty">未配置模型</span>;
  }

  const provider = state.providers.find((p) => p.id === target?.providerId);
  const models = sortModels(provider?.models ?? []);
  const model = models.find((entry) => entry.key === target?.modelKey);

  return (
    <div className="model-picker" title={admissionTarget ? "请先确认上一条提交" : undefined}>
      <select
        value={provider?.id ?? ""}
        aria-label="服务商"
        disabled={Boolean(saving || admissionTarget)}
        onChange={(e) => {
          const next = state.providers.find((p) => p.id === e.target.value);
          if (!next) return;
          if (next.models[0]) {
            void selectModel(next.id, next.models[0].key);
            return;
          }
          // 这个服务商一个模型都没有。以前这里什么都不做，受控的 <select>
          // 会立刻弹回原来的选项 —— 看起来就是「下拉框坏了」。
          pushNotice(
            `「${next.name}」还没有添加模型，请到「设置 → 模型」里加一个。`,
          );
        }}
      >
        {!provider ? <option value="">选择服务商</option> : null}
        {state.providers.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
            {p.hasKey ? "" : "（未配 Key）"}
          </option>
        ))}
      </select>

      <select
        value={model?.key ?? ""}
        aria-label="模型"
        disabled={Boolean(saving || admissionTarget)}
        onChange={(e) => provider && void selectModel(provider.id, e.target.value)}
      >
        {!model ? <option value="">选择模型</option> : null}
        {models.map((m) => (
          <option key={m.key} value={m.key}>
            {modelLabel(m)}
          </option>
        ))}
      </select>
    </div>
  );
}
