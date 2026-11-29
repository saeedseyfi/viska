// Release notes for a viska release: every change described in the changelogs of the packages
// whose version moved since the previous release, each once, then the new package versions.
//   bun scripts/release-notes.ts [previous tag]
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const previous = process.argv[2];
const dirs = ["apps", "packages"].flatMap((root) =>
  readdirSync(root).map((name) => join(root, name)).filter((dir) => existsSync(join(dir, "package.json"))),
);

const versionAt = (dir: string, tag: string): string | undefined => {
  try {
    return JSON.parse(execFileSync("git", ["show", `${tag}:${dir}/package.json`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })).version;
  } catch {
    return undefined;
  }
};

/** The lines of a changelog's section for one version. */
function section(changelog: string, version: string): string[] {
  const lines = changelog.split("\n");
  const start = lines.indexOf(`## ${version}`);
  if (start < 0) return [];
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

/** The changes a section describes, without the lines about updated dependencies. */
function changes(lines: string[]): string[] {
  const out: string[] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    if (line.startsWith("- ")) {
      if (current) out.push(current.join("\n"));
      const text = line.slice(2);
      const dependency = text.startsWith("Updated dependencies") || /^@?[\w./-]+@\d/.test(text);
      current = dependency ? null : [text.replace(/^[0-9a-f]{7}: /, "")];
    } else if (current && line.startsWith("  ")) current.push(line);
  }
  if (current) out.push(current.join("\n"));
  return out;
}

const bumped: { name: string; version: string }[] = [];
const notes = new Map<string, string[]>();
for (const dir of dirs) {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  if (previous && versionAt(dir, previous) === pkg.version) continue;
  bumped.push({ name: pkg.name, version: pkg.version });
  const changelog = join(dir, "CHANGELOG.md");
  if (!existsSync(changelog)) continue;
  for (const change of changes(section(readFileSync(changelog, "utf8"), pkg.version))) {
    notes.set(change, [...(notes.get(change) ?? []), pkg.name]);
  }
}

const out: string[] = [];
if (notes.size > 0) {
  out.push("## Changes", "");
  for (const [change, names] of notes) out.push(`- ${change} (${names.map((n) => `\`${n}\``).join(", ")})`);
  out.push("");
}
if (bumped.length > 0) {
  out.push("## Packages", "");
  for (const p of bumped) out.push(`- \`${p.name}\` ${p.version}`);
}
console.log(out.join("\n"));
