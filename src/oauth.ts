// Signing in from Claude's and ChatGPT's websites (OAuth): the user types the
// access token on our page once, and the website gets a token of its own.
import OAuthProvider, { AuthorizationError, CimdFetchError, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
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

/** The websites that may ask, by where they name themselves and where the answer goes. */
const SITES = ["claude.ai", "claude.com", "chatgpt.com", "openai.com"];
/** A website not used for this long signs in again. */
const IDLE = 180 * 24 * 3600;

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
  const local = origin.startsWith("http:");
  const site = (url: string) => URL.canParse(url) && new URL(url).protocol === "https:" && SITES.includes(new URL(url).hostname);
  const here = (url: string) => local && /^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(url);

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
      const q = new URL(req.url).searchParams, id = q.get("client_id") ?? "", to = q.get("redirect_uri") ?? "";
      if (!(site(to) && site(id)) && !(here(to) && !URL.canParse(id))) {
        console.log("sign-in refused:", id.slice(0, 200), to.slice(0, 200));
        return pages.problem(req, "client", 400);
      }
      const request = await oauth.parseAuthRequest(new Request(req.url, { headers: req.headers }));
      const client = await oauth.describeConsent(request), consent = await oauth.beginConsent(request);
      return pages.signIn(req, { name: client.clientName, domain: client.redirectHost, handle: consent.handle, wrong }, consent.headers);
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
    // The websites name themselves by an address of theirs. Anybody may register on this computer only, for the tests.
    clientIdMetadataDocumentEnabled: true,
    ...(local ? { clientRegistrationEndpoint: "/register" } : {}),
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
