// `qinit node` and `qinit info` learn whether the node ticks from two tick readings; the wait between them ends as soon as the tick has moved.
import { test, expect } from "bun:test";
import { nodeStatus } from "../../src/ops/node";

// a node that answers each tick reading from a script, the last one repeated
function nodeAnswering(ticks: number[]) {
    let asked = 0;
    const server = Bun.serve({
        port: 0,
        fetch: (request) => {
            if (!new URL(request.url).pathname.endsWith("/tick-info")) {
                return Response.json({ contracts: [] });
            }
            const tick = ticks[Math.min(asked, ticks.length - 1)];
            asked++;
            return Response.json({ tickInfo: { tick, epoch: 1 } });
        },
    });
    return { url: `http://127.0.0.1:${server.port}`, asked: () => asked, stop: () => server.stop(true) };
}

test("node status stops waiting at the first tick change", async () => {
    const node = nodeAnswering([10, 10, 11]);
    try {
        expect(await nodeStatus(node.url)).toMatchObject({ up: true, ticking: true, tick: 11 });
        expect(node.asked()).toBe(3);
    } finally {
        node.stop();
    }
});

test("a node whose tick stands still is reported as not ticking, after the whole window", async () => {
    const node = nodeAnswering([10]);
    try {
        expect(await nodeStatus(node.url)).toMatchObject({ up: true, ticking: false, tick: 10 });
        expect(node.asked()).toBe(13);
    } finally {
        node.stop();
    }
});
