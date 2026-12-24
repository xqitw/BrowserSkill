// Fork 供应链守卫：安装链与内嵌 skill 不得指向上游 Tencent/BrowserSkill，
// 防止 agent 按文档/运行时提示装回无补丁的上游 CLI（fork.3 评审 P0-2 判例）。
// 清单式扫描：只锁「agent/用户会照着装、照着连」的运行面；CHANGELOG、
// docs/releases 历史、evals/fixture 溯源、README trending 徽章等历史事实不在清单内。
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const UPSTREAM = "Tencent/BrowserSkill";

const exactFiles = [
  "README.md",
  "README.zh-CN.md",
  "AGENT_INSTALL.md",
  "install.sh",
  "install.ps1",
  "crates/bsk-cli/README.md",
  "crates/bsk-cli/Cargo.toml",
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
const targets = [
  ...exactFiles,
  ...collectMarkdown(skillDir).map((p) => relative(repoRoot, p)),
];

let checked = 0;
for (const rel of targets) {
  const text = readFileSync(join(repoRoot, rel), "utf8");
  assert(
    !text.includes(UPSTREAM),
    `${rel} must not reference upstream ${UPSTREAM}: agents follow install-chain links and would install the unpatched upstream CLI`,
  );
  checked += 1;
}
console.log(`fork reference guard passed: ${checked} files clean of ${UPSTREAM}`);
