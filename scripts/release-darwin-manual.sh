#!/usr/bin/env bash
# darwin 双包手动构建补挂 SOP（2026-12-24 拍板；2026-12-25 起改为「自动优先、
# 失败人工兜底」的兜底腿：.github/workflows/release-darwin.yml 在 self-hosted
# 自动出包，本脚本仅在其失败后或无法等待时由本机（Mac-mini，arm64）构建补挂；
# aarch64 原生 + x86_64 交叉）。
#
# 前置：钉版 toolchain 已装（rust-toolchain.toml，rustup 自动装）、
#       x86_64-apple-darwin target 已装（rustup target add x86_64-apple-darwin）、
#       gh 已认证且对本仓有 release 写权限、在仓库根目录运行。
#
# 用法: scripts/release-darwin-manual.sh <version>   # 如 0.7.1-fork.4
#
# 发版时序：打 tag → CI 构建 linux×2 + win（Release Assets 自动挂 3 件 +
# 首渲 3 平台 partial 清单）→ release-darwin.yml 自动腿出包转正（多数情况）
# → 自动腿失败时本脚本补挂 darwin 双包。收尾（完整清单重渲、对账、回读校验、
# 触发 CNB 镜像并核验 5 平台）走公共脚本 release-darwin-finalize.sh，口径单源。
#
# 并发纪律（评审幽明判例）：自动腿 run 未到终态（绿或红）前勿并行跑本脚本——
# 两者都会 --clobber 双包与清单，并发交错会留下「清单 sha 与远端包不一致」
# 的持久撕裂；自动腿红后再跑本脚本即安全（重入语义收敛）。
#
# 防呆（fork.4 达标复审第三节）：0/4 段校验 HEAD==tag commit、工作树干净、
# Cargo.toml 版本==入参——三关不过即拒，杜绝混版本资产集；清单对账前置到
# 上传之前，上传后回读 GH 远端逐字节复核（均在公共收尾脚本内）。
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

echo "=== 3/4 attach to GH Release ${TAG} and finalize (shared script) ==="
for tgz in "$DIST"/bsk-v*.tar.gz; do
  gh release upload "$TAG" "$tgz" --repo "$REPO" --clobber
done
# 聚齐 5 件（CI 已挂的 3 件拉回本地）后交公共收尾脚本：完整清单重渲、对账断言、
# 挂清单、GH 远端逐字节回读校验、触发 CNB 镜像并核验双通道 5 平台（口径单源）
gh release download "$TAG" --repo "$REPO" -D "$DIST" --clobber --pattern 'bsk-v*'
bash scripts/release-darwin-finalize.sh "$VERSION" "$DIST" "$REPO"
