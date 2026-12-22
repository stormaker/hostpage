import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";

const { app, services } = createApp();
const port = Number(process.env.PORT ?? 18746);
const hostname = process.env.HOSTPAGES_BIND ?? "127.0.0.1";

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`HostPages listening on http://${info.address}:${info.port}/link/`);
});

function shutdown(): void {
  server.close(() => {
    services.db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 10_000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
