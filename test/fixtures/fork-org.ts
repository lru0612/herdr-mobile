import assert from "node:assert/strict";
import type { Service } from "../../server/service.ts";
import { ORG_DOC } from "../../server/org-store.ts";

/** One shared folder, backed only by this test's in-memory document. */
export async function forkFolder(svc: Service, parent: string) {
  const [project] = svc.projects;
  const call = svc.herdr.call.bind(svc.herdr);
  let doc = { version: 1, value: { projects: [project], org: { projects: { [project.key]: {
    folders: [{ id: "folder", name: "Folder", parentId: null }], placements: { [parent]: "folder" }, order: [],
  } } } } };
  svc.herdr.call = async (method, args: any, timeout) => {
    if (method !== "doc.get" && method !== "doc.set") return call(method, args, timeout);
    assert.equal(args.name, ORG_DOC);
    if (method === "doc.get") return doc;
    assert.equal(args.version, doc.version);
    doc = { version: doc.version + 1, value: args.value };
    return { version: doc.version };
  };
  await svc.loadOrgDoc();
  return () => svc.tree().projects[0].sessions.filter((s) => s.folderId === "folder").map((s) => s.id);
}
