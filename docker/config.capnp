# The same program as on Cloudflare, under workerd, Cloudflare's own runtime:
# on a server of the user's own (Dockerfile).
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .main),
    # Everything it keeps: one SQLite database.
    (name = "data", disk = (path = "/data", writable = true)),
    # What anybody can have it fetch, as signing in does: nothing at home.
    (name = "internet", network = (allow = ["public"], tlsOptions = (trustBrowserCas = true))),
    # The sync server may be at home.
    (name = "sync", network = (allow = ["public", "private"], tlsOptions = (trustBrowserCas = true))),
  ],
  sockets = [(name = "http", address = "*:8787", http = (forwardedProtoHeader = "X-Forwarded-Proto"), service = "main")],
);

const main :Workerd.Worker = (
  modules = [
    (name = "index.js", esModule = embed "index.js"),
    (name = "reader.wasm", wasm = embed "reader.wasm"),
  ],
  compatibilityDate = "2026-12-01",
  # Without it, signing in by an address of one's own is off.
  compatibilityFlags = ["global_fetch_strictly_public"],
  bindings = [
    (name = "READER", durableObjectNamespace = "Reader"),
    (name = "ATOMD_CODE", fromEnvironment = "ATOMD_CODE"),
    (name = "SYNC", service = "sync"),
  ],
  durableObjectNamespaces = [(className = "Reader", uniqueKey = "atomd-mcp", enableSql = true)],
  durableObjectStorage = (localDisk = "data"),
);
