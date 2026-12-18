#!/bin/sh
# Prepare a local test package; the authorized Creator performs installation.
set -eu
scripts=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
exec node "$scripts/prepare-local-plugin.mjs" "$@"
