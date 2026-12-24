import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(scriptDir, "render-version-json.mjs");

test("renders asset URLs with sha256 checksums from dist files", () => {
  const tmp = mkdtempSync(join(tmpdir(), "bsk-version-json-"));
  const dist = join(tmp, "dist");
  const out = join(tmp, "version.json");
  const version = "9.8.7";
  const archive = `bsk-v${version}-aarch64-apple-darwin.tar.gz`;
  const archiveBytes = Buffer.from("fake darwin arm64 archive\n");
  mkdirSync(dist);
  writeFileSync(join(dist, archive), archiveBytes);
  writeFileSync(join(dist, `bsk-v${version}-x86_64-apple-darwin.tar.gz`), "darwin x64\n");
  writeFileSync(join(dist, `bsk-v${version}-x86_64-unknown-linux-musl.tar.gz`), "linux x64\n");
  writeFileSync(join(dist, `bsk-v${version}-aarch64-unknown-linux-musl.tar.gz`), "linux arm64\n");
  writeFileSync(join(dist, `bsk-v${version}-x86_64-pc-windows-msvc.zip`), "windows x64\n");

  execFileSync(process.execPath, [
    scriptPath,
    "--version",
    version,
    "--repo",
    "Tencent/BrowserSkill",
    "--dist",
    dist,
    "--out",
    out,
  ]);

  const manifest = JSON.parse(readFileSync(out, "utf8"));
  const expectedSha = createHash("sha256").update(archiveBytes).digest("hex");
  assert.equal(
    manifest.assets["darwin-arm64"].url,
    `https://github.com/Tencent/BrowserSkill/releases/download/cli-v${version}/${archive}`,
  );
  assert.equal(manifest.assets["darwin-arm64"].sha256, expectedSha);
  assert(!("partial" in manifest), "full render must not carry the partial marker");
});

test("allow-missing skips unbuilt platforms instead of failing", () => {
  const tmp = mkdtempSync(join(tmpdir(), "bsk-version-json-"));
  const dist = join(tmp, "dist");
  const out = join(tmp, "version.json");
  const version = "9.8.7";
  mkdirSync(dist);
  // 仅构建 linux 双包（darwin 手动补挂 SOP 的首渲形态）
  writeFileSync(join(dist, `bsk-v${version}-x86_64-unknown-linux-musl.tar.gz`), "linux x64\n");
  writeFileSync(join(dist, `bsk-v${version}-aarch64-unknown-linux-musl.tar.gz`), "linux arm64\n");

  // 默认严格模式：缺平台即 exit 1
  let strict;
  try {
    execFileSync(process.execPath, [
      scriptPath,
      "--version",
      version,
      "--repo",
      "xqitw/BrowserSkill",
      "--dist",
      dist,
      "--out",
      join(tmp, "strict.json"),
    ]);
    strict = 0;
  } catch (error) {
    strict = error.status;
  }
  assert.notEqual(strict, 0, "missing platforms must fail without --allow-missing");

  // --allow-missing --partial：缺失平台跳过条目并打中间态标记
  execFileSync(process.execPath, [
    scriptPath,
    "--version",
    version,
    "--repo",
    "xqitw/BrowserSkill",
    "--dist",
    dist,
    "--out",
    out,
    "--allow-missing",
    "--partial",
  ]);
  const manifest = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(Object.keys(manifest.assets).sort(), ["linux-arm64", "linux-x64"]);
  assert(!("darwin-arm64" in manifest.assets), "unbuilt darwin entries must be omitted");
  assert.equal(manifest.partial, true, "partial marker must flag the interim manifest");
});

test("allow-missing skips unbuilt platforms instead of failing", () => {
  const tmp = mkdtempSync(join(tmpdir(), "bsk-version-json-"));
  const dist = join(tmp, "dist");
  const out = join(tmp, "version.json");
  const version = "9.8.7";
  mkdirSync(dist);
  // 仅构建 linux 双包（darwin 手动补挂 SOP 的首渲形态）
  writeFileSync(join(dist, `bsk-v${version}-x86_64-unknown-linux-musl.tar.gz`), "linux x64\n");
  writeFileSync(join(dist, `bsk-v${version}-aarch64-unknown-linux-musl.tar.gz`), "linux arm64\n");

  // 默认严格模式：缺平台即 exit 1
  let strict;
  try {
    execFileSync(process.execPath, [
      scriptPath,
      "--version",
      version,
      "--repo",
      "xqitw/BrowserSkill",
      "--dist",
      dist,
      "--out",
      join(tmp, "strict.json"),
    ]);
    strict = 0;
  } catch (error) {
    strict = error.status;
  }
  assert.notEqual(strict, 0, "missing platforms must fail without --allow-missing");

  // --allow-missing：缺失平台跳过条目，仅渲染已构建平台
  execFileSync(process.execPath, [
    scriptPath,
    "--version",
    version,
    "--repo",
    "xqitw/BrowserSkill",
    "--dist",
    dist,
    "--out",
    out,
    "--allow-missing",
  ]);
  const manifest = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(Object.keys(manifest.assets).sort(), ["linux-arm64", "linux-x64"]);
  assert(!("darwin-arm64" in manifest.assets), "unbuilt darwin entries must be omitted");
});
