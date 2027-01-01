#!/usr/bin/env node

/**
 * GH → CNB mirror core（CNB 流水线与 GH 发版后薄触发共用，镜像逻辑单一入口）。
 *
 * - CNB_TOKEN：CNB 侧全部写操作（CNB 流水线内置临时令牌 / GH secrets 注入）
 * - GH_TOKEN：GitHub API 认证（限流 5000/h/账号），Release 清单按实际 assets 精确
 *   对齐（不靠命名规则推断）
 * - git 同步直推：force push main/tags 对齐 GH（仓库已放开 force push；镜像为
 *   纯只读镜像，人工一律在 GitHub 侧操作）。CNB 令牌经 GIT_ASKPASS 注入，不拼进
 *   git URL/argv，共享 runner 的进程表不可见（fork.3 评审 4.2.2 判例）。
 * - 资产对齐：无条件 overwrite 全量重传——size 判等曾被等长新产物击穿
 *   （fork.3 P0-1 判例，version.json 白名单只是临时止血）；同步后做资产集合与
 *   version.json 内容收尾校验兜底。
 */

import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CNB_SLUG = process.env.CNB_SLUG || "xqitw/BrowserSkill";
const GH_REPO = process.env.GH_REPO || "xqitw/BrowserSkill";
const GH_REPO_URL = process.env.GH_REPO_URL || `https://github.com/${GH_REPO}.git`;
const CNB_TOKEN = process.env.CNB_TOKEN;
const CNB_TOKEN_USER = process.env.CNB_TOKEN_USER_NAME || "itxq";
const CNB_API_BASE = `https://api.cnb.cool/${CNB_SLUG}`;
const CNB_PUSH_URL = `https://cnb.cool/${CNB_SLUG}.git`;
const GH_TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;

if (!CNB_TOKEN) {
  console.error("CNB_TOKEN is required");
  process.exit(1);
}
if (!GH_TOKEN) {
  console.error("GH_TOKEN is required (anonymous 60/h shared quota breaks the mirror)");
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function cnb(method, path, body) {
  const res = await fetch(`${CNB_API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${CNB_TOKEN}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return {};
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text.slice(0, 200) };
  }
  if (!res.ok) throw new Error(`CNB ${method} ${path} → ${res.status}: ${text.slice(0, 200)}`);
  return data;
}

async function gh(path) {
  const headers = {
    "User-Agent": "browserskill-cnb-mirror",
    Accept: "application/vnd.github+json",
  };
  if (GH_TOKEN) headers.Authorization = `Bearer ${GH_TOKEN}`;
  // 429/403 限流与 5xx 指数退避重试；其余状态（404 等）直接抛，不掩盖真问题。
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(2 ** attempt * 2000);
    let res;
    try {
      res = await fetch(`https://api.github.com/repos/${GH_REPO}${path}`, { headers });
    } catch (error) {
      lastError = error;
      continue;
    }
    if (res.ok) return res.json();
    const status = res.status;
    if (status !== 403 && status !== 429 && status < 500) {
      throw new Error(`GH ${path} → ${status}`);
    }
    lastError = new Error(`GH ${path} → ${status}`);
  }
  throw lastError;
}

async function download(url) {
  const res = await fetch(url, { headers: { "User-Agent": "browserskill-cnb-mirror" } });
  if (!res.ok) throw new Error(`download ${url} → ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Git 镜像（直推形态）：force push main/tags 对齐 GH（仓库已放开 force push） */
async function gitMirrorDirect(work) {
  const ghGit = join(work, "gh.git");
  execSync(`git clone --bare "${GH_REPO_URL}" "${ghGit}"`, { stdio: "pipe" });
  // 令牌经 GIT_ASKPASS 子进程从环境读取：凭据不进 git argv 与远端 URL。
  const askpass = join(work, "cnb-askpass.sh");
  writeFileSync(
    askpass,
    `#!/bin/sh
case "$1" in
  Username*) printf '%s\n' "$CNB_TOKEN_USER" ;;
  Password*) printf '%s\n' "$CNB_TOKEN" ;;
esac
`,
  );
  chmodSync(askpass, 0o700);
  execSync(
    `git -C "${ghGit}" push --force "${CNB_PUSH_URL}" "refs/heads/main:refs/heads/main" "+refs/tags/*:refs/tags/*"`,
    { stdio: "pipe", env: { ...process.env, GIT_ASKPASS: askpass, CNB_TOKEN_USER } },
  );
  console.log("CNB main/tags force pushed (aligned with GH)");
}

async function uploadAsset(releaseId, asset, buf) {
  // confirmation 偶发 400「上传 token 无效或已过期」（fork.5 后实测：同一资产
  // 上一轮成功、本轮失败，秒级间隔非真过期）——整段重拿 upload_url 重试消化。
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const upload = await cnb("POST", `/-/releases/${releaseId}/asset-upload-url`, {
        asset_name: asset.name,
        size: buf.length,
        overwrite: true,
        ttl: 0,
      });
      const put = await fetch(upload.upload_url, {
        method: "PUT",
        body: buf,
        headers: { "Content-Type": "application/octet-stream" },
      });
      if (!put.ok) throw new Error(`asset PUT ${asset.name} → ${put.status}`);
      const parsed = new URL(upload.verify_url);
      const segment = parsed.pathname.split("/asset-upload-confirmation/")[1];
      const token = segment.split("/")[0];
      const assetPath = decodeURIComponent(segment.split("/").slice(1).join("/")).replace(
        /\/+/g,
        "/",
      );
      await cnb(
        "POST",
        `/-/releases/${releaseId}/asset-upload-confirmation/${token}/${assetPath}?ttl=0`,
      );
      console.log(
        `  asset uploaded: ${asset.name} (${buf.length} bytes)${attempt > 1 ? ` (attempt ${attempt})` : ""}`,
      );
      return;
    } catch (error) {
      lastError = error;
      // 中间失败留痕（复审建议 2）：区分「偶发 token 失效重试即愈」与
      // 「参数性永久失败三连白打」
      console.warn(
        `  upload attempt ${attempt} for ${asset.name} failed: ${error?.message ?? error}`,
      );
      if (attempt < 3) await sleep(2000 * attempt);
    }
  }
  throw lastError;
}

/** CI 构建目标名 → version.json 清单的平台 key（render-version-json.mjs 口径）。 */
const TARGET_TO_PLATFORM = {
  "aarch64-apple-darwin": "darwin-arm64",
  "x86_64-apple-darwin": "darwin-x64",
  "x86_64-unknown-linux-musl": "linux-x64",
  "aarch64-unknown-linux-musl": "linux-arm64",
  "x86_64-pc-windows-msvc": "windows-x64",
};

function manifestAssetNameToPlatform(name) {
  const match = name.match(/-([a-z0-9-]+)\.(?:tar\.gz|zip)$/);
  return match ? TARGET_TO_PLATFORM[match[1]] : undefined;
}

/** 上传前实测 buf 的 sha256 与清单记录一致；清单缺失或无该平台记录时跳过。 */
function verifyPayloadSha(tag, asset, buf, manifestJson) {
  if (!manifestJson) return;
  const platform = manifestAssetNameToPlatform(asset.name);
  const expected = platform && manifestJson.assets?.[platform]?.sha256;
  if (!expected) return;
  const actual = createHash("sha256").update(buf).digest("hex");
  if (actual !== expected) {
    throw new Error(
      `sync ${tag}: ${asset.name} sha256 ${actual} != manifest ${expected} — refusing to publish a payload the manifest does not vouch for`,
    );
  }
}

async function loadManifestJson(rel) {
  const manifest = rel.assets.find((a) => a.name === "version.json");
  if (!manifest) return null;
  try {
    return JSON.parse((await download(manifest.browser_download_url)).toString("utf8"));
  } catch {
    return null;
  }
}

/** CNB per-tag version.json 与 GH 清单逐字节一致（无清单资产的 release 恒 false）。 */
async function manifestAlignedWithGh(tag, rel) {
  const manifest = rel.assets.find((a) => a.name === "version.json");
  if (!manifest) return false;
  const ghManifest = await download(manifest.browser_download_url);
  const cnbManifest = await download(
    `https://cnb.cool/${CNB_SLUG}/-/releases/download/${tag}/version.json`,
  ).catch(() => null);
  return cnbManifest !== null && ghManifest.equals(cnbManifest);
}

/** 收尾一致性校验：镜像后拉回 CNB 侧状态与 GH 对账，不齐即红。 */
async function verifyRelease(tag, rel, isLatestCli) {
  const cnbAfter = await cnb("GET", `/-/releases/tags/${tag}`);
  const cnbAssets = new Map((cnbAfter.assets || []).map((a) => [a.name, a.size]));
  for (const asset of rel.assets) {
    if (cnbAssets.get(asset.name) !== asset.size) {
      throw new Error(
        `verify ${tag}: CNB asset ${asset.name} size ${cnbAssets.get(asset.name)} != GH ${asset.size}`,
      );
    }
  }
  if (cnbAssets.size !== rel.assets.length) {
    throw new Error(
      `verify ${tag}: CNB has ${cnbAssets.size} assets, GH release has ${rel.assets.length}`,
    );
  }
  // version.json 是国内 update 源（latest/download 直连）的清单，逐字节对账；
  // 大资产不回源下载——GH 侧清单↔资产配对由 release-assets.yml 发布门禁保证。
  // per-tag 附件下载路径为 /-/releases/download/{tag}/{filename}（无 tags 段；
  // 首战曾误拼 /-/releases/tags/{tag}/download/... 被 CNB 以 SPA HTML 页响应，
  // 被本校验当场咬住——校验逻辑价值实证）。
  const manifest = rel.assets.find((a) => a.name === "version.json");
  if (manifest) {
    const ghManifest = await download(manifest.browser_download_url);
    const cnbManifest = await download(
      `https://cnb.cool/${CNB_SLUG}/-/releases/download/${tag}/version.json`,
    );
    if (!ghManifest.equals(cnbManifest)) {
      throw new Error(`verify ${tag}: CNB version.json diverges from the GH manifest`);
    }
    if (isLatestCli) {
      const cnbLatest = await download(
        `https://cnb.cool/${CNB_SLUG}/-/releases/latest/download/version.json`,
      );
      if (!ghManifest.equals(cnbLatest)) {
        throw new Error(
          `verify ${tag}: CNB latest/download/version.json (the bsk update source) diverges from the GH manifest`,
        );
      }
    }
  }
  console.log(`  verified: ${rel.assets.length} assets aligned with GH`);
}

/** Release 镜像：增量对齐 GH assets（复审 R4）+ 元数据校正 + 收尾校验 */
async function syncRelease(rel, isLatestCli) {
  const tag = rel.tag_name;
  console.log(`=== ${tag} (prerelease=${rel.prerelease}) ===`);

  let cnbRel;
  // make_latest 仅最新 CLI release（复审 R5）：CNB 的 latest 决定国内 update
  // 源路由，多个 cli release 恒 true 会按 PATCH 顺序脆弱地抢位。
  const wantMakeLatest = isLatestCli ? "true" : "false";
  try {
    cnbRel = await cnb("GET", `/-/releases/tags/${tag}`);
    // 存量 release 元数据校正：历史上两条镜像链写入口径不一致（fork.3 P0-5
    // 判例）。make_latest 错位会改写 update 源路由（复审 R5），校正失败判红，
    // 不再降级为警告。
    if (String(cnbRel.make_latest) !== wantMakeLatest || cnbRel.prerelease !== rel.prerelease) {
      await cnb("PATCH", `/-/releases/${cnbRel.id}`, {
        name: rel.name || tag,
        body: rel.body || "",
        prerelease: rel.prerelease,
        make_latest: wantMakeLatest,
      });
      console.log("  CNB release metadata corrected");
    }
  } catch (error) {
    if (!/\b404\b/.test(String(error?.message ?? error))) throw error;
    cnbRel = await cnb("POST", `/-/releases`, {
      tag_name: tag,
      name: rel.name || tag,
      body: rel.body || "",
      prerelease: rel.prerelease,
      make_latest: wantMakeLatest,
    });
    console.log("  CNB release created");
  }

  // 增量对齐（复审 R4）：资产集合（名+size）与 version.json 对账都一致才跳过
  // 重传——随 release 累积，无条件全量 overwrite 会逼近 sync-cnb 的 20min
  // 超时。等长变内容由 version.json 逐字节对账兜底（对账不过 → 全量 overwrite）。
  const existing = new Map((cnbRel.assets || []).map((a) => [a.name, a.size]));
  const sizesAligned =
    rel.assets.every((a) => existing.get(a.name) === a.size) && existing.size === rel.assets.length;
  const aligned = sizesAligned && (await manifestAlignedWithGh(tag, rel));
  if (aligned) {
    console.log("  assets aligned (sizes + manifest); skipping re-upload");
  } else {
    const ghManifestJson = await loadManifestJson(rel);
    for (const asset of rel.assets) {
      console.log(`  asset to sync: ${asset.name}`);
      const buf = await download(asset.browser_download_url);
      if (buf.length !== asset.size) {
        throw new Error(`downloaded ${asset.name} size ${buf.length} != ${asset.size}`);
      }
      // 上传前实测 sha256 与清单一致（复审 R5）：清单承诺的内容才允许上 CNB，
      // 强于「门禁保证 GH 侧配对」的间接链路。
      verifyPayloadSha(tag, asset, buf, ghManifestJson);
      await uploadAsset(cnbRel.id, asset, buf);
    }
  }
  await verifyRelease(tag, rel, isLatestCli);
}

// 分页拉全 releases（per_page 上限之外的旧版本也要镜像）
const releases = [];
for (let page = 1; ; page++) {
  const batch = await gh(`/releases?per_page=100&page=${page}`);
  if (!Array.isArray(batch) || batch.length === 0) break;
  releases.push(...batch.filter((r) => !r.draft));
}
// make_latest 约定 latest 恒为 CLI release；仅对 GH 侧最新 cli-v release 校验
// latest/download/version.json 端点（旧 tag 重同步时避免误比新 latest）。
const latestCliTag = releases.find((r) => r.tag_name.startsWith("cli-v"))?.tag_name;
const work = mkdtempSync(join(tmpdir(), "ghmirror-"));
try {
  await gitMirrorDirect(work);
  for (const rel of releases) {
    await syncRelease(rel, rel.tag_name === latestCliTag);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log("mirror done");
