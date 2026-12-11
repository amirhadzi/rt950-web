import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildSite, options } from "../scripts/build.mjs";
import {
  githubBytes,
  githubCatalog,
  releaseCatalog,
  parseChecksums,
  sha256,
  NEUTRAL_FILES,
} from "../scripts/releases.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rt950-hosting-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, "web");
  await fs.mkdir(source);
  async function put(name, content = "fixture") {
    await fs.mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await fs.writeFile(path.join(source, name), content);
  }
  for (const name of ["index.html", "styles.css", "app.mjs"]) await put(name);
  await fs.mkdir(path.join(root, "notices"));
  for (const name of [
    "LICENSE.md",
    "THIRD-PARTY-LICENSES.md",
    "TRADEMARKS.md",
  ]) {
    await fs.writeFile(path.join(root, "notices", name), `notice ${name}`);
  }
  await fs.writeFile(
    path.join(root, "notices", "private.txt"),
    "must not ship",
  );
  return { root, source, put, output: path.join(root, "site") };
}

async function files(root, at = "") {
  const result = [];
  for (const item of await fs.readdir(path.join(root, at), {
    withFileTypes: true,
  })) {
    const name = path.posix.join(at, item.name);
    if (item.isDirectory()) result.push(...(await files(root, name)));
    else result.push(name);
  }
  return result.sort();
}

function releaseFixture({
  tag = "v1.0.0",
  prerelease = false,
  draft = false,
  kinds = Object.keys(NEUTRAL_FILES),
} = {}) {
  const bodies = new Map();
  const downloaded = [];
  const manifest = {
    implementation_commit: "1".repeat(40),
    upstream_revision: "2".repeat(40),
    profiles: [],
  };
  for (const kind of kinds) {
    const name = NEUTRAL_FILES[kind];
    const bytes = Buffer.from(`synthetic firmware ${kind}`);
    bodies.set(name, bytes);
    manifest.profiles.push({
      kind,
      firmware_name: name,
      firmware_sha256: sha256(bytes),
      build_id: "a".repeat(16),
    });
  }
  // This valid private profile must neither be fetched nor serialized publicly.
  manifest.profiles.push({
    kind: "tx-game",
    firmware_name: "private-station.ffw",
    private_path: "private/operator.local.json",
  });
  bodies.set("private-station.ffw", Buffer.from("private fixture bytes"));
  function refresh() {
    bodies.set("manifest.json", Buffer.from(JSON.stringify(manifest)));
    bodies.set(
      "SHA256SUMS",
      Buffer.from(
        [...bodies]
          .filter(([name]) => name !== "SHA256SUMS")
          .map(([name, bytes]) => `${sha256(bytes)}  ${name}`)
          .join("\n") + "\n",
      ),
    );
    release.assets = [...bodies].map(([name, bytes], i) => ({
      id: i + 1,
      name,
      size: bytes.length,
      state: "uploaded",
    }));
  }
  const release = {
    tag_name: tag,
    name: "Test release",
    published_at: "2026-12-01T12:00:00Z",
    prerelease,
    draft,
    assets: [],
  };
  refresh();
  const download = async (asset) => {
    downloaded.push(asset.name);
    return bodies.get(asset.name);
  };
  return { release, manifest, bodies, downloaded, refresh, download };
}

const catalog = (f, extra = {}) =>
  releaseCatalog({
    repository: "example/radio",
    releases: [f.release],
    download: f.download,
    ...extra,
  });

test("static artifact contains only runtime entries, modules and generated empty catalog", async (t) => {
  const f = await fixture(t);
  for (const name of [
    "fonts.css",
    "favicon.svg",
    "manifest.webmanifest",
    "js/serial.mjs",
    "js/protocol/frame.js",
  ])
    await f.put(name);
  for (const name of [
    "README.md",
    "package.json",
    ".env",
    "scripts/secret.mjs",
    "test/capture.test.mjs",
    "node_modules/token.js",
    "private/art.svg",
    "js/private/key.mjs",
    "js/captures/data.mjs",
    "js/sample.json",
    "js/.hidden.mjs",
    "firmware/private.ffw",
    "catalog.json",
  ])
    await f.put(name, "must not ship");
  await buildSite({
    ...f,
    catalogLoader: () => {
      throw new Error("offline preview must not fetch");
    },
  });
  assert.deepEqual(await files(f.output), [
    ".nojekyll",
    "app.mjs",
    "catalog.json",
    "favicon.svg",
    "fonts.css",
    "index.html",
    "js/protocol/frame.js",
    "js/serial.mjs",
    "manifest.webmanifest",
    "notices/LICENSE.md",
    "notices/THIRD-PARTY-LICENSES.md",
    "notices/TRADEMARKS.md",
    "styles.css",
  ]);
  assert.equal(
    await fs.readFile(path.join(f.output, "notices/LICENSE.md"), "utf8"),
    "notice LICENSE.md",
  );
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(f.output, "catalog.json"))),
    { schema: 1, releases: [] },
  );
});

test("output cannot overwrite existing data or overlap source", async (t) => {
  const f = await fixture(t);
  await fs.mkdir(f.output);
  await fs.writeFile(path.join(f.output, "operator.txt"), "keep");
  await assert.rejects(buildSite(f), /already exists/);
  assert.equal(
    await fs.readFile(path.join(f.output, "operator.txt"), "utf8"),
    "keep",
  );
  await assert.rejects(
    buildSite({ ...f, output: path.join(f.source, "site") }),
    /outside/,
  );
  await assert.rejects(buildSite({ ...f, output: f.root }), /outside/);
});

test("missing runtime entry fails without a partial artifact", async (t) => {
  const f = await fixture(t);
  await fs.unlink(path.join(f.source, "index.html"));
  await assert.rejects(buildSite(f), /Required static entry/);
  await assert.rejects(fs.stat(f.output), { code: "ENOENT" });
});

test("hard-linked entry files are rejected", async (t) => {
  const f = await fixture(t);
  await fs.unlink(path.join(f.source, "app.mjs"));
  await fs.link(
    path.join(f.source, "styles.css"),
    path.join(f.source, "app.mjs"),
  );
  await assert.rejects(buildSite(f), /regular files/);
});

test("source symlinks are rejected", async (t) => {
  const f = await fixture(t);
  const external = path.join(f.root, "external");
  await fs.mkdir(external);
  await fs.writeFile(path.join(external, "secret.mjs"), "must not ship");
  // A directory junction needs no Windows symlink privilege; Linux uses a
  // directory symlink. Both must fail the same lstat boundary check.
  await fs.symlink(
    external,
    path.join(f.source, "js"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(buildSite(f), /symlinks/);
});

test("required legal notices cannot be omitted from the artifact", async (t) => {
  const f = await fixture(t);
  await fs.unlink(path.join(f.root, "notices/TRADEMARKS.md"));
  await assert.rejects(buildSite(f), { code: "ENOENT" });
  await assert.rejects(fs.stat(f.output), { code: "ENOENT" });
});

test("catalog mirrors only hash-checked neutral firmware and strips private metadata", async (t) => {
  const f = releaseFixture();
  const result = await catalog(f);
  assert.equal(result.catalog.releases.length, 1);
  assert.equal(result.files.size, Object.keys(NEUTRAL_FILES).length);
  const entry = result.catalog.releases[0];
  assert.equal(entry.prerelease, false);
  assert.equal(
    entry.notesUrl,
    "https://github.com/example/radio/releases/tag/v1.0.0",
  );
  for (const a of entry.assets) {
    assert.equal(a.url, `firmware/v1.0.0/${NEUTRAL_FILES[a.kind]}`);
    assert.equal(a.sha256, sha256(result.files.get(a.url)));
    assert.equal(a.bytes, result.files.get(a.url).length);
  }
  assert(!JSON.stringify(result.catalog).includes("private"));
  assert(!f.downloaded.includes("private-station.ffw"));
  const site = await fixture(t);
  await buildSite({
    ...site,
    repository: "example/radio",
    catalogLoader: async () => result,
  });
  assert.deepEqual(
    (await files(site.output)).filter((n) => n.startsWith("firmware/")),
    [...result.files.keys()].sort(),
  );
});

test("drafts and prereleases are excluded by default; experimental never accepts drafts", async () => {
  for (const flags of [{ draft: true }, { prerelease: true }]) {
    const f = releaseFixture(flags);
    assert.equal((await catalog(f)).catalog.releases.length, 0);
    assert.equal(f.downloaded.length, 0);
  }
  const pre = releaseFixture({ prerelease: true });
  assert.equal(
    (await catalog(pre, { channel: "experimental" })).catalog.releases[0]
      .prerelease,
    true,
  );
  const draft = releaseFixture({ draft: true, prerelease: true });
  assert.equal(
    (await catalog(draft, { channel: "experimental" })).catalog.releases.length,
    0,
  );
});

test("a release without firmware metadata yields an honest empty catalog", async () => {
  const f = releaseFixture();
  f.release.assets = [];
  assert.deepEqual((await catalog(f)).catalog, { schema: 1, releases: [] });
  assert.equal(f.downloaded.length, 0);
});

test("unsafe tags and renamed private profiles cannot become output paths", async () => {
  for (const tag of [
    "../escape",
    "v1/../../escape",
    "%2e%2e",
    "v1?x",
    "CON",
    "v1.",
  ]) {
    const f = releaseFixture({ tag });
    await assert.rejects(catalog(f), /portable path segment/);
    assert.equal(f.downloaded.length, 0);
  }
  const f = releaseFixture();
  f.manifest.profiles[0].firmware_name = "../../private.ffw";
  f.refresh();
  await assert.rejects(catalog(f), /non-neutral/);
  const badId = releaseFixture();
  badId.manifest.profiles[0].build_id = 1234567890123456;
  badId.refresh();
  await assert.rejects(catalog(badId), /Invalid/);
});

test("manifest hash, firmware hash and declared asset size each fail closed", async () => {
  const badManifest = releaseFixture();
  badManifest.bodies.get("manifest.json")[5] ^= 1;
  await assert.rejects(catalog(badManifest), /manifest checksum/);
  const badFirmware = releaseFixture();
  badFirmware.bodies.get(NEUTRAL_FILES["rx-game"])[0] ^= 1;
  await assert.rejects(catalog(badFirmware), /Firmware checksum/);
  const badSize = releaseFixture();
  badSize.release.assets.find((a) => a.name === NEUTRAL_FILES["tx-bench"])
    .size++;
  await assert.rejects(catalog(badSize), /size mismatch/);
});

test("checksum disagreement, missing assets and duplicate profiles are rejected", async () => {
  const f = releaseFixture();
  f.manifest.profiles[0].firmware_sha256 = "b".repeat(64);
  f.refresh();
  await assert.rejects(catalog(f), /checksum disagree/);
  const missing = releaseFixture();
  missing.release.assets = missing.release.assets.filter(
    (a) => a.name !== "SHA256SUMS",
  );
  await assert.rejects(catalog(missing), /exactly one SHA256SUMS/);
  const duplicate = releaseFixture();
  duplicate.manifest.profiles.push(duplicate.manifest.profiles[0]);
  duplicate.refresh();
  await assert.rejects(catalog(duplicate), /duplicate firmware/);
  assert.throws(
    () =>
      parseChecksums(
        Buffer.from(
          `${"a".repeat(64)}  firmware.ffw\n${"b".repeat(64)}  firmware.ffw\n`,
        ),
      ),
    /duplicate/,
  );
});

test("oversized release assets are rejected before downloading firmware", async () => {
  const f = releaseFixture();
  f.release.assets.find((a) => a.name === NEUTRAL_FILES["tx-bench"]).size =
    5 * 1024 * 1024;
  await assert.rejects(catalog(f), /size\/state/);
  assert(!f.downloaded.includes(NEUTRAL_FILES["tx-bench"]));
});

test("GitHub token stays on API origin across binary-host redirects", async () => {
  const calls = [];
  const bytes = await githubBytes(
    "https://api.github.com/repos/example/radio/releases/assets/1",
    {
      token: "test-token",
      fetchImpl: async (url, options) => {
        calls.push({ url: String(url), headers: options.headers });
        return calls.length === 1
          ? new Response(null, {
              status: 302,
              headers: {
                location: "https://release-assets.githubusercontent.com/asset",
              },
            })
          : new Response("firmware");
      },
    },
  );
  assert.equal(bytes.toString(), "firmware");
  assert.equal(calls[0].headers.Authorization, "Bearer test-token");
  assert.equal(calls[1].headers.Authorization, undefined);
});

test("untrusted redirects, HTTP errors and oversized bodies fail rather than emptying catalog", async () => {
  await assert.rejects(
    githubBytes("https://api.github.com/test", {
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://example.invalid/leak" },
        }),
    }),
    /Untrusted/,
  );
  await assert.rejects(
    githubBytes("https://api.github.com/test", {
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://api.github.com:8443/leak" },
        }),
    }),
    /Untrusted/,
  );
  await assert.rejects(
    githubCatalog("example/radio", {
      fetchImpl: async () => new Response("", { status: 403 }),
    }),
    /403/,
  );
  await assert.rejects(
    githubBytes("https://api.github.com/test", {
      max: 2,
      fetchImpl: async () => new Response("abc"),
    }),
    /size limit/,
  );
  const empty = await githubCatalog("example/radio", {
    fetchImpl: async () => new Response("[]"),
  });
  assert.deepEqual(empty.catalog, { schema: 1, releases: [] });
});

test("CLI rejects unknown options and release channels", () => {
  assert.deepEqual(options(["--output", "site", "--channel", "stable"]), {
    output: "site",
    channel: "stable",
  });
  assert.throws(() => options(["--output"]), /Expected/);
  assert.throws(() => options(["--channel", "draft"]), /Unknown/);
});

test("one content version reaches HTML, CSS and every local module edge without changing source", async (t) => {
  const f = await fixture(t);
  const index = `<!-- <script src="./missing.mjs"></script> -->
<link rel="stylesheet" href="./styles.css?old=1#sheet">
<link rel="modulepreload" href="./js/shared.mjs?v=old">
<link rel="icon" href="./favicon.svg">
<script type="module" src="./app.mjs?v=0.1.0-2"></script>
<script type="module">import "./js/shared.mjs?old";</script>
<script src="https://example.invalid/external.js?v=external"></script>`;
  const app = `import { value } from "./js/shared.mjs?v=old";
import './js/side.mjs';
export { value as other } from './js/shared.mjs#export';
export * from './js/nested/child.mjs';
const lazy = () => import('./js/shared.mjs?another=old');
const templated = () => import(\`./js/side.mjs\`);
const nested = \`outer \${\`inner \${import('./js/shared.mjs')}\`}\`;
const example = 'import "./missing.mjs"';
// import './missing.mjs';
/* export * from './missing.mjs'; */
const regex = /import\\(".\\/missing.mjs"\\)/;
import external from 'https://example.invalid/module.mjs?v=external';
import packageName from 'package-name';
const location = import.meta.url;`;
  await f.put("index.html", index);
  await f.put("app.mjs", app);
  await f.put(
    "styles.css",
    `@import url('./fonts.css?v=old');\nbody{background:url(./favicon.svg#mark)}\n/* url(./missing.svg) */`,
  );
  await f.put(
    "fonts.css",
    `@import "https://example.invalid/font.css?v=external";`,
  );
  await f.put("favicon.svg", "<svg/>");
  await f.put("js/shared.mjs", "export const value = 7;");
  await f.put("js/side.mjs", "export const side = true;");
  await f.put(
    "js/nested/child.mjs",
    `export { value } from '../shared.mjs?v=different';`,
  );
  const result = await buildSite(f),
    v = result.assetVersion;
  assert.match(v, /^[a-f0-9]{64}$/);
  const built = async (name) => fs.readFile(path.join(f.output, name), "utf8");
  assert.ok((await built("index.html")).includes(`src="./app.mjs?v=${v}"`));
  assert.ok(
    (await built("index.html")).includes(`href="./styles.css?v=${v}#sheet"`),
  );
  assert.ok(
    (await built("index.html")).includes(`href="./js/shared.mjs?v=${v}"`),
  );
  assert.ok(
    (await built("index.html")).includes(`import "./js/shared.mjs?v=${v}";`),
  );
  assert.ok((await built("styles.css")).includes(`url('./fonts.css?v=${v}')`));
  assert.ok(
    (await built("styles.css")).includes(`url(./favicon.svg?v=${v}#mark)`),
  );
  assert.ok(
    (await built("fonts.css")).includes(
      "https://example.invalid/font.css?v=external",
    ),
  );
  const output = await built("app.mjs");
  assert.equal([...output.matchAll(new RegExp(`\\?v=${v}`, "g"))].length, 7);
  assert.ok(output.includes("const example = 'import \"./missing.mjs\"';"));
  assert.ok(output.includes("// import './missing.mjs';"));
  assert.ok(output.includes("import packageName from 'package-name';"));
  assert.ok(output.includes("https://example.invalid/module.mjs?v=external"));
  assert.ok(
    (await built("js/nested/child.mjs")).includes(`../shared.mjs?v=${v}`),
  );
  assert.equal(await fs.readFile(path.join(f.source, "app.mjs"), "utf8"), app);
  assert.equal(
    await fs.readFile(path.join(f.source, "index.html"), "utf8"),
    index,
  );
});

test("cache version is reproducible and changes for a dependency-only or stylesheet change", async (t) => {
  const f = await fixture(t);
  await f.put(
    "index.html",
    '<link href="./styles.css" rel="stylesheet"><script type="module" src="./app.mjs?v=0.1.0-2"></script>',
  );
  await f.put("app.mjs", 'import { x } from "./js/shared.mjs";');
  await f.put("js/shared.mjs", "export const x = 1;");
  const first = await buildSite(f);
  const second = await buildSite({ ...f, output: `${f.output}-same` });
  assert.equal(first.assetVersion, second.assetVersion);
  assert.equal(
    await fs.readFile(path.join(first.output, "app.mjs"), "utf8"),
    await fs.readFile(path.join(second.output, "app.mjs"), "utf8"),
  );
  await f.put("js/shared.mjs", "export const x = 2;");
  const changed = await buildSite({ ...f, output: `${f.output}-changed` });
  assert.notEqual(first.assetVersion, changed.assetVersion);
  assert.ok(
    (
      await fs.readFile(path.join(changed.output, "index.html"), "utf8")
    ).includes(`app.mjs?v=${changed.assetVersion}`),
  );
  assert.ok(
    (await fs.readFile(path.join(changed.output, "app.mjs"), "utf8")).includes(
      `shared.mjs?v=${changed.assetVersion}`,
    ),
  );
  await f.put("styles.css", "body { color: green; }");
  const css = await buildSite({ ...f, output: `${f.output}-css` });
  assert.notEqual(changed.assetVersion, css.assetVersion);
});

test("unpackaged or computed module dependencies fail with no partial site", async (t) => {
  for (const app of [
    'import "./js/private/missing.mjs";',
    'export * from "../outside.mjs";',
    'import("./js/" + name);',
    "import(moduleName);",
    "import(`./js/${name}.mjs`);",
  ]) {
    const f = await fixture(t);
    await f.put("app.mjs", app);
    await assert.rejects(buildSite(f), /not packaged|Computed|computed/);
    await assert.rejects(fs.stat(f.output), { code: "ENOENT" });
    assert.ok(
      !(await fs.readdir(f.root)).some((name) => name.includes(".stage-")),
    );
  }
});

test("missing stylesheet dependencies cannot leave an unversioned staged graph", async (t) => {
  const f = await fixture(t);
  await f.put("styles.css", '@import "./missing.css";');
  await assert.rejects(buildSite(f), /not packaged/);
  await assert.rejects(fs.stat(f.output), { code: "ENOENT" });
});


test("published station-data prereleases require the experimental channel", async () => {
  for (const kind of ["tx-digital-data-144", "tx-digital-data-dstar-144"]) {
    const f = releaseFixture({ tag: "v-next-experimental", prerelease: true, kinds: [kind] });
    assert.deepEqual((await catalog(f)).catalog.releases, []);
    assert.equal(f.downloaded.length, 0);
    const result = await catalog(f, { channel: "experimental" });
    assert.equal(result.catalog.releases.length, 1);
    assert.equal(result.catalog.releases[0].prerelease, true);
    assert.equal(result.catalog.releases[0].assets.length, 1);
    assert.equal(result.catalog.releases[0].assets[0].kind, kind);
    assert.equal(result.files.size, 1);
    assert(!f.downloaded.includes("private-station.ffw"));
  }
});
