// Signing in (OAuth), from Claude's and ChatGPT's websites, Claude Code, Cursor
// and whatever else can: the user types the access token on our page once, and
// who asked gets a token of its own. Anybody may ask; the page says who gets it.
import OAuthProvider, { AuthorizationError, CimdFetchError, type ConsentDescription, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import * as pages from "./pages";
import type { Tables } from "./tables";

interface Options {
  /** The address atomd was told: the issuer, and the resource with /mcp. Never taken from a request. */
  origin: string;
  storage: Tables;
  check: (req: Request, token: string) => Promise<"yes" | "no" | "wait">;
  /** Answers MCP, once it is known who asks. */
  serve: (req: Request) => Promise<Response>;
}
export interface Sign {
  fetch(req: Request, ctx: DurableObjectState): Promise<Response>;
}

/** The websites whose own name the page shows. Any other goes by its address, which it can't make up. */
const SITES = ["claude.ai", "claude.com", "chatgpt.com", "openai.com"];
/** Who isn't used for this long signs in again. */
const IDLE = 180 * 24 * 3600;
/** So many may have introduced themselves; past it, those nobody let in are forgotten. */
const CLIENTS = 100;

/** What the provider keeps, in the Durable Object: it goes with everything else, at once. */
function store(db: Tables): KVNamespace {
  const now = () => Math.floor(Date.now() / 1000);
  return {
    async get(k: string, how?: { type?: string } | string) {
      const row = db.one("SELECT v FROM oauth WHERE k=? AND (until IS NULL OR until>?)", k, now());
      if (!row) return null;
      return (typeof how === "string" ? how : how?.type) === "json" ? JSON.parse(row.v) : row.v;
    },
    async put(k: string, v: string, o: { expiration?: number; expirationTtl?: number } = {}) {
      db.all("DELETE FROM oauth WHERE until<=?", now());
      db.all("INSERT OR REPLACE INTO oauth VALUES (?,?,?)", k, v, o.expiration ?? (o.expirationTtl ? now() + o.expirationTtl : null));
    },
    async delete(k: string) {
      db.all("DELETE FROM oauth WHERE k=?", k);
    },
    async list({ prefix = "" }: { prefix?: string } = {}) {
      const rows = db.all("SELECT k, until FROM oauth WHERE substr(k,1,length(?))=? AND (until IS NULL OR until>?) ORDER BY k", prefix, prefix, now());
      return { keys: rows.map((r) => ({ name: r.k, expiration: r.until ?? undefined })), list_complete: true, cacheStatus: null };
    },
  } as unknown as KVNamespace;
}

export function oauth({ origin, storage, check, serve }: Options): Sign {
  /** Who gets the answer: a website known by name, an app on the user's own device, or another website. */
  function asker(c: ConsentDescription): pages.Asker {
    if (new URL(c.redirectUri).protocol !== "https:") return { kind: "app", name: c.clientName };
    const known = SITES.includes(c.redirectHost) && c.clientDomain !== undefined && SITES.includes(c.clientDomain);
    return known ? { kind: "known", name: c.clientName, site: c.redirectHost } : { kind: "site", name: c.redirectHost };
  }

  async function authorize(req: Request, oauth: OAuthHelpers): Promise<Response> {
    try {
      let wrong = false;
      if (req.method === "POST") {
        const form = await req.formData(), handle = String(form.get("handle"));
        if (form.get("decision") !== "approve") {
          return new Response(null, { status: 302, headers: (await oauth.denyConsent(req, handle)).headers });
        }
        const said = await check(req, String(form.get("token")).trim());
        if (said === "wait") return pages.problem(req, "wait", 429);
        if (said === "yes") {
          const ok = await oauth.approveConsent(req, handle, { scope: ["read"] });
          const { redirectTo } = await oauth.completeAuthorization({ request: ok.request, userId: "owner", metadata: {}, scope: ["read"], props: {} });
          ok.headers.set("location", redirectTo);
          return new Response(null, { status: 302, headers: ok.headers });
        }
        // The same page again, for another try: what is asked for is in its address.
        wrong = true;
      }
      const request = await oauth.parseAuthRequest(new Request(req.url, { headers: req.headers }));
      const client = await oauth.describeConsent(request), consent = await oauth.beginConsent(request);
      return pages.signIn(req, { who: asker(client), handle: consent.handle, wrong }, consent.headers);
    } catch (e) {
      if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
      if (e instanceof AuthorizationError || e instanceof CimdFetchError) {
        console.log("sign-in:", e.name, e.message.slice(0, 200));
        return pages.problem(req, "expired", 400);
      }
      throw e;
    }
  }

  const provider = new OAuthProvider<any>({
    apiRoute: "/mcp",
    apiHandler: { fetch: (req: Request) => serve(req) } as any,
    defaultHandler: {
      fetch: (req: Request, env: { OAUTH_PROVIDER: OAuthHelpers }) =>
        new URL(req.url).pathname === "/authorize" ? authorize(req, env.OAUTH_PROVIDER) : new Response(null, { status: 404 }),
    } as any,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    // They name themselves by an address of theirs, or introduce themselves here first.
    clientIdMetadataDocumentEnabled: true,
    clientRegistrationEndpoint: "/register",
    clientRegistrationTTL: IDLE,
    clientRegistrationCallback: () => {
      if (storage.one("SELECT count(*) n FROM oauth WHERE substr(k,1,7)='client:'")!.n < CLIENTS) return;
      storage.all(`DELETE FROM oauth WHERE substr(k,1,7)='client:' AND substr(k,8) NOT IN
        (SELECT json_extract(v,'$.clientId') FROM oauth WHERE substr(k,1,6)='grant:' AND json_extract(v,'$.clientId') IS NOT NULL)`);
    },
    // cursor:// and the like: an app on the user's own device.
    allowPrivateUseRedirectUris: true,
    scopesSupported: ["read", "offline_access"],
    requiredScopes: ["read"],
    refreshTokenTTL: IDLE,
    refreshTokenIdleTTL: IDLE,
    resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: "atomd" },
    onError: (e: any) => console.log("sign-in:", e.code, e.description),
  });
  const env = { OAUTH_KV: store(storage) };
  return {
    fetch: (req, ctx) =>
      provider.fetch(req, env, { waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext),
  };
}
