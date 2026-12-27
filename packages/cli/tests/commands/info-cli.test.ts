import { expect, test } from "bun:test";
import { join } from "node:path";

const cli = join(import.meta.dir, "../../src/index.tsx");

async function runJson(...args: string[]) {
    const child = Bun.spawn([process.execPath, cli, ...args, "--json"], { stdout: "pipe", stderr: "pipe" });
    const [stdout] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code: child.exitCode, result: JSON.parse(stdout.trim()) };
}

test("info --json reports the setup as one object, with no node running", async () => {
    // An unroutable RPC keeps the node probe from reaching anything a developer happens to be running.
    const { code, result: setup } = await runJson("info", "--rpc", "http://127.0.0.1:1");

    expect(code).toBe(0);
    expect(Object.keys(setup).sort()).toEqual(["compiler", "core", "error", "ok", "qinit", "runtime"]);
    expect([setup.ok, setup.error]).toEqual([true, null]);

    expect(setup.qinit.version).toMatch(/^\d+\.\d+\.\d+/);
    // The compiler protocol is what a node checks a deployed artifact against, so it has to be a number.
    expect(typeof setup.compiler.protocolVersion).toBe("number");
    expect(setup.compiler.snapshotHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(setup.compiler.coreCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(["clang", "typescript", "typescript (default)"]).toContain(setup.compiler.backend);
    expect(["core", "simulator", "simulator (default)"]).toContain(setup.runtime.runtime);

    // Nothing is listening on port 1, so the probe has to degrade rather than hang or throw.
    expect(setup.runtime.node).toBe("not reachable");
});

test("version --json and strip --json carry ok and error", async () => {
    const { result: version } = await runJson("version");
    expect(version).toEqual({ ok: true, error: null, version: expect.stringMatching(/^\d+\.\d+\.\d+/) });

    const contract = join(import.meta.dir, "../../../../fixtures/Counter.h");
    const stripped = await runJson("strip", contract);
    expect(stripped).toEqual({ code: 0, result: { ok: true, error: null, file: contract } });

    const missing = await runJson("strip", join(import.meta.dir, "missing.h"));
    expect(missing.code).toBe(1);
    expect(missing.result.ok).toBe(false);
    expect(missing.result.error).toContain("missing.h");
});
