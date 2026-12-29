// The one Durable Object: the connection with atomd (docs/ai-connect.md),
// who may ask, and when to read. Everything is in its own database, so ending
// a connection leaves nothing anywhere.
import { DurableObject } from "cloudflare:workers";
import { version } from "../package.json";
import { Library, Problem, STEP_FILES, type Link, type Trouble } from "./library";
import { oauth, type Sign } from "./oauth";
import * as pages from "./pages";
import { Tables } from "./tables";
import { type Ask, mcp } from "./tools";
import { Code } from "./wasm";

export interface Env {
  READER: DurableObjectNamespace<Reader>;
  /** What the user pasted when deploying: the one secret. */
  ATOMD_CODE?: string;
  /**
   * On a server of the user's own (docker/): the way to the sync server, which
   * may be at home beside it. What anybody can have fetched, as signing in
   * does, goes to the internet only.
   */
  SYNC?: Fetcher;
}

/** Kept sealed. Of the token there is only its SHA-256. */
interface Saved extends Link {
  origin: string;
  name: string;
  token: string;
}

const MINUTE = 60_000, HOUR = 60 * MINUTE;
export const TIMES = {
  /** After an error it tries again by itself, waiting longer each time. */
  waits: [5_000, 15_000, MINUTE, 5 * MINUTE, 15 * MINUTE, HOUR],
  /** When nobody asks, it looks for changes so often. */
  quiet: 6 * HOUR,
  /** When somebody asks: at most this often. */
  fresh: 30_000,
};
/** Wrong tokens from one address in ten minutes. */
const TRIES = 10;
/** So often may one address ask to sign in, in the same ten minutes. */
const ASKS = 60;
/** The saved connection's own words for the seal. */
const AT_REST = "atomd ai v1 at rest";

const json = (v: unknown, status = 200) => Response.json(v, { status, headers: { "cache-control": "no-store" } });
const empty = (status: number) => new Response(null, { status, headers: { "cache-control": "no-store" } });
const utf8 = new TextEncoder();
const digest = async (s: string) => Buffer.from(await crypto.subtle.digest("SHA-256", utf8.encode(s)));

/** A setup's plaintext, checked; null when something in it isn't as agreed. */
function setupOf(v: any): { link: Link; name: string; token: string } | null {
  const text = (s: unknown): s is string => typeof s === "string";
  if (![v.server, v.vault, v.name, v.key, v.readKey, v.token].every(text)) return null;
  if (!/^https?:\/\/[^\s?#@]+$/.test(v.server) || !URL.canParse(v.server)) return null;
  if (!/^[0-9a-f-]{36}$/i.test(v.vault) || !/^atr_[0-9a-f]{64}$/.test(v.readKey) || !/^atm_[0-9a-f]{64}$/.test(v.token)) return null;
  if (!/^[\w-]{43}$/.test(v.key) || Buffer.from(v.key, "base64url").length !== 32) return null;
  return { link: { server: v.server.replace(/\/+$/, ""), vault: v.vault, key: v.key, readKey: v.readKey }, name: v.name.slice(0, 200), token: v.token };
}

export class Reader extends DurableObject<Env> {
  protected db = new Tables(this.ctx.storage);
  private code = Code.parse(this.env.ATOMD_CODE ?? "") ?? null;
  private saved: Saved | null = this.restore();
  private library: Library | null = this.saved && this.open(this.saved);
  private sign: Sign | null = null;

  // Reading: an alarm is on its way or at work, until `done`.
  private running = false;
  private done = Promise.withResolvers<void>();
  /** When the server was last asked for changes. */
  private last = 0;
  private fails = 0;

  private restore(): Saved | null {
    const sealed = this.db.get<string>("link");
    // Sealed with another code: deployed anew, and to be connected anew.
    const plain = sealed && this.code?.open("at rest", AT_REST, Buffer.from(sealed, "base64url"));
    return plain ? JSON.parse(new TextDecoder().decode(plain)) : null;
  }

  private open(link: Link) {
    const { SYNC } = this.env;
    return new Library(this.db, link, { fetch: (at: any, init?: any) => (SYNC ? SYNC.fetch(at, init) : fetch(at, init)) as Promise<any> });
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url), { pathname, origin } = url;
    if (pathname === "/") return this.front(req, url);
    if (pathname === "/setup" || pathname === "/forget") {
      return req.method === "POST" ? this.told(req, pathname.slice(1) as "setup" | "forget", origin) : empty(405);
    }
    const { saved } = this;
    if (!saved) {
      // Ended by the sync server: atomd may still ask how it is. Nobody can be told apart any more, and nothing else is said.
      if (pathname === "/status" && this.db.get("ended") && /^Bearer +atm_[0-9a-f]{64}$/i.test(req.headers.get("authorization") ?? "")) {
        return json({ version, ready: false, files: 0, total: 0, error: "key" });
      }
      return empty(pathname === "/mcp" || pathname === "/status" ? 401 : 404);
    }
    // One address only: the one that atomd was told.
    if (origin !== saved.origin) return empty(404);
    if (pathname === "/status") {
      const refused = await this.refused(req, true);
      return refused ?? json(await this.status());
    }
    if (pathname === "/mcp") {
      const bearer = req.headers.get("authorization") ?? "";
      if (/^Bearer +atm_/i.test(bearer)) {
        const refused = await this.refused(req, true);
        if (!refused) return mcp(req, this.ask, saved.name, version);
        if (refused.status === 429) return refused;
      }
    }
    // Signing in needs https. At home, without it, there is the token.
    if (url.protocol === "http:" && !own(url.hostname)) return this.refused(req, false).then((r) => (pathname === "/mcp" ? r! : empty(404)));
    this.sign ??= oauth({
      origin: saved.origin,
      storage: this.db,
      check: (req, token) => this.check(req, token),
      serve: (req) => mcp(req, this.ask, saved.name, version),
    });
    if ((pathname === "/authorize" && req.method === "GET") || pathname === "/register") {
      if (this.crowded(req)) return pathname === "/register" ? empty(429) : pages.problem(req, "wait", 429);
    }
    return this.sign.fetch(req, this.ctx);
  }

  private front(req: Request, url: URL): Response {
    if (req.method !== "GET" && req.method !== "HEAD") return empty(405);
    if (url.protocol === "http:" && !own(url.hostname)) {
      if (!this.env.SYNC) return Response.redirect(`https://${url.host}/`, 301);
      // Perhaps it was https as far as the proxy before us, which didn't say so.
      if (!home(url.hostname)) return pages.plain(req);
    }
    return pages.front(req, !this.code ? "code" : this.saved ? "connected" : "connect", url.origin);
  }

  // ---- what atomd says ----

  private async told(req: Request, what: "setup" | "forget", origin: string): Promise<Response> {
    const { code } = this;
    if (!code) return empty(503);
    const body: any = await req.json().catch(() => null);
    if (body?.v !== 1 || typeof body.sealed !== "string") return empty(400);
    const plain = code.open("to server", `atomd ai v1 ${what} ${origin}`, Buffer.from(body.sealed, "base64url"));
    if (!plain) return empty(403);
    let v: any;
    try {
      v = JSON.parse(new TextDecoder().decode(plain)) ?? {};
    } catch {
      return empty(400);
    }
    const setup = what === "setup" ? setupOf(v) : null;
    if (!Number.isSafeInteger(v.at) || v.at <= 0 || (what === "setup" && !setup)) return empty(400);
    const token = setup && (await digest(setup.token)).toString("hex");
    // Said before, or after something newer: from here on nothing is awaited until all is written.
    if (v.at <= (this.db.get<number>("at") ?? 0)) return empty(409);
    if (setup) await this.attach({ ...setup.link, name: setup.name, origin, token: token! }, v.at);
    else await this.forget(v.at);
    const answer = code.seal("to app", `atomd ai v1 ${what} done ${origin}`, utf8.encode(JSON.stringify({ ok: true, version })));
    return json({ v: 1, sealed: Buffer.from(answer).toString("base64url") });
  }

  private async attach(now: Saved, at: number) {
    const was = this.saved, same = was && was.server === now.server && was.vault === now.vault && was.key === now.key;
    this.library?.stop();
    const write = () => {
      this.db.put("at", at);
      this.db.put("link", Buffer.from(this.code!.seal("at rest", AT_REST, utf8.encode(JSON.stringify(now)))).toString("base64url"));
    };
    let gone: Promise<void> | undefined;
    if (!same) gone = this.db.wipe(write);
    else {
      this.db.tx(() => {
        // Whoever signed in did so with the token before.
        if (was.token !== now.token || was.origin !== now.origin) this.db.all("DELETE FROM oauth");
        this.db.put("trouble", null);
        write();
      });
    }
    this.saved = now;
    this.sign = null;
    this.library = this.open(now);
    this.fails = this.last = 0;
    this.running = false;
    await gone;
    await this.look();
  }

  /** Nothing of the connection is left, but for when the last message was sent: none can be sent again. */
  private async forget(at: number, ended = false) {
    this.library?.stop();
    this.library = this.saved = this.sign = null;
    this.running = false;
    this.done.resolve();
    await this.db.wipe(() => {
      this.db.put("at", at);
      if (ended) this.db.put("ended", true);
    });
  }

  // ---- who asks ----

  /** Whether `token` is the one; "wait" after too many wrong ones from the same address. */
  private async check(req: Request, token: string): Promise<"yes" | "no" | "wait"> {
    const given = await digest(token);
    if (!this.saved) return "no";
    const ip = address(req.headers.get("cf-connecting-ip") ?? ""), now = Date.now();
    const row = this.db.one("SELECT since, n FROM tries WHERE ip=? AND since>?", ip, now - 10 * MINUTE);
    if (row && row.n >= TRIES) return "wait";
    if (crypto.subtle.timingSafeEqual(given, Buffer.from(this.saved.token, "hex"))) return "yes";
    this.db.all("DELETE FROM tries WHERE since<=?", now - 10 * MINUTE);
    this.db.all("INSERT INTO tries VALUES (?,?,1) ON CONFLICT(ip) DO UPDATE SET n=n+1", ip, now);
    return "no";
  }
  /** Whether the same address asks to sign in too often: anybody may, and each time is written down. */
  private crowded(req: Request): boolean {
    const ip = `sign-in ${address(req.headers.get("cf-connecting-ip") ?? "")}`, now = Date.now();
    this.db.all("DELETE FROM tries WHERE since<=?", now - 10 * MINUTE);
    if ((this.db.one("SELECT n FROM tries WHERE ip=?", ip)?.n ?? 0) >= ASKS) return true;
    this.db.all("INSERT INTO tries VALUES (?,?,1) ON CONFLICT(ip) DO UPDATE SET n=n+1", ip, now);
    return false;
  }
  private async refused(req: Request, bearer: boolean): Promise<Response | null> {
    const token = /^Bearer +(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    const said = token && bearer ? await this.check(req, token) : "no";
    if (said === "yes") return null;
    return new Response(null, {
      status: said === "wait" ? 429 : 401,
      headers: { "cache-control": "no-store", ...(said === "wait" ? { "retry-after": "600" } : { "www-authenticate": "Bearer" }) },
    });
  }

  // ---- reading ----

  private get trouble() {
    return this.db.get<Trouble>("trouble");
  }
  private async status() {
    const l = this.library!;
    // Whoever waits for it to work again asks here.
    await this.look();
    return { version, ready: l.ready, files: l.files, total: l.total, error: this.trouble ?? null };
  }

  /** Looks for changes, unless it is at it or just did. */
  private async look() {
    if (this.running || Date.now() - this.last < TIMES.fresh) return;
    this.running = true;
    this.done = Promise.withResolvers();
    try {
      await this.ctx.storage.setAlarm(Date.now());
    } catch (e) {
      // The free plan's writes for today are used up: what is here can be read all the same.
      console.log("no alarm:", (e as Error).message);
      this.idle();
    }
  }
  private idle() {
    this.running = false;
    this.last = Date.now();
    this.done.resolve();
  }

  async alarm(info?: { retryCount: number; isRetry: boolean }) {
    const library = this.library;
    if (!library) return;
    if (!this.running) {
      this.running = true;
      this.done = Promise.withResolvers();
    }
    let next: number;
    try {
      // The step before was cut off by Cloudflare: this one is smaller, and so are those after it.
      const usual = this.db.get<number>("step") ?? STEP_FILES, many = Math.max(1, usual >> (2 * (info?.retryCount ?? 0)));
      const more = await library.step(many);
      if (library !== this.library) return;
      if (many < usual) this.db.put("step", many);
      if (this.trouble) this.db.put("trouble", null);
      this.fails = 0;
      if (more) return await this.ctx.storage.setAlarm(Date.now());
      next = TIMES.quiet;
    } catch (e) {
      if (library !== this.library) return;
      const kind = e instanceof Problem ? e.trouble : "other";
      console.log("reading:", kind, String((e as Error)?.message ?? e).slice(0, 200));
      // The sync server doesn't know the read key any more: atomd ended the connection, and could not say so here.
      if (kind === "key") return this.forget(this.db.get<number>("at")!, true);
      library.retry();
      next = TIMES.waits[Math.min(this.fails++, TIMES.waits.length - 1)];
      try {
        if (this.trouble !== kind) this.db.put("trouble", kind);
      } catch {
        // Nothing can be written now.
      }
    }
    this.idle();
    try {
      await this.ctx.storage.setAlarm(Date.now() + next);
    } catch {
      // The next one who asks starts it again.
    }
  }

  /** What the tools ask, once it is as fresh as can be had soon. */
  private ask: Ask = async (path, f) => {
    const library = this.library!;
    const until = (ms: number, ok: () => boolean) => {
      const end = Date.now() + ms;
      return (async () => { while (!ok() && Date.now() < end) await scheduler.wait(40); })();
    };
    await this.look();
    // An answer waits a little for the newest; while the vault is first read, for the list of its files only.
    if (library.ready) await Promise.race([this.running ? this.done.promise : null, scheduler.wait(3000)]);
    else await until(5000, () => library.planned || !this.running);
    if (path !== undefined && library.hurry(path)) await until(10_000, () => !library.hurry(path) || !this.running);
    if (library !== this.library) return { gone: true };
    const note = !library.ready
      ? `The vault is still being read: ${library.files} of ${library.total || "?"} files so far. What isn't found may just not be read yet.`
      : this.trouble ? "The sync server can't be read right now: newer changes may be missing."
      : this.running ? "Newer changes are still being read." : undefined;
    return { value: f(library), note };
  };
}

/** This computer. */
const own = (host: string) => host === "localhost" || host === "127.0.0.1";
/** A network the user's own devices share, where atomd takes plain http (crates/atomd-sync-remote, server/address.rs). */
function home(host: string): boolean {
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (v4) {
    const a = Number(v4[1]), b = Number(v4[2]);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b < 128);
  }
  return !/[.:]/.test(host) || /\.(localhost|local|lan|home\.arpa|internal|ts\.net)$/.test(host);
}

/** Where a request is from: an IPv6 network counts as one. */
function address(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.split("::"), left = head ? head.split(":") : [];
  const all = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - (tail ? tail.split(":").length : 0))).fill("0"), ...(tail ? tail.split(":") : [])];
  return all.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":");
}
