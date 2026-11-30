// Checks the workspace boundaries (apps/, packages/, e2e): every import of another workspace package is declared in package.json,
// no file reaches into another package by a relative path, and dependencies follow the layers below.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/** Lower layers never import higher ones. Apps sit on top of packages; nothing imports an app. */
const LAYERS: Record<string, number> = {
  "@viska/protocol": 0,
  "@viska/transport": 0,
  "@viska/relay": 1,
  "@viska/relay-server": 2,
  "@viska/relay-cloudflare": 3,
  "@viska/daemon": 2,
  "@viska/cli": 3,
  "@viska/e2e": 4,
};

const root = resolve(import.meta.dir, "..");
const workspaceDirs = [
  ...["apps", "packages"].flatMap((g) => readdirSync(join(root, g)).map((d) => join(root, g, d))),
  join(root, "e2e"),
];
const problems: string[] = [];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (f === "node_modules" || f === "dist" || f.startsWith(".")) return [];
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(f) ? [p] : [];
  });
}

for (const pkgDir of workspaceDirs) {
  const dir = relative(root, pkgDir);
  const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  const declared = new Set(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }));
  const layer = LAYERS[pkg.name];
  if (layer === undefined) problems.push(`${pkg.name}: not in LAYERS`);
  for (const file of files(pkgDir)) {
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
      const spec = m[1]!;
      const where = relative(root, file);
      if (spec.startsWith(".")) {
        if (!resolve(file, "..", spec).startsWith(pkgDir + "/")) problems.push(`${where}: reaches outside its package with ${spec}`);
        continue;
      }
      const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!;
      if (!(name in LAYERS)) continue;
      if (name === pkg.name) {
        problems.push(`${where}: imports its own package as ${spec}`);
        continue;
      }
      if (!declared.has(name)) problems.push(`${where}: imports ${name}, not declared in ${dir}/package.json`);
      if (layer !== undefined && LAYERS[name]! >= layer) problems.push(`${where}: ${pkg.name} (layer ${layer}) imports ${name} (layer ${LAYERS[name]})`);
    }
  }
}

if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log("package boundaries ok");
