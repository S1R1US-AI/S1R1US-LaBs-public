import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";
import { defineConfig } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { nitro } from "nitro/vite";
// @ts-expect-error JS plugin alongside the TS vite config
import { grokPwaPlugin } from "./scripts/grok-pwa-plugin.mjs";
// @ts-expect-error JS plugin alongside the TS vite config
import { appEnvPlugin } from "./scripts/app-env-plugin.mjs";
import { blockedPublicMorningPath, deniedPublicMorningResponse } from "./src/lib/desk/morning-lib-public.ts";

/** The files `src/lib/db.ts` globs — same directory, same non-recursive scope. */
function hasGlobbedMigrations(root: string): boolean {
  try {
    return readdirSync(join(root, "migrations")).some(isMigrationFile);
  } catch {
    return false;
  }
}


/**
 * Vite dev serves public/ with its own static middleware and never loads
 * Nitro server/middleware. Register immediately (not in a returned post-hook)
 * so the deny runs before that static layer.
 */
function morningLibDenyDevPlugin(): Plugin {
  return {
    name: "s1r1us-morning-lib-deny",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const raw = req.url ?? "";
        let pathOnly = raw.split("?", 1)[0] ?? "";
        if (pathOnly.startsWith("http://") || pathOnly.startsWith("https://")) {
          try {
            pathOnly = new URL(pathOnly).pathname;
          } catch {
            /* keep pathOnly */
          }
        }
        if (!blockedPublicMorningPath(pathOnly)) {
          next();
          return;
        }
        const denied = deniedPublicMorningResponse();
        res.statusCode = denied.status;
        denied.headers.forEach((value, name) => {
          res.setHeader(name, value);
        });
        denied.text().then((body) => {
          res.end(body);
        }, () => {
          res.end("not found");
        });
      });
    },
  };
}

/** Dev server: the same safe security headers as production (sec-headers.ts). */
function securityHeadersDevPlugin(): Plugin {
  return {
    name: "s1r1us-security-headers",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        try {
          const mod = (await server.ssrLoadModule("/src/lib/desk/sec-headers.ts")) as {
            attachHeaders: (res: { setHeader: (n: string, v: string) => void }, https: boolean) => void;
          };
          mod.attachHeaders(res, String(req.headers["x-forwarded-proto"] ?? "http") === "https");
        } catch {
          /* fail open so HMR never dies */
        }
        next();
      });
    },
  };
}

/**
 * Finish PGLite bootstrap during dev-server setup (before traffic). Vite awaits
 * async `configureServer` hooks. Production: `src/lib/db` kicks `ensureDbReady`
 * on import.
 *
 * Vite awaiting the hook puts this on time-to-first-render, so an app with no
 * migrations — no schema to apply — skips it entirely rather than paying for a
 * PGLite instance it never queries.
 */
function pgliteBootstrapPlugin(): Plugin {
  return {
    name: "app-builder:pglite-bootstrap",
    apply: "serve",
    async configureServer(server) {
      if (!hasGlobbedMigrations(server.config.root)) return;
      try {
        const mod = (await server.ssrLoadModule("/src/lib/db.ts")) as {
          ensureDbReady?: () => Promise<void>;
        };
        if (typeof mod.ensureDbReady === "function") {
          await mod.ensureDbReady();
        }
      } catch (err) {
        console.error("[app-builder] DB bootstrap failed:", err);
        throw err;
      }
    },
  };
}

/**
 * Live-preview OAuth popup — handled HERE so the agent never has to create a
 * `/auth/popup` route (and cannot break it by scaffolding a React page that
 * paints the full app shell in the popup).
 *
 * `signIn` (client.ts) opens `/auth/popup?providerId=…` in a top-level window.
 * This middleware runs before TanStack Start, calls `handleAuthPopupRequest`,
 * and returns the 302 / completion HTML. Deployed apps do not use the popup
 * (full-page OAuth redirect), so `apply: "serve"` is enough.
 */
function authPopupPlugin(): Plugin {
  return {
    name: "app-builder:auth-popup",
    apply: "serve",
    configureServer(server) {
      // Register immediately (not in a returned post-hook) so we run BEFORE
      // TanStack Start / the SPA HTML fallback. A model-authored
      // `src/routes/auth/popup.tsx` React page must never win this path.
      server.middlewares.use(async (req, res, next) => {
        try {
          const rawUrl = req.url ?? "";
          const pathOnly = rawUrl.split("?", 1)[0] ?? "";
          if (pathOnly !== "/auth/popup") {
            next();
            return;
          }
          if ((req.method ?? "GET").toUpperCase() !== "GET") {
            res.statusCode = 405;
            res.setHeader("content-type", "text/plain; charset=utf-8");
            res.end("Method Not Allowed");
            return;
          }

          const host = String(
            req.headers["x-forwarded-host"] ?? req.headers.host ?? "localhost:8080",
          );
          const proto = String(
            req.headers["x-forwarded-proto"] ??
              ((req.socket as { encrypted?: boolean } | undefined)?.encrypted ? "https" : "http"),
          );
          const requestHeaders = new Headers();
          for (const [key, value] of Object.entries(req.headers)) {
            if (value === undefined) continue;
            if (Array.isArray(value)) {
              for (const v of value) requestHeaders.append(key, v);
            } else {
              requestHeaders.set(key, value);
            }
          }
          // Ensure Host is the public preview host so Better Auth's dynamic
          // baseURL / redirect_uri match the popup origin.
          if (!requestHeaders.has("host")) requestHeaders.set("host", host);

          const request = new Request(`${proto}://${host}${rawUrl}`, {
            method: "GET",
            headers: requestHeaders,
          });

          const mod = (await server.ssrLoadModule("/src/lib/auth/popup.server.ts")) as {
            handleAuthPopupRequest: (req: Request) => Promise<Response>;
          };
          const response = await mod.handleAuthPopupRequest(request);

          res.statusCode = response.status;
          // Preserve multiple Set-Cookie headers (OAuth state + session).
          const setCookies =
            typeof response.headers.getSetCookie === "function"
              ? response.headers.getSetCookie()
              : [];
          response.headers.forEach((value, key) => {
            if (key.toLowerCase() === "set-cookie") return;
            res.setHeader(key, value);
          });
          for (const cookie of setCookies) {
            res.appendHeader("set-cookie", cookie);
          }
          const body = Buffer.from(await response.arrayBuffer());
          res.end(body);
        } catch (err) {
          console.error("[app-builder] /auth/popup handler failed:", err);
          if (!res.headersSent) {
            res.statusCode = 500;
            res.setHeader("content-type", "text/plain; charset=utf-8");
            res.end("auth popup failed");
          }
        }
      });
    },
  };
}

// `0.0.0.0:8080` is the live-preview contract — don't change host/port.
// The dev server starts once `src/router.tsx` and `src/routes/` exist — see
// AGENTS.md § "First scaffold".
export default defineConfig(({ command, isPreview }) => ({
  server: {
    host: "0.0.0.0",
    port: 8080,
    strictPort: true,
    watch: {
      ignored: ["**/artifacts/**", "**/screenshots/**", "**/.grok/**", "**/node_modules/**"],
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 8081,
    strictPort: true,
  },
  resolve: { tsconfigPaths: true },
  // Vite 8 / rolldown otherwise crawls start-server-core and dies on the
  // virtual `#tanstack-router-entry` / `#tanstack-start-entry` imports.
  optimizeDeps: {
    exclude: [
      "@tanstack/start-server-core",
      "@tanstack/start-client-core",
      "@tanstack/react-start",
      "@tanstack/react-router",
      "@tanstack/react-router-devtools",
      "@tanstack/start-static-server-functions",
    ],
  },
  ssr: {
    optimizeDeps: {
      exclude: [
        "@tanstack/start-server-core",
        "@tanstack/start-client-core",
        "@tanstack/react-start",
        "@tanstack/react-router",
      ],
    },
  },
  plugins: [
    pgliteBootstrapPlugin(),
    securityHeadersDevPlugin(),
    morningLibDenyDevPlugin(),
    // Before tanstackStart so /auth/popup never falls through to the SPA.
    authPopupPlugin(),
    // Dev-only /__app-env, read by scripts/check-auth-invariant.mjs.
    appEnvPlugin(),
    // PWA head + ?install=1 tutorial page; runs before Start/Nitro.
    grokPwaPlugin(),
    tailwindcss(),
    tanstackStart(),
    ...(command === "build" || isPreview
      ? [
          nitro({
            preset: process.env.NITRO_PRESET === "node-server" ? "node-server" : "vercel",
            // Auto-registers server/middleware/* (the PWA install page +
            // manifest + head-tag middleware). Nitro v3 defaults serverDir to
            // false, so removing this silently unwires /?install=1 on deploys.
            serverDir: "./server",
            // Leftovers in public/ must not be copied into the static manifest.
            // Runtime deny still wins if a file is planted in .output/public.
            publicAssets: [
              {
                dir: "public",
                ignore: [
                  "**/morning-lib",
                  "**/morning-lib/**",
                  "**/S1R1US-Morning-Report.pdf",
                  "**/S1R1US-Morning-Report.pdf.gz",
                  "**/S1R1US-Morning-Report.pdf.br",
                  "**/S1R1US-Morning-Report.pdf.map",
                  "**/S1R1US-Morning-Report.pdf.bak",
                  "**/s1r1us-morning-report.pdf",
                  "**/s1r1us-morning-report.pdf.gz",
                  "**/s1r1us-morning-report.pdf.br",
                  "**/s1r1us-morning-report.pdf.map",
                  "**/s1r1us-morning-report.pdf.bak",
                  "**/morning-report-*.jpg",
                  "**/morning-report-*.jpg.gz",
                  "**/morning-report-*.jpg.br",
                  "**/morning-report-*.jpg.map",
                  "**/morning-report-*.jpg.bak",
                  "**/morning-report-*.jpeg",
                  "**/morning-report-*.jpeg.gz",
                  "**/morning-report-*.jpeg.br",
                  "**/morning-report-*.jpeg.map",
                  "**/morning-report-*.jpeg.bak",
                ],
              },
            ],
            routeRules: {
              "/heliosbot": { redirect: { to: "/", statusCode: 301 } },
              "/heliosbot/**": { redirect: { to: "/", statusCode: 301 } },
            },
          }),
        ]
      : []),
    viteReact(),
  ],
}));
