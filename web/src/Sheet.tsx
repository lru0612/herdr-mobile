import { useEffect, useLayoutEffect, useRef } from "react";

export interface SheetItem {
  label: string;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

export interface SheetState {
  title: string;
  note?: string;
  items: SheetItem[];
}

export function SheetDialog({ title, className = "", onClose, children }: {
  title: string; className?: string; onClose: () => void; children: React.ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog ref={dialog} className={`sheet ${className}`} aria-label={title}
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      {children}
    </dialog>
  );
}

export function ActionSheet({ sheet, onClose }: { sheet: SheetState | null; onClose: () => void }) {
  if (!sheet) return null;
  return (
    <SheetDialog key={sheet.title} title={sheet.title} onClose={onClose}>
      <div className="sheet-content">
        <div className="sheet-title">{sheet.title}</div>
        {sheet.note && <div className="sheet-note">{sheet.note}</div>}
        <div className="sheet-items">
          {sheet.items.map((it, i) => (
            <button
              key={i}
              className={`sheet-item ${it.danger ? "danger" : ""}`}
              disabled={it.disabled}
              onClick={() => {
                onClose();
                it.onClick();
              }}
            >
              {it.label}
            </button>
          ))}
        </div>
        <button className="sheet-item cancel" onClick={onClose}>
          取消
        </button>
      </div>
    </SheetDialog>
  );
}

/** Long press (500 ms, finger held still) runs `onLong`; the click that follows is swallowed. */
export function useLongPress(onLong: () => void) {
  const timer = useRef<number | null>(null);
  const fired = useRef(false);
  const start = useRef<{ x: number; y: number } | null>(null);
  const clear = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => clear, []);
  return {
    onPointerDown: (e: React.PointerEvent) => {
      if (!e.isPrimary || e.button !== 0) return;
      fired.current = false;
      start.current = { x: e.clientX, y: e.clientY };
      clear();
      timer.current = window.setTimeout(() => {
        fired.current = true;
        navigator.vibrate?.(10);
        onLong();
      }, 500);
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 10) clear();
    },
    onPointerUp: clear,
    onPointerCancel: clear,
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      if (!fired.current) {
        fired.current = true;
        clear();
        onLong();
      }
    },
    onClickCapture: (e: React.MouseEvent) => {
      if (fired.current) {
        e.preventDefault();
        e.stopPropagation();
        fired.current = false;
      }
    },
  };
}
