import { describe, expect, test } from "bun:test";

import { createLogShipper } from "../src/logShip";

function stubSend(fail?: Error): { calls: string[][]; send: (lines: string[]) => Promise<void> } {
  const calls: string[][] = [];
  const send = async (lines: string[]): Promise<void> => {
    calls.push(lines);
    if (fail) throw fail;
  };
  return { calls, send };
}

describe("createLogShipper", () => {
  test("sends buffered lines together", async () => {
    const { calls, send } = stubSend();
    const shipper = createLogShipper({ send });
    shipper.push('{"msg":"a"}');
    shipper.push('{"msg":"b"}');
    await shipper.flush();

    expect(calls).toEqual([[ '{"msg":"a"}', '{"msg":"b"}' ]]);
    shipper.stop();
  });

  test("flushes immediately once the batch is full", async () => {
    const { calls, send } = stubSend();
    const shipper = createLogShipper({ send, maxLines: 2 });
    shipper.push("1");
    shipper.push("2");
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    shipper.stop();
  });

  test("reports a failure once and keeps the process running", async () => {
    const { send } = stubSend(new Error("worker HTTP 404"));
    const errors: string[] = [];
    const shipper = createLogShipper({ send, onError: (m) => errors.push(m) });
    shipper.push("1");
    await shipper.flush();
    shipper.push("2");
    await shipper.flush();

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("404");
    shipper.stop();
  });

  test("survives a network error without throwing", async () => {
    const errors: string[] = [];
    const send = async (): Promise<void> => {
      throw new Error("ECONNREFUSED");
    };
    const shipper = createLogShipper({ send, onError: (m) => errors.push(m) });
    shipper.push("1");
    await expect(shipper.flush()).resolves.toBeUndefined();
    expect(errors[0]).toContain("ECONNREFUSED");
    shipper.stop();
  });

  test("drops lines after stop", async () => {
    const { calls, send } = stubSend();
    const shipper = createLogShipper({ send });
    shipper.stop();
    shipper.push("1");
    await shipper.flush();
    expect(calls).toHaveLength(0);
  });
});
