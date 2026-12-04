/**
 * Nitro registers serveStatic ahead of server/middleware/*, so a deny in
 * middleware never sees leftovers under .output/public. This plugin unshifts
 * the same deny onto the front of the h3 stack, before static serving.
 * Authorized reads go through /morning-pdf and /morning-thumb.
 * If the internal hook is missing, boot fails closed instead of serving files.
 */
import { definePlugin } from "nitro";
import { attachMorningLibDeny } from "../../src/lib/desk/morning-lib-deny-attach";
import denyMorningStatic from "../middleware/morning-lib-deny";

type H3WithStack = { "~middleware"?: unknown[] };

export default definePlugin((nitroApp) => {
  attachMorningLibDeny(nitroApp.h3 as H3WithStack, denyMorningStatic);
});
