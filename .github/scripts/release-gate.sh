#!/usr/bin/env bash
# Release gate, run by the `gate` job in release.yml before anything is drafted or built.
# Actions runs release.yml and this script as they are in the tagged commit, so the gate
# only guards tags on commits that carry it; a tag on an older commit, or on a branch
# whose release.yml has no gate, is not stopped. A tag ruleset and a protected
# environment for the signing secrets are the owner's complementary controls.
#
# Fails unless the tagged commit ($GITHUB_SHA):
#   1. is on main: an ancestor of (or equal to) origin/main, which needs a
#      checkout with fetch-depth: 0;
#   2. passed ci: among the runs of the `ci` workflow (ci.yml) for exactly this
#      commit with event `push` on branch `main`, the most recent (by createdAt)
#      is completed with conclusion `success`. PR runs do not count; a re-run
#      keeps its run and reports its latest attempt; and
#   3. is still what the tag points at, once ci has passed (only when
#      GITHUB_REF_TYPE is `tag`): the tag GITHUB_REF_NAME, read again through the
#      API and followed through annotated tag objects, resolves to GITHUB_SHA.
# Every wait counts against GATE_MAX_WAIT_SECONDS (default 2700, 45 minutes), checking
# every GATE_POLL_SECONDS (default 30): a queued or running ci run, and a failed
# `gh run list` (a warning, then a retry). No ci run listed at all is waited on for
# GATE_NO_RUN_GRACE_SECONDS (default 120), as the push's run can take a moment to show up.
#
# Needs GITHUB_SHA, GITHUB_REPOSITORY and GH_TOKEN (actions: read, contents: read).
# Locally, which skips the tag check (GITHUB_REF_TYPE is not set):
#   GITHUB_SHA=$(git rev-parse origin/main) GITHUB_REPOSITORY=jfms7s/replica-sync \
#     bash .github/scripts/release-gate.sh
set -euo pipefail

: "${GITHUB_SHA:?GITHUB_SHA is not set}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}"
poll="${GATE_POLL_SECONDS:-30}"
max_wait="${GATE_MAX_WAIT_SECONDS:-2700}"
no_run_grace="${GATE_NO_RUN_GRACE_SECONDS:-120}"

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
  if ! runs="$(gh run list --repo "$GITHUB_REPOSITORY" --workflow ci.yml --commit "$GITHUB_SHA" \
    --limit 100 --json databaseId,status,conclusion,event,headBranch,headSha,createdAt,url)"; then
    if [ "$waited" -ge "$max_wait" ]; then
      echo "::error::Could not list the ci runs on $GITHUB_SHA, still failing after ${max_wait}s."
      exit 1
    fi
    echo "::warning::Listing the ci runs on $GITHUB_SHA failed; trying again in ${poll}s (waited ${waited}s of ${max_wait}s)."
    sleep "$poll"
    waited=$((waited + poll))
    continue
  fi
  latest="$(jq -r --arg sha "$GITHUB_SHA" '
    [.[] | select(.event == "push" and .headBranch == "main" and .headSha == $sha)]
    | sort_by(.createdAt) | last // empty
    | [.status, .url, (.conclusion // "")] | @tsv' <<<"$runs")"

  if [ -z "$latest" ]; then
    if [ "$waited" -ge "$no_run_grace" ] || [ "$waited" -ge "$max_wait" ]; then
      echo "::error::No ci run for a push to main on $GITHUB_SHA. Releases need a commit whose ci run on main passed."
      exit 1
    fi
    echo "No ci run for a push to main on $GITHUB_SHA yet; checking again in ${poll}s (waited ${waited}s of ${no_run_grace}s)."
    sleep "$poll"
    waited=$((waited + poll))
    continue
  fi
  # The conclusion is empty until the run completes, so it is the last field.
  IFS=$'\t' read -r status url conclusion <<<"$latest"

  if [ "$status" = "completed" ]; then
    if [ "$conclusion" = "success" ]; then
      echo "ci passed on $GITHUB_SHA: $url"
      break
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

# 3. The tag still points at the commit that was checked. The wait above can be long,
# and a tag moved meanwhile would have the later jobs build another commit.
if [ "${GITHUB_REF_TYPE:-}" = "tag" ]; then
  : "${GITHUB_REF_NAME:?GITHUB_REF_NAME is not set}"
  # Escape each path segment, keeping the slashes the API expects between them.
  tag_path="$(jq -rn --arg t "$GITHUB_REF_NAME" '$t | split("/") | map(@uri) | join("/")')"
  if ! ref="$(gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$tag_path" \
    --jq '[.ref, .object.type, .object.sha] | @tsv')"; then
    echo "::error::Could not read the tag $GITHUB_REF_NAME back from the API."
    exit 1
  fi
  IFS=$'\t' read -r ref_name type sha <<<"$ref"
  if [ "$ref_name" != "refs/tags/$GITHUB_REF_NAME" ]; then
    echo "::error::The API returned '$ref_name' for the tag $GITHUB_REF_NAME."
    exit 1
  fi
  # An annotated tag points at a tag object; follow it (and any tag it points at) to the commit.
  hops=0
  while [ "$type" = "tag" ]; do
    hops=$((hops + 1))
    if [ "$hops" -gt 5 ]; then
      echo "::error::The tag $GITHUB_REF_NAME goes through more than 5 tag objects."
      exit 1
    fi
    if ! obj="$(gh api "repos/$GITHUB_REPOSITORY/git/tags/$sha" --jq '[.object.type, .object.sha] | @tsv')"; then
      echo "::error::Could not read the tag object $sha of $GITHUB_REF_NAME from the API."
      exit 1
    fi
    IFS=$'\t' read -r type sha <<<"$obj"
  done
  if [ "$type" != "commit" ] || [ "$sha" != "$GITHUB_SHA" ]; then
    echo "::error::The tag $GITHUB_REF_NAME now points at $type $sha, not the commit $GITHUB_SHA that was checked."
    exit 1
  fi
  echo "The tag $GITHUB_REF_NAME still points at $GITHUB_SHA."
fi
