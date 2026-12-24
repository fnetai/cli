#!/bin/bash
# compare-generated.sh [--strict] <base> <pr>: builds every tagged example of fnet-reference as files only
# (fnet build --ftag <tag> --mode file), once with the CLI of <base> and once with the CLI of
# <pr>, each in its own copy of the examples, and writes in Markdown which generated files
# differ, how often, and the lines that differ most. It fails when a build fails in one and not
# in the other, and with --strict also when a file differs or an example builds with neither CLI
# (nothing was compared there).
set -u
STRICT=0
if [ "${1:-}" = "--strict" ]; then
  STRICT=1
  shift
fi
BASE=$(cd "$1" && pwd); PR=$(cd "$2" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
cp -R "$BASE/fnet-reference" "$WORK/a"; cp -R "$PR/fnet-reference" "$WORK/b"
base_tags=$(grep -oE '^t::[a-z0-9-]+::flows' "$BASE/fnet-reference/fnet.yml" | sed -E 's/^t::(.*)::flows/\1/')
tags=$(grep -oE '^t::[a-z0-9-]+::flows' "$WORK/b/fnet.yml" | sed -E 's/^t::(.*)::flows/\1/')
n=0; exits=""; new_pass=""; neither=""; : > "$WORK/files"; : > "$WORK/lines"
for t in $tags; do
  n=$((n+1))
  (cd "$WORK/a" && bun "$BASE/src/fnet-cli/index.js" build --ftag "$t" --mode file >/dev/null 2>&1); ea=$?
  (cd "$WORK/b" && bun "$PR/src/fnet-cli/index.js" build --ftag "$t" --mode file >/dev/null 2>&1); eb=$?
  if [ "$ea" != "$eb" ]; then
    if [ "$eb" = "0" ] && ! printf '%s\n' "$base_tags" | grep -qx "$t"; then
      new_pass="$new_pass $t($ea/$eb)"
    else
      exits="$exits $t($ea/$eb)"
    fi
  elif [ "$ea" != "0" ]; then
    neither="$neither $t($ea/$eb)"
    continue
  fi
  wsa="$WORK/a/.workspace"; [ -d "$wsa/bun" ] && wsa="$wsa/bun"; [ -d "$wsa/rust" ] && wsa="$wsa/rust"
  wsb="$WORK/b/.workspace"; [ -d "$wsb/bun" ] && wsb="$wsb/bun"; [ -d "$wsb/rust" ] && wsb="$wsb/rust"
  for part in src build.js package.json play tsconfig.json fnet.yml flow.ir.json README.md .gitignore types; do
    [ -e "$wsa/$part" ] || [ -e "$wsb/$part" ] || continue
    diff -r "$wsa/$part" "$wsb/$part" 2>/dev/null | grep '^[<>]' | cut -c1-120 >> "$WORK/lines"
    diff -rq "$wsa/$part" "$wsb/$part" 2>/dev/null | sed -E "s#.*\.workspace/((bun|rust)/)?([^ ]+)( and .*| differ)?\$#\3#" >> "$WORK/files"
  done
done
echo "### Generated code, against the base of the pull request"
echo
echo "$n examples built as files with both CLIs."
if [ -s "$WORK/files" ]; then
  echo; echo "Files that differ (in how many examples):"; echo; echo '```'
  sort "$WORK/files" | uniq -c | sort -rn | head -30
  echo '```'; echo; echo "Lines that differ most:"; echo; echo '```'
  sort "$WORK/lines" | uniq -c | sort -rn | head -30
  echo '```'
else
  echo; echo "No generated file differs."
fi
[ -z "$new_pass" ] || { echo; echo "New PR tag(s) now building (base/pr):$new_pass"; }
[ -z "$neither" ] || { echo; echo "Built with neither CLI, so not compared (base/pr):$neither"; }
if [ -n "$exits" ]; then echo; echo "A build ended otherwise in the two (base/pr):$exits"; exit 1; fi
if [ "$STRICT" = "1" ] && { [ -s "$WORK/files" ] || [ -n "$neither" ]; }; then exit 1; fi
exit 0
