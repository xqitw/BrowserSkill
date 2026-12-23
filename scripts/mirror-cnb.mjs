#!/usr/bin/env node

/**
 * GH → CNB mirror core（CNB 流水线内执行）。
 *
 * - CNB_TOKEN：流水线内置本仓 rw 临时令牌（CNB 侧全部写操作）
 * - GH_TOKEN：imports 密钥仓注入（api-key/env-github.yml）——GitHub API
 *   认证调用（限流 5000/h/账号，匿名共享 IP 配额不可控的问题就此消除），
 *   Release 清单按实际 assets 精确对齐（不靠命名规则推断）
 * - git 同步直推：force push main（仓库已放开 force push；镜像为纯只读镜像，
 *   main 只由本流水线写入，人工一律在 GitHub 侧操作）
 */

import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CNB_SLUG = process.env.CNB_SLUG || "xqitw/BrowserSkill";
const GH_REPO = process.env.GH_REPO || "xqitw/BrowserSkill";
const GH_REPO_URL = process.env.GH_REPO_URL || `https://github.com/${GH_REPO}.git`;
const CNB_TOKEN = process.env.CNB_TOKEN;
const CNB_TOKEN_USER = process.env.CNB_TOKEN_USER_NAME || "itxq";
const CNB_API_BASE = `https://api.cnb.cool/${CNB_SLUG}`;
const CNB_PUSH_URL = `https://${CNB_TOKEN_USER}:${CNB_TOKEN}@cnb.cool/${CNB_SLUG}.git`;
const GH_TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;

if (!CNB_TOKEN) {
  console.error("CNB_TOKEN is required");
  process.exit(1);
}
if (!GH_TOKEN) {
  console.error("GH_TOKEN is required (anonymous 60/h shared quota breaks the mirror)");
  process.exit(1);
}

function sh(cmd, opts = {}) {
  return execSync(cmd, { stdio: "pipe", ...opts })
    .toString()
    .trim();
}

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
  const res = await fetch(`https://api.github.com/repos/${GH_REPO}${path}`, { headers });
  if (!res.ok) throw new Error(`GH ${path} → ${res.status}`);
  return res.json();
}

async function download(url) {
  const res = await fetch(url, { headers: { "User-Agent": "browserskill-cnb-mirror" } });
  if (!res.ok) throw new Error(`download ${url} → ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Git 镜像（直推形态）：force push main/tags 对齐 GH（仓库已放开 force push） */
async function gitMirrorDirect() {
  const work = mkdtempSync(join(tmpdir(), "ghmirror-"));
  const ghGit = join(work, "gh.git");
  try {
    execSync(`git clone --bare "${GH_REPO_URL}" "${ghGit}"`, { stdio: "pipe" });
    execSync(
      `git -C "${ghGit}" push --force "${CNB_PUSH_URL}" "refs/heads/main:refs/heads/main" "+refs/tags/*:refs/tags/*"`,
      { stdio: "pipe" },
    );
  } catch (error) {
    // execSync 失败时 stderr 含带 CNB_TOKEN 的远端 URL——脱敏后再抛，避免令牌进流水线日志。
    const message = String(error?.message ?? error).replaceAll(CNB_PUSH_URL, "https://itxq:***@cnb.cool/...");
    throw new Error(message);
  }
  console.log("CNB main/tags force pushed (aligned with GH)");
}

/** Release 镜像：按 GH 实际 assets 精确对齐（按名+大小幂等） */
async function syncRelease(rel) {
  const tag = rel.tag_name;
  console.log(`=== ${tag} (prerelease=${rel.prerelease}) ===`);

  let cnbRel;
  try {
    cnbRel = await cnb("GET", `/-/releases/tags/${tag}`);
  } catch {
    cnbRel = await cnb("POST", `/-/releases`, {
      tag_name: tag,
      name: rel.name || tag,
      body: rel.body || "",
      prerelease: rel.prerelease,
      make_latest: tag.startsWith("cli-v") ? "true" : "false",
    });
    console.log("  CNB release created");
  }

  const existing = new Map((cnbRel.assets || []).map((a) => [a.name, a]));
  for (const asset of rel.assets) {
    const have = existing.get(asset.name);
    // version.json is fixed-size across versions (only released_at/sha256s
    // change inside), so size equality proves nothing — always re-upload it.
    const unchanged = have && have.size === asset.size && asset.name !== "version.json";
    if (unchanged) {
      console.log(`  asset ok: ${asset.name}`);
      continue;
    }
    console.log(`  asset to sync: ${asset.name}`);
    const buf = await download(asset.browser_download_url);
    if (buf.length !== asset.size) {
      throw new Error(`downloaded ${asset.name} size ${buf.length} != ${asset.size}`);
    }
    const upload = await cnb("POST", `/-/releases/${cnbRel.id}/asset-upload-url`, {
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
    const token = parsed.pathname.split("/asset-upload-confirmation/")[1].split("/")[0];
    const assetPath = decodeURIComponent(
      parsed.pathname.split("/asset-upload-confirmation/")[1].split("/").slice(1).join("/"),
    );
    await cnb(
      "POST",
      `/-/releases/${cnbRel.id}/asset-upload-confirmation/${token}/${assetPath}?ttl=0`,
    );
    console.log(`  asset uploaded: ${asset.name} (${buf.length} bytes)`);
  }
}

// 分页拉全 releases（per_page 上限之外的旧版本也要镜像）
const releases = [];
for (let page = 1; ; page++) {
  const batch = await gh(`/releases?per_page=100&page=${page}`);
  if (!Array.isArray(batch) || batch.length === 0) break;
  releases.push(...batch.filter((r) => !r.draft));
}
await gitMirrorDirect();
for (const rel of releases) {
  await syncRelease(rel);
}
console.log("mirror done");
