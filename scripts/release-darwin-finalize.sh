#!/usr/bin/env bash
# darwin 双包收尾（公共）：完整清单重渲 → 对账断言 → 挂清单 → GH 远端逐字节回读
# 校验 → 触发 CNB 镜像并轮询核验双通道 5 平台。
# 由 scripts/release-darwin-manual.sh（手动兜底 SOP）与
# .github/workflows/release-darwin.yml（自动腿，2026-12-25 拍板「自动优先、失败人工
# 兜底」）共用，收尾口径单源。
#
# 运行前置：
#   - CWD 为 tag 源码树根（需要 node ≥ 18 跑 scripts/render-version-json.mjs）
#   - $2 dist 目录已聚齐 5 件包（darwin 双包必须已在其中且已上传 GH Release）
#   - gh 已认证且对本仓有 release 写权限 + 触发 workflow 权限（workflow 内用 GITHUB_TOKEN）
#
# 用法: bash scripts/release-darwin-finalize.sh <version> <dist-dir> [repo]
#   如 bash scripts/release-darwin-finalize.sh 0.7.1-fork.4 /tmp/xxx/dist xqitw/BrowserSkill
set -euo pipefail

VERSION="${1:?version required, e.g. 0.7.1-fork.4}"
VERSION="${VERSION#v}"
DIST="${2:?dist dir required}"
REPO="${3:-${GITHUB_REPOSITORY:-xqitw/BrowserSkill}}"
TAG="cli-v${VERSION}"

[ -f scripts/render-version-json.mjs ] || { echo "run from the repository (tag) tree root" >&2; exit 1; }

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

echo "=== finalize 1/3: re-render full manifest from ${DIST} ==="
# 聚齐 5 件后按完整平台集重渲清单——对账前置到上传之前（复审防呆：先把本地
# 证据链闭环，再动远端）
node scripts/render-version-json.mjs \
  --version "$VERSION" --repo "$REPO" \
  --server-url https://github.com \
  --branch main \
  --dist "$DIST" --out "$DIST/version.json"
reconcile "$DIST/version.json" "$DIST"
gh release upload "$TAG" "$DIST/version.json" --repo "$REPO" --clobber

echo "=== finalize 2/3: verify GH remote manifest byte-for-byte ==="
# 上传后回读 GH 远端逐字节复核（本地文件 ≠ 远端实际内容）
GH_BACK="$(mktemp -d)"
trap 'rm -rf "$GH_BACK"' EXIT
gh release download "$TAG" --repo "$REPO" -D "$GH_BACK" --clobber --pattern 'version.json'
cmp "$DIST/version.json" "$GH_BACK/version.json" || {
  echo "::error::GH remote version.json differs from the local render — re-upload and re-check" >&2
  exit 1
}
echo "GH remote version.json verified byte-for-byte"

echo "=== finalize 3/3: trigger CNB mirror and verify 5-platform manifests ==="
gh workflow run sync-cnb.yml --repo "$REPO"
# 双轮询一律钉本 tag 的 per-tag URL 并断言 version 一致 + 非 partial（评审锐鉴/幽明
# 判例：latest 通道对旧 tag 补挂/发版窗口易主会假绿或假红；CNB per-tag 路径为
# /-/releases/download/{tag}/{filename}，判例 mirror-cnb.mjs）
echo "Sync CNB dispatched; polling both per-tag manifests (deadline 15 min)..."
GH_DEADLINE=$((SECONDS + 900))
until
  curl -fsSL "https://github.com/${REPO}/releases/download/${TAG}/version.json" 2>/dev/null \
    | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["version"] == sys.argv[1] and len(d["assets"]) == 5 and not d.get("partial")' "$VERSION" 2>/dev/null
do
  [ $SECONDS -lt $GH_DEADLINE ] || { echo "::error::GH manifest for ${TAG} not final (version match + 5-platform + non-partial) within 15 min" >&2; exit 1; }
  sleep 30
done
echo "GH manifest for ${TAG}: 5 platforms, finalized ✓"
CNB_DEADLINE=$((SECONDS + 900))
until
  curl -fsSL "https://cnb.cool/${REPO}/-/releases/download/${TAG}/version.json" 2>/dev/null \
    | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["version"] == sys.argv[1] and len(d["assets"]) == 5 and not d.get("partial")' "$VERSION" 2>/dev/null
do
  [ $SECONDS -lt $CNB_DEADLINE ] || {
    echo "::error::CNB manifest for ${TAG} not final within 15 min — check the Sync CNB run (dispatch a retry if needed)" >&2
    exit 1
  }
  sleep 30
done
echo "CNB manifest for ${TAG}: 5 platforms, finalized ✓"
echo "release ${TAG} fully published on both channels."
