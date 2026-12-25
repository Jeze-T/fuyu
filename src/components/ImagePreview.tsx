import { useEffect, useRef, useState } from "react";

import "../styles/image-preview.css";

export interface PreviewImage {
  src: string;
  alt: string;
  filename: string;
}

export function ImagePreview({ image, dismiss }: { image: PreviewImage; dismiss: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [fullSize, setFullSize] = useState(false);
  const extension = /^data:image\/(png|jpe?g|webp|gif);base64,/.exec(image.src)?.[1];

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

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
      <div className="image-preview-actions">
        <button type="button" className="ghost-button" onClick={() => setFullSize(!fullSize)}>
          {fullSize ? "适应窗口" : "原始大小"}
        </button>
        {extension ? (
          <a className="ghost-button" href={image.src} download={`${image.filename}.${extension === "jpeg" ? "jpg" : extension}`}>
            保存图片
          </a>
        ) : null}
        <button type="button" className="ghost-button" onClick={dismiss}>关闭预览</button>
      </div>
      <div className="image-preview-stage">
        <img className={fullSize ? undefined : "image-preview-fit"} src={image.src} alt={image.alt} />
      </div>
    </dialog>
  );
}
