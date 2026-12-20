#!/usr/bin/env node
// Organization data in herdr-core's `pi.org` document, for the desktop mod:
//
//   node bin/org.mjs get                    → {"version":N,"value":{…}}
//   node bin/org.mjs apply '<op json>'      → {"version":N,"value":{…}} or {"error":"…","version":N,"value":{…}}
//   node bin/org.mjs projects '<json list>' → {"version":N,"value":{…}}
//
// The desktop's exec() has no stdin, so JSON travels in argv (Chinese names
// survive). `get` seeds pi.org from org.json the first time.
import path from "node:path";
import { HcConnection } from "../server/hc.ts";
import { HC_BIN, STATE_DIR } from "../server/config.ts";
import { applyOrgOp, getOrInitOrg, setProjects } from "../server/org-store.ts";

const [cmd, arg] = process.argv.slice(2);
const orgJson = path.join(STATE_DIR, "org.json");
const hc = new HcConnection({ bin: HC_BIN, name: "org-cli" });
const call = (method, params) => hc.call(method, params, 15000);

function out(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj) + "\n");
  hc.close();
  process.exit(code);
}

try {
  hc.start();
  if (cmd === "get") out(await getOrInitOrg(call, orgJson));
  else if (cmd === "apply") {
    const op = JSON.parse(arg ?? "");
    const { doc, error } = await applyOrgOp(call, op, orgJson);
    out(error ? { error, ...doc } : doc, error ? 2 : 0);
  } else if (cmd === "projects") out(await setProjects(call, JSON.parse(arg ?? ""), orgJson));
  else out({ error: "usage: org.mjs get | apply '<op json>' | projects '<json list>'" }, 64);
} catch (e) {
  out({ error: String(e?.message ?? e) }, 1);
}
