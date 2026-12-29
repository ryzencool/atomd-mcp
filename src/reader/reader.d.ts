/* tslint:disable */
/* eslint-disable */

export class Code {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Opens what was sealed under `info` with `aad`; nothing when it was
     * sealed otherwise, or changed.
     */
    open(info: string, aad: string, sealed: Uint8Array): Uint8Array | undefined;
    /**
     * The code as it was pasted; nothing when it isn't one.
     */
    static parse(text: string): Code | undefined;
    seal(info: string, aad: string, plain: Uint8Array): Uint8Array;
}

/**
 * A file's content, opened part by part (one part, unless it is large).
 */
export class Content {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Decrypts and checks the next part.
     */
    add(vault: Vault, id: string, data: Uint8Array): void;
    constructor();
    /**
     * The text from byte `from`, `max` bytes or a little less: up to the end
     * of a line, where it can be.
     */
    page(from: number, max: number): string;
    /**
     * The first line with the query in it.
     */
    snippet(q: string): string;
    words(): Words;
}

/**
 * A vault's keys.
 */
export class Vault {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * The commit a device's head names.
     */
    head(device: string, data: Uint8Array): string;
    /**
     * Which of `ids` (hex, one after another) a pack holds: the place in
     * `ids`, the offset and the length of each.
     */
    in_pack(pack: string, index: Uint8Array, ids: string): Uint32Array;
    /**
     * A commit, a folder or a list of chunks, as JSON.
     */
    meta(id: string, data: Uint8Array): string;
    constructor(key: Uint8Array);
    /**
     * Whether this is the vault's own mark that `device` was removed.
     */
    removed(device: string, data: Uint8Array): boolean;
}

/**
 * Words, for FTS5's `ascii` tokenizer.
 */
export class Words {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    readonly body: string;
    /**
     * The characters found alone only.
     */
    readonly tails: string;
}

/**
 * The query as FTS5's; empty when there is nothing to look for.
 */
export function fts_query(text: string): string;

/**
 * With another number, what was indexed before is read again: the Worker's
 * tables, and atomd's words.
 */
export function index_version(): number;

/**
 * Whether a file answers `query` by atomd's own rule. For the tests: the
 * truth that search is compared with.
 */
export function matches(name: string, text: string, q: string): boolean;

export function words(text: string): Words;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_code_free: (a: number, b: number) => void;
    readonly __wbg_content_free: (a: number, b: number) => void;
    readonly __wbg_vault_free: (a: number, b: number) => void;
    readonly __wbg_words_free: (a: number, b: number) => void;
    readonly code_open: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly code_parse: (a: number, b: number) => number;
    readonly code_seal: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly content_add: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly content_new: () => number;
    readonly content_page: (a: number, b: number, c: number, d: number) => void;
    readonly content_snippet: (a: number, b: number, c: number, d: number) => void;
    readonly content_words: (a: number) => number;
    readonly fts_query: (a: number, b: number, c: number) => void;
    readonly index_version: () => number;
    readonly matches: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    readonly vault_head: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly vault_in_pack: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly vault_meta: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly vault_new: (a: number, b: number, c: number) => void;
    readonly vault_removed: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly words: (a: number, b: number) => number;
    readonly words_body: (a: number, b: number) => void;
    readonly words_tails: (a: number, b: number) => void;
    readonly __wbindgen_export: (a: number) => void;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export2: (a: number, b: number) => number;
    readonly __wbindgen_export3: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export4: (a: number, b: number, c: number) => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
