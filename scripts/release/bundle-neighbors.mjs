// Every runtime module load inside a bundle that goes through a URL literal —
// `new URL("./x.mjs", import.meta.url)` — resolves beside the bundle FILE
// itself, so the build must emit each named module beside every artifact that
// names it. esbuild guarantees this only for modules it inlines; anything
// left as a URL literal is a file the package must ship. The scan is
// literal-form-only by design: it reads exactly the forms esbuild leaves
// untouched, and refuses, by bundle and filename, anything the artifacts
// name but the build did not put beside them. Dynamically constructed paths
// are invisible here and would need their own pin.
//
// An `optional` target is one an artifact names only on a lineage where the
// package layout carries it (the fallback entry's legacy `./v5/main.mjs`,
// copied into place by prepare for pre-v6 sites). Passing a name here is an
// explicit, recorded allowance — never a silent one: every absent optional
// comes back listed in `absentOptional` so the record shows what was allowed
// and why it can be absent.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const NEIGHBOR = /new URL\(["']\.\/([^"']+)["'],\s*import\.meta\.url\)/g;

export function missingBundleNeighbors(dir, bundleNames, optional = []) {
  const allowed = new Set(optional);
  const missing = [];
  const absentOptional = [];
  const scanned = {};
  for (const name of bundleNames) {
    const targets = [
      ...new Set(
        [...readFileSync(join(dir, name), "utf8").matchAll(NEIGHBOR)].map(
          (match) => match[1],
        ),
      ),
    ].sort();
    scanned[name] = targets;
    for (const target of targets) {
      if (existsSync(join(dir, target))) continue;
      const pair = `${name} -> ${target}`;
      if (allowed.has(target)) absentOptional.push(pair);
      else missing.push(pair);
    }
  }
  return { missing, absentOptional, scanned };
}

export function assertBundleNeighbors(dir, bundleNames, optional = []) {
  const { missing, absentOptional, scanned } = missingBundleNeighbors(
    dir,
    bundleNames,
    optional,
  );
  if (missing.length)
    throw new Error(
      `Bundle neighbors missing beside the artifact: ${missing.join(", ")}`,
    );
  return { ...scanned, absentOptional };
}
