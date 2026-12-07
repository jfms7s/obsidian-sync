#!/usr/bin/env bash
# Fail unless a release commit is on main.
#
#   scripts/check-release-on-main.sh <commit> [main-ref]
#
# Run inside the repository. <commit> is anything git resolves to a commit (a
# SHA, a tag name, an annotated tag object); [main-ref] defaults to
# origin/main. A version tag on a commit main does not contain would publish
# code that never went through review, so the release stops here. Exit
# status: 0 the commit is on main, 1 it is not, 2 bad usage or main-ref
# missing.
set -euo pipefail

commit="${1:-}"
main="${2:-origin/main}"
if [ -z "$commit" ]; then
  echo "usage: $0 <commit> [main-ref, default origin/main]" >&2
  exit 2
fi

if ! main_sha="$(git rev-parse --verify --quiet "$main^{commit}")"; then
  echo "check-release-on-main: $main is not a commit here; fetch it first (git fetch origin +refs/heads/main:refs/remotes/origin/main)" >&2
  exit 2
fi
if ! sha="$(git rev-parse --verify --quiet "$commit^{commit}")"; then
  echo "check-release-on-main: $commit is not a commit here" >&2
  exit 2
fi

if ! git merge-base --is-ancestor "$sha" "$main_sha"; then
  echo "check-release-on-main: $commit ($sha) is not on $main; tag a commit that is on main" >&2
  exit 1
fi

echo "check-release-on-main: $commit ($sha) is on $main"
