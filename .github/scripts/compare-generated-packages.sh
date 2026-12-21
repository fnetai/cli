#!/bin/bash
# compare-generated-packages.sh [--strict] <base> <pr>: the node projects' share of compare-generated.sh.
#
# Builds real public fnetai Bun node packages, each pinned to a commit, as files only
# (`fnode build --mode file`), once with the CLI of <base> and once with the CLI of <pr>,
# and writes a Markdown summary.
#
# - Default: REPORT-ONLY (fails on build exit mismatch, prints full diff table).
# - `--strict`: fails on any generated-file diff as well, and when a package builds with neither
#   CLI (nothing was compared there).
set -u
STRICT=0
if [ "${1:-}" = "--strict" ]; then
  STRICT=1
  shift
fi
BASE=$(cd "$1" && pwd); PR=$(cd "$2" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# <repo> <commit>: public fnetai Bun node packages.
PINS="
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
      if (!file) { console.log("bun"); process.exit(0); }
      const { parsed } = await fnetYaml({ file });
      console.log(parsed?.features?.runtime?.type || "bun");
    ' "$dir"
  ) 2>/dev/null || echo "bun"
}

n=0; exits=""; neither=""
: > "$WORK/files"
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
  if [ "$STRICT" = "1" ]; then
    rule="strict zero-diff"
  else
    rule="report-only"
  fi
  cp -R "$WORK/src-$repo" "$WORK/a-$repo"; cp -R "$WORK/src-$repo" "$WORK/b-$repo"
  (cd "$WORK/a-$repo" && bun "$BASE/src/fnode-cli/index.js" build --mode file >/dev/null 2>&1); ea=$?
  (cd "$WORK/b-$repo" && bun "$PR/src/fnode-cli/index.js" build --mode file >/dev/null 2>&1); eb=$?
  [ "$ea" = "$eb" ] || exits="$exits $repo($ea/$eb)"
  if [ "$ea" = "$eb" ] && [ "$ea" != "0" ]; then neither="$neither $repo($ea/$eb)"; fi

  : > "$WORK/pkg_files"
  for part in src build.js package.json tsconfig.json .gitignore; do
    [ -e "$WORK/a-$repo/.workspace/$part" ] || [ -e "$WORK/b-$repo/.workspace/$part" ] || continue
    diff -r "$WORK/a-$repo/.workspace/$part" "$WORK/b-$repo/.workspace/$part" 2>/dev/null | grep '^[<>]' | cut -c1-120 | sed "s#^#$repo: #" >> "$WORK/lines"
    diff -rq "$WORK/a-$repo/.workspace/$part" "$WORK/b-$repo/.workspace/$part" 2>/dev/null | sed -E "s#.*\.workspace/([^ ]+)( and .*| differ)?\$#$repo: \1#" >> "$WORK/pkg_files"
  done
  cat "$WORK/pkg_files" >> "$WORK/files"
  diff_count=$(wc -l < "$WORK/pkg_files" | tr -d ' ')
  echo "| \`$repo\` | \`$runtime\` | $rule | $ea/$eb | $diff_count |" >> "$WORK/table"
done <<< "$PINS"

echo "### Generated code of Bun node packages, against the base of the pull request"
echo
echo "$n Bun node packages of fnetai built as files with both CLIs."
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
[ -z "$neither" ] || { echo; echo "Built with neither CLI, so not compared (base/pr):$neither"; }
[ -z "$exits" ] || { echo; echo "A build ended otherwise in the two (base/pr):$exits"; }

if [ "$STRICT" = "1" ]; then
  [ -z "$exits" ] && [ -z "$neither" ] && [ ! -s "$WORK/files" ]
else
  [ -z "$exits" ]
fi
