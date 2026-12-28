import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EngineServer } from "@qinit/engine/server";
import { WASM_ABI_VERSION } from "@qinit/core";
import { CLI_TEST_TIMEOUT_MS, removeDirWithRetry, runCli } from "../../../../test-utils/cli";

// a simulator whose whoami answer is swapped, the way one left running by another qinit version answers
function answeringAs(target: string, whoami: object) {
    return Bun.serve({
        port: 0,
        fetch: (request) => {
            const url = new URL(request.url);
            return url.pathname.endsWith("/whoami") ? Response.json(whoami) : fetch(target + url.pathname + url.search, { method: request.method, body: request.body });
        },
    });
}

test(
    "node status names a running node that speaks another wasm ABI",
    async () => {
        const server = new EngineServer();
        // the default sink prints two lines per tick into the test output
        server.engine.onLog = () => {};
        const handle = await server.start(0);
        const scratch = mkdtempSync(join(tmpdir(), "qinit-node-status-"));
        const older = answeringAs(handle.rpcBaseUrl, { backend: "simulator", abi: WASM_ABI_VERSION - 1 });
        const silent = answeringAs(handle.rpcBaseUrl, { backend: "simulator" });
        const status = async (rpc: string) => JSON.parse((await runCli(["node", "status", "--rpc", rpc, "--scratch-dir", scratch, "--json"])).stdout);
        const abiLines = (answer: { lines: { text: string; ok: boolean | null }[] }) => answer.lines.filter((line) => line.text.includes("wasm ABI"));

        try {
            const same = await status(handle.rpcBaseUrl);
            expect(same.abi).toBe(WASM_ABI_VERSION);
            expect(abiLines(same)).toEqual([]);

            const behind = await status(`http://127.0.0.1:${older.port}`);
            expect(behind.abi).toBe(WASM_ABI_VERSION - 1);
            expect(abiLines(behind)).toHaveLength(1);
            expect(abiLines(behind)[0].ok).toBe(false);
            expect(abiLines(behind)[0].text).toContain(`speaks wasm ABI ${WASM_ABI_VERSION - 1}`);
            expect(abiLines(behind)[0].text).toContain("qinit node run --restart");

            const unknown = await status(`http://127.0.0.1:${silent.port}`);
            expect(unknown.abi).toBeNull();
            expect(abiLines(unknown)).toHaveLength(1);
            expect(abiLines(unknown)[0].ok).toBeNull();
            expect(abiLines(unknown)[0].text).toContain("does not report its wasm ABI");
        } finally {
            older.stop(true);
            silent.stop(true);
            handle.stop();
            removeDirWithRetry(scratch);
        }
    },
    CLI_TEST_TIMEOUT_MS,
);
