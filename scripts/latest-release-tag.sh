#!/usr/bin/env bash
# Print the highest release tag whose commit is on main.
#
#   scripts/latest-release-tag.sh [main-ref]
#
# Run inside the repository, with its tags fetched. Release tags are bare
# X.Y.Z; [main-ref] defaults to origin/main. A version tag on a commit main
# does not contain is never a release, so it cannot become latest. Exit
# status: 0 printed the tag, 1 no release tag is on main, 2 bad usage or
# main-ref missing.
set -euo pipefail

main="${1:-origin/main}"
if [ "$#" -gt 1 ]; then
  echo "usage: $0 [main-ref, default origin/main]" >&2
  exit 2
fi

if ! main_sha="$(git rev-parse --verify --quiet "$main^{commit}")"; then
  echo "latest-release-tag: $main is not a commit here; fetch it first (git fetch origin +refs/heads/main:refs/remotes/origin/main)" >&2
  exit 2
fi

on_main=()
while IFS= read -r tag; do
  [[ "$tag" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || continue
  if git merge-base --is-ancestor "refs/tags/$tag^{commit}" "$main_sha"; then
    on_main+=("$tag")
  fi
done < <(git tag --list)

if [ "${#on_main[@]}" -eq 0 ]; then
  echo "latest-release-tag: no X.Y.Z tag is on $main" >&2
  exit 1
fi

printf '%s\n' "${on_main[@]}" | sort -V | tail -n 1
