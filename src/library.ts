// The vault's files: read from the sync server as a device reads them, kept
// up to date, and searched.
//
// Reading goes in steps, each one alarm of the Durable Object: small enough
// for the free plan (50 requests, little CPU), and each keeps what it read,
// so it goes on wherever it was stopped. Only a folder whose id changed is
// looked into; an edit costs a few requests and a few rows.
import { Tables } from "./tables";
import { Content, Vault, fts_query, index_version, words } from "./wasm";

export interface Link {
  /** The sync server's address, without a slash at its end. */
  server: string;
  vault: string;
  /** The vault's key, base64url. */
  key: string;
  readKey: string;
}
/** What `/status` calls what is wrong. */
export type Trouble = "server" | "key" | "other";
export class Problem extends Error {
  constructor(readonly trouble: Trouble, what: string) {
    super(what);
  }
}
/** This step has asked as much as it may: the next one goes on. */
class Later extends Error {}
/** The connection was replaced or ended meanwhile. */
class Stopped extends Error {}

type Entry = [name: string, kind: number, id: string, size: number, mtime: number];
interface Item { dir: string; name: string; id: string; large: boolean; size: number; mtime: number; folder: Folder; from?: number }
interface Folder { dir: string; id: string; above?: Folder; whole: boolean; files: Item[]; folders: string[] }
interface Plan { tag: string; folders: Folder[]; todo: Item[]; found: boolean; moved: boolean }

/** Requests in one step: the free plan allows 50. */
const REQUESTS = 45;
/** Text read in one step, and files. */
const STEP_BYTES = 1_500_000;
export const STEP_FILES = 100;
/** Larger files are not taken: they would not fit in memory. */
const FILE_MAX = 8 << 20;
/** The app sends this many objects or more at once as a pack (atomd-sync's PACK_MIN). */
const PACK_MIN = 16;
/** A file or folder that fails so often is passed over. */
const TRIES = 3;
/** With files passed over, an unchanged vault is looked through again after this. */
const AGAIN = 3_600_000;
/** An answer's text, in bytes of UTF-8: what the clients take in one piece. */
const PAGE = 48_000;

const MOVED = "the vault went to another place";

const bytes = (hex: string) => Buffer.from(hex, "hex");
const hex = (b: ArrayBuffer) => Buffer.from(b).toString("hex");
const objectKey = (id: string) => `objects/${id.slice(0, 2)}/${id.slice(2)}`;
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const split = (path: string): [dir: string, name: string] => [path.slice(0, Math.max(0, path.lastIndexOf("/"))), path.slice(path.lastIndexOf("/") + 1)];
/** A folder's row: the vault itself is above all others. */
const place = (dir: string): [parent: string, name: string] => (dir ? split(dir) : ["/", ""]);
const wanted = (name: string, kind: number) => !name.startsWith(".") && (kind === 3 || /\.md$/i.test(name));
const title = (name: string) => words(name.slice(0, -3)).body;

export class Library {
  private stopped = new AbortController();
  private vault: Vault;
  private plan: Plan | null = null;
  /** Sealed folders and commits this plan has fetched. */
  private metas = new Map<string, Uint8Array>();
  private places = new Map<string, { pack: string; off: number; len: number }>();
  private listed = false;
  private list = { cursor: "", keys: new Set<string>() };
  /** Objects in no pack. */
  private loose = new Set<string>();
  /** The last packs read: a step seldom needs more. 8 MB each at most. */
  private packs = new Map<string, Uint8Array>();
  private failed = new Map<string, number>();
  /** The state all but what was passed over is of, and when. */
  private tried = { tag: "", at: 0 };
  private asked = 0;
  private count: number;
  /** Asked for before its turn. */
  private first = new Set<string>();

  constructor(private db: Tables, private link: Link, private server: { fetch: typeof fetch }) {
    this.vault = new Vault(Buffer.from(link.key, "base64url"));
    if (db.get<{ index: number }>("read")?.index !== index_version()) {
      db.empty();
      db.put("read", { index: index_version() });
    }
    this.count = db.one("SELECT count(*) n FROM files")!.n;
  }
  /** Nothing is written after this. */
  stop() {
    this.stopped.abort();
  }

  // ---- how far it is ----

  get ready(): boolean {
    return !!this.db.get<{ ready: boolean }>("read")?.ready;
  }
  get files(): number {
    return this.count;
  }
  get total(): number {
    return this.db.get<number>("total") ?? 0;
  }
  /** The vault's files are known, if not read yet. */
  get planned(): boolean {
    return !!this.plan;
  }

  // ---- the sync server ----

  private async get(url: URL | string, init: RequestInit = {}): Promise<Response> {
    if (this.asked >= REQUESTS) throw new Later();
    this.asked++;
    let r: Response;
    try {
      r = await this.server.fetch(url, { ...init, redirect: "manual", signal: AbortSignal.any([this.stopped.signal, AbortSignal.timeout(30_000)]) });
    } catch (e) {
      this.live();
      throw new Problem("server", `no answer: ${(e as Error).name}`);
    }
    this.live();
    return r;
  }
  private live() {
    if (this.stopped.signal.aborted) throw new Stopped();
  }
  /** Asks about the vault. What is said about an error never has an address in it. */
  private async api(path: string, what: string, init: { body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> {
    const r = await this.get(`${this.link.server}/v1/vaults/${this.link.vault}${path}`, {
      method: init.body ? "POST" : "GET",
      headers: { ...init.headers, authorization: `Bearer ${this.link.readKey}`, ...(init.body ? { "content-type": "application/json" } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
    if (r.ok || r.status === 304) return r;
    const s = r.status;
    throw new Problem(s === 401 ? "key" : s === 429 || s >= 500 || (s >= 300 && s < 400) ? "server" : "other", `${what}: ${s}`);
  }
  private async json(r: Response): Promise<any> {
    try {
      const v = await r.json();
      this.live();
      return v;
    } catch (e) {
      this.live();
      throw new Problem("server", `not an answer: ${(e as Error).name}`);
    }
  }
  /** Fetches the sealed `keys` one by one into `to`; those that aren't there are left out. */
  private async download(keys: string[], to: (key: string, data: Uint8Array) => void) {
    const { objects = [] } = await this.json(await this.api("/objects/download", "download", { body: { keys } }));
    const found = objects.filter((o: any) => o.result === "found");
    let problem: unknown;
    for (let i = 0; i < found.length; i += 6) {
      await Promise.all(found.slice(i, i + 6).map(async (o: any) => {
        try {
          // An address of the server's own goes after its path, any other is whole. No key goes with it.
          const r = await this.get(o.url.startsWith("/") ? this.link.server + o.url : o.url);
          if (r.status === 404) return;
          if (!r.ok) throw new Problem("server", `object: ${r.status}`);
          const data = new Uint8Array(await r.arrayBuffer().catch((e) => { throw new Problem("server", `object cut short: ${e.name}`); }));
          this.live();
          to(o.key, data);
        } catch (e) {
          if (e instanceof Problem) {
            // Tried again a few times, with what else is asked for; then passed over.
            const n = (this.failed.get(o.key) ?? 0) + 1;
            this.failed.set(o.key, n);
            if (n >= TRIES) return;
          }
          problem ??= e;
        }
      }));
    }
    if (problem) throw problem;
  }

  // ---- packs ----

  /** The packs there are, and the indexes of the new ones. */
  private async listPacks() {
    const { list } = this;
    for (;;) {
      const page = await this.json(await this.api(`/entries?prefix=packs/${list.cursor && `&cursor=${encodeURIComponent(list.cursor)}`}`, "packs"));
      for (const e of page.entries) if (e.key.endsWith(".idx")) list.keys.add(e.key.slice(6, -4));
      if (!page.nextCursor) break;
      list.cursor = page.nextCursor;
    }
    const now = list.keys, have = new Set(this.db.all("SELECT pack FROM packs").map((r) => r.pack));
    for (const pack of have) if (!now.has(pack)) this.db.all("DELETE FROM packs WHERE pack=?", pack);
    const lack = [...now].filter((pack) => !have.has(pack));
    for (let i = 0; i < lack.length; i += 20) {
      await this.download(lack.slice(i, i + 20).map((p) => `packs/${p}.idx`), (key, data) =>
        this.db.all("INSERT OR REPLACE INTO packs VALUES (?,?)", key.slice(6, -4), data));
    }
    this.listed = true;
  }
  /** Finds which packs hold `ids`; those in none are returned. One index in memory at a time. */
  private find(ids: string[]): string[] {
    let left = ids.filter((id) => !this.places.has(id));
    for (const { pack } of left.length ? this.db.all("SELECT pack FROM packs") : []) {
      const { idx } = this.db.one("SELECT idx FROM packs WHERE pack=?", pack)!;
      let at: Uint32Array;
      try {
        at = this.vault.in_pack(pack, new Uint8Array(idx), left.join(""));
      } catch {
        continue; // Damaged: its objects may be elsewhere too.
      }
      for (let i = 0; i < at.length; i += 3) this.places.set(left[at[i]], { pack, off: at[i + 1], len: at[i + 2] });
      if (at.length) left = left.filter((id) => !this.places.has(id));
      if (!left.length) break;
    }
    return left;
  }
  private async pack(id: string): Promise<Uint8Array | null> {
    const have = this.packs.get(id);
    if (have) return have;
    if (this.packs.size > 1) this.packs.delete(this.packs.keys().next().value!);
    await this.download([`packs/${id}`], (_, data) => this.packs.set(id, data));
    return this.packs.get(id) ?? null;
  }
  /** Where `ids` are, looking at the server's list of packs once a plan. */
  private async locate(ids: string[]): Promise<string[]> {
    const alone = ids.filter((id) => this.loose.has(id));
    let left = this.find(ids.filter((id) => !this.loose.has(id)));
    if (left.length && !this.listed) {
      await this.listPacks();
      left = this.find(left);
    }
    for (const id of left) this.loose.add(id);
    return [...alone, ...left];
  }

  /** The sealed objects `ids` into `to`, which may have some already; the missing are left out. */
  private async objects(ids: string[], to: Map<string, Uint8Array>) {
    const alone = async (ids: string[]) => {
      for (let i = 0; i < ids.length; i += 40)
        await this.download(ids.slice(i, i + 40).map(objectKey), (key, data) => to.set(key.slice(8).replace("/", ""), data));
    };
    const lack = () => [...new Set(ids)].filter((id) => !to.has(id));
    // A few new ones were sent one by one.
    const few = lack().filter((id) => !this.places.has(id));
    const tried = few.length < PACK_MIN || few.every((id) => this.loose.has(id));
    if (tried && few.length) await alone(few);
    if (!lack().length) return;
    const left = await this.locate(lack());
    const packs = new Set(lack().flatMap((id) => this.places.get(id)?.pack ?? []));
    for (const id of packs) {
      const whole = await this.pack(id);
      for (const o of lack()) {
        const p = this.places.get(o);
        if (p?.pack !== id) continue;
        if (whole) to.set(o, whole.slice(p.off, p.off + p.len));
        else this.places.delete(o);
      }
    }
    if (!tried && left.length) await alone(left);
  }
  /** Folders and commits, opened; null for what is missing or damaged. */
  private async open(ids: string[]): Promise<Map<string, any>> {
    await this.objects(ids, this.metas);
    return new Map(ids.map((id) => {
      try {
        return [id, JSON.parse(this.vault.meta(id, this.metas.get(id)!))];
      } catch {
        return [id, null];
      }
    }));
  }

  // ---- what changed ----

  /** The heads' commits, the newest first; those of devices removed last. */
  private async commits(state: any): Promise<string[]> {
    const gone = new Set((state.removed ?? []).filter((r: any) => this.vault.removed(r.syncDeviceId, Buffer.from(r.record, "base64"))).map((r: any) => r.syncDeviceId));
    const heads: { id: string; gone: boolean }[] = [];
    for (const h of state.heads) {
      try {
        heads.push({ id: this.vault.head(h.syncDeviceId, Buffer.from(h.head, "base64")), gone: gone.has(h.syncDeviceId) });
      } catch {
        // Not the vault's: passed over.
      }
    }
    if (!heads.length && state.heads.length) throw new Problem("other", "no head opens");
    const opened = await this.open(heads.map((h) => h.id));
    return heads
      .flatMap((h) => { const c = opened.get(h.id); return c?.root ? [{ ...h, ...c }] : []; })
      .sort((a, b) => Number(a.gone) - Number(b.gone) || b.generation - a.generation || b.time - a.time)
      .map((c) => c.root);
  }

  private known(dir: string): string {
    const oid = this.db.one("SELECT oid FROM dirs WHERE parent=? AND name=?", ...place(dir))?.oid;
    return oid ? hex(oid) : "";
  }

  /** The folders that changed, from the vault itself down. Null when it doesn't open. */
  private async walk(root: string): Promise<Folder[] | null> {
    const out: Folder[] = [];
    const folder = (dir: string, id: string, above?: Folder): Folder => ({ dir, id, above, whole: true, files: [], folders: [] });
    for (let level = [folder("", root)]; level.length; ) {
      const changed = level.filter((f) => this.known(f.dir) !== f.id);
      const opened = await this.open(changed.map((f) => f.id));
      level = [];
      for (const f of changed) {
        const entries = opened.get(f.id) as Entry[] | null;
        if (!Array.isArray(entries)) {
          if (!f.dir) return null;
          // What was read of it before stays.
          f.above!.whole = false;
          continue;
        }
        out.push(f);
        for (const [name, kind, id, size, mtime] of entries) {
          if (!wanted(name, kind)) continue;
          if (kind === 3) {
            f.folders.push(name);
            level.push(folder(join(f.dir, name), id, f));
          } else if (size <= FILE_MAX) f.files.push({ dir: f.dir, name, id, large: kind === 2, size, mtime, folder: f });
        }
      }
    }
    return out;
  }

  /** What there is to do, or null when nothing changed. */
  private async look(): Promise<Plan | null> {
    const last = this.db.get<{ tag?: string; ready?: boolean }>("read");
    const again = this.tried.tag && Date.now() - this.tried.at < AGAIN ? this.tried.tag : last?.tag;
    const r = await this.api("/state", "state", { headers: again && last?.ready ? { "if-none-match": again } : {} });
    if (r.status === 304) return null;
    const state = await this.json(r);
    if (!Array.isArray(state.heads)) throw new Problem("server", "not a state");
    const tag = r.headers.get("etag") ?? "", moved = !!state.moved;
    if (!state.heads.length) return this.apply({ tag, folders: [], todo: [], found: true, moved }, true);
    const roots = await this.commits(state);
    // The newest that opens: another one's folders may not be all there yet.
    for (const root of new Set(roots)) {
      const folders = await this.walk(root);
      if (folders) return this.apply({ tag, folders, todo: [], found: false, moved });
    }
    throw new Problem("other", "no head's files open");
  }

  /** Writes down what needs no reading (gone, moved, only touched) and lists what does. */
  private apply(plan: Plan, none = false): Plan {
    this.db.tx(() => {
      const gone = new Map<string, number[]>();
      const leave = (r: any) => { const id = hex(r.oid); gone.set(id, [...(gone.get(id) ?? []), r.id]); };
      const under = (dir: string) => {
        for (const r of this.db.all("SELECT id, oid FROM files WHERE dir=? OR (dir>? AND dir<?)", dir, `${dir}/`, `${dir}0`)) leave(r);
        this.db.all("DELETE FROM dirs WHERE parent=? AND name=?", ...place(dir));
        this.db.all("DELETE FROM dirs WHERE parent=? OR (parent>? AND parent<?)", dir, `${dir}/`, `${dir}0`);
      };
      if (none) for (const r of this.db.all("SELECT id FROM files")) this.drop(r.id);
      if (none) this.db.all("DELETE FROM dirs");
      for (const f of plan.folders) {
        this.db.all("INSERT OR REPLACE INTO dirs VALUES (?,?,NULL)", ...place(f.dir));
        const there = new Set(f.folders);
        for (const { name } of this.db.all("SELECT name FROM dirs WHERE parent=?", f.dir)) if (!there.has(name)) under(join(f.dir, name));
        const have = new Map(this.db.all("SELECT id, name, oid, mtime FROM files WHERE dir=?", f.dir).map((r) => [r.name as string, r]));
        for (const item of f.files) {
          const old = have.get(item.name);
          have.delete(item.name);
          if (!old || hex(old.oid) !== item.id) plan.todo.push(item);
          else if (old.mtime !== item.mtime) this.db.all("UPDATE files SET mtime=? WHERE id=?", item.mtime, old.id);
        }
        for (const old of have.values()) leave(old);
      }
      // Moved, not gone: what was read of it stays.
      plan.todo = plan.todo.filter((item) => {
        const from = gone.get(item.id)?.pop();
        if (from === undefined) return true;
        const { name } = this.db.one("SELECT name FROM files WHERE id=?", from)!;
        const old = this.db.one("SELECT id FROM files WHERE dir=? AND name=?", item.dir, item.name);
        if (name !== item.name) { item.from = from; return true; }
        if (old) this.drop(old.id);
        this.db.all("UPDATE files SET dir=?, mtime=? WHERE id=?", item.dir, item.mtime, from);
        return false;
      });
      for (const ids of gone.values()) for (const id of ids) this.drop(id);
      const fresh = plan.todo.filter((t) => !t.from && !this.db.one("SELECT 1 FROM files WHERE dir=? AND name=?", t.dir, t.name)).length;
      const total = this.count + fresh;
      if (total !== this.total || !this.db.get("read")) this.db.put("total", total);
    });
    return plan;
  }
  private drop(id: number) {
    this.db.all("DELETE FROM words WHERE rowid=?", id);
    this.db.all("DELETE FROM parts WHERE file=?", id);
    this.db.all("DELETE FROM files WHERE id=?", id);
    this.count--;
  }

  // ---- reading ----

  /** One step; whether there is more to do. `many` files at most. */
  async step(many: number): Promise<boolean> {
    this.asked = 0;
    try {
      this.plan ??= await this.look();
      if (!this.plan) {
        this.reset();
        if (this.db.get<{ moved?: boolean }>("read")?.moved) throw new Problem("other", MOVED);
        return false;
      }
      const plan = this.plan;
      if (!plan.found) {
        const ids = plan.todo.filter((t) => !t.from && !t.large).map((t) => t.id);
        // By pack, so that each is downloaded once; what is alone and the large ones last.
        if (ids.length >= PACK_MIN) await this.locate(ids);
        const order = (t: Item) => { const p = this.places.get(t.id); return p ? p.pack + String(p.off).padStart(9, "0") : t.large ? "~" : "g"; };
        const by = new Map(plan.todo.map((t) => [t, order(t)]));
        plan.todo.sort((a, b) => (by.get(a)! < by.get(b)! ? -1 : by.get(a)! > by.get(b)! ? 1 : 0));
        plan.found = true;
      }
      if (plan.todo.length) await this.read(plan, many);
      if (plan.todo.length) return true;
      this.finish(plan);
      if (plan.moved) throw new Problem("other", MOVED);
      return false;
    } catch (e) {
      if (e instanceof Later) return true;
      throw e;
    }
  }

  private async read(plan: Plan, many: number) {
    if (this.first.size) {
      const now = plan.todo.filter((t) => this.first.has(join(t.dir, t.name)));
      if (now.length) plan.todo = [...now, ...plan.todo.filter((t) => !now.includes(t))];
      this.first.clear();
    }
    const batch: Item[] = [];
    let size = 0, alone = 0;
    for (const t of plan.todo) {
      const pack = this.places.get(t.id)?.pack;
      const other = batch.length && (t.large || batch[0].large || (pack && batch.some((b) => { const p = this.places.get(b.id)?.pack; return p && p !== pack; })));
      if (batch.length && (other || size + t.size > STEP_BYTES || batch.length >= many || (!pack && alone >= 30))) break;
      batch.push(t);
      size += t.size;
      if (!pack) alone++;
    }
    const got = new Map<string, Uint8Array>();
    await this.objects(batch.filter((t) => !t.from).map((t) => t.id), got);
    const opened: { item: Item; words: ReturnType<typeof words>; parts: [string, Uint8Array][] }[] = [];
    for (const item of batch) {
      try {
        const parts = item.from ? this.parts(item.from) : item.large ? await this.chunks(item, got) : [[item.id, got.get(item.id)!] as [string, Uint8Array]];
        const content = this.content(parts);
        opened.push({ item, words: content.words(), parts });
        content.free();
      } catch (e) {
        if (e instanceof Problem || e instanceof Later || e instanceof Stopped) throw e;
        // Missing or damaged: passed over, and its folder is looked into again.
        item.folder.whole = false;
      }
    }
    this.live();
    this.db.tx(() => {
      for (const { item, words: w, parts } of opened) {
        const old = this.db.one("SELECT id FROM files WHERE dir=? AND name=?", item.dir, item.name);
        if (old) this.drop(old.id);
        if (item.from && item.from !== old?.id) this.drop(item.from);
        const one = parts.length === 1 && parts[0][0] === item.id;
        const { id } = this.db.one("INSERT INTO files(dir,name,oid,size,mtime,sealed) VALUES (?,?,?,?,?,?) RETURNING id",
          item.dir, item.name, bytes(item.id), item.size, item.mtime, one ? parts[0][1] : null)!;
        if (!one) parts.forEach(([oid, data], n) => this.db.all("INSERT INTO parts VALUES (?,?,?,?)", id, n, bytes(oid), data));
        this.db.all("INSERT INTO words(rowid,title,body,tails) VALUES (?,?,?,?)", id, title(item.name), w.body, w.tails);
        w.free();
        this.count++;
      }
    });
    const done = new Set(batch);
    plan.todo = plan.todo.filter((t) => !done.has(t));
  }
  private async chunks(item: Item, got: Map<string, Uint8Array>): Promise<[string, Uint8Array][]> {
    const ids: string[] = JSON.parse(this.vault.meta(item.id, got.get(item.id)!));
    await this.objects(ids, got);
    return ids.map((id) => [id, got.get(id)!]);
  }
  /** Throws when a part is missing or damaged. */
  private content(parts: [string, Uint8Array][]): Content {
    const c = new Content();
    try {
      for (const [id, data] of parts) c.add(this.vault, id, data);
      return c;
    } catch (e) {
      c.free();
      throw e;
    }
  }
  /** A file's sealed parts, as they are kept. */
  private parts(file: number): [string, Uint8Array][] {
    const { oid, sealed } = this.db.one("SELECT oid, sealed FROM files WHERE id=?", file)!;
    if (sealed) return [[hex(oid), new Uint8Array(sealed)]];
    return this.db.all("SELECT oid, sealed FROM parts WHERE file=? ORDER BY n", file).map((r) => [hex(r.oid), new Uint8Array(r.sealed)]);
  }

  /** All is read: the folders are known now, but for those with something passed over. */
  private finish(plan: Plan) {
    let whole = true;
    this.db.tx(() => {
      for (const f of plan.folders.toReversed()) {
        if (f.whole) this.db.all("UPDATE dirs SET oid=? WHERE parent=? AND name=?", bytes(f.id), ...place(f.dir));
        else if (f.above) f.above.whole = false;
        whole &&= f.whole;
      }
      this.db.put("read", { index: index_version(), ready: true, tag: whole ? plan.tag : undefined, moved: plan.moved || undefined });
    });
    this.tried = whole ? { tag: "", at: 0 } : { tag: plan.tag, at: Date.now() };
    if (!whole) console.log("some files are missing or damaged on the sync server: passed over");
    this.reset();
  }
  private reset() {
    this.plan = null;
    this.metas.clear();
    this.places.clear();
    this.packs.clear();
    this.failed.clear();
    this.first.clear();
    this.loose.clear();
    this.listed = false;
    this.list = { cursor: "", keys: new Set() };
  }
  /** After an error the server is asked anew; what was fetched is kept. */
  retry() {
    this.listed = false;
    this.list = { cursor: "", keys: new Set() };
    if (this.plan && !this.plan.found) this.plan = null;
  }

  // ---- what the tools ask ----

  private waiting(path: string): Item | undefined {
    const [dir, name] = split(path);
    return this.plan?.todo.find((t) => t.name === name && t.dir === dir);
  }
  /** `path` is known but not read yet, or has a newer content: it is next. */
  hurry(path: string): boolean {
    if (!this.waiting(path)) return false;
    this.first.add(path);
    return true;
  }

  /** The best first; what is named as asked before all others, the newest among equals. */
  search(text: string, limit: number) {
    const fts = fts_query(text);
    if (!fts) return { hits: [], more: false };
    const rows = this.db.all(
      `SELECT f.id FROM words JOIN files f ON f.id=words.rowid WHERE words MATCH ?
       ORDER BY f.name=? COLLATE NOCASE DESC, bm25(words,3,1,0), f.mtime DESC, f.dir, f.name LIMIT ?`, fts, `${text.trim()}.md`, limit + 1);
    const hits = rows.slice(0, limit).map(({ id }) => {
      const f = this.db.one("SELECT dir, name, mtime FROM files WHERE id=?", id)!;
      let snippet = "";
      try {
        const c = this.content(this.parts(id));
        snippet = c.snippet(text);
        c.free();
      } catch {
        // It is found all the same.
      }
      return { path: join(f.dir, f.name), modified: new Date(f.mtime).toISOString(), snippet: snippet || undefined };
    });
    return { hits, more: rows.length > limit };
  }

  /** A part of a file from byte `from`; null when there is no such file. */
  page(path: string, from: number): { text: string; next?: number } | null {
    const row = this.db.one("SELECT id FROM files WHERE dir=? AND name=?", ...split(path));
    if (!row) return null;
    const c = this.content(this.parts(row.id));
    const text = c.page(from, PAGE), next = from + Buffer.byteLength(text);
    const more = c.page(next, 4) !== "";
    c.free();
    return { text, next: more ? next : undefined };
  }

  /** The files in `folder` and the folders in it, those not read yet too, by folder and name. */
  files_in(folder: string, after: string, limit: number) {
    const order = (a: [string, string], b: [string, string]) => Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])) || Buffer.compare(Buffer.from(a[1]), Buffer.from(b[1]));
    const [dir, name] = after ? split(after) : ["", ""], n = limit + 1;
    const rows = folder
      ? [
          ...this.db.all("SELECT dir, name, size, mtime FROM files WHERE dir=? AND (dir,name)>(?,?) ORDER BY dir, name LIMIT ?", folder, dir, name, n),
          ...this.db.all("SELECT dir, name, size, mtime FROM files WHERE dir>? AND dir<? AND (dir,name)>(?,?) ORDER BY dir, name LIMIT ?", `${folder}/`, `${folder}0`, dir, name, n),
        ]
      : this.db.all("SELECT dir, name, size, mtime FROM files WHERE (dir,name)>(?,?) ORDER BY dir, name LIMIT ?", dir, name, n);
    const all = new Map(rows.map((r) => [join(r.dir, r.name), r as { dir: string; name: string; size: number; mtime: number }]));
    for (const t of this.plan?.todo ?? []) {
      if (folder && t.dir !== folder && !t.dir.startsWith(`${folder}/`)) continue;
      if (order([t.dir, t.name], [dir, name]) > 0) all.set(join(t.dir, t.name), t);
    }
    const files = [...all.values()].sort((a, b) => order([a.dir, a.name], [b.dir, b.name]));
    return {
      files: files.slice(0, limit).map((f) => ({ path: join(f.dir, f.name), bytes: f.size, modified: new Date(f.mtime).toISOString() })),
      more: files.length > limit,
    };
  }
}
