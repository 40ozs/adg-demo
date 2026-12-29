// Rendered placement of the header failure notices (fix c2): in a real, visible Chrome at 390, 768 and 1366 px, a forced 500 on the
// logout request (and a refused sign-in) must show its whole text inside the viewport, in the header, clear of the page title.
// Usage: ADG_URL=http://localhost:3300 [SHOT_DIR=...] node tests/browser/signout-notice.mjs     Exit 1 on any failed expectation.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { launch, sleep } from "./cdp.mjs";

const URL_ = process.env.ADG_URL ?? "http://localhost:3300";
const PROFILE = process.env.BROWSER_PROFILE ?? path.join(os.tmpdir(), "adg-browser-profile-signout");
const PORT = Number(process.env.BROWSER_PORT ?? 9702);
const SHOTS = process.env.SHOT_DIR;
fs.rmSync(PROFILE, { recursive: true, force: true });

let failures = 0;
const expect = (ok, what, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : " " + extra}`); if (!ok) failures++; };

/** Where the notice is and whether all of it shows: inside the viewport, inside the header, above the page h1, text not cut. */
const MEASURE = (selector) => `(() => {
  const n = document.querySelector(${JSON.stringify(selector)});
  if (!n || !n.textContent.trim()) return null;
  const r = n.getBoundingClientRect(), h = document.querySelector(".shell-header").getBoundingClientRect();
  const t = document.querySelector("main h1")?.getBoundingClientRect();
  return { text: n.textContent.trim(), left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: innerWidth, headerBottom: h.bottom, headerTop: h.top,
    h1Top: t ? t.top : null, cut: n.scrollWidth > n.clientWidth, docWide: document.documentElement.scrollWidth > innerWidth };
})()`;
const inside = (m) => m !== null && m.left >= 0 && m.right <= m.vw && !m.cut && !m.docWide && m.top >= m.headerTop && m.bottom <= m.headerBottom + 1 && (m.h1Top === null || m.bottom <= m.h1Top);

const b = await launch({ port: PORT, profile: PROFILE });
try {
  for (const [w, h, mobile] of [[390, 844, true], [768, 800, false], [1366, 768, false]]) {
    await b.viewport(w, h, mobile);
    await b.goto(URL_ + "/");
    await b.eval(`fetch("/api/auth/dev-login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:"admin"})}).then(r=>r.status)`);
    await b.goto(URL_ + "/risks");
    await b.waitFor(`document.querySelector(".shell-header .sign-out button")`);
    // Force a 500 on the logout request only.
    await b.eval(`(() => { const f = window.fetch; window.fetch = (u, o) => String(u?.url ?? u).includes("/api/auth/logout") ? Promise.resolve(new Response("{}", { status: 500 })) : f(u, o); })()`);
    await b.click(".shell-header .sign-out button");
    await b.waitFor(`document.querySelector(".sign-out-status")?.textContent.trim()`);
    await sleep(300);
    const m = await b.eval(MEASURE(".sign-out-status"));
    expect(m !== null && m.text === "Sign-out failed. You are still signed in. Try again.", `${w}: the whole sentence is shown`, JSON.stringify(m));
    expect(inside(m), `${w}: sign-out notice inside the viewport and the header, clear of the page title, text not cut`, JSON.stringify(m));
    if (SHOTS) await b.shot(path.join(SHOTS, `signout-notice-${w}.png`));
  }
  // A refused sign-in uses the persona error notice: the same placement.
  for (const [w, h, mobile] of [[390, 844, true], [768, 800, false], [1366, 768, false]]) {
    await b.viewport(w, h, mobile);
    await b.goto(URL_ + "/"); // a fresh page: the logout forced to fail above is not in place here
    await b.eval(`fetch("/api/auth/logout",{method:"POST"}).then(r=>r.status)`);
    await b.goto(URL_ + "/risks");
    await b.waitFor(`document.querySelector(".shell-header .persona select")`);
    await b.eval(`(() => { const f = window.fetch; window.fetch = (u, o) => String(u?.url ?? u).includes("/api/auth/dev-login") ? Promise.resolve(new Response(JSON.stringify({ detail: "That sign-in was refused. Try again in a moment, or choose another persona." }), { status: 403, headers: { "Content-Type": "application/json" } })) : f(u, o); })()`);
    await b.eval(`(() => { const s = document.querySelector(".shell-header .persona select"); const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set; set.call(s, s.options[1].value); s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await b.click(`.shell-header .persona button[type=submit]`);
    await b.waitFor(`document.querySelector(".persona-error")`);
    await sleep(300);
    const m = await b.eval(MEASURE(".persona-error"));
    expect(inside(m), `${w}: sign-in error notice inside the viewport and the header, clear of the page title, text not cut`, JSON.stringify(m));
    if (SHOTS) await b.shot(path.join(SHOTS, `signin-error-${w}.png`));
  }
} finally {
  await b.close();
}
console.log(failures === 0 ? "PASS: header failure notices are placed inside the viewport and the header at 390, 768 and 1366" : `FAILED: ${failures} expectation(s)`);
process.exit(failures === 0 ? 0 : 1);
