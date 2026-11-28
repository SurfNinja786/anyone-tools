import { describe, expect, test } from "bun:test";
import { ensureRunDir, withHostLock } from "../src/locks";
import { PUBLISH_LOCK, RUN_DIR, STATE_LOCK } from "../src/paths";
import { FakeSys } from "./helpers/fake-sys";

describe("withHostLock", () => {
  test("creates the runtime directory at 0700, then holds the lock inside it", async () => {
    const sys = new FakeSys();
    const held = await withHostLock(sys, PUBLISH_LOCK, async () => sys.exists(PUBLISH_LOCK));
    expect(held).toBe(true);
    expect(await sys.stat(RUN_DIR)).toMatchObject({ type: "dir", mode: 0o700 });
    expect(await sys.exists(PUBLISH_LOCK)).toBe(false);
  });

  test("an existing runtime directory with a looser mode is set back to 0700", async () => {
    const sys = new FakeSys().seedDir(RUN_DIR, 0o755);
    await withHostLock(sys, STATE_LOCK, async () => {});
    expect((await sys.stat(RUN_DIR))?.mode).toBe(0o700);
  });

  test("as root the runtime directory is chowned to root", async () => {
    const sys = new FakeSys();
    await sys.mkdir(RUN_DIR, 0o700);
    await sys.chown(RUN_DIR, 1000, 1000);
    await ensureRunDir(sys, { asRoot: true });
    expect(await sys.stat(RUN_DIR)).toMatchObject({ uid: 0, gid: 0 });
  });

  test("a symlink in place of the runtime directory is refused", async () => {
    const sys = new FakeSys().seedDir("/tmp/elsewhere").seedLink(RUN_DIR, "/tmp/elsewhere");
    await expect(withHostLock(sys, STATE_LOCK, async () => {})).rejects.toMatchObject({ code: "ELOOP" });
  });
});
