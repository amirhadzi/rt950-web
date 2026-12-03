// No bundler or package installation required: node web/scripts/build.mjs --output out/web-client
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { githubCatalog } from "./releases.mjs";

const WEB_ROOT = fileURLToPath(new URL("../", import.meta.url));
const ROOT_FILES = [
  "index.html",
  "styles.css",
  "fonts.css",
  "app.mjs",
  "favicon.svg",
  "manifest.webmanifest",
];
const REQUIRED = ["index.html", "styles.css", "app.mjs"];
const NOTICES = ["LICENSE.md", "THIRD-PARTY-LICENSES.md", "TRADEMARKS.md"];
const JS_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*\.(?:mjs|js)$/;
const DIR_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const MAX_STATIC_FILE = 2 * 1024 * 1024;
const MAX_STATIC_TOTAL = 12 * 1024 * 1024;

function within(child, parent) {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

async function exists(filename) {
  try {
    await fs.lstat(filename);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function regularFile(filename) {
  const stat = await fs.lstat(filename);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    stat.size > MAX_STATIC_FILE
  ) {
    throw new Error(
      "Static assets must be bounded regular files, without symlinks or hard links",
    );
  }
  return stat;
}

function sourceFile(root, relative) {
  return relative.startsWith(`notices${path.sep}`)
    ? path.join(root, "..", relative)
    : path.join(root, relative);
}

export async function staticFiles(source) {
  const root = path.resolve(source);
  if (
    !(await fs.lstat(root)).isDirectory() ||
    (await fs.lstat(root)).isSymbolicLink()
  )
    throw new Error("Web source must be a real directory");
  const found = [];
  for (const name of ROOT_FILES) {
    if (await exists(path.join(root, name))) {
      await regularFile(path.join(root, name));
      found.push(name);
    } else if (REQUIRED.includes(name))
      throw new Error(`Required static entry missing: ${name}`);
  }
  async function modules(relative) {
    const dir = path.join(root, relative);
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error("Module directories cannot be symlinks");
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
      // Hidden files, test fixtures, data exports and binary inputs are not
      // accepted as modules, even when accidentally placed under web/js.
      if (item.isSymbolicLink())
        throw new Error("Module symlinks are not allowed");
      if (item.isDirectory()) {
        if (
          !DIR_NAME.test(item.name) ||
          ["private", "test", "tests", "fixtures", "captures"].includes(
            item.name.toLowerCase(),
          )
        )
          continue;
        await modules(path.join(relative, item.name));
      } else if (JS_NAME.test(item.name)) {
        await regularFile(path.join(dir, item.name));
        found.push(path.join(relative, item.name));
      }
    }
  }
  if (await exists(path.join(root, "js"))) await modules("js");
  const notices = path.join(root, "..", "notices");
  const noticeStat = await fs.lstat(notices);
  if (!noticeStat.isDirectory() || noticeStat.isSymbolicLink())
    throw new Error("Notices must be a real directory");
  for (const name of NOTICES) {
    await regularFile(path.join(notices, name));
    found.push(path.join("notices", name));
  }
  let total = 0;
  for (const relative of found)
    total += (await regularFile(sourceFile(root, relative))).size;
  if (total > MAX_STATIC_TOTAL)
    throw new Error("Static site exceeds its size limit");
  return found.sort();
}

export async function buildSite({
  source = WEB_ROOT,
  output,
  repository,
  channel = "stable",
  catalogLoader = githubCatalog,
} = {}) {
  const src = path.resolve(source);
  const dest = path.resolve(output ?? "out/web-client");
  if (within(dest, src) || within(src, dest))
    throw new Error("Output must be outside and not contain the web source");
  if (await exists(dest))
    throw new Error("Output already exists; choose a fresh output directory");
  const files = await staticFiles(src);
  const releases = repository
    ? await catalogLoader(repository, { channel })
    : { catalog: { schema: 1, releases: [] }, files: new Map() };
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const stage = await fs.mkdtemp(`${dest}.stage-`);
  try {
    for (const relative of files) {
      const target = path.join(stage, relative);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(
        sourceFile(src, relative),
        target,
        constants.COPYFILE_EXCL,
      );
    }
    for (const [relative, bytes] of releases.files) {
      if (
        !/^firmware\/[A-Za-z0-9][A-Za-z0-9._-]*\/rt950-community-(?:tx-bench|rx-game)-unsigned\.ffw$/.test(
          relative,
        )
      ) {
        throw new Error("Invalid firmware output path");
      }
      const target = path.resolve(stage, relative);
      if (!within(target, stage))
        throw new Error("Firmware output escaped site");
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, bytes, { flag: "wx" });
    }
    await fs.writeFile(
      path.join(stage, "catalog.json"),
      `${JSON.stringify(releases.catalog, null, 2)}\n`,
      { flag: "wx" },
    );
    await fs.writeFile(path.join(stage, ".nojekyll"), "", { flag: "wx" });
    await fs.rename(stage, dest);
    return {
      output: dest,
      staticFiles: files.length,
      releases: releases.catalog.releases.length,
    };
  } finally {
    // Only our freshly allocated staging directory is eligible for cleanup.
    if (
      path.dirname(stage) === path.dirname(dest) &&
      stage.startsWith(`${dest}.stage-`)
    ) {
      await fs.rm(stage, { recursive: true, force: true });
    }
  }
}

export function options(args) {
  const result = {};
  const keys = {
    "--source": "source",
    "--output": "output",
    "--github": "repository",
    "--channel": "channel",
  };
  for (let i = 0; i < args.length; i += 2) {
    const key = keys[args[i]];
    if (
      !key ||
      result[key] !== undefined ||
      !args[i + 1] ||
      args[i + 1].startsWith("--")
    )
      throw new Error(
        "Expected --output DIR [--source WEB] [--github OWNER/REPO] [--channel stable|experimental]",
      );
    result[key] = args[i + 1];
  }
  if (result.channel && !["stable", "experimental"].includes(result.channel))
    throw new Error("Unknown release channel");
  return result;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  buildSite(options(process.argv.slice(2)))
    .then((result) => console.log(JSON.stringify(result)))
    .catch((error) => {
      console.error(`Web build failed: ${error.message}`);
      process.exitCode = 1;
    });
}
