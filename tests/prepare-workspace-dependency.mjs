import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const WORKSPACE_PACKAGE = "@juanbenjumea/pi-provider-usage-fetcher";
const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// The fetcher's source checkout may be a sibling directory. Match it by the
// package name it declares, not by a directory name that renaming can break.
function findWorkspaceDependency() {
  for (const entry of readdirSync(join(packageDir, ".."), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(packageDir, "..", entry.name);
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) continue;
    try {
      if (JSON.parse(readFileSync(manifest, "utf8")).name === WORKSPACE_PACKAGE) return dir;
    } catch {
      // Ignore unreadable siblings.
    }
  }
  return null;
}

const dependencyDir = findWorkspaceDependency();
// Published installs already contain the dependency's dist/ directory. This
// only builds the sibling source package when running inside this monorepo.
if (!dependencyDir) process.exit(0);

const dependencyManifest = join(dependencyDir, "package.json");
const dependencyEntry = join(dependencyDir, "dist", "index.js");

// Ensure node_modules points to the workspace sibling when running in the monorepo.
const targetDir = join(packageDir, "node_modules", "@juanbenjumea", "pi-provider-usage-fetcher");
try {
  let isLinked = false;
  if (existsSync(targetDir)) {
    const stat = lstatSync(targetDir);
    if (stat.isSymbolicLink()) {
      isLinked = true;
    }
  }
  if (!isLinked) {
    mkdirSync(dirname(targetDir), { recursive: true });
    rmSync(targetDir, { recursive: true, force: true });
    symlinkSync(dependencyDir, targetDir, "junction");
  }
} catch {
  // Best-effort linking
}

function isOutdated() {
  if (!existsSync(dependencyEntry)) return true;
  const distMtime = statSync(dependencyEntry).mtimeMs;
  if (statSync(dependencyManifest).mtimeMs > distMtime) return true;

  function hasNewerSource(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (hasNewerSource(full)) return true;
      } else if (entry.name.endsWith(".ts")) {
        if (statSync(full).mtimeMs > distMtime) return true;
      }
    }
    return false;
  }

  return hasNewerSource(dependencyDir);
}

if (!isOutdated()) process.exit(0);

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const result = spawnSync(npm, ["run", "build"], {
  cwd: dependencyDir,
  stdio: "inherit",
});

if (result.error) {
  console.error(`Could not build workspace dependency: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
