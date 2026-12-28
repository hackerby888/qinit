// An entry number the node never registered, and an --out that disagrees with the IDL, both used to pass silently: zeros back, or a tx no trace ever showed.
import { beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EngineServer } from "@qinit/engine/server";
import { deriveIdentity, initK12 } from "@qinit/core";
import { loadWasmFixture, loadWasmFixtureIdl, wasmFixtureManifest, type WasmFixtureName } from "../../../../test-utils/wasm-fixtures";
import { saveContractIdl } from "../../src/contracts/idl-file";

const SLOT = 28;
const SEED = "d".repeat(55);
const cli = join(import.meta.dir, "../../src/index.tsx");

beforeAll(async () => {
    await initK12();
});

// a fixture is compiled for one slot; `env` lets a case hide the core checkout, whose catalog would lend a slot a system contract's source.
async function boot(options: { fixture?: WasmFixtureName; idl?: boolean; env?: Record<string, string> } = {}) {
    const fixture = options.fixture ?? "Counter";
    const slot = wasmFixtureManifest[fixture].slot;
    const server = new EngineServer();
    server.engine.deploy(slot, await loadWasmFixture(fixture), fixture);
    server.engine.fund((await deriveIdentity(SEED)).identity, 50n);
    const handle = await server.start(0);
    const cwd = mkdtempSync(join(tmpdir(), "qinit-call-entry-"));
    if (options.idl !== false) {
        saveContractIdl(slot, await loadWasmFixtureIdl(fixture), join(cwd, "qinit.idl.json"));
    }

    const run = async (...args: string[]) => {
        const child = Bun.spawn([process.execPath, cli, "call", ...args, "--rpc", handle.rpcBaseUrl], {
            cwd,
            env: { ...process.env, QINIT_NO_UPDATE: "1", ...options.env },
            stdout: "pipe",
            stderr: "pipe",
        });
        const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        return { code: child.exitCode, stdout, stderr };
    };
    const stop = () => {
        handle.stop();
        rmSync(cwd, { recursive: true, force: true });
    };

    return { run, stop, slot, cwd, server };
}

// A typo in an entry name used to be blamed on a missing IDL, sending the developer to rebuild instead of fixing the name.
test("an unknown entry name lists the names the IDL does know", async () => {
    const { run, stop } = await boot();
    try {
        const fn = await run("--fn", String(SLOT), "Nope");
        expect(fn.code).toBe(1);
        expect(fn.stdout).toContain("no fn named 'Nope' on contract 28 (known: Get)");
    } finally {
        stop();
    }
}, 60_000);

// Each case spawns the CLI twice, which on a Windows runner alone outlasts the default test timeout.
test("an unregistered fn number fails, an unregistered proc number warns and still sends", async () => {
    const { run, stop } = await boot();
    try {
        const fn = await run("--fn", String(SLOT), "99");
        expect(fn.code).toBe(1);
        expect(fn.stdout).toContain("no fn 99 on contract 28 (registered: 1)");

        const proc = await run("--proc", String(SLOT), "9", "--no-settle");
        expect(proc.code, proc.stdout).toBe(0);
        expect(proc.stdout).toContain("no proc 9 on contract 28 (registered: 1) — sending the tx anyway");
        expect(proc.stdout).toContain("tx ");
    } finally {
        stop();
    }
}, 60_000);

test("an --out that disagrees with the IDL is refused in either direction", async () => {
    const { run, stop } = await boot();
    try {
        const narrow = await run("--fn", String(SLOT), "Get", "--out", "uint32");
        expect(narrow.code, narrow.stdout).toBe(1);
        expect(narrow.stdout).toContain("--out uint32 reads 4 bytes; Counter.Get returns { uint64 } (8 bytes)");

        const wide = await run("--fn", String(SLOT), "Get", "--out", "id");
        expect(wide.code).toBe(1);
        expect(wide.stdout).toContain("--out id reads 32 bytes; Counter.Get returns { uint64 } (8 bytes)");
    } finally {
        stop();
    }
}, 60_000);

// once processed, a tx to an unregistered proc number ran nothing, so `--json` no longer calls it ok.
test("a processed tx to an unregistered proc number is not ok", async () => {
    const { run, stop } = await boot();
    try {
        const proc = await run("--proc", String(SLOT), "9", "--json");
        expect(proc.code, proc.stdout).toBe(1);
        const result = JSON.parse(proc.stdout.slice(proc.stdout.indexOf("{")));
        expect(result.ok).toBe(false);
        expect(result.error).toContain("no proc 9 on contract 28 (registered: 1): the transaction was processed and ran nothing");
    } finally {
        stop();
    }
}, 60_000);

// with an amount the qu still moves to the contract, so calling that a failure would have a script pay again.
test("a processed tx to an unregistered proc number that carries an amount is ok", async () => {
    const { run, stop } = await boot();
    try {
        const proc = await run("--proc", String(SLOT), "9", "--amount", "7", "--seed", SEED, "--json");
        expect(proc.code, proc.stdout).toBe(0);
        const result = JSON.parse(proc.stdout.slice(proc.stdout.indexOf("{")));
        expect(result.ok).toBe(true);
        expect(result.tx).toBeTruthy();
    } finally {
        stop();
    }
}, 60_000);

// with no schema the bytes went out as typed, and the engine zero-filled or cut whatever did not fit.
test("with no IDL, an input of another size than the node registered is refused", async () => {
    const hidden = mkdtempSync(join(tmpdir(), "qinit-call-entry-nocore-"));
    const { run, stop, slot } = await boot({ idl: false, env: { QINIT_CORE: "", QINIT_CACHE: hidden } });
    try {
        const wide = await run("--fn", String(slot), "1", "--in", "5uint64", "--out", "uint64");
        expect(wide.code, wide.stdout).toBe(1);
        expect(wide.stdout).toContain(`bad input: encodes to 8 bytes, the node registered fn ${slot}/1 with 1`);

        // the negative row: the size the node registered still goes through.
        const exact = await run("--fn", String(slot), "1", "--out", "uint64");
        expect(exact.code, exact.stdout).toBe(0);
    } finally {
        stop();
        rmSync(hidden, { recursive: true, force: true });
    }
}, 60_000);

// the wizard never offered a notification, while the one-shot form sent a transaction that stood in for the oracle.
test("a notification is refused as a procedure, by name and by number", async () => {
    const { run, stop, slot } = await boot({ fixture: "OracleInline" });
    try {
        const notification = (await loadWasmFixtureIdl("OracleInline")).procedures.find((entry) => entry.notification)!;

        for (const entry of [notification.name, String(notification.inputType)]) {
            const refused = await run("--proc", String(slot), entry, "--no-settle");
            expect(refused.code, refused.stdout).toBe(1);
            // the panel wraps the line, so only its start is one piece.
            expect(refused.stdout).toContain(`${notification.name} is an oracle notification on contract ${slot}`);
        }

        // the negative row: an ordinary procedure of the same contract is not mistaken for one.
        const query = await run("--proc", String(slot), "Query", "--no-settle");
        expect(query.stdout).not.toContain("oracle notification");
    } finally {
        stop();
    }
}, 90_000);

// a procedure's output exists only in its trace frame, so a refusal the contract reported there read as a plain "processed".
test("a processed procedure shows what it returned without --trace, and none of the trace", async () => {
    const { run, stop, slot, server } = await boot({ fixture: "ApiProbe" });
    try {
        const human = await run("--proc", String(slot), "Act", "--in", "0, 0, 0, 0", "--seed", SEED);
        expect(human.code, human.stdout).toBe(0);
        expect(human.stdout).toContain("processed");
        expect(human.stdout).toMatch(/out\s+-1\n/);
        expect(human.stdout).not.toContain("state");

        const json = await run("--proc", String(slot), "Act", "--in", "0, 0, 0, 0", "--seed", SEED, "--json");
        expect(json.code, json.stdout).toBe(0);
        const envelope = JSON.parse(json.stdout.trim().split("\n").pop()!);
        expect(envelope.out, json.stdout).toBe("-1");
        expect(Object.keys(envelope)).not.toContain("state");
        expect(Object.keys(envelope)).not.toContain("warnings");

        // an empty output struct still has a byte on the wire, which is not something the procedure returned.
        const counter = await boot();
        try {
            const empty = await counter.run("--proc", String(counter.slot), "Inc", "--seed", SEED, "--json");
            expect(empty.code, empty.stdout).toBe(0);
            expect(JSON.parse(empty.stdout.trim().split("\n").pop()!)).toMatchObject({ ok: true, out: null });
        } finally {
            counter.stop();
        }

        // tracing off leaves no frame: the call still passes, says nothing about a trace and does not switch tracing on.
        await server.engine.setDebug(false);
        const untraced = await run("--proc", String(slot), "Act", "--in", "0, 0, 0, 0", "--seed", SEED, "--json");
        expect(untraced.code, untraced.stdout).toBe(0);
        const untracedEnvelope = JSON.parse(untraced.stdout.trim().split("\n").pop()!);
        expect(untracedEnvelope).toMatchObject({ ok: true, out: null });
        expect(Object.keys(untracedEnvelope)).not.toContain("warnings");
        expect((await server.engine.debugTrace(0, 1)).enabled).toBe(false);
    } finally {
        stop();
    }
}, 90_000);

