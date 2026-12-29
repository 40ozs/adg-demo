// Rendered colour test (owner decision B, item 5): in a real, visible Chrome, in Light and in Dark, the computed colour of
// every checked part of the shell and of the Users list must equal its token in tests/fixtures/ebm-design-tokens.json.
// Exit 1 on any difference. Usage: ADG_URL=http://localhost:3300 node tests/browser/colours-rendered.mjs
// Signs in with the app's own development login (same-origin fetch from the page; this test is about colour, not sign-in).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { launch } from "./cdp.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const tokens = JSON.parse(fs.readFileSync(path.join(here, "../fixtures/ebm-design-tokens.json"), "utf8"));
const URL_ = process.env.ADG_URL ?? "http://localhost:3300";
const PROFILE = process.env.BROWSER_PROFILE ?? path.join(os.tmpdir(), "adg-browser-profile-colours");
const PORT = Number(process.env.BROWSER_PORT ?? 9702);

const at = (theme, route) => route.split(".").reduce((node, key) => node[key], tokens.color[theme]);
const hex = (rgb) => {
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(rgb);
  if (!m) return rgb;
  if (m[4] !== undefined && Number(m[4]) === 0) return "transparent";
  return "#" + [m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, "0")).join("").toUpperCase();
};

// [name, selector, css property, token route, state]
const CHECKS = [
  ["header background", ".shell-header", "backgroundColor", "header.bg"],
  ["header text", ".shell-header .brand", "color", "header.ink"],
  ["sidebar background", ".shell-nav", "backgroundColor", "surface"],
  ["sidebar divider", ".shell-nav", "borderRightColor", "border"],
  ["nav current: background", ".shell-nav a[aria-current=page]", "backgroundColor", "selected"],
  ["nav current: text", ".shell-nav a[aria-current=page]", "color", "interaction"],
  ["nav current: marker", ".shell-nav a[aria-current=page]", "borderLeftColor", "selectedMarker"],
  ["nav idle text", ".shell-nav a:not([aria-current])", "color", "ink"],
  ["nav hover: background", ".shell-nav a:not([aria-current])", "backgroundColor", "surfaceSubtle", "hover"],
  ["nav hover: text", ".shell-nav a:not([aria-current])", "color", "linkOnRaised", "hover"],
  ["page background", "body", "backgroundColor", "canvas"],
  ["main text", "body", "color", "ink"],
  ["panel background", "[data-probe=panel]", "backgroundColor", "surface"],
  ["panel border", "[data-probe=panel]", "borderTopColor", "border"],
  ["secondary text", "[data-probe=muted]", "color", "muted"],
  ["link", "[data-probe=link]", "color", "interaction"],
  ["primary button background", "[data-probe=primary]", "backgroundColor", "primary.bg"],
  ["primary button text", "[data-probe=primary]", "color", "primary.fg"],
  ["primary button hover", "[data-probe=primary]", "backgroundColor", "primary.hover", "hover"],
  ["secondary button background", "[data-probe=button]", "backgroundColor", "surface"],
  ["secondary button border", "[data-probe=button]", "borderTopColor", "borderStrong"],
  ["input border", "[data-probe=input]", "borderTopColor", "borderStrong"],
  ["table header background", "main thead th", "backgroundColor", "surfaceSubtle"],
  ["table header text", "main thead th", "color", "muted"],
  ["table row text", "main tbody td", "color", "ink"],
  ["table row hover: background", "main tbody td", "backgroundColor", "rowHover", "hover"],
  ["status success text", "[data-probe=ok]", "color", "status.success.fg"],
  ["status danger text", "[data-probe=bad]", "color", "status.danger.fg"],
  ["status warning text", "[data-probe=warn]", "color", "status.warning.fg"],
  ["status unknown text", "[data-probe=unknown]", "color", "unknown"],
  ["banner warning background", "[data-probe=banner-warn]", "backgroundColor", "status.warning.bg"],
  ["banner error background", "[data-probe=banner-bad]", "backgroundColor", "status.danger.bg"],
  ["banner error text", "[data-probe=banner-bad]", "color", "status.danger.fg"],
  ["banner error left bar", "[data-probe=banner-bad]", "borderLeftColor", "status.danger.fg"],
  ["banner info background", "[data-probe=banner-info]", "backgroundColor", "status.info.bg"],
  ["focus ring", "[data-probe=input]", "outlineColor", "focus", "focus", "[data-probe=button]"],
  ["focus ring inside the header", ".shell-header .brand + *", "outlineColor", "header.focus", "focus", ".shell-header .brand"],
  ["breadcrumb current item", "[data-probe=crumb-current]", "color", "ink"],
  ["breadcrumb link", "[data-probe=crumb-link]", "color", "interaction"],
  ["table background (a panel)", "[data-probe=tbl]", "backgroundColor", "surface"],
  ["link in the table header row", "[data-probe=thlink]", "color", "linkOnRaised"],
  ["link on a hovered row", "[data-probe=rowlink]", "color", "linkOnRaised", "hover"],
  ["header Sign in edge", "[data-probe=hdr-primary]", "borderTopColor", "header.ink"],
  ["header Sign in background", "[data-probe=hdr-primary]", "backgroundColor", "primary.bg"],
  ["header Sign in edge on hover", "[data-probe=hdr-primary]", "borderTopColor", "header.ink", "hover"],
  ["focus ring on a header link", ".shell-header .brand", "outlineColor", "header.focus", "focus", ".eui-skip-link"],
  ...["danger", "warning", "success", "info", "neutral"].flatMap((tone) => {
    return [["text", "color", "fg"], ["background", "backgroundColor", "bg"], ["border", "borderTopColor", "border"]].map(([what, prop, part]) => [`chip ${tone} ${what}`, `[data-probe=chip-${tone}]`, prop, `status.${tone}.${part}`]);
  }),
  ["chip (plain badge) uses the neutral set: text", "[data-probe=chip-plain]", "color", "status.neutral.fg"],
  ["chip (plain badge) uses the neutral set: background", "[data-probe=chip-plain]", "backgroundColor", "status.neutral.bg"],
  ["chip (deny) uses the danger set: border", "[data-probe=chip-deny]", "borderTopColor", "status.danger.border"],
  ...(process.env.EXTRA_CHECKS ? JSON.parse(fs.readFileSync(process.env.EXTRA_CHECKS, "utf8")) : []),
];

const PROBES = `(()=>{const m=document.querySelector("main")||document.body;const d=document.createElement("div");d.id="colour-probes";d.innerHTML=
'<div class="card" data-probe="panel">panel</div><p class="muted" data-probe="muted">muted</p><a href="#" data-probe="link">link</a>'+
'<button type="button" class="button button-primary" data-probe="primary">primary</button><button type="button" data-probe="button">button</button><input type="search" data-probe="input" aria-label="probe">'+
'<span class="status-ok" data-probe="ok">ok</span><span class="status-bad" data-probe="bad">bad</span><span class="status-warn" data-probe="warn">warn</span><span class="muted" data-probe="unknown">unknown</span>'+
'<nav class="breadcrumb"><ol><li><a href="#" data-probe="crumb-link">a</a></li><li><span aria-current="page" data-probe="crumb-current">b</span></li></ol></nav>'+
'<table data-probe="tbl"><thead><tr><th><a href="#" data-probe="thlink">h</a></th></tr></thead><tbody><tr><td><a href="#" data-probe="rowlink">r</a></td></tr></tbody></table>'+
'<span class="badge status-bad" data-probe="chip-danger">x</span><span class="badge status-warn" data-probe="chip-warning">x</span><span class="badge status-ok" data-probe="chip-success">x</span><span class="badge status-info" data-probe="chip-info">x</span><span class="badge status-neutral" data-probe="chip-neutral">x</span><span class="badge" data-probe="chip-plain">x</span><span class="badge badge-deny" data-probe="chip-deny">x</span>'+
'<div class="banner banner-warning" data-probe="banner-warn">w</div><div class="banner banner-error" data-probe="banner-bad">e</div><div class="banner banner-info" data-probe="banner-info">i</div>';
if(document.getElementById("colour-probes"))document.getElementById("colour-probes").remove();m.appendChild(d);
const h=document.querySelector(".shell-header .header-controls");if(h&&!h.querySelector("[data-probe=hdr-primary]")){const x=document.createElement("button");x.type="button";x.className="button button-primary";x.setAttribute("data-probe","hdr-primary");x.textContent="Sign in";h.appendChild(x)}})()`;

const b = await launch({ port: PORT, profile: PROFILE });
let failures = 0;
let checked = 0;
try {
  await b.viewport(1366, 768);
  await b.goto(URL_ + "/");
  const status = await b.eval(`fetch("/api/auth/dev-login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:"admin"})}).then(r=>r.status)`);
  if (status !== 200) throw new Error(`development sign-in answered ${status}`);
  for (const theme of ["light", "dark"]) {
    await b.goto(URL_ + "/identities/users");
    await b.theme(theme);
    await b.waitFor(`document.documentElement.dataset.euiTheme==="${theme}"`);
    await b.waitFor(`document.querySelector("main tbody td")`, 30000);
    await b.eval(PROBES);
    for (const [name, selector, prop, route, state, before] of CHECKS) {
      if (state === "hover") await b.hover(selector);
      else await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
      if (state === "focus") {
        // Real keyboard focus: focus the element before it, press Tab, and read the element that received focus.
        await b.eval(`document.querySelector(${JSON.stringify(before)}).focus()`);
        await b.key("Tab");
      }
      const got = await b.eval(state === "focus"
        ? `(()=>{const e=document.activeElement;return e&&e.matches(":focus-visible")?getComputedStyle(e)[${JSON.stringify(prop)}]:"<not focus-visible>"})()`
        : `(()=>{const e=document.querySelector(${JSON.stringify(selector)});return e?getComputedStyle(e)[${JSON.stringify(prop)}]:"<no element>"})()`);
      const want = at(theme, route).toUpperCase();
      checked++;
      if (hex(got) !== want) { failures++; console.log(`FAIL ${theme} ${name}: ${selector} ${prop} = ${hex(got)} (want ${want}, token ${route})`); }
    }
    // The one frame of an error, refusal or not-found box (final fixes, c): a 4px bar on the left, no other edge, square, 6px 12px.
    const frame = await b.eval(`(()=>{const c=getComputedStyle(document.querySelector("[data-probe=banner-bad]"));return [c.borderTopWidth,c.borderRightWidth,c.borderBottomWidth,c.borderLeftWidth,c.borderTopLeftRadius,c.paddingTop,c.paddingLeft,c.marginTop].join(" ")})()`);
    checked++;
    if (frame !== "0px 0px 0px 4px 0px 6px 12px 12px") { failures++; console.log(`FAIL ${theme} error box frame: ${frame} (want 0px 0px 0px 4px 0px 6px 12px 12px)`); }
    // The page must not draw a colour outside the token set anywhere in the viewport's header, sidebar or main.
    const tokenSet = JSON.stringify([...new Set(JSON.stringify(tokens.color[theme]).match(/#[0-9A-Fa-f]{6}/g).map((c) => c.toUpperCase()))]);
    const strays = await b.eval(`(()=>{const ok=new Set(${tokenSet});const bad=new Set();const hx=(c)=>{const m=/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/.exec(c);if(!m||(m[4]!==undefined&&Number(m[4])===0))return null;return "#"+[m[1],m[2],m[3]].map(n=>Number(n).toString(16).padStart(2,"0")).join("").toUpperCase()};for(const e of document.querySelectorAll(".shell-header, .shell-header *, .shell-nav, .shell-nav *, main, main *")){if(e.matches("input[type=checkbox],input[type=radio]"))continue;/* painted by the browser; accent-color carries the token */const cs=getComputedStyle(e);for(const p of ["color","backgroundColor","borderTopColor","borderLeftColor"]){const h=hx(cs[p]);if(h&&!ok.has(h))bad.add(e.tagName+"."+(e.className||"")+" "+p+" "+h)}}return [...bad].slice(0,12)})()`);
    checked++;
    if (strays.length > 0) { failures++; console.log(`FAIL ${theme} colours outside the token set: ${strays.join(" | ")}`); }
  }
} finally {
  await b.close();
}
console.log(failures === 0 ? `PASS: ${checked} rendered colour checks match the tokens (Light and Dark)` : `FAILED: ${failures} of ${checked} rendered colour checks differ from the tokens`);
process.exit(failures === 0 ? 0 : 1);
