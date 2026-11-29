#!/bin/sh
# Rebuild the GPUI flow-studio WASM bundle into client/public/studio/pkg.
# The editor lives in the FlowNodes repo; point FLOWNODES_DIR at your checkout
# if it is not in the default place.
set -eu
DIR="${FLOWNODES_DIR:-$HOME/RustroverProjects/FlowNodes}"
SCRIPT="$DIR/scripts/build-web.sh"
if [ ! -f "$SCRIPT" ]; then
  echo "build:studio: $SCRIPT not found." >&2
  echo "Set FLOWNODES_DIR to your FlowNodes checkout (it must have scripts/build-web.sh)." >&2
  exit 1
fi
exec bash "$SCRIPT" "$@"
