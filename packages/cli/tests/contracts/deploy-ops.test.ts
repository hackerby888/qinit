// Deploy failure classification must name the actual cause: these pin the loud messages so reporting a slot as empty when the registry was unreadable reds CI.
import { test, expect, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LITE_TX, UploadBegin } from "@qinit/proto";
import { generateClient } from "@qinit/build";
import { LiteRpc } from "@qinit/core";
import { VirtualNode } from "@qinit/engine";
import { EngineServer } from "@qinit/engine/server";
import { loadWasmFixture as wasm, loadWasmFixtureIdl, wasmFixtureManifest } from "../../../../test-utils/wasm-fixtures";
import { deployContract, tickFailureMessage, classifyConfirm, updateDeploymentSteps } from "../../src/ops/deploy";

test("updateDeploymentSteps preserves detail and records elapsed time", () => {
    const active = updateDeploymentSteps({}, { step: "build", state: "active", pct: 25 }, 100);
    const done = updateDeploymentSteps(active, { step: "build", state: "ok", detail: "built" }, 145);

    expect(done.build).toEqual({
        state: "ok",
        detail: "built",
        pct: 25,
        startedAt: 100,
        elapsedMs: 45,
    });
});

test("tickFailureMessage: unreachable is distinct from not-ticking", () => {
    expect(tickFailureMessage(true, "http://x")).toBe("node not ticking");
    const m = tickFailureMessage(false, "http://127.0.0.1:41841");
    expect(m).toContain("unreachable");
    expect(m).toContain("http://127.0.0.1:41841");
    expect(m).toContain("qinit node run");
});

test("classifyConfirm: registry-unreadable vs slot-empty vs wrong-code", () => {
    expect(classifyConfirm({ present: false, regOk: false, onNode: "", want: "ab" }).reason).toBe("registry-unreadable");
    expect(classifyConfirm({ present: false, regOk: true, onNode: "", want: "ab" }).reason).toBe("empty");
    const wc = classifyConfirm({
        present: true,
        regOk: true,
        onNode: "deadbeef0000",
        want: "cafebabe0000",
    });
    expect(wc.reason).toBe("wrong-code");
    expect(wc.note).toContain("deadbeef");
    expect(wc.note).toContain("cafebabe");
    // the key fix: a registry that never read back is NOT reported as "slot empty"
    expect(classifyConfirm({ present: false, regOk: false, onNode: "", want: "x" }).detail).not.toContain("slot empty");

    // the node's own account wins over what the slot looks like, and an upload short of chunks is named as that.
    const refused = classifyConfirm({
        present: false,
        regOk: true,
        onNode: "",
        want: "ab",
        refusal: { code: "abi-mismatch", message: "unsupported Wasm ABI version 6; expected 7" },
    });
    expect(refused.reason).toBe("deploy-refused");
    expect(refused.detail).toBe("node refused deploy: unsupported Wasm ABI version 6; expected 7");
    // a node too old to report its ABI up front: the refusal has to name the restart, not "fix the cause".
    expect(refused.note).toContain("`qinit node run --restart`");
    expect(
        classifyConfirm({ present: false, regOk: true, onNode: "", want: "ab", refusal: { code: "incomplete", message: "upload incomplete (3/4 chunks)" } })
            .note,
    ).toContain("every chunk");
});

const envPrev = process.env.QINIT_NO_UPDATE;
const dirs: string[] = [];
afterEach(() => {
    if (envPrev === undefined) delete process.env.QINIT_NO_UPDATE;
    else process.env.QINIT_NO_UPDATE = envPrev;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("deployContract: an unreachable node yields a loud 'unreachable' error (not 'not ticking')", async () => {
    process.env.QINIT_NO_UPDATE = "1"; // skip the verify-tool auto-update network call
    const core = mkdtempSync(join(tmpdir(), "qinit-dep-"));
    dirs.push(core);
    const rpc: any = {
        tickInfo: async () => {
            throw new Error("ECONNREFUSED");
        },
        fundedSeed: async () => undefined,
    };
    const r = await deployContract(
        {
            contractPath: join(core, "none.h"),
            name: "X",
            core,
            rpcBaseUrl: "http://127.0.0.1:1",
            rpc,
        },
        () => {},
    );
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/unreachable/);
}, 25000);

test("deployContract: an active upload fails before tick waiting, slot resolution, or build", async () => {
    const core = mkdtempSync(join(tmpdir(), "qinit-dep-"));
    dirs.push(core);
    let tickCalls = 0;
    let registryCalls = 0;
    const rpc: any = {
        dynUpload: async () => ({
            active: true,
            sessionId: "77",
            receivedCount: 3,
            chunkCount: 9,
        }),
        tickInfo: async () => {
            tickCalls++;
            return { tick: 1 };
        },
        dynRegistry: async () => {
            registryCalls++;
            return { contracts: [], slotBase: 28, slotCount: 4 };
        },
    };
    const events: any[] = [];

    const r = await deployContract(
        {
            contractPath: join(core, "missing.h"),
            name: "Busy",
            core,
            rpcBaseUrl: "http://unused",
            rpc,
        },
        (event) => events.push(event),
    );

    const error = "another contract upload is active (session 77, 3/9 chunks); wait for it to complete";
    expect(r).toEqual({ ok: false, error });
    expect(tickCalls).toBe(0);
    expect(registryCalls).toBe(0);
    expect(events).toContainEqual({ step: "upload", state: "fail", detail: error });
});

test("deployContract: an abandoned upload is waited out instead of refused", async () => {
    process.env.QINIT_NO_UPDATE = "1";
    const core = mkdtempSync(join(tmpdir(), "qinit-dep-"));
    dirs.push(core);
    let polls = 0;
    let tick = 0;
    const rpc: any = {
        // The first two reads show a session nobody is feeding; the node drops it before the third.
        dynUpload: async () => {
            polls++;
            const abandoned = polls <= 2;
            return { active: abandoned, sessionId: "77", receivedCount: 3, chunkCount: 9, idleTicks: 30 + polls, staleAfterTicks: 32 };
        },
        tickInfo: async () => ({ tick: (tick += 1), epoch: 1 }),
        hurryToTick: async (target: number) => target,
        dynRegistry: async () => ({ contracts: [], slotBase: 28, slotCount: 4 }),
    };
    const events: any[] = [];

    // Past preflight the mock registry has no slots to offer, which is the point: the wait is over by then.
    const r = await deployContract({ contractPath: join(core, "missing.h"), name: "Patient", core, rpcBaseUrl: "http://unused", rpc }, (event) =>
        events.push(event),
    ).catch((error: Error) => ({ ok: false, error: error.message }));

    expect(polls).toBeGreaterThanOrEqual(3);
    expect(events.some((event) => event.step === "upload" && event.state === "active" && /waiting for an abandoned upload/.test(event.detail))).toBe(true);
    expect(events.some((event) => event.step === "upload" && event.state === "fail")).toBe(false);
    expect(r.ok).toBe(false);
    expect(r.error).not.toMatch(/upload/);
});

test("deployContract: an upload that is still being fed is refused, idle time and all", async () => {
    const core = mkdtempSync(join(tmpdir(), "qinit-dep-"));
    dirs.push(core);
    let polls = 0;
    let tick = 0;
    const rpc: any = {
        dynUpload: async () => {
            polls++;
            return { active: true, sessionId: "77", receivedCount: 2 + polls, chunkCount: 9, idleTicks: 0, staleAfterTicks: 32 };
        },
        tickInfo: async () => ({ tick: (tick += 1), epoch: 1 }),
        hurryToTick: async (target: number) => target,
        dynRegistry: async () => ({ contracts: [], slotBase: 28, slotCount: 4 }),
    };

    const r = await deployContract({ contractPath: join(core, "missing.h"), name: "Busy", core, rpcBaseUrl: "http://unused", rpc }, () => {});

    expect(r).toEqual({ ok: false, error: "another deploy is in progress (session 77, 3/9 chunks, idle 0 ticks); retry when it finishes" });
});

test("deployContract rejects an invalid slot before node work", async () => {
    let nodeCalls = 0;
    const rpc: any = {
        dynUpload: async () => {
            nodeCalls++;
        },
        tickInfo: async () => {
            nodeCalls++;
        },
        dynRegistry: async () => {
            nodeCalls++;
        },
    };

    await expect(
        deployContract(
            {
                contractPath: "unused.h",
                name: "InvalidSlot",
                core: "unused",
                rpcBaseUrl: "http://unused",
                slotOverride: Number.NaN,
                rpc,
            },
            () => {},
        ),
    ).rejects.toThrow("contract slot must be an integer from 1 to 1023");
    expect(nodeCalls).toBe(0);
});

// a node ticks between a client's reads; a slot armed by a DEPLOY is constructed at the head of the node's next tick.
function tickingNode(node: VirtualNode, tick: number): { tick: number; epoch: number } {
    node.sim.advance();
    return { tick, epoch: 1 };
}

test("deployContract: racing deployments preserve the winner's occupied slot", async () => {
    process.env.QINIT_NO_UPDATE = "1";
    const core = mkdtempSync(join(tmpdir(), "qinit-dep-"));
    dirs.push(core);
    const contractPath = join(core, "Race.h");
    await Bun.write(contractPath, "struct Race {};");
    const node = await VirtualNode.create({
        mempool: false,
        fees: "off",
        slotBase: wasmFixtureManifest.Counter.slot,
    });
    let preflights = 0;
    let releasePreflights!: () => void;
    const preflightBarrier = new Promise<void>((resolve) => (releasePreflights = resolve));
    let releaseWinner!: () => void;
    const loserSawWinner = new Promise<void>((resolve) => (releaseWinner = resolve));

    const createRpc = () => {
        let tick = 0;
        const stats = { sessionId: null as bigint | null, chunks: 0 };
        const rpc: any = {
            stats,
            dynUpload: async () => {
                if (stats.sessionId === null && preflights < 2) {
                    preflights++;
                    if (preflights === 2) releasePreflights();
                    await preflightBarrier;
                }
                const state = await node.dynUpload();
                if (state.active && stats.sessionId !== null && state.sessionId !== String(stats.sessionId)) releaseWinner();
                return state;
            },
            tickInfo: async () => tickingNode(node, (tick += 10)),
            hurryToTick: async () => 0, // no dev route: deploy waits the chain out, as it does on mainnet
            fundedSeed: async () => undefined,
            dynRegistry: () => node.dynRegistry(),
            directDeploy: async () => null,
            putContractSource: (slot: number, source: string) => node.putContractSource(slot, source),
            broadcastTx: async (bytes: Uint8Array) => {
                const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                const inputType = view.getUint16(76, true);
                const inputSize = view.getUint16(78, true);
                const payload = bytes.subarray(80, 80 + inputSize);
                if (inputType === LITE_TX.UPLOAD_BEGIN) {
                    stats.sessionId = UploadBegin.wrap(payload).sessionId;
                } else if (inputType === LITE_TX.UPLOAD_CHUNK) {
                    stats.chunks++;
                } else if (inputType === LITE_TX.DEPLOY) {
                    await loserSawWinner;
                }
                return node.broadcastTx(bytes);
            },
        };
        return rpc;
    };

    const artifact = { wasm: await wasm("Counter") };
    const rpcA = createRpc();
    const rpcB = createRpc();
    const opts = (name: string, rpc: any) => ({
        contractPath,
        name,
        core,
        rpcBaseUrl: "http://unused",
        seed: "a".repeat(55),
        slotOverride: wasmFixtureManifest.Counter.slot,
        artifact,
        backend: "core" as const,
        rpc,
    });

    const first = await Promise.all([deployContract(opts("RaceA", rpcA), () => {}), deployContract(opts("RaceB", rpcB), () => {})]);
    const winner = first.findIndex((r) => r.ok);
    const loser = 1 - winner;
    expect(winner).toBeGreaterThanOrEqual(0);
    expect(first[loser].error).toMatch(/^another deploy is in progress \(session \d+, \d+\/\d+ chunks, idle \d+ ticks\); retry when it finishes$/);
    const rpcs = [rpcA, rpcB];
    expect(rpcs[winner].stats.chunks).toBeGreaterThan(0);
    expect(rpcs[loser].stats.chunks).toBe(0);

    await expect(deployContract(opts(loser === 0 ? "RaceA" : "RaceB", rpcs[loser]), () => {})).rejects.toThrow(/slot \d+ is occupied by 'Race[AB]'/);
    expect(rpcs[loser].stats.chunks).toBe(0);
}, 20000);

// A DEPLOY names the tick it must run in, so a slow sign-and-broadcast is dropped for a tick already passed; this pins the resend, as upload already does.
test("deployContract: a DEPLOY dropped for a missed tick is resent", async () => {
    process.env.QINIT_NO_UPDATE = "1";
    const core = mkdtempSync(join(tmpdir(), "qinit-dep-"));
    dirs.push(core);
    const contractPath = join(core, "Missed.h");
    await Bun.write(contractPath, "struct Missed {};");
    const node = await VirtualNode.create({
        mempool: false,
        fees: "off",
        slotBase: wasmFixtureManifest.Counter.slot,
    });

    let tick = 0;
    let deployBroadcasts = 0;
    const rpc: any = {
        dynUpload: () => node.dynUpload(),
        tickInfo: async () => tickingNode(node, (tick += 10)),
        hurryToTick: async () => 0,
        fundedSeed: async () => undefined,
        dynRegistry: () => node.dynRegistry(),
        directDeploy: async () => null,
        putContractSource: (slot: number, source: string) => node.putContractSource(slot, source),
        broadcastTx: async (bytes: Uint8Array) => {
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const inputType = view.getUint16(76, true);

            if (inputType === LITE_TX.DEPLOY) {
                deployBroadcasts++;
                // Swallow the first one exactly as a node does with a tick that has already passed: accepted on the wire, never executed.
                if (deployBroadcasts === 1) {
                    return { ok: true, transactionId: "missed-its-tick" };
                }
            }

            return node.broadcastTx(bytes);
        },
    };

    const result = await deployContract(
        {
            contractPath,
            name: "Missed",
            core,
            rpcBaseUrl: "http://unused",
            seed: "a".repeat(55),
            slotOverride: wasmFixtureManifest.Counter.slot,
            artifact: { wasm: await wasm("Counter") },
            backend: "core" as const,
            rpc,
        },
        () => {},
    );

    expect(deployBroadcasts).toBeGreaterThan(1);
    expect(result.reason).toBeUndefined();
    expect(result.armed).toBe(true);
    expect(result.ok).toBe(true);
}, 20000);

// a core node accepts a DEPLOY on the wire and refuses it inside the tick, so the broadcast result says nothing; the recorded outcome does.
test("deployContract: a DEPLOY the node refused fails at once with the node's reason, and is not resent", async () => {
    process.env.QINIT_NO_UPDATE = "1";
    const core = mkdtempSync(join(tmpdir(), "qinit-dep-"));
    dirs.push(core);
    const contractPath = join(core, "Refused.h");
    await Bun.write(contractPath, "struct Refused {};");
    const node = await VirtualNode.create({
        mempool: false,
        fees: "off",
        slotBase: wasmFixtureManifest.Counter.slot,
    });

    let tick = 0;
    let deployBroadcasts = 0;
    const rpc: any = {
        dynUpload: () => node.dynUpload(),
        tickInfo: async () => tickingNode(node, (tick += 10)),
        hurryToTick: async () => 0,
        fundedSeed: async () => undefined,
        dynRegistry: () => node.dynRegistry(),
        directDeploy: async () => null,
        putContractSource: (slot: number, source: string) => node.putContractSource(slot, source),
        broadcastTx: async (bytes: Uint8Array) => {
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            if (view.getUint16(76, true) !== LITE_TX.DEPLOY) {
                return node.broadcastTx(bytes);
            }

            deployBroadcasts++;
            await node.broadcastTx(bytes);
            return { ok: true, transactionId: "accepted-on-the-wire" };
        },
    };

    // built for the first slot and sent to the second: every wire check passes and the loader refuses it.
    const result = await deployContract(
        {
            contractPath,
            name: "Refused",
            core,
            rpcBaseUrl: "http://unused",
            seed: "a".repeat(55),
            slotOverride: wasmFixtureManifest.Counter.slot + 1,
            artifact: { wasm: await wasm("Counter") },
            backend: "core" as const,
            rpc,
        },
        () => {},
    );

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("deploy-refused");
    expect(result.detail).toContain("artifact slot mismatch");
    expect(deployBroadcasts).toBe(1);
}, 20000);

// The protocol path has no request to carry a state, so it is staged first and the node's DEPLOY handler takes it; a failed deploy must not leave it behind.
function protocolRpc(node: VirtualNode, stageCalls: { offset: number; total: number }[]): any {
    let tick = 0;
    return {
        dynUpload: () => node.dynUpload(),
        tickInfo: async () => tickingNode(node, (tick += 10)),
        hurryToTick: async () => 0,
        fundedSeed: async () => undefined,
        dynRegistry: () => node.dynRegistry(),
        directDeploy: async () => null,
        putContractSource: (slot: number, source: string) => node.putContractSource(slot, source),
        broadcastTx: (bytes: Uint8Array) => node.broadcastTx(bytes),
        stageState: async (slot: number, offset: number, total: number, chunk: Uint8Array) => {
            stageCalls.push({ offset, total });
            return node.stageState(slot, offset, total, chunk);
        },
    };
}

test("deployContract: a state file seeds a protocol deploy", async () => {
    process.env.QINIT_NO_UPDATE = "1";
    const core = mkdtempSync(join(tmpdir(), "qinit-dep-"));
    dirs.push(core);
    const contractPath = join(core, "Seeded.h");
    const initialStatePath = join(core, "seed.bin");
    await Bun.write(contractPath, "struct Seeded {};");
    await Bun.write(initialStatePath, new Uint8Array([41, 0, 0, 0, 0, 0, 0, 0]));
    const slot = wasmFixtureManifest.Counter.slot;
    const node = await VirtualNode.create({ mempool: false, fees: "off", slotBase: slot });
    const stageCalls: { offset: number; total: number }[] = [];

    const result = await deployContract(
        {
            contractPath,
            name: "Seeded",
            core,
            rpcBaseUrl: "http://unused",
            seed: "a".repeat(55),
            slotOverride: slot,
            artifact: { wasm: await wasm("Counter") },
            backend: "core" as const,
            initialStatePath,
            rpc: protocolRpc(node, stageCalls),
        },
        () => {},
    );

    expect(result.ok).toBe(true);
    expect(stageCalls).toEqual([{ offset: 0, total: 8 }]);
    expect([...node.sim.contracts.get(slot)!.state()]).toEqual([41, 0, 0, 0, 0, 0, 0, 0]);
}, 20000);

test("deployContract: a state file the node cannot take fails loudly and is not left staged", async () => {
    process.env.QINIT_NO_UPDATE = "1";
    const core = mkdtempSync(join(tmpdir(), "qinit-dep-"));
    dirs.push(core);
    const contractPath = join(core, "Unseeded.h");
    const initialStatePath = join(core, "seed.bin");
    await Bun.write(contractPath, "struct Unseeded {};");
    await Bun.write(initialStatePath, new Uint8Array(8));
    const slot = wasmFixtureManifest.Counter.slot;
    const node = await VirtualNode.create({ mempool: false, fees: "off", slotBase: slot });
    const options = {
        contractPath,
        name: "Unseeded",
        core,
        rpcBaseUrl: "http://unused",
        seed: "a".repeat(55),
        slotOverride: slot,
        artifact: { wasm: await wasm("Counter") },
        backend: "core" as const,
        initialStatePath,
    };

    // an older node: no staging route
    const oldNode = { ...protocolRpc(node, []), stageState: async () => null };
    await expect(deployContract({ ...options, rpc: oldNode }, () => {})).rejects.toThrow("node does not support --state");
    expect(node.sim.contracts.has(slot)).toBe(false);

    // the state is staged, then the deploy dies: the entry is cleared with a zero total
    const stageCalls: { offset: number; total: number }[] = [];
    const dyingNode = {
        ...protocolRpc(node, stageCalls),
        broadcastTx: async () => {
            throw new Error("node went away");
        },
    };
    const died = await deployContract({ ...options, rpc: dyingNode }, () => {}).catch((error: Error) => ({ ok: false, error: error.message }));
    expect(died.ok).toBe(false);
    expect(stageCalls).toEqual([
        { offset: 0, total: 8 },
        { offset: 0, total: 0 },
    ]);
}, 20000);

// the simulator deploys over a direct route and used to return before the check the protocol path ends with.
test("deployContract: a simulator deploy says when it left the generated client behind", async () => {
    process.env.QINIT_NO_UPDATE = "1";
    const project = mkdtempSync(join(tmpdir(), "qinit-dep-"));
    dirs.push(project);
    const slot = wasmFixtureManifest.Counter.slot;
    const idl = await loadWasmFixtureIdl("Counter");
    const contractPath = join(project, "Counter.h");
    await Bun.write(contractPath, "struct Counter {};");
    mkdirSync(join(project, "dist", "clients"), { recursive: true });
    writeFileSync(join(project, "dist", "clients", "Counter.ts"), generateClient(idl, slot + 2));

    const handle = await new EngineServer(await VirtualNode.create({ fees: "off", slotBase: slot })).start(0);
    const notes: string[] = [];
    // the client is looked up from the project root, which is where a deploy runs.
    const previousDirectory = process.cwd();
    process.chdir(project);
    try {
        const result = await deployContract(
            {
                contractPath,
                name: "Counter",
                core: project,
                rpcBaseUrl: handle.rpcBaseUrl,
                slotOverride: slot,
                artifact: { wasm: await wasm("Counter"), idl },
                backend: "simulator",
                idlPath: join(project, "qinit.idl.json"),
                rpc: new LiteRpc(handle.rpcBaseUrl),
            },
            (event) => {
                if ("note" in event) notes.push(event.note);
            },
        );

        expect(result.ok, JSON.stringify(result)).toBe(true);
        expect(notes).toContain(`⚠ ${join("dist", "clients", "Counter.ts")} is out of date: it calls slot ${slot + 2}, this deploy is slot ${slot} — run \`qinit gen\``);
    } finally {
        process.chdir(previousDirectory);
        handle.stop();
    }
}, 20000);
