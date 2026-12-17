#!/bin/bash
# compare-generated-packages.sh [--strict] <base> <pr>: the node projects' share of compare-generated.sh.
#
# Builds real public fnetai node packages (both deprecated `node` runtime and `bun` runtime),
# each pinned to a commit, as files only (`fnode build --mode file`), once with the CLI of
# <base> and once with the CLI of <pr>, and writes a Markdown summary.
#
# Runtime split (read from each package's fnode.yml, never hard-coded):
# - Deprecated `node` runtime packages: STRICT zero-diff (fails if any generated file differs
#   or if build exit codes differ — deprecated node output must never change again).
# - Active runtimes (`bun`, etc.): REPORT-ONLY by default (fails only on build exit mismatch,
#   prints full diff table in the summary; pass `--strict` to fail on any diff).
set -u
STRICT=0
if [ "${1:-}" = "--strict" ]; then
  STRICT=1
  shift
fi
BASE=$(cd "$1" && pwd); PR=$(cd "$2" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# <repo> <commit>: public fnetai node packages; runtime is read from each repo's fnode.yml.
PINS="
prompt 38e57be8c59276984e84958c661386932ed3d7eb
args 747e1a01b9c2761e1250cdc930abdffa9c70b944
form-json-view 5838c59562851ac65d06722fc580ba2929a166f8
form-iframe 6add256f9e550bf74f51c6e9dd19b22c694a0e6f
form-in-progress 3665285b441516401cb94799b0a02dc5917e32c3
react-layout-router-tabs 06f2d115e509881413a8fbb17f23860c0e44080b
service 04c3eb14f46c45d1a3f056a1df70daf438381c03
yaml 7c19b65a00ef883a6555a2d17bd8eaad1d3859a4
shell-flow 28ba250b7cd881d544b7618fc6da85dbe4ae5eb0
object-from-schema 690af78535c6aadd532d1eff65ab23b43eb08782
form-text 9553f6da2c363fce28bc12b4306e76f09d11e8e5
app-state e3b383dd7646a799ec5c7aca1d96e2807c1d37db
"

detect_runtime() {
  local dir="$1"
  (
    cd "$PR" && bun -e '
      import fs from "node:fs";
      import path from "node:path";
      import fnetYaml from "@fnet/yaml";
      const dir = process.argv[1];
      const file = ["fnode.yml", "fnode.yaml"].map((f) => path.join(dir, f)).find((p) => fs.existsSync(p));
      if (!file) { console.log("node"); process.exit(0); }
      const { parsed } = await fnetYaml({ file });
      console.log(parsed?.features?.runtime?.type || "node");
    ' "$dir"
  ) 2>/dev/null || echo "node"
}

n=0; exits=""
: > "$WORK/files"
: > "$WORK/node_files"
: > "$WORK/lines"
: > "$WORK/table"

while read -r repo commit; do
  [ -n "$repo" ] || continue
  n=$((n+1))
  git clone -q "https://github.com/fnetai/$repo.git" "$WORK/src-$repo" && git -C "$WORK/src-$repo" checkout -q "$commit" || {
    exits="$exits $repo(clone)"
    echo "| \`$repo\` | \`unknown\` | clone failed | clone | - |" >> "$WORK/table"
    continue
  }
  runtime=$(detect_runtime "$WORK/src-$repo")
  if [ "$runtime" = "node" ] || [ "$STRICT" = "1" ]; then
    rule="strict zero-diff"
  else
    rule="report-only"
  fi
  cp -R "$WORK/src-$repo" "$WORK/a-$repo"; cp -R "$WORK/src-$repo" "$WORK/b-$repo"
  (cd "$WORK/a-$repo" && bun "$BASE/src/fnode-cli/index.js" build --mode file >/dev/null 2>&1); ea=$?
  (cd "$WORK/b-$repo" && bun "$PR/src/fnode-cli/index.js" build --mode file >/dev/null 2>&1); eb=$?
  [ "$ea" = "$eb" ] || exits="$exits $repo($ea/$eb)"

  : > "$WORK/pkg_files"
  for part in src build.js package.json rollup.config.mjs tsconfig.json .gitignore; do
    [ -e "$WORK/a-$repo/.workspace/$part" ] || [ -e "$WORK/b-$repo/.workspace/$part" ] || continue
    diff -r "$WORK/a-$repo/.workspace/$part" "$WORK/b-$repo/.workspace/$part" 2>/dev/null | grep '^[<>]' | cut -c1-120 | sed "s#^#$repo: #" >> "$WORK/lines"
    diff -rq "$WORK/a-$repo/.workspace/$part" "$WORK/b-$repo/.workspace/$part" 2>/dev/null | sed -E "s#.*\.workspace/([^ ]+)( and .*| differ)?\$#$repo: \1#" >> "$WORK/pkg_files"
  done
  cat "$WORK/pkg_files" >> "$WORK/files"
  if [ "$runtime" = "node" ]; then
    cat "$WORK/pkg_files" >> "$WORK/node_files"
  fi
  diff_count=$(wc -l < "$WORK/pkg_files" | tr -d ' ')
  echo "| \`$repo\` | \`$runtime\` | $rule | $ea/$eb | $diff_count |" >> "$WORK/table"
done <<< "$PINS"

echo "### Generated code of node packages (node and bun runtimes), against the base of the pull request"
echo
echo "$n node packages of fnetai built as files with both CLIs."
echo
echo "| Package | Runtime (\`fnode.yml\`) | Rule | Exit (base/pr) | Diffs |"
echo "| --- | --- | --- | --- | --- |"
cat "$WORK/table"

if [ -s "$WORK/files" ]; then
  echo; echo "Files that differ:"; echo; echo '```'; sort "$WORK/files" | uniq -c | sort -rn | head -40; echo '```'
  echo; echo "Lines that differ:"; echo; echo '```'; head -60 "$WORK/lines"; echo '```'
else
  echo; echo "No generated file differs."
fi
if [ -s "$WORK/node_files" ]; then
  echo; echo "Deprecated \`node\`-runtime packages MUST stay byte-identical (strict zero-diff failed)."
fi
[ -z "$exits" ] || { echo; echo "A build ended otherwise in the two (base/pr):$exits"; }

if [ "$STRICT" = "1" ]; then
  [ -z "$exits" ] && [ ! -s "$WORK/files" ]
else
  [ -z "$exits" ] && [ ! -s "$WORK/node_files" ]
fi
