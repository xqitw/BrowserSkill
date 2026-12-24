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
  const token = parsed.pathname.split("/asset-upload-confirmation/")[1].split("/")[0];
  const assetPath = decodeURIComponent(
    parsed.pathname.split("/asset-upload-confirmation/")[1].split("/").slice(1).join("/"),
  );
  await cnb(
    "POST",
    `/-/releases/${releaseId}/asset-upload-confirmation/${token}/${assetPath}?ttl=0`,
  );
  console.log(`  asset uploaded: ${asset.name} (${buf.length} bytes)`);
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

/** Release 镜像：无条件全量对齐 GH assets + 元数据校正 + 收尾校验 */
async function syncRelease(rel, isLatestCli) {
  const tag = rel.tag_name;
  console.log(`=== ${tag} (prerelease=${rel.prerelease}) ===`);

  let cnbRel;
  try {
    cnbRel = await cnb("GET", `/-/releases/tags/${tag}`);
    // 存量 release 元数据校正：历史上两条镜像链写入口径不一致（fork.3 P0-5
    // 判例），统一对齐 GH 侧与「latest 恒为 CLI release」约定。元数据不齐不
    // 损坏数据，校正失败降级为警告，不阻断镜像。
    const wantMakeLatest = tag.startsWith("cli-v") ? "true" : "false";
    if (String(cnbRel.make_latest) !== wantMakeLatest || cnbRel.prerelease !== rel.prerelease) {
      try {
        await cnb("PATCH", `/-/releases/${cnbRel.id}`, {
          name: rel.name || tag,
          body: rel.body || "",
          prerelease: rel.prerelease,
          make_latest: wantMakeLatest,
        });
        console.log("  CNB release metadata corrected");
      } catch (error) {
        console.error(`  metadata correction failed (non-fatal): ${error?.message ?? error}`);
      }
    }
  } catch (error) {
    if (!/\b404\b/.test(String(error?.message ?? error))) throw error;
    cnbRel = await cnb("POST", `/-/releases`, {
      tag_name: tag,
      name: rel.name || tag,
      body: rel.body || "",
      prerelease: rel.prerelease,
      make_latest: tag.startsWith("cli-v") ? "true" : "false",
    });
    console.log("  CNB release created");
  }

  // 无条件全量 overwrite：GH assets 是唯一真源，不靠启发式判等跳过。
  for (const asset of rel.assets) {
    console.log(`  asset to sync: ${asset.name}`);
    const buf = await download(asset.browser_download_url);
    if (buf.length !== asset.size) {
      throw new Error(`downloaded ${asset.name} size ${buf.length} != ${asset.size}`);
    }
    await uploadAsset(cnbRel.id, asset, buf);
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
