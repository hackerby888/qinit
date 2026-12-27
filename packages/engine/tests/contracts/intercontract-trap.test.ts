import { expect, test } from "bun:test";
import { loadWasmFixture as wasm } from "../../../../test-utils/wasm-fixtures";
import { QubicSimulator } from "../../src/qubic-simulator";
import { initK12 } from "../../src/support/k12";

function words(bytes: Uint8Array): bigint[] {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const values: bigint[] = [];
    for (let offset = 0; offset < bytes.byteLength; offset += 8) {
        values.push(view.getBigUint64(offset, true));
    }
    return values;
}

// the callee's three management-rights words and what it keeps of its last incoming payment sit in the same diff chunk and stay zero here.
const UNTOUCHED_FIELDS = "00".repeat(24 + 48);

test("a trapped nested callee keeps its write and the caller recovers", async () => {
    await initK12();

    const sim = new QubicSimulator();
    sim.deploy(28, await wasm("QpiDualCallee"));
    sim.deploy(29, await wasm("QpiDual"));
    sim.setDebug(true);

    const input = new Uint8Array(24);
    const inputView = new DataView(input.buffer);
    inputView.setBigUint64(0, 5n, true);
    inputView.setBigUint64(8, 3n, true);
    inputView.setBigInt64(16, -1n, true);

    const output = sim.procedure(29, 2, input);

    expect(words(output)).toEqual([0n, 0n, 7n, 12n, 15n, 2n]);
    expect(sim.isFaulted()).toBe(false);

    const trace = sim.getTrace().entries;
    const trapped = trace.find((entry) => entry.index === 28 && entry.kind === 1 && entry.entry === 2);
    expect(trapped).toMatchObject({ ok: false });
    expect(trapped?.trap).toMatch(/overflow/i);
    expect(trapped?.stateDiff).toEqual([
        {
            off: 0,
            before: "07000000000000000000000000000000415745454c4c4143" + UNTOUCHED_FIELDS,
            after: "0c000000000000000100000000000000415745454c4c4143" + UNTOUCHED_FIELDS,
        },
    ]);

    const caller = trace.find((entry) => entry.index === 29 && entry.kind === 1 && entry.entry === 2);
    expect(caller?.ok).toBe(true);
    expect(caller?.hostCalls.map((call) => call.name)).toEqual(["callFunction", "invokeProcedure", "callFunction", "invokeProcedure", "callFunction"]);
    expect(caller?.hostCalls[1]?.detail).not.toContain("err");

    expect(words(sim.query(28, 1))).toEqual([15n, 2n, 0x43414c4c45455741n]);
    expect(words(sim.query(29, 1)).slice(-6, -2)).toEqual([0n, 15n, 2n, 1n]);
});

test("a trapped nested function returns zero output and remains callable", async () => {
    await initK12();

    const sim = new QubicSimulator();
    sim.deploy(28, await wasm("QpiDualCallee"));
    sim.deploy(29, await wasm("QpiDual"));
    sim.setDebug(true);

    const input = new Uint8Array(8);
    new DataView(input.buffer).setBigInt64(0, -1n, true);
    const result = sim.callFunction(29, 28, 2, input, new Uint8Array(32));

    expect(result.error).toBe(0);
    expect(words(result.output)).toEqual([0n]);

    const trapped = sim.getTrace().entries.find((entry) => entry.index === 28 && entry.kind === 0 && entry.entry === 2);
    expect(trapped).toMatchObject({ ok: false });
    expect(trapped?.trap).toMatch(/overflow/i);
    expect(trapped?.stateDiff).toEqual([]);
    expect(words(sim.query(28, 1))).toEqual([7n, 0n, 0x43414c4c45455741n]);
    expect(sim.isFaulted()).toBe(false);
});

test("a warp spans one root call tree and a prank reaches callees, issuance and callbacks", async () => {
    await initK12();

    const sim = new QubicSimulator();
    sim.deploy(28, await wasm("QpiDualCallee"));
    sim.deploy(29, await wasm("QpiDual"));
    // the self-transfer under the prank needs a balance to move.
    sim.fund(sim.contractId(29), 10n);

    const bob = new Uint8Array(32).fill(0xbb);
    const input = new Uint8Array(8);
    new DataView(input.buffer).setBigUint64(0, BigInt(sim.currentTick), true);

    // each flag is one check inside Cheat; see the fixture for which.
    expect(words(sim.procedure(29, 3, input, { invocator: bob }))).toEqual([0x1ffn]);
    expect(sim.isFaulted()).toBe(false);

    const observed = words(sim.query(28, 3));
    expect(observed.slice(0, 2)).toEqual([BigInt(sim.currentTick), BigInt(sim.currentEpoch)]);
});

test("a nested abort halts the engine and the fault names the callee", async () => {
    await initK12();

    const sim = new QubicSimulator();
    sim.deploy(28, await wasm("Cheats"));
    sim.deploy(29, await wasm("QpiDual"));
    sim.setDebug(true);

    // Add asserts on a positive amount, so zero aborts inside the callee.
    const input = new Uint8Array(8);
    const originator = sim.contractId(29);

    expect(() => sim.invokeProcedure(29, 28, 1, input, 0n, originator)).toThrow(/abort\(/);
    expect(sim.isFaulted()).toBe(true);
    expect(sim.faultInfo()).toMatchObject({
        phase: "contract-procedure",
        slot: 28,
        kind: 1,
        entry: 1,
    });

    const trapped = sim.getTrace().entries.find((entry) => entry.index === 28 && entry.kind === 1 && entry.entry === 1);
    expect(trapped).toMatchObject({ ok: false });
    expect(trapped?.trap).toMatch(/abort/i);
});
