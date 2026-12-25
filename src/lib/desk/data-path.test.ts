import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DESK_STATE_DIR_NAME,
  dataDirSetting,
  dataPath,
  dataPaths,
  deskDataDir,
  deskDataFile,
  deskDataPath,
  deskFileReadable,
  deskStateDir,
  deskStateDirIsSafe,
  deskStateFile,
  deskStoreFiles,
  deskStorePaths,
  ensureDeskStateDir,
  parentDir,
  readDeskFile,
  requireDataFile,
  testDataDir,
  writeDeskFile,
} from "./data-path.ts";

// The private fallback state folder lives in the working directory, so this file works from its
// own private folder and never writes the state folder into the source tree.
const START_CWD = process.cwd();
const WORK_CWD = mkdtempSync(join(tmpdir(), "desk-state-cwd-"));
chmodSync(WORK_CWD, 0o700);
process.chdir(WORK_CWD);
process.on("exit", () => {
  try {
    process.chdir(START_CWD);
    rmSync(WORK_CWD, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

const saved = {
  NODE_ENV: process.env.NODE_ENV,
  DESK_TEST_DATA_DIR: process.env.DESK_TEST_DATA_DIR,
};
const fakeData = "/srv/fake-desk-data";
const fallback = (name: string) => deskStateFile(name);
const SHARED = [`${fakeData}/board-wager.json`, fallback("board-wager.json")];

function setEnv(nodeEnv: string | undefined, dir: string | undefined) {
  if (nodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = nodeEnv;
  if (dir === undefined) delete process.env.DESK_TEST_DATA_DIR;
  else process.env.DESK_TEST_DATA_DIR = dir;
}

describe("test data folder redirect", () => {
  afterEach(() => setEnv(saved.NODE_ENV, saved.DESK_TEST_DATA_DIR));

  it("the test preload is active for this run", () => {
    assert.equal(process.env.NODE_ENV, "test");
    assert.ok(
      testDataDir().startsWith("/"),
      "DESK_TEST_DATA_DIR should be set by scripts/test-data-dir.mjs",
    );
  });

  it("sends saved files to the private folder in tests", () => {
    setEnv("test", "/tmp/private-x/");
    assert.deepEqual(dataPaths(SHARED), ["/tmp/private-x/board-wager.json"]);
    assert.equal(dataPath(`${fakeData}/morning-lib`), "/tmp/private-x/morning-lib");
  });

  it("never redirects outside tests", () => {
    for (const env of ["production", "development", undefined]) {
      setEnv(env, "/tmp/private-x");
      assert.deepEqual(dataPaths(SHARED), SHARED, `NODE_ENV=${env}`);
    }
  });

  it("ignores a missing or relative folder", () => {
    setEnv("test", undefined);
    assert.deepEqual(dataPaths(SHARED), SHARED);
    setEnv("test", "relative/dir");
    assert.deepEqual(dataPaths(SHARED), SHARED);
  });
});

describe("desk data folder setting", () => {
  const savedDir = process.env[dataDirSetting];
  afterEach(() => {
    if (savedDir === undefined) delete process.env[dataDirSetting];
    else process.env[dataDirSetting] = savedDir;
    setEnv(saved.NODE_ENV, saved.DESK_TEST_DATA_DIR);
  });

  it("fails closed when the setting is unset or not a plain absolute folder", () => {
    for (const bad of [undefined, "", "   ", "relative/dir", "/srv/a/../b"]) {
      if (bad === undefined) delete process.env[dataDirSetting];
      else process.env[dataDirSetting] = bad;
      assert.equal(deskDataDir(), null, `setting: ${String(bad)}`);
      assert.equal(deskDataFile("board-wager.json"), null);
      assert.deepEqual(deskStoreFiles("board-wager.json"), [fallback("board-wager.json")]);
      assert.throws(() => requireDataFile(deskDataFile("gm-live.json")), /data folder is not set/);
    }
  });

  it("uses the folder from the setting when it is set, and reads that copy first", () => {
    process.env[dataDirSetting] = `${fakeData}/`;
    assert.equal(deskDataDir(), fakeData);
    assert.equal(deskDataFile("gm-live.json"), `${fakeData}/gm-live.json`);
    assert.deepEqual(deskStoreFiles("board-wager.json"), SHARED);
    assert.equal(deskStoreFiles("board-wager.json")[0], `${fakeData}/board-wager.json`);
    assert.ok(!deskStoreFiles("board-wager.json").includes("/tmp/board-wager.json"));
    assert.equal(requireDataFile(deskDataFile("gm-live.json")), `${fakeData}/gm-live.json`);
    assert.equal(parentDir(`${fakeData}/gm-live.json`), fakeData);
  });

  it("keeps the test redirect ahead of the setting", () => {
    process.env[dataDirSetting] = fakeData;
    setEnv("test", "/tmp/private-x");
    assert.deepEqual(deskStorePaths("board-wager.json"), ["/tmp/private-x/board-wager.json"]);
    assert.equal(deskDataPath("practice-pulse.json"), "/tmp/private-x/practice-pulse.json");
    setEnv("production", "/tmp/private-x");
    assert.deepEqual(deskStorePaths("board-wager.json"), SHARED);
    assert.equal(deskDataPath("practice-pulse.json"), `${fakeData}/practice-pulse.json`);
  });
});

describe("private state directory and atomic writes", () => {
  const scratch: string[] = [];
  afterEach(() => {
    for (const d of scratch.splice(0)) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  });

  it("a strict umask that drops owner bits is still repaired to 0700 after the symlink check", () => {
    const old = process.umask(0o377);
    let dir: string;
    try {
      dir = ensureDeskStateDir();
    } finally {
      process.umask(old);
    }
    scratch.push(dir);
    const st = lstatSync(dir);
    assert.equal(st.isSymbolicLink(), false);
    assert.equal(st.mode & 0o777, 0o700);
  });

  it("creates the state folder at 0700, owned by this process, and refuses a symlink", () => {
    const dir = ensureDeskStateDir();
    scratch.push(dir);
    assert.equal(dir, deskStateDir());
    const st = lstatSync(dir);
    assert.equal(st.isDirectory(), true);
    assert.equal(st.isSymbolicLink(), false);
    assert.equal(st.mode & 0o777, 0o700);
    if (typeof process.getuid === "function") assert.equal(st.uid, process.getuid());
  });

  it("writes with 0600 via a sibling temp file and rename", () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-write-"));
    scratch.push(dir);
    const target = join(dir, "row.json");
    writeDeskFile(target, '{"ok":true}');
    // One no-follow handle: a symlink fails to open, and mode and body come from the same file.
    const fd = openSync(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const st = fstatSync(fd);
      assert.equal(st.isFile(), true);
      assert.equal(st.mode & 0o777, 0o600);
      assert.equal(readFileSync(fd, "utf8"), '{"ok":true}');
    } finally {
      closeSync(fd);
    }
    assert.deepEqual(
      readdirSync(dir).filter((n: string) => n.endsWith(".tmp")),
      [],
    );
  });

  it("refuses to write through a symlink at the target", () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-link-"));
    scratch.push(dir);
    const real = join(dir, "real.json");
    const target = join(dir, "row.json");
    writeFileSync(real, "secret", { mode: 0o600 });
    symlinkSync(real, target);
    assert.throws(() => writeDeskFile(target, "hostile"), /symlink/);
    assert.equal(readFileSync(real, "utf8"), "secret");
  });
});

describe("desk file reader", () => {
  const scratch: string[] = [];
  afterEach(() => {
    for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
    rmSync(deskStateDir(), { recursive: true, force: true });
  });

  it("reads a regular file and refuses a symlinked file or a non-file", () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-read-"));
    scratch.push(dir);
    writeFileSync(join(dir, "real.json"), '{"ok":1}', { mode: 0o600 });
    symlinkSync(join(dir, "real.json"), join(dir, "link.json"));
    mkdirSync(join(dir, "sub.json"));
    assert.equal(readDeskFile(join(dir, "real.json")), '{"ok":1}');
    assert.throws(() => readDeskFile(join(dir, "link.json")));
    assert.throws(() => readDeskFile(join(dir, "sub.json")), /regular file/);
    assert.throws(() => readDeskFile(join(dir, "missing.json")));
    assert.throws(() => readDeskFile(""), /invalid/);
    assert.equal(deskFileReadable(join(dir, "real.json")), true);
    assert.equal(deskFileReadable(join(dir, "link.json")), false);
  });

  it("checks the state folder without creating or repairing it", () => {
    assert.equal(deskStateDirIsSafe(), false, "missing folder is not safe");
    assert.throws(() => readDeskFile(deskStateFile("app-admins.json")), /safety check/);
    assert.throws(() => lstatSync(deskStateDir()), /ENOENT/, "reader must not create the folder");

    mkdirSync(deskStateDir(), { mode: 0o700 });
    chmodSync(deskStateDir(), 0o777);
    writeFileSync(deskStateFile("app-admins.json"), '{"rows":[]}', { mode: 0o600 });
    assert.equal(deskStateDirIsSafe(), false, "0777 folder is not safe");
    assert.throws(() => readDeskFile(deskStateFile("app-admins.json")), /safety check/);
    assert.equal(lstatSync(deskStateDir()).mode & 0o777, 0o777, "reader must not chmod the folder");

    assert.throws(() => ensureDeskStateDir(), /wrong mode/, "writer must not repair an open folder");
    assert.throws(() => writeDeskFile(deskStateFile("app-admins.json"), '{"rows":[1]}'), /wrong mode/);
    assert.equal(lstatSync(deskStateDir()).mode & 0o777, 0o777, "writer must not chmod an open folder");

    chmodSync(deskStateDir(), 0o700);
    assert.equal(deskStateDirIsSafe(), true);
    assert.equal(readDeskFile(deskStateFile("app-admins.json")), '{"rows":[]}');
  });

  it("refuses a state folder that is a symlink to a private folder", () => {
    const real = mkdtempSync(join(tmpdir(), "desk-real-state-"));
    scratch.push(real);
    chmodSync(real, 0o700);
    writeFileSync(join(real, "agent-gate.json"), "{}", { mode: 0o600 });
    symlinkSync(real, deskStateDir());
    assert.equal(deskStateDirIsSafe(), false);
    assert.throws(() => readDeskFile(deskStateFile("agent-gate.json")), /safety check/);
    assert.equal(lstatSync(deskStateDir()).isSymbolicLink(), true);
  });
});

describe("planted temp files do not override desk state", () => {
  const child = fileURLToPath(new URL("./desk-store-hostile-child.ts", import.meta.url));

  function runChild(scenario: string, durable: boolean) {
    // Each run gets its own private temp folder, never the shared system temp folder.
    const tmp = mkdtempSync(join(tmpdir(), `desk-hostile-${scenario}-`));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "production",
      DESK_HOSTILE_SCENARIO: scenario,
      DESK_HOSTILE_CHILD_TMP: tmp,
      TMPDIR: tmp,
    };
    delete env.DESK_TEST_DATA_DIR;
    // Run as production does: without the node test-runner flag, test-only fixed temp paths stay off.
    delete env.NODE_TEST_CONTEXT;
    delete env[dataDirSetting];
    if (durable) env[dataDirSetting] = join(tmp, "durable");
    try {
      const res = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", child], {
        encoding: "utf8",
        timeout: 60_000,
        cwd: tmp,
        env,
      });
      if (res.status !== 0) {
        assert.fail(res.stderr || res.stdout || `hostile child (${scenario}) exited ${res.status}`);
      }
      assert.ok(res.stdout.includes(`HOSTILE_TEST_OK ${scenario}\n`), `hostile child (${scenario}) did not report OK`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  it("a planted or symlinked file in the temp folder does not override durable admin, agent, or panel-lock state", () => {
    runChild("durable", true);
  });

  it("a symlinked state folder is ignored by the app-admin, agent-gate and panel-lock loaders", () => {
    runChild("symlink-dir", false);
  });

  it("a 0777 state folder is ignored by the app-admin, agent-gate and panel-lock loaders", () => {
    runChild("open-dir", false);
  });

  it("symlinked files inside the state folder are ignored by the app-admin, agent-gate and panel-lock loaders", () => {
    runChild("symlink-file", false);
  });

  it("control: the same rows in a safe state folder are read, so the checks above are meaningful", () => {
    runChild("control", false);
  });
});

describe("private fallback state folder", () => {
  const gateUrl = () => JSON.stringify(pathToFileURL(fileURLToPath(new URL("./agent-gate.ts", import.meta.url))).href);
  const hooks = fileURLToPath(new URL("../../../scripts/test-ts-alias-hooks.mjs", import.meta.url));

  function childEnv() {
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "production" };
    delete env.DESK_TEST_DATA_DIR;
    delete env[dataDirSetting];
    delete env.NODE_TEST_CONTEXT;
    return env;
  }

  function runGate(cwd: string, body: string, extra: NodeJS.ProcessEnv = {}) {
    const script = `const g = await import(${gateUrl()}); ${body}`;
    return spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--input-type=module", "-e", script],
      { encoding: "utf8", timeout: 60_000, cwd, env: { ...childEnv(), ...extra } },
    );
  }

  function freshCwd(tag: string) {
    const d = mkdtempSync(join(tmpdir(), `desk-state-${tag}-`));
    chmodSync(d, 0o700);
    return d;
  }

  it("is one fixed folder inside the working directory, the same for every process, and not in the temp dir", () => {
    const dir = deskStateDir();
    assert.equal(dir, join(process.cwd(), DESK_STATE_DIR_NAME));
    assert.equal(basename(dir), DESK_STATE_DIR_NAME);
    assert.notEqual(dirname(dir), tmpdir().replace(/\/+$/, ""), "not inside the temp dir");
    assert.equal(deskStateDir(), dir, "the same process reuses its one folder");
    assert.equal(deskStateFile("desk-feed-audit.json"), join(dir, "desk-feed-audit.json"));

    const made = freshCwd("other");
    try {
      const res = runGate(made, `const m = await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL("./data-path.ts", import.meta.url))).href)}); process.stdout.write(m.deskStateDir());`);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), join(made, DESK_STATE_DIR_NAME), "another process uses the fixed folder in its working directory");
      const again = runGate(made, `const m = await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL("./data-path.ts", import.meta.url))).href)}); process.stdout.write(m.deskStateDir());`);
      assert.equal(again.stdout.trim(), res.stdout.trim(), "a later process finds the same folder");
    } finally {
      rmSync(made, { recursive: true, force: true });
    }
  });

  it("keeps a closed gate closed after a restart in a fresh process with the data folder setting unset", () => {
    const made = freshCwd("restart");
    try {
      const first = runGate(
        made,
        `g.setAgentComm(false); process.stdout.write(String(g.isAgentCommOpen()));`,
      );
      assert.equal(first.status, 0, first.stderr);
      assert.equal(first.stdout.trim(), "false", "the gate closes in the first process");
      const st = lstatSync(join(made, DESK_STATE_DIR_NAME));
      assert.equal(st.mode & 0o777, 0o700, "the saved state folder is private");
      const second = runGate(made, `process.stdout.write(String(g.isAgentCommOpen()));`);
      assert.equal(second.status, 0, second.stderr);
      assert.equal(second.stdout.trim(), "false", "a closed gate stays closed after the restart");
      const third = runGate(made, `g.setAgentComm(true);`);
      assert.equal(third.status, 0, third.stderr);
      const fourth = runGate(made, `process.stdout.write(String(g.isAgentCommOpen()));`);
      assert.equal(fourth.stdout.trim(), "true", "an opened gate stays open after the restart");
    } finally {
      rmSync(made, { recursive: true, force: true });
    }
  });

  const CLOSED = JSON.stringify({ externalAgents: false, closedAt: "2026-12-15T00:00:00.000Z", openedAt: null, inviteBatchAt: null, inviteCount: 0 });
  const OPENED = JSON.stringify({ externalAgents: true, closedAt: null, openedAt: "2026-12-15T00:00:00.000Z", inviteBatchAt: null, inviteCount: 0 });

  function runGateIn(cwd: string, tmp: string, body: string) {
    return runGate(cwd, body, { TMPDIR: tmp });
  }

  function oldFixed(tmp: string, body: string, mode = 0o700) {
    const d = join(tmp, DESK_STATE_DIR_NAME);
    mkdirSync(d, { mode: 0o700 });
    writeFileSync(join(d, "agent-gate.json"), body, { mode: 0o600 });
    chmodSync(d, mode);
    return d;
  }

  function oldPerProcess(tmp: string, body: string) {
    const parent = mkdtempSync(join(tmp, `${DESK_STATE_DIR_NAME}-`));
    chmodSync(parent, 0o700);
    const d = join(parent, DESK_STATE_DIR_NAME);
    mkdirSync(d, { mode: 0o700 });
    writeFileSync(join(d, "agent-gate.json"), body, { mode: 0o600 });
    return d;
  }

  for (const kind of ["fixed", "per-process"]) {
    it(`carries over a closed gate saved in the earlier ${kind} temp folder`, () => {
      const made = freshCwd(`carry-${kind}`);
      const tmp = freshCwd(`carry-tmp-${kind}`);
      try {
        if (kind === "fixed") oldFixed(tmp, CLOSED);
        else oldPerProcess(tmp, CLOSED);
        const res = runGateIn(made, tmp, `process.stdout.write(String(g.isAgentCommOpen()));`);
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout.trim(), "false", "a gate closed at the earlier location stays closed");
        // Saving afterwards writes the current folder, and a later process reads it there.
        const save = runGateIn(made, tmp, `g.noteInviteBatch(0);`);
        assert.equal(save.status, 0, save.stderr);
        assert.equal(readFileSync(join(made, DESK_STATE_DIR_NAME, "agent-gate.json"), "utf8").includes('"externalAgents":false'), true);
      } finally {
        rmSync(made, { recursive: true, force: true });
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  }

  it("keeps the gate closed when one earlier copy says closed and another says open", () => {
    const made = freshCwd("carry-mixed");
    const tmp = freshCwd("carry-mixed-tmp");
    try {
      oldFixed(tmp, OPENED);
      oldPerProcess(tmp, CLOSED);
      const res = runGateIn(made, tmp, `process.stdout.write(String(g.isAgentCommOpen()));`);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "false");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ignores an earlier closed gate in a folder others can read, or reached through a symlink", () => {
    for (const kind of ["open-mode", "symlink"]) {
      const made = freshCwd(`carry-bad-${kind}`);
      const tmp = freshCwd(`carry-bad-tmp-${kind}`);
      try {
        if (kind === "open-mode") {
          oldFixed(tmp, CLOSED, 0o755);
        } else {
          const real = join(tmp, "elsewhere");
          mkdirSync(real, { mode: 0o700 });
          writeFileSync(join(real, "agent-gate.json"), CLOSED, { mode: 0o600 });
          symlinkSync(real, join(tmp, DESK_STATE_DIR_NAME));
        }
        const res = runGateIn(made, tmp, `process.stdout.write(String(g.isAgentCommOpen()));`);
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout.trim(), "true", `${kind}: an earlier folder that fails its checks is not read`);
      } finally {
        rmSync(made, { recursive: true, force: true });
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it("lets the current folder decide once it exists, even when an earlier folder says closed", () => {
    const made = freshCwd("carry-current");
    const tmp = freshCwd("carry-current-tmp");
    try {
      oldFixed(tmp, CLOSED);
      const opened = runGateIn(made, tmp, `g.setAgentComm(true);`);
      assert.equal(opened.status, 0, opened.stderr);
      const res = runGateIn(made, tmp, `process.stdout.write(String(g.isAgentCommOpen()));`);
      assert.equal(res.stdout.trim(), "true", "the saved current state wins over the earlier folder");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reads an earlier closed gate when the current folder exists without a gate file", () => {
    const made = freshCwd("carry-empty-current");
    const tmp = freshCwd("carry-empty-current-tmp");
    try {
      oldFixed(tmp, CLOSED);
      mkdirSync(join(made, DESK_STATE_DIR_NAME), { mode: 0o700 });
      chmodSync(join(made, DESK_STATE_DIR_NAME), 0o700);
      const res = runGateIn(made, tmp, `process.stdout.write(String(g.isAgentCommOpen()));`);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "false", "an empty current folder does not hide the earlier closed gate");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  const dataPathUrl = () => JSON.stringify(pathToFileURL(fileURLToPath(new URL("./data-path.ts", import.meta.url))).href);
  const otherStoreSave = `const dp = await import(${dataPathUrl()}); dp.writeDeskFile(dp.deskStateFile("agent-waitlist.json"), "[]");`;

  it("keeps an earlier closed gate closed after another store made the current folder first", () => {
    const made = freshCwd("carry-other-store");
    const tmp = freshCwd("carry-other-store-tmp");
    try {
      oldFixed(tmp, CLOSED);
      const other = runGateIn(made, tmp, otherStoreSave);
      assert.equal(other.status, 0, other.stderr);
      assert.equal(lstatSync(join(made, DESK_STATE_DIR_NAME)).isDirectory(), true, "the other store made the folder");
      const res = runGateIn(made, tmp, `process.stdout.write(String(g.isAgentCommOpen()));`);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "false", "a fresh process still reads the gate as closed");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("saves a carried-over closed gate into the current folder, so it survives the earlier folder going away", () => {
    const made = freshCwd("carry-forward");
    const tmp = freshCwd("carry-forward-tmp");
    try {
      oldFixed(tmp, CLOSED);
      const first = runGateIn(made, tmp, `process.stdout.write(String(g.isAgentCommOpen()));`);
      assert.equal(first.stdout.trim(), "false");
      const saved = join(made, DESK_STATE_DIR_NAME, "agent-gate.json");
      assert.equal(readFileSync(saved, "utf8").includes('"externalAgents":false'), true, "the closed copy is now in the current folder");
      assert.equal(lstatSync(saved).mode & 0o777, 0o600);
      rmSync(join(tmp, DESK_STATE_DIR_NAME), { recursive: true, force: true });
      const second = runGateIn(made, tmp, otherStoreSave + `process.stdout.write(String(g.isAgentCommOpen()));`);
      assert.equal(second.status, 0, second.stderr);
      assert.equal(second.stdout.trim(), "false", "the closed gate outlives the earlier copy");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not save an earlier open gate into the current folder", () => {
    const made = freshCwd("carry-open-not-saved");
    const tmp = freshCwd("carry-open-not-saved-tmp");
    try {
      oldFixed(tmp, OPENED);
      const res = runGateIn(made, tmp, `process.stdout.write(String(g.isAgentCommOpen()));`);
      assert.equal(res.stdout.trim(), "true");
      assert.throws(() => lstatSync(join(made, DESK_STATE_DIR_NAME)), { code: "ENOENT" }, "reading an earlier open gate creates nothing");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  for (const kind of ["open-mode", "symlink"]) {
    it(`never bypasses a current folder that fails its checks (${kind}) and writes nothing into it`, () => {
      const made = freshCwd(`carry-unsafe-${kind}`);
      const tmp = freshCwd(`carry-unsafe-tmp-${kind}`);
      const other = freshCwd(`carry-unsafe-target-${kind}`);
      try {
        oldFixed(tmp, OPENED);
        const cur = join(made, DESK_STATE_DIR_NAME);
        if (kind === "open-mode") {
          mkdirSync(cur, { mode: 0o700 });
          chmodSync(cur, 0o755);
        } else {
          symlinkSync(other, cur);
        }
        const res = runGateIn(made, tmp, `process.stdout.write(String(g.isAgentCommOpen()));`);
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout.trim(), "false", "an unsafe current folder reads closed");
        assert.deepEqual(readdirSync(kind === "symlink" ? other : cur), [], "nothing was written into the unsafe folder");
      } finally {
        rmSync(made, { recursive: true, force: true });
        rmSync(tmp, { recursive: true, force: true });
        rmSync(other, { recursive: true, force: true });
      }
    });
  }

  it("ignores an earlier closed gate file that others can write, or that is a symlink", () => {
    for (const kind of ["group-writable", "world-writable", "symlink"]) {
      const made = freshCwd(`carry-file-${kind}`);
      const tmp = freshCwd(`carry-file-tmp-${kind}`);
      try {
        const dir = oldFixed(tmp, CLOSED);
        const file = join(dir, "agent-gate.json");
        if (kind === "symlink") {
          const real = join(tmp, "real-gate.json");
          writeFileSync(real, CLOSED, { mode: 0o600 });
          rmSync(file);
          symlinkSync(real, file);
        } else if (kind === "group-writable") {
          chmodSync(file, 0o620);
        } else {
          chmodSync(file, 0o602);
        }
        const res = runGateIn(made, tmp, `process.stdout.write(String(g.isAgentCommOpen()));`);
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout.trim(), "true", `${kind}: an earlier gate file that fails its checks is not read`);
      } finally {
        rmSync(made, { recursive: true, force: true });
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  // process.getuid is replaced in the child so only the named function sees a different owner id.
  // The folder and parent checks keep the real id, so only the file owner check is under test.
  const otherOwnerFor = (fn: string) =>
    `const realUid = process.getuid.bind(process); process.getuid = () => (new Error().stack.split(String.fromCharCode(10))[3] ?? "").includes("${fn}") ? realUid() + 1 : realUid();`;

  it("ignores an earlier closed gate file owned by someone else", () => {
    const made = freshCwd("carry-file-owner");
    const tmp = freshCwd("carry-file-owner-tmp");
    try {
      oldFixed(tmp, CLOSED);
      const res = runGateIn(made, tmp, otherOwnerFor("readEarlierFile") + `process.stdout.write(String(g.isAgentCommOpen()));`);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "true", "an earlier file with another owner is not read");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses a saved state file owned by someone else, and reads the same file with the real owner", () => {
    const made = freshCwd("state-file-owner");
    try {
      const body = [
        "const dp = await import(" + dataPathUrl() + ");",
        'const f = dp.deskStateFile("agent-gate.json");',
        'dp.writeDeskFile(f, "[]");',
        'let out = dp.readDeskFile(f) === "[]" ? "read" : "bad";',
        otherOwnerFor("readDeskFile"),
        'try { dp.readDeskFile(f); out += " readable"; } catch (e) { out += " " + e.message; }',
        "process.stdout.write(out);",
      ].join(" ");
      const res = runGate(made, body);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "read desk state file has the wrong owner");
    } finally {
      rmSync(made, { recursive: true, force: true });
    }
  });

  it("does not report a gate as open when opening it could not be saved", () => {
    const made = freshCwd("open-unsaved");
    try {
      const res = runGate(
        made,
        [
          'const fs = await import("node:fs");',
          "g.setAgentComm(false);",
          "fs.chmodSync(" + JSON.stringify(DESK_STATE_DIR_NAME) + ", 0o777);",
          'let name = "none";',
          "try { g.setAgentComm(true); } catch (e) { name = e.name; }",
          'process.stdout.write(name + " " + String(g.isAgentCommOpen()));',
        ].join(" "),
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "AgentGateSaveError false", "a failed open keeps the gate closed in this process");
    } finally {
      rmSync(made, { recursive: true, force: true });
    }
  });

  it("D1: fails closed when fallback dir becomes untrusted after cached OPEN", () => {
    const made = freshCwd("d1-untrusted");
    try {
      const res = runGate(
        made,
        [
          'const fs = await import("node:fs");',
          "g.setAgentComm(true);",
          "const before = g.isAgentCommOpen();",
          "fs.chmodSync(" + JSON.stringify(DESK_STATE_DIR_NAME) + ", 0o777);",
          "const after = g.isAgentCommOpen();",
          'process.stdout.write(String(before) + " " + String(after));',
        ].join(" "),
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "true false");
    } finally {
      rmSync(made, { recursive: true, force: true });
    }
  });

  it("D2: a close on a read-only durable folder is saved in place and is not overwritten by an OPEN file", () => {
    const made = freshCwd("d2-ro-close");
    const durable = freshCwd("d2-ro-durable");
    try {
      const res = runGate(
        made,
        [
          'const fs = await import("node:fs");',
          "const dp = await import(" + dataPathUrl() + ");",
          "g.setAgentComm(true);",
          "const durableFile = " + JSON.stringify(join(durable, "agent-gate.json")) + ";",
          "fs.chmodSync(durableFile, 0o400);",
          "fs.chmodSync(" + JSON.stringify(durable) + ", 0o500);",
          "const untrusted = dp.deskStateFallbackUntrusted();",
          "g.setAgentComm(false);",
          "const diskStillOpen = JSON.parse(fs.readFileSync(durableFile, 'utf8')).externalAgents;",
          "const after = g.isAgentCommOpen();",
          "fs.chmodSync(" + JSON.stringify(durable) + ", 0o700);",
          "fs.chmodSync(durableFile, 0o600);",
          'process.stdout.write(String(untrusted) + " " + String(diskStillOpen) + " " + String(after));',
        ].join(" "),
        { [dataDirSetting]: durable },
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "false false false", "the close reached the durable copy and stays closed");
    } finally {
      chmodSync(durable, 0o700);
      rmSync(durable, { recursive: true, force: true });
      rmSync(made, { recursive: true, force: true });
    }
  });

  // A valid saved durable copy still decides the gate when the private fallback folder is untrusted.
  function durableGate(dir: string, body: string) {
    writeFileSync(join(dir, "agent-gate.json"), body, { mode: 0o600 });
  }

  it("reads a durable OPEN gate while the private fallback folder is untrusted", () => {
    const made = freshCwd("dur-open-untrusted");
    const durable = freshCwd("dur-open-untrusted-data");
    try {
      durableGate(durable, OPENED);
      chmodSync(made, 0o777);
      const res = runGate(
        made,
        "const dp = await import(" + dataPathUrl() + "); process.stdout.write(String(dp.deskStateFallbackUntrusted()) + ' ' + String(g.isAgentCommOpen()));",
        { [dataDirSetting]: durable },
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "true true", "a valid durable OPEN copy decides over an untrusted fallback");
    } finally {
      chmodSync(made, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("keeps a durable CLOSED gate closed while the private fallback folder is untrusted", () => {
    const made = freshCwd("dur-closed-untrusted");
    const durable = freshCwd("dur-closed-untrusted-data");
    try {
      durableGate(durable, CLOSED);
      // An OPEN copy planted in the private fallback must not be read as authority.
      const cur = join(made, DESK_STATE_DIR_NAME);
      mkdirSync(cur, { mode: 0o700 });
      writeFileSync(join(cur, "agent-gate.json"), OPENED, { mode: 0o600 });
      chmodSync(cur, 0o777);
      const res = runGate(
        made,
        "const dp = await import(" + dataPathUrl() + "); process.stdout.write(String(dp.deskStateFallbackUntrusted()) + ' ' + String(g.isAgentCommOpen()));",
        { [dataDirSetting]: durable },
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "true false", "a durable CLOSED copy stays closed");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  for (const kind of ["no-durable-setting", "durable-missing", "durable-corrupt", "durable-unreadable"] as const) {
    it(`stays closed with an untrusted fallback and no valid durable copy (${kind}), even after OPEN was cached`, () => {
      const made = freshCwd("dur-invalid-" + kind);
      const durable = freshCwd("dur-invalid-data-" + kind);
      try {
        const durableFile = join(durable, "agent-gate.json");
        const steps = [
          'const fs = await import("node:fs");',
          "const dp = await import(" + dataPathUrl() + ");",
        ];
        if (kind !== "no-durable-setting") steps.push("g.setAgentComm(true);");
        else {
          // No durable folder: open into the private fallback while it is still trusted.
          steps.push("g.setAgentComm(true);");
        }
        steps.push("const cached = g.isAgentCommOpen();");
        if (kind === "durable-missing") steps.push("fs.rmSync(" + JSON.stringify(durableFile) + ");");
        if (kind === "durable-corrupt") steps.push("fs.writeFileSync(" + JSON.stringify(durableFile) + ", '{not json');");
        if (kind === "durable-unreadable") steps.push("fs.rmSync(" + JSON.stringify(durableFile) + "); fs.mkdirSync(" + JSON.stringify(durableFile) + ");");
        steps.push(
          "fs.chmodSync(" + JSON.stringify(made) + ", 0o777);",
          "const untrusted = dp.deskStateFallbackUntrusted();",
          "const after = g.isAgentCommOpen();",
          "fs.chmodSync(" + JSON.stringify(made) + ", 0o700);",
          'process.stdout.write(String(cached) + " " + String(untrusted) + " " + String(after));',
        );
        const res = runGate(made, steps.join(" "), kind === "no-durable-setting" ? {} : { [dataDirSetting]: durable });
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout.trim(), "true true false", kind + ": no valid durable copy means closed");
      } finally {
        chmodSync(made, 0o700);
        rmSync(made, { recursive: true, force: true });
        rmSync(durable, { recursive: true, force: true });
      }
    });
  }

  it("reports OPEN after reopening with a durable save while the private fallback folder is untrusted", () => {
    const made = freshCwd("dur-reopen-untrusted");
    const durable = freshCwd("dur-reopen-untrusted-data");
    try {
      const res = runGate(
        made,
        [
          'const fs = await import("node:fs");',
          "const dp = await import(" + dataPathUrl() + ");",
          "g.setAgentComm(false);",
          "const closed = g.isAgentCommOpen();",
          "fs.chmodSync(" + JSON.stringify(made) + ", 0o777);",
          "const untrusted = dp.deskStateFallbackUntrusted();",
          "const reopened = g.setAgentComm(true);",
          "const after = g.isAgentCommOpen();",
          "const saved = JSON.parse(fs.readFileSync(" + JSON.stringify(join(durable, "agent-gate.json")) + ", 'utf8')).externalAgents;",
          "const maintenance = g.agentGatePublic().maintenance;",
          "fs.chmodSync(" + JSON.stringify(made) + ", 0o700);",
          'process.stdout.write([closed, untrusted, reopened.externalAgents, after, saved, maintenance].map(String).join(" "));',
        ].join(" "),
        { [dataDirSetting]: durable },
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "false true true true true false", "reopen saved to the durable copy reports OPEN, not maintenance");
    } finally {
      chmodSync(made, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("saves a close in place on a read-only durable folder, and it stays closed after a restart with the fallback untrusted", () => {
    const made = freshCwd("dur-override-untrusted");
    const durable = freshCwd("dur-override-untrusted-data");
    const durableFile = join(durable, "agent-gate.json");
    try {
      const res = runGate(
        made,
        [
          'const fs = await import("node:fs");',
          "const dp = await import(" + dataPathUrl() + ");",
          "g.setAgentComm(true);",
          "fs.chmodSync(" + JSON.stringify(durableFile) + ", 0o400);",
          "fs.chmodSync(" + JSON.stringify(durable) + ", 0o500);",
          "try { g.setAgentComm(false); } catch { /* a close that cannot be saved is reported; it must still stay closed */ }",
          "fs.chmodSync(" + JSON.stringify(durable) + ", 0o700);",
          "fs.chmodSync(" + JSON.stringify(durableFile) + ", 0o600);",
          "const diskOpen = JSON.parse(fs.readFileSync(" + JSON.stringify(durableFile) + ", 'utf8')).externalAgents;",
          "fs.chmodSync(" + JSON.stringify(made) + ", 0o777);",
          "const untrusted = dp.deskStateFallbackUntrusted();",
          "const after = g.isAgentCommOpen();",
          "fs.chmodSync(" + JSON.stringify(made) + ", 0o700);",
          'process.stdout.write([diskOpen, untrusted, after].map(String).join(" "));',
        ].join(" "),
        { [dataDirSetting]: durable },
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "false true false", "the close reached the durable copy and stays closed");
      chmodSync(made, 0o777);
      const restart = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      chmodSync(made, 0o700);
      assert.equal(restart.status, 0, restart.stderr);
      assert.equal(restart.stdout.trim(), "false", "still closed after a restart");
    } finally {
      chmodSync(durable, 0o700);
      chmodSync(made, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  // A durable copy that other users could write or swap must not decide the gate, and a close must
  // survive a restart.
  function gateState(made: string, durable: string) {
    return runGate(
      made,
      "const dp = await import(" + dataPathUrl() + "); process.stdout.write(String(dp.deskStateFallbackUntrusted()) + ' ' + String(g.isAgentCommOpen()));",
      { [dataDirSetting]: durable },
    );
  }

  for (const fb of ["untrusted", "trusted"] as const) {
    it("case 1 (" + fb + " fallback): a private durable OPEN copy inside a folder others can write does not open the gate", () => {
      const made = freshCwd("case1-cwd-" + fb);
      const outer = freshCwd("case1-outer-" + fb);
      const durable = join(outer, "data");
      try {
        mkdirSync(durable, { mode: 0o700 });
        durableGate(durable, OPENED);
        chmodSync(outer, 0o777);
        if (fb === "untrusted") chmodSync(made, 0o777);
        const res = gateState(made, durable);
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout.trim(), (fb === "untrusted" ? "true" : "false") + " false");
      } finally {
        chmodSync(made, 0o700);
        chmodSync(outer, 0o700);
        rmSync(made, { recursive: true, force: true });
        rmSync(outer, { recursive: true, force: true });
      }
    });

    it("case 2 (" + fb + " fallback): a durable folder and gate file writable by anyone do not open the gate", () => {
      const made = freshCwd("case2-cwd-" + fb);
      const durable = freshCwd("case2-data-" + fb);
      try {
        writeFileSync(join(durable, "agent-gate.json"), OPENED, { mode: 0o666 });
        chmodSync(join(durable, "agent-gate.json"), 0o666);
        chmodSync(durable, 0o777);
        if (fb === "untrusted") chmodSync(made, 0o777);
        const res = gateState(made, durable);
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout.trim(), (fb === "untrusted" ? "true" : "false") + " false");
      } finally {
        chmodSync(made, 0o700);
        chmodSync(durable, 0o700);
        rmSync(made, { recursive: true, force: true });
        rmSync(durable, { recursive: true, force: true });
      }
    });

    it("case 2b (" + fb + " fallback): a durable folder writable by anyone with a private gate file does not open the gate", () => {
      const made = freshCwd("case2b-cwd-" + fb);
      const durable = freshCwd("case2b-data-" + fb);
      try {
        durableGate(durable, OPENED);
        chmodSync(durable, 0o777);
        if (fb === "untrusted") chmodSync(made, 0o777);
        const res = gateState(made, durable);
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout.trim(), (fb === "untrusted" ? "true" : "false") + " false");
      } finally {
        chmodSync(made, 0o700);
        chmodSync(durable, 0o700);
        rmSync(made, { recursive: true, force: true });
        rmSync(durable, { recursive: true, force: true });
      }
    });

    it("case 3 (" + fb + " fallback): a close while the durable folder is read-only is saved and stays closed after a restart", () => {
      const made = freshCwd("case3-cwd-" + fb);
      const durable = freshCwd("case3-data-" + fb);
      const df = join(durable, "agent-gate.json");
      try {
        const opened = runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
        assert.equal(opened.stdout.trim(), "true", opened.stderr);
        chmodSync(df, 0o400);
        chmodSync(durable, 0o500);
        if (fb === "untrusted") chmodSync(made, 0o777);
        const closed = runGate(
          made,
          'let name = "none"; try { g.setAgentComm(false); } catch (e) { name = e.name; } process.stdout.write(name + " " + String(g.isAgentCommOpen()));',
          { [dataDirSetting]: durable },
        );
        chmodSync(durable, 0o700);
        assert.equal(closed.status, 0, closed.stderr);
        assert.equal(closed.stdout.trim(), "none false", "the close is saved and reports closed");
        assert.equal(JSON.parse(readFileSync(df, "utf8")).externalAgents, false, "the durable copy now says closed");
        chmodSync(df, 0o600);
        const restart = gateState(made, durable);
        assert.equal(restart.status, 0, restart.stderr);
        assert.equal(restart.stdout.trim(), (fb === "untrusted" ? "true" : "false") + " false", "closed after the restart");
      } finally {
        chmodSync(durable, 0o700);
        chmodSync(made, 0o700);
        rmSync(made, { recursive: true, force: true });
        rmSync(durable, { recursive: true, force: true });
      }
    });

    for (const body of ["OPEN", "CLOSED"] as const) {
      it("a normal safe durable " + body + " copy decides the gate (" + fb + " fallback)", () => {
        const made = freshCwd("safe-dur-" + body + "-" + fb);
        const durable = freshCwd("safe-dur-data-" + body + "-" + fb);
        try {
          durableGate(durable, body === "OPEN" ? OPENED : CLOSED);
          if (fb === "untrusted") chmodSync(made, 0o777);
          const res = gateState(made, durable);
          assert.equal(res.status, 0, res.stderr);
          assert.equal(res.stdout.trim(), (fb === "untrusted" ? "true" : "false") + " " + (body === "OPEN" ? "true" : "false"));
        } finally {
          chmodSync(made, 0o700);
          rmSync(made, { recursive: true, force: true });
          rmSync(durable, { recursive: true, force: true });
        }
      });
    }
  }

  it("a durable folder reached through a symlink in a folder others can write does not open the gate", () => {
    const made = freshCwd("sym-cwd");
    const real = freshCwd("sym-real");
    const holder = freshCwd("sym-holder");
    try {
      durableGate(real, OPENED);
      symlinkSync(real, join(holder, "link"));
      chmodSync(holder, 0o777);
      chmodSync(made, 0o777);
      const res = gateState(made, join(holder, "link"));
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "true false");
    } finally {
      chmodSync(made, 0o700);
      chmodSync(holder, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(real, { recursive: true, force: true });
      rmSync(holder, { recursive: true, force: true });
    }
  });

  it("a symlinked durable gate file does not open the gate", () => {
    const made = freshCwd("symfile-cwd");
    const durable = freshCwd("symfile-data");
    const other = freshCwd("symfile-other");
    try {
      writeFileSync(join(other, "planted.json"), OPENED, { mode: 0o600 });
      symlinkSync(join(other, "planted.json"), join(durable, "agent-gate.json"));
      chmodSync(made, 0o777);
      const res = gateState(made, durable);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "true false");
    } finally {
      chmodSync(made, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("a durable gate file writable by others inside a private durable folder does not open the gate", () => {
    for (const fb of ["untrusted", "trusted"]) {
      const made = freshCwd("filemode-cwd-" + fb);
      const durable = freshCwd("filemode-data-" + fb);
      try {
        writeFileSync(join(durable, "agent-gate.json"), OPENED, { mode: 0o666 });
        chmodSync(join(durable, "agent-gate.json"), 0o666);
        if (fb === "untrusted") chmodSync(made, 0o777);
        const res = gateState(made, durable);
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout.trim(), (fb === "untrusted" ? "true" : "false") + " false", fb);
      } finally {
        chmodSync(made, 0o700);
        rmSync(made, { recursive: true, force: true });
        rmSync(durable, { recursive: true, force: true });
      }
    }
  });

  it("a durable folder that is itself a symlink does not open the gate", () => {
    const made = freshCwd("symdir-cwd");
    const real = freshCwd("symdir-real");
    const holder = freshCwd("symdir-holder");
    try {
      durableGate(real, OPENED);
      symlinkSync(real, join(holder, "link"));
      chmodSync(made, 0o777);
      const res = gateState(made, join(holder, "link"));
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "true false");
    } finally {
      chmodSync(made, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(real, { recursive: true, force: true });
      rmSync(holder, { recursive: true, force: true });
    }
  });

  it("a corrupt durable gate file stays closed even when the private fallback is trusted", () => {
    const made = freshCwd("corrupt-trusted-cwd");
    const durable = freshCwd("corrupt-trusted-data");
    try {
      writeFileSync(join(durable, "agent-gate.json"), "{not json", { mode: 0o600 });
      const res = gateState(made, durable);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "false false");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("a close that cannot reach a durable folder on a read-only file system is reported and stays closed in this process", (t) => {
    const probe = spawnSync("unshare", ["-Urm", "sh", "-c", "true"], { encoding: "utf8" });
    if (probe.status !== 0) {
      t.skip("needs unprivileged user namespaces to mount a read-only folder");
      return;
    }
    const made = freshCwd("rofs-cwd");
    const durable = freshCwd("rofs-data");
    try {
      const opened = runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(opened.stdout.trim(), "true", opened.stderr);
      const script =
        "const gate = await import(" + gateUrl() + "); let name = 'none'; try { gate.setAgentComm(false); } catch (e) { name = e.name; } process.stdout.write(name + ' ' + String(gate.isAgentCommOpen()));";
      const closed = spawnSync(
        "unshare",
        [
          "-Urm",
          "sh",
          "-c",
          'mount --bind "$1" "$1" && mount -o remount,ro,bind "$1" && shift && cd "$0" && exec "$@"',
          made,
          durable,
          process.execPath,
          "--experimental-strip-types",
          "--no-warnings",
          "--experimental-loader",
          hooks,
          "--input-type=module",
          "-e",
          script,
        ],
        { encoding: "utf8", timeout: 60_000, env: { ...childEnv(), [dataDirSetting]: durable } },
      );
      assert.equal(closed.status, 0, closed.stderr);
      assert.equal(closed.stdout.trim(), "AgentGateSaveError false", "the unsaved close is reported and stays closed");
      assert.equal(JSON.parse(readFileSync(join(durable, "agent-gate.json"), "utf8")).externalAgents, true, "the read-only durable copy is unchanged");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  // Crash points during the in-place close. The file is emptied before the new content is written,
  // so whatever a crash leaves behind (empty, or cut off before or after byte 19) is not valid gate
  // JSON and must read as closed, through every reader of the gate file.
  for (const cut of [0, 1, 10, 18, 19, 20, 30]) {
    it("a durable gate file cut off at byte " + cut + " during an in-place close reads as closed", () => {
      for (const fb of ["untrusted", "trusted"]) {
        const made = freshCwd("crash-" + cut + "-" + fb);
        const durable = freshCwd("crash-data-" + cut + "-" + fb);
        try {
          const closedBody = JSON.stringify({ externalAgents: false, closedAt: "2026-12-24T00:00:00.000Z", openedAt: null, inviteBatchAt: null, inviteCount: 0 });
          writeFileSync(join(durable, "agent-gate.json"), closedBody.slice(0, cut), { mode: 0o600 });
          // A private OPEN copy must not reopen the gate either.
          const cur = join(made, DESK_STATE_DIR_NAME);
          mkdirSync(cur, { mode: 0o700 });
          writeFileSync(join(cur, "agent-gate.json"), OPENED, { mode: 0o600 });
          if (fb === "untrusted") chmodSync(made, 0o777);
          const res = gateState(made, durable);
          assert.equal(res.status, 0, res.stderr);
          assert.equal(res.stdout.trim().split(" ")[1], "false", fb + " fallback, cut at " + cut);
        } finally {
          chmodSync(made, 0o700);
          rmSync(made, { recursive: true, force: true });
          rmSync(durable, { recursive: true, force: true });
        }
      }
    });
  }

  it("the in-place close empties the durable file before writing the closed content", () => {
    const src = readFileSync(new URL("./data-path.ts", import.meta.url), "utf8");
    const start = src.indexOf("export function overwriteDurableDeskFile");
    const body = src.slice(start, src.indexOf("\n}\n", start));
    const trunc = body.indexOf("ftruncateSync(fd, 0)");
    const write = body.indexOf("writeSync(fd, buf");
    assert.ok(trunc > 0 && write > 0 && trunc < write, "truncate to 0 comes before the write");
  });

  it("a durable gate file swapped by path after the in-place close opened it is never written to or emptied", () => {
    const made = freshCwd("swap-cwd");
    const durable = freshCwd("swap-data");
    const target = join(durable, "agent-gate.json");
    const kept = join(durable, "opened-copy.json");
    const planted = join(durable, "planted.json");
    // After the no-follow open of the gate file returns, replace the path with another file, before
    // the write handle is taken. Only the file that was opened and checked may be changed.
    const swapPreload = join(mkdtempSync(join(tmpdir(), "desk-swap-gate-file-")), "preload.mjs");
    writeFileSync(
      swapPreload,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const origOpen = fs.openSync;",
        "let swapped = false;",
        "fs.openSync = function (q, flags, ...rest) {",
        "  const fd = origOpen.call(this, q, flags, ...rest);",
        "  const reads = typeof flags === 'string' ? !/[wa+]/.test(flags) : ((flags ?? 0) & 3) === 0;",
        "  if (!swapped && reads && typeof q === 'string' && q === process.env.DESK_TEST_SWAP_TARGET) {",
        "    swapped = true;",
        "    fs.renameSync(process.env.DESK_TEST_SWAP_WITH, q);",
        "  }",
        "  return fd;",
        "};",
        "syncBuiltinESMExports();",
        "",
      ].join("\n"),
      { flag: "wx", mode: 0o600 },
    );
    try {
      writeFileSync(target, OPENED, { mode: 0o600 });
      linkSync(target, kept);
      writeFileSync(planted, OPENED, { mode: 0o600 });
      const closedBody = JSON.stringify({ externalAgents: false, closedAt: "2026-12-24T00:00:00.000Z", openedAt: null, inviteBatchAt: null, inviteCount: 0 });
      const script = "const dp = await import(" + dataPathUrl() + "); let name = 'none'; try { dp.overwriteDurableDeskFile('agent-gate.json', " + JSON.stringify(closedBody) + "); } catch (e) { name = e.name + ': ' + e.message; } process.stdout.write(name);";
      const env = { ...childEnv(), [dataDirSetting]: durable, DESK_TEST_SWAP_TARGET: target, DESK_TEST_SWAP_WITH: planted };
      const res = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--import", swapPreload, "--input-type=module", "-e", script],
        { encoding: "utf8", timeout: 60_000, cwd: made, env },
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(existsSync(planted), false, "the swap happened");
      assert.equal(readFileSync(target, "utf8"), OPENED, "the file swapped in by path is untouched");
      assert.equal(JSON.parse(readFileSync(kept, "utf8")).externalAgents, false, "the file that was opened and checked got the closed content");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  // Write failures that always run, without user namespaces: a preload makes every write fail with
  // the chosen error code.
  const failWritesPreload = (() => {
    // A private folder made by mkdtemp, and an exclusive create, so no other user can plant or
    // replace the preload file.
    const p = join(mkdtempSync(join(tmpdir(), "desk-fail-writes-")), "preload.mjs");
    writeFileSync(
      p,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const code = process.env.DESK_TEST_FAIL_WRITES;",
        "if (code) {",
        '  const fail = () => { const e = new Error(code + ": write failed"); e.code = code; throw e; };',
        '  for (const name of ["renameSync", "mkdirSync"]) {',
        "    const orig = fs[name];",
        "    fs[name] = function (...args) { fail(); return orig.apply(this, args); };",
        "  }",
        "  const origOpen = fs.openSync;",
        "  fs.openSync = function (p, flags, ...rest) {",
        '    const writes = typeof flags === "string" ? /[wa+]/.test(flags) : ((flags ?? 0) & 3) !== 0;',
        "    if (writes) fail();",
        "    return origOpen.call(this, p, flags, ...rest);",
        "  };",
        "  syncBuiltinESMExports();",
        "}",
        "",
      ].join("\n"),
      { flag: "wx", mode: 0o600 },
    );
    return p;
  })();

  function runGateFailing(cwd: string, body: string, durable: string, fail?: string) {
    const script = "const g = await import(" + gateUrl() + "); const fs = await import('node:fs'); " + body;
    const env: NodeJS.ProcessEnv = { ...childEnv(), [dataDirSetting]: durable };
    if (fail) env.DESK_TEST_FAIL_WRITES = fail;
    return spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--import", failWritesPreload, "--input-type=module", "-e", script],
      { encoding: "utf8", timeout: 60_000, cwd, env },
    );
  }

  const pendingMarker = (made: string) => join(made, DESK_STATE_DIR_NAME, "agent-gate-close-pending");

  for (const code of ["EROFS", "EACCES", "ENOSPC"] as const) {
    it("an unsaved close (" + code + " on every write) stays closed after a restart while writes still fail", () => {
      const made = freshCwd("unsaved-" + code);
      const durable = freshCwd("unsaved-data-" + code);
      try {
        const opened = runGateFailing(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", durable);
        assert.equal(opened.stdout.trim(), "true", opened.stderr);
        const closed = runGateFailing(
          made,
          'let name = "none"; try { g.setAgentComm(false); } catch (e) { name = e.name; } process.stdout.write(name + " " + String(g.isAgentCommOpen()));',
          durable,
          code,
        );
        assert.equal(closed.status, 0, closed.stderr);
        assert.equal(closed.stdout.trim(), "AgentGateSaveError false");
        const restart = runGateFailing(made, "process.stdout.write(String(g.isAgentCommOpen()));", durable, code);
        assert.equal(restart.status, 0, restart.stderr);
        assert.equal(restart.stdout.trim(), "false", "startup write check fails, so the gate stays closed");
      } finally {
        rmSync(made, { recursive: true, force: true });
        rmSync(durable, { recursive: true, force: true });
      }
    });
  }

  it("an unsaved close stays closed after a restart once storage recovered, when the private folder kept the pending marker", () => {
    const made = freshCwd("unsaved-recovered");
    const durable = freshCwd("unsaved-recovered-data");
    const df = join(durable, "agent-gate.json");
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      // Only the durable folder cannot be written, and its gate file is gone, so the close cannot be saved there.
      rmSync(df);
      chmodSync(durable, 0o500);
      const closed = runGate(
        made,
        'let name = "none"; try { g.setAgentComm(false); } catch (e) { name = e.name; } process.stdout.write(name + " " + String(g.isAgentCommOpen()));',
        { [dataDirSetting]: durable },
      );
      assert.equal(closed.stdout.trim(), "AgentGateSaveError false", closed.stderr);
      assert.equal(existsSync(pendingMarker(made)), true, "the pending-close marker is saved in the private folder");
      // Storage recovers before the restart, and the durable copy still says nothing: put back an OPEN copy.
      chmodSync(durable, 0o700);
      durableGate(durable, OPENED);
      const restart = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(restart.status, 0, restart.stderr);
      assert.equal(restart.stdout.trim(), "false", "the pending marker keeps the gate closed after the restart");
    } finally {
      chmodSync(durable, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("the retry saves a pending close once storage recovers, and clears the marker", () => {
    const made = freshCwd("retry-recovers");
    const durable = freshCwd("retry-recovers-data");
    const df = join(durable, "agent-gate.json");
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      const res = runGate(
        made,
        [
          "fs.rmSync(" + JSON.stringify(df) + ");",
          "fs.chmodSync(" + JSON.stringify(durable) + ", 0o500);",
          'let name = "none"; try { g.setAgentComm(false); } catch (e) { name = e.name; }',
          "fs.chmodSync(" + JSON.stringify(durable) + ", 0o700);",
          "await new Promise((done) => { const t0 = Date.now(); const iv = setInterval(() => { let saved = false; try { saved = JSON.parse(fs.readFileSync(" + JSON.stringify(df) + ", 'utf8')).externalAgents === false; } catch {} if (saved || Date.now() - t0 > 20000) { clearInterval(iv); done(); } }, 50); });",
          "let d = 'missing'; try { d = String(JSON.parse(fs.readFileSync(" + JSON.stringify(df) + ", 'utf8')).externalAgents); } catch {}",
          "const marker = fs.existsSync(" + JSON.stringify(pendingMarker(made)) + ");",
          'process.stdout.write([name, d, marker, g.isAgentCommOpen()].join(" "));',
        ].join(" "),
        { [dataDirSetting]: durable },
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "AgentGateSaveError false false false", "the retry saved the close to the durable copy");
    } finally {
      chmodSync(durable, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("a stale retry never overwrites a newer saved admin open", () => {
    const made = freshCwd("retry-stale");
    const durable = freshCwd("retry-stale-data");
    const df = join(durable, "agent-gate.json");
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      const res = runGate(
        made,
        [
          "fs.rmSync(" + JSON.stringify(df) + ");",
          "fs.chmodSync(" + JSON.stringify(durable) + ", 0o500);",
          'let name = "none"; try { g.setAgentComm(false); } catch (e) { name = e.name; }',
          "fs.chmodSync(" + JSON.stringify(durable) + ", 0o700);",
          'let opened = "none"; try { g.setAgentComm(true); } catch (e) { opened = e.name; }',
          "await new Promise((done) => { const t0 = Date.now(); const iv = setInterval(() => { if (Date.now() - t0 > 3500) { clearInterval(iv); done(); } }, 50); });",
          "const d = String(JSON.parse(fs.readFileSync(" + JSON.stringify(df) + ", 'utf8')).externalAgents);",
          "const marker = fs.existsSync(" + JSON.stringify(pendingMarker(made)) + ");",
          'process.stdout.write([name, opened, d, marker, g.isAgentCommOpen()].join(" "));',
        ].join(" "),
        { [dataDirSetting]: durable },
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "AgentGateSaveError none true false true", "the saved open stays open");
      const restart = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(restart.stdout.trim(), "true", "open after restart");
    } finally {
      chmodSync(durable, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("a failed startup write check keeps the gate closed until an admin open is saved", () => {
    const made = freshCwd("startup-ro");
    const durable = freshCwd("startup-ro-data");
    try {
      durableGate(durable, OPENED);
      chmodSync(durable, 0o500);
      const res = runGate(
        made,
        [
          'const fs = await import("node:fs");',
          "const first = g.isAgentCommOpen();",
          'let name = "none"; try { g.setAgentComm(true); } catch (e) { name = e.name; }',
          "const afterFailedOpen = g.isAgentCommOpen();",
          "fs.chmodSync(" + JSON.stringify(durable) + ", 0o700);",
          "const beforeSavedOpen = g.isAgentCommOpen();",
          "g.setAgentComm(true);",
          "const afterSavedOpen = g.isAgentCommOpen();",
          'process.stdout.write([first, name, afterFailedOpen, beforeSavedOpen, afterSavedOpen].join(" "));',
        ].join(" "),
        { [dataDirSetting]: durable },
      );
      assert.equal(res.status, 0, res.stderr);
      // The open while the durable folder is read-only is now reported as not saved, because the
      // private copy alone no longer counts as a saved open.
      assert.equal(res.stdout.trim(), "false AgentGateSaveError false false true", "closed until a saved admin open");
    } finally {
      chmodSync(durable, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("a single lock that closes agents reports an unsaved close, keeps the gate closed and saves the lock", () => {
    const made = freshCwd("lock-one-unsaved");
    const durable = freshCwd("lock-one-unsaved-data");
    const df = join(durable, "agent-gate.json");
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      const res = runGate(
        made,
        [
          "g.isAgentCommOpen();",
          "fs.rmSync(" + JSON.stringify(df) + ");",
          "fs.chmodSync(" + JSON.stringify(durable) + ", 0o500);",
          "const lock = await import(" + JSON.stringify(pathToFileURL(fileURLToPath(new URL("./lock-status.server.ts", import.meta.url))).href) + ");",
          "const out = lock.setOneLock('agents', true, 'system');",
          "const stillClosed = g.isAgentCommOpen();",
          "let savedLock = 'missing'; try { savedLock = String(JSON.parse(fs.readFileSync(" + JSON.stringify("s1r1us-desk-state/lock-status.json") + ", 'utf8')).locked.agents); } catch {}",
          'process.stdout.write([String(out.agentCloseUnsaved === true), String(stillClosed), savedLock].join(" "));',
        ].join(" "),
        { [dataDirSetting]: durable },
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "true false true", "the unsaved close is reported, the gate stays closed, and the lock is saved");
    } finally {
      chmodSync(durable, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("the master lock that closes agents reports an unsaved close, keeps the gate closed and saves the lock", () => {
    const made = freshCwd("lock-master-unsaved");
    const durable = freshCwd("lock-master-unsaved-data");
    const df = join(durable, "agent-gate.json");
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      const res = runGate(
        made,
        [
          "g.isAgentCommOpen();",
          "fs.rmSync(" + JSON.stringify(df) + ");",
          "fs.chmodSync(" + JSON.stringify(durable) + ", 0o500);",
          "const lock = await import(" + JSON.stringify(pathToFileURL(fileURLToPath(new URL("./lock-status.server.ts", import.meta.url))).href) + ");",
          "const out = lock.applyMaster(true, 'system');",
          "const stillClosed = g.isAgentCommOpen();",
          "let savedLock = 'missing'; try { savedLock = String(JSON.parse(fs.readFileSync(" + JSON.stringify("s1r1us-desk-state/lock-status.json") + ", 'utf8')).locked.agents); } catch {}",
          'process.stdout.write([String(out.agentCloseUnsaved === true), String(stillClosed), savedLock].join(" "));',
        ].join(" "),
        { [dataDirSetting]: durable },
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "true false true", "the unsaved close is reported, the gate stays closed, and the lock is saved");
    } finally {
      chmodSync(durable, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("the lock route replies not saved, with the exact message, when a lock closed agents but the close was not saved", () => {
    const rpc = readFileSync(new URL("./desk-rpc.ts", import.meta.url), "utf8");
    const start = rpc.indexOf("export const setLockStatus");
    const body = rpc.slice(start, rpc.indexOf("\n});", start));
    assert.match(body, /return lockReply\(setOneLock\(/);
    assert.match(body, /return lockReply\(applyMaster\(/);
    assert.match(body, /ok: false as const, error: AGENT_CLOSE_UNSAVED/);
    const server = readFileSync(new URL("./lock-status.server.ts", import.meta.url), "utf8");
    assert.ok(server.includes('export const AGENT_CLOSE_UNSAVED = "The agent close was not saved to every copy";'));
  });

  it("setAgentGate reports a gate change that was not saved, with the gate as it is now", () => {
    const rpc = readFileSync(new URL("./desk-rpc.ts", import.meta.url), "utf8");
    const start = rpc.indexOf("export const setAgentGate");
    const body = rpc.slice(start, rpc.indexOf("\n});", start));
    assert.match(body, /catch \(err\) \{\s*if \(\(err as Error\)\?\.name !== "AgentGateSaveError"\) throw err;/);
    assert.match(body, /ok: false as const,\s*error: "The gate change was not saved to every copy",\s*gate: \{ \.\.\.peekAgentGate\(\), public: agentGatePublic\(\) \}/);
  });

  it("the admin gate panel and the lock panel update the shown state from a not-saved reply", () => {
    const gateUi = readFileSync(new URL("../../components/admin-controls.tsx", import.meta.url), "utf8");
    const g = gateUi.slice(gateUi.indexOf("async function toggleAgents"), gateUi.indexOf("async function toggleBoard"));
    assert.match(g, /if \(!res\.ok \|\| !res\.gate\) \{[\s\S]*if \(res\.gate\) \{\s*setAgentGateState\(res\.gate\);/);
    const lockUi = readFileSync(new URL("../../components/lock3d-status.tsx", import.meta.url), "utf8");
    const hits = lockUi.match(/if \(!res\.ok \|\| !res\.lock\) \{\s*setErr\([^)]*\);\s*(\/\/[^\n]*\n\s*)?if \(res\.lock\) setLock\(res\.lock\);/g) ?? [];
    assert.equal(hits.length, 2, "both lock panels update from a not-saved reply");
  });

  // Durable gate-file writes fail, but the durable folder still accepts new files: a preload makes
  // every write that targets agent-gate.json (its temp file, its rename, or the file itself) fail.
  const failGateFilePreload = (() => {
    // A private folder made by mkdtemp, and an exclusive create, so no other user can plant or
    // replace the preload file.
    const p = join(mkdtempSync(join(tmpdir(), "desk-fail-gate-file-")), "preload.mjs");
    writeFileSync(
      p,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        "if (process.env.DESK_TEST_FAIL_GATE_FILE) {",
        "  // A write handle taken through /proc/self/fd names the opened file, so match its target.",
        "  const target = (x) => { const m = typeof x === 'string' && /^\\/proc\\/self\\/fd\\/(\\d+)$/.exec(x); if (!m) return x; try { return fs.readlinkSync('/proc/self/fd/' + m[1]); } catch { return x; } };",
        "  const hit = (x) => typeof x === 'string' && /(^|\\/)\\.?agent-gate\\.json(\\.|$)/.test(target(x));",
        "  const fail = () => { const e = new Error('EACCES: gate file write failed'); e.code = 'EACCES'; throw e; };",
        "  const origRename = fs.renameSync;",
        "  fs.renameSync = function (a, b, ...rest) { if (hit(String(b))) fail(); return origRename.call(this, a, b, ...rest); };",
        "  const origOpen = fs.openSync;",
        "  fs.openSync = function (q, flags, ...rest) {",
        "    const writes = typeof flags === 'string' ? /[wa+]/.test(flags) : ((flags ?? 0) & 3) !== 0;",
        "    if (writes && hit(String(q))) fail();",
        "    return origOpen.call(this, q, flags, ...rest);",
        "  };",
        "  syncBuiltinESMExports();",
        "}",
        "",
      ].join("\n"),
      { flag: "wx", mode: 0o600 },
    );
    return p;
  })();

  function runGateFileFailing(cwd: string, body: string, durable: string, fail: boolean) {
    const script = "const g = await import(" + gateUrl() + "); const fs = await import('node:fs'); " + body;
    const env: NodeJS.ProcessEnv = { ...childEnv(), [dataDirSetting]: durable };
    if (fail) env.DESK_TEST_FAIL_GATE_FILE = "1";
    return spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--import", failGateFilePreload, "--input-type=module", "-e", script],
      { encoding: "utf8", timeout: 60_000, cwd, env },
    );
  }

  const durableMarker = (durable: string) => join(durable, "agent-gate-close-pending");
  const lockImport = "const lock = await import(" + JSON.stringify(pathToFileURL(fileURLToPath(new URL("./lock-status.server.ts", import.meta.url)))) + ");";

  it("with an untrusted private folder, an unsaved close is recorded in the durable folder and stays closed after a restart", () => {
    const made = freshCwd("durmarker");
    const durable = freshCwd("durmarker-data");
    try {
      durableGate(durable, OPENED);
      chmodSync(made, 0o777);
      const closed = runGateFileFailing(
        made,
        'let name = "none"; try { g.setAgentComm(false); } catch (e) { name = e.name; } process.stdout.write(name + " " + String(g.isAgentCommOpen()));',
        durable,
        true,
      );
      assert.equal(closed.status, 0, closed.stderr);
      assert.equal(closed.stdout.trim(), "AgentGateSaveError false", "the unsaved close is reported and stays closed");
      assert.equal(JSON.parse(readFileSync(join(durable, "agent-gate.json"), "utf8")).externalAgents, true, "the durable gate file still says OPEN");
      assert.equal(existsSync(durableMarker(durable)), true, "the pending-close marker is in the durable folder");
      assert.equal(existsSync(pendingMarker(made)), false, "nothing was written to the untrusted private folder");
      const restart = runGateFileFailing(made, "process.stdout.write(String(g.isAgentCommOpen()));", durable, false);
      assert.equal(restart.status, 0, restart.stderr);
      assert.equal(restart.stdout.trim(), "false", "the durable pending-close marker keeps the gate closed after the restart");
      // A saved admin open clears the marker, and the gate opens and stays open after a restart.
      const opened = runGateFileFailing(made, 'let name = "none"; try { g.setAgentComm(true); } catch (e) { name = e.name; } process.stdout.write(name + " " + String(g.isAgentCommOpen()));', durable, false);
      assert.equal(opened.stdout.trim(), "none true", opened.stderr);
      assert.equal(existsSync(durableMarker(durable)), false, "the saved open cleared the durable marker");
      const again = runGateFileFailing(made, "process.stdout.write(String(g.isAgentCommOpen()));", durable, false);
      assert.equal(again.stdout.trim(), "true", "open after the saved admin open and a restart");
    } finally {
      chmodSync(made, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  for (const which of ["single", "master"] as const) {
    it("with an untrusted private folder, the " + which + " lock's unsaved agent close is recorded in the durable folder and stays closed after a restart", () => {
      const made = freshCwd("lock-durmarker-" + which);
      const durable = freshCwd("lock-durmarker-data-" + which);
      try {
        durableGate(durable, OPENED);
        chmodSync(made, 0o777);
        const call = which === "single" ? "lock.setOneLock('agents', true, 'system')" : "lock.applyMaster(true, 'system')";
        const closed = runGateFileFailing(
          made,
          "g.isAgentCommOpen(); " + lockImport + " const out = " + call + "; process.stdout.write(String(out.agentCloseUnsaved === true) + ' ' + String(g.isAgentCommOpen()));",
          durable,
          true,
        );
        assert.equal(closed.status, 0, closed.stderr);
        assert.equal(closed.stdout.trim(), "true false", "the lock reports the unsaved close and the gate stays closed");
        assert.equal(existsSync(durableMarker(durable)), true, "the pending-close marker is in the durable folder");
        const restart = runGateFileFailing(made, "process.stdout.write(String(g.isAgentCommOpen()));", durable, false);
        assert.equal(restart.status, 0, restart.stderr);
        assert.equal(restart.stdout.trim(), "false", "the durable pending-close marker keeps the gate closed after the restart");
      } finally {
        chmodSync(made, 0o700);
        rmSync(made, { recursive: true, force: true });
        rmSync(durable, { recursive: true, force: true });
      }
    });
  }

  it("when neither folder accepts any write, nothing is recorded, and the admin is still told the close was not saved", () => {
    const made = freshCwd("nomarker");
    const durable = freshCwd("nomarker-data");
    try {
      durableGate(durable, OPENED);
      const closed = runGateFailing(
        made,
        'let name = "none"; try { g.setAgentComm(false); } catch (e) { name = e.name; } process.stdout.write(name + " " + String(g.isAgentCommOpen()));',
        durable,
        "EROFS",
      );
      assert.equal(closed.status, 0, closed.stderr);
      assert.equal(closed.stdout.trim(), "AgentGateSaveError false", "the admin is told the close was not saved");
      assert.equal(existsSync(pendingMarker(made)), false);
      assert.equal(existsSync(durableMarker(durable)), false);
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  for (const where of ["private", "durable"] as const) {
    for (const kind of ["symlink", "folder"] as const) {
      it("a " + where + " pending-close marker that is a " + kind + " keeps the gate closed, and a saved admin open clears it", () => {
        const made = freshCwd("badmarker-" + where + "-" + kind);
        const durable = freshCwd("badmarker-data-" + where + "-" + kind);
        try {
          durableGate(durable, OPENED);
          const priv = join(made, DESK_STATE_DIR_NAME);
          mkdirSync(priv, { mode: 0o700 });
          const marker = where === "private" ? pendingMarker(made) : durableMarker(durable);
          if (kind === "symlink") symlinkSync(join(durable, "agent-gate.json"), marker);
          else mkdirSync(marker, { mode: 0o700 });
          const env = { [dataDirSetting]: durable };
          const first = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", env);
          assert.equal(first.status, 0, first.stderr);
          assert.equal(first.stdout.trim(), "false", "a marker that is not a trusted regular file keeps the gate closed");
          const opened = runGate(made, 'let name = "none"; try { g.setAgentComm(true); } catch (e) { name = e.name; } process.stdout.write(name + " " + String(g.isAgentCommOpen()));', env);
          assert.equal(opened.status, 0, opened.stderr);
          assert.equal(opened.stdout.trim(), "none true", "the saved admin open clears the marker and opens the gate");
          assert.equal(existsSync(marker) && !existsSync(join(durable, "agent-gate.json")), false);
          const restart = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", env);
          assert.equal(restart.stdout.trim(), "true", "open after a restart");
        } finally {
          rmSync(made, { recursive: true, force: true });
          rmSync(durable, { recursive: true, force: true });
        }
      });
    }
  }

  it("a pending-close marker folder that cannot be removed keeps the gate closed, and the admin open is reported as not saved", () => {
    const made = freshCwd("stuckmarker");
    const durable = freshCwd("stuckmarker-data");
    try {
      durableGate(durable, OPENED);
      mkdirSync(durableMarker(durable), { mode: 0o700 });
      writeFileSync(join(durableMarker(durable), "kept"), "x", { mode: 0o600 });
      const env = { [dataDirSetting]: durable };
      const opened = runGate(made, 'let name = "none"; try { g.setAgentComm(true); } catch (e) { name = e.name; } process.stdout.write(name + " " + String(g.isAgentCommOpen()));', env);
      assert.equal(opened.status, 0, opened.stderr);
      assert.equal(opened.stdout.trim(), "AgentGateSaveError false", "the admin is told, and the gate stays closed");
      const restart = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", env);
      assert.equal(restart.stdout.trim(), "false");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("a valid durable OPEN with no pending-close marker in either folder still opens, with a trusted or untrusted private folder", () => {
    for (const untrusted of [false, true]) {
      const made = freshCwd("nomarker-open-" + untrusted);
      const durable = freshCwd("nomarker-open-data-" + untrusted);
      try {
        durableGate(durable, OPENED);
        if (untrusted) chmodSync(made, 0o777);
        const res = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout.trim(), "true", "untrusted private folder: " + untrusted);
      } finally {
        chmodSync(made, 0o700);
        rmSync(made, { recursive: true, force: true });
        rmSync(durable, { recursive: true, force: true });
      }
    }
  });

  // Durable gate-file writes fail, but only in the durable folder: the private copy can still be
  // written. Used to check an open whose durable write fails while the private copy is saved.
  const failDurableGatePreload = (() => {
    const p = join(mkdtempSync(join(tmpdir(), "desk-fail-durable-gate-")), "preload.mjs");
    writeFileSync(
      p,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        "if (process.env.DESK_TEST_FAIL_GATE_FILE) {",
        "  const target = (x) => { const m = typeof x === 'string' && /^\\/proc\\/self\\/fd\\/(\\d+)$/.exec(x); if (!m) return x; try { return fs.readlinkSync('/proc/self/fd/' + m[1]); } catch { return x; } };",
        "  const hit = (x) => typeof x === 'string' && target(x).startsWith(process.env.DESK_TEST_FAIL_DIR + '/') && /(^|\\/)\\.?agent-gate\\.json(\\.|$)/.test(target(x));",
        "  const fail = () => { const e = new Error('EACCES: gate file write failed'); e.code = 'EACCES'; throw e; };",
        "  const origRename = fs.renameSync;",
        "  fs.renameSync = function (a, b, ...rest) { if (hit(String(b))) fail(); return origRename.call(this, a, b, ...rest); };",
        "  const origOpen = fs.openSync;",
        "  fs.openSync = function (q, flags, ...rest) {",
        "    const writes = typeof flags === 'string' ? /[wa+]/.test(flags) : ((flags ?? 0) & 3) !== 0;",
        "    if (writes && hit(String(q))) fail();",
        "    return origOpen.call(this, q, flags, ...rest);",
        "  };",
        "  syncBuiltinESMExports();",
        "}",
        "",
      ].join("\n"),
      { flag: "wx", mode: 0o600 },
    );
    return p;
  })();

  function runDurableGateFailing(cwd: string, body: string, durable: string, fail: boolean) {
    const script = "const g = await import(" + gateUrl() + "); const fs = await import('node:fs'); " + body;
    const env: NodeJS.ProcessEnv = { ...childEnv(), [dataDirSetting]: durable };
    if (fail) {
      env.DESK_TEST_FAIL_GATE_FILE = "1";
      env.DESK_TEST_FAIL_DIR = durable;
    }
    return spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--import", failDurableGatePreload, "--input-type=module", "-e", script],
      { encoding: "utf8", timeout: 60_000, cwd, env },
    );
  }

  const openAttempt = (priv: string, durable: string) =>
    [
      "const rd = (p) => { try { return String(JSON.parse(fs.readFileSync(p, 'utf8')).externalAgents); } catch { return 'missing'; } };",
      'let name = "none"; let ret = ""; try { ret = String(g.setAgentComm(true).externalAgents); } catch (e) { name = e.name; }',
      "let notices = 0; try { notices = (fs.readFileSync(" + JSON.stringify(join(priv, "go-live-notices.json")) + ", 'utf8').match(/External AI communication OPEN/g) || []).length; } catch {}",
      'process.stdout.write([name, ret, String(g.isAgentCommOpen()), "durable=" + rd(' + JSON.stringify(join(durable, "agent-gate.json")) + '), "private=" + rd(' + JSON.stringify(join(priv, "agent-gate.json")) + '), "openNotices=" + notices].join(" "));',
    ].join(" ");

  it("an open whose durable write fails while the private copy is saved is reported not saved, posts no OPEN notice, and stays closed after a restart", () => {
    const made = freshCwd("open-unsaved");
    const durable = freshCwd("open-unsaved-data");
    const priv = join(made, DESK_STATE_DIR_NAME);
    try {
      assert.equal(runDurableGateFailing(made, "g.setAgentComm(false); process.stdout.write(String(g.isAgentCommOpen()));", durable, false).stdout.trim(), "false");
      const opened = runDurableGateFailing(made, openAttempt(priv, durable), durable, true);
      assert.equal(opened.status, 0, opened.stderr);
      assert.equal(opened.stdout.trim(), "AgentGateSaveError  false durable=false private=false openNotices=0", "the open is not saved, nothing is announced, and the private copy stays closed");
      const restart = runDurableGateFailing(made, "process.stdout.write(String(g.isAgentCommOpen()));", durable, false);
      assert.equal(restart.stdout.trim(), "false", "closed after a restart");
      // Once the durable copy can be written, an admin open works and is announced.
      const ok = runDurableGateFailing(made, openAttempt(priv, durable), durable, false);
      assert.equal(ok.stdout.trim(), "none true true durable=true private=true openNotices=1", ok.stderr);
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("a close still works as before when the durable gate file cannot be written but the private copy can", () => {
    const made = freshCwd("close-durable-fails");
    const durable = freshCwd("close-durable-fails-data");
    try {
      assert.equal(runDurableGateFailing(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", durable, false).stdout.trim(), "true");
      const closed = runDurableGateFailing(
        made,
        'let name = "none"; try { g.setAgentComm(false); } catch (e) { name = e.name; } process.stdout.write(name + " " + String(g.isAgentCommOpen()) + " " + String(fs.existsSync(' + JSON.stringify(pendingMarker(made)) + ')));',
        durable,
        true,
      );
      assert.equal(closed.status, 0, closed.stderr);
      assert.equal(closed.stdout.trim(), "AgentGateSaveError false true", "the unsaved close is reported, stays closed, and is recorded by the pending marker");
      const restart = runDurableGateFailing(made, "process.stdout.write(String(g.isAgentCommOpen()));", durable, false);
      assert.equal(restart.stdout.trim(), "false", "closed after a restart");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("P3: deskStateParentIsSafe rejects a parent folder owned by another non-root user", () => {
    const made = freshCwd("p3-parent-owner");
    try {
      const res = runGate(
        made,
        [
          "const dp = await import(" + dataPathUrl() + ");",
          "const ok = dp.deskStateParentIsSafe();",
          otherOwnerFor("deskStateParentIsSafe"),
          "const bad = dp.deskStateParentIsSafe();",
          'process.stdout.write(String(ok) + " " + String(bad));',
        ].join(" "),
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "true false");
    } finally {
      rmSync(made, { recursive: true, force: true });
    }
  });

  const barUrl = () => JSON.stringify(pathToFileURL(fileURLToPath(new URL("./agent-bar.ts", import.meta.url))).href);
  const persistUrl = () => JSON.stringify(pathToFileURL(fileURLToPath(new URL("./tape-persist.ts", import.meta.url))).href);
  const waitlistUrl = () => JSON.stringify(pathToFileURL(fileURLToPath(new URL("./agent-waitlist.ts", import.meta.url))).href);
  const wagerUrl = () => JSON.stringify(pathToFileURL(fileURLToPath(new URL("./board-wager.ts", import.meta.url))).href);

  it("P1: carries over agent-bars.json from an earlier temp folder and saves it to the current folder", () => {
    const made = freshCwd("p1-bars");
    const tmp = freshCwd("p1-bars-tmp");
    try {
      const d = join(tmp, DESK_STATE_DIR_NAME);
      mkdirSync(d, { mode: 0o700 });
      const body = JSON.stringify({
        rows: [{ id: "b1", at: "2026-12-20T00:00:00.000Z", name: "rogue-owl", handle: "@rogue", kind: "bot", ip: "198.51.100.7", reason: "abuse", forever: true }],
        strikes: { "198.51.100.7": 3 },
      });
      writeFileSync(join(d, "agent-bars.json"), body, { mode: 0o600 });
      const first = runGateIn(made, tmp, "const b = await import(" + barUrl() + "); process.stdout.write(String(b.isBarredName('rogue-owl')));");
      assert.equal(first.status, 0, first.stderr);
      assert.equal(first.stdout.trim(), "true");
      rmSync(d, { recursive: true, force: true });
      const second = runGateIn(made, tmp, "const b = await import(" + barUrl() + "); process.stdout.write(String(b.isBarredName('rogue-owl')));");
      assert.equal(second.status, 0, second.stderr);
      assert.equal(second.stdout.trim(), "true");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("P1: carries over desk-pull-pause.json and desk-tape-freeze from an earlier temp folder", () => {
    for (const kind of ["pause-json", "freeze-flag"] as const) {
      const made = freshCwd("p1-" + kind);
      const tmp = freshCwd("p1-" + kind + "-tmp");
      try {
        const d = join(tmp, DESK_STATE_DIR_NAME);
        mkdirSync(d, { mode: 0o700 });
        if (kind === "pause-json") {
          writeFileSync(join(d, "desk-pull-pause.json"), JSON.stringify({ paused: true, pausedAt: "2026-12-20T00:00:00.000Z", resumedAt: null }), { mode: 0o600 });
        } else {
          writeFileSync(join(d, "desk-tape-freeze"), "1", { mode: 0o600 });
        }
        const first = runGateIn(made, tmp, "const p = await import(" + persistUrl() + "); process.stdout.write(String(p.pullPauseState().paused) + ' ' + String(p.isTapeFrozen()));");
        assert.equal(first.status, 0, first.stderr);
        assert.equal(first.stdout.trim(), "true true");
        rmSync(d, { recursive: true, force: true });
        const second = runGateIn(made, tmp, "const p = await import(" + persistUrl() + "); process.stdout.write(String(p.pullPauseState().paused));");
        assert.equal(second.status, 0, second.stderr);
        assert.equal(second.stdout.trim(), "true");
      } finally {
        rmSync(made, { recursive: true, force: true });
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it("P2: orders earlier state copies newest-first so newer per-process state wins over an older fixed copy", () => {
    const made = freshCwd("p2-order");
    const tmp = freshCwd("p2-order-tmp");
    try {
      const fixedDir = join(tmp, DESK_STATE_DIR_NAME);
      mkdirSync(fixedDir, { mode: 0o700 });
      const oldFile = join(fixedDir, "agent-waitlist.json");
      writeFileSync(oldFile, JSON.stringify({ rows: [{ name: "OldFixedBot", kind: "bot", handle: null, at: "2026-12-01T00:00:00.000Z", invitedAt: null, inviteId: null, mandate: true, ossSupport: false, goLiveNotice: true }] }), { mode: 0o600 });
      const older = new Date(Date.now() - 600_000);
      utimesSync(oldFile, older, older);

      const parent = mkdtempSync(join(tmp, DESK_STATE_DIR_NAME + "-"));
      chmodSync(parent, 0o700);
      const inner = join(parent, DESK_STATE_DIR_NAME);
      mkdirSync(inner, { mode: 0o700 });
      const newFile = join(inner, "agent-waitlist.json");
      writeFileSync(newFile, JSON.stringify({ rows: [{ name: "NewerProcBot", kind: "bot", handle: null, at: "2026-12-20T00:00:00.000Z", invitedAt: null, inviteId: null, mandate: true, ossSupport: false, goLiveNotice: true }] }), { mode: 0o600 });
      const newer = new Date(Date.now() - 10_000);
      utimesSync(newFile, newer, newer);

      const res = runGateIn(
        made,
        tmp,
        [
          "const dp = await import(" + dataPathUrl() + ");",
          "const wl = await import(" + waitlistUrl() + ");",
          "const raw = dp.readEarlierDeskState('agent-waitlist.json');",
          "const names = wl.waitlistAdmin().rows.map((r) => r.name);",
          "process.stdout.write(JSON.stringify({ firstIsNewer: raw[0].includes('NewerProcBot'), hasNewer: names.includes('NewerProcBot'), hasOld: names.includes('OldFixedBot') }));",
        ].join(" "),
      );
      assert.equal(res.status, 0, res.stderr);
      assert.deepEqual(JSON.parse(res.stdout.trim()), { firstIsNewer: true, hasNewer: true, hasOld: false });
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("T2: carries over agent-waitlist.json from an earlier temp folder and saves it to the current folder", () => {
    const made = freshCwd("t2-waitlist");
    const tmp = freshCwd("t2-waitlist-tmp");
    try {
      const d = join(tmp, DESK_STATE_DIR_NAME);
      mkdirSync(d, { mode: 0o700 });
      writeFileSync(
        join(d, "agent-waitlist.json"),
        JSON.stringify({ rows: [{ name: "MigratedOwl", kind: "bot", handle: "@migrated", at: "2026-12-20T00:00:00.000Z", invitedAt: null, inviteId: null, mandate: true, ossSupport: true, goLiveNotice: true }] }),
        { mode: 0o600 },
      );
      const first = runGateIn(made, tmp, "const wl = await import(" + waitlistUrl() + "); process.stdout.write(String(wl.waitlistAdmin().rows.some((r) => r.name === 'MigratedOwl')));");
      assert.equal(first.status, 0, first.stderr);
      assert.equal(first.stdout.trim(), "true");
      rmSync(d, { recursive: true, force: true });
      const second = runGateIn(made, tmp, "const wl = await import(" + waitlistUrl() + "); process.stdout.write(String(wl.waitlistAdmin().rows.some((r) => r.name === 'MigratedOwl')));");
      assert.equal(second.status, 0, second.stderr);
      assert.equal(second.stdout.trim(), "true");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("T2: carries over board-wager.json from an earlier temp folder and saves it to the current folder", () => {
    const made = freshCwd("t2-wager");
    const tmp = freshCwd("t2-wager-tmp");
    try {
      const d = join(tmp, DESK_STATE_DIR_NAME);
      mkdirSync(d, { mode: 0o700 });
      writeFileSync(
        join(d, "board-wager.json"),
        JSON.stringify({ live: false, pausedAt: "2026-12-20T00:00:00.000Z", bets: [], rounds: [], sleeves: { "migrated-bot": { cashUsd: 7777 } } }),
        { mode: 0o600 },
      );
      const first = runGateIn(made, tmp, "const bw = await import(" + wagerUrl() + "); process.stdout.write(String(bw.wagerSleeve('migrated-bot').cashUsd) + ' ' + String(bw.wagerAdmin().live));");
      assert.equal(first.status, 0, first.stderr);
      assert.equal(first.stdout.trim(), "7777 false");
      rmSync(d, { recursive: true, force: true });
      const second = runGateIn(made, tmp, "const bw = await import(" + wagerUrl() + "); process.stdout.write(String(bw.wagerSleeve('migrated-bot').cashUsd) + ' ' + String(bw.wagerAdmin().live));");
      assert.equal(second.status, 0, second.stderr);
      assert.equal(second.stdout.trim(), "7777 false");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("leaves no folder in the temp dir when a process starts, saves and exits", () => {
    const made = freshCwd("no-temp");
    const tmp = freshCwd("no-temp-tmp");
    try {
      const a = runGateIn(made, tmp, `g.setAgentComm(false);`);
      assert.equal(a.status, 0, a.stderr);
      const b = runGateIn(made, tmp, `process.stdout.write(String(g.isAgentCommOpen()));`);
      assert.equal(b.stdout.trim(), "false");
      assert.deepEqual(readdirSync(tmp), [], "no per-process folder is left in the temp dir");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("a fresh start with nothing saved still uses the default open gate", () => {
    const made = freshCwd("fresh");
    try {
      const res = runGate(made, `process.stdout.write(String(g.isAgentCommOpen()));`);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "true");
    } finally {
      rmSync(made, { recursive: true, force: true });
    }
  });

  for (const mask of [0o027, 0o077, 0o277, 0o377]) {
    it(`saves and restores a closed gate under umask 0${mask.toString(8)}`, () => {
      const made = freshCwd(`umask${mask.toString(8)}`);
      try {
        const oct = `0o${mask.toString(8)}`;
        const first = runGate(
          made,
          `process.umask(${oct}); g.setAgentComm(false); process.stdout.write(String(g.isAgentCommOpen()));`,
        );
        assert.equal(first.status, 0, first.stderr);
        assert.equal(first.stdout.trim(), "false");
        const st = lstatSync(join(made, DESK_STATE_DIR_NAME));
        assert.equal(st.mode & 0o777, 0o700, "the state folder is 0700 even under a strict umask");
        const second = runGate(made, `process.umask(${oct}); process.stdout.write(String(g.isAgentCommOpen()));`);
        assert.equal(second.status, 0, second.stderr);
        assert.equal(second.stdout.trim(), "false", "the closed gate survives the restart under the strict umask");
      } finally {
        rmSync(made, { recursive: true, force: true });
      }
    });
  }

  it("reports a gate change as not saved when the state folder cannot be written", () => {
    const made = freshCwd("unsaved");
    try {
      mkdirSync(join(made, DESK_STATE_DIR_NAME), { mode: 0o700 });
      chmodSync(join(made, DESK_STATE_DIR_NAME), 0o777);
      const res = runGate(
        made,
        'let name = "none"; try { g.setAgentComm(false); } catch (e) { name = e.name; } process.stdout.write(name);',
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "AgentGateSaveError", "the failed save reaches the caller");
      assert.ok(res.stderr.includes("gate change was not saved"), "the failed save is logged");
      assert.ok(!res.stderr.includes(made), "the log does not include the folder path");
      assert.equal(lstatSync(join(made, DESK_STATE_DIR_NAME)).mode & 0o777, 0o777, "the open folder is not repaired");
    } finally {
      rmSync(made, { recursive: true, force: true });
    }
  });

  for (const parentMode of [0o777, 0o707, 0o770]) {
    it(`does not trust a saved open gate when the parent folder is mode 0${parentMode.toString(8)}`, () => {
      const made = freshCwd(`parent${parentMode.toString(8)}`);
      try {
        const opened = runGate(made, `g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));`);
        assert.equal(opened.status, 0, opened.stderr);
        assert.equal(opened.stdout.trim(), "true");
        chmodSync(made, parentMode);
        const res = runGate(
          made,
          'const open = String(g.isAgentCommOpen()); let name = "none"; try { g.setAgentComm(true); } catch (e) { name = e.name; } process.stdout.write(open + " " + name);',
        );
        chmodSync(made, 0o700);
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout.trim(), "false AgentGateSaveError", "an unsafe parent fails closed and the save is reported as failed");
        const back = runGate(made, `process.stdout.write(String(g.isAgentCommOpen()));`);
        assert.equal(back.stdout.trim(), "true", "the saved open gate is read again once the parent is private");
      } finally {
        chmodSync(made, 0o700);
        rmSync(made, { recursive: true, force: true });
      }
    });
  }

  for (const parentMode of [0o777, 0o770]) {
    it(`reads closed when the working folder is mode 0${parentMode.toString(8)} even if an earlier temp folder holds an open gate`, () => {
      const made = freshCwd(`carry-parent${parentMode.toString(8)}`);
      const tmp = freshCwd(`carry-parent-tmp${parentMode.toString(8)}`);
      try {
        oldFixed(tmp, OPENED);
        const control = runGateIn(made, tmp, `process.stdout.write(String(g.isAgentCommOpen()));`);
        assert.equal(control.status, 0, control.stderr);
        assert.equal(control.stdout.trim(), 'true', 'control: the earlier open gate is carried over while the working folder is private');
        chmodSync(made, parentMode);
        const res = runGateIn(made, tmp, `process.stdout.write(String(g.isAgentCommOpen()));`);
        chmodSync(made, 0o700);
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout.trim(), 'false', 'an unsafe working folder does not carry over the earlier open gate');
      } finally {
        chmodSync(made, 0o700);
        rmSync(made, { recursive: true, force: true });
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  }

  it('keeps the state folder from the first lookup after the working folder changes', () => {
    const first = freshCwd('chdir-first');
    const later = freshCwd('chdir-later');
    try {
      const planted = join(first, DESK_STATE_DIR_NAME);
      mkdirSync(planted, { mode: 0o700 });
      writeFileSync(join(planted, 'agent-gate.json'), OPENED, { mode: 0o600 });
      chmodSync(planted, 0o700);
      chmodSync(first, 0o777);
      const body = [
        'const dp = await import(' + dataPathUrl() + ');',
        'const before = dp.deskStateDir();',
        'process.chdir(' + JSON.stringify(later) + ');',
        'const after = dp.deskStateDir();',
        'process.stdout.write([before, after, String(g.isAgentCommOpen())].join(String.fromCharCode(10)));',
      ].join(' ');
      const res = runGate(first, body);
      chmodSync(first, 0o700);
      assert.equal(res.status, 0, res.stderr);
      const [before, after, open] = res.stdout.trim().split(String.fromCharCode(10));
      assert.equal(before, planted, 'the first lookup uses the starting working folder');
      assert.equal(after, planted, 'a later lookup still uses the starting working folder');
      assert.equal(open, 'false', 'the unsafe starting folder still decides after the working folder changes');
    } finally {
      chmodSync(first, 0o700);
      rmSync(first, { recursive: true, force: true });
      rmSync(later, { recursive: true, force: true });
    }
  });

  it('keeps a saved open gate open in this process when the saved file disappears afterwards', () => {
    const made = freshCwd('open-then-missing');
    const tmp = freshCwd('open-then-missing-tmp');
    try {
      const body = [
        'const fs = await import("node:fs");',
        'g.setAgentComm(false);',
        'g.setAgentComm(true);',
        'fs.rmSync(' + JSON.stringify(join(DESK_STATE_DIR_NAME, 'agent-gate.json')) + ');',
        'process.stdout.write(String(g.isAgentCommOpen()));',
      ].join(' ');
      const res = runGateIn(made, tmp, body);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), 'true', 'a successful open stays open in memory after the saved file is removed');
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
