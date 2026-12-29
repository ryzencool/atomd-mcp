// The pages people see: the front page and the sign-in.

const TEXT = {
  zh: {
    connect: "就差一步", finish: "在 atomd 中完成连接", connected: "已连接",
    code: "部署时没有填好连接码", again: "请从 atomd 重新部署",
    allow: (name: string) => `允许 ${name} 读取这个库？`, token: "atomd 里的访问令牌", yes: "允许", no: "取消", wrong: "令牌不对",
    wait: "试得太多了，十分钟后再来", client: "只能从 Claude 或 ChatGPT 登录", expired: "这个页面已失效，请重新连接",
  },
  en: {
    connect: "One step left", finish: "Finish in atomd", connected: "Connected",
    code: "The connection code is missing or wrong", again: "Deploy again from atomd",
    allow: (name: string) => `Let ${name} read this vault?`, token: "Access token from atomd", yes: "Allow", no: "Cancel", wrong: "Wrong token",
    wait: "Too many tries. Come back in ten minutes", client: "Only Claude and ChatGPT can sign in", expired: "This page has expired. Connect again",
  },
};
type Lang = keyof typeof TEXT;

/** Chinese, unless the browser asks for another language first. */
function language(req: Request): Lang {
  const asked = (req.headers.get("accept-language") ?? "").split(",").map((l) => {
    const [tag, q] = l.trim().split(/;\s*q=/);
    return { tag: tag.toLowerCase(), q: q === undefined ? 1 : Number(q) || 0 };
  }).filter((l) => l.tag && l.tag !== "*").sort((a, b) => b.q - a.q);
  const first = asked.find((l) => /^(zh|en)\b/.test(l.tag)) ?? asked[0];
  return !first || first.tag.startsWith("zh") ? "zh" : "en";
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `:root{color-scheme:light dark;--fg:#171717;--bg:#fff;--line:#e5e5e5;--dim:#666}
@media(prefers-color-scheme:dark){:root{--fg:#ededed;--bg:#0a0a0a;--line:#333;--dim:#a1a1a1}}
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:32px 24px 12vh;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
main{width:100%;max-width:320px;text-align:center}
h1{font-size:24px;line-height:1.35;font-weight:600;letter-spacing:-.02em;margin:0;text-wrap:balance;overflow-wrap:anywhere}
p{color:var(--dim);font-size:14px;margin:8px 0 0}
form,h1+a,p+a{margin-top:32px}
input,button,a{display:flex;align-items:center;justify-content:center;width:100%;height:44px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--fg);font:inherit;font-size:15px;padding:0 14px;text-decoration:none}
input::placeholder{color:var(--dim);opacity:1}
button,a{cursor:pointer;font-weight:500}
.main{background:var(--fg);color:var(--bg);border-color:var(--fg)}
.main:hover{opacity:.88}button:not(.main):hover{border-color:var(--dim)}
:focus-visible{outline:2px solid var(--dim);outline-offset:2px}input:focus-visible{outline:none;border-color:var(--fg)}
.row{display:flex;flex-direction:row-reverse;gap:12px;margin-top:12px}
[role=alert]{margin:8px 0 0;text-align:left;color:var(--fg)}`;

function page(lang: Lang, body: string, o: { status?: number; headers?: Headers; script?: string } = {}): Response {
  const headers = o.headers ?? new Headers(), nonce = crypto.randomUUID();
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-frame-options", "DENY");
  headers.set("x-content-type-options", "nosniff");
  headers.set("content-security-policy", `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`);
  return new Response(
    `<!doctype html><html lang="${lang === "zh" ? "zh-CN" : "en"}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>atomd</title><style nonce="${nonce}">${STYLE}</style><main>${body}</main>${o.script ? `<script nonce="${nonce}">${o.script}</script>` : ""}</html>`,
    { status: o.status ?? 200, headers });
}

/** The page is open while atomd connects: it shows it by itself. */
const WATCH = `setInterval(async()=>{try{const r=await fetch("/",{method:"HEAD",cache:"no-store"});if(r.headers.get("x-atomd")!=="connect")location.reload()}catch{}},1500)`;

export function front(req: Request, state: "code" | "connect" | "connected", origin: string): Response {
  const lang = language(req), t = TEXT[lang], headers = new Headers({ "x-atomd": state });
  if (state === "code") return page(lang, `<h1>${t.code}</h1><p>${t.again}</p>`, { headers });
  if (state === "connected") return page(lang, `<h1>${t.connected}</h1>`, { headers });
  return page(lang, `<h1>${t.connect}</h1><a class="main" href="atomd://ai?at=${encodeURIComponent(origin)}">${t.finish}</a>`, { headers, script: WATCH });
}

export function signIn(req: Request, d: { name: string; domain: string; handle: string; wrong: boolean }, headers: Headers): Response {
  const lang = language(req), t = TEXT[lang];
  return page(lang, `<h1>${escape(t.allow(d.name.slice(0, 60)))}</h1><p>${escape(d.domain)}</p>
<form method="post"><input type="hidden" name="handle" value="${escape(d.handle)}"><input type="password" name="token" placeholder="${t.token}" aria-label="${t.token}" autocomplete="off" autofocus${d.wrong ? ' aria-invalid="true"' : ""}>${d.wrong ? `<p role="alert">${t.wrong}</p>` : ""}
<div class="row"><button class="main" name="decision" value="approve">${t.yes}</button><button name="decision" value="deny">${t.no}</button></div></form>`,
    { headers, status: d.wrong ? 403 : 200 });
}

export function problem(req: Request, what: "wait" | "client" | "expired", status: number): Response {
  const lang = language(req);
  return page(lang, `<h1>${TEXT[lang][what]}</h1>`, { status });
}
