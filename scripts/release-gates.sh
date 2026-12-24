#!/usr/bin/env bash
# 发版统一门禁（fork.3 评审 P0-4/P0-10 判例；fork.3 复审 R1/R2 加固）：
#   1) 已发布 release / 已发布 npm 版本拒绝重发——修正一律发新版本号；撤回走
#      「删 release + 删 tag」（npm 用 deprecate）显式流程后重建，首发自然放行。
#      仅 404 视为「release 不存在」放行：gh 自身失败（网络/凭据/限流）一律
#      判红，不 fail-open（复审 R1 判例：mock 401 曾被误当不存在而放行）。
#   2) tag 解引用指向必须等于传入 commit——tag push 的 GITHUB_SHA / 源 run 的
#      head_sha 须与 tag 真实指向一致（复审 R2：仅 release-assets 曾绑定，
#      其余三条链的 dispatch 可与 tag 分叉）。
#   3) tag commit 的 CI（workflow 名 "CI"、event=push）必须 success——未出
#      结果则轮询等待（deadline 40 min），不提供绕过通道。event 过滤防同
#      SHA 的 PR 触发 run 抢位（复审 R2）；tag push 触发由 ci.yml 的 tags
#      过滤提供（复审 R3：tag 打在非 main HEAD 时也能有 CI run）。
# 用法: release-gates.sh <tag> <commit-sha> [--npm <pkg>@<version>]
set -euo pipefail

TAG="${1:?tag required}"
SHA="${2:?commit sha required}"
shift 2
NPM_SPEC=""
if [ "${1:-}" = "--npm" ]; then NPM_SPEC="${2:?--npm requires a pkg@version spec}"; fi
REPO="${GITHUB_REPOSITORY:?}"

# 1) 重发守卫：仅 404 放行。fork.3 曾三次移动 cli-v0.7.1-fork.3，令资产分属
#    三个批次、没有任何 commit 拥有完整资产集。
ERRFILE="$(mktemp)"
set +e
gh api "repos/${REPO}/releases/tags/${TAG}" >/dev/null 2>"$ERRFILE"
GH_EXIT=$?
set -e
if [ $GH_EXIT -eq 0 ]; then
  rm -f "$ERRFILE"
  echo "::error::release ${TAG} already exists — never republish a published tag; cut a new version instead" >&2
  exit 1
fi
if ! grep -q "HTTP 404" "$ERRFILE"; then
  cat "$ERRFILE" >&2
  rm -f "$ERRFILE"
  echo "::error::release lookup for ${TAG} failed (gh exit ${GH_EXIT}) — failing closed instead of treating it as missing" >&2
  exit 1
fi
rm -f "$ERRFILE"

# npm 版本不可变：已存在即拒（fork.3 的两次 npm publish 失败正是版本撞车）。
# 仅 E404 视为「未发布」放行：npm 自身失败（网络/凭据）判红，不 fail-open
# （fork.4 达标复审非阻塞细节，与 R1 同模式）。
if [ -n "$NPM_SPEC" ]; then
  NPM_ERR="$(mktemp)"
  set +e
  npm view "$NPM_SPEC" version >/dev/null 2>"$NPM_ERR"
  NPM_EXIT=$?
  set -e
  if [ $NPM_EXIT -eq 0 ]; then
    rm -f "$NPM_ERR"
    echo "::error::${NPM_SPEC} is already published on npm — npm versions are immutable; cut a new version instead" >&2
    exit 1
  fi
  if grep -q "E404" "$NPM_ERR"; then
    rm -f "$NPM_ERR"
  else
    cat "$NPM_ERR" >&2
    rm -f "$NPM_ERR"
    echo "::error::npm lookup for ${NPM_SPEC} failed (exit ${NPM_EXIT}) — failing closed instead of treating it as unpublished" >&2
    exit 1
  fi
fi

# 2) tag 指向绑定：tag 解引用必须等于传入 commit（annotated tag 解一层）。
#    一次 ref 调用判型——对 commit 型请求 git/tags 端点必 404，徒增噪音。
if ! REF_JSON="$(gh api "repos/${REPO}/git/ref/tags/${TAG}" 2>&1)"; then
  echo "::error::tag ref lookup for ${TAG} failed: ${REF_JSON}" >&2
  exit 1
fi
TAG_SHA="$(printf '%s' "$REF_JSON" | jq -r '.object.sha')"
if [ "$(printf '%s' "$REF_JSON" | jq -r '.object.type')" = "tag" ]; then
  TAG_SHA="$(gh api "repos/${REPO}/git/tags/${TAG_SHA}" --jq '.object.sha')"
fi
if [ "$TAG_SHA" != "$SHA" ]; then
  echo "::error::tag ${TAG} points at ${TAG_SHA:0:12}, but this run built ${SHA:0:12} — refusing to publish off-target artifacts" >&2
  exit 1
fi

# 3) 绿色 CI 门禁：按 Actions runs API 按 workflow 名 + event=push 匹配。
#    head_sha 过滤在 GH 服务端存在间歇性空返回（200 OK 但列表为空，实测同一
#    查询时有时无），靠高频轮询重试消化；run 尚未注册/进行中/查询抖动一律
#    继续等，超时即红。
echo "Waiting for the CI run on ${SHA:0:12} (deadline 40 min)..."
DEADLINE=$((SECONDS + 2400))
while true; do
  LINE="$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs?head_sha=${SHA}&per_page=100" \
    --jq '[.workflow_runs[] | select(.name == "CI" and .event == "push")] | first | ((.status // "none") + " " + (.conclusion // "-"))' 2>/dev/null || true)"
  STATUS="${LINE%% *}"
  CONCLUSION="${LINE#* }"
  if [ "$STATUS" = "completed" ]; then
    if [ "$CONCLUSION" = "success" ]; then
      echo "CI gate passed: ${TAG} @ ${SHA:0:12}"
      exit 0
    fi
    echo "::error::CI on ${TAG} (${SHA:0:12}) concluded '${CONCLUSION}' — releases require a green CI run" >&2
    exit 1
  fi
  if [ $SECONDS -ge $DEADLINE ]; then
    echo "::error::CI on ${SHA:0:12} did not finish within 40 min (status '${STATUS:-unregistered}') — investigate instead of bypassing the gate" >&2
    exit 1
  fi
  sleep 15
done
