// Fork 供应链守卫：安装链与内嵌 skill 不得指向上游 Tencent/BrowserSkill，
// 防止 agent 按文档/运行时提示装回无补丁的上游 CLI（fork.3 评审 P0-2 判例）；
// 运行面亦不得引用上游 CWS 扩展 ID（fork.3 复审：doctor 提示曾指上游商店，
// slug 字面守卫拦不住 ID 残留）。
// 清单式扫描：只锁「agent/用户会照着装、照着连」的运行面（README.md 在清单
// 内，其 trending 徽章 URL 为 Tencent--BrowserSkill 双横线形态故不命中）；
// CHANGELOG、docs/releases 历史、evals/fixture 溯源、scripts/
// update-readme-contributors.mjs（上游贡献者表工具，fork 不运行、其单测
// 自消费）等非运行面不在清单内。
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const UPSTREAM = "Tencent/BrowserSkill";
const UPSTREAM_CWS_ID = "hhcmgoofomhgciiibhipgmgkgnoenaoi";
const UPSTREAM_EDGE_ID = "emacgiaaaiojkkpkddmmdfhmokgmnikg";

const exactFiles = [
  "README.md",
  "README.zh-CN.md",
  "AGENT_INSTALL.md",
  "install.sh",
  "install.ps1",
  "crates/bsk-cli/README.md",
  "crates/bsk-cli/Cargo.toml",
  "crates/bsk-cli/src/cli/doctor.rs",
  "crates/bsk-cli/src/ipc_client.rs",
  "crates/bsk-protocol/Cargo.toml",
  "apps/extension/PRIVACY.md",
  "apps/extension/PRIVACY.zh-CN.md",
  "packages/dsh-plugin-browserskill/package.json",
  "packages/dsh-plugin-browserskill/README.md",
  ".github/ISSUE_TEMPLATE/bug_report.yml",
  ".github/ISSUE_TEMPLATE/feature_request.yml",
];

function collectMarkdown(dir) {
  const out = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectMarkdown(full));
    else if (entry.endsWith(".md")) out.push(full);
  }
  return out;
}

const skillDir = join(repoRoot, "crates", "bsk-cli", "skill");
const targets = [...exactFiles, ...collectMarkdown(skillDir).map((p) => relative(repoRoot, p))];

let checked = 0;
for (const rel of targets) {
  const text = readFileSync(join(repoRoot, rel), "utf8");
  assert(
    !text.includes(UPSTREAM),
    `${rel} must not reference upstream ${UPSTREAM}: agents follow install-chain links and would install the unpatched upstream CLI`,
  );
  assert(
    !text.includes(UPSTREAM_CWS_ID),
    `${rel} must not reference the upstream CWS extension id ${UPSTREAM_CWS_ID}: its listing ships no fork patches`,
  );
  assert(
    !text.includes(UPSTREAM_EDGE_ID),
    `${rel} must not reference the upstream Edge Add-ons id ${UPSTREAM_EDGE_ID}: its listing ships no fork patches`,
  );
  checked += 1;
}
console.log(
  `fork reference guard passed: ${checked} files clean of ${UPSTREAM}, ${UPSTREAM_CWS_ID} and ${UPSTREAM_EDGE_ID}`,
);
