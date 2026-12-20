// Stand-in for the desktop's "herdr" module: shared() / setShared() in memory.
const store = new Map();
export const shared = (k) => (store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : null);
export const setShared = (k, v) => store.set(k, JSON.parse(JSON.stringify(v)));
export const exec = async () => ({ code: 1, stdout: "", stderr: "stub" });
export const __reset = () => store.clear();
