import { useEffect, useState } from "react";
import { api } from "./api";
import { Brand } from "./ui";
import { Icon } from "./icons";

const command = "node bin/pair.mjs";

export function PairView({ onPaired }: { onPaired: () => void }) {
  const [code, setCode] = useState("");
  const [name, setName] = useState(() => /iPhone|iPad|Android/.exec(navigator.userAgent)?.[0] ?? "浏览器");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || code.length !== 8) return;
    setBusy(true);
    setErr("");
    try {
      await api("/api/pair", { body: { code, deviceName: name } });
      onPaired();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setErr("请长按命令手动复制");
    }
  }
  return (
    <form className="pair" onSubmit={submit}>
      <Brand />
      <h1>配对这台设备</h1>
      <p>在服务器的 <strong>herdr-mobile</strong> 项目目录运行下面的命令，获取一次性配对码。</p>
      <div className="command"><code>{command}</code>
        <button className="icon-btn" type="button" onClick={copy} aria-label={copied ? "已复制" : "复制命令"}><Icon name={copied ? "check" : "copy"} size={16} /></button>
      </div>
      <label>配对码 <span className="dim">5 分钟内有效</span>
        <input autoCapitalize="characters" spellCheck={false} autoComplete="one-time-code" placeholder="XXXX-XXXX" value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))} />
      </label>
      <label>设备名称<input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></label>
      {err && <div role="alert" className="error-box small">{err}</div>}
      <button className="btn primary" disabled={busy || code.length !== 8}>{busy ? "配对中…" : "配对"}</button>
    </form>
  );
}

function b64ToBytes(b64: string): Uint8Array {
  const s = atob(b64.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

export function SettingsView({ me }: { me: { device: { name: string }; pushKey: string } }) {
  const [pushState, setPushState] = useState("检查中…");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

  async function check() {
    if (!supported) return setPushState(/iPhone|iPad/.test(navigator.userAgent) ? "请先添加到主屏幕，再从主屏幕打开。" : "当前浏览器不支持推送。");
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    setPushState(sub ? "已开启" : Notification.permission === "denied" ? "请在系统设置里允许通知" : "未开启");
  }
  useEffect(() => {
    void check().catch(() => setPushState("无法读取通知状态"));
  }, []);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setMsg("");
    try {
      await fn();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function enable() {
    if (await Notification.requestPermission() !== "granted") return setMsg("没有获得通知权限");
    const reg = await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(me.pushKey) as BufferSource }));
    await api("/api/push/subscribe", { body: { subscription: sub.toJSON() } });
    await check();
  }
  async function disable() {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      await api("/api/push/unsubscribe", { body: { endpoint: sub.endpoint } });
      await sub.unsubscribe();
    }
    await check();
  }
  async function test() {
    const r = await api<{ sent: number; lastError: string | null }>("/api/push/test", { body: {} });
    setMsg(r.sent ? "测试通知已发送" : `发送失败${r.lastError ? `：${r.lastError}` : "，请重新开启通知"}`);
  }
  async function logout() {
    if (!confirm("退出后需要重新配对。确定？")) return;
    await api("/api/logout", { body: {} });
    location.reload();
  }

  return (
    <div className="settings">
      <h1>设置</h1>
      <section>
        <h2>通知</h2>
        <div className="setting-row">会话提醒 <span>{pushState}</span></div>
        <p>会话完成、出错或需要你处理时发送通知。</p>
        {supported && <div className="btns">
          <button className="btn" disabled={busy} onClick={() => run(enable)}>开启通知</button>
          <button className="btn" disabled={busy} onClick={() => run(test)}>测试</button>
          <button className="btn" disabled={busy} onClick={() => run(disable)}>关闭</button>
        </div>}
      </section>
      <section>
        <h2>设备</h2>
        <div className="setting-row">当前设备 <span>{me.device.name}</span></div>
        <div className="setting-row">服务地址 <span>{location.host}</span></div>
        <button className="btn danger" disabled={busy} onClick={() => run(logout)}>退出配对</button>
      </section>
      {msg && <p role="status">{msg}</p>}
    </div>
  );
}
