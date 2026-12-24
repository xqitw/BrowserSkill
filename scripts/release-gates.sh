#!/usr/bin/env bash
# 发版统一门禁（fork.3 评审 P0-4/P0-10 判例）：
#   1) 已发布 release / 已发布 npm 版本拒绝重发——修正一律发新版本号；撤回走
#      「删 release + 删 tag」（npm 用 deprecate）显式流程后重建，首发自然放行；
#   2) tag commit 的 CI（workflow 名 "CI"）必须 success——tag push 与 CI 同时触发，
#      未出结果则轮询等待（deadline 40 min），不提供绕过通道。
# 用法: release-gates.sh <tag> <commit-sha> [--npm <pkg>@<version>]
set -euo pipefail

TAG="${1:?tag required}"
SHA="${2:?commit sha required}"
shift 2
NPM_SPEC=""
if [ "${1:-}" = "--npm" ]; then NPM_SPEC="${2:?--npm requires a pkg@version spec}"; fi

# 1) 重发守卫：GH release 已存在（含 draft）即拒。fork.3 曾三次移动
#    cli-v0.7.1-fork.3，令资产分属三个批次、没有任何 commit 拥有完整资产集。
if gh release view "$TAG" --repo "${GITHUB_REPOSITORY:?}" >/dev/null 2>&1; then
  echo "::error::release ${TAG} already exists — never republish a published tag; cut a new version instead" >&2
  exit 1
fi

# npm 版本不可变：已存在即拒（fork.3 的两次 npm publish 失败正是版本撞车）。
if [ -n "$NPM_SPEC" ] && npm view "$NPM_SPEC" version >/dev/null 2>&1; then
  echo "::error::${NPM_SPEC} is already published on npm — npm versions are immutable; cut a new version instead" >&2
  exit 1
fi

# 2) 绿色 CI 门禁：按 Actions runs API 按 workflow 名匹配（check-runs 的 name 是
#    job 名且被分页截断，不能按 "CI" 检索）。head_sha 过滤在 GH 服务端存在
#    间歇性空返回（200 OK 但列表为空，实测同一查询时有时无），靠高频轮询重试
#    消化；run 尚未注册/进行中/查询抖动一律继续等，超时即红。
echo "Waiting for the CI run on ${SHA:0:12} (deadline 40 min)..."
DEADLINE=$((SECONDS + 2400))
while true; do
  LINE="$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs?head_sha=${SHA}&per_page=100" \
    --jq '[.workflow_runs[] | select(.name == "CI")] | first | ((.status // "none") + " " + (.conclusion // "-"))' 2>/dev/null || true)"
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
