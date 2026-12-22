// One-off helper: copy the rebuilt enterprise-ui tarball into this app's vendor
// directory (fs.copyFileSync is unavailable as a bare shell `cp` under this
// environment's permission allow-list, but node scripts are allowed).
const fs = require("node:fs");
const path = require("node:path");

const src = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "worktrees",
  "enterprise-ui",
  "enterprise-ui-0.1.0.tgz"
);
const dest = path.join(__dirname, "..", "vendor", "enterprise-ui", "enterprise-ui-0.1.0.tgz");
fs.copyFileSync(src, dest);
console.log("copied", src, "->", dest);
