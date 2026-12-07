#!/usr/bin/env bash
# Tests for latest-release-tag.sh. Run: scripts/latest-release-tag_test.sh
set -u
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="$here/latest-release-tag.sh"
# shellcheck source=lib/expect.sh
. "$here/lib/expect.sh"

# A throwaway repository, isolated from the user's git config (signing, hooks).
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.invalid
g() { git -C "$tmp/repo" "$@"; }
in_repo() { (cd "$tmp/repo" && "$@"); }
latest_is() { # latest_is <want> [main-ref]
  local got
  got="$(cd "$tmp/repo" && "$script" "${@:2}")" || return 1
  [ "$got" = "$1" ] || { echo "got '$got', want '$1'"; return 1; }
}

git init -q -b main "$tmp/repo"
g commit -q --allow-empty -m one
g tag v0.1.0
g update-ref refs/remotes/origin/main main
expect "no release tag on main is an error" 1 in_repo "$script"
expect "no release tag on main is named as such" 0 bash -c \
  "cd '$tmp/repo' && '$script' 2>&1 | grep -q 'no X.Y.Z tag is on refs/remotes/origin/main'"

g tag 0.1.0
g commit -q --allow-empty -m two
g tag -a -m "release 0.9.0" 0.9.0
g commit -q --allow-empty -m three
g tag -a -m "release 0.10.0" 0.10.0
g tag v2.0.0
g tag 2.0.0-rc1
g switch -q -c side
g commit -q --allow-empty -m "never merged"
g tag -a -m "release 1.0.0" 1.0.0
g tag 1.1.0
g switch -q main
g update-ref refs/remotes/origin/main main

expect "the highest X.Y.Z tag on main wins, by version not by text" 0 latest_is 0.10.0
expect "tags off main, with a v or a suffix are ignored" 0 latest_is 0.10.0 refs/remotes/origin/main
expect "another main ref can be named" 0 latest_is 1.1.0 refs/heads/side

# git resolves the short name origin/main as refs/tags/origin/main before
# refs/remotes/origin/main, so a pushed tag of that name must not count.
g tag origin/main side
expect "a tag named origin/main does not make a tag off main latest" 0 latest_is 0.10.0
expect "a short main ref is a usage error" 2 in_repo "$script" origin/main
expect "a short main ref is named as such" 0 bash -c \
  "cd '$tmp/repo' && '$script' origin/main 2>&1 | grep -q 'must be a full ref'"
g tag -d origin/main >/dev/null

g update-ref refs/remotes/origin/main main~1
expect "a tag past origin/main is not latest" 0 latest_is 0.9.0

expect "a missing main ref is a usage error" 2 in_repo "$script" refs/remotes/origin/nowhere
expect "a missing main ref is named as such" 0 bash -c \
  "cd '$tmp/repo' && '$script' refs/remotes/origin/nowhere 2>&1 | grep -q 'refs/remotes/origin/nowhere is not a commit here; fetch it first'"
g update-ref -d refs/remotes/origin/main
expect "a checkout without origin/main is a usage error" 2 in_repo "$script"
g tag refs/remotes/origin/main side
expect "a tag named like the missing main ref does not stand in for it" 2 in_repo "$script"
g tag -d refs/remotes/origin/main >/dev/null
expect "two arguments is a usage error" 2 in_repo "$script" refs/heads/main extra

if [ "$failures" -ne 0 ]; then echo "$failures failed"; exit 1; fi
echo "all passed"
