#!/usr/bin/env bash
# Sync GitHub releases to the CNB mirror (cnb.cool/xqitw/BrowserSkill):
# mirror release assets + push the CNB update manifest to the orphan
# `update-manifest` branch (stable raw URL consumed by `bsk update`).
#
# Usage:
#   scripts/sync-cnb.sh <tag> [<tag>...]   mirror the given release tags
#   scripts/sync-cnb.sh --all              mirror every published release
#
# Environment:
#   CNB_TOKEN   api.cnb.cool + git auth (Bearer)
#   GH_TOKEN    gh CLI auth for downloading release assets
set -euo pipefail

CNB_SLUG="xqitw/BrowserSkill"
CNB_API="https://api.cnb.cool/${CNB_SLUG}/-/releases"
CNB_DOWNLOAD_BASE="https://cnb.cool/${CNB_SLUG}/-/releases/download"
CNB_PUSH_URL="https://itxq:${CNB_TOKEN}@cnb.cool/${CNB_SLUG}.git"
GH_REPO="${GITHUB_REPOSITORY:-xqitw/BrowserSkill}"
AUTH=(-H "Authorization: Bearer ${CNB_TOKEN}" -H "Accept: application/json")

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

cnb_release_id() {
  local tag="$1" code
  code="$(curl -sS -o /tmp/cnb-rel.json -w '%{http_code}' "${AUTH[@]}" "${CNB_API}/tags/${tag}")"
  if [ "$code" = "404" ]; then
    echo "CNB release ${tag} missing, creating"
    curl -sS -o /tmp/cnb-rel.json "${AUTH[@]}" -X POST "${CNB_API}" \
      -H 'Content-Type: application/json' \
      -d "{\"tag_name\":\"${tag}\",\"name\":\"${tag}\",\"body\":\"Mirrored from GitHub release ${tag}.\"}"
    code="$(curl -sS -o /tmp/cnb-rel.json -w '%{http_code}' "${AUTH[@]}" "${CNB_API}/tags/${tag}")"
  fi
  [ "$code" = "200" ] || { echo "CNB release lookup failed: HTTP ${code}" >&2; cat /tmp/cnb-rel.json >&2; exit 1; }
  python3 -c 'import json; print(json.load(open("/tmp/cnb-rel.json"))["id"])'
}

upload_asset() {
  local release_id="$1" file="$2" name="$3" size="$4"
  local resp upload_url verify_url token asset_path
  resp="$(curl -sS "${AUTH[@]}" -X POST "${CNB_API}/${release_id}/asset-upload-url" \
    -H 'Content-Type: application/json' \
    -d "{\"asset_name\":\"${name}\",\"size\":${size},\"overwrite\":true,\"ttl\":0}")"
  upload_url="$(printf '%s' "$resp" | python3 -c 'import json,sys; print(json.load(sys.stdin)["upload_url"])')"
  verify_url="$(printf '%s' "$resp" | python3 -c 'import json,sys; print(json.load(sys.stdin)["verify_url"])')"
  curl -sS --fail -X PUT --upload-file "$file" -o /dev/null "$upload_url"
  token="$(printf '%s' "$verify_url" | sed -E 's|.*/asset-upload-confirmation/([^/]+)/.*|\1|')"
  asset_path="$(python3 - "$verify_url" <<'PY'
import sys, urllib.parse
base = sys.argv[1].split("?")[0]
print(urllib.parse.unquote(base.split("/asset-upload-confirmation/", 1)[1].split("/", 1)[1]))
PY
)"
  curl -sS --fail "${AUTH[@]}" -X POST "${CNB_API}/${release_id}/asset-upload-confirmation/${token}/${asset_path}?ttl=0" -o /dev/null
}

push_manifest_branch() {
  local tag="$1" manifest="$2"
  local orphan="$WORK/orphan"
  mkdir -p "$orphan"
  git -C "$orphan" init -q -b update-manifest
  cp "$manifest" "$orphan/version.json"
  git -C "$orphan" add version.json
  git -C "$orphan" -c user.name=itxq -c user.email=itxq@xqitw.cn \
    commit -qm "sync update manifest (${tag})"
  git -C "$orphan" remote add cnb "$CNB_PUSH_URL"
  git -C "$orphan" push -q cnb HEAD:refs/heads/update-manifest --force
  echo "update-manifest branch synced (manifest from ${tag})"
}

sync_release() {
  # Sync every tag passed in — callers may hand a whole list (`--all`) and a
  # single-tag slice would silently drop the rest.
  for tag in "$@"; do
    echo "=== syncing ${tag} ==="
    local dir="$WORK/${tag//\//_}"
    mkdir -p "$dir"
    gh release download "$tag" --repo "$GH_REPO" -D "$dir" --clobber

    local release_id
    release_id="$(cnb_release_id "$tag")"
    local manifest=""
    for file in "$dir"/*; do
      local name size
      name="$(basename "$file")"
      size="$(wc -c < "$file" | tr -d ' ')"
      echo "-- asset ${name} (${size} bytes)"
      upload_asset "$release_id" "$file" "$name" "$size"
      [ "$name" = "version.json" ] && manifest="$file"
    done

    # CLI release carries the update manifest; push it to the orphan branch so
    # `bsk update` resolves https://cnb.cool/.../raw/update-manifest/version.json
    if [ -n "$manifest" ]; then
      push_manifest_branch "$tag" "$manifest"
    fi
    echo "=== ${tag} synced ==="
  done
}

if [ "${1:-}" = "--all" ]; then
  shift 2>/dev/null || true
  mapfile -t TAGS < <(gh release list --repo "$GH_REPO" --json tagName --jq '.[].tagName' | sort -r)
  [ "${#TAGS[@]}" -gt 0 ] || { echo "no GitHub releases to sync" >&2; exit 1; }
  sync_release "${TAGS[@]}"
else
  [ $# -ge 1 ] || { echo "usage: $0 <tag> [<tag>...] | --all" >&2; exit 1; }
  sync_release "$@"
fi
