// herdr-mobile (M3): send organization operations to the machines that own the
// projects and pull their pi.org back. Used by main.js; no other dependencies
// than exec() from "herdr".
//
// A machine is "switched" when projects.json lists it under `orgServer`
// (machine name → path of herdr-mobile's bin/org.mjs there). For those
// machines pushOrg() stops; everything goes through org.mjs.

import { exec } from "herdr";

const machineOf = (key) => {
  const at = String(key ?? "").indexOf(":");
  return at < 0 ? "" : String(key).slice(0, at);
};

export class OrgRemote {
  /**
   * @param {Record<string,string>} servers machine → absolute path of bin/org.mjs
   * @param {{ owner?: (sid: string) => string|null, onPart?: (machine: string, value: any, version: number) => void, onError?: (msg: string|null) => void }} hooks
   */
  constructor(servers, hooks = {}) {
    this.servers = servers ?? {};
    this.hooks = hooks;
    this.queues = new Map(); // machine → ops not yet confirmed
    this.busy = new Set();
    this.versions = new Map(); // machine → pi.org version last seen
  }

  switched(machine) {
    return Object.prototype.hasOwnProperty.call(this.servers, machine ?? "");
  }

  /** Which machines an op goes to: the project's; ops without a project go to every switched machine. */
  targets(op) {
    if (op.key) return this.switched(machineOf(op.key)) ? [machineOf(op.key)] : [];
    const owner = op.sid ? this.hooks.owner?.(op.sid) : null;
    if (owner !== null && owner !== undefined) return this.switched(owner) ? [owner] : [];
    return Object.keys(this.servers);
  }

  enqueue(op) {
    for (const m of this.targets(op)) {
      if (!this.queues.has(m)) this.queues.set(m, []);
      this.queues.get(m).push(op);
    }
  }

  /** Ops still waiting for a machine, to re-apply locally after replacing its part. */
  pending(machine) {
    return [...(this.queues.get(machine) ?? [])];
  }

  async run(machine, args) {
    const r = await exec("node", [this.servers[machine], ...args], { ...(machine ? { on: machine } : {}), timeout: 30000 });
    let out = null;
    try { out = JSON.parse(r.stdout); } catch {}
    if (!out) throw new Error((r.stderr || r.stdout || `exit ${r.code}`).trim().split("\n").pop());
    return out;
  }

  /** Send queued ops in order, one machine at a time; stop a machine's queue at the first transport failure. */
  async flush() {
    const errors = [];
    for (const [machine, queue] of this.queues) {
      if (this.busy.has(machine) || !queue.length) continue;
      this.busy.add(machine);
      try {
        while (queue.length) {
          const out = await this.run(machine, ["apply", JSON.stringify(queue[0])]);
          queue.shift(); // applied, or refused as stale (out.error): either way it is done
          if (out.error) errors.push(`${machine}: ${out.error}`);
          if (out.value) this.accept(machine, out.value, out.version);
        }
      } catch (e) {
        errors.push(`${machine}: ${String(e?.message ?? e)}`);
      } finally {
        this.busy.delete(machine);
      }
    }
    this.hooks.onError?.(errors.length ? errors.join("; ") : null);
  }

  /** Every 20 s: read each switched machine's pi.org; a new version replaces that machine's part. */
  async pull() {
    for (const machine of Object.keys(this.servers)) {
      if (this.busy.has(machine) || this.queues.get(machine)?.length) continue; // flush first
      try {
        const out = await this.run(machine, ["get"]);
        if (out.value) this.accept(machine, out.value, out.version);
      } catch (e) {
        this.hooks.onError?.(`${machine}: ${String(e?.message ?? e)}`);
      }
    }
  }

  accept(machine, value, version) {
    if (this.versions.get(machine) === version) return;
    this.versions.set(machine, version);
    this.hooks.onPart?.(machine, value, version);
  }

  /** The project list for a machine changed in this window (add, hide, pin, reorder). */
  async sendProjects(machine, projects) {
    if (!this.switched(machine)) return;
    const out = await this.run(machine, ["projects", JSON.stringify(projects)]);
    if (out.value) this.accept(machine, out.value, out.version);
  }
}
