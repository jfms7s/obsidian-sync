#!/usr/bin/env bash
# Tests for latest-release-tag.sh. Run: scripts/latest-release-tag_test.sh
set -u
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="$here/latest-release-tag.sh"
# shellcheck source=lib/expect.sh
. "$here/lib/expect.sh"

# A throwaway repository, isolated from the user's git config (signing, hooks).
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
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
  "cd '$tmp/repo' && '$script' 2>&1 | grep -q 'no X.Y.Z tag is on origin/main'"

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
expect "tags off main, with a v or a suffix are ignored" 0 latest_is 0.10.0 origin/main
expect "another main ref can be named" 0 latest_is 1.1.0 side
g update-ref refs/remotes/origin/main main~1
expect "a tag past origin/main is not latest" 0 latest_is 0.9.0

expect "a missing main ref is a usage error" 2 in_repo "$script" origin/nowhere
expect "a missing main ref is named as such" 0 bash -c \
  "cd '$tmp/repo' && '$script' origin/nowhere 2>&1 | grep -q 'origin/nowhere is not a commit here; fetch it first'"
g update-ref -d refs/remotes/origin/main
expect "a checkout without origin/main is a usage error" 2 in_repo "$script"
expect "two arguments is a usage error" 2 in_repo "$script" main extra

if [ "$failures" -ne 0 ]; then echo "$failures failed"; exit 1; fi
echo "all passed"
