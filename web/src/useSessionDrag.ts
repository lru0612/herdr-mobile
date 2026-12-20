import { useLayoutEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import { sessionMove, type SessionDrop } from "./navigation";
import type { TreeProject } from "./types";

type Drag = {
  pointer: number; x: number; y: number; startX: number; startY: number;
  sid: string; source: HTMLElement; project: HTMLElement; list: HTMLElement;
  preview?: HTMLElement; target?: HTMLElement; frame?: number;
};

// Pointer capture keeps the events on the grip, so hit-test the actual row under the finger.
function targetAt(d: Drag): { row: HTMLElement; drop: SessionDrop } | null {
  const row = document.elementFromPoint(d.x, d.y)?.closest<HTMLElement>("[data-session], [data-folder]");
  if (!row || row === d.source || !d.project.contains(row)) return null;
  if (row.dataset.session) {
    const box = row.getBoundingClientRect();
    return { row, drop: { anchorId: row.dataset.session, after: d.y >= box.top + box.height / 2 } };
  }
  return { row, drop: { folderId: row.dataset.folder || null } };
}

function clear(d: Drag) {
  if (d.frame !== undefined) cancelAnimationFrame(d.frame);
  d.preview?.remove();
  delete d.source.dataset.dragging;
  if (d.target) delete d.target.dataset.drop;
}

function draw(d: Drag) {
  d.frame = undefined;
  const box = d.list.getBoundingClientRect();
  const old = d.list.scrollTop;
  if (d.x >= box.left && d.x < box.right && d.y >= box.top && d.y < box.bottom) {
    const edge = Math.min(40, box.height / 4);
    const delta = Math.min(0, d.y - box.top - edge) + Math.max(0, d.y - box.bottom + edge);
    if (delta) d.list.scrollTop += delta / 4;
  }
  if (old !== d.list.scrollTop) d.frame = requestAnimationFrame(() => draw(d));
  const { row, drop } = targetAt(d) ?? {};
  if (d.target && d.target !== row) delete d.target.dataset.drop;
  d.target = row ?? undefined;
  if (row && drop) row.dataset.drop = "after" in drop ? (drop.after ? "after" : "before") : "inside";
  const x = Math.max(box.left + 6, Math.min(d.x, box.right - d.preview!.offsetWidth - 6));
  d.preview!.style.transform = `translate3d(${x}px, ${d.y - 48}px, 0)`;
}

export function useSessionDrag(p: TreeProject, move: (op: NonNullable<ReturnType<typeof sessionMove>>) => void) {
  const drag = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  useLayoutEffect(() => () => {
    if (drag.current) clear(drag.current);
    drag.current = null;
  }, [p]);

  const finish = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    drag.current = null;
    d.x = e.clientX;
    d.y = e.clientY;
    const target = d.preview && e.type === "pointerup" && targetAt(d);
    clear(d);
    if (!target) return;
    const op = sessionMove(p, d.sid, target.drop);
    if (op) move(op);
  };

  return {
    onPointerDown(e: PointerEvent) {
      if (!e.isPrimary || e.button !== 0 || drag.current) return;
      suppressClick.current = false;
      const grip = (e.target as Element).closest<HTMLElement>(".grip");
      const source = grip?.closest<HTMLElement>("[data-session]");
      if (!grip || !source?.dataset.session) return;
      grip.setPointerCapture(e.pointerId);
      drag.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY,
        sid: source.dataset.session, source, project: source.closest<HTMLElement>(".project")!, list: source.closest<HTMLElement>(".list")! };
    },
    onPointerMove(e: PointerEvent) {
      const d = drag.current;
      if (!d || e.pointerId !== d.pointer) return;
      d.x = e.clientX;
      d.y = e.clientY;
      if (!d.preview) {
        if (Math.hypot(d.x - d.startX, d.y - d.startY) < 6) return;
        suppressClick.current = true;
        d.source.dataset.dragging = "true";
        d.preview = document.createElement("div");
        d.preview.className = "drag-preview";
        d.preview.setAttribute("aria-hidden", "true");
        d.preview.textContent = d.source.querySelector(".title")?.textContent ?? "移动会话";
        document.body.append(d.preview);
      }
      if (d.frame === undefined) d.frame = requestAnimationFrame(() => draw(d));
    },
    onPointerUp: finish,
    onPointerCancel: finish,
    onLostPointerCapture: finish,
    onClickCapture(e: MouseEvent) {
      if (!suppressClick.current || !e.detail) return;
      suppressClick.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
  };
}
