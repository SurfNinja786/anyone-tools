import type { LogLevel } from "@anyone-tools/common";
import type { Ctx } from "../../src/context";
import type { AnyoneNet } from "../../src/wire";
import { fakeNet, type FakeNet } from "./fake-net";
import { FakeSys, fakeSleep } from "./fake-sys";

export interface TestCtx {
  ctx: Ctx;
  sys: FakeSys;
  net: FakeNet;
  out: string[];
  err: string[];
  asked: string[];
  logs: { level: LogLevel; msg: string }[];
}

/** A Ctx over fakes. `answers` are returned by prompt() in order (null when they run out). */
export function makeCtx(
  opts: {
    sys?: FakeSys;
    net?: FakeNet;
    answers?: string[];
    interactive?: boolean;
    uid?: number;
    sudoUid?: number | null;
    arch?: string;
    anyone?: Partial<AnyoneNet>;
    cwd?: string;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): TestCtx {
  const sys = opts.sys ?? new FakeSys();
  const net = opts.net ?? fakeNet();
  const answers = [...(opts.answers ?? [])];
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const logs: TestCtx["logs"] = [];
  const anyone: AnyoneNet = {
    probe: async () => ({ up: true, detail: "HTTP 200 in 800 ms" }),
    fetchList: async () => {
      throw new Error("no hosts list in this test");
    },
    networkCheck: async () => ({ state: "ok", detail: "hosts list from signer" }),
    // No control socket by default, so the probe sequences of older tests are unchanged.
    refreshDescriptor: async () => ({ ok: false, detail: "not available: no control socket in this test" }),
    ...opts.anyone,
  };
  const ctx: Ctx = {
    sys,
    net,
    anyone,
    io: {
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      prompt: async (q) => {
        asked.push(q);
        return answers.length ? answers.shift()! : null;
      },
      interactive: opts.interactive ?? false,
    },
    log: (level, msg) => void logs.push({ level, msg }),
    uid: opts.uid ?? 0,
    sudoUid: opts.sudoUid ?? null,
    arch: opts.arch ?? "x64",
    cwd: opts.cwd ?? "/root",
    sleep: opts.sleep ?? fakeSleep(sys),
    // The fake clock is the monotonic clock too: fakeSleep advances it.
    monotonicNow: () => sys.now(),
    random: (n) => crypto.getRandomValues(new Uint8Array(n)),
  };
  return { ctx, sys, net, out, err, asked, logs };
}
