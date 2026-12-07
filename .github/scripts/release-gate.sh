#!/usr/bin/env bash
# Release gate, run by the `gate` job in release.yml before anything is drafted or built.
# Fails unless the tagged commit ($GITHUB_SHA):
#   1. is on main: an ancestor of (or equal to) origin/main, which needs a
#      checkout with fetch-depth: 0; and
#   2. passed ci: among the runs of the `ci` workflow (ci.yml) for exactly this
#      commit with event `push` on branch `main`, the most recent (by createdAt)
#      is completed with conclusion `success`. PR runs do not count; a re-run
#      keeps its run and reports its latest attempt.
# While that run is queued or in progress, it polls every GATE_POLL_SECONDS
# (default 30) for up to GATE_MAX_WAIT_SECONDS (default 2700, 45 minutes), then fails.
#
# Needs GITHUB_SHA, GITHUB_REPOSITORY and GH_TOKEN (actions: read). Locally:
#   GITHUB_SHA=$(git rev-parse origin/main) GITHUB_REPOSITORY=jfms7s/replica-sync \
#     bash .github/scripts/release-gate.sh
set -euo pipefail

: "${GITHUB_SHA:?GITHUB_SHA is not set}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}"
poll="${GATE_POLL_SECONDS:-30}"
max_wait="${GATE_MAX_WAIT_SECONDS:-2700}"

# 1. On main.
if ! git rev-parse --verify --quiet refs/remotes/origin/main >/dev/null; then
  echo "::error::origin/main is not in this checkout; the gate needs actions/checkout with fetch-depth: 0"
  exit 1
fi
if ! git merge-base --is-ancestor "$GITHUB_SHA" refs/remotes/origin/main; then
  echo "::error::The tagged commit $GITHUB_SHA is not on main (not an ancestor of origin/main). Tag a commit that is on main."
  exit 1
fi
echo "The tagged commit $GITHUB_SHA is on main."

# 2. Passed ci.
waited=0
while :; do
  runs="$(gh run list --repo "$GITHUB_REPOSITORY" --workflow ci.yml --commit "$GITHUB_SHA" \
    --limit 100 --json databaseId,status,conclusion,event,headBranch,headSha,createdAt,url)"
  latest="$(jq -r --arg sha "$GITHUB_SHA" '
    [.[] | select(.event == "push" and .headBranch == "main" and .headSha == $sha)]
    | sort_by(.createdAt) | last // empty
    | [.status, .url, (.conclusion // "")] | @tsv' <<<"$runs")"

  if [ -z "$latest" ]; then
    echo "::error::No ci run for a push to main on $GITHUB_SHA. Releases need a commit whose ci run on main passed."
    exit 1
  fi
  # The conclusion is empty until the run completes, so it is the last field.
  IFS=$'\t' read -r status url conclusion <<<"$latest"

  if [ "$status" = "completed" ]; then
    if [ "$conclusion" = "success" ]; then
      echo "ci passed on $GITHUB_SHA: $url"
      exit 0
    fi
    echo "::error::The ci run on $GITHUB_SHA ended '$conclusion', not success: $url"
    exit 1
  fi

  if [ "$waited" -ge "$max_wait" ]; then
    echo "::error::The ci run on $GITHUB_SHA is still '$status' after ${max_wait}s: $url"
    exit 1
  fi
  echo "ci on $GITHUB_SHA is '$status'; checking again in ${poll}s (waited ${waited}s of ${max_wait}s): $url"
  sleep "$poll"
  waited=$((waited + poll))
done
