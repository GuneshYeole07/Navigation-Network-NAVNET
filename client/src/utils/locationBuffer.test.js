import { beforeEach, describe, expect, it } from "vitest";
import { bufferPosition, bufferedCount, flushPositions } from "./locationBuffer";

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const fill = (n) => {
  for (let i = 0; i < n; i++) bufferPosition("t1", { lat: 18.5, lng: 73.8 + i * 1e-4, recordedAt: i * 5000 });
};

describe("offline position buffer upload", () => {
  beforeEach(() => store.clear());

  it("uploads oldest first in chunks, pausing between them (the server takes one upload per 500 ms)", async () => {
    fill(450);
    const log = [];
    const sent = await flushPositions("t1", async (event, { points }) => log.push(`${event} ${points.length} from ${points[0].recordedAt}`), {
      pause: async (ms) => log.push(`pause ${ms}`),
    });
    expect(sent).toBe(450);
    expect(log).toEqual(["location:batch 200 from 0", "pause 600", "location:batch 200 from 1000000", "pause 600", "location:batch 50 from 2000000"]);
    expect(bufferedCount("t1")).toBe(0);
  });

  it("stops on a failed upload and keeps what wasn't sent", async () => {
    fill(450);
    let calls = 0;
    const emit = async () => {
      if (++calls === 2) throw new Error("timeout");
    };
    await expect(flushPositions("t1", emit, { pause: async () => {} })).rejects.toThrow("timeout");
    expect(bufferedCount("t1")).toBe(250);
  });
});
