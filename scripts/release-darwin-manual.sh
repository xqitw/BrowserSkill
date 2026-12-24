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
# 首渲 3 平台 partial 清单）→ 本脚本补挂 darwin 双包并重渲 5 平台完整清单
# → 自动触发 CNB 镜像并核验两侧清单均为 5 平台。
#
# 防呆（fork.4 达标复审第三节）：0/4 段校验 HEAD==tag commit、工作树干净、
# Cargo.toml 版本==入参——三关不过即拒，杜绝混版本资产集；清单对账前置到
# 上传之前，上传后回读 GH 远端逐字节复核；结尾自动触发镜像并断言 5 平台。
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

echo "=== 0/4 preflight: tag / worktree / version consistency ==="
# 本地 tag 先对齐远端，防止拿旧指向比对
git fetch origin "refs/tags/${TAG}:refs/tags/${TAG}" --force --quiet
LOCAL_HEAD="$(git rev-parse HEAD)"
REF_JSON="$(gh api "repos/${REPO}/git/ref/tags/${TAG}")"
TAG_SHA="$(printf '%s' "$REF_JSON" | jq -r '.object.sha')"
if [ "$(printf '%s' "$REF_JSON" | jq -r '.object.type')" = "tag" ]; then
  TAG_SHA="$(gh api "repos/${REPO}/git/tags/${TAG_SHA}" --jq '.object.sha')"
fi
[ "$LOCAL_HEAD" = "$TAG_SHA" ] || {
  echo "::error::HEAD (${LOCAL_HEAD:0:12}) != tag ${TAG} (${TAG_SHA:0:12}) — the darwin pair would not match the CI-built linux/win pair; check out the tag commit first" >&2
  exit 1
}
# 工作树断言收窄到构建输入（crates 与版本清单）：darwin 包只编译这些——
# 脚本/文档自身的热修不进产物，放行（fork.4 首跑判例：pipefix 热修被
# 全树断言误拦，跑脚本与改脚本互为死锁）
[ -z "$(git status --porcelain -- crates apps packages Cargo.toml Cargo.lock)" ] || {
  echo "::error::dirty build inputs (crates/apps/packages/Cargo.*) — uncommitted changes would silently compile into the darwin pair" >&2
  exit 1
}
CARGO_VERSION="$(grep '^version' Cargo.toml | head -1 | sed 's/.*"\(.*\)".*/\1/')"
[ "$CARGO_VERSION" = "$VERSION" ] || {
  echo "::error::Cargo.toml version (${CARGO_VERSION}) != requested ${VERSION} — bump the three version pins first" >&2
  exit 1
}
echo "preflight ok: ${TAG} @ ${TAG_SHA:0:12}, clean tree, version ${VERSION}"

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
# 经文件中转（macOS BSD tar 对 `tar -O | file -` 的提前关管报 broken pipe，
# pipefail 下即红——fork.4 首跑实测；linux CI 不受影响）。
# x86 断言兼容 x86-64（GNU file）与 x86_64（macOS BSD file）两种拼写——
# fork.4 首跑第二处环境差异实测。
CHECKBIN="$WORK/bsk-arch-check"
for tgz in "$DIST"/bsk-v*.tar.gz; do
  case "$tgz" in
    *aarch64*) WANT='(arm64|aarch64)' ;;
    *x86_64*) WANT='x86[-_]64' ;;
    *) echo "::error::unexpected archive name: $tgz" >&2; exit 1 ;;
  esac
  tar -xzf "$tgz" -O bsk > "$CHECKBIN"
  GOT="$(file "$CHECKBIN")"
  echo "$(basename "$tgz") → $GOT"
  echo "$GOT" | grep -qE "$WANT" || { echo "::error::$tgz payload architecture mismatch" >&2; exit 1; }
  if [[ "$tgz" == *x86_64* ]] && echo "$GOT" | grep -qE 'arm64|aarch64'; then
    echo "::error::$tgz payload is ARM, expected x86-64" >&2
    exit 1
  fi
done

reconcile() { # $1=manifest.json $2=dist — 5 平台断言 + 清单↔产物 sha256 逐条比对
  python3 - "$1" "$2" <<'PY'
import hashlib, json, os, sys
manifest = json.load(open(sys.argv[1]))
dist = sys.argv[2]
assets = manifest.get("assets", {})
assert len(assets) == 5, f"expected 5 platforms, got {sorted(assets)}"
assert not manifest.get("partial"), "manifest still marked partial — full re-render required"
for platform, entry in assets.items():
    name = entry["url"].rsplit("/", 1)[-1]
    actual = hashlib.sha256(open(os.path.join(dist, name), "rb").read()).hexdigest()
    assert actual == entry["sha256"], f"{name}: {actual} != {entry['sha256']}"
    print(f"  {platform}: {entry['sha256'][:16]}… ok")
PY
}

echo "=== 3/4 attach to GH Release ${TAG} and re-render full manifest ==="
for tgz in "$DIST"/bsk-v*.tar.gz; do
  gh release upload "$TAG" "$tgz" --repo "$REPO" --clobber
done
# 聚齐 5 件（CI 已挂的 3 件拉回本地）后按完整平台集重渲清单——对账前置到
# 上传之前（复审防呆：先把本地证据链闭环，再动远端）
gh release download "$TAG" --repo "$REPO" -D "$DIST" --clobber --pattern 'bsk-v*'
node scripts/render-version-json.mjs \
  --version "$VERSION" --repo "$REPO" \
  --server-url https://github.com \
  --branch main \
  --dist "$DIST" --out "$DIST/version.json"
reconcile "$DIST/version.json" "$DIST"
gh release upload "$TAG" "$DIST/version.json" --repo "$REPO" --clobber

# 上传后回读 GH 远端逐字节复核（本地文件 ≠ 远端实际内容）
GH_BACK="$WORK/gh-remote"
mkdir -p "$GH_BACK"
gh release download "$TAG" --repo "$REPO" -D "$GH_BACK" --clobber --pattern 'version.json'
cmp "$DIST/version.json" "$GH_BACK/version.json" || {
  echo "::error::GH remote version.json differs from the local render — re-upload and re-check" >&2
  exit 1
}
echo "GH remote version.json verified byte-for-byte"

echo "=== 4/4 trigger CNB mirror and verify 5-platform manifests ==="
gh workflow run sync-cnb.yml --repo "$REPO"
echo "Sync CNB dispatched; polling both manifests (deadline 15 min)..."
GH_DEADLINE=$((SECONDS + 900))
until
  curl -fsSL "https://github.com/${REPO}/releases/latest/download/version.json" 2>/dev/null \
    | python3 -c 'import json,sys; assert len(json.load(sys.stdin)["assets"]) == 5' 2>/dev/null
do
  [ $SECONDS -lt $GH_DEADLINE ] || { echo "::error::GH manifest not 5-platform within 15 min" >&2; exit 1; }
  sleep 30
done
echo "GH latest manifest: 5 platforms ✓"
CNB_DEADLINE=$((SECONDS + 900))
until
  curl -fsSL "https://cnb.cool/${REPO}/-/releases/latest/download/version.json" 2>/dev/null \
    | python3 -c 'import json,sys; d=json.load(sys.stdin); assert len(d["assets"]) == 5 and not d.get("partial")' 2>/dev/null
do
  [ $SECONDS -lt $CNB_DEADLINE ] || {
    echo "::error::CNB manifest not 5-platform within 15 min — check the Sync CNB run (dispatch a retry if needed)" >&2
    exit 1
  }
  sleep 30
done
echo "CNB latest manifest: 5 platforms ✓"
echo "release ${TAG} fully published on both channels."
