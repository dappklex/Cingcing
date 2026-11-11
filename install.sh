#!/bin/sh
set -eu
SOURCE_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$SOURCE_DIR/scripts/install.mjs" "$@"
