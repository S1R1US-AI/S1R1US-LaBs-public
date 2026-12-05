import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/morning-thumb/$id/$n")({
  server: {
    handlers: {
      GET: async ({ params, request }) => {
        const {
          morningPdfAllowed,
          morningPdfId,
          morningPdfInvalid,
          morningPdfMissing,
          morningPdfToken,
          morningPdfUnauthorized,
          MORNING_PDF_CACHE,
        } = await import("@/lib/desk/morning-pdf-auth");
        const { verifyAccessToken } = await import("@/lib/desk/access.server");
        const { verifyAppAdminToken } = await import("@/lib/desk/app-admin");
        const token = morningPdfToken(request);
        const allowed = await morningPdfAllowed(token, {
          verifySystem: verifyAccessToken,
          verifyCopy: verifyAppAdminToken,
        });
        if (!allowed) return morningPdfUnauthorized();

        const id = morningPdfId(params.id);
        const n = Number.parseInt(String(params.n ?? ""), 10);
        if (!id || !Number.isInteger(n) || n < 1 || n > 8) return morningPdfInvalid();
        const { readMorningThumb } = await import("@/lib/desk/morning-lib.server");
        const buf = await readMorningThumb(id, n);
        if (!buf) return morningPdfMissing();
        return new Response(new Uint8Array(buf), {
          headers: {
            "content-type": "image/jpeg",
            "cache-control": MORNING_PDF_CACHE,
            "x-content-type-options": "nosniff",
          },
        });
      },
    },
  },
});
