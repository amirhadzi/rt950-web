// No bundler or package installation required: node web/scripts/build.mjs --output out/web-client
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { githubCatalog } from "./releases.mjs";
import { verifyMinisign, RELEASE_KEY } from "../js/firmware.mjs";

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
// Official Ferrite v0.9.9 assets, versioned locally without changing their bytes.
// This explicit pair is the only binary input admitted from web/reader.
const READER_ASSETS = [
  {
    name: "ferrite-reader-0.9.9.btf",
    size: 38912,
    sha256: "3374ffb873b7d2cf22ec1c77f3a7bb0ab444b0267120120a5245ad83ec41114b",
  },
  {
    name: "ferrite-reader-0.9.9.btf.minisig",
    size: 284,
    sha256: "9cf5216635613ed4fd91c88d193ab903557420ee6c9c80f0f801c93b0ea3a8b0",
  },
];

async function verifyReaderAssets(assets) {
  const needed =
    assets.has("js/stock-reader.mjs") ||
    READER_ASSETS.some(({ name }) => assets.has(`reader/${name}`));
  if (!needed) return;
  for (const asset of READER_ASSETS) {
    const data = assets.get(`reader/${asset.name}`);
    if (!data) throw new Error(`Required reader asset missing: ${asset.name}`);
    if (data.length !== asset.size)
      throw new Error(`Pinned reader asset has the wrong size: ${asset.name}`);
    if (createHash("sha256").update(data).digest("hex") !== asset.sha256)
      throw new Error(`Pinned reader asset SHA-256 mismatch: ${asset.name}`);
  }
  // Check the same immutable snapshot that assetVersion and output writing use.
  await verifyMinisign(
    assets.get(`reader/${READER_ASSETS[0].name}`),
    assets.get(`reader/${READER_ASSETS[1].name}`),
    RELEASE_KEY,
  );
}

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
  const reader = path.join(root, "reader");
  const needsReader = await exists(path.join(root, "js", "stock-reader.mjs"));
  if (needsReader || (await exists(reader))) {
    if (!(await exists(reader)))
      throw new Error("Required reader assets are missing");
    const stat = await fs.lstat(reader);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error("Reader assets must be in a real directory, without symlinks");
    for (const { name } of READER_ASSETS) {
      const filename = path.join(reader, name);
      if (!(await exists(filename)))
        throw new Error(`Required reader asset missing: ${name}`);
      await regularFile(filename);
      found.push(path.join("reader", name));
    }
  }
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

// Version one deployment as a graph, not each file independently: every edge
// must select the same protocol/audio/flasher implementation in browser caches.
function assetVersion(assets) {
  const hash = createHash("sha256").update("rt950-static-v1\0");
  for (const name of [...assets.keys()].sort()) {
    const data = assets.get(name);
    hash
      .update(JSON.stringify([name, data.length]))
      .update("\0")
      .update(data);
  }
  return hash.digest("hex");
}

function versionUrl(value, owner, assets, version, module = false) {
  // Bare JS names are packages/import maps; other URL attributes can be relative.
  if (
    !value ||
    value.startsWith("#") ||
    value.startsWith("//") ||
    /^[a-z][a-z0-9+.-]*:/i.test(value) ||
    (module &&
      !value.startsWith("./") &&
      !value.startsWith("../") &&
      !value.startsWith("/"))
  )
    return value;
  const [pathname] = value.split(/[?#]/, 1);
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new Error(`Invalid local asset URL in ${owner}`);
  }
  if (decoded.includes("\\") || decoded.includes("\0"))
    throw new Error(`Invalid local asset URL in ${owner}`);
  const target = path.posix.normalize(
    decoded.startsWith("/")
      ? decoded.slice(1)
      : path.posix.join(path.posix.dirname(owner), decoded),
  );
  if (target.startsWith("../") || !assets.has(target))
    throw new Error(`Local asset is not packaged: ${owner} -> ${value}`);
  const fragment = value.includes("#") ? value.slice(value.indexOf("#")) : "";
  return `${pathname}?v=${version}${fragment}`;
}

// Small lexical scanner, not a general JS transformer. Comments, strings,
// templates and regex literals are kept opaque so examples cannot become imports.
function jsTokens(source) {
  const tokens = [];
  let i = 0;
  const quoted = (quote) => {
    const start = i++;
    while (i < source.length) {
      if (source[i] === "\\") {
        i += 2;
        continue;
      }
      if (source[i++] === quote)
        return {
          kind: "string",
          start,
          end: i,
          value: source.slice(start + 1, i - 1),
        };
    }
    throw new Error("Unterminated JavaScript literal in static build");
  };
  function scan(expression = false) {
    let depth = 0;
    while (i < source.length) {
      const c = source[i];
      if (expression && c === "}" && depth === 0) {
        i++;
        return;
      }
      if (c === "{") depth++;
      if (c === "}") depth--;
      if (/\s/.test(c)) {
        i++;
        continue;
      }
      if (source.startsWith("//", i)) {
        const end = source.indexOf("\n", i + 2);
        i = end < 0 ? source.length : end + 1;
        continue;
      }
      if (source.startsWith("/*", i)) {
        const end = source.indexOf("*/", i + 2);
        if (end < 0)
          throw new Error("Unterminated JavaScript comment in static build");
        i = end + 2;
        continue;
      }
      if (c === '"' || c === "'") {
        tokens.push(quoted(c));
        continue;
      }
      if (c === "`") {
        const start = i++;
        let closed = false;
        while (i < source.length) {
          if (source[i] === "\\") {
            i += 2;
            continue;
          }
          if (source[i] === "`") {
            i++;
            closed = true;
            break;
          }
          if (source.startsWith("${", i)) {
            i += 2;
            tokens.push({ kind: "symbol", value: "{" });
            scan(true);
          } else i++;
        }
        if (!closed)
          throw new Error("Unterminated JavaScript template in static build");
        tokens.push({
          kind: "template",
          start,
          end: i,
          value: source.slice(start + 1, i - 1),
        });
        continue;
      }
      // Slash following an expression prefix starts a regex. Division is a token.
      const previous = tokens.at(-1)?.value;
      if (
        c === "/" &&
        (previous === undefined ||
          [
            "=",
            "(",
            "[",
            "{",
            ",",
            ":",
            ";",
            "!",
            "?",
            "return",
            "=>",
            "&&",
            "||",
          ].includes(previous))
      ) {
        const start = i++;
        let bracket = false;
        while (i < source.length) {
          if (source[i] === "\\") {
            i += 2;
            continue;
          }
          if (source[i] === "[") bracket = true;
          if (source[i] === "]") bracket = false;
          if (source[i++] === "/" && !bracket) break;
        }
        while (/[a-z]/i.test(source[i] ?? "")) i++;
        tokens.push({ kind: "regex", start, end: i, value: "regex" });
        continue;
      }
      const word = /^[A-Za-z_$][\w$]*/.exec(source.slice(i));
      if (word) {
        tokens.push({
          kind: "word",
          start: i,
          end: i + word[0].length,
          value: word[0],
        });
        i += word[0].length;
        continue;
      }
      const symbol = ["=>", "&&", "||"].includes(source.slice(i, i + 2))
        ? source.slice(i, i + 2)
        : c;
      tokens.push({
        kind: "symbol",
        start: i,
        end: i + symbol.length,
        value: symbol,
      });
      i += symbol.length;
    }
    if (expression)
      throw new Error(
        "Unterminated JavaScript template expression in static build",
      );
  }
  scan();
  return tokens;
}

function versionModule(source, owner, assets, version) {
  const tokens = jsTokens(source),
    edits = new Map();
  const rewrite = (token) => {
    if (!token || !["string", "template"].includes(token.kind))
      throw new Error(
        `Computed module imports cannot be versioned in ${owner}`,
      );
    if (
      token.value.includes("\\") ||
      (token.kind === "template" && token.value.includes("${"))
    )
      throw new Error(
        `Escaped/computed module imports cannot be versioned in ${owner}`,
      );
    const next = versionUrl(token.value, owner, assets, version, true);
    if (next !== token.value)
      edits.set(token.start + 1, { end: token.end - 1, next });
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (
      token.kind !== "word" ||
      !["import", "export"].includes(token.value) ||
      tokens[i - 1]?.value === "."
    )
      continue;
    const next = tokens[i + 1];
    if (token.value === "import" && next?.value === "(") {
      rewrite(tokens[i + 2]);
      if (![",", ")"].includes(tokens[i + 3]?.value))
        throw new Error(
          `Computed module imports cannot be versioned in ${owner}`,
        );
    } else if (token.value === "import" && next?.kind === "string")
      rewrite(next);
    else if (next?.value !== ".") {
      // Static import/re-export declarations end at their first module string or
      // semicolon. Other exports (functions/classes/variables) have no from edge.
      if (token.value === "export" && !["*", "{"].includes(next?.value))
        continue;
      for (let j = i + 1; j < tokens.length && tokens[j].value !== ";"; j++) {
        if (
          tokens[j].kind === "word" &&
          tokens[j].value === "from" &&
          tokens[j + 1]?.kind === "string"
        ) {
          rewrite(tokens[j + 1]);
          break;
        }
        if (tokens[j].kind === "string") break;
      }
    }
  }
  for (const [start, { end, next }] of [...edits].sort((a, b) => b[0] - a[0]))
    source = source.slice(0, start) + next + source.slice(end);
  return source;
}

function versionAsset(data, owner, assets, version) {
  if (!/\.(?:html|css|mjs|js)$/.test(owner)) return data;
  let source = new TextDecoder("utf-8", { fatal: true }).decode(data);
  const url = (value) => versionUrl(value, owner, assets, version);
  if (/\.(?:mjs|js)$/.test(owner))
    source = versionModule(source, owner, assets, version);
  else if (owner.endsWith(".html")) {
    const attributes = (tag) =>
      tag.replace(
        /(\s)(src|href)(\s*=\s*)(["'])(.*?)\4/gi,
        (_all, lead, attr, space, quote, value) =>
          `${lead}${attr}${space}${quote}${url(value)}${quote}`,
      );
    source = source.replace(
      /<!--[\s\S]*?-->|(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)|<link\b[^>]*>/gi,
      (all, open, body, close) => {
        if (all.startsWith("<!--")) return all;
        if (!open) return attributes(all);
        const module = /\stype\s*=\s*(["'])module\1/i.test(open);
        return (
          attributes(open) +
          (module ? versionModule(body, owner, assets, version) : body) +
          close
        );
      },
    );
  } else {
    source = source.replace(
      /\/\*[\s\S]*?\*\/|url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)|@import\s+(["'])(.*?)\4/gi,
      (all, double, single, bare, quote, imported) => {
        if (all.startsWith("/*")) return all;
        if (quote) return `@import ${quote}${url(imported)}${quote}`;
        const q = double !== undefined ? '"' : single !== undefined ? "'" : "";
        return `url(${q}${url(double ?? single ?? bare.trim())}${q})`;
      },
    );
  }
  return Buffer.from(source);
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
  // Read once so the hash and emitted bytes describe one identical snapshot.
  const assets = new Map();
  for (const relative of files)
    assets.set(
      relative.split(path.sep).join("/"),
      await fs.readFile(sourceFile(src, relative)),
    );
  await verifyReaderAssets(assets);
  const version = assetVersion(assets);
  const releases = repository
    ? await catalogLoader(repository, { channel })
    : { catalog: { schema: 1, releases: [] }, files: new Map() };
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const stage = await fs.mkdtemp(`${dest}.stage-`);
  try {
    for (const relative of files) {
      const target = path.join(stage, relative);
      await fs.mkdir(path.dirname(target), { recursive: true });
      const name = relative.split(path.sep).join("/");
      await fs.writeFile(
        target,
        versionAsset(assets.get(name), name, assets, version),
        { flag: "wx" },
      );
    }
    for (const [relative, bytes] of releases.files) {
      if (
        !/^firmware\/[A-Za-z0-9][A-Za-z0-9._-]*\/rt950-community-(?:tx-bench|rx-game|tx-digital-data-144|tx-digital-data-dstar-144)-unsigned\.ffw$/.test(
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
      assetVersion: version,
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
