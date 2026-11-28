import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net, { type AddressInfo } from "node:net";
import { tcpReachable } from "../src/net";

let server: net.Server;
let port = 0;

beforeAll(async () => {
  server = net.createServer((s) => s.destroy());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

describe("tcpReachable", () => {
  test("true for listening port, false for closed", async () => {
    expect(await tcpReachable("127.0.0.1", port, 1000)).toBe(true);
    expect(await tcpReachable("127.0.0.1", 1, 1000)).toBe(false);
  });
});
