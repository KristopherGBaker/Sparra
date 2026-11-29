#!/bin/bash
# make version / make bump-version: Sparra's calendar version, YYYY.WW.N — the ISO week-year, the ISO week (no zero
# padding) and the release in that week, from 1. The ISO week-year keeps it rising across New Year (December 29 can be
# week 1 of the next year). The version lives in package.json (and package-lock.json); the GitHub release tag is the
# same number with no `v` prefix.
#
#   bash scripts/bump-version.sh --print   current and next, one per line; writes nothing
#   bash scripts/bump-version.sh           writes the next version into package.json + package-lock.json
#
# Env: VERSION (use this version instead of the next one; it must be three numbers and newer than the current one),
# TODAY (YYYY-MM-DD, default today).
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "bump-version: $*" >&2; exit 1; }

TODAY="${TODAY:-$(date +%Y-%m-%d)}"
current="$(node -p 'require("./package.json").version')"
[ -n "$current" ] || die "package.json has no version"

week="$(date -j -f %Y-%m-%d "$TODAY" +%G.%V 2>/dev/null || date -d "$TODAY" +%G.%V 2>/dev/null)" \
    || die "TODAY '$TODAY' is not a YYYY-MM-DD date"
year="${week%.*}"
week="$((10#${week#*.}))"
if [[ $current =~ ^$year\.$week\.([0-9]+)$ ]]; then
    next="$year.$week.$((BASH_REMATCH[1] + 1))"
else
    next="$year.$week.1"
fi

if [ -n "${VERSION:-}" ]; then
    [[ $VERSION =~ ^[1-9][0-9]*\.[0-9]+\.[0-9]+$ ]] || die "VERSION must be three numbers such as 2026.49.1, not '$VERSION'"
    next="$VERSION"
fi

# Newer part by part (a missing part is 0).
newer() {
    local IFS=.
    local -a a=($1) b=($2)
    local i
    for i in 0 1 2; do
        local x="${a[i]:-0}" y="${b[i]:-0}"
        ((10#$x > 10#$y)) && return 0
        ((10#$x < 10#$y)) && return 1
    done
    return 1
}
newer "$next" "$current" || die "$next is not newer than the current $current"

if [ "${1:-}" = --print ]; then
    printf 'current %s\nnext %s\n' "$current" "$next"
    exit 0
fi

npm version "$next" --no-git-tag-version >/dev/null
echo "$current -> $next (package.json, package-lock.json). Tag the release as $next."
