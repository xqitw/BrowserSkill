#!/usr/bin/env bash
# darwin 双包手动构建补挂 SOP（2026-12-24 拍板：GitHub 免费 macOS 池随机回收
# 长构建、self-hosted 家用网络 checkout 间歇死无代码解，darwin 包不进 CI，
# 由本机（Mac-mini，arm64）构建后上传补挂；aarch64 原生 + x86_64 交叉）。
#
# 前置：钉版 toolchain 已装（rust-toolchain.toml，rustup 自动装）、
#       x86_64-apple-darwin target 已装（rustup target add x86_64-apple-darwin）、
#       gh 已认证且对本仓有 release 写权限、在仓库根目录运行。
#
# 用法: scripts/release-darwin-manual.sh <version>   # 如 0.7.1-fork.4
#
# 发版时序：打 tag → CI 构建 linux×2 + win（Release Assets 自动挂 3 件 +
# 首渲 3 平台清单）→ 本脚本补挂 darwin 双包并重渲 5 平台清单 → 触发 CNB 镜像。
set -euo pipefail

VERSION="${1:?version required, e.g. 0.7.1-fork.4}"
VERSION="${VERSION#v}"
TAG="cli-v${VERSION}"
REPO="${GITHUB_REPOSITORY:-xqitw/BrowserSkill}"

[ -f Cargo.toml ] || { echo "run from the repository root" >&2; exit 1; }
case "$(uname -s)/$(uname -m)" in
  Darwin/arm64) ;;
  *) echo "::error::designed for arm64 macOS (Mac-mini), got $(uname -s)/$(uname -m)" >&2; exit 1 ;;
esac
gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1 || {
  echo "::error::release ${TAG} not found — run this after Release Assets attached the CI-built artifacts" >&2
  exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
DIST="$WORK/dist"
mkdir -p "$DIST"

echo "=== 1/4 build darwin pair (aarch64 native + x86_64 cross) ==="
rustup target add aarch64-apple-darwin x86_64-apple-darwin
cargo build --release --locked -p bsk --target aarch64-apple-darwin
cargo build --release --locked -p bsk --target x86_64-apple-darwin
tar -czf "$DIST/bsk-v${VERSION}-aarch64-apple-darwin.tar.gz" -C "target/aarch64-apple-darwin/release" bsk
tar -czf "$DIST/bsk-v${VERSION}-x86_64-apple-darwin.tar.gz" -C "target/x86_64-apple-darwin/release" bsk

echo "=== 2/4 payload architecture self-check ==="
for tgz in "$DIST"/bsk-v*.tar.gz; do
  case "$tgz" in
    *aarch64*) WANT='(arm64|aarch64)' ;;
    *x86_64*) WANT='x86-64' ;;
    *) echo "::error::unexpected archive name: $tgz" >&2; exit 1 ;;
  esac
  GOT="$(tar -xzf "$tgz" -O bsk | file -)"
  echo "$(basename "$tgz") → $GOT"
  echo "$GOT" | grep -qE "$WANT" || { echo "::error::$tgz payload architecture mismatch" >&2; exit 1; }
  if [[ "$tgz" == *x86_64* ]] && echo "$GOT" | grep -qE 'arm64|aarch64'; then
    echo "::error::$tgz payload is ARM, expected x86-64" >&2
    exit 1
  fi
done

echo "=== 3/4 attach to GH Release ${TAG} and re-render full manifest ==="
for tgz in "$DIST"/bsk-v*.tar.gz; do
  gh release upload "$TAG" "$tgz" --repo "$REPO" --clobber
done
# 聚齐 5 件（CI 已挂的 3 件拉回本地）后按完整平台集重渲清单
gh release download "$TAG" --repo "$REPO" -D "$DIST" --clobber --pattern 'bsk-v*'
node scripts/render-version-json.mjs \
  --version "$VERSION" --repo "$REPO" \
  --server-url https://github.com \
  --branch main \
  --dist "$DIST" --out "$DIST/version.json"
gh release upload "$TAG" "$DIST/version.json" --repo "$REPO" --clobber

echo "=== 4/4 manifest ↔ payload reconciliation ==="
python3 - "$DIST/version.json" "$DIST" <<'PY'
import hashlib, json, os, sys
manifest = json.load(open(sys.argv[1]))
dist = sys.argv[2]
assert len(manifest["assets"]) == 5, f"expected 5 platforms, got {list(manifest['assets'])}"
for platform, entry in manifest["assets"].items():
    name = entry["url"].rsplit("/", 1)[-1]
    actual = hashlib.sha256(open(os.path.join(dist, name), "rb").read()).hexdigest()
    assert actual == entry["sha256"], f"{name}: {actual} != {entry['sha256']}"
    print(f"  {platform}: {entry['sha256'][:16]}… ok")
PY
echo "done. CNB mirror: gh workflow run sync-cnb.yml --repo ${REPO} for immediate sync, or wait for the 2h cron."
