import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";

import { constantTimeEquals } from "./auth-compare.js";
import { extractAuthToken, sendAuthError, isAuthSkippedPath } from "./auth-utils.js";

export { extractAuthToken, isAuthSkippedPath } from "./auth-utils.js";

export function registerAuthHook(app: FastifyInstance, gatewayAuthToken: string): void {
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    if (isAuthSkippedPath(request.url)) {
      return;
    }

    // OPTIONS requests are CORS preflight — skip auth so the CORS plugin can respond
    if (request.method === "OPTIONS") {
      return;
    }

    const providedToken = extractAuthToken(request);
    if (!providedToken || !constantTimeEquals(providedToken, gatewayAuthToken)) {
      return sendAuthError(reply, request);
    }
  });
}
