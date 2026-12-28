#!/usr/bin/env bash
# Gathers the files the demos load into <dir>, which the Dockerfile serves at demo.anypress.site/files/, so a demo
# never needs raw.githubusercontent.com (it refuses requests at times, and a demo then doesn't start):
#   <dir>/anypress-api/templates/anypress-store/  the store template's files the site-type blueprints use, from this
#                                                  checkout (main, when the image is published)
#   <dir>/anypress-theme/demo/                     the theme's kit demos (blueprints, build files and photos), from the
#                                                  theme release the store template pins (templates/anypress-store/theme.sh)
#   <dir>/anypress-blocks/demo/                    AnyPress Blocks' demos, from the release the template pins (build.sh)
# A path under /files/ is the repository's name, then the file's path in it.
#   playground/files.sh playground/files
set -euo pipefail
out=$1
root=$(cd "$(dirname "$0")/.." && pwd)
template=$root/templates/anypress-store

rm -rf "$out"
mkdir -p "$out/anypress-api/templates/anypress-store"
for path in roles.json presets.php mu-plugins crm plugins playground; do
  cp -R "$template/$path" "$out/anypress-api/templates/anypress-store/"
done

# shellcheck source=../templates/anypress-store/theme.sh
source "$template/theme.sh"
BLOCKS_VERSION=$(sed -n 's/^BLOCKS_VERSION=${BLOCKS_VERSION:-\([^}]*\)}$/\1/p' "$template/build.sh")
[ -n "$BLOCKS_VERSION" ] || { echo "no BLOCKS_VERSION in build.sh" >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

demo() { # <repo name> <version>: the release's demo/ folder into <dir>/<repo name>/demo
  local name=$1 version=$2
  curl -sSfL --retry 4 --retry-all-errors -o "$tmp/$name.tar.gz" \
    "https://codeload.github.com/otaku-solutions/$name/tar.gz/refs/tags/v$version"
  mkdir -p "$out/$name"
  tar -xzf "$tmp/$name.tar.gz" -C "$out/$name" --strip-components=1 "$name-$version/demo"
}
demo anypress-theme "$THEME_VERSION"
demo anypress-blocks "$BLOCKS_VERSION"
test -f "$out/anypress-theme/demo/ridge/blueprint.json"
test -f "$out/anypress-blocks/demo/blueprint.json"
echo "Demo files: $(du -sh "$out" | cut -f1) (theme $THEME_VERSION, Blocks $BLOCKS_VERSION)"
