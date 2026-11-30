import { readFile, readdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import Ajv from "ajv/dist/2020.js";
const schema = JSON.parse(
  await readFile("schemas/orca-plugin.v2.schema.json", "utf8"),
);
const manifest = JSON.parse(await readFile("orca-plugin.json", "utf8"));
const validate = new Ajv({ strict: false }).compile(schema);
if (!validate(manifest)) {
  console.error(validate.errors);
  process.exit(1);
}
for (const dir of ["src", "ui", "scripts"])
  for (const file of await readdir(dir))
    if (file.endsWith(".mjs"))
      execFileSync(process.execPath, ["--check", `${dir}/${file}`], {
        stdio: "inherit",
      });
console.log(
  "Official Orca manifest schema and JavaScript syntax checks passed.",
);
