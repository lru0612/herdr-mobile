#!/usr/bin/env node
// Print a one-time pairing code (8 characters, 5 minutes). Only its hash is
// stored; the running service checks it when the phone submits the code.
import { createPairing } from "../server/auth.ts";
import { STATE_DIR } from "../server/config.ts";

const { code, expiresAt } = createPairing(STATE_DIR);
const pretty = `${code.slice(0, 4)}-${code.slice(4)}`;
console.log(`配对码：${pretty}（${new Date(expiresAt).toLocaleTimeString()} 前有效，只能用一次）`);
