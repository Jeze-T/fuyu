import { useState } from "react";

import { blankRole } from "../lib/roles";
import { blankSkill } from "../lib/skills";
import { KNOWN_TOOL_NAMES, toolLabel } from "../lib/tools";
import { useConfig } from "../stores/config";
import { useUi } from "../stores/ui";
import type { RolePreset, SkillPreset } from "../types";
import { DebouncedTextarea } from "./SettingsFields";

function PresetCreation({
  label,
  initialName,
  create,
}: {
  label: string;
  initialName: string;
  create: (name: string, prompt: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState(initialName);
  const [prompt, setPrompt] = useState("");
  if (!editing) {
    return <button className="ghost-button" onClick={() => setEditing(true)}>+ 新增{label}</button>;
  }

  return (
    <div className="role-row">
      <input aria-label={`${label}名称`} value={name} onChange={(event) => setName(event.target.value)} />
      <textarea aria-label={`${label}提示词`} placeholder="填写提示词" rows={3} value={prompt} onChange={(event) => setPrompt(event.target.value)} />
      <div className="role-row-head">
        <button
          className="ghost-button"
          disabled={saving || !name.trim() || !prompt.trim()}
          onClick={async () => {
            setSaving(true);
            try {
              await create(name.trim(), prompt.trim());
              setName(initialName);
              setPrompt("");
              setEditing(false);
            } catch {
              // The settings store displays the error and the form keeps its input.
            } finally {
              setSaving(false);
            }
          }}
        >
          保存{label}
        </button>
        <button className="ghost-button" disabled={saving} onClick={() => setEditing(false)}>取消</button>
      </div>
    </div>
  );
}

export function RoleEditor() {
  const roles = useConfig((s) => s.config?.roles);
  const patch = useConfig((s) => s.patch);
  const pushNotice = useUi((s) => s.pushNotice);
  if (!roles) return null;

  const update = (id: string, change: (role: RolePreset) => RolePreset | null) => {
    void patch((config) => {
      if (!config.roles.some((role) => role.id === id)) return null;
      return { roles: config.roles.flatMap((role) => {
        const next = role.id === id ? change(role) : role;
        return next ? [next] : [];
      }) };
    }).catch(() => undefined);
  };

  return (
    <div className="field">
      <span>角色（人设）可在输入框上方按会话切换</span>
      <div className="role-editor">
        {roles.map((role) => (
          <div className="role-row" key={role.id}>
            <div className="role-row-head">
              <input
                className="role-name"
                value={role.name}
                onChange={(event) => {
                  const name = event.target.value;
                  if (name.trim()) update(role.id, (current) => ({ ...current, name }));
                }}
              />
              {role.id === "builtin-translator" ? (
                <span className="role-tag">保留</span>
              ) : (
                <button className="role-delete" title="删除这个角色" onClick={() => {
                  if (window.confirm(`删除角色「${role.name}」？`)) update(role.id, () => null);
                }}>删除</button>
              )}
            </div>
            <DebouncedTextarea value={role.prompt} rows={3} onCommit={(prompt) => {
              if (!prompt.trim()) {
                pushNotice(`角色「${role.name}」的提示词不能为空`);
                return;
              }
              update(role.id, (current) => ({ ...current, prompt }));
            }} />
          </div>
        ))}
        <PresetCreation label="角色" initialName="新角色" create={(name, prompt) => {
          const role = { ...blankRole(), name, prompt };
          return patch((config) => ({ roles: [...config.roles, role] }));
        }} />
      </div>
    </div>
  );
}

export function SkillEditor() {
  const skills = useConfig((s) => s.config?.skills);
  const patch = useConfig((s) => s.patch);
  const pushNotice = useUi((s) => s.pushNotice);
  if (!skills) return null;

  const update = (id: string, change: (skill: SkillPreset) => SkillPreset | null) => {
    void patch((config) => {
      if (!config.skills.some((skill) => skill.id === id)) return null;
      return { skills: config.skills.flatMap((skill) => {
        const next = skill.id === id ? change(skill) : skill;
        return next ? [next] : [];
      }) };
    }).catch(() => undefined);
  };

  return (
    <div className="field">
      <span>
        技能 —— 一次性的任务指令，在输入框里选或直接打 <code>/名字</code>；
        还可以指定这条消息能用哪些工具
      </span>
      <div className="role-editor">
        {skills.map((skill) => (
          <div className="role-row" key={skill.id}>
            <div className="role-row-head">
              <input className="role-name" value={skill.name} onChange={(event) => {
                const name = event.target.value;
                if (name.trim()) update(skill.id, (current) => ({ ...current, name }));
              }} />
              {["builtin-translate", "builtin-explain"].includes(skill.id) ? (
                <span className="role-tag">保留</span>
              ) : (
                <button className="role-delete" title="删除这个技能" onClick={() => {
                  if (window.confirm(`删除技能「${skill.name}」？`)) update(skill.id, () => null);
                }}>删除</button>
              )}
            </div>
            <input
              className="role-name"
              placeholder="一句话说明它做什么（会显示在输入框的提示里）"
              value={skill.description}
              onChange={(event) => {
                const description = event.target.value;
                update(skill.id, (current) => ({ ...current, description }));
              }}
            />
            <DebouncedTextarea value={skill.prompt} rows={3} onCommit={(prompt) => {
              if (!prompt.trim()) {
                pushNotice(`技能「${skill.name}」的指令不能为空`);
                return;
              }
              update(skill.id, (current) => ({ ...current, prompt }));
            }} />
            <div className="skill-tools">
              <span className="settings-hint">
                {skill.tools.length === 0 ? "工具：不干预（沿用上面的工具开关）" : `工具：只用 ${skill.tools.join("、")}`}
              </span>
              <div className="skill-tools-list">
                {KNOWN_TOOL_NAMES.map((tool) => (
                  <label className="compare-chip" key={tool}>
                    <input type="checkbox" checked={skill.tools.includes(tool)} onChange={() =>
                      update(skill.id, (current) => ({
                        ...current,
                        tools: current.tools.includes(tool)
                          ? current.tools.filter((entry) => entry !== tool)
                          : [...current.tools, tool],
                      }))
                    } />
                    <span>{toolLabel(tool)}</span>
                  </label>
                ))}
              </div>
            </div>
          </div>
        ))}
        <PresetCreation label="技能" initialName="新技能" create={(name, prompt) => {
          const skill = { ...blankSkill(), name, prompt };
          return patch((config) => ({ skills: [...config.skills, skill] }));
        }} />
      </div>
    </div>
  );
}
