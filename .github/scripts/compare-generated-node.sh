#!/bin/bash
# compare-generated-node.sh <base> <pr>: the node runtime's share of compare-generated.sh.
#
# fnet-reference builds with bun, so the node runtime (Rollup, Babel, the SDK v1) had no proof
# that a change to the builder leaves its output as it was. This builds real node-runtime
# packages of fnetai, each pinned to a commit, as files only (fnode build --mode file), once
# with the CLI of <base> and once with the CLI of <pr>, and writes in Markdown which generated
# files differ. It fails when a build ends otherwise in the two, or when any file differs: the
# node runtime is deprecated, and a change to the builder is to leave it exactly as it was.
set -u
BASE=$(cd "$1" && pwd); PR=$(cd "$2" && pwd)
WORK=$(mktemp -d)
# <repo> <commit>: public fnetai packages that build with the node runtime.
PINS="
prompt 38e57be8c59276984e84958c661386932ed3d7eb
args 747e1a01b9c2761e1250cdc930abdffa9c70b944
form-json-view 5838c59562851ac65d06722fc580ba2929a166f8
form-iframe 6add256f9e550bf74f51c6e9dd19b22c694a0e6f
form-in-progress 3665285b441516401cb94799b0a02dc5917e32c3
react-layout-router-tabs 06f2d115e509881413a8fbb17f23860c0e44080b
"
n=0; exits=""; : > "$WORK/files"; : > "$WORK/lines"
while read -r repo commit; do
  [ -n "$repo" ] || continue
  n=$((n+1))
  git clone -q "https://github.com/fnetai/$repo.git" "$WORK/src-$repo" && git -C "$WORK/src-$repo" checkout -q "$commit" || { exits="$exits $repo(clone)"; continue; }
  cp -R "$WORK/src-$repo" "$WORK/a-$repo"; cp -R "$WORK/src-$repo" "$WORK/b-$repo"
  (cd "$WORK/a-$repo" && bun "$BASE/src/fnode-cli/index.js" build --mode file >/dev/null 2>&1); ea=$?
  (cd "$WORK/b-$repo" && bun "$PR/src/fnode-cli/index.js" build --mode file >/dev/null 2>&1); eb=$?
  [ "$ea" = "$eb" ] || exits="$exits $repo($ea/$eb)"
  for part in src build.js package.json rollup.config.mjs tsconfig.json .gitignore; do
    [ -e "$WORK/a-$repo/.workspace/$part" ] || [ -e "$WORK/b-$repo/.workspace/$part" ] || continue
    diff -r "$WORK/a-$repo/.workspace/$part" "$WORK/b-$repo/.workspace/$part" 2>/dev/null | grep '^[<>]' | cut -c1-120 | sed "s#^#$repo: #" >> "$WORK/lines"
    diff -rq "$WORK/a-$repo/.workspace/$part" "$WORK/b-$repo/.workspace/$part" 2>/dev/null | sed -E "s#.*\.workspace/([^ ]+)( and .*| differ)?\$#$repo: \1#" >> "$WORK/files"
  done
done <<< "$PINS"
echo "### Generated code of the node runtime, against the base of the pull request"
echo
echo "$n node-runtime packages of fnetai built as files with both CLIs."
if [ -s "$WORK/files" ]; then
  echo; echo "Files that differ:"; echo; echo '```'; sort "$WORK/files" | uniq -c | sort -rn | head -40; echo '```'
  echo; echo "Lines that differ:"; echo; echo '```'; head -60 "$WORK/lines"; echo '```'
else
  echo; echo "No generated file differs."
fi
[ -z "$exits" ] || { echo; echo "A build ended otherwise in the two (base/pr):$exits"; }
[ -z "$exits" ] && [ ! -s "$WORK/files" ]
