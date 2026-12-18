#!/bin/bash
# compare-generated-pypi.sh [--strict] <base> <pr>: compares staged `type: pypi` (`dryRun: true`)
# package files across every `t::python-*` tag in fnode-reference, once with the CLI of <base>
# and once with the CLI of <pr>. No conda or network is needed.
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
(cd "$PR/fnode-reference" && tar cf - --exclude='.workspace' .) | (cd "$WORK/a" && tar xf -)
(cd "$PR/fnode-reference" && tar cf - --exclude='.workspace' .) | (cd "$WORK/b" && tar xf -)

tags=$(grep -oE '^[[:space:]]*t::python-[a-z0-9-]+::' "$WORK/b/fnode.yml" | sed -E 's/^[[:space:]]*t::(python-[a-z0-9-]+)::/\1/' | sort -u)

stage_pypi() {
  local cli_root="$1"
  local proj_dir="$2"
  local tag="$3"
  (cd "$proj_dir" && bun "$cli_root/src/fnode-cli/index.js" build --ftag "$tag" --mode file >/dev/null 2>&1) || return $?
  # Run inside $cli_root so `resolveTemplatePath` checks $cli_root first (never the caller's cwd)
  # and `yaml` resolves from $cli_root/node_modules without Bun auto-install.
  (cd "$cli_root" && bun -e '
    import fs from "node:fs";
    import path from "node:path";
    import yaml from "yaml";
    const [cliRoot, projDir] = process.argv.slice(1);
    const wsDir = path.join(projDir, ".workspace");
    const doc = yaml.parse(fs.readFileSync(path.join(wsDir, "fnode.yml"), "utf8"));
    const { default: deployPypi } = await import(path.join(cliRoot, "src/builder/deploy/pypi/deployer.js"));
    await deployPypi({
      atom: { doc },
      params: { name: "pyref", package_name: "pyref", bin_name: "pyref", version: "0.1.0" },
      config: {},
      src: wsDir,
      dest: wsDir,
      dryRun: true,
    });
  ' "$cli_root" "$proj_dir" >/dev/null 2>&1)
}

n=0; exits=""; both_failed=""; : > "$WORK/files"; : > "$WORK/lines"
for t in $tags; do
  n=$((n+1))
  rm -rf "$WORK/a/.workspace" "$WORK/b/.workspace"
  stage_pypi "$BASE" "$WORK/a" "$t"; ea=$?
  stage_pypi "$PR" "$WORK/b" "$t"; eb=$?
  if [ "$ea" != "$eb" ]; then
    exits="$exits $t($ea/$eb)"
    continue
  fi
  if [ "$ea" != "0" ]; then
    both_failed="$both_failed $t($ea/$eb)"
    continue
  fi
  if [ -e "$WORK/a/.workspace/.out/pyref" ] && [ -e "$WORK/b/.workspace/.out/pyref" ]; then
    diff -r "$WORK/a/.workspace/.out/pyref" "$WORK/b/.workspace/.out/pyref" 2>/dev/null | grep '^[<>]' | cut -c1-120 | sed "s#^#$t: #" >> "$WORK/lines"
    diff -rq "$WORK/a/.workspace/.out/pyref" "$WORK/b/.workspace/.out/pyref" 2>/dev/null | sed -E "s#.*\.out/pyref/([^ ]+)( and .*| differ)?\$#$t: \1#" >> "$WORK/files"
  elif [ -e "$WORK/a/.workspace/.out/pyref" ]; then
    echo "$t: .out/pyref (only in base)" >> "$WORK/files"
  elif [ -e "$WORK/b/.workspace/.out/pyref" ]; then
    echo "$t: .out/pyref (only in pr)" >> "$WORK/files"
  fi
done

echo "### Staged PyPI packages (fnode-reference), against the base of the pull request"
echo
echo "$n Python reference tags staged as dry-run PyPI packages with both CLIs."
if [ -s "$WORK/files" ]; then
  echo; echo "Files that differ:"; echo; echo '```'; sort "$WORK/files" | uniq -c | sort -rn | head -40; echo '```'
  echo; echo "Lines that differ:"; echo; echo '```'; head -60 "$WORK/lines"; echo '```'
else
  echo; echo "No staged PyPI file differs."
fi
[ -z "$both_failed" ] || { echo; echo "Staging failed on both sides (base/pr):$both_failed"; }
[ -z "$exits" ] || { echo; echo "A staging run ended otherwise in the two (base/pr):$exits"; }
if [ "$STRICT" = "1" ]; then
  [ -z "$exits" ] && [ -z "$both_failed" ] && [ ! -s "$WORK/files" ]
else
  [ -z "$exits" ] && [ -z "$both_failed" ]
fi
