import { useDesktop } from "./ui";

const paths = {
  sidebar: "M4 3.5h16a1 1 0 0 1 1 1v15a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1ZM9 4v16",
  attach: "m20 11-9 9a6 6 0 0 1-8-8L13 2a4 4 0 0 1 6 6L9 18a2 2 0 0 1-3-3l9-9",
  arrowUp: "M12 20V4m-7 7 7-7 7 7",
  search: "M20 20l-4.7-4.7M17.4 10.4a7 7 0 1 1-14 0 7 7 0 1 1 14 0Z",
  activity: "M2 12h4V6h3v12h4V9h3v3h6",
  photo: "M4 4h16v2h2v12h-2v2H4v-2H2V6h2zM3 16h3v-3h3v-3h3v3h3v3h2v-2h2v-2h2M16 8h1v1h-1z",
  branch: "M6 4v10a4 4 0 0 0 4 4h8M6 6h12M15 15l3 3-3 3",
  fork: "M6 3v12M9 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM21 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM18 9a9 9 0 0 1-9 9",
  rewind: "M9 13.5 4.5 9 9 4.5M5 9h9.5a5 5 0 0 1 0 10H10",
  panel: "M5 3.5h14A2.5 2.5 0 0 1 21.5 6v12a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 18V6A2.5 2.5 0 0 1 5 3.5ZM3 14h18",
  server: "M4 3.5h16q1.5 0 1.5 1.5v4q0 1.5-1.5 1.5H4Q2.5 10.5 2.5 9V5q0-1.5 1.5-1.5Zm0 10h16q1.5 0 1.5 1.5v4q0 1.5-1.5 1.5H4q-1.5 0-1.5-1.5v-4q0-1.5 1.5-1.5Z",
  tree: "M2 5h8v2h10v2h2v9h-2v2H4v-2H2ZM3 10h18",
  command: "m4 5 7 7-7 7m9 0h8",
  document: "M5 2.5h9l5 5v14H5zM14 3v5h5M8.5 12h7M8.5 16h5",
  pencil: "m4 15 12-12 5 5-12 12-6 1zM13 6l5 5M4 15l5 5",
  checklist: "m2 6 2 2 4-4m3 2h10M2 13l2 2 4-4m3 2h10M3 20h3m5 0h10",
  globe: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM3 12h18M12 3c-5 4-5 14 0 18 5-4 5-14 0-18Z",
  sparkle: "M10 3v4H8v2H6v2H2v2h4v2h2v2h2v4h2v-4h2v-2h2v-2h3v-2h-3V9h-2V7h-2V3zM19 2v5m-2-3h5",
  spaces: "M9 3h6v2h4v2h3v1h-3v2h-4v2H9v-2H5V8H2V7h3V5h4zM2 12h3v2h4v2h6v-2h4v-2h3M2 16h3v2h4v2h6v-2h4v-2h3",
  settings: "M9.4 4.6 10 2.4h4l.6 2.2 2.1 1.2 2.2-.5 2 3.4-1.6 1.7v3.1l1.6 1.8-2 3.4-2.2-.5-2.1 1.2-.6 2.2h-4l-.6-2.2-2.1-1.2-2.2.5-2-3.4 1.6-1.8v-3.1L3.1 8.7l2-3.4 2.2.5zM15.3 12a3.3 3.3 0 1 1-6.6 0 3.3 3.3 0 1 1 6.6 0Z",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 6.8V12l3.5 2.2",
  pin: "m6 3 12 0-2 3v5l3 3v1H5v-1l3-3V6ZM12 15v6",
  archive: "M3 4h18v4H3zM5 8v12h14V8M10 12h4",
  more: "M5 12h.1m6.9 0h.1m6.9 0h.1",
  plus: "M5 12h14M12 5v14",
  close: "m6 6 12 12M6 18 18 6",
  chevron: "m9 5 7 7-7 7",
  collapse: "m6 4 6 6 6-6M6 20l6-6 6 6",
  expand: "m6 9 6-6 6 6M6 15l6 6 6-6",
  up: "M5 11h2V9h2V7h2V5h2v2h2v2h2v2h2M12 5v15",
  backspace: "M22 5H9v2H7v2H5v2H3v2h2v2h2v2h2v2h13zM12 9l6 6m0-6-6 6",
  check: "m4 12 5 5L20 6",
  terminal: "M4 4.5h16q2 0 2 2v11q0 2-2 2H4q-2 0-2-2v-11q0-2 2-2ZM6 9l3 3-3 3m6 0h5",
  chat: "M4 4h16q1 0 1 1v12q0 1-1 1H9l-5 3v-3H3V5q0-1 1-1Z",
  copy: "M8 8h12v13H8zM4 16H3V3h12v1",
};

// Smooth outlines for the desktop web, where the phone's stepped glyphs render unevenly at small sizes.
const smooth: Partial<Record<keyof typeof paths, string>> = {
  tree: "M4 6h16M4 12h16M4 18h10",
  spaces: "M12 3 3 8v8l9 5 9-5V8zM3 8l9 5 9-5M12 13v8",
  sparkle: "M12 3.5 14 10l6.5 2-6.5 2-2 6.5-2-6.5L3.5 12 10 10z",
  activity: "M3 12h4l3-7 4 14 3-7h4",
  photo: "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15.5 8.5h.01",
  up: "M12 20V4m-6 6 6-6 6 6",
  backspace: "M9 5h11a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H9l-6-7zM12 9l6 6m0-6-6 6",
};

export function Icon({ name, size = 18, className }: { name: keyof typeof paths; size?: number; className?: string }) {
  const desktop = useDesktop();
  const pixel = ["tree", "spaces", "sparkle", "activity", "photo", "up", "backspace"].includes(name);
  const d = desktop && smooth[name] || paths[name];
  const sharp = pixel && !desktop;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={name === "more" ? 2.6 : sharp ? 2 : 1.7} strokeLinecap={sharp ? "square" : "round"} strokeLinejoin={sharp ? "miter" : "round"} className={className} aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export function FolderIcon({ open, nested = false }: { open: boolean; nested?: boolean }) {
  const desktop = useDesktop();
  if (desktop) {
    const s = nested ? 15 : 17;
    return <svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={open ? "M3 7a2 2 0 0 1 2-2h4l2 2h5a2 2 0 0 1 2 2v1M3 7v11a2 2 0 0 0 2 2h13l3-10H6L3 20" : "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"} />
    </svg>;
  }
  return <svg width={nested ? 17 : 20} height={nested ? 17 : 20} viewBox="0 0 20 20" shapeRendering="crispEdges" aria-hidden="true">
    <path fill="#3c7391" d="M1 4h1V3h6v1h2v1h8v1h1v10h-1v1H2v-1H1z" />
    <path fill="#a8cddb" d="M2 4h6v1h2v1h8v9H2z" />
    <path fill="#eef7f3" d="M3 7h14v6H3z" />
    <path fill="#3c7391" d={open ? "M4 8h16v4h-1v3h-1v1H2v-4h1V9h1z" : "M1 8h18v8H1z"} />
    <path fill={open ? "#c6e0e6" : "#d4e9ec"} d={open ? "M5 9h14v3h-1v3h-1v1H3v-4h1v-2h1z" : "M2 9h16v7H2z"} />
  </svg>;
}

export function Chevron({ open }: { open: boolean }) {
  return <Icon name="chevron" size={13} className={open ? "chevron open" : "chevron"} />;
}

export function AgentIcon({ kind }: { kind: string }) {
  const desktop = useDesktop();
  if (kind === "antigravity" || kind === "agy" || kind === "gemini") {
    if (!desktop) return <span className="spectrum" role="img" aria-label={kind} />;
    return <svg className="agy-mark" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" role="img" aria-label={kind}>
      <path d="M2.5 12 7 2l4.5 10M4.3 8.5h5.4" />
    </svg>;
  }
  if (kind !== "pi") return <span className="agent-kind">{kind}</span>;
  if (desktop) return <svg className="pi-mark" width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" role="img" aria-label="Pi">
    <path d="M2 4.5h10M5 4.5v7M9 4.5v5.5" />
  </svg>;
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" role="img" aria-label="Pi">
      <path fillRule="evenodd" d="M1 1h9v6h3v6h-3V9H4v4H1Zm3 3v2h3V4Z" />
    </svg>
  );
}
