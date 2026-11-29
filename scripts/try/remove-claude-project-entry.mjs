#!/usr/bin/env node
// Removes one scratch folder's whole entry from Claude Code's config (projects["<folder>"]).
// Claude Code writes that entry itself for every folder it runs in, so the product's
// folder-trust undo (which removes only the trust flag it added) leaves it behind.
//
//   node remove-claude-project-entry.mjs <config.json> <folder>
//
// Only a scenario's own scratch folder is accepted. The file is replaced by rename, and
// only if nothing else changed it between the read and the write.
import fs from "node:fs";
import path from "node:path";

const [configPath, folder] = process.argv.slice(2);
if (!configPath || !folder) {
  console.error("Usage: remove-claude-project-entry.mjs <config.json> <folder>");
  process.exit(2);
}
if (!/^\/(private\/)?tmp\/shrooms-try-[^/]+\/room$/.test(folder)) {
  console.error(`Refusing ${folder}: only a try-pr scratch room can be removed.`);
  process.exit(2);
}

const stamp = (file) => {
  const stat = fs.statSync(file, { bigint: true });
  return `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
};

for (let attempt = 1; attempt <= 10; attempt++) {
  if (!fs.existsSync(configPath)) {
    console.log(`absent (no ${configPath})`);
    process.exit(0);
  }
  if (fs.lstatSync(configPath).isSymbolicLink()) {
    console.error(`Refusing ${configPath}: it is a symbolic link.`);
    process.exit(1);
  }
  const before = stamp(configPath);
  const raw = fs.readFileSync(configPath, "utf8");
  const root = JSON.parse(raw);
  const projects = root.projects;
  if (!projects || typeof projects !== "object" || Array.isArray(projects) || !Object.hasOwn(projects, folder)) {
    console.log(`absent (${Object.keys(projects ?? {}).length} project entries)`);
    process.exit(0);
  }
  const count = Object.keys(projects).length;
  delete projects[folder];
  const indent = /^\{\n(\s+)"/.exec(raw)?.[1] ?? 2;
  const next = JSON.stringify(root, null, indent) + (raw.endsWith("\n") ? "\n" : "");
  const temp = path.join(path.dirname(configPath), `.${path.basename(configPath)}.try-${process.pid}.tmp`);
  fs.writeFileSync(temp, next, { mode: fs.statSync(configPath).mode & 0o777 });
  try {
    // Another writer got in: leave its version alone and start over from it.
    if (stamp(configPath) !== before) continue;
    fs.renameSync(temp, configPath);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  const after = JSON.parse(fs.readFileSync(configPath, "utf8")).projects ?? {};
  if (Object.hasOwn(after, folder)) continue;
  console.log(`removed (${count} project entries before, ${Object.keys(after).length} after)`);
  process.exit(0);
}
console.error(`Could not remove projects["${folder}"] from ${configPath}: the file kept changing.`);
process.exit(1);
