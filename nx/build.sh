#!/bin/sh
# Build the NX WebAssembly core from nx/src/nxcore.c (freestanding clang, no Emscripten).
set -e
cd "$(dirname "$0")"
clang --target=wasm32 -O2 -nostdlib \
  -Wl,--no-entry -Wl,--export-all -Wl,--allow-undefined \
  -Wl,--initial-memory=268435456 -Wl,--max-memory=2147483648 \
  -o nxcore.wasm src/nxcore.c
echo "built nx/nxcore.wasm ($(wc -c < nxcore.wasm) bytes)"
