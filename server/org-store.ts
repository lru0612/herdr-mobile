// Organization data in the herdr-core document `pi.org` (M3). Writes are
// operations: doc.get → apply → doc.set with the version, retried on conflict,
// so two writers (desktop and phone) both keep their changes. Shared by the
// service and bin/org.mjs (which the desktop mod runs over `exec`).

import fs from "node:fs";
import { normalize, withOp } from "../org-core/org.js";

export const ORG_DOC = process.env.HERDR_MOBILE_ORG_DOC || "pi.org";
const MAX_TRIES = 5;

export type Call = (method: string, params: Record<string, unknown>) => Promise<any>;
export interface OrgDoc {
  version: number;
  value: { version: 1; machine?: string; updatedAtMs?: number; projects: any[]; org: any; [k: string]: unknown } | null;
}

/** The first value of pi.org: what the desktop last pushed to org.json. */
export function importFromOrgJson(file: string): OrgDoc["value"] {
  let raw: any = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  return {
    ...raw,
    version: 1,
    projects: Array.isArray(raw?.projects) ? raw.projects : [],
    org: normalize(raw?.org),
    updatedAtMs: Date.now(),
    importedFrom: "org.json",
  };
}

export async function getOrg(call: Call, doc = ORG_DOC): Promise<OrgDoc> {
  const r = await call("doc.get", { name: doc });
  return { version: Number(r?.version) || 0, value: r?.value && typeof r.value === "object" ? r.value : null };
}

/** Read pi.org; when it was never written (or deleted), seed it from org.json. */
export async function getOrInitOrg(call: Call, orgJson: string, doc = ORG_DOC): Promise<OrgDoc> {
  for (let i = 0; i < MAX_TRIES; i++) {
    const cur = await getOrg(call, doc);
    if (cur.value) return cur;
    const value = importFromOrgJson(orgJson);
    try {
      const r = await call("doc.set", { name: doc, value, version: cur.version });
      return { version: r.version, value };
    } catch (e: any) {
      if (e?.kind !== "conflict") throw e;
    }
  }
  throw new Error("pi.org: too many concurrent writes");
}

/** Apply one operation with compare-and-set. Returns the new document, or the error and the current one. */
export async function applyOrgOp(call: Call, op: unknown, orgJson: string, doc = ORG_DOC): Promise<{ doc: OrgDoc; error: string | null }> {
  for (let i = 0; i < MAX_TRIES; i++) {
    const cur = await getOrInitOrg(call, orgJson, doc);
    const { org, error } = withOp(normalize(cur.value!.org), op);
    if (error) return { doc: cur, error };
    const value = { ...cur.value!, org, updatedAtMs: Date.now() };
    try {
      const r = await call("doc.set", { name: doc, value, version: cur.version });
      return { doc: { version: r.version, value }, error: null };
    } catch (e: any) {
      if (e?.kind !== "conflict") throw e;
    }
  }
  throw new Error("pi.org: too many concurrent writes");
}

/** Replace the project list (desktop sends it when its project settings change). */
export async function setProjects(call: Call, projects: unknown, orgJson: string, doc = ORG_DOC): Promise<OrgDoc> {
  if (!Array.isArray(projects)) throw new Error("projects must be an array");
  const clean = projects
    .filter((p) => p && typeof p.key === "string" && typeof p.path === "string")
    .slice(0, 500)
    .map((p) => ({ ...p, name: String(p.name ?? p.path.split("/").pop()), order: Number(p.order) || 0, pinned: Boolean(p.pinned) }));
  for (let i = 0; i < MAX_TRIES; i++) {
    const cur = await getOrInitOrg(call, orgJson, doc);
    const value = { ...cur.value!, projects: clean, updatedAtMs: Date.now() };
    try {
      const r = await call("doc.set", { name: doc, value, version: cur.version });
      return { version: r.version, value };
    } catch (e: any) {
      if (e?.kind !== "conflict") throw e;
    }
  }
  throw new Error("pi.org: too many concurrent writes");
}
