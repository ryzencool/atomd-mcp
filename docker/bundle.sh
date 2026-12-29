#!/bin/sh
# Puts what docker/config.capnp runs into the folder $1: the program as
# wrangler makes it for Cloudflare, its WASM under a name that stays.
set -e
cd "$(dirname "$0")/.."
WRANGLER_SEND_METRICS=false npx wrangler deploy --dry-run --outdir "$1" >/dev/null
cd "$1"
wasm=$(ls ./*-reader_bg.wasm)
mv "$wasm" reader.wasm
sed "s#$(basename "$wasm")#reader.wasm#g" index.js > index.tmp && mv index.tmp index.js
rm -f index.js.map README.md
cp "$OLDPWD/docker/config.capnp" .
