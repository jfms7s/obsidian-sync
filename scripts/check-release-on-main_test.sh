#!/usr/bin/env bash
# Tests for check-release-on-main.sh. Run: scripts/check-release-on-main_test.sh
set -u
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="$here/check-release-on-main.sh"
# shellcheck source=lib/expect.sh
. "$here/lib/expect.sh"

# A throwaway repository, isolated from the user's git config (signing, hooks).
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.invalid
g() { git -C "$tmp/repo" "$@"; }
in_repo() { (cd "$tmp/repo" && "$@"); }

git init -q -b main "$tmp/repo"
g commit -q --allow-empty -m one
g commit -q --allow-empty -m two
on_main="$(g rev-parse HEAD)"
g tag -a -m "release 0.2.0" 0.2.0
g switch -q -c side
g commit -q --allow-empty -m "never merged"
off_main="$(g rev-parse HEAD)"
g tag -a -m "release 0.3.0" 0.3.0
g tag 0.3.1
g switch -q main
# A tag checkout has main only as a remote-tracking ref.
g update-ref refs/remotes/origin/main main

expect "a commit on main passes" 0 in_repo "$script" "$on_main"
expect "an older commit on main passes" 0 in_repo "$script" "$(g rev-parse HEAD~1)"
expect "a commit on a side branch is refused" 1 in_repo "$script" "$off_main"
expect "a refused commit is named as not on main" 0 bash -c \
  "cd '$tmp/repo' && '$script' '$off_main' 2>&1 | grep -q 'is not on refs/remotes/origin/main'"
expect "an annotated tag on main passes, by name" 0 in_repo "$script" 0.2.0
expect "an annotated tag on main passes, by tag object" 0 in_repo "$script" "$(g rev-parse 0.2.0)"
expect "an annotated tag off main is refused" 1 in_repo "$script" 0.3.0
expect "a lightweight tag off main is refused" 1 in_repo "$script" 0.3.1
expect "another main ref can be named" 0 in_repo "$script" "$off_main" refs/heads/side

# git resolves the short name origin/main as refs/tags/origin/main before
# refs/remotes/origin/main, so a pushed tag of that name must not count.
g tag origin/main "$off_main"
expect "a tag named origin/main does not stand in for main" 1 in_repo "$script" "$off_main"
expect "a short main ref is a usage error" 2 in_repo "$script" "$on_main" origin/main
expect "a short main ref is named as such" 0 bash -c \
  "cd '$tmp/repo' && '$script' '$on_main' origin/main 2>&1 | grep -q 'must be a full ref'"
g tag -d origin/main >/dev/null

expect "a missing main ref is a usage error" 2 in_repo "$script" "$on_main" refs/remotes/origin/nowhere
expect "a missing main ref is named as such" 0 bash -c \
  "cd '$tmp/repo' && '$script' '$on_main' refs/remotes/origin/nowhere 2>&1 | grep -q 'refs/remotes/origin/nowhere is not a commit here; fetch it first'"
g update-ref -d refs/remotes/origin/main
expect "a checkout without origin/main is a usage error" 2 in_repo "$script" "$on_main"
g tag refs/remotes/origin/main "$off_main"
expect "a tag named like the missing main ref does not stand in for it" 2 in_repo "$script" "$off_main"
g tag -d refs/remotes/origin/main >/dev/null
expect "an unknown commit is a usage error" 2 in_repo "$script" 0123456789abcdef0123456789abcdef01234567 refs/heads/main
expect "no arguments is a usage error" 2 in_repo "$script"

if [ "$failures" -ne 0 ]; then echo "$failures failed"; exit 1; fi
echo "all passed"
