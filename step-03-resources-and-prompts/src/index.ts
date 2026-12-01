import { createMcpHandler } from "agents/mcp/server";
import { bindNotifier } from "./notify";
import { createServer } from "./server";

// Created ONCE, when the Worker starts. We pass the factory itself, never a
// server instance: the handler calls it to build a fresh server per request.
// The handler serves /mcp by default.
const handler = createMcpHandler(createServer);

// Lets the tools tell clients that are listening on this handler when the list of
// notes changes. Set once at startup. It holds no request data.
bindNotifier(handler.notify);

// An object with a fetch method, not the handler itself: Wrangler treats a
// function default export as a different kind of entrypoint.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
