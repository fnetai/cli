#!/bin/bash
# compare-generated-rust.sh <base> <pr>: compares generated workspace files across every
# `t::rust-*`, `t::bun-*` and `t::mx-*` tag in fnode-reference (`fnode build --ftag <tag> --mode file`), once with the
# CLI of <base> and once with the CLI of <pr>.
#
# Writes a Markdown summary of which generated files and lines differ (Cargo.toml, src/,
# package.json, fnode.yml, README.md, .gitignore, build.js, tsconfig.json, types/). Fails when a build exits differently in the
# two CLIs (or, with --strict, when any generated file differs). No cargo build or network is
# needed, so it runs in a couple of seconds on any PR.
set -u
STRICT=0
if [ "${1:-}" = "--strict" ]; then
  STRICT=1
  shift
fi
BASE=$(cd "$1" && pwd); PR=$(cd "$2" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/a" "$WORK/b"
# Copy fnode-reference sources from PR (excluding any .workspace) to both sides so both CLIs
# build the exact same inputs, including any new rust-* tags introduced by the PR.
(cd "$PR/fnode-reference" && tar cf - --exclude='.workspace' .) | (cd "$WORK/a" && tar xf -)
(cd "$PR/fnode-reference" && tar cf - --exclude='.workspace' .) | (cd "$WORK/b" && tar xf -)

base_tags=$(grep -oE '^t::(rust|bun|mx)-[a-z0-9-]+::' "$BASE/fnode-reference/fnode.yml" | sed -E 's/^t::([a-z0-9-]+)::/\1/' | sort -u)
tags=$(grep -oE '^t::(rust|bun|mx)-[a-z0-9-]+::' "$WORK/b/fnode.yml" | sed -E 's/^t::([a-z0-9-]+)::/\1/' | sort -u)
n=0; exits=""; new_pass=""; neither=""; : > "$WORK/files"; : > "$WORK/lines"
for t in $tags; do
  n=$((n+1))
  rm -rf "$WORK/a/.workspace" "$WORK/b/.workspace"
  (cd "$WORK/a" && bun "$BASE/src/fnode-cli/index.js" build --ftag "$t" --mode file >/dev/null 2>&1); ea=$?
  (cd "$WORK/b" && bun "$PR/src/fnode-cli/index.js" build --ftag "$t" --mode file >/dev/null 2>&1); eb=$?
  if [ "$ea" != "$eb" ]; then
    if [ "$eb" = "0" ] && ! printf '%s\n' "$base_tags" | grep -qx "$t"; then
      new_pass="$new_pass $t($ea/$eb)"
    else
      exits="$exits $t($ea/$eb)"
    fi
  elif [ "$ea" != "0" ]; then
    neither="$neither $t($ea/$eb)"
  fi
  wsa="$WORK/a/.workspace"; [ -d "$wsa/rust" ] && wsa="$wsa/rust"; [ -d "$wsa/bun" ] && wsa="$wsa/bun"
  wsb="$WORK/b/.workspace"; [ -d "$wsb/rust" ] && wsb="$wsb/rust"; [ -d "$wsb/bun" ] && wsb="$wsb/bun"
  for part in Cargo.toml src package.json fnode.yml README.md .gitignore build.js tsconfig.json types; do
    [ -e "$wsa/$part" ] || [ -e "$wsb/$part" ] || continue
    if [ -e "$wsa/$part" ] && [ -e "$wsb/$part" ]; then
      diff -r "$wsa/$part" "$wsb/$part" 2>/dev/null | grep '^[<>]' | cut -c1-120 | sed "s#^#$t: #" >> "$WORK/lines"
      diff -rq "$wsa/$part" "$wsb/$part" 2>/dev/null | sed -E "s#.*\.workspace/((bun|rust)/)?([^ ]+)( and .*| differ)?\$#$t: \3#" >> "$WORK/files"
    elif [ -e "$wsa/$part" ]; then
      echo "$t: $part (only in base)" >> "$WORK/files"
    else
      echo "$t: $part (only in pr)" >> "$WORK/files"
    fi
  done
done

echo "### Generated code of Rust and Bun nodes (fnode-reference), against the base of the pull request"
echo
echo "$n Bun and Rust reference tags built as files with both CLIs."
if [ -s "$WORK/files" ]; then
  echo; echo "Files that differ:"; echo; echo '```'; sort "$WORK/files" | uniq -c | sort -rn | head -40; echo '```'
  echo; echo "Lines that differ:"; echo; echo '```'; head -60 "$WORK/lines"; echo '```'
else
  echo; echo "No generated file differs."
fi
[ -z "$new_pass" ] || { echo; echo "New PR tag(s) now building (base/pr):$new_pass"; }
[ -z "$neither" ] || { echo; echo "Built with neither CLI, so not compared (base/pr):$neither"; }
[ -z "$exits" ] || { echo; echo "A build ended otherwise in the two (base/pr):$exits"; }
if [ "$STRICT" = "1" ]; then
  [ -z "$exits" ] && [ -z "$neither" ] && [ ! -s "$WORK/files" ]
else
  [ -z "$exits" ]
fi
