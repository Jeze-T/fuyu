import { useEffect, useRef, useState } from "react";

/**
 * 卸载时补交「改了但还没落盘」的草稿。
 *
 * 设置面板里好几个字段都是「先改草稿，过一会儿或失焦才提交」。问题是：
 * 切到别的标签页、按 Esc 关掉面板都会**卸载**组件，而卸载既不会触发防抖
 * 定时器、也不会触发 `blur`（移除一个正在聚焦的元素不产生 blur 事件）——
 * 用户刚敲的一整段系统提示词就这样静默消失了。
 *
 * 用 ref 读最新值、依赖数组留空，保证只在真正卸载时补交一次；如果直接依赖
 * 回调（父组件每次渲染都会新建闭包），每次渲染都会误触发一次提交。
 */
function useFlushOnUnmount(dirty: boolean, flush: () => void) {
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const flushRef = useRef(flush);
  flushRef.current = flush;

  useEffect(
    () => () => {
      if (dirtyRef.current) flushRef.current();
    },
    [],
  );
}

/**
 * 带本地草稿的数字输入。
 *
 * 为什么不能直接 `onChange` 就落盘：`update_settings` 每次都会把整份配置
 * 原子写一次（临时文件 + `fsync` + rename）。逐字符提交的话，输入
 * 「32000」这一个动作就是 5 次带 fsync 的磁盘写 —— 卡顿而且毫无意义。
 * 这里改成「打字只改草稿，失焦、回车或卸载才提交」。
 */
export function NumberField({
  value,
  min,
  max,
  step,
  onCommit,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  onCommit: (next: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));

  useEffect(() => setDraft(String(value)), [value]);

  const commit = () => {
    const parsed = Number(draft);
    if (!Number.isFinite(parsed) || draft.trim() === "") {
      setDraft(String(value));
      return;
    }
    const clamped = Math.min(max, Math.max(min, Math.round(parsed)));
    setDraft(String(clamped));
    if (clamped !== value) onCommit(clamped);
  };

  // Esc 关面板不会触发 blur，靠这个补交。
  useFlushOnUnmount(draft !== String(value), commit);

  return (
    <input
      type="number"
      value={draft}
      min={min}
      max={max}
      step={step}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  );
}

/**
 * 系统提示词文本框：同样先改草稿，停手 500ms 再落盘。
 *
 * 提示词往往写得很长，逐字符落盘意味着敲一篇 500 字的提示词就是 500 次
 * 临时文件 + fsync + rename。
 */
export function DebouncedTextarea({
  value,
  rows,
  onCommit,
}: {
  value: string;
  rows: number;
  onCommit: (next: string) => void;
}) {
  const [draft, setDraft] = useState(value);

  useEffect(() => setDraft(value), [value]);

  useEffect(() => {
    if (draft === value) return;
    const timer = window.setTimeout(() => onCommit(draft), 500);
    return () => window.clearTimeout(timer);
  }, [draft, value, onCommit]);

  // 停手不到 500ms 就切标签 / 关面板：把还没落盘的编辑补交上去。
  useFlushOnUnmount(draft !== value, () => onCommit(draft));

  return (
    <textarea
      rows={rows}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
    />
  );
}

/**
 * 通用滑块：拖动时只看草稿，停手 350ms 才落盘。
 *
 * 否则拖一次滑块会产生几十次 fsync —— 每次都要写临时文件、刷盘、改名字。
 * （temperature、窗口不透明度、字号共用这一段。）
 *
 * `onPreview` 是给「改完要立刻看见」的项用的：拖动时先改 CSS 变量，
 * 落盘仍然走 350ms 节流。
 */
export function RangeField({
  value,
  min,
  max,
  step,
  onCommit,
  onPreview,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  onCommit: (next: number) => void;
  onPreview?: (next: number) => void;
}) {
  const [draft, setDraft] = useState(value);

  useEffect(() => setDraft(value), [value]);

  useEffect(() => {
    if (draft === value) return;
    const timer = window.setTimeout(() => onCommit(draft), 350);
    return () => window.clearTimeout(timer);
    // onPreview 不参与依赖：它是即时生效的，不该触发提交计时器。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, value, onCommit]);

  // 拖完 350ms 内就关面板的话，把最后一次的值补交上去。
  useFlushOnUnmount(draft !== value, () => onCommit(draft));

  return (
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={draft}
      onChange={(e) => {
        const next = Number(e.target.value);
        setDraft(next);
        onPreview?.(next);
      }}
    />
  );
}

export function TemperatureField({
  value,
  onCommit,
}: {
  value: number;
  onCommit: (next: number) => void;
}) {
  return (
    <RangeField value={value} min={0} max={2} step={0.1} onCommit={onCommit} />
  );
}
