import { useState } from "react";
import { copyText } from "@/lib/clipboard";
import { useI18n } from "@/hooks/useI18n";

export function SelectionCopy({ text }: { text: string }) {
  const { t } = useI18n();
  const [state, setState] = useState<"ready" | "pending" | "copied" | "failed">("ready");
  async function copy() {
    setState("pending");
    try {
      await copyText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
  }
  const label = t(state === "copied" ? "i18n.copied" : state === "failed" ? "chat.selectionCopyFailed" : "i18n.copy");
  return (
    <button type="button" className="file-viewer-icon-button" title={label}
      onPointerDown={event => event.preventDefault()} onClick={copy} disabled={state === "pending"}
      style={{ width: "auto", height: 35, flex: "0 0 auto", gap: 5, padding: "0 10px", border: "none", fontSize: 12, fontWeight: 500 }}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {state === "copied" ? <path d="m4 12 5 5L20 6" /> : <><rect x="8" y="8" width="13" height="13" rx="2" /><path d="M15 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v9a1 1 0 0 0 1 1h1" /></>}
      </svg>
      <span aria-live="polite">{label}</span>
    </button>
  );
}
