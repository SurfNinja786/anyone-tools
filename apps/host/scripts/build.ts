// Builds dist/anyone-host-linux-{amd64,arm64}, dist/install.sh and dist/SHA256SUMS.
// Usage (from the repo root): bun apps/host/scripts/build.ts [--dev] [--only amd64|arm64]
// A release build refuses while REPO or RELEASE_PUBLIC_KEY in src/version.ts is a placeholder.
// --dev allows that for local and E2E test builds, and marks the build as not for release.
// Cross-compiling for the other arch downloads that arch's Bun runtime once (network).
// Then sign: bun apps/host/scripts/sign-release.ts --key <offline key file>
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { placeholderProblems, renderInstallScript } from "../src/release";
import { formatSha256Sums, SIGNATURE_ASSET } from "../src/update";
import { RELEASE_PUBLIC_KEY, REPO, VERSION } from "../src/version";

const APP = join(import.meta.dir, "..");
const DIST = join(APP, "../../dist");
const TARGETS = [
  { arch: "amd64", bun: "bun-linux-x64", name: "anyone-host-linux-amd64" },
  { arch: "arm64", bun: "bun-linux-arm64", name: "anyone-host-linux-arm64" },
] as const;

const dev = process.argv.includes("--dev");
const problems = placeholderProblems(REPO, RELEASE_PUBLIC_KEY);
if (problems.length > 0 && !dev) {
  for (const p of problems) console.error(`error: ${p}`);
  console.error("A build with placeholders is not for release: set both values first (see the release task in the plan).");
  console.error("For a local or test build, run it again with --dev.");
  process.exit(1);
}
if (dev) {
  for (const p of problems) console.warn(`WARNING: ${p} Fine for a local build; set it before a release.`);
  console.warn("DEV BUILD: not for release");
}

const onlyAt = process.argv.indexOf("--only");
const only = onlyAt >= 0 ? process.argv[onlyAt + 1] : null;
if (only !== null && !TARGETS.some((t) => t.arch === only)) {
  console.error(`--only must be amd64 or arm64, got ${only}`);
  process.exit(2);
}

await mkdir(DIST, { recursive: true });
// A signature from an earlier build would not match the new SHA256SUMS.
await rm(join(DIST, SIGNATURE_ASSET), { force: true });
const files: { name: string; bytes: Uint8Array }[] = [];
for (const t of TARGETS) {
  if (only && t.arch !== only) continue;
  const out = join(DIST, t.name);
  const p = Bun.spawnSync(
    [process.execPath, "build", "--compile", "--minify", `--target=${t.bun}`, join(APP, "src/main.ts"), "--outfile", out],
    { stdout: "inherit", stderr: "inherit" },
  );
  if (p.exitCode !== 0) {
    console.error(`build failed for ${t.name}`);
    process.exit(1);
  }
  files.push({ name: t.name, bytes: new Uint8Array(await readFile(out)) });
}

const install = renderInstallScript(await readFile(join(APP, "install.sh"), "utf8"), REPO, RELEASE_PUBLIC_KEY);
await writeFile(join(DIST, "install.sh"), install);
await chmod(join(DIST, "install.sh"), 0o755);
files.push({ name: "install.sh", bytes: new TextEncoder().encode(install) });

await writeFile(join(DIST, "SHA256SUMS"), formatSha256Sums(files));
console.log(`anyone-host ${VERSION}: wrote ${files.map((f) => f.name).join(", ")} and SHA256SUMS to dist/`);
if (dev) console.log("DEV BUILD: not for release. Do not sign or publish these files.");
else console.log("Next, for a release: bun apps/host/scripts/sign-release.ts --key <offline key file>");
