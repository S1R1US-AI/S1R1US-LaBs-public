/**
 * Install the morning-lib deny at the front of h3's middleware stack.
 * Nitro unshifts serveStatic onto this hook; if the hook is missing, fail
 * closed so a runtime upgrade cannot silently serve leftovers.
 */
export function attachMorningLibDeny(
  h3: { "~middleware"?: unknown } | null | undefined,
  deny: unknown,
): unknown[] {
  const stack = h3?.["~middleware"];
  if (!Array.isArray(stack)) {
    throw new Error("morning-lib deny cannot attach: h3 ~middleware hook is missing");
  }
  if (stack[0] !== deny) stack.unshift(deny);
  return stack;
}
