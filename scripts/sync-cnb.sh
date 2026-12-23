#!/usr/bin/env bash
# Sync GitHub releases to the CNB mirror (cnb.cool/xqitw/BrowserSkill):
# mirror release assets. The domestic `bsk update` source consumes CNB's
# `/-/releases/latest/download/version.json` endpoint directly (release
# attachment, no orphan branch — that scheme is retired).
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
GH_REPO="${GITHUB_REPOSITORY:-xqitw/BrowserSkill}"
AUTH=(-H "Authorization: Bearer ${CNB_TOKEN}" -H "Accept: application/json")

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

cnb_release_id() {
  local tag="$1" code
  code="$(curl -sS -o "$WORK/cnb-rel.json" -w '%{http_code}' "${AUTH[@]}" "${CNB_API}/tags/${tag}")"
  if [ "$code" = "404" ]; then
    echo "CNB release ${tag} missing, creating"
    # make_latest pins the CLI release as the CNB latest (the install.sh and
    # `bsk update` channels resolve /releases/latest/download/...); ext releases
    # must never take it. prerelease=false keeps the release shown as stable.
    local make_latest="false"
    case "$tag" in cli-v*) make_latest="true" ;; esac
    curl -sS -o "$WORK/cnb-rel.json" "${AUTH[@]}" -X POST "${CNB_API}" \
      -H 'Content-Type: application/json' \
      -d "{\"tag_name\":\"${tag}\",\"name\":\"${tag}\",\"prerelease\":false,\"make_latest\":\"${make_latest}\",\"body\":\"Mirrored from GitHub release ${tag}.\"}"
    code="$(curl -sS -o "$WORK/cnb-rel.json" -w '%{http_code}' "${AUTH[@]}" "${CNB_API}/tags/${tag}")"
  fi
  [ "$code" = "200" ] || { echo "CNB release lookup failed: HTTP ${code}" >&2; cat "$WORK/cnb-rel.json" >&2; exit 1; }
  python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$WORK/cnb-rel.json"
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
    # The version.json attachment itself is the domestic update source:
    # `bsk update` resolves cnb.cool/.../-/releases/latest/download/version.json.
    for file in "$dir"/*; do
      local name size
      name="$(basename "$file")"
      size="$(wc -c < "$file" | tr -d ' ')"
      echo "-- asset ${name} (${size} bytes)"
      upload_asset "$release_id" "$file" "$name" "$size"
    done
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
