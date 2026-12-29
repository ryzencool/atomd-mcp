// What Cloudflare runs: hands each request to the one Durable Object, which
// holds everything (./reader.ts). Addresses nobody serves don't wake it.
import type { Env } from "./reader";
export { Reader } from "./reader";

const PATHS = new Set(["/", "/setup", "/forget", "/status", "/mcp", "/authorize", "/token", "/register"]);

/** No request says more than this. */
const BODY = 256 << 10;

/** The body, read whole; null when it is longer than any that is meant for us. */
async function body(req: Request): Promise<Uint8Array | null> {
  if (Number(req.headers.get("content-length")) > BODY) return null;
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of req.body ?? []) {
    size += part.length;
    if (size > BODY) return null;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (!PATHS.has(pathname) && !pathname.startsWith("/.well-known/oauth-")) return new Response(null, { status: 404 });
    const reader = env.READER.get(env.READER.idFromName("vault"));
    // On a server of the user's own only the proxy before us knows who asks.
    if (env.SYNC) {
      req = new Request(req);
      req.headers.set("cf-connecting-ip", req.headers.get("x-forwarded-for")?.split(",").at(-1)!.trim() ?? "");
    }
    if (req.method === "GET" || req.method === "HEAD") return reader.fetch(req);
    const whole = await body(req);
    return whole ? reader.fetch(new Request(req, { body: whole })) : new Response(null, { status: 413 });
  },
} satisfies ExportedHandler<Env>;
