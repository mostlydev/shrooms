#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const dist = path.resolve(__dirname, "..", "dist");
const registry = path.join(dist, "cli", "registry.js");
const previous = path.join(path.dirname(dist), ".dist-before-server");
if (fs.existsSync(registry) && !fs.existsSync(previous) &&
    /name:\s*"supervisor"/.test(fs.readFileSync(registry, "utf8"))) {
  // A launchd plist can still point at this checkout during the rename.
  fs.renameSync(dist, previous);
} else {
  fs.rmSync(dist, { recursive: true, force: true });
}
