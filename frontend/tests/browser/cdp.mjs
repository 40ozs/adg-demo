// Minimal Chrome DevTools Protocol driver on Node built-ins only (no new dependency): launches a VISIBLE Chrome
// with its own profile and debugging port, and offers the few operations the browser checks need.
import { spawn } from "node:child_process";
import fs from "node:fs";

const CHROME = process.env.CHROME_PATH ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launch({ port, profile, width = 1366, height = 768 }) {
  fs.mkdirSync(profile, { recursive: true });
  const proc = spawn(CHROME, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, `--window-size=${width},${height + 120}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: "ignore" });
  let targets;
  for (let i = 0; i < 100 && !targets; i++) {
    try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); } catch { await sleep(150); }
  }
  if (!targets) throw new Error("Chrome did not open its debugging port");
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  const waiters = [];
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id !== undefined) { const p = pending.get(msg.id); pending.delete(msg.id); if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result); }
    else for (const w of [...waiters]) if (w.method === msg.method) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg.params); }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => { const n = ++id; pending.set(n, { resolve, reject }); ws.send(JSON.stringify({ id: n, method, params })); });
  const once = (method) => new Promise((resolve) => waiters.push({ method, resolve }));
  await send("Page.enable");
  await send("Runtime.enable");
  const api = {
    send,
    async viewport(w, h, mobile = false) { await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile }); },
    async goto(url) { const loaded = once("Page.loadEventFired"); await send("Page.navigate", { url }); await loaded; await sleep(500); },
    async eval(expression) {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    async waitFor(expression, timeout = 15000) {
      const end = Date.now() + timeout;
      while (Date.now() < end) { if (await api.eval(`Boolean(${expression})`)) return true; await sleep(120); }
      throw new Error(`timed out waiting for: ${expression}`);
    },
    async center(selector) {
      const box = await api.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;e.scrollIntoView({block:"center"});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      if (!box) throw new Error(`no element ${selector}`);
      return box;
    },
    async hover(selector) { const { x, y } = await api.center(selector); await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }); await sleep(250); },
    async click(selector) {
      const { x, y } = await api.center(selector);
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      await sleep(250);
    },
    /** A real key event on the focused element (Tab moves focus, so the keyboard focus ring shows). */
    async key(key, code = key, vk = key === "Tab" ? 9 : 0) {
      for (const type of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: vk });
      await sleep(150);
    },
    /** Choose an option of a <select> by its visible text: set the value and fire the change event React listens to. */
    async choose(selector, label) {
      await api.eval(`(()=>{const s=document.querySelector(${JSON.stringify(selector)});s.focus();const o=[...s.options].find(o=>o.textContent.trim()===${JSON.stringify(label)});if(!o)throw new Error("no option "+${JSON.stringify(label)});Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,"value").set.call(s,o.value);s.dispatchEvent(new Event("change",{bubbles:true}))})()`);
      await sleep(250);
    },
    async theme(mode) { await api.eval(`localStorage.setItem("eui-theme-preference", ${JSON.stringify(mode)})`); await api.eval("location.reload()"); await sleep(1500); },
    async shot(file) { const r = await send("Page.captureScreenshot", { format: "png" }); fs.writeFileSync(file, Buffer.from(r.data, "base64")); },
    async close() { try { await send("Browser.close"); } catch { /* already closing */ } try { ws.close(); } catch { /* ignore */ } proc.kill(); },
    pid: proc.pid,
  };
  return api;
}
