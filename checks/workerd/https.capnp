using Workerd = import "/workerd/workerd.capnp";

# CI runs this inside the image, to prove that workerd there trusts public HTTPS certificates.
const config :Workerd.Config = (
  services = [
    (name = "main", worker = (
      modules = [(name = "worker.js", esModule = "export default { fetch: () => fetch('https://github.com/robots.txt') }")],
      compatibilityDate = "2026-12-01", globalOutbound = "internet",
    )),
    (name = "internet", network = (allow = ["public"], tlsOptions = (trustBrowserCas = true))),
  ],
  sockets = [(name = "http", address = "127.0.0.1:8090", http = (), service = "main")]
);
