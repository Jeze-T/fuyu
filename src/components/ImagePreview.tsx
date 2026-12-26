import { useEffect, useRef, useState } from "react";

import { describeError } from "../lib/errors";
import { api } from "../services/api";
import { useUi } from "../stores/ui";
import "../styles/image-preview.css";
import { CopyButton } from "./CopyButton";

export interface PreviewImage {
  src: string;
  alt: string;
}

type SaveResult = { path: string } | { error: string };

export function ImagePreview({ image, dismiss }: { image: PreviewImage; dismiss: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [fullSize, setFullSize] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<SaveResult | null>(null);
  const canSave = /^data:image\/(png|jpe?g|webp|gif);base64,/.test(image.src);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  const save = async () => {
    setSaving(true);
    setResult(null);
    let outcome: SaveResult;
    try {
      const data = atob(decodeURIComponent(image.src.slice(image.src.indexOf(",") + 1)));
      const bytes = Uint8Array.from(data, (byte) => byte.charCodeAt(0));
      outcome = { path: await api.savePreviewImage(bytes) };
    } catch (error) {
      outcome = { error: describeError(error) };
    }
    if (dialogRef.current?.open) {
      setResult(outcome);
      setSaving(false);
    } else {
      useUi.getState().pushNotice("path" in outcome ? `图片已保存到 ${outcome.path}` : `保存图片失败：${outcome.error}`);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="image-preview"
      aria-label="图片预览"
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) dismiss();
      }}
    >
      <header>
        <div className="image-preview-actions">
          <button type="button" className="ghost-button" onClick={() => setFullSize(!fullSize)}>
            {fullSize ? "适应窗口" : "原始大小"}
          </button>
          {canSave ? (
            <button type="button" className="ghost-button" onClick={() => void save()} disabled={saving}>
              {saving ? "正在保存…" : "保存图片"}
            </button>
          ) : null}
          <button type="button" className="ghost-button" onClick={dismiss}>关闭预览</button>
        </div>
        {result ? (
          <div className="image-preview-save" role="status">
            {"path" in result ? (
              <>
                <span>图片已保存</span>
                <div className="path-row">
                  <code className="path">{result.path}</code>
                  <CopyButton className="ghost-button" text={result.path} idle="复制路径" title="复制图片路径" />
                </div>
              </>
            ) : <span>保存图片失败：{result.error}</span>}
          </div>
        ) : null}
      </header>
      <div className="image-preview-stage">
        <img className={fullSize ? undefined : "image-preview-fit"} src={image.src} alt={image.alt} />
      </div>
    </dialog>
  );
}
