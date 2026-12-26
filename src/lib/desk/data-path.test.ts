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
import { spawn, spawnSync } from "node:child_process";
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

  it("a delayed close retry in one process does not overwrite a newer admin open saved by another process", async () => {
    const made = freshCwd("xproc-retry");
    const durable = freshCwd("xproc-retry-data");
    const df = join(durable, "agent-gate.json");
    const state = () => {
      try {
        return String(JSON.parse(readFileSync(df, "utf8")).externalAgents);
      } catch {
        return "missing";
      }
    };
    let child: ReturnType<typeof spawn> | null = null;
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      rmSync(df);
      chmodSync(durable, 0o500);
      const script =
        "const g = await import(" + gateUrl() + "); const fs = await import('node:fs');" +
        " let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; }" +
        " process.stdout.write('A ' + name + '\\n');" +
        " const keep = setInterval(() => { if (fs.existsSync(" + JSON.stringify(join(made, "stop-a")) + ")) clearInterval(keep); }, 100);";
      child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--input-type=module", "-e", script],
        { cwd: made, env: { ...childEnv(), [dataDirSetting]: durable }, stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      child.stdout?.on("data", (d) => {
        out += String(d);
      });
      await new Promise<void>((done) => {
        const iv = setInterval(() => {
          if (out.includes("A ")) {
            clearInterval(iv);
            done();
          }
        }, 50);
      });
      assert.match(out, /A AgentGateSaveError/, "worker A could not save its close");
      chmodSync(durable, 0o700);
      const opened = runGate(made, "let name = 'none'; try { g.setAgentComm(true); } catch (e) { name = e.name; } process.stdout.write(name + ' ' + String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(opened.stdout.trim(), "none true", opened.stderr);
      assert.equal(state(), "true");
      await new Promise((done) => setTimeout(done, 5000));
      assert.equal(state(), "true", "the older retry in worker A left the newer saved open alone");
      const restart = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(restart.stdout.trim(), "true", "a fresh process still reads the newer open");
    } finally {
      try {
        writeFileSync(join(made, "stop-a"), "x");
      } catch {
        /* gone */
      }
      child?.kill();
      chmodSync(durable, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("a delayed close retry still leaves the gate closed after a newer open and a later admin close", async () => {
    const made = freshCwd("xproc-close");
    const durable = freshCwd("xproc-close-data");
    const df = join(durable, "agent-gate.json");
    let child: ReturnType<typeof spawn> | null = null;
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      rmSync(df);
      chmodSync(durable, 0o500);
      const script =
        "const g = await import(" + gateUrl() + "); const fs = await import('node:fs');" +
        " let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; }" +
        " process.stdout.write('A ' + name + '\\n');" +
        " const keep = setInterval(() => { if (fs.existsSync(" + JSON.stringify(join(made, "stop-a")) + ")) clearInterval(keep); }, 100);";
      child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--input-type=module", "-e", script],
        { cwd: made, env: { ...childEnv(), [dataDirSetting]: durable }, stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      child.stdout?.on("data", (d) => {
        out += String(d);
      });
      await new Promise<void>((done) => {
        const iv = setInterval(() => {
          if (out.includes("A ")) {
            clearInterval(iv);
            done();
          }
        }, 50);
      });
      chmodSync(durable, 0o700);
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      assert.equal(runGate(made, "g.setAgentComm(false); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "false");
      await new Promise((done) => setTimeout(done, 5000));
      const restart = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(restart.stdout.trim(), "false", "the later admin close stays closed");
      assert.equal(JSON.parse(readFileSync(df, "utf8")).externalAgents, false);
    } finally {
      try {
        writeFileSync(join(made, "stop-a"), "x");
      } catch {
        /* gone */
      }
      child?.kill();
      chmodSync(durable, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("a stale write lock left by a crashed process does not block an admin close or a later open", () => {
    const made = freshCwd("stale-lock");
    const durable = freshCwd("stale-lock-data");
    const lock = join(durable, "agent-gate-write-lock");
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      mkdirSync(lock, { mode: 0o700 });
      writeFileSync(join(lock, "owner"), "999999 1 abcd\n", { mode: 0o600 });
      const closed = runGate(made, "let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; } process.stdout.write(name + ' ' + String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(closed.stdout.trim(), "none false", closed.stderr);
      assert.equal(JSON.parse(readFileSync(join(durable, "agent-gate.json"), "utf8")).externalAgents, false, "the close was saved past the stale lock");
      assert.equal(existsSync(lock), false, "the stale lock was removed");
      mkdirSync(lock, { mode: 0o700 });
      writeFileSync(join(lock, "owner"), "999999 1 abcd\n", { mode: 0o600 });
      const opened = runGate(made, "let name = 'none'; try { g.setAgentComm(true); } catch (e) { name = e.name; } process.stdout.write(name + ' ' + String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(opened.stdout.trim(), "none true", opened.stderr);
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("an open into a durable folder of mode 0777, 0770 or 0707 is not saved, posts no OPEN notice, and stays closed", () => {
    for (const mode of [0o777, 0o770, 0o707]) {
      const made = freshCwd("open-loose-" + mode.toString(8));
      const durable = freshCwd("open-loose-data-" + mode.toString(8));
      const priv = join(made, DESK_STATE_DIR_NAME);
      try {
        assert.equal(runGate(made, "g.setAgentComm(false); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "false");
        chmodSync(durable, mode);
        const opened = runGate(
          made,
          [
            "let name = 'none'; try { g.setAgentComm(true); } catch (e) { name = e.name; }",
            "let notices = 0; try { notices = (fs.readFileSync(" + JSON.stringify(join(priv, "go-live-notices.json")) + ", 'utf8').match(/External AI communication OPEN/g) || []).length; } catch {}",
            "let privOpen = 'missing'; try { privOpen = String(JSON.parse(fs.readFileSync(" + JSON.stringify(join(priv, "agent-gate.json")) + ", 'utf8')).externalAgents); } catch {}",
            "process.stdout.write(name + ' ' + String(g.isAgentCommOpen()) + ' ' + notices + ' ' + privOpen);",
          ].join(" "),
          { [dataDirSetting]: durable },
        );
        assert.equal(opened.status, 0, opened.stderr);
        assert.equal(opened.stdout.trim(), "AgentGateSaveError false 0 false", "mode 0" + mode.toString(8) + ": the untrusted read-back is reported as not saved, and the private copy stays closed");
        const restart = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
        assert.equal(restart.status, 0, restart.stderr);
        assert.equal(restart.stdout.trim(), "false", "mode 0" + mode.toString(8) + ": still closed after a restart");
        chmodSync(durable, 0o700);
        const trustedAgain = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
        assert.equal(trustedAgain.stdout.trim(), "false", "mode 0" + mode.toString(8) + ": still closed after the folder is made private again");
      } finally {
        chmodSync(durable, 0o700);
        rmSync(made, { recursive: true, force: true });
        rmSync(durable, { recursive: true, force: true });
      }
    }
  });

  it("carries the last-good tape over from an earlier temp folder, and keeps a newer copy in the current folder", () => {
    const made = freshCwd("last-good-carry");
    const tmp = freshCwd("last-good-carry-tmp");
    try {
      const d = join(tmp, DESK_STATE_DIR_NAME);
      mkdirSync(d, { mode: 0o700 });
      writeFileSync(join(d, "desk-pull-pause.json"), JSON.stringify({ paused: true, pausedAt: "2026-12-20T00:00:00.000Z", resumedAt: null }), { mode: 0o600 });
      writeFileSync(join(d, "desk-last-good.json"), JSON.stringify({ at: 1, snap: { btc: { price: 91234 } } }), { mode: 0o600 });
      const first = runGateIn(made, tmp, "const p = await import(" + persistUrl() + "); const lg = p.readLastGood(); process.stdout.write(String(p.pullPauseState().paused) + ' ' + String(lg?.snap?.btc?.price ?? null));");
      assert.equal(first.status, 0, first.stderr);
      assert.equal(first.stdout.trim(), "true 91234", "the earlier last-good tape is carried over with the pause flag");
      const cur = join(made, DESK_STATE_DIR_NAME, "desk-last-good.json");
      writeFileSync(cur, JSON.stringify({ at: 2, snap: { btc: { price: 55555 } } }), { mode: 0o600 });
      const second = runGateIn(made, tmp, "const p = await import(" + persistUrl() + "); process.stdout.write(String(p.readLastGood()?.snap?.btc?.price ?? null));");
      assert.equal(second.stdout.trim(), "55555", "the current folder wins over the earlier copy");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not carry over an earlier last-good tape that is a symlink or writable by others", () => {
    for (const kind of ["symlink", "mode"] as const) {
      const made = freshCwd("last-good-" + kind);
      const tmp = freshCwd("last-good-" + kind + "-tmp");
      try {
        const d = join(tmp, DESK_STATE_DIR_NAME);
        mkdirSync(d, { mode: 0o700 });
        const file = join(d, "desk-last-good.json");
        if (kind === "symlink") {
          writeFileSync(join(d, "real.json"), JSON.stringify({ at: 1, snap: { btc: { price: 11111 } } }), { mode: 0o600 });
          symlinkSync(join(d, "real.json"), file);
        } else {
          writeFileSync(file, JSON.stringify({ at: 1, snap: { btc: { price: 11111 } } }), { mode: 0o600 });
          chmodSync(file, 0o666);
        }
        const res = runGateIn(made, tmp, "const p = await import(" + persistUrl() + "); process.stdout.write(String(p.readLastGood()?.snap?.btc?.price ?? null));");
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout.trim(), "null", kind + ": an untrusted earlier last-good tape is not read");
      } finally {
        rmSync(made, { recursive: true, force: true });
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it("the in-place close throws when the write handle is redirected to another file", () => {
    const made = freshCwd("redirect-cwd");
    const durable = freshCwd("redirect-data");
    const target = join(durable, "agent-gate.json");
    const other = join(durable, "other.json");
    const dir = mkdtempSync(join(tmpdir(), "desk-redirect-fd-"));
    const preload = join(dir, "preload.mjs");
    writeFileSync(
      preload,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const origOpen = fs.openSync;",
        "fs.openSync = function (q, flags, ...rest) {",
        "  if (typeof q === 'string' && q.startsWith('/proc/self/fd/')) return origOpen.call(this, process.env.DESK_TEST_REDIRECT, flags, ...rest);",
        "  return origOpen.call(this, q, flags, ...rest);",
        "};",
        "syncBuiltinESMExports();",
        "",
      ].join("\n"),
      { flag: "wx", mode: 0o600 },
    );
    try {
      writeFileSync(target, OPENED, { mode: 0o600 });
      writeFileSync(other, OPENED, { mode: 0o600 });
      const closedBody = JSON.stringify({ externalAgents: false, closedAt: "2026-12-24T00:00:00.000Z", openedAt: null, inviteBatchAt: null, inviteCount: 0 });
      const script = "const dp = await import(" + dataPathUrl() + "); let name = 'none'; try { dp.overwriteDurableDeskFile('agent-gate.json', " + JSON.stringify(closedBody) + "); } catch (e) { name = e.name + ': ' + e.message; } process.stdout.write(name);";
      const env = { ...childEnv(), [dataDirSetting]: durable, DESK_TEST_REDIRECT: other };
      const res = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--import", preload, "--input-type=module", "-e", script],
        { encoding: "utf8", timeout: 60_000, cwd: made, env },
      );
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout.trim(), /durable desk file changed after it was checked/, "the redirected write handle is refused");
      assert.equal(readFileSync(other, "utf8"), OPENED, "the other file is untouched");
      assert.equal(readFileSync(target, "utf8"), OPENED, "the checked file is untouched");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("a read-only durable folder holding an old lock folder still saves an admin close, within a hard timeout", () => {
    const made = freshCwd("ro-old-lock");
    const durable = freshCwd("ro-old-lock-data");
    const df = join(durable, "agent-gate.json");
    try {
      durableGate(durable, OPENED);
      const legacy = join(durable, "agent-gate-write-lock");
      mkdirSync(legacy, { mode: 0o700 });
      writeFileSync(join(legacy, "owner"), "999999 1 abcd\n", { mode: 0o600 });
      const old = new Date(Date.now() - 3600_000);
      utimesSync(legacy, old, old);
      chmodSync(durable, 0o500);
      const script = "const g = await import(" + gateUrl() + "); let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; } process.stdout.write(name + ' ' + String(g.isAgentCommOpen()));";
      const res = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--input-type=module", "-e", script],
        { encoding: "utf8", timeout: 15_000, cwd: made, env: { ...childEnv(), [dataDirSetting]: durable } },
      );
      assert.equal(res.signal, null, "the close returned instead of spinning forever (signal " + String(res.signal) + ")");
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "none false", "the close is saved in place and the process reads closed");
      assert.equal(JSON.parse(readFileSync(df, "utf8")).externalAgents, false, "the durable copy says closed");
      chmodSync(durable, 0o700);
      const restart = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(restart.stdout.trim(), "false", "still closed after a restart");
    } finally {
      chmodSync(durable, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("processes contending over an old lock folder never hold the write lock at the same time", async () => {
    const made = freshCwd("lock-contend");
    const durable = freshCwd("lock-contend-data");
    const log = join(made, "holders.log");
    const preload = join(made, "holders-preload.mjs");
    const workers = 4;
    const rounds = 6;
    // Records, for each durable gate write, that it started and ended. Every durable gate write runs
    // while the write lock is held, so overlapping writes mean two holders.
    writeFileSync(
      preload,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const log = process.env.DESK_TEST_HOLDERS_LOG;",
        "const durableGate = process.env.DESK_TEST_DURABLE_GATE;",
        "const note = (s) => { if (log) fs.appendFileSync(log, s + ' ' + process.pid + ' ' + (performance.timeOrigin + performance.now()).toFixed(3) + '\\n'); };",
        "const origRename = fs.renameSync;",
        "fs.renameSync = function (a, b, ...rest) {",
        "  const hit = log && String(b) === durableGate;",
        "  if (hit) note('start');",
        "  try { return origRename.call(this, a, b, ...rest); } finally { if (hit) note('end'); }",
        "};",
        "const origOpen = fs.openSync;",
        "fs.openSync = function (q, flags, ...rest) {",
        "  const fd = origOpen.call(this, q, flags, ...rest);",
        "  if (log && typeof q === 'string' && q.startsWith('/proc/self/fd/')) {",
        "    try { const real = fs.readlinkSync(q); if (real === durableGate) fs.appendFileSync(log, 'inplace ' + process.pid + ' ' + fd + '\\n'); } catch {}",
        "  }",
        "  return fd;",
        "};",
        "syncBuiltinESMExports();",
        "",
      ].join("\n"),
      { flag: "wx", mode: 0o600 },
    );
    try {
      durableGate(durable, OPENED);
      const legacy = join(durable, "agent-gate-write-lock");
      mkdirSync(legacy, { mode: 0o700 });
      writeFileSync(join(legacy, "owner"), "999999 1 abcd\n", { mode: 0o600 });
      const old = new Date(Date.now() - 3600_000);
      utimesSync(legacy, old, old);
      const go = join(made, "go");
      const script =
        "const g = await import(" + gateUrl() + "); const fs = await import('node:fs');" +
        " process.stdout.write('ready\\n');" +
        " while (!fs.existsSync(" + JSON.stringify(go) + ")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);" +
        " let fails = 0; for (let i = 0; i < " + rounds + "; i++) { try { g.setAgentComm(i % 2 === 0); } catch { fails++; } }" +
        " process.stdout.write('done ' + fails + '\\n');";
      const kids = Array.from({ length: workers }, () =>
        spawn(
          process.execPath,
          ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--import", preload, "--input-type=module", "-e", script],
          { cwd: made, env: { ...childEnv(), [dataDirSetting]: durable, DESK_TEST_HOLDERS_LOG: log, DESK_TEST_DURABLE_GATE: join(durable, "agent-gate.json") }, stdio: ["ignore", "pipe", "pipe"] },
        ),
      );
      const outs = kids.map(() => "");
      kids.forEach((k, i) => {
        k.stdout?.on("data", (d) => {
          outs[i] += String(d);
        });
      });
      const exits = kids.map((k) => new Promise<number | null>((done) => k.on("exit", (code) => done(code))));
      const t0 = Date.now();
      while (!outs.every((o) => o.includes("ready")) && Date.now() - t0 < 30_000) await new Promise((d) => setTimeout(d, 20));
      assert.ok(outs.every((o) => o.includes("ready")), "every worker is ready");
      writeFileSync(go, "go");
      const codes = await Promise.all(exits);
      assert.deepEqual(codes, kids.map(() => 0), "every worker finished: " + outs.join(" | "));
      const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
      const events = lines.filter((l) => l.startsWith("start ") || l.startsWith("end ")).map((l) => {
        const [kind, pid, t] = l.split(" ");
        return { kind, pid, t: Number(t) };
      }).sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
      let open: string | null = null;
      let overlaps = 0;
      let writes = 0;
      for (const e of events) {
        if (e.kind === "start") {
          writes++;
          if (open !== null) overlaps++;
          open = e.pid;
        } else if (open === e.pid) open = null;
        else overlaps++;
      }
      assert.ok(writes > 0, "durable gate writes were recorded");
      assert.equal(overlaps, 0, "no two processes wrote the durable gate at the same time (" + writes + " writes)");
      const order = readFileSync(join(durable, "agent-gate-order"), "utf8").trim();
      const saved = outs.reduce((n, o) => n + rounds - Number(/done (\d+)/.exec(o)?.[1] ?? rounds), 0);
      assert.equal(Number(order), saved, "every saved admin change moved the order on by one, so none was lost to a second holder");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("an invite batch paused while reading the gate does not reopen a gate closed by another process meanwhile", async () => {
    const made = freshCwd("invite-vs-close");
    const durable = freshCwd("invite-vs-close-data");
    const df = join(durable, "agent-gate.json");
    const paused = join(made, "invite-paused");
    const go = join(made, "invite-go");
    const preload = join(made, "pause-preload.mjs");
    let child: ReturnType<typeof spawn> | null = null;
    writeFileSync(
      preload,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const origOpen = fs.openSync;",
        "let pausedOnce = false;",
        "fs.openSync = function (q, ...rest) {",
        "  const fd = origOpen.call(this, q, ...rest);",
        "  if (!pausedOnce && typeof q === 'string' && q === process.env.DESK_TEST_DURABLE_GATE) {",
        "    pausedOnce = true;",
        "    fs.writeFileSync(process.env.DESK_TEST_PAUSED, 'paused');",
        "    const t0 = Date.now();",
        "    while (!fs.existsSync(process.env.DESK_TEST_GO) && Date.now() - t0 < 30000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);",
        "  }",
        "  return fd;",
        "};",
        "syncBuiltinESMExports();",
        "",
      ].join("\n"),
      { flag: "wx", mode: 0o600 },
    );
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      const script = "const g = await import(" + gateUrl() + "); g.noteInviteBatch(3); process.stdout.write('invite done ' + String(g.isAgentCommOpen()));";
      child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--import", preload, "--input-type=module", "-e", script],
        { cwd: made, env: { ...childEnv(), [dataDirSetting]: durable, DESK_TEST_PAUSED: paused, DESK_TEST_GO: go, DESK_TEST_DURABLE_GATE: df }, stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      child.stdout?.on("data", (d) => {
        out += String(d);
      });
      const exited = new Promise<void>((done) => child!.on("exit", () => done()));
      const t0 = Date.now();
      while (!existsSync(paused) && Date.now() - t0 < 30_000) await new Promise((d) => setTimeout(d, 20));
      assert.ok(existsSync(paused), "the invite batch reached its write and paused");
      // The invite batch has read the gate (OPEN) and is paused before writing it. Close the gate now.
      const stopClose = join(made, "stop-close");
      const closed = spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--input-type=module", "-e", "const g = await import(" + gateUrl() + "); const fs = await import('node:fs'); let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; } process.stdout.write('C ' + name + ' ' + String(g.isAgentCommOpen()) + '\\n'); const keep = setInterval(() => { if (fs.existsSync(" + JSON.stringify(stopClose) + ")) clearInterval(keep); }, 50);"],
        { cwd: made, env: { ...childEnv(), [dataDirSetting]: durable }, stdio: ["ignore", "pipe", "pipe"] },
      );
      let cout = "";
      closed.stdout?.on("data", (d) => {
        cout += String(d);
      });
      const closeExited = new Promise<void>((done) => closed.on("exit", () => done()));
      // The close either saves now, or cannot take the lock while the invite batch holds it and
      // stays pending in its own process. Either way it has had time to try before the invite resumes.
      const t1 = Date.now();
      while (!cout.includes("C ") && Date.now() - t1 < 30_000) await new Promise((d) => setTimeout(d, 20));
      assert.ok(cout.includes("C "), "the close attempt finished");
      writeFileSync(go, "go");
      await exited;
      // A close that could not be saved while the invite batch held the lock is retried by its process.
      const t2 = Date.now();
      while (JSON.parse(readFileSync(df, "utf8")).externalAgents !== false && Date.now() - t2 < 10_000) await new Promise((d) => setTimeout(d, 50));
      writeFileSync(stopClose, "stop");
      await closeExited;
      const restart = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      const durableOpen = String(JSON.parse(readFileSync(df, "utf8")).externalAgents);
      assert.equal(durableOpen, "false", "the durable copy stays closed after the paused invite batch finished (invite: " + out.trim() + ", close: " + cout.trim() + ")");
      assert.equal(restart.stdout.trim(), "false", "a fresh process reads closed");
    } finally {
      try {
        writeFileSync(go, "go");
      } catch {
        /* gone */
      }
      child?.kill();
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("a second process that judged an old lock stale cannot take the lock while the first holder is writing", async () => {
    const made = freshCwd("lock-takeover");
    const durable = freshCwd("lock-takeover-data");
    const df = join(durable, "agent-gate.json");
    const log = join(made, "holders.log");
    const bPaused = join(made, "b-paused");
    const bGo = join(made, "b-go");
    const aPaused = join(made, "a-paused");
    const aGo = join(made, "a-go");
    const preload = join(made, "takeover-preload.mjs");
    const kids: ReturnType<typeof spawn>[] = [];
    // ROLE=b pauses once just before it renames the old lock folder away (the staged folder lock),
    // or, when the code never renames a lock, just before its durable gate write.
    // ROLE=a pauses once inside its durable gate write, while it holds the write lock.
    writeFileSync(
      preload,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const role = process.env.DESK_TEST_ROLE;",
        "const log = process.env.DESK_TEST_HOLDERS_LOG;",
        "const gate = process.env.DESK_TEST_DURABLE_GATE;",
        "const note = (s) => fs.appendFileSync(log, s + ' ' + role + ' ' + (performance.timeOrigin + performance.now()).toFixed(3) + '\\n');",
        "const pause = (flag, go) => { fs.writeFileSync(flag, 'paused'); const t0 = Date.now(); while (!fs.existsSync(go) && Date.now() - t0 < 30000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); };",
        "const origRename = fs.renameSync;",
        "let pausedRename = false;",
        "let pausedWrite = false;",
        "fs.renameSync = function (a, b, ...rest) {",
        "  const lockMove = String(a) === process.env.DESK_TEST_LEGACY_LOCK;",
        "  if (role === 'b' && lockMove && !pausedRename) { pausedRename = true; note('b-at-lock-rename'); pause(process.env.DESK_TEST_B_PAUSED, process.env.DESK_TEST_B_GO); }",
        "  const gateWrite = String(b) === gate;",
        "  if (gateWrite) note('start');",
        "  try { return origRename.call(this, a, b, ...rest); } finally { if (gateWrite) note('end'); }",
        "};",
        "const origWrite = fs.writeFileSync;",
        "syncBuiltinESMExports();",
        "",
      ].join("\n"),
      { flag: "wx", mode: 0o600 },
    );
    // Pause holder A inside its durable write: wrap rename so A pauses after noting start.
    const preloadA = join(made, "holder-a-preload.mjs");
    writeFileSync(
      preloadA,
      readFileSync(preload, "utf8").replace(
        "if (gateWrite) note('start');",
        "if (gateWrite) note('start'); if (role === 'a' && gateWrite && !pausedWrite) { pausedWrite = true; pause(process.env.DESK_TEST_A_PAUSED, process.env.DESK_TEST_A_GO); }",
      ),
      { flag: "wx", mode: 0o600 },
    );
    const waitFile = async (f: string) => {
      const t0 = Date.now();
      while (!existsSync(f) && Date.now() - t0 < 20_000) await new Promise((d) => setTimeout(d, 10));
      return existsSync(f);
    };
    try {
      durableGate(durable, OPENED);
      const legacy = join(durable, "agent-gate-write-lock");
      mkdirSync(legacy, { mode: 0o700 });
      writeFileSync(join(legacy, "owner"), "999999 1 abcd\n", { mode: 0o600 });
      const old = new Date(Date.now() - 3600_000);
      utimesSync(legacy, old, old);
      const base = { ...childEnv(), [dataDirSetting]: durable, DESK_TEST_HOLDERS_LOG: log, DESK_TEST_DURABLE_GATE: df, DESK_TEST_LEGACY_LOCK: legacy, DESK_TEST_B_PAUSED: bPaused, DESK_TEST_B_GO: bGo, DESK_TEST_A_PAUSED: aPaused, DESK_TEST_A_GO: aGo };
      const body = (open: boolean) => "const g = await import(" + gateUrl() + "); let name = 'none'; try { g.setAgentComm(" + String(open) + "); } catch (e) { name = e.name; } process.stdout.write(name);";
      const b = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--import", preload, "--input-type=module", "-e", body(false)], { cwd: made, env: { ...base, DESK_TEST_ROLE: "b" }, stdio: ["ignore", "pipe", "pipe"] });
      kids.push(b);
      const bExit = new Promise<void>((done) => b.on("exit", () => done()));
      // B either pauses before moving the old lock, or finishes without ever renaming a lock.
      const t0 = Date.now();
      let bDone = false;
      b.on("exit", () => {
        bDone = true;
      });
      while (!existsSync(bPaused) && !bDone && Date.now() - t0 < 20_000) await new Promise((d) => setTimeout(d, 10));
      const bPausedAtRename = existsSync(bPaused);
      const a = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--import", preloadA, "--input-type=module", "-e", body(true)], { cwd: made, env: { ...base, DESK_TEST_ROLE: "a" }, stdio: ["ignore", "pipe", "pipe"] });
      kids.push(a);
      const aExit = new Promise<void>((done) => a.on("exit", () => done()));
      if (bPausedAtRename) {
        assert.ok(await waitFile(aPaused), "holder A reached its durable write and paused there");
        writeFileSync(bGo, "go");
        await bExit;
        writeFileSync(aGo, "go");
        await aExit;
      } else {
        // The code never renames a lock folder. Hold A inside its durable write, then let a second
        // process try to change the gate while A holds the lock.
        writeFileSync(aGo, "go");
        await bExit;
        await aExit;
        rmSync(log, { force: true });
        rmSync(aPaused, { force: true });
        rmSync(aGo, { force: true });
        const a2 = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--import", preloadA, "--input-type=module", "-e", body(false)], { cwd: made, env: { ...base, DESK_TEST_ROLE: "a" }, stdio: ["ignore", "pipe", "pipe"] });
        kids.push(a2);
        const a2Exit = new Promise<void>((done) => a2.on("exit", () => done()));
        assert.ok(await waitFile(aPaused), "holder A reached its durable write and paused there");
        const b2 = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--import", preload, "--input-type=module", "-e", body(true)], { cwd: made, env: { ...base, DESK_TEST_ROLE: "b" }, stdio: ["ignore", "pipe", "pipe"] });
        kids.push(b2);
        await new Promise<void>((done) => b2.on("exit", () => done()));
        writeFileSync(aGo, "go");
        await a2Exit;
      }
      const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
      const events = lines.filter((l) => l.startsWith("start ") || l.startsWith("end ")).map((l) => {
        const [kind, role, t] = l.split(" ");
        return { kind, role, t: Number(t) };
      }).sort((x, y) => x.t - y.t);
      let holder: string | null = null;
      let overlaps = 0;
      for (const e of events) {
        if (e.kind === "start") {
          if (holder !== null) overlaps++;
          holder = e.role;
        } else holder = null;
      }
      assert.ok(events.some((e) => e.kind === "start"), "durable gate writes were recorded: " + lines.join(" | "));
      assert.equal(overlaps, 0, "two processes were inside the durable gate write at the same time: " + lines.join(" | "));
    } finally {
      for (const f of [aGo, bGo]) {
        try {
          writeFileSync(f, "go");
        } catch {
          /* gone */
        }
      }
      for (const k of kids) k.kill();
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("a process whose old close retry is dropped for a newer admin open follows the saved open", async () => {
    const made = freshCwd("retry-drop-open");
    const durable = freshCwd("retry-drop-open-data");
    const df = join(durable, "agent-gate.json");
    let child: ReturnType<typeof spawn> | null = null;
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      rmSync(df);
      chmodSync(durable, 0o500);
      const ask = join(made, "ask-a");
      const script =
        "const g = await import(" + gateUrl() + "); const fs = await import('node:fs');" +
        " let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; }" +
        " process.stdout.write('A ' + name + '\\n');" +
        " const keep = setInterval(() => { if (fs.existsSync(" + JSON.stringify(ask) + ")) { process.stdout.write('OPEN? ' + String(g.isAgentCommOpen()) + '\\n'); fs.rmSync(" + JSON.stringify(ask) + "); }" +
        " if (fs.existsSync(" + JSON.stringify(join(made, "stop-a")) + ")) clearInterval(keep); }, 50);";
      child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--input-type=module", "-e", script],
        { cwd: made, env: { ...childEnv(), [dataDirSetting]: durable }, stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      child.stdout?.on("data", (d) => {
        out += String(d);
      });
      const waitFor = async (text: string) => {
        const t0 = Date.now();
        while (!out.includes(text) && Date.now() - t0 < 30_000) await new Promise((d) => setTimeout(d, 25));
      };
      await waitFor("A ");
      assert.match(out, /A AgentGateSaveError/, "worker A could not save its close");
      chmodSync(durable, 0o700);
      const opened = runGate(made, "let name = 'none'; try { g.setAgentComm(true); } catch (e) { name = e.name; } process.stdout.write(name + ' ' + String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(opened.stdout.trim(), "none true", opened.stderr);
      // Let A's retry run and drop itself because of the newer open.
      await new Promise((d) => setTimeout(d, 5000));
      assert.equal(JSON.parse(readFileSync(df, "utf8")).externalAgents, true, "the saved copy says open");
      writeFileSync(ask, "ask");
      await waitFor("OPEN? ");
      assert.match(out, /OPEN\? true/, "worker A follows the newer saved open instead of staying closed: " + out);
    } finally {
      try {
        writeFileSync(join(made, "stop-a"), "x");
      } catch {
        /* gone */
      }
      child?.kill();
      chmodSync(durable, 0o700);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  // Blocks the durable write lock by putting a folder where the lock file belongs, so a close cannot
  // reach the durable copy while the durable gate file keeps its saved OPEN content.
  const blockLock = (durable: string) => {
    rmSync(join(durable, "agent-gate-write-lock.sqlite"), { force: true });
    mkdirSync(join(durable, "agent-gate-write-lock.sqlite"));
  };
  const unblockLock = (durable: string) => {
    rmSync(join(durable, "agent-gate-write-lock.sqlite"), { recursive: true, force: true });
  };
  const durableOpenText = (durable: string) => {
    try {
      return String(JSON.parse(readFileSync(join(durable, "agent-gate.json"), "utf8")).externalAgents);
    } catch {
      return "missing";
    }
  };
  const waitText = async (get: () => string, text: string) => {
    const t0 = Date.now();
    while (!get().includes(text) && Date.now() - t0 < 30_000) await new Promise((d) => setTimeout(d, 25));
  };

  for (const kind of ["deleted", "corrupted"] as const) {
    it("a pending close is still written when the order file is " + kind + " before the retry", async () => {
      const made = freshCwd("order-" + kind);
      const durable = freshCwd("order-" + kind + "-data");
      const order = join(durable, "agent-gate-order");
      let child: ReturnType<typeof spawn> | null = null;
      try {
        assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
        assert.equal(readFileSync(order, "utf8").trim(), "1", "the saved open wrote a valid order");
        blockLock(durable);
        const script =
          "const g = await import(" + gateUrl() + "); const fs = await import('node:fs');" +
          " let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; }" +
          " process.stdout.write('A ' + name + ' ' + String(g.isAgentCommOpen()) + '\\n');" +
          " const keep = setInterval(() => { if (fs.existsSync(" + JSON.stringify(join(made, "stop-a")) + ")) clearInterval(keep); }, 100);";
        child = spawn(
          process.execPath,
          ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--input-type=module", "-e", script],
          { cwd: made, env: { ...childEnv(), [dataDirSetting]: durable }, stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "";
        child.stdout?.on("data", (d) => {
          out += String(d);
        });
        await waitText(() => out, "A ");
        assert.match(out, /A AgentGateSaveError false/, "worker A could not save its close and stays closed: " + out);
        assert.equal(durableOpenText(durable), "true", "the durable copy still holds the old OPEN");
        unblockLock(durable);
        if (kind === "deleted") rmSync(order);
        else writeFileSync(order, "garbage", { mode: 0o600 });
        const t0 = Date.now();
        while (durableOpenText(durable) !== "false" && Date.now() - t0 < 8000) await new Promise((d) => setTimeout(d, 50));
        assert.equal(durableOpenText(durable), "false", "the retry wrote CLOSED although the order file is " + kind);
        assert.equal(existsSync(pendingMarker(made)), false, "the marker is cleared once the close is saved");
        const restart = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
        assert.equal(restart.stdout.trim(), "false", "a fresh process reads closed");
      } finally {
        try {
          writeFileSync(join(made, "stop-a"), "x");
        } catch {
          /* gone */
        }
        child?.kill();
        unblockLock(durable);
        rmSync(made, { recursive: true, force: true });
        rmSync(durable, { recursive: true, force: true });
      }
    });
  }

  it("a dropped old retry does not remove a newer pending-close marker or read OPEN", async () => {
    const made = freshCwd("retry-drop-marker");
    const durable = freshCwd("retry-drop-marker-data");
    let child: ReturnType<typeof spawn> | null = null;
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      // Process A: an old close that cannot be saved.
      blockLock(durable);
      const ask = join(made, "ask-a");
      const script =
        "const g = await import(" + gateUrl() + "); const fs = await import('node:fs');" +
        " let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; }" +
        " process.stdout.write('A ' + name + '\\n');" +
        " const keep = setInterval(() => { if (fs.existsSync(" + JSON.stringify(ask) + ")) { process.stdout.write('ASK ' + String(g.isAgentCommOpen()) + ' marker ' + String(fs.existsSync(" + JSON.stringify(pendingMarker(made)) + ")) + '\\n'); fs.rmSync(" + JSON.stringify(ask) + "); }" +
        " if (fs.existsSync(" + JSON.stringify(join(made, "stop-a")) + ")) clearInterval(keep); }, 50);";
      child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--input-type=module", "-e", script],
        { cwd: made, env: { ...childEnv(), [dataDirSetting]: durable }, stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      child.stdout?.on("data", (d) => {
        out += String(d);
      });
      await waitText(() => out, "A ");
      assert.match(out, /A AgentGateSaveError/, "worker A could not save its close");
      assert.equal(existsSync(pendingMarker(made)), true, "A recorded its pending close");
      unblockLock(durable);
      // Another process saves an OPEN, which clears A's marker and writes a new order.
      const opened = runGate(made, "let name = 'none'; try { g.setAgentComm(true); } catch (e) { name = e.name; } process.stdout.write(name + ' ' + String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(opened.stdout.trim(), "none true", opened.stderr);
      assert.equal(existsSync(pendingMarker(made)), false, "the saved open cleared the markers");
      // Process B: a later close that cannot be saved, and records its own marker.
      blockLock(durable);
      const b = runGate(made, "let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; } process.stdout.write(name + ' ' + String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(b.stdout.trim(), "AgentGateSaveError false", b.stderr);
      assert.equal(existsSync(pendingMarker(made)), true, "B recorded its pending close");
      unblockLock(durable);
      // A's next retry runs within a few seconds. B's marker must survive it.
      await new Promise((d) => setTimeout(d, 6000));
      assert.equal(existsSync(pendingMarker(made)), true, "A's retry left B's newer marker in place");
      assert.equal(durableOpenText(durable), "true", "the durable copy still says OPEN");
      writeFileSync(ask, "ask");
      await waitText(() => out, "ASK ");
      assert.match(out, /ASK false marker (true|false)/, "worker A stays closed while B's marker is there: " + out);
      // Reading may resume B's recorded close and save it. Then the marker is cleared only because
      // CLOSED is saved, so the durable copy must say CLOSED.
      if (/ASK false marker false/.test(out)) assert.equal(durableOpenText(durable), "false", "the marker was cleared only after CLOSED was saved");
      const restart = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(restart.stdout.trim(), "false", "a fresh process stays closed because of B's marker or the saved CLOSED");
    } finally {
      try {
        writeFileSync(join(made, "stop-a"), "x");
      } catch {
        /* gone */
      }
      child?.kill();
      unblockLock(durable);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  // Preload for the startup-check test: refuses to create the startup write-probe file while the
  // flag file exists, so the durable folder "cannot be written" without changing its permissions.
  const probeFailPreload = (() => {
    const p = join(mkdtempSync(join(tmpdir(), "desk-probe-fail-")), "preload.mjs");
    writeFileSync(
      p,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const orig = fs.openSync;",
        "fs.openSync = function (p, flags, ...rest) {",
        '  const flag = process.env.DESK_TEST_PROBE_FLAG;',
        '  if (flag && String(p).includes(".desk-write-probe.") && fs.existsSync(flag)) {',
        '    const e = new Error("EACCES: probe refused"); e.code = "EACCES"; throw e;',
        "  }",
        "  return orig.call(this, p, flags, ...rest);",
        "};",
        "syncBuiltinESMExports();",
        "",
      ].join("\n"),
      { flag: "wx", mode: 0o600 },
    );
    return p;
  })();

  it("a dropped old retry keeps a process closed while the durable folder still fails its write check", async () => {
    const made = freshCwd("retry-drop-probe");
    const durable = freshCwd("retry-drop-probe-data");
    const flag = join(made, "probe-fails");
    let child: ReturnType<typeof spawn> | null = null;
    const spawnA = (body: string) =>
      spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--import", probeFailPreload, "--input-type=module", "-e", body],
        { cwd: made, env: { ...childEnv(), [dataDirSetting]: durable, DESK_TEST_PROBE_FLAG: flag }, stdio: ["ignore", "pipe", "pipe"] },
      );
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      writeFileSync(flag, "x");
      blockLock(durable);
      const ask = join(made, "ask-a");
      const script =
        "const g = await import(" + gateUrl() + "); const fs = await import('node:fs');" +
        " const first = g.isAgentCommOpen();" +
        " let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; }" +
        " process.stdout.write('A ' + String(first) + ' ' + name + '\\n');" +
        " const keep = setInterval(() => { if (fs.existsSync(" + JSON.stringify(ask) + ")) { process.stdout.write('ASK ' + String(g.isAgentCommOpen()) + '\\n'); fs.rmSync(" + JSON.stringify(ask) + "); }" +
        " if (fs.existsSync(" + JSON.stringify(join(made, "stop-a")) + ")) clearInterval(keep); }, 50);";
      child = spawnA(script);
      let out = "";
      child.stdout?.on("data", (d) => {
        out += String(d);
      });
      await waitText(() => out, "A ");
      assert.match(out, /A false AgentGateSaveError/, "A starts closed after its failed startup write check and cannot save its close: " + out);
      unblockLock(durable);
      const opened = runGate(made, "let name = 'none'; try { g.setAgentComm(true); } catch (e) { name = e.name; } process.stdout.write(name + ' ' + String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(opened.stdout.trim(), "none true", opened.stderr);
      await new Promise((d) => setTimeout(d, 6000));
      assert.equal(durableOpenText(durable), "true", "the saved copy says open");
      writeFileSync(ask, "ask");
      await waitText(() => out, "ASK ");
      assert.match(out, /ASK false/, "worker A stays closed while its durable folder still fails the write check: " + out);
    } finally {
      try {
        writeFileSync(join(made, "stop-a"), "x");
      } catch {
        /* gone */
      }
      child?.kill();
      unblockLock(durable);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  // Preload for failed opens whose rewrite back to CLOSED also fails.
  // DESK_TEST_OPEN_FAIL=bump: every write of the order file fails, and every write of the durable
  //   gate file after the first one fails.
  // DESK_TEST_OPEN_FAIL=readback: the durable gate file is made writable by others right after the
  //   open writes it, so the read-back is not trusted, and every later write of it fails.
  const openFailPreload = (() => {
    const p = join(mkdtempSync(join(tmpdir(), "desk-open-fail-")), "preload.mjs");
    writeFileSync(
      p,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        'const modeOf = () => (fs.existsSync(String(process.env.DESK_TEST_OPEN_FAIL_OFF)) ? "" : process.env.DESK_TEST_OPEN_FAIL || "");',
        "let gateWrites = 0;",
        'const fail = () => { const e = new Error("EACCES: injected"); e.code = "EACCES"; throw e; };',
        "const origRename = fs.renameSync;",
        "fs.renameSync = function (a, b, ...rest) {",
        "  const to = String(b);",
        '  if (modeOf() === "bump" && /agent-gate-order$/.test(to)) fail();',
        "  if (modeOf() && /\\/agent-gate\\.json$/.test(to)) {",
        "    if (gateWrites >= 1) fail();",
        "    const r = origRename.call(this, a, b, ...rest);",
        "    gateWrites++;",
        '    if (modeOf() === "readback") fs.chmodSync(to, 0o666);',
        "    return r;",
        "  }",
        "  return origRename.call(this, a, b, ...rest);",
        "};",
        "const origOpen = fs.openSync;",
        "fs.openSync = function (p, flags, ...rest) {",
        '  const writes = typeof flags === "string" ? /[wa+]/.test(flags) : ((flags ?? 0) & 3) !== 0;',
        '  if (modeOf() && writes && gateWrites >= 1 && String(p).startsWith("/proc/self/fd/")) fail();',
        "  return origOpen.call(this, p, flags, ...rest);",
        "};",
        "syncBuiltinESMExports();",
        "",
      ].join("\n"),
      { flag: "wx", mode: 0o600 },
    );
    return p;
  })();

  for (const mode of ["bump", "readback"] as const) {
    it("a failed open (" + mode + ") that cannot put the durable copy back to CLOSED records a pending close", () => {
      const made = freshCwd("open-fail-" + mode);
      const durable = freshCwd("open-fail-" + mode + "-data");
      const df = join(durable, "agent-gate.json");
      try {
        const closed = runGate(made, "g.setAgentComm(false); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
        assert.equal(closed.stdout.trim(), "false", closed.stderr);
        const script = "const g = await import(" + gateUrl() + "); const fs = await import('node:fs'); " +
          "let name = 'none'; try { g.setAgentComm(true); } catch (e) { name = e.name; }" +
          " const now = g.isAgentCommOpen();" +
          " const marker = fs.existsSync(" + JSON.stringify(pendingMarker(made)) + ");" +
          " fs.writeFileSync(" + JSON.stringify(join(made, "writes-ok")) + ", 'x');" +
          " await new Promise((done) => { const t0 = Date.now(); const iv = setInterval(() => { let saved = false; try { saved = JSON.parse(fs.readFileSync(" + JSON.stringify(df) + ", 'utf8')).externalAgents === false; } catch {} if (saved || Date.now() - t0 > 8000) { clearInterval(iv); done(); } }, 50); });" +
          " process.stdout.write([name, now, marker, String(g.isAgentCommOpen())].join(' '));";
        const res = spawnSync(
          process.execPath,
          ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--import", openFailPreload, "--input-type=module", "-e", script],
          { encoding: "utf8", timeout: 60_000, cwd: made, env: { ...childEnv(), [dataDirSetting]: durable, DESK_TEST_OPEN_FAIL: mode, DESK_TEST_OPEN_FAIL_OFF: join(made, "writes-ok") } },
        );
        assert.equal(res.status, 0, res.stderr);
        assert.equal(durableOpenText(durable), "false", "the retry wrote CLOSED to the durable copy: " + res.stdout + res.stderr);
        assert.equal(res.stdout.trim(), "AgentGateSaveError false true false", "the failed open is reported, its pending close is recorded, and the process stays closed");
        chmodSync(df, 0o600);
        const restart = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
        assert.equal(restart.stdout.trim(), "false", "a fresh process reads closed");
      } finally {
        rmSync(made, { recursive: true, force: true });
        rmSync(durable, { recursive: true, force: true });
      }
    });
  }

  it("a process whose old retry was dropped while a newer marker was present follows a later saved admin open", async () => {
    const made = freshCwd("retry-drop-stuck");
    const durable = freshCwd("retry-drop-stuck-data");
    const kids: ReturnType<typeof spawn>[] = [];
    const sleep = (ms: number) => new Promise((d) => setTimeout(d, ms));
    const startWorker = (tag: string) => {
      const ask = join(made, "ask-" + tag);
      const reply = join(made, "reply-" + tag);
      const openReq = join(made, "open-" + tag);
      const script =
        "const g = await import(" + gateUrl() + "); const fs = await import('node:fs');" +
        " let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; }" +
        " process.stdout.write('" + tag + " ' + name + '\\n');" +
        " const keep = setInterval(() => {" +
        " if (fs.existsSync(" + JSON.stringify(ask) + ")) { fs.writeFileSync(" + JSON.stringify(reply) + ", String(g.isAgentCommOpen())); fs.rmSync(" + JSON.stringify(ask) + "); }" +
        " if (fs.existsSync(" + JSON.stringify(openReq) + ")) { let n = 'none'; try { g.setAgentComm(true); } catch (e) { n = e.name; } fs.writeFileSync(" + JSON.stringify(reply) + ", 'opened ' + n + ' ' + String(g.isAgentCommOpen())); fs.rmSync(" + JSON.stringify(openReq) + "); }" +
        " if (fs.existsSync(" + JSON.stringify(join(made, "stop")) + ")) clearInterval(keep); }, 40);";
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--input-type=module", "-e", script],
        { cwd: made, env: { ...childEnv(), [dataDirSetting]: durable }, stdio: ["ignore", "pipe", "pipe"] },
      );
      kids.push(child);
      const w = { tag, out: "", ask, reply, openReq };
      child.stdout?.on("data", (d) => {
        w.out += String(d);
      });
      return w;
    };
    const askWorker = async (w: { ask: string; reply: string }) => {
      rmSync(w.reply, { force: true });
      writeFileSync(w.ask, "x");
      const t0 = Date.now();
      while (!existsSync(w.reply) && Date.now() - t0 < 10_000) await sleep(20);
      return existsSync(w.reply) ? readFileSync(w.reply, "utf8") : "no reply";
    };
    const openInWorker = async (w: { openReq: string; reply: string }) => {
      rmSync(w.reply, { force: true });
      writeFileSync(w.openReq, "x");
      const t0 = Date.now();
      while (!existsSync(w.reply) && Date.now() - t0 < 10_000) await sleep(20);
      return existsSync(w.reply) ? readFileSync(w.reply, "utf8") : "no reply";
    };
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      // Process A: an old close that cannot be saved.
      blockLock(durable);
      const a = startWorker("A");
      await waitText(() => a.out, "A ");
      assert.match(a.out, /A AgentGateSaveError/, "worker A could not save its close");
      unblockLock(durable);
      // Process B saves an admin OPEN, which clears A's marker and writes a new order.
      const b = runGate(made, "let name = 'none'; try { g.setAgentComm(true); } catch (e) { name = e.name; } process.stdout.write(name + ' ' + String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(b.stdout.trim(), "none true", b.stderr);
      // Process C: a later close that cannot be saved, and records a newer marker.
      blockLock(durable);
      const c = startWorker("C");
      await waitText(() => c.out, "C ");
      assert.match(c.out, /C AgentGateSaveError/, "worker C could not save its close");
      assert.equal(existsSync(pendingMarker(made)), true, "C recorded its pending close");
      unblockLock(durable);
      // A's retry drops because of B's newer open while C's marker is still there, then C's retry
      // writes CLOSED and clears the marker.
      const t0 = Date.now();
      while (Date.now() - t0 < 20_000 && !(durableOpenText(durable) === "false" && !existsSync(pendingMarker(made)))) await sleep(50);
      assert.equal(durableOpenText(durable), "false", "C's retry wrote CLOSED");
      assert.equal(existsSync(pendingMarker(made)), false, "C's retry cleared the marker");
      assert.equal(await askWorker(a), "false", "A reads closed after C's close was saved");
      // C saves a later admin OPEN.
      assert.equal(await openInWorker(c), "opened none true", "C saved its admin open");
      assert.equal(durableOpenText(durable), "true", "the durable copy says OPEN");
      await sleep(1500);
      const bReads = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(bReads.stdout.trim(), "true", "a fresh process reads the later saved open");
      assert.equal(await askWorker(c), "true", "C reads its saved open");
      assert.equal(await askWorker(a), "true", "A follows the later saved admin open instead of staying closed");
    } finally {
      try {
        writeFileSync(join(made, "stop"), "x");
      } catch {
        /* gone */
      }
      for (const k of kids) k.kill();
      unblockLock(durable);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("an admin open reported as not saved because a private pending-close marker stayed does not leave OPEN in the durable copy", () => {
    const made = freshCwd("open-private-marker");
    const other = freshCwd("open-private-marker-other");
    const durable = freshCwd("open-private-marker-data");
    const env = { [dataDirSetting]: durable };
    try {
      assert.equal(runGate(made, "g.setAgentComm(false); process.stdout.write(String(g.isAgentCommOpen()));", env).stdout.trim(), "false");
      // A private marker that is a non-empty folder cannot be removed by the admin open.
      mkdirSync(pendingMarker(made), { recursive: true, mode: 0o700 });
      writeFileSync(join(pendingMarker(made), "kept"), "x", { mode: 0o600 });
      const opened = runGate(made, 'let name = "none"; try { g.setAgentComm(true); } catch (e) { name = e.name; } process.stdout.write(name + " " + String(g.isAgentCommOpen()));', env);
      assert.equal(opened.status, 0, opened.stderr);
      assert.equal(opened.stdout.trim(), "AgentGateSaveError false", "the admin is told the open was not saved, and this process stays closed");
      assert.equal(durableOpenText(durable), "false", "the durable copy was put back to CLOSED");
      const elsewhere = runGate(other, "process.stdout.write(String(g.isAgentCommOpen()));", env);
      assert.equal(elsewhere.stdout.trim(), "false", "a process with a different private folder reads closed");
      rmSync(pendingMarker(made), { recursive: true, force: true });
      const removed = runGate(other, "process.stdout.write(String(g.isAgentCommOpen()));", env);
      assert.equal(removed.stdout.trim(), "false", "removing the leftover marker by hand does not open the gate");
    } finally {
      rmSync(made, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("a process whose startup write check failed and whose old retry was dropped while a newer marker was present follows a later saved admin open", async () => {
    const made = freshCwd("retry-drop-stuck-startup");
    const durable = freshCwd("retry-drop-stuck-startup-data");
    const flag = join(made, "probe-fails");
    const kids: ReturnType<typeof spawn>[] = [];
    const sleep = (ms: number) => new Promise((d) => setTimeout(d, ms));
    const startWorker = (tag: string) => {
      const ask = join(made, "ask-" + tag);
      const reply = join(made, "reply-" + tag);
      const openReq = join(made, "open-" + tag);
      const script =
        "const g = await import(" + gateUrl() + "); const fs = await import('node:fs');" +
        " const first = g.isAgentCommOpen();" +
        " let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; }" +
        " process.stdout.write('" + tag + " ' + String(first) + ' ' + name + '\\n');" +
        " const keep = setInterval(() => {" +
        " if (fs.existsSync(" + JSON.stringify(ask) + ")) { fs.writeFileSync(" + JSON.stringify(reply) + ", String(g.isAgentCommOpen())); fs.rmSync(" + JSON.stringify(ask) + "); }" +
        " if (fs.existsSync(" + JSON.stringify(openReq) + ")) { let n = 'none'; try { g.setAgentComm(true); } catch (e) { n = e.name; } fs.writeFileSync(" + JSON.stringify(reply) + ", 'opened ' + n + ' ' + String(g.isAgentCommOpen())); fs.rmSync(" + JSON.stringify(openReq) + "); }" +
        " if (fs.existsSync(" + JSON.stringify(join(made, "stop")) + ")) clearInterval(keep); }, 40);";
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--import", probeFailPreload, "--input-type=module", "-e", script],
        { cwd: made, env: { ...childEnv(), [dataDirSetting]: durable, DESK_TEST_PROBE_FLAG: flag }, stdio: ["ignore", "pipe", "pipe"] },
      );
      kids.push(child);
      const w = { tag, out: "", ask, reply, openReq };
      child.stdout?.on("data", (d) => {
        w.out += String(d);
      });
      return w;
    };
    const waitReply = async (path: string) => {
      const t0 = Date.now();
      while (!existsSync(path) && Date.now() - t0 < 10_000) await sleep(20);
      return existsSync(path) ? readFileSync(path, "utf8") : "no reply";
    };
    const askWorker = async (w: { ask: string; reply: string }) => {
      rmSync(w.reply, { force: true });
      writeFileSync(w.ask, "x");
      return waitReply(w.reply);
    };
    const openInWorker = async (w: { openReq: string; reply: string }) => {
      rmSync(w.reply, { force: true });
      writeFileSync(w.openReq, "x");
      return waitReply(w.reply);
    };
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      // From here the durable folder fails its write check until the flag is removed.
      writeFileSync(flag, "x");
      blockLock(durable);
      const a = startWorker("A");
      await waitText(() => a.out, "A ");
      assert.match(a.out, /A false AgentGateSaveError/, "A starts closed after its failed startup write check and cannot save its close: " + a.out);
      unblockLock(durable);
      const b = runGate(made, "let name = 'none'; try { g.setAgentComm(true); } catch (e) { name = e.name; } process.stdout.write(name + ' ' + String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(b.stdout.trim(), "none true", b.stderr);
      blockLock(durable);
      const c = startWorker("C");
      await waitText(() => c.out, "C ");
      assert.match(c.out, /C false AgentGateSaveError/, "worker C could not save its close: " + c.out);
      assert.equal(existsSync(pendingMarker(made)), true, "C recorded its pending close");
      assert.equal(await askWorker(a), "false", "A reads closed while C's marker is there");
      unblockLock(durable);
      const t0 = Date.now();
      while (Date.now() - t0 < 20_000 && !(durableOpenText(durable) === "false" && !existsSync(pendingMarker(made)))) await sleep(50);
      assert.equal(durableOpenText(durable), "false", "C's retry wrote CLOSED");
      assert.equal(existsSync(pendingMarker(made)), false, "C's retry cleared the marker");
      // The folder can be written again.
      rmSync(flag, { force: true });
      assert.equal(await askWorker(a), "false", "A reads closed after C's close was saved");
      assert.equal(await openInWorker(c), "opened none true", "C saved its admin open");
      assert.equal(durableOpenText(durable), "true", "the durable copy says OPEN");
      let aReads = "false";
      const t1 = Date.now();
      while (Date.now() - t1 < 15_000 && aReads !== "true") {
        await sleep(250);
        aReads = await askWorker(a);
      }
      assert.equal(durableOpenText(durable), "true", "the later saved open is still saved");
      assert.equal(aReads, "true", "A follows the later saved admin open once the folder can be written");
    } finally {
      try {
        writeFileSync(join(made, "stop"), "x");
      } catch {
        /* gone */
      }
      for (const k of kids) k.kill();
      unblockLock(durable);
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  for (const startup of [false, true]) {
    it(
      "a process whose own retry saved its close follows a later saved admin open" + (startup ? ", even when its startup write check failed" : ""),
      async () => {
        const made = freshCwd("own-retry-saved-" + startup);
        const durable = freshCwd("own-retry-saved-data-" + startup);
        const flag = join(made, "probe-fails");
        const sleep = (ms: number) => new Promise((d) => setTimeout(d, ms));
        let child: ReturnType<typeof spawn> | null = null;
        const ask = join(made, "ask-a");
        const reply = join(made, "reply-a");
        const askA = async () => {
          rmSync(reply, { force: true });
          writeFileSync(ask, "x");
          const t0 = Date.now();
          while (!existsSync(reply) && Date.now() - t0 < 10_000) await sleep(20);
          return existsSync(reply) ? readFileSync(reply, "utf8") : "no reply";
        };
        try {
          assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
          if (startup) writeFileSync(flag, "x");
          blockLock(durable);
          const script =
            "const g = await import(" + gateUrl() + "); const fs = await import('node:fs');" +
            " const first = g.isAgentCommOpen();" +
            " let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; }" +
            " process.stdout.write('A ' + String(first) + ' ' + name + '\\n');" +
            " const keep = setInterval(() => { if (fs.existsSync(" + JSON.stringify(ask) + ")) { fs.writeFileSync(" + JSON.stringify(reply) + ", String(g.isAgentCommOpen())); fs.rmSync(" + JSON.stringify(ask) + "); }" +
            " if (fs.existsSync(" + JSON.stringify(join(made, "stop-a")) + ")) clearInterval(keep); }, 40);";
          child = spawn(
            process.execPath,
            ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, ...(startup ? ["--import", probeFailPreload] : []), "--input-type=module", "-e", script],
            { cwd: made, env: { ...childEnv(), [dataDirSetting]: durable, DESK_TEST_PROBE_FLAG: flag }, stdio: ["ignore", "pipe", "pipe"] },
          );
          let out = "";
          child.stdout?.on("data", (d) => {
            out += String(d);
          });
          await waitText(() => out, "A ");
          assert.match(out, startup ? /A false AgentGateSaveError/ : /A true AgentGateSaveError/, "A could not save its close: " + out);
          unblockLock(durable);
          const t0 = Date.now();
          while (Date.now() - t0 < 20_000 && !(durableOpenText(durable) === "false" && !existsSync(pendingMarker(made)))) await sleep(50);
          assert.equal(durableOpenText(durable), "false", "A's retry saved CLOSED to the durable copy");
          assert.equal(existsSync(pendingMarker(made)), false, "A's retry cleared the marker");
          assert.equal(await askA(), "false", "A reads closed right after its retry saved CLOSED");
          if (startup) rmSync(flag, { force: true });
          const b = runGate(made, "let name = 'none'; try { g.setAgentComm(true); } catch (e) { name = e.name; } process.stdout.write(name + ' ' + String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
          assert.equal(b.stdout.trim(), "none true", b.stderr);
          assert.equal(durableOpenText(durable), "true", "the later admin open is saved");
          let aReads = "false";
          const t1 = Date.now();
          while (Date.now() - t1 < 8_000 && aReads !== "true") {
            await sleep(250);
            aReads = await askA();
          }
          assert.equal(aReads, "true", "A follows the later saved admin open");
        } finally {
          try {
            writeFileSync(join(made, "stop-a"), "x");
          } catch {
            /* gone */
          }
          child?.kill();
          unblockLock(durable);
          rmSync(made, { recursive: true, force: true });
          rmSync(durable, { recursive: true, force: true });
        }
      },
    );
  }
  it("a restarted process saves its recorded pending close, so a fresh process reads CLOSED", async () => {
    const made = freshCwd("restart-pending-close");
    const other = freshCwd("restart-pending-close-other");
    const durable = freshCwd("restart-pending-close-data");
    let child: ReturnType<typeof spawn> | null = null;
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      blockLock(durable);
      const script =
        "const g = await import(" + gateUrl() + ");" +
        " let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; }" +
        " process.stdout.write('A ' + name + '\\n');";
      child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--input-type=module", "-e", script],
        { cwd: made, env: { ...childEnv(), [dataDirSetting]: durable }, stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      child.stdout?.on("data", (d) => {
        out += String(d);
      });
      await waitText(() => out, "A ");
      assert.match(out, /A AgentGateSaveError/, "A could not save its close: " + out);
      assert.equal(existsSync(pendingMarker(made)), true, "A recorded its pending close");
      // A restarts before its retry saved the close. The retry timer is gone with it.
      child.kill("SIGKILL");
      child = null;
      unblockLock(durable);
      assert.equal(durableOpenText(durable), "true", "the durable copy still says the older OPEN");
      // The restarted process reads the gate, which resumes the recorded close and saves CLOSED.
      const again = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(again.stdout.trim(), "false", "the restarted process stays closed");
      assert.equal(durableOpenText(durable), "false", "the restarted process saved its recorded close");
      // A fresh process with its own private folder cannot see A's marker.
      const fresh = runGate(other, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(fresh.stdout.trim(), "false", "a fresh process reads CLOSED after the recorded close was saved");
      // A later saved admin open still opens the restarted process.
      const opened = runGate(other, "let name = 'none'; try { g.setAgentComm(true); } catch (e) { name = e.name; } process.stdout.write(name + ' ' + String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(opened.stdout.trim(), "none true", opened.stderr);
      const after = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(after.stdout.trim(), "true", "the restarted process follows the later saved admin open");
    } finally {
      child?.kill();
      unblockLock(durable);
      rmSync(made, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });
  it("a read while a close is pending does not wait for another process's write lock", async () => {
    const made = freshCwd("read-nowait");
    const durable = freshCwd("read-nowait-data");
    const lockPath = join(durable, "agent-gate-write-lock.sqlite");
    const sleep = (ms: number) => new Promise((d) => setTimeout(d, ms));
    let holder: ReturnType<typeof spawn> | null = null;
    let child: ReturnType<typeof spawn> | null = null;
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      // Another process holds the durable write lock.
      holder = spawn(
        process.execPath,
        ["--input-type=module", "-e", "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(" + JSON.stringify(lockPath) + "); db.exec('BEGIN EXCLUSIVE'); process.stdout.write('held\\n'); setInterval(() => {}, 1000);"],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let held = "";
      holder.stdout?.on("data", (d) => {
        held += String(d);
      });
      await waitText(() => held, "held");
      const ask = join(made, "ask-a");
      const reply = join(made, "reply-a");
      const script =
        "const g = await import(" + gateUrl() + "); const fs = await import('node:fs');" +
        " let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; }" +
        " process.stdout.write('A ' + name + '\\n');" +
        " const keep = setInterval(() => { if (fs.existsSync(" + JSON.stringify(ask) + ")) { const t = Date.now(); const v = String(g.isAgentCommOpen()); fs.writeFileSync(" + JSON.stringify(reply) + ", v + ' ' + (Date.now() - t)); fs.rmSync(" + JSON.stringify(ask) + "); }" +
        " if (fs.existsSync(" + JSON.stringify(join(made, "stop-a")) + ")) clearInterval(keep); }, 10);";
      child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--input-type=module", "-e", script],
        { cwd: made, env: { ...childEnv(), [dataDirSetting]: durable }, stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      child.stdout?.on("data", (d) => {
        out += String(d);
      });
      await waitText(() => out, "A ");
      assert.match(out, /A AgentGateSaveError/, "A could not save its close while the lock was held: " + out);
      assert.equal(existsSync(pendingMarker(made)), true, "A recorded its pending close");
      for (let i = 0; i < 4; i++) {
        rmSync(reply, { force: true });
        writeFileSync(ask, "x");
        await waitText(() => (existsSync(reply) ? "ready" : ""), "ready");
        const [value, ms] = readFileSync(reply, "utf8").split(" ");
        assert.equal(value, "false", "the gate reads CLOSED while the pending close cannot take the lock");
        // A waiting lock attempt takes about 500 ms. One non-waiting try stays far below 250 ms.
        assert.ok(Number(ms) < 250, "read " + i + " waited for the lock: " + ms + " ms");
        await sleep(30);
      }
      // The timer retry is still scheduled: once the lock is released, CLOSED is saved with no further read.
      holder.kill("SIGKILL");
      holder = null;
      const t0 = Date.now();
      while (Date.now() - t0 < 15_000 && durableOpenText(durable) !== "false") await sleep(50);
      assert.equal(durableOpenText(durable), "false", "the timer retry saved CLOSED after the lock was released");
    } finally {
      try {
        writeFileSync(join(made, "stop-a"), "x");
      } catch {
        /* gone */
      }
      child?.kill("SIGKILL");
      holder?.kill("SIGKILL");
      rmSync(made, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });

  it("a restarted process whose marker kept no order token writes CLOSED over a later saved admin open", async () => {
    const made = freshCwd("marker-no-token");
    const other = freshCwd("marker-no-token-other");
    const durable = freshCwd("marker-no-token-data");
    const orderFile = join(durable, "agent-gate-order");
    let child: ReturnType<typeof spawn> | null = null;
    try {
      assert.equal(runGate(made, "g.setAgentComm(true); process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable }).stdout.trim(), "true");
      blockLock(durable);
      const script =
        "const g = await import(" + gateUrl() + ");" +
        " let name = 'none'; try { g.setAgentComm(false); } catch (e) { name = e.name; }" +
        " process.stdout.write('A ' + name + '\\n');";
      child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--experimental-loader", hooks, "--input-type=module", "-e", script],
        { cwd: made, env: { ...childEnv(), [dataDirSetting]: durable }, stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      child.stdout?.on("data", (d) => {
        out += String(d);
      });
      await waitText(() => out, "A ");
      assert.match(out, /A AgentGateSaveError/, "A could not save its close: " + out);
      child.kill("SIGKILL");
      child = null;
      unblockLock(durable);
      // A marker written by the older code holds no order token.
      writeFileSync(pendingMarker(made), "pending\n");
      rmSync(join(durable, "agent-gate-close-pending"), { force: true });
      const opened = runGate(other, "let name = 'none'; try { g.setAgentComm(true); } catch (e) { name = e.name; } process.stdout.write(name + ' ' + String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(opened.stdout.trim(), "none true", opened.stderr);
      assert.equal(durableOpenText(durable), "true", "the later admin open is saved");
      const orderAfterOpen = readFileSync(orderFile, "utf8").trim();
      assert.equal(existsSync(pendingMarker(made)), true, "the other private folder's open left A's marker");
      const again = runGate(made, "process.stdout.write(String(g.isAgentCommOpen()));", { [dataDirSetting]: durable });
      assert.equal(again.stdout.trim(), "false", "the restarted process reads CLOSED");
      // Recorded behaviour: with no remembered order, the resumed close writes CLOSED over the later saved open.
      assert.equal(durableOpenText(durable), "false", "the resumed close wrote CLOSED over the later saved admin open");
      assert.equal(readFileSync(orderFile, "utf8").trim(), orderAfterOpen, "the order file still names the later open");
    } finally {
      child?.kill("SIGKILL");
      unblockLock(durable);
      rmSync(made, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
      rmSync(durable, { recursive: true, force: true });
    }
  });
});
