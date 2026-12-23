import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const home = import.meta.dirname;
const require = createRequire(path.join(home, "package.json"));
const { devDependencies } = JSON.parse(readFileSync(path.join(home, "package.json"), "utf8"));
const versions = Object.entries(devDependencies)
  .filter(([name]) => name === "eslint-plugin-obsidianmd" || name.startsWith("obsidianmd-rules-"))
  .map(([name, wanted]) => ({ name, version: wanted.split("@").at(-1) }))
  .sort((a, b) => a.version.localeCompare(b.version, "en", { numeric: true }));
if (versions.length < 3) throw new Error("The store may run any version of its rules: check 0.4, 0.5 and the newest.");

const eslint = path.join(path.dirname(require.resolve("eslint/package.json")), "bin/eslint.js");
const typings = path.dirname(realpathSync(path.join(home, "node_modules/obsidian/package.json")));
const cache = path.join(typings, "..", ".cache", "eslint-plugin-obsidianmd");

const failed = [];
for (const { name, version } of versions) {
  rmSync(cache, { recursive: true, force: true });
  const { status } = spawnSync(process.execPath, ["--max-old-space-size=4096", eslint, "-c", "eslint.store.config.mjs", "--max-warnings=0", "--no-inline-config", "src"], {
    cwd: home,
    env: { ...process.env, STORE_RULES: name },
    stdio: "inherit",
  });
  const said = status === 0 ? "clean" : status === 1 ? "REJECTED" : "DID NOT RUN";
  console.log(`The store's rules ${version}: ${said}`);
  if (status !== 0) failed.push(version);
}
rmSync(cache, { recursive: true, force: true });
if (failed.length > 0) {
  console.error(`The store would reject this plugin (rules ${failed.join(", ")}). Fix the source; never raise minAppVersion to pass.`);
  process.exit(1);
}
