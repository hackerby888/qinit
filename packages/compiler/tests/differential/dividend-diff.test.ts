// qpi.payDividend and the dividend label of POST_INCOMING_TRANSFER against clang: both compilers' modules hand back the same words and leave the same state.
import { describe, test, expect, beforeAll } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContractWithClang } from "@qinit/build";
import { QubicSimulator } from "@qinit/engine";
import { initK12 } from "@qinit/core";
import { compileContractWithTypeScript, loadQpiHeader } from "../../src/index";
import { DiagnosticSeverity } from "../../src/shared/enums";
import { CORE_PATH, HAS_CORE, QINIT_ROOT } from "../../../../test-utils/paths";
import { wasiToolchain } from "../support/container-toolchains";

const SINK = 28;
const PAYER = 29;
const CONTRACTS = [
    ["DividendSink", SINK],
    ["DividendPayer", PAYER],
] as const;
const DIVA = 0x41564944n;
const NONE = 0x454e4f4en;
const INVALID_AMOUNT = (1n << 63n).toString(16).padStart(16, "0");

type Modules = Record<(typeof CONTRACTS)[number][0], Uint8Array>;

const path = (name: string) => join(QINIT_ROOT, "fixtures", `${name}.h`);

async function withTypeScript(): Promise<Modules> {
    const modules = {} as Modules;
    for (const [name, slot] of CONTRACTS) {
        const compiled = await compileContractWithTypeScript({ source: readFileSync(path(name), "utf8"), contractName: name, slot, qpiHeader: loadQpiHeader(CORE_PATH), arenaSizeBytes: 1024 * 1024 });
        expect(compiled.diagnostics.filter((item) => item.severity === DiagnosticSeverity.ERROR)).toHaveLength(0);
        modules[name] = compiled.wasm;
    }
    return modules;
}

async function withClang(): Promise<Modules> {
    const modules = {} as Modules;
    for (const [name, slot] of CONTRACTS) {
        const built = await buildContractWithClang({ contractPath: path(name), contractName: name, slot, corePath: CORE_PATH, outDir: mkdtempSync(join(tmpdir(), "dividend-diff-")), skipVerify: true });
        expect(built.ok, built.stderr).toBe(true);
        modules[name] = new Uint8Array(readFileSync(built.wasmPath!));
    }
    return modules;
}

function words(...values: bigint[]): Uint8Array {
    const bytes = new Uint8Array(values.length * 8);
    values.forEach((value, index) => new DataView(bytes.buffer).setBigUint64(index * 8, value, true));
    return bytes;
}

// big-endian hex of each little-endian word, so a row reads like the numbers it holds.
function hexWords(bytes: Uint8Array): string[] {
    return [...new BigUint64Array(bytes.slice().buffer)].map((word) => word.toString(16).padStart(16, "0"));
}

// the payer is funded, issues DIVA, pays the sink a dividend of it, then one of an asset nobody issued.
function run(modules: Modules): Record<string, string[]> {
    const simulator = new QubicSimulator({ mempool: false, fees: "off", liteTicking: true });
    const user = new Uint8Array(32).fill(7);
    simulator.fund(user, 1_000_000n);
    simulator.deploy(SINK, modules.DividendSink);
    simulator.deploy(PAYER, modules.DividendPayer);
    simulator.procedure(PAYER, 1, undefined, { invocator: user, reward: 1000n });
    simulator.procedure(PAYER, 2, words(DIVA, 100n));

    // Pay_input { id destination; sint64 amount; Asset asset }
    const pay = (name: bigint) => simulator.procedure(PAYER, 3, words(BigInt(SINK), 0n, 0n, 0n, 300n, BigInt(PAYER), 0n, 0n, 0n, name), { invocator: user });

    return {
        issued: hexWords(pay(DIVA)),
        notIssued: hexWords(pay(NONE)),
        sink: hexWords(simulator.contracts.get(SINK)!.state()),
    };
}

const word = (value: bigint) => value.toString(16).padStart(16, "0");
const id = (slot: number) => [word(BigInt(slot)), word(0n), word(0n), word(0n)];

describe.skipIf(!HAS_CORE)("qpi.payDividend and the dividend label", () => {
    beforeAll(async () => {
        await initK12();
    });

    test("the callback is told the asset, and an asset nobody issued moves nothing", async () => {
        // the sink's state: source, amount, type qpiTransfer, the asset, one callback, its own payment from inside the callback refused, the originator.
        expect(run(await withTypeScript())).toEqual({
            issued: [word(700n)],
            notIssued: [INVALID_AMOUNT],
            sink: [...id(PAYER), word(300n), word(2n), ...id(PAYER), word(DIVA), word(1n), INVALID_AMOUNT, ...Array<string>(4).fill("07".repeat(8))],
        });
    }, 60_000);

    test.skipIf(!wasiToolchain().available)("clang's modules leave the same words", async () => {
        expect(run(await withClang())).toEqual(run(await withTypeScript()));
    }, 120_000);
});
