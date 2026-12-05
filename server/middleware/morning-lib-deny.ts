/**
 * Block unauthenticated static access to morning-report files that may exist
 * under public/ or .output/public. Authorized reads go through /morning-pdf
 * and /morning-thumb. Nitro also unshifts this handler from
 * server/plugins/00-morning-lib-deny.ts so it runs before serveStatic.
 */
interface DenyEvent {
  url: URL;
  req: { method: string };
}

export default async function morningLibDenyMiddleware(
  event: DenyEvent,
  next: () => unknown | Promise<unknown>,
): Promise<unknown> {
  const { blockedPublicMorningPath, deniedPublicMorningResponse } = await import(
    "../../src/lib/desk/morning-lib-public"
  );
  try {
    if (blockedPublicMorningPath(event.url.pathname)) return deniedPublicMorningResponse();
  } catch {
    return deniedPublicMorningResponse();
  }
  return next();
}
