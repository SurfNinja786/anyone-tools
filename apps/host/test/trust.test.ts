import { describe, expect, test } from "bun:test";
import { sourceTrustWarnings } from "../src/trust";
import { FakeSys } from "./helpers/fake-sys";

describe("sourceTrustWarnings", () => {
  test("a root-owned path with no group or world write is fine", async () => {
    const sys = new FakeSys().seedDir("/srv/anyone-site", 0o755);
    expect(await sourceTrustWarnings(sys, "/srv/anyone-site", [0])).toEqual([]);
  });

  test("warns about a group- or world-writable folder anywhere up the path", async () => {
    const sys = new FakeSys().seedDir("/home/me/site", 0o755);
    await sys.chmod("/home/me", 0o775);
    await sys.chmod("/home", 0o757);
    expect(await sourceTrustWarnings(sys, "/home/me/site", [0])).toEqual([
      "/home/me can be changed by other users (mode 775)",
      "/home can be changed by other users (mode 757)",
    ]);
  });

  test("a sticky world-writable folder like /tmp is not flagged for its mode", async () => {
    const sys = new FakeSys().seedDir("/tmp/site", 0o755);
    await sys.chmod("/tmp", 0o1777);
    expect(await sourceTrustWarnings(sys, "/tmp/site", [0])).toEqual([]);
  });

  test("warns about an owner that is neither root nor a trusted uid (SUDO_UID)", async () => {
    const sys = new FakeSys().seedDir("/home/me/site", 0o755);
    await sys.chown("/home/me/site", 1000, 1000);
    await sys.chown("/home/me", 1001, 1001);
    expect(await sourceTrustWarnings(sys, "/home/me/site", [0, 1000])).toEqual(["/home/me is owned by uid 1001"]);
  });
});
