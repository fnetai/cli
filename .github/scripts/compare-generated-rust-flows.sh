#!/bin/bash
# compare-generated-rust-flows.sh [--strict] <base> <pr>: compares generated Rust flow workspace
# files and BPMN diagrams across every `t::rust-*::flows` tag in fnet-reference
# (`fnet build --ftag <tag> --mode file --bpmn`), once with the CLI of <base> and once with the
# CLI of <pr>.
#
# Writes a Markdown summary of which generated files and lines differ (Cargo.toml, src/,
# package.json, fnet.yml, README.md, .gitignore, fnet/flows.bpmn). Fails when a build exits
# differently in the two CLIs (or, with --strict, when any generated file differs). No cargo
# build or network is needed.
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
# Copy fnet-reference sources from PR (excluding any .workspace and generated flows.bpmn) to both
# sides so both CLIs build the exact same inputs, including any new rust-* tags introduced by the PR.
(cd "$PR/fnet-reference" && tar cf - --exclude='.workspace' --exclude='fnet/flows.bpmn' .) | (cd "$WORK/a" && tar xf -)
(cd "$PR/fnet-reference" && tar cf - --exclude='.workspace' --exclude='fnet/flows.bpmn' .) | (cd "$WORK/b" && tar xf -)

base_tags=$(grep -oE '^t::rust-[a-z0-9-]+::flows' "$BASE/fnet-reference/fnet.yml" | sed -E 's/^t::(rust-[a-z0-9-]+)::flows/\1/' | sort -u)
tags=$(grep -oE '^t::rust-[a-z0-9-]+::flows' "$WORK/b/fnet.yml" | sed -E 's/^t::(rust-[a-z0-9-]+)::flows/\1/' | sort -u)
n=0; exits=""; both_failed=""; new_pass=""; : > "$WORK/files"; : > "$WORK/lines"
for t in $tags; do
  n=$((n+1))
  rm -rf "$WORK/a/.workspace" "$WORK/b/.workspace" "$WORK/a/fnet/flows.bpmn" "$WORK/b/fnet/flows.bpmn"
  (cd "$WORK/a" && bun "$BASE/src/fnet-cli/index.js" build --ftag "$t" --mode file --bpmn >/dev/null 2>&1); ea=$?
  (cd "$WORK/b" && bun "$PR/src/fnet-cli/index.js" build --ftag "$t" --mode file --bpmn >/dev/null 2>&1); eb=$?
  if [ "$ea" != "$eb" ]; then
    if [ "$ea" != "0" ] && [ "$eb" = "0" ]; then
      new_pass="$new_pass $t($ea/$eb)"
      continue
    else
      exits="$exits $t($ea/$eb)"
    fi
  elif [ "$ea" != "0" ]; then
    both_failed="$both_failed $t($ea/$eb)"
    continue
  fi
  wsa="$WORK/a/.workspace"; [ -d "$wsa/rust" ] && wsa="$wsa/rust"; [ -d "$wsa/bun" ] && wsa="$wsa/bun"
  wsb="$WORK/b/.workspace"; [ -d "$wsb/rust" ] && wsb="$wsb/rust"; [ -d "$wsb/bun" ] && wsb="$wsb/bun"
  for part in Cargo.toml src package.json fnet.yml README.md .gitignore; do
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
  if [ -e "$WORK/a/fnet/flows.bpmn" ] && [ -e "$WORK/b/fnet/flows.bpmn" ]; then
    diff -r "$WORK/a/fnet/flows.bpmn" "$WORK/b/fnet/flows.bpmn" 2>/dev/null | grep '^[<>]' | cut -c1-120 | sed "s#^#$t: #" >> "$WORK/lines"
    diff -rq "$WORK/a/fnet/flows.bpmn" "$WORK/b/fnet/flows.bpmn" 2>/dev/null | sed -E "s#.*fnet/flows\.bpmn.*#$t: fnet/flows.bpmn#" >> "$WORK/files"
  elif [ -e "$WORK/a/fnet/flows.bpmn" ]; then
    echo "$t: fnet/flows.bpmn (only in base)" >> "$WORK/files"
  elif [ -e "$WORK/b/fnet/flows.bpmn" ]; then
    echo "$t: fnet/flows.bpmn (only in pr)" >> "$WORK/files"
  fi
done

echo "### Generated code of Rust flows (fnet-reference), against the base of the pull request"
echo
echo "$n Rust flow reference tags built as files + BPMN with both CLIs."
if [ -s "$WORK/files" ]; then
  echo; echo "Files that differ:"; echo; echo '```'; sort "$WORK/files" | uniq -c | sort -rn | head -40; echo '```'
  echo; echo "Lines that differ:"; echo; echo '```'; head -60 "$WORK/lines"; echo '```'
else
  echo; echo "No generated file differs."
fi
[ -z "$new_pass" ] || { echo; echo "Newly buildable on this PR (base/pr):$new_pass"; }
[ -z "$both_failed" ] || { echo; echo "Build failed on both sides (base/pr):$both_failed"; }
[ -z "$exits" ] || { echo; echo "A build ended otherwise in the two (base/pr):$exits"; }
if [ "$STRICT" = "1" ]; then
  [ -z "$exits" ] && [ -z "$both_failed" ] && [ ! -s "$WORK/files" ]
else
  [ -z "$exits" ] && [ -z "$both_failed" ]
fi
