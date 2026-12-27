// qpi.payDividend and the dividend label of POST_INCOMING_TRANSFER, after core's ContractTestEx.PayDividend.
import { beforeAll, expect, test } from "bun:test";
import { loadWasmFixture as wasm } from "../../../../test-utils/wasm-fixtures";
import { initK12 } from "../../src/support/k12";
import { QubicSimulator } from "../../src/qubic-simulator";
import { INVALID_AMOUNT, MAX_AMOUNT, packAssetName } from "../../src/ledger/assets";
import { contractId, readInt64LE, readUint64LE } from "../support/helpers";

const SINK = 28;
const PAYER = 29;
const FUND = 1;
const ISSUE = 2;
const PAY = 3;
const SEND = 4;
const DISTRIBUTE = 5;
const LAST = 1;

const QPI_TRANSFER = 2n;
const QPI_DISTRIBUTE_DIVIDENDS = 3n;
const PROCEDURE_TRANSACTION = 1n;

const EMPTY = new Uint8Array(0);
const ZERO = new Uint8Array(32);
const FUNDER = new Uint8Array(32).fill(0xab);
const USER = new Uint8Array(32).fill(0xcd);
const SINK_ID = contractId(SINK);
const PAYER_ID = contractId(PAYER);
const ISSUED = { issuer: PAYER_ID, name: packAssetName("DIVA") };
const NOT_ISSUED = { issuer: PAYER_ID, name: packAssetName("NONE") };
const NO_ASSET = { issuer: ZERO, name: 0n };
const FUNDED = 1000000n;

interface Label {
    issuer: Uint8Array;
    name: bigint;
}

function int64(value: bigint): Uint8Array {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigInt64(0, value, true);
    return bytes;
}

// Pay_input { id destination; sint64 amount; Asset asset }, and Send_input as its first 40 bytes.
function payment(destination: Uint8Array, amount: bigint, asset?: Label): Uint8Array {
    const bytes = new Uint8Array(asset ? 80 : 40);
    bytes.set(destination, 0);
    bytes.set(int64(amount), 32);
    if (asset) {
        bytes.set(asset.issuer, 40);
        bytes.set(int64(asset.name), 72);
    }
    return bytes;
}

function pay(sim: QubicSimulator, destination: Uint8Array, amount: bigint, asset: Label): bigint {
    return readInt64LE(sim.procedure(PAYER, PAY, payment(destination, amount, asset)));
}

function send(sim: QubicSimulator, destination: Uint8Array, amount: bigint): bigint {
    return readInt64LE(sim.procedure(PAYER, SEND, payment(destination, amount)));
}

// Last_output { id source; sint64 amount; uint64 type; Asset dividendAsset; uint64 count; sint64 paidInCallback; id originator }
function last(sim: QubicSimulator) {
    const bytes = sim.query(SINK, LAST);
    return {
        source: bytes.slice(0, 32),
        amount: readInt64LE(bytes, 32),
        type: readUint64LE(bytes, 40),
        issuer: bytes.slice(48, 80),
        name: readUint64LE(bytes, 80),
        count: readUint64LE(bytes, 88),
        paidInCallback: readInt64LE(bytes, 96),
        originator: bytes.slice(104, 136),
    };
}

async function world(): Promise<QubicSimulator> {
    const sim = new QubicSimulator();
    sim.deploy(SINK, await wasm("DividendSink"));
    sim.deploy(PAYER, await wasm("DividendPayer"));
    sim.fund(FUNDER, 10n * FUNDED);
    sim.procedure(PAYER, FUND, EMPTY, { invocator: FUNDER, reward: FUNDED });

    const issue = new Uint8Array(16);
    issue.set(int64(ISSUED.name), 0);
    issue.set(int64(100n), 8);
    expect(readInt64LE(sim.procedure(PAYER, ISSUE, issue))).toBe(100n);
    return sim;
}

beforeAll(async () => {
    await initK12();
});

test("payDividend to a contract moves the qu and labels them with the asset", async () => {
    const sim = await world();

    expect(pay(sim, SINK_ID, 300n, ISSUED)).toBe(FUNDED - 300n);
    expect(sim.balanceOf(PAYER)).toBe(FUNDED - 300n);
    expect(sim.balanceOf(SINK)).toBe(300n);
    expect(last(sim)).toMatchObject({ source: PAYER_ID, amount: 300n, type: QPI_TRANSFER, issuer: ISSUED.issuer, name: ISSUED.name, count: 1n });
});

test("the callback of a dividend runs for the transaction's originator, and the payment is traced", async () => {
    const sim = await world();
    sim.setDebug(true);
    sim.procedure(PAYER, PAY, payment(SINK_ID, 300n, ISSUED), { invocator: USER });
    sim.procedure(PAYER, PAY, payment(SINK_ID, 300n, NOT_ISSUED), { invocator: USER });

    expect(last(sim)).toMatchObject({ originator: USER, count: 1n });
    const payments = sim.getTrace().entries.filter((entry) => entry.index === PAYER && entry.kind === 1 && entry.entry === PAY);
    expect(payments.map((entry) => entry.hostCalls.map(({ name, detail }) => ({ name, detail })))).toEqual([
        [{ name: "payDividend", detail: "→ @28 300" }],
        [{ name: "payDividend", detail: "→ @28 300 ✗" }],
    ]);
});

test("a plain transfer after a dividend carries no label", async () => {
    const sim = await world();
    pay(sim, SINK_ID, 300n, ISSUED);

    expect(send(sim, SINK_ID, 200n)).toBe(FUNDED - 500n);
    expect(last(sim)).toMatchObject({ source: PAYER_ID, amount: 200n, type: QPI_TRANSFER, issuer: ZERO, name: 0n, count: 2n });
});

test("an asset that is not issued moves nothing and tells nobody", async () => {
    const sim = await world();

    for (const asset of [NOT_ISSUED, NO_ASSET]) {
        expect(pay(sim, SINK_ID, 400n, asset)).toBe(INVALID_AMOUNT);
        expect(pay(sim, USER, 400n, asset)).toBe(INVALID_AMOUNT);
    }
    expect(sim.balanceOf(PAYER)).toBe(FUNDED);
    expect(sim.balanceOf(SINK)).toBe(0n);
    expect(sim.balance(USER)).toBe(0n);
    expect(last(sim).count).toBe(0n);
});

test("payDividend to a user moves the qu", async () => {
    const sim = await world();

    expect(pay(sim, USER, 50n, ISSUED)).toBe(FUNDED - 50n);
    expect(sim.balance(USER)).toBe(50n);
    expect(last(sim).count).toBe(0n);
});

test("an amount transfer refuses is refused the same way", async () => {
    const sim = await world();

    for (const amount of [-1n, MAX_AMOUNT + 1n, FUNDED + 1n]) {
        const refused = send(sim, SINK_ID, amount);
        expect(refused).toBeLessThan(0n);
        expect(pay(sim, SINK_ID, amount, ISSUED)).toBe(refused);
    }
    expect(sim.balanceOf(PAYER)).toBe(FUNDED);
    expect(last(sim).count).toBe(0n);
});

test("a contract cannot be paid a dividend from inside the callback", async () => {
    const sim = await world();
    pay(sim, SINK_ID, 300n, ISSUED);

    expect(last(sim).paidInCallback).toBe(INVALID_AMOUNT);
    expect(sim.balanceOf(SINK)).toBe(300n);
});

test("distributeDividends labels each payment with the paying contract's shares", async () => {
    const sim = await world();
    sim.mintDeployShares(PAYER, "PAYER", SINK_ID);
    const shares = sim.balanceOf(PAYER);

    expect(readUint64LE(sim.procedure(PAYER, DISTRIBUTE, int64(2n)))).toBe(1n);
    const paid = shares - sim.balanceOf(PAYER);
    expect(paid).toBeGreaterThan(0n);
    expect(last(sim)).toMatchObject({ source: PAYER_ID, amount: paid, type: QPI_DISTRIBUTE_DIVIDENDS, issuer: ZERO, name: packAssetName("PAYER"), count: 1n });
});

test("an invocation reward after a dividend carries no label", async () => {
    const sim = await world();
    pay(sim, SINK_ID, 300n, ISSUED);

    sim.procedure(SINK, FUND, EMPTY, { invocator: FUNDER, reward: 77n });
    expect(last(sim)).toMatchObject({ source: FUNDER, amount: 77n, type: PROCEDURE_TRANSACTION, issuer: ZERO, name: 0n, count: 2n });
});

// the dual-engine driver's Dividend procedure, run here so its words are known-good before they meet a core node.
test("the dual-engine driver pays its callee a dividend of the shares its Rights procedure issued", async () => {
    const sim = new QubicSimulator();
    sim.deploy(28, await wasm("QpiDualCallee"));
    sim.deploy(29, await wasm("QpiDual"));
    sim.fund(contractId(29), 50n);
    sim.procedure(29, 5, int64(28n));
    const before = sim.balanceOf(29);

    const output = sim.procedure(29, 6, int64(28n));
    expect([readInt64LE(output, 0), readInt64LE(output, 8)]).toEqual([INVALID_AMOUNT, before - 3n]);

    // Incoming_output { uint64 transfers; sint64 amount; uint64 type; uint64 dividendName; uint64 dividendOfSource; sint64 nestedDividendReturn }
    const incoming = sim.query(28, 5);
    expect([0, 8, 16, 24, 32, 40].map((offset) => readInt64LE(incoming, offset))).toEqual([3n, 3n, QPI_TRANSFER, packAssetName("RIGHTS"), 1n, INVALID_AMOUNT]);
});
