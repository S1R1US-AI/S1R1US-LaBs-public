export type DeskErrorFileReader = (path: string) => string;
export type DeskAdminCheck = (token: string | undefined) => Promise<boolean>;

/** Load the private error ring only after a system-admin check. Used by fetchDeskErrors. */
export async function loadDeskErrorsForAdmin(
  token: string | undefined,
  deps?: { requireAdminData?: DeskAdminCheck; readDeskFile?: DeskErrorFileReader },
) {
  const requireAdminData = deps?.requireAdminData ?? (await import("./admin-gate.server")).requireAdminData;
  if (!(await requireAdminData(token))) return { ok: false as const, errors: [] };
  const { listDeskErrors, recordDeskFails } = await import("./error-log");
  const { dataPath, deskStateFile, readDeskFile: defaultRead } = await import("./data-path");
  const readDeskFile = deps?.readDeskFile ?? defaultRead;
  for (const p of [
    dataPath(deskStateFile("desk-errors.json")),
    dataPath(deskStateFile("desk-cycle.json")),
    `${process.cwd()}/artifacts/desk-cycle.json`,
  ]) {
    try {
      const raw = readDeskFile(p);
      const parsed = JSON.parse(raw) as { rows?: { msg: string; at?: string }[]; stats?: { fails?: string[] } };
      if (Array.isArray(parsed.rows) && parsed.rows.length) recordDeskFails(parsed.rows.map((r) => r.msg), parsed.rows[0]?.at);
      if (parsed.stats?.fails?.length) recordDeskFails(parsed.stats.fails);
    } catch {
      /* missing */
    }
  }
  return { ok: true as const, errors: listDeskErrors() };
}
