/**
 * Forwards the signed-in X session to admin server functions. In the live preview the
 * app runs in an iframe whose cookies do not reach the server, so the session travels
 * as a bearer token; when deployed the cookie is used.
 */
import { createMiddleware } from "@tanstack/react-start";

export type OptionalXSessionContext = { bearerToken?: string; xUserId?: string | null };

/** Server half of optionalXSession. Exported so tests can drive the same-site check. */
export async function applyOptionalXSession<T>(
  context: OptionalXSessionContext,
  next: (args: { context: OptionalXSessionContext }) => T | Promise<T>,
  deps?: {
    assertSameSiteRequest?: () => void;
    getSessionUser?: (bearer: string | undefined) => Promise<{ id: string } | null>;
    runWithBearer?: <R>(bearer: string | undefined, fn: () => R | Promise<R>) => Promise<R> | R;
  },
): Promise<T> {
  const assertSite =
    deps?.assertSameSiteRequest ?? (await import("@/lib/auth/isolation.server")).assertSameSiteRequest;
  const loadUser = deps?.getSessionUser ?? (await import("@/lib/auth/verify.server")).getSessionUser;
  const withBearer = deps?.runWithBearer ?? (await import("./access.server")).runWithBearer;
  // Same sibling-origin rule as authMiddleware: reject scripted cross-site
  // requests before resolving the ambient X session.
  assertSite();
  const bearer = context.bearerToken;
  const user = await loadUser(bearer);
  return withBearer(bearer, () =>
    next({
      context: {
        ...context,
        bearerToken: bearer,
        xUserId: user?.id ?? null,
      },
    }),
  );
}

export const optionalXSession = createMiddleware({ type: "function" })
  .client(async ({ next }) => {
    const { getBearerToken } = await import("@/lib/auth/client");
    return next({ sendContext: { bearerToken: getBearerToken() ?? undefined } });
  })
  .server(async ({ next, context }) =>
    applyOptionalXSession(context as OptionalXSessionContext, next),
  );
