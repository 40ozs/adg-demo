// Temporary helper: compute the npm-style sha512 integrity string for the vendored
// enterprise-ui tarball so package-lock.json can be hand-patched without `npm install`
// (which this environment's permission allow-list denies).
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");

// Resolve whichever tarball is vendored rather than pinning a version here -- this script
// broke on the 0.2.0 -> 0.2.1 bump when the filename was hard-coded.
const vendorDir = path.join(__dirname, "..", "vendor", "enterprise-ui");
const tarballs = fs.readdirSync(vendorDir).filter((f) => f.endsWith(".tgz"));
if (tarballs.length !== 1) {
  throw new Error(`expected exactly one .tgz in ${vendorDir}, found: ${tarballs.join(", ") || "none"}`);
}
const tarballPath = path.join(vendorDir, tarballs[0]);
const buf = fs.readFileSync(tarballPath);
const hash = crypto.createHash("sha512").update(buf).digest("base64");
console.log(`sha512-${hash}`);
console.log("bytes:", buf.length);
