import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { buildSite } from "../scripts/build.mjs";

const names = ["ferrite-reader-0.9.9.btf", "ferrite-reader-0.9.9.btf.minisig"];
const readerSource = fileURLToPath(new URL("../reader/", import.meta.url));
const hash = (b) => createHash("sha256").update(b).digest("hex");
async function fixture(t, { module = true, assets = true } = {}) {
  const parent = path.resolve(os.tmpdir());
  const root = await fs.mkdtemp(path.join(parent, "rt950-reader-assets-"));
  t.after(async () => {
    assert.equal(path.dirname(root), parent);
    assert(path.basename(root).startsWith("rt950-reader-assets-"));
    await fs.rm(root, { recursive: true, force: true });
  });
  const source = path.join(root, "web"), output = path.join(root, "site");
  await fs.mkdir(source);
  async function put(name, content = "fixture") {
    const file = path.join(source, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  for (const name of ["index.html", "styles.css", "app.mjs"]) await put(name);
  await fs.mkdir(path.join(root, "notices"));
  for (const name of ["LICENSE.md", "THIRD-PARTY-LICENSES.md", "TRADEMARKS.md"])
    await fs.writeFile(path.join(root, "notices", name), `notice ${name}`);
  if (module) await put("js/stock-reader.mjs", "export const fixture = true;\n");
  if (assets) {
    await fs.mkdir(path.join(source, "reader"));
    for (const name of names)
      await fs.copyFile(path.join(readerSource, name), path.join(source, "reader", name));
  }
  return { root, source, output, put };
}
async function noOutput(f) {
  await assert.rejects(fs.stat(f.output), { code: "ENOENT" });
  assert(!((await fs.readdir(f.root)).some((name) => name.startsWith("site.stage-"))));
}

test("synthetic sites without stock reader still build without reader assets", async (t) => {
  const f = await fixture(t, { module: false, assets: false });
  await buildSite(f);
  await assert.rejects(fs.stat(path.join(f.output, "reader")), { code: "ENOENT" });
});

test("pinned official reader pair passes size SHA and signature checks and remains exact", async (t) => {
  const f = await fixture(t);
  const result = await buildSite(f);
  assert.match(result.assetVersion, /^[a-f0-9]{64}$/);
  assert.deepEqual((await fs.readdir(path.join(f.output, "reader"))).sort(), [...names].sort());
  for (const name of names) {
    const expected = await fs.readFile(path.join(readerSource, name));
    const actual = await fs.readFile(path.join(f.output, "reader", name));
    assert.deepEqual(actual, expected);
  }
  const reader = await fs.readFile(path.join(f.output, "reader", names[0]));
  assert.equal(reader.length, 38912);
  assert.equal(hash(reader), "3374ffb873b7d2cf22ec1c77f3a7bb0ab444b0267120120a5245ad83ec41114b");
  assert.deepEqual((await fs.readdir(path.join(f.output, "notices"))).sort(),
    ["LICENSE.md", "THIRD-PARTY-LICENSES.md", "TRADEMARKS.md"].sort());
});

test("explicit reader allowlist excludes private backups stock firmware and source metadata", async (t) => {
  const f = await fixture(t);
  for (const name of ["original.fbin", "stock.BTF", "private-backup.bin", "README.md", ".gitattributes"])
    await f.put(`reader/${name}`, "PRIVATE-FIXTURE-DO-NOT-SHIP");
  await f.put("reader/private/marker.bin", "PRIVATE-FIXTURE-DO-NOT-SHIP");
  await buildSite(f);
  assert.deepEqual((await fs.readdir(path.join(f.output, "reader"))).sort(), [...names].sort());
});

test("stock reader module cannot build without the complete pinned asset pair", async (t) => {
  const absent = await fixture(t, { assets: false });
  await assert.rejects(buildSite(absent), /reader assets are missing/);
  await noOutput(absent);
  for (const name of names) {
    const f = await fixture(t);
    await fs.unlink(path.join(f.source, "reader", name));
    await assert.rejects(buildSite(f), /Required reader asset missing/);
    await noOutput(f);
  }
});

test("supplying reader assets without a reader module still validates and packages the pair", async (t) => {
  const f = await fixture(t, { module: false });
  await buildSite(f);
  assert.equal((await fs.stat(path.join(f.output, "reader", names[0]))).size, 38912);
});

test("corrupt reader or signature and wrong-size reader refuse output before staging", async (t) => {
  for (const name of names) {
    const f = await fixture(t);
    const filename = path.join(f.source, "reader", name);
    const original = await fs.readFile(filename);
    original[50] ^= 1;
    await fs.writeFile(filename, original);
    await assert.rejects(buildSite(f), /Pinned reader asset SHA-256 mismatch/);
    await noOutput(f);
  }
  const short = await fixture(t);
  const filename = path.join(short.source, "reader", names[0]);
  const original = await fs.readFile(filename);
  await fs.writeFile(filename, original.subarray(0, original.length - 1));
  await assert.rejects(buildSite(short), /wrong size/);
  await noOutput(short);
});

test("reader directories cannot be symlinked into unrelated files", async (t) => {
  const f = await fixture(t, { assets: false });
  const external = path.join(f.root, "external");
  await fs.mkdir(external);
  for (const name of names)
    await fs.copyFile(path.join(readerSource, name), path.join(external, name));
  await fs.symlink(external, path.join(f.source, "reader"),
    process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(buildSite(f), /without symlinks/);
  await noOutput(f);
});

test("hard-linked reader files are refused even when their bytes match", async (t) => {
  const f = await fixture(t);
  const filename = path.join(f.source, "reader", names[0]);
  await fs.link(filename, path.join(f.root, "reader-alias.btf"));
  await assert.rejects(buildSite(f), /regular files/);
  await noOutput(f);
});
