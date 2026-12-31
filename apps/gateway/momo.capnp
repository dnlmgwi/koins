using Workerd = import "/workerd/workerd.capnp";

# The deployed configuration. The tests run it too. worker.js is the bundle from build.ts.
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .gateway),
    (name = "disk", disk = (path = "/data", writable = true)),
    # pawaPay is public and PostgreSQL is private.
    (name = "internet", network = (allow = ["public", "private"], tlsOptions = (trustBrowserCas = true))),
  ],
  sockets = [
    (name = "http", address = "*:8080", http = (), service = "main"),
    # Only for the health check inside the container.
    (name = "internal", address = "127.0.0.1:8081", http = (), service = (name = "main", entrypoint = "internal")),
  ]
);

const gateway :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "worker.js")],
  compatibilityDate = "2026-12-01",
  globalOutbound = "internet",
  # Never change a uniqueKey. It names the files on disk.
  durableObjectNamespaces = [
    (className = "LedgerObject", uniqueKey = "momo-ledger", enableSql = true),
    (className = "TransactionObject", uniqueKey = "momo-transaction", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "disk"),
  bindings = [
    (name = "LEDGER", durableObjectNamespace = "LedgerObject"),
    (name = "TRANSACTIONS", durableObjectNamespace = "TransactionObject"),
    (name = "DATABASE_URL", fromEnvironment = "DATABASE_URL"),
    (name = "PAWAPAY_TOKEN", fromEnvironment = "PAWAPAY_TOKEN"),
    (name = "PAWAPAY_ENVIRONMENT", fromEnvironment = "PAWAPAY_ENVIRONMENT"),
    (name = "PUBLIC_URL", fromEnvironment = "PUBLIC_URL"),
    (name = "PAUSED", fromEnvironment = "PAUSED"),
  ]
);
