// Visible-UI persona sign-in (owner decision, shell and sign-in): from the ROOT URL, in a real visible Chrome with a fresh
// profile, using only real clicks: choose a persona in the header, Sign in, see "Signed in as", Sign out, choose a second persona,
// Sign in, see it, Sign out. No cookie, token or API call is injected. Exit 1 on any failed expectation.
// Usage: ADG_URL=http://localhost:3300 [SHOT_DIR=...] node tests/browser/persona-signin.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { launch } from "./cdp.mjs";

const URL_ = process.env.ADG_URL ?? "http://localhost:3300";
const PROFILE = process.env.BROWSER_PROFILE ?? path.join(os.tmpdir(), "adg-browser-profile-persona");
const PORT = Number(process.env.BROWSER_PORT ?? 9702);
const SHOTS = process.env.SHOT_DIR;
fs.rmSync(PROFILE, { recursive: true, force: true });

let failures = 0;
const expect = (ok, what) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failures++; };
const header = (b) => b.eval(`document.querySelector(".shell-header .persona")?.innerText ?? ""`);
const shot = async (b, name) => { if (SHOTS) await b.shot(path.join(SHOTS, name)); };

const b = await launch({ port: PORT, profile: PROFILE });
try {
  await b.viewport(1366, 768);
  await b.goto(URL_ + "/");

  // Signed out: CSW's wording, the sidebar, and the card.
  await b.waitFor(`document.querySelector(".shell-header .persona select")`);
  expect((await header(b)).includes("Not signed in"), 'header says "Not signed in"');
  expect(await b.eval(`document.querySelector(".shell-header label.visually-hidden")?.textContent === "Demo persona"`), 'visually hidden label "Demo persona"');
  expect(await b.eval(`document.querySelector(".shell-header .persona select option")?.textContent === "Choose a demo persona"`), 'first option is "Choose a demo persona"');
  expect(await b.eval(`document.querySelector(".shell-header .persona button[type=submit]")?.disabled === true`), "Sign in is disabled until a persona is chosen");
  expect(await b.eval(`!!document.querySelector(".shell-nav a[aria-current=page]")?.textContent.includes("Overview")`), "the sidebar is visible while signed out, Overview first");
  expect(await b.eval(`document.querySelector("main .card")?.innerText.includes("Sign in to view the overview") && document.querySelector("main .card").innerText.includes("Choose a demo persona in the header to sign in.")`), 'main shows the card "Sign in to view the overview" / "Choose a demo persona in the header to sign in."');
  expect(await b.eval(`document.querySelectorAll("main a[href='/login'], main button").length === 0`), "no second Sign in button or /login link in the page body");
  await shot(b, "persona-1-signed-out.png");

  for (const [step, option, name] of [[1, "Development Viewer (Viewer)", "Development Viewer"], [2, "Development Auditor (Auditor)", "Development Auditor"]]) {
    await b.choose(".shell-header .persona select", option);
    await b.click(".shell-header .persona button[type=submit]");
    await b.waitFor(`document.querySelector(".shell-header .persona")?.innerText.includes("Signed in as")`);
    const text = await header(b);
    expect(text.includes(`Signed in as ${name}`) && text.includes(option.match(/\((.*)\)/)[1]), `signed in as ${option}: "${text.replace(/\s+/g, " ").trim()}"`);
    await b.waitFor(`document.querySelector("main h1")?.textContent === "Overview" && !document.querySelector("main .signed-out")`);
    expect(await b.eval(`document.querySelectorAll(".shell-nav a").length > 5`), "the sidebar lists the sections this account can open");
    await shot(b, `persona-${step + 1}-signed-in-${name.split(" ")[1].toLowerCase()}.png`);
    if (step === 1) {
      // Owner correction j: a failed logout must not report success. The page's own fetch is made to answer 500 once (a
      // route interception in the page), then the real Sign out is used.
      await b.eval(`window.__realFetch = window.fetch; window.fetch = (u, o) => String(u).includes("/api/auth/logout") ? Promise.resolve(new Response("{}", { status: 500 })) : window.__realFetch(u, o)`);
      await b.click(".shell-header .persona button");
      await b.waitFor(`document.querySelector(".shell-header .sign-out-status")?.textContent.includes("Sign-out failed")`);
      const failed = await b.eval(`({ text: document.querySelector(".shell-header .sign-out-status").textContent, live: document.querySelector(".shell-header .sign-out-status").getAttribute("aria-live"), signedIn: document.querySelector(".shell-header .persona").innerText.includes("Signed in as") })`);
      expect(failed.text === "Sign-out failed. You are still signed in. Try again." && failed.live === "polite" && failed.signedIn, `failed logout: stays signed in and says "${failed.text}" in a polite live region`);
      await shot(b, "persona-signout-failed.png");
      await b.eval(`window.fetch = window.__realFetch`);
    }
    await b.click(".shell-header .persona button");
    await b.waitFor(`document.querySelector(".shell-header .persona select")`);
    expect((await header(b)).includes("Not signed in"), `Sign out returns the header to "Not signed in" (step ${step})`);
  }
  expect(await b.eval(`!!document.querySelector("main .signed-out")`), "after the last Sign out the page is the signed-out card again");
  await shot(b, "persona-4-signed-out-again.png");
} finally {
  await b.close();
}
console.log(failures === 0 ? "PASS: persona sign-in, switch of user and sign-out from the root URL" : `FAILED: ${failures} expectation(s)`);
process.exit(failures === 0 ? 0 : 1);
