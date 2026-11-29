import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("../", import.meta.url));
const report = join(worker, "../report");
const assets = join(worker, "../assets");
const destination = join(worker, ".staging-assets");
const allowed = (path) => !basename(path).startsWith("_");

async function build() {
  try {
    if (!(await stat(report)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new Error(
      "Missing ../report/ — complete S4 before building staging assets.",
    );
  }
  // Validate inputs before replacing the generated directory.
  for (const name of ["site.css", "report.js", "icons"])
    await stat(join(assets, name));
  await rm(destination, { recursive: true, force: true });
  await mkdir(join(destination, "assets"), { recursive: true });
  await cp(report, join(destination, "report"), {
    recursive: true,
    filter: allowed,
  });
  for (const name of ["site.css", "report.js"]) {
    await cp(join(assets, name), join(destination, "assets", name));
  }
  const iconDestination = join(destination, "assets", "icons");
  await mkdir(iconDestination);
  for (const icon of await readdir(join(assets, "icons"), {
    withFileTypes: true,
  })) {
    if (icon.isFile() && allowed(icon.name))
      await cp(
        join(assets, "icons", icon.name),
        join(iconDestination, icon.name),
      );
  }
}
try {
  await build();
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Staging asset build failed.",
  );
  process.exitCode = 1;
}
