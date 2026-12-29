// The reader of the vault's format, made by ../build-wasm.sh.
import { initSync } from "./reader/reader.js";
import wasm from "./reader/reader_bg.wasm";
initSync({ module: wasm });
export * from "./reader/reader.js";
