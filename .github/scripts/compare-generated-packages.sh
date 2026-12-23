#!/bin/bash
# compare-generated-packages.sh [--strict] <base> <pr>: the node projects' share of compare-generated.sh.
#
# Builds real public fnetai Bun node packages, each pinned to a commit, as files only
# (`fnode build --mode file`), once with the CLI of <base> and once with the CLI of <pr>,
# and writes a Markdown summary. Each is built as published and with its `dev` tag. Then the
# projects of test/fixtures/own-entries, which hold what no package has.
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
      const file = ["fnode.yml", "fnode.yaml", "fnet.yml"].map((f) => path.join(dir, f)).find((p) => fs.existsSync(p));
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
if [ "$STRICT" = "1" ]; then rule="strict zero-diff"; else rule="report-only"; fi

# compare_build <label> <source folder> <fnode|fnet> [<tag>]: builds the project with both CLIs,
# each in a copy of its own, and notes what differs.
compare_build() {
  local label="$1" src="$2" cli="$3" tag="${4:-}" ea eb part runtime diff_count
  local args=(build --mode file)
  [ -z "$tag" ] || { args+=(--ftag "$tag"); label="$label [$tag]"; }
  n=$((n+1))
  runtime=$(detect_runtime "$src")
  local a="$WORK/a-$n" b="$WORK/b-$n"
  cp -R "$src" "$a"; cp -R "$src" "$b"
  (cd "$a" && bun "$BASE/src/$cli-cli/index.js" "${args[@]}" >/dev/null 2>&1 </dev/null); ea=$?
  (cd "$b" && bun "$PR/src/$cli-cli/index.js" "${args[@]}" >/dev/null 2>&1 </dev/null); eb=$?
  [ "$ea" = "$eb" ] || exits="$exits $label($ea/$eb)"
  if [ "$ea" = "$eb" ] && [ "$ea" != "0" ]; then neither="$neither $label($ea/$eb)"; fi

  local wsa="$a/.workspace" wsb="$b/.workspace"
  [ -d "$wsa/bun" ] && wsa="$wsa/bun"; [ -d "$wsa/rust" ] && wsa="$wsa/rust"
  [ -d "$wsb/bun" ] && wsb="$wsb/bun"; [ -d "$wsb/rust" ] && wsb="$wsb/rust"
  : > "$WORK/pkg_files"
  for part in src build.js package.json tsconfig.json fnode.yml fnet.yml flow.ir.json README.md .gitignore types play; do
    [ -e "$wsa/$part" ] || [ -e "$wsb/$part" ] || continue
    if [ ! -e "$wsa/$part" ]; then echo "$label: $part (only in pr)" >> "$WORK/pkg_files"; continue; fi
    if [ ! -e "$wsb/$part" ]; then echo "$label: $part (only in base)" >> "$WORK/pkg_files"; continue; fi
    diff -r "$wsa/$part" "$wsb/$part" 2>/dev/null | grep '^[<>]' | cut -c1-120 | sed "s#^#$label: #" >> "$WORK/lines"
    diff -rq "$wsa/$part" "$wsb/$part" 2>/dev/null | sed -E "s#.*\.workspace/((bun|rust)/)?([^ ]+)( and .*| differ)?\$#$label: \3#" >> "$WORK/pkg_files"
  done
  cat "$WORK/pkg_files" >> "$WORK/files"
  diff_count=$(wc -l < "$WORK/pkg_files" | tr -d ' ')
  echo "| \`$label\` | \`$runtime\` | $rule | $ea/$eb | $diff_count |" >> "$WORK/table"
}

while read -r repo commit; do
  [ -n "$repo" ] || continue
  git clone -q "https://github.com/fnetai/$repo.git" "$WORK/src-$repo" </dev/null && git -C "$WORK/src-$repo" checkout -q "$commit" || {
    exits="$exits $repo(clone)"
    echo "| \`$repo\` | \`unknown\` | clone failed | clone | - |" >> "$WORK/table"
    continue
  }
  # As published, and with the tag its own commands build with, which turns on its cli/ or app/.
  compare_build "$repo" "$WORK/src-$repo" fnode
  compare_build "$repo" "$WORK/src-$repo" fnode dev
done <<< "$PINS"

# The projects with a cli/index.js and an app/index.js of their own (see their README.md).
OWN="$PR/test/fixtures/own-entries"
if [ -d "$OWN" ]; then
  for tag in extended page-runs react-page react-node with-secrets plain; do compare_build own-entries-node "$OWN/node" fnode "$tag"; done
  for tag in extended page-runs plain; do compare_build own-entries-flow "$OWN/flow" fnet "$tag"; done
fi

echo "### Generated code of Bun node packages, against the base of the pull request"
echo
echo "$n builds as files with both CLIs: fnetai Bun packages, as published and with their dev tag, and the own-entries fixtures."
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
