import { blankRole } from "../lib/roles";
import { blankSkill } from "../lib/skills";
import { KNOWN_TOOL_NAMES, toolLabel } from "../lib/tools";
import { useConfig } from "../stores/config";
import { useUi } from "../stores/ui";
import type { RolePreset, SkillPreset } from "../types";
import { DebouncedTextarea } from "./SettingsFields";

/**
 * 角色（人设）编辑器。
 *
 * 三条规则写在界面上而不是藏在代码里：
 * - 保留的翻译官角色可以编辑；
 * - 名字或提示词为空时**不提交**，本地回退并给一句提示 ——
 *   后端会拒绝空值，与其弹一个「保存失败」的红条，不如根本不发出去；
 * - 改完立刻生效于**下一个问题**（解析发生在发送那一刻，不是建会话时），
 *   已有会话不会因为改了措辞而需要重建。
 */
export function RoleEditor() {
  const config = useConfig((s) => s.config);
  const patch = useConfig((s) => s.patch);
  const pushNotice = useUi((s) => s.pushNotice);
  if (!config) return null;

  const roles = config.roles ?? [];

  // 失败时 store 里已经写了 error（会渲染成提示条），这里只负责别让
  // 未处理的 promise 拒绝冒到控制台。
  const save = (next: RolePreset[]) => {
    void patch({ roles: next }).catch(() => undefined);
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
                onChange={(e) =>
                  save(
                    roles.map((r) =>
                      r.id === role.id ? { ...r, name: e.target.value } : r,
                    ),
                  )
                }
                onBlur={() => {
                  if (role.name.trim() === "") {
                    pushNotice("角色名字不能为空");
                    // 名字被清空时不让它停留在空值上：后端会拒，界面也会显示一个
                    // 「没有名字的角色」——回退成默认名比报错更省事。
                    save(
                      roles.map((r) =>
                        r.id === role.id ? { ...r, name: "未命名角色" } : r,
                      ),
                    );
                  }
                }}
              />
              {role.id === "builtin-translator" ? (
                <span className="role-tag">保留</span>
              ) : (
                <button
                  className="role-delete"
                  title="删除这个角色"
                  onClick={() => {
                    if (window.confirm(`删除角色「${role.name}」？`)) {
                      save(roles.filter((r) => r.id !== role.id));
                    }
                  }}
                >
                  删除
                </button>
              )}
            </div>
            <DebouncedTextarea
              value={role.prompt}
              rows={3}
              onCommit={(next) => {
                if (next.trim() === "") {
                  pushNotice(`角色「${role.name}」的提示词不能为空`);
                  return;
                }
                save(
                  roles.map((r) => (r.id === role.id ? { ...r, prompt: next } : r)),
                );
              }}
            />
          </div>
        ))}

        <button
          className="ghost-button"
          onClick={() => save([...roles, blankRole()])}
        >
          + 新增角色
        </button>
      </div>
    </div>
  );
}

/**
 * 技能编辑器。
 *
 * 与角色编辑器并排放在「对话」页，因为两者都是「换个说法让模型干不同的事」——
 * 但它们的差别要在这里说清楚（用户最容易混的就是这两个）：
 * 角色跟着**会话**走，技能只作用于**下一条消息**，而且技能能指定用哪些工具。
 *
 * 工具那一栏刻意做成**勾选已知工具**而不是自由输入：写错一个名字的后果很隐蔽
 * （技能看起来正常，但那个工具永远不生效），后端虽然会报错，但在界面上根本
 * 不给你写错的机会更好。
 */
export function SkillEditor() {
  const config = useConfig((s) => s.config);
  const patch = useConfig((s) => s.patch);
  const pushNotice = useUi((s) => s.pushNotice);
  if (!config) return null;

  const skills = config.skills ?? [];
  const save = (next: SkillPreset[]) => {
    void patch({ skills: next }).catch(() => undefined);
  };
  const knownTools = KNOWN_TOOL_NAMES;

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
              <input
                className="role-name"
                value={skill.name}
                onChange={(e) =>
                  save(
                    skills.map((s) =>
                      s.id === skill.id ? { ...s, name: e.target.value } : s,
                    ),
                  )
                }
                onBlur={() => {
                  if (skill.name.trim() === "") {
                    pushNotice("技能名字不能为空");
                    save(
                      skills.map((s) =>
                        s.id === skill.id ? { ...s, name: "未命名技能" } : s,
                      ),
                    );
                  }
                }}
              />
              {["builtin-translate", "builtin-explain"].includes(skill.id) ? (
                <span className="role-tag">保留</span>
              ) : (
                <button
                  className="role-delete"
                  title="删除这个技能"
                  onClick={() => {
                    if (window.confirm(`删除技能「${skill.name}」？`)) {
                      save(skills.filter((s) => s.id !== skill.id));
                    }
                  }}
                >
                  删除
                </button>
              )}
            </div>
            <input
              className="role-name"
              placeholder="一句话说明它做什么（会显示在输入框的提示里）"
              value={skill.description}
              onChange={(e) =>
                save(
                  skills.map((s) =>
                    s.id === skill.id ? { ...s, description: e.target.value } : s,
                  ),
                )
              }
            />
            <DebouncedTextarea
              value={skill.prompt}
              rows={3}
              onCommit={(next) => {
                if (next.trim() === "") {
                  pushNotice(`技能「${skill.name}」的指令不能为空`);
                  return;
                }
                save(
                  skills.map((s) => (s.id === skill.id ? { ...s, prompt: next } : s)),
                );
              }}
            />
            <div className="skill-tools">
              <span className="settings-hint">
                {skill.tools.length === 0
                  ? "工具：不干预（沿用上面的工具开关）"
                  : `工具：只用 ${skill.tools.join("、")}`}
              </span>
              <div className="skill-tools-list">
                {knownTools.map((tool) => (
                  <label className="compare-chip" key={tool}>
                    <input
                      type="checkbox"
                      checked={skill.tools.includes(tool)}
                      onChange={() =>
                        save(
                          skills.map((s) =>
                            s.id === skill.id
                              ? {
                                  ...s,
                                  tools: s.tools.includes(tool)
                                    ? s.tools.filter((t) => t !== tool)
                                    : [...s.tools, tool],
                                }
                              : s,
                          ),
                        )
                      }
                    />
                    <span>{toolLabel(tool)}</span>
                  </label>
                ))}
              </div>
            </div>
          </div>
        ))}

        <button className="ghost-button" onClick={() => save([...skills, blankSkill()])}>
          + 新增技能
        </button>
      </div>
    </div>
  );
}
