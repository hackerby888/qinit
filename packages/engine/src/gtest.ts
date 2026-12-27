// Run core-lite contract_testing.h suites in an isolated simulator.
import { ASSET_ENUMERATION_RECORD, CONTRACT_ENTRY_POINTS, WASM_TRAP_ERROR_CODE, type BuildProfile } from "@qinit/core";
import { MAINNET_COMPUTOR_COUNT } from "@qinit/proto";
import { QubicSimulator } from "./qubic-simulator";
import { Contract, CONTRACT_ENTRY_KIND, ContractAbort, ContractExecutionError, dateFields, packDateAndTime, type ContractCallContext } from "./contract/runtime";
import { initK12, k12Bytes } from "./support/k12";
import { packTimestamp } from "./chain/oracle-engine";
import { EntityRecord, M256i, MAX_TRANSACTION_SIZE, OracleSubscription } from "./protocol/wire";
import { NO_ASSET_INDEX, type LedgerRecord } from "./ledger/assets";
import type { Id } from "./support/bytes";

// OracleEngine::PendingContractQuery in the runner
const PENDING_CONTRACT_QUERY_SIZE = 16;
// qpi.h packs a notification procedure's id as (contract index << 22) | line
const NOTIFICATION_CONTRACT_INDEX_SHIFT = 22;

export interface TestResult {
    name: string; // "Suite.Name"
    passed: boolean;
    skipped?: boolean; // GTEST_SKIP() left the body; passed stays true, message carries the reason
    message: string; // failure detail (empty when passed)
    ms?: number; // wall time of the test body
    output?: string; // what the body printed through printf, std::cout or std::cerr
}

// Run a core-lite gtest Wasm module against contracts mapped by slot.
export async function runContractTesting(
    runnerWasm: Uint8Array,
    contracts: Record<number, Uint8Array>,
    opts: {
        mainSlot?: number;
        onResult?: (r: TestResult) => void | Promise<void>;
        assetNames?: Record<number, string | bigint>;
        excludeTests?: readonly string[];
        filterTests?: readonly string[]; // run only tests whose name contains one of these (case-insensitive)
        // core's own corpora are compiled for its default committee, so the host that pays their dividends and ipo shares has to be that size too.
        profile?: BuildProfile;
        frozenIdentities?: ReadonlySet<string>;
    } = {},
): Promise<TestResult[]> {
    await initK12();
    // The lhost transfer ABI carries no slot index, so mainSlot must be told.
    const mainSlot = opts.mainSlot ?? Math.max(...Object.keys(contracts).map(Number));
    const dec = new TextDecoder();
    const results: TestResult[] = [];
    // Traps caught inside a dispatch, cleared before each test so they attribute to the test that caused them.
    // the current test's prints, capped so a chatty loop cannot swell the report
    const OUTPUT_CAP = 16384;
    let testOutput = "";
    const appendOutput = (bytes: Uint8Array): void => {
        if (testOutput.length >= OUTPUT_CAP) return;
        testOutput += dec.decode(bytes);
        if (testOutput.length > OUTPUT_CAP) testOutput = `${testOutput.slice(0, OUTPUT_CAP)}\n…[output truncated]`;
    };
    const trapNotes: string[] = [];
    const trap = (what: string, e: unknown): void => {
        const note = `${what} trapped: ${String((e as any)?.message ?? e).slice(0, 120)}`;
        trapNotes.push(note);
        (globalThis as any).process?.stderr?.write?.(`[gtest] ${note}\n`);
    };

    // core's harness hands a failed dispatch back as a code; the same codes core-lite's wasm host reports, so a test reads them the same way
    const CONTRACT_ERROR_FUNC_PROC_UNKNOWN = 9;
    const dispatchErrorCode = (e: unknown): number | undefined => {
        if (e instanceof ContractExecutionError) {
            return e.cause instanceof ContractAbort ? e.cause.code >>> 0 : WASM_TRAP_ERROR_CODE;
        }
        if (e instanceof Error && e.message.startsWith("unknown contract")) {
            return CONTRACT_ERROR_FUNC_PROC_UNKNOWN;
        }
        return undefined;
    };

    // a returned code fails nothing by itself, so it still shows in the run output
    const failed = (what: string, e: unknown): number | undefined => {
        const code = dispatchErrorCode(e);
        if (code === undefined) {
            trap(what, e);
        } else {
            (globalThis as any).process?.stderr?.write?.(`[gtest] ${what} failed with code 0x${code.toString(16).toUpperCase()}\n`);
        }
        return code;
    };

    let sim: QubicSimulator;
    let handles: Record<number, Contract> = {};
    let runner: WebAssembly.Instance;
    // runner-side copies of unshared contract states by slot
    const shadows = new Map<number, { dst: number; len: number }>();

    const mem = () => new Uint8Array((runner.exports.memory as WebAssembly.Memory).buffer);
    const read = (off: number, len: number) => mem().slice(off >>> 0, (off >>> 0) + (len >>> 0));
    const write = (off: number, b: Uint8Array) => mem().set(b, off >>> 0);
    const id32 = (p: number) => read(p, 32);
    // a transaction the runner holds: the view ends where the largest transaction would, the header says how much of it counts
    const transactionAt = (p: number) => mem().subarray(p >>> 0, (p >>> 0) + MAX_TRANSACTION_SIZE);
    const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

    // TRACE logs dispatch entry/exit; PROF records aggregate synchronization timings.
    const env_ = (globalThis as any).process?.env ?? {};
    const dispTrace = !!env_.QINIT_GTEST_TRACE;
    const prof = dispTrace || !!env_.QINIT_GTEST_PROF;
    const now = () => (globalThis as any).performance?.now?.() ?? 0;
    const stat = { dispN: 0, dispMs: 0, copies: 0, copyBytes: 0, copyMs: 0 };
    const traceDisp = <T>(label: string, fn: () => T): T => {
        if (!prof) return fn();
        const n = ++stat.dispN;
        if (dispTrace) (globalThis as any).process.stderr.write(`[disp #${n}] > ${label}\n`);
        const t0 = now();
        const r = fn();
        stat.dispMs += now() - t0;
        if (dispTrace) (globalThis as any).process.stderr.write(`[disp #${n}] < ${label}\n`);
        if (prof && n % 5000 === 0) {
            (globalThis as any).process.stderr.write(
                `[gtest-prof] @${n} dispatchMs=${Math.round(stat.dispMs)} copies=${stat.copies} copiedMB=${Math.round(stat.copyBytes / (1 << 20))} copyMs=${Math.round(stat.copyMs)}\n`,
            );
        }
        return r;
    };

    // Shared-memory contracts expose live state through the runner's imported memory.
    const sharedSlots = new Set<number>();
    for (const [idx, wasm] of Object.entries(contracts)) {
        const m = new WebAssembly.Module(wasm as BufferSource);
        if (WebAssembly.Module.imports(m).some((im) => im.module === "env" && im.kind === "memory")) sharedSlots.add(Number(idx));
    }
    const runnerMemory = (): WebAssembly.Memory | undefined => runner?.exports?.memory as WebAssembly.Memory | undefined;

    // core's contracts read the `system` and `etalonTick` globals directly; the runner exports where its copies live (layout pinned by
    // static_asserts in wasm_contract_testing.h), and every host call copies them into the engine first. A runner without them keeps the engine's clock.
    let systemAddr = 0;
    let etalonAddr = 0;
    const syncClockFromRunner = () => {
        if (!systemAddr || !etalonAddr) return;
        const view = new DataView(mem().buffer);
        sim.currentEpoch = view.getUint16(systemAddr, true);
        sim.currentTick = view.getUint32(systemAddr + 4, true);
        sim.initialTickOverride = view.getUint32(systemAddr + 8, true);
        const millisecond = view.getUint16(etalonAddr + 32, true);
        const [second, minute, hour, day, month, year] = mem().subarray(etalonAddr + 34, etalonAddr + 40);
        sim.timeBaseMs = Date.UTC(year + 2000, month - 1, day, hour, minute, second, millisecond) - sim.currentTick * sim.tickDuration;
        sim.prevSpectrumDigestOverride = read(etalonAddr, 32);
    };
    const syncedClock = (imports: Record<string, Function>): Record<string, Function> =>
        Object.fromEntries(
            Object.entries(imports).map(([name, call]) => [
                name,
                (...args: unknown[]) => {
                    syncClockFromRunner();
                    return call(...args);
                },
            ]),
        );

    // Constructing a fixture resets spectrum/universe/contract states; system and etalonTick are the runner's own globals, synced in on every call.
    const deployAll = () => {
        sim = new QubicSimulator({
            mempool: false,
            fees: "off",
            liteTicking: true,
            haltOnContractFault: false,
            frozenIdentities: opts.frozenIdentities,
            ...(opts.profile === "core-gtest" ? { consensus: { numberOfComputors: MAINNET_COMPUTOR_COUNT } } : {}),
        });
        // Pin the corpus clock to the native harness's fixed date so it does not follow VirtualNode's wall-clock override; syncClockFromRunner replaces it.
        sim.timeBaseMs = Date.UTC(2024, 0, 1);
        // Native-harness clock semantics: etalonTick's date fields ARE the chain time and only move when a corpus writes them. Freeze the per-tick advance.
        sim.tickDuration = 0;
        // Native etalonTick.prevSpectrumDigest is a zero-initialized global the corpus may pin; contracts read exactly that, not a live digest.
        sim.prevSpectrumDigestOverride = new Uint8Array(32);
        syncClockFromRunner();
        handles = {};
        shadows.clear();
        for (const [idx, wasm] of Object.entries(contracts)) {
            const shared = sharedSlots.has(Number(idx));
            if (shared && !runnerMemory()) throw new Error(`gtest: contract slot ${idx} is a shared-memory build but the runner is not instantiated yet`);
            // INIT_CONTRACT only zeroes state; the fixture's own callSystemProcedure runs INITIALIZE.
            handles[Number(idx)] = sim.deploy(Number(idx), wasm, shared ? runnerMemory() : undefined, { initialize: false });
        }
        // slot -> share-asset ticker (contract_def.h contractDescriptions.assetName) — distributeDividends iterates this asset's possessors.
        for (const [slot, name] of Object.entries(opts.assetNames ?? {})) {
            sim.setContractAssetName(Number(slot), name as string | bigint);
        }
    };

    // a host call that runs contract code pushes first and pulls after; a skipped pull leaves a stale shadow that the
    // next push writes back over the engine, since a push treats every difference as a test write.
    const pushShadowsToEngine = () => {
        for (const [slot, shadow] of shadows) {
            const contract = handles[slot];
            if (contract) copyChangedChunks(mem().subarray(shadow.dst, shadow.dst + shadow.len), contract.stateView(shadow.len));
        }
    };

    // every shadow is refreshed so a cached getState() pointer stays current; the test may write through it at any time, so every push compares them all
    const FULL_COPY_MAX_BYTES = 4 << 20;
    const pullShadowsFromEngine = () => {
        for (const [slot, shadow] of shadows) {
            const contract = handles[slot];
            if (!contract) continue;
            if (shadow.len <= FULL_COPY_MAX_BYTES) {
                write(shadow.dst, contract.stateView(shadow.len));
            } else {
                pullShadow(shadow, contract);
            }
        }
    };

    const DIFF_CHUNK_BYTES = 1 << 20;
    const Buf = (globalThis as any).Buffer;
    const copyChangedChunks = (from: Uint8Array, to: Uint8Array) => {
        const len = Math.min(from.length, to.length);
        const t0 = prof ? now() : 0;
        if (!Buf?.compare) {
            to.set(from.subarray(0, len));
        } else {
            for (let off = 0; off < len; off += DIFF_CHUNK_BYTES) {
                const n = Math.min(DIFF_CHUNK_BYTES, len - off);
                const a = Buf.from(from.buffer, from.byteOffset + off, n);
                const b = Buf.from(to.buffer, to.byteOffset + off, n);
                if (Buf.compare(a, b) !== 0) to.set(from.subarray(off, off + n), off);
            }
        }
        if (prof) {
            stat.copies++;
            stat.copyBytes += len;
            stat.copyMs += now() - t0;
        }
    };
    const pullShadow = (shadow: { dst: number; len: number }, contract: Contract) => {
        copyChangedChunks(contract.stateView(shadow.len), mem().subarray(shadow.dst, shadow.dst + shadow.len));
    };

    let dispatchCount = 0; // QINIT_GTEST_PROGRESS: dispatch-rate telemetry for slow/hanging corpora
    const t0Progress = performance.now();

    // q_invoke is invokeUserProcedure's path and moves the reward first; q_call_procedure is QpiContextUserProcedureCall::call, which core leaves to its caller.
    const runProcedure = (idx: number, it: number, inPtr: number, inLen: number, amount: bigint, originPtr: number, outPtr: number, outCap: number, transferReward: boolean): number => {
        if (env_.QINIT_GTEST_PROGRESS && ++dispatchCount % 500 === 0) {
            (globalThis as any).process?.stderr?.write?.(
                `[gtest] ${dispatchCount} dispatches (${((performance.now() - t0Progress) / 1000).toFixed(1)}s)\n`,
            );
        }
        pushShadowsToEngine();
        const input = read(inPtr, inLen);
        const origin = id32(originPtr);
        let out: Uint8Array;
        let code = 0;
        try {
            out = traceDisp(`invoke[${idx >>> 0}:${it >>> 0}]`, () =>
                sim.procedure(idx >>> 0, it >>> 0, input, {
                    reward: BigInt(amount),
                    invocator: origin,
                    originator: origin,
                    transferReward,
                }),
            );
        } catch (e: any) {
            code = failed(`invoke[${idx >>> 0}:${it >>> 0}]`, e) ?? 0;
            out = new Uint8Array(0);
        }
        const n = Math.min(out.length, outCap >>> 0);
        if (n) write(outPtr, out.subarray(0, n));
        pullShadowsFromEngine();
        // QINIT_GTEST_WATCH_SLOT=<n>: print the watched contract balance after each invocation.
        if (env_.QINIT_GTEST_WATCH_SLOT) {
            const ws = Number(env_.QINIT_GTEST_WATCH_SLOT);
            const bal = sim.balance((sim as any).contractId(ws));
            // QINIT_GTEST_WATCH_OFF=<byteOff>: also print the u64 at that state offset, e.g. a counter identified by a snapshot diff.
            let fld = "";
            if (env_.QINIT_GTEST_WATCH_OFF) {
                const off = Number(env_.QINIT_GTEST_WATCH_OFF);
                const c2 = handles[ws];
                if (c2) {
                    const sv = c2.stateView(off + 8);
                    fld = ` fld=${new DataView(sv.buffer, sv.byteOffset + off, 8).getBigUint64(0, true)}`;
                }
            }
            (globalThis as any).process?.stderr?.write?.(
                `[watch] #${++dispatchCount} it=${it >>> 0} amt=${amount} org=${hex(origin).slice(0, 12)} bal=${bal}${fld}\n`,
            );
            // QINIT_GTEST_SNAP="<dispatchN>:<filePrefix>": dump the watched contract state.
            const snap = (env_.QINIT_GTEST_SNAP ?? "") as string;
            if (snap) {
                const [nStr, prefix] = snap.split(":");
                if (dispatchCount === Number(nStr)) {
                    const c2 = handles[ws];
                    const fs = require("node:fs");
                    const f = `${prefix}.${dispatchCount}.bin`;
                    if (c2) fs.writeFileSync(fs.existsSync(f) ? f.replace(/\.bin$/, ".simulator.bin") : f, c2.stateView(c2.stateSize));
                }
            }
        }
        return code;
    };

    let universeView: [number, LedgerRecord][] = [];
    const entryOf = (idx: number, isProcedure: number, it: number) => {
        const kind = isProcedure ? CONTRACT_ENTRY_KIND.PROCEDURE : CONTRACT_ENTRY_KIND.FUNCTION;
        return handles[idx >>> 0]?.entries.find((candidate) => candidate.kind === kind && candidate.inputType === it >>> 0);
    };

    const thost = {
        q_reset: () => {
            deployAll();
        },
        // core's INIT_CONTRACT mallocs a fresh zeroed state each time; the fixture's own callSystemProcedure runs INITIALIZE
        q_init: (idx: number) => {
            const contract = handles[idx >>> 0];
            if (!contract) return;
            contract.zeroState();
            const shadow = shadows.get(idx >>> 0);
            if (shadow) write(shadow.dst, contract.stateView(shadow.len));
        },

        // A contract failure inside a dispatch comes back as its code, as in the native harness; only an engine error fails the CURRENT TEST via `trap()`.
        q_invoke: (idx: number, it: number, inPtr: number, inLen: number, amount: bigint, originPtr: number, outPtr: number, outCap: number): number =>
            runProcedure(idx, it, inPtr, inLen, amount, originPtr, outPtr, outCap, true),
        q_call_procedure: (idx: number, it: number, inPtr: number, inLen: number, amount: bigint, originPtr: number, outPtr: number, outCap: number): number =>
            runProcedure(idx, it, inPtr, inLen, amount, originPtr, outPtr, outCap, false),
        // the registered input and output sizes of a function (0) or procedure (1), which core's harness compares with the test's structs
        q_input_size: (idx: number, isProcedure: number, it: number): number => (entryOf(idx, isProcedure, it)?.inputSizeBytes ?? 0) >>> 0,
        q_output_size: (idx: number, isProcedure: number, it: number): number => (entryOf(idx, isProcedure, it)?.outputSizeBytes ?? 0) >>> 0,

        q_query: (idx: number, it: number, inPtr: number, inLen: number, outPtr: number, outCap: number): number => {
            pushShadowsToEngine();
            let out: Uint8Array;
            let code = 0;
            try {
                out = traceDisp(`query[${idx >>> 0}:${it >>> 0}]`, () => sim.query(idx >>> 0, it >>> 0, read(inPtr, inLen)));
            } catch (e: any) {
                code = failed(`query[${idx >>> 0}:${it >>> 0}]`, e) ?? 0;
                out = new Uint8Array(0);
            }
            const n = Math.min(out.length, outCap >>> 0);
            if (n) write(outPtr, out.subarray(0, n));
            return code;
        },

        q_sysproc: (idx: number, sp: number): number => {
            pushShadowsToEngine();
            const c = handles[idx >>> 0];
            let code = 0;
            try {
                if (c && c.hasSysproc(sp >>> 0))
                    traceDisp(`sysproc[${idx >>> 0}:${sp >>> 0}]`, () =>
                        c.invoke(CONTRACT_ENTRY_KIND.SYSPROC, sp >>> 0, new Uint8Array(0), {
                            entryPoint: sp >>> 0,
                        }),
                    );
            } catch (e: any) {
                code = failed(`sysproc[${idx >>> 0}:${sp >>> 0}]`, e) ?? 0;
            }
            pullShadowsFromEngine();
            if (env_.QINIT_GTEST_DUMP_ASSETS) {
                (globalThis as any).process.stderr.write(`[assets after sysproc ${sp >>> 0}] ${JSON.stringify(sim.assetUniverse())}\n`);
            }
            return code;
        },

        q_fund: (idPtr: number, amount: bigint) => {
            sim.fund(id32(idPtr), BigInt(amount));
        },
        q_balance: (idPtr: number): bigint => {
            const b = sim.balance(id32(idPtr));
            return typeof b === "bigint" ? b : 0n;
        },
        // fire only the POST_INCOMING_TRANSFER callback: core's QpiContextSystemProcedureCall leaves moving the qu to its caller.
        q_fire_pit: (srcPtr: number, dstPtr: number, amount: bigint, type: number, dividendIssuerPtr: number, dividendName: bigint): number => {
            pushShadowsToEngine();
            let code = 0;
            try {
                sim.notifyContractOfIncomingTransfer(id32(dstPtr), id32(srcPtr), BigInt(amount), type >>> 0, undefined, { issuer: id32(dividendIssuerPtr), name: dividendName });
            } catch (e: any) {
                code = failed("post incoming transfer", e) ?? 0;
            }
            pullShadowsFromEngine();
            return code;
        },
        // the harness's assets[] mirror: a count call fixes the index-ordered view the record calls then read
        q_universe_count: (): number => {
            universeView = (sim as any).assets.universeEntries();
            return universeView.length;
        },
        q_universe_capacity: (): number => (sim as any).assets.universeCapacity(),
        // the record at `position` of that view, written in core's 48-byte layout; returns its universe index, -1 past the end
        q_universe_record: (position: number, outPtr: number): number => {
            const entry = universeView[position >>> 0];
            if (!entry) {
                return -1;
            }
            const [index, record] = entry;
            const bytes = new Uint8Array(48);
            const view = new DataView(bytes.buffer);
            bytes.set(record.publicKey.subarray(0, 32), 0);
            bytes[32] = record.type;
            if (record.type === 1) {
                // name and unit are 7 bytes each in core's record, little-endian
                for (let k = 0; k < 7; k++) {
                    bytes[33 + k] = Number((record.name >> BigInt(8 * k)) & 0xffn);
                    bytes[41 + k] = Number((record.unit >> BigInt(8 * k)) & 0xffn);
                }
                bytes[40] = record.decimals & 0xff;
            } else {
                view.setUint16(34, record.mgmt, true);
                view.setUint32(36, record.crossRef, true);
                view.setBigInt64(40, record.shares, true);
            }
            write(outPtr, bytes.subarray(0, 48));
            return index;
        },
        // the record a test edited, read back from core's 48-byte layout; 1 when the index held a record
        q_universe_write: (index: number, ptr: number): number => {
            const bytes = read(ptr, 48);
            const view = new DataView(bytes.buffer, bytes.byteOffset, 48);
            const type = bytes[32];
            let name = 0n;
            let unit = 0n;
            for (let k = 6; k >= 0; k--) {
                name = (name << 8n) | BigInt(bytes[33 + k]);
                unit = (unit << 8n) | BigInt(bytes[41 + k]);
            }
            const record =
                type === 1
                    ? { type, publicKey: bytes.slice(0, 32), name, decimals: (bytes[40] << 24) >> 24, unit, mgmt: 0, crossRef: 0, shares: 0n }
                    : { type, publicKey: bytes.slice(0, 32), name: 0n, decimals: 0, unit: 0n, mgmt: view.getUint16(34, true), crossRef: view.getUint32(36, true), shares: view.getBigInt64(40, true) };
            return (sim as any).assets.writeRecord(index >>> 0, record) ? 1 : 0;
        },
        // issueAsset(issuer, name, decimals, unit, shares, mgmt): mint an asset (issuer == invocator path). Returns shares.
        q_issue_asset: (issuerPtr: number, name: bigint, decimals: number, shares: bigint, unit: bigint, slot: number): bigint => {
            const issuer = id32(issuerPtr);
            return (sim as any).assets.issueAsset(
                slot >>> 0,
                BigInt.asUintN(64, name),
                issuer,
                decimals,
                BigInt.asUintN(64, shares),
                BigInt.asUintN(64, unit),
                issuer,
            ) as bigint;
        },
        // Mint NULL_ID-issued contract shares, then transfer each owner's slice from NULL_ID.
        q_mint_contract_shares: (name: bigint, shares: bigint, qxSlot: number): void => {
            (sim as any).assets.mintContractShares(qxSlot >>> 0, BigInt.asUintN(64, name), BigInt.asUintN(64, shares));
        },
        q_transfer_shares: (name: bigint, srcPtr: number, dstPtr: number, shares: bigint, qxSlot: number): bigint => {
            const src = id32(srcPtr);
            const zero = new Uint8Array(32);
            return (sim as any).assets.transferShareOwnershipAndPossession(
                qxSlot >>> 0,
                BigInt.asUintN(64, name),
                zero,
                src,
                src,
                BigInt.asUintN(64, shares),
                id32(dstPtr),
            ) as bigint;
        },
        // transferShareOwnershipAndPossession: move `shares` of asset (issuer, name) to newOwner under mgmt, returning the source's remaining shares.
        q_transfer_holding: (name: bigint, issuerPtr: number, ownerPtr: number, newOwnerPtr: number, shares: bigint, mgmt: number): bigint => {
            const issuer = id32(issuerPtr);
            const owner = id32(ownerPtr);
            return (sim as any).assets.transferShareOwnershipAndPossession(
                mgmt >>> 0,
                BigInt.asUintN(64, name),
                issuer,
                owner,
                owner,
                BigInt.asUintN(64, shares),
                id32(newOwnerPtr),
            ) as bigint;
        },

        // core's spectrumIndex: the id's slot in the spectrum, -1 when it has no record yet, which corpora gate invocations on
        q_spectrum: (idPtr: number): number => sim.spectrumIndex(id32(idPtr)),
        q_decrease: (idx: number, amount: bigint): number => (sim.decreaseEnergy(idx >>> 0, BigInt(amount)) ? 1 : 0),
        q_energy: (idx: number): bigint => sim.energy(idx >>> 0),

        q_shares: (issuerPtr: number, assetName: bigint): bigint => {
            const issuerHex = hex(id32(issuerPtr));
            let nameStr = "";
            for (let n = BigInt(assetName), i = 0; i < 8; i++) {
                const c = Number(n & 0xffn);
                n >>= 8n;
                if (c === 0) break;
                nameStr += String.fromCharCode(c);
            }
            let sum = 0n;
            for (const a of sim.assetUniverse()) {
                if (a.issuer === issuerHex && a.name === nameStr) {
                    for (const holding of a.holdings) {
                        sum += BigInt(holding.shares);
                    }
                }
            }
            return sum;
        },

        q_possessed: (name: bigint, issuerPtr: number, ownerPtr: number, possessorPtr: number, om: number, pm: number): bigint => {
            const r = (sim as any).assets.numberOfPossessedShares(
                BigInt(name),
                id32(issuerPtr),
                id32(ownerPtr),
                id32(possessorPtr),
                om >>> 0,
                pm >>> 0,
            ) as bigint;
            if (env_.QINIT_GTEST_DUMP_ASSETS) {
                const uni = sim
                    .assetUniverse()
                    .filter((a: any) => a.name === "QUSD")
                    .map((a: any) =>
                        a.holdings.map((h: any) => `${h.owner.slice(0, 8)}/${h.possessor.slice(0, 8)}:${h.shares}@${h.ownMgmt}/${h.posMgmt}`).join(" "),
                    );
                (globalThis as any).process.stderr.write(
                    `[q_possessed] owner=${hex(id32(ownerPtr)).slice(0, 8)} om=${om >>> 0} pm=${pm >>> 0} -> ${r} | uni: ${uni.join(" | ")}\n`,
                );
            }
            return r;
        },

        q_state_size: (i: number): number => (handles[i]?.stateSize ?? 0) >>> 0,

        // Shared-memory mode: the contract's state lives in the runner's memory, so hand back its absolute address; 0 means the shadow-buffer fallback.
        q_state_addr: (i: number): number => {
            const c = handles[i];
            return c && c.sharedMem ? c.stateAddr >>> 0 : 0;
        },

        q_state_in: (slot: number, dst: number, len: number) => {
            const contract = handles[slot];
            if (!contract) throw new Error(`contractStates[${slot}]: no contract deployed in slot ${slot}; add it to the callees or check the slot constant`);
            // copy on first use or a new destination only; pullShadowsFromEngine keeps an existing shadow current
            const shadow = shadows.get(slot);
            if (!shadow || shadow.dst !== dst) {
                const t0 = prof ? now() : 0;
                write(dst, contract.stateView(len >>> 0));
                if (prof) {
                    stat.copies++;
                    stat.copyBytes += len >>> 0;
                    stat.copyMs += now() - t0;
                }
            }
            shadows.set(slot, { dst, len: len >>> 0 });
        },

        q_number_of_shares: (assetPtr: number, ownershipPtr: number, possessionPtr: number): bigint =>
            sim.host.numberOfShares(read(assetPtr, 40), read(ownershipPtr, 40), read(possessionPtr, 40)),
        q_get_fee_reserve: (i: number): bigint => sim.getContractFeeReserve(i >>> 0),
        q_set_fee_reserve: (i: number, amount: bigint) => {
            sim.setContractFeeReserve(i >>> 0, amount);
        },

        // Proposal-voting corpora seed their committee via broadcastedComputors.publicKeys[i]; the harness routes each write here so qpi.computor(i) matches.
        q_set_computor: (i: number, idPtr: number) => {
            sim.setComputorKey(i >>> 0, id32(idPtr));
        },

        // core's oracleEngine, which a test drives as the tick processor would. A buffer the engine fills is the runner's own memory.
        q_oracle_reset: () => sim.oracleEngine.reset(),
        q_oracle_start_contract_query: (contractIndex: number, interfaceIndex: number, queryPtr: number, querySize: number, timeoutMillisec: number, notificationProcId: number): bigint =>
            sim.oracleEngine.startContractQuery(contractIndex >>> 0, interfaceIndex >>> 0, read(queryPtr, querySize), timeoutMillisec >>> 0, notificationProcId >>> 0),
        q_oracle_start_contract_subscription: (
            contractIndex: number,
            interfaceIndex: number,
            queryPtr: number,
            querySize: number,
            notificationPeriodMillisec: number,
            notificationProcId: number,
            timestampOffsetInQuery: number,
        ): number =>
            sim.oracleEngine.startContractSubscription(
                contractIndex >>> 0,
                interfaceIndex >>> 0,
                read(queryPtr, querySize),
                notificationPeriodMillisec >>> 0,
                notificationProcId >>> 0,
                timestampOffsetInQuery >>> 0,
            ),
        q_oracle_stop_contract_subscription: (subscriptionId: number, contractIndex: number): number =>
            sim.oracleEngine.stopContractSubscription(subscriptionId | 0, contractIndex >>> 0) ? 1 : 0,
        q_oracle_generate_subscription_queries: () => sim.oracleEngine.generateSubscriptionQueries(),
        q_oracle_process_machine_reply: (replyPtr: number, replySize: number) => sim.oracleEngine.processOracleMachineReply(read(replyPtr, replySize)),
        q_oracle_get_reply_commit_tx: (txPtr: number, computorIdx: number, txScheduleTick: number, startIdx: number): number =>
            sim.oracleEngine.getReplyCommitTransaction(transactionAt(txPtr), computorIdx >>> 0, txScheduleTick >>> 0, startIdx >>> 0),
        q_oracle_process_reply_commit_tx: (txPtr: number): number => (sim.oracleEngine.processOracleReplyCommitTransaction(transactionAt(txPtr)) ? 1 : 0),
        q_oracle_get_reply_reveal_tx: (txPtr: number, computorIdx: number, txScheduleTick: number, startIdx: number): number =>
            sim.oracleEngine.getReplyRevealTransaction(transactionAt(txPtr), computorIdx >>> 0, txScheduleTick >>> 0, startIdx >>> 0),
        q_oracle_announce_reveal_tx: (txPtr: number) => sim.oracleEngine.announceExpectedRevealTransaction(transactionAt(txPtr)),
        q_oracle_process_reply_reveal_tx: (txPtr: number, txSlotInTickData: number): number =>
            sim.oracleEngine.processOracleReplyRevealTransaction(transactionAt(txPtr), txSlotInTickData >>> 0) ? 1 : 0,
        q_oracle_process_timeouts: () => sim.oracleEngine.processTimeouts(),
        q_oracle_get_notification: (outPtr: number): number => {
            const notification = sim.oracleEngine.getNotification();
            if (!notification) return 0;
            write(outPtr, notification.bytes);
            return 1;
        },
        q_oracle_get_query: (queryId: bigint, outPtr: number, querySize: number): number =>
            sim.oracleEngine.getOracleQuery(queryId, mem().subarray(outPtr >>> 0, (outPtr >>> 0) + (querySize >>> 0))) ? 1 : 0,
        q_oracle_get_reply: (queryId: bigint, outPtr: number, replySize: number): number =>
            sim.oracleEngine.getOracleReply(queryId, mem().subarray(outPtr >>> 0, (outPtr >>> 0) + (replySize >>> 0))) ? 1 : 0,
        q_oracle_get_query_status: (queryId: bigint): number => sim.oracleEngine.getOracleQueryStatus(queryId),
        q_oracle_get_query_status_flags: (queryId: bigint): number => sim.oracleEngine.getOracleQueryStatusFlags(queryId),
        // { queryId, interfaceIndex, contractIndex } each
        q_oracle_get_pending_contract_queries: (outPtr: number, maxCount: number): number => {
            const pendingQueries = sim.oracleEngine.getPendingContractQueries(maxCount >>> 0);
            const view = new DataView(mem().buffer);
            pendingQueries.forEach((pending, index) => {
                const at = (outPtr >>> 0) + index * PENDING_CONTRACT_QUERY_SIZE;
                view.setBigInt64(at, pending.queryId, true);
                view.setUint32(at + 8, pending.interfaceIndex, true);
                view.setUint16(at + 12, pending.contractIndex, true);
            });
            return pendingQueries.length;
        },
        q_oracle_get_subscription: (subscriptionId: number, outPtr: number): number => {
            const subscription = sim.oracleEngine.getOracleSubscription(subscriptionId | 0);
            if (!subscription) return 0;
            const out = OracleSubscription.alloc();
            out.initialQueryStorageOffset = BigInt(subscription.initialQueryStorageOffset);
            out.interfaceIndex = subscription.interfaceIndex;
            out.queryTimestampOffset = subscription.queryTimestampOffset;
            out.subscriberCount = subscription.subscriberCount;
            out.lastPendingQueryId = subscription.lastPendingQueryId;
            out.lastRevealedQueryId = subscription.lastRevealedQueryId;
            out.nextQueryTimestamp = packTimestamp(subscription.nextQueryTimestamp);
            out.generatedQueriesCount = subscription.generatedQueriesCount;
            out.firstSubscriberIndex = subscription.firstSubscriberIndex;
            write(outPtr, out.bytes);
            return 1;
        },
        // core asserts; here what the engine found fails the test
        q_oracle_check_state: () => {
            try {
                sim.oracleEngine.checkStateConsistencyWithAssert();
            } catch (e) {
                trap("oracleEngine.checkStateConsistencyWithAssert", e);
            }
        },
        // { procedure, contractIndex, localsSize, inputSize, outputSize } of a procedure registered under this id: the contract index
        // sits above bit 22 and the procedure's input type below, as core's id of a notification procedure packs them
        q_user_procedure: (procedureId: number, outPtr: number): number => {
            const contractIndex = (procedureId >>> 0) >>> NOTIFICATION_CONTRACT_INDEX_SHIFT;
            const entry = handles[contractIndex]?.entries.find(
                (candidate) => candidate.kind === CONTRACT_ENTRY_KIND.PROCEDURE && candidate.inputType === (procedureId & 0xffff),
            );
            if (!entry) return 0;
            const view = new DataView(mem().buffer);
            view.setUint32(outPtr >>> 0, procedureId >>> 0, true);
            view.setUint32((outPtr >>> 0) + 4, contractIndex, true);
            view.setUint32((outPtr >>> 0) + 8, 0, true);
            view.setUint16((outPtr >>> 0) + 12, entry.inputSizeBytes, true);
            view.setUint16((outPtr >>> 0) + 14, entry.outputSizeBytes, true);
            return 1;
        },
        q_call_notification: (contractIndex: number, procedureId: number, inPtr: number, inSize: number): number => {
            pushShadowsToEngine();
            const label = `notification[${contractIndex >>> 0}:${procedureId >>> 0}]`;
            let code = 0;
            try {
                traceDisp(label, () => sim.callUserProcedureNotification(contractIndex >>> 0, procedureId >>> 0, read(inPtr, inSize)));
            } catch (e: any) {
                code = failed(label, e) ?? 0;
            }
            pullShadowsFromEngine();
            return code;
        },

        // A trap the test never asserted on would otherwise report as a pass, so it fails the test here.
        t_report: (namePtr: number, nameLen: number, status: number, msgPtr: number, msgLen: number) => {
            const clean = trapNotes.length === 0;
            results.push({
                name: dec.decode(read(namePtr, nameLen)),
                passed: status >>> 0 !== 0 && clean,
                ...(status >>> 0 === 2 && clean ? { skipped: true } : {}),
                message: [dec.decode(read(msgPtr, msgLen)), ...trapNotes.map((n) => `\n  ${n}`)].join(""),
                ...(testOutput ? { output: testOutput } : {}),
            });
        },
    };

    let rng = 0x9e3779b97f4a7c15n;
    const env = {
        _rdrand64_step: (outPtr: number): number => {
            rng = (rng * 6364136223846793005n + 1442695040888963407n) & 0xffffffffffffffffn;
            new DataView(mem().buffer).setBigUint64(outPtr >>> 0, rng, true);
            return 1;
        },
    };

    // Bun 1.3.14 cannot Proxy an import object for i64-param imports. The cast is safe: runner bytes are a plain ArrayBuffer, which BufferSource omits.
    const mod = await WebAssembly.compile(runnerWasm as Uint8Array<ArrayBuffer>);
    const noopVal = (..._args: unknown[]): number => 0;
    const noopBig = (..._args: unknown[]): bigint => 0n;

    // Runner-side scratchpad for QPI container maintenance on shared state.
    let scratchBase = 0,
        scratchBump = 0;
    const scratchAcquire = (size: bigint, initZero: number): number => {
        const m = runnerMemory()!;
        if (!scratchBase) scratchBase = scratchBump = m.buffer.byteLength;
        const n = Number((BigInt(size) + 7n) & ~7n);
        if (scratchBump + n > m.buffer.byteLength) m.grow(Math.ceil((scratchBump + n - m.buffer.byteLength) / 65536));
        const off = scratchBump;
        scratchBump += n;
        if (initZero) mem().fill(0, off, off + n);
        return off >>> 0;
    };

    // Whom contract code the runner runs acts for: the invocator and originator of the innermost call context the test built, as core's
    // context carries them, else the contract under test. The lhost imports carry no context, so the harness reports it.
    let partiesOff = 0;
    const parties = (): { invocator: Id; originator: Id } => {
        const report = runner?.exports?.qinit_context_parties as Function | undefined;
        const acquire = runner?.exports?.qinit_scratch_acquire as Function | undefined;
        if (report && acquire) {
            partiesOff ||= acquire(64, 1) >>> 0;
            if (report(partiesOff, partiesOff + 32)) {
                return { invocator: id32(partiesOff), originator: id32(partiesOff + 32) };
            }
        }
        const self = sim.contractId(mainSlot);
        return { invocator: self, originator: self };
    };

    // The rest of core-lite's lhost surface, reached when a test runs contract code in the runner (a private function it calls directly).
    // The caller is the contract under test acting for parties(); a call that can move qu or shares or run contract code syncs the shadows around it.
    const runnerQpiImports = (): Record<string, Function> => {
        const originator = (): Id => parties().originator;
        const synced = <T>(call: () => T): T => {
            pushShadowsToEngine();
            try {
                return call();
            } finally {
                pullShadowsFromEngine();
            }
        };
        // core runs a notification raised inside QUERY_ORACLE or SUBSCRIBE_ORACLE under the caller's context, which here is the test's
        const callerFrame = (): ContractCallContext => ({ ...parties(), invocationReward: 0n, entryPoint: CONTRACT_ENTRY_POINTS.userProcedure });
        const writeAssetIndex = (off: number, index: number) => new DataView(mem().buffer).setInt32(off >>> 0, index, true);
        return {
            beginFn: () => {},
            endFn: () => {},
            pauseLog: () => {},
            resumeLog: () => {},
            logBytes: () => {},
            markDirty: () => sim.host.markDirty(mainSlot),
            // core cannot continue past an abort either (a procedure spins, a function long-jumps), so the test fails here.
            abort: (code: number) => {
                throw new ContractAbort(code >>> 0);
            },
            transferTyped: (destOff: number, amount: bigint, type: number): bigint => synced(() => sim.host.transfer(mainSlot, id32(destOff), amount, type & 0xff, originator())),
            payDividend: (destOff: number, amount: bigint, name: bigint, issuerOff: number): bigint => synced(() => sim.host.payDividend(mainSlot, id32(destOff), amount, id32(issuerOff), name, originator())),
            initialTick: (): number => sim.host.initialTick() >>> 0,
            numberOfTickTransactions: (): number => sim.host.numberOfTickTransactions(),
            queryFeeReserve: (ci: number): bigint => sim.host.queryFeeReserve(mainSlot, ci >>> 0),
            nextId: (idOff: number, outOff: number) => write(outOff, sim.host.nextId(id32(idOff)).subarray(0, 32)),
            prevId: (idOff: number, outOff: number) => write(outOff, sim.host.prevId(id32(idOff)).subarray(0, 32)),
            isContractId: (idOff: number): number => sim.host.isContractId(id32(idOff)),
            isFrozenIdentity: (idOff: number): number => sim.host.isFrozenIdentity(id32(idOff)),
            arbitrator: (outOff: number) => write(outOff, sim.host.arbitrator().subarray(0, 32)),
            computor: (index: number, outOff: number) => write(outOff, sim.host.computor(index >>> 0).subarray(0, 32)),
            prevUniverseDigest: (outOff: number) => write(outOff, sim.host.getPrevUniverseDigest().subarray(0, 32)),
            prevComputerDigest: (outOff: number) => write(outOff, sim.host.getPrevComputerDigest().subarray(0, 32)),
            isAssetIssued: (issuerOff: number, name: bigint): number => sim.host.isAssetIssued(id32(issuerOff), name),
            issueAsset: (name: bigint, issuerOff: number, decimals: number, shares: bigint, unit: bigint): bigint =>
                synced(() => sim.host.issueAsset(mainSlot, name, id32(issuerOff), (decimals << 24) >> 24, shares, unit, parties().invocator)),
            numberOfShares: (assetOff: number, ownershipOff: number, possessionOff: number): bigint =>
                sim.host.numberOfShares(read(assetOff, 40), read(ownershipOff, 40), read(possessionOff, 40)),
            numberOfPossessedShares: (name: bigint, issuerOff: number, ownerOff: number, possessorOff: number, ownMgmt: number, posMgmt: number): bigint =>
                sim.host.numberOfPossessedShares(name, id32(issuerOff), id32(ownerOff), id32(possessorOff), ownMgmt & 0xffff, posMgmt & 0xffff),
            // the iterator keeps the universe indices in the contract's own object: begin and next advance them there, record reads the current one.
            assetIterBegin: (kind: number, issuanceOff: number, ownershipOff: number, possessionOff: number, issuanceIdxOff: number, ownershipIdxOff: number, possessionIdxOff: number) => {
                const position = sim.host.assetIterBegin(kind >>> 0, read(issuanceOff, 40), read(ownershipOff, 36), read(possessionOff, 36));
                writeAssetIndex(issuanceIdxOff, position.issuanceIndex);
                writeAssetIndex(ownershipIdxOff, position.ownershipIndex);
                if (kind === 1) writeAssetIndex(possessionIdxOff, position.possessionIndex);
            },
            assetIterNext: (kind: number, _issuanceOff: number, ownershipOff: number, possessionOff: number, issuanceIdxOff: number, ownershipIdxOff: number, possessionIdxOff: number): number => {
                const view = new DataView(mem().buffer);
                const position = {
                    issuanceIndex: view.getInt32(issuanceIdxOff >>> 0, true),
                    ownershipIndex: view.getInt32(ownershipIdxOff >>> 0, true),
                    possessionIndex: kind === 1 ? view.getInt32(possessionIdxOff >>> 0, true) : NO_ASSET_INDEX,
                };
                const step = sim.host.assetIterNext(kind >>> 0, position, read(ownershipOff, 36), read(possessionOff, 36));
                writeAssetIndex(ownershipIdxOff, step.position.ownershipIndex);
                if (kind === 1) writeAssetIndex(possessionIdxOff, step.position.possessionIndex);
                return step.selected ? 1 : 0;
            },
            assetIterRecord: (kind: number, ownershipIdx: number, possessionIdx: number, outOff: number) => {
                const entry = sim.host.assetIterRecord(kind >>> 0, ownershipIdx | 0, possessionIdx | 0);
                const record = ASSET_ENUMERATION_RECORD;
                const out = outOff >>> 0;
                mem().fill(0, out, out + record.size);
                if (!entry) return;
                const view = new DataView(mem().buffer);
                mem().set(entry.owner.subarray(0, record.fields.owner.size), out + record.fields.owner.offset);
                mem().set(entry.possessor.subarray(0, record.fields.possessor.size), out + record.fields.possessor.offset);
                view.setBigInt64(out + record.fields.shares.offset, entry.shares, true);
                view.setUint16(out + record.fields.ownershipManagingContract.offset, entry.ownMgmt & 0xffff, true);
                view.setUint16(out + record.fields.possessionManagingContract.offset, entry.posMgmt & 0xffff, true);
            },
            transferShareOwnershipAndPossession: (name: bigint, issuerOff: number, ownerOff: number, possessorOff: number, shares: bigint, newOwnerOff: number): bigint =>
                synced(() => sim.host.transferShareOwnershipAndPossession(mainSlot, name, id32(issuerOff), id32(ownerOff), id32(possessorOff), shares, id32(newOwnerOff))),
            acquireShares: (name: bigint, issuerOff: number, ownerOff: number, possessorOff: number, shares: bigint, srcOwnMgmt: number, srcPosMgmt: number, fee: bigint): bigint =>
                synced(() => sim.host.acquireShares(mainSlot, name, id32(issuerOff), id32(ownerOff), id32(possessorOff), shares, srcOwnMgmt & 0xffff, srcPosMgmt & 0xffff, fee, originator())),
            releaseShares: (name: bigint, issuerOff: number, ownerOff: number, possessorOff: number, shares: bigint, dstOwnMgmt: number, dstPosMgmt: number, fee: bigint): bigint =>
                synced(() => sim.host.releaseShares(mainSlot, name, id32(issuerOff), id32(ownerOff), id32(possessorOff), shares, dstOwnMgmt & 0xffff, dstPosMgmt & 0xffff, fee, originator())),
            distributeDividends: (amountPerShare: bigint): number => synced(() => sim.host.distributeDividends(mainSlot, amountPerShare, originator())),
            dayOfWeek: (year: number, month: number, day: number): number => sim.host.dayOfWeek(year & 0xff, month & 0xff, day & 0xff),
            signatureValidity: (entityOff: number, digestOff: number, signatureOff: number): number =>
                sim.host.signatureValidity(id32(entityOff), id32(digestOff), read(signatureOff, 64)),
            bidInIPO: (ipoIdx: number, price: bigint, quantity: number): bigint => synced(() => sim.host.bidInIPO(mainSlot, ipoIdx >>> 0, price, quantity >>> 0)),
            ipoBidId: (ipoIdx: number, bidIdx: number, outOff: number) => write(outOff, sim.host.ipoBidId(ipoIdx >>> 0, bidIdx >>> 0).subarray(0, 32)),
            ipoBidPrice: (ipoIdx: number, bidIdx: number): bigint => sim.host.ipoBidPrice(ipoIdx >>> 0, bidIdx >>> 0),
            computeMiningFunction: (seedOff: number, publicKeyOff: number, nonceOff: number, outOff: number) =>
                write(outOff, sim.host.computeMiningFunction(id32(seedOff), id32(publicKeyOff), id32(nonceOff)).subarray(0, 32)),
            initMiningSeed: (seedOff: number) => sim.host.initMiningSeed(id32(seedOff)),
            getOracleQueryStatus: (queryId: bigint): number => sim.host.getOracleQueryStatus(queryId),
            getOcInvocationStatus: (invocationId: bigint): number => sim.host.getOcInvocationStatus(invocationId),
            invokeOc: (interfaceIdx: number, requestOff: number, requestSize: number): bigint =>
                synced(() => sim.host.invokeOc(mainSlot, interfaceIdx >>> 0, read(requestOff, requestSize))),
            queryOracle: (interfaceIdx: number, queryOff: number, querySize: number, replySize: number, procId: number, timeout: number, fee: bigint): bigint =>
                synced(() =>
                    sim.host.queryOracle(mainSlot, interfaceIdx >>> 0, read(queryOff, querySize), replySize >>> 0, procId >>> 0, timeout >>> 0, fee, callerFrame()),
                ),
            subscribeOracle: (
                interfaceIdx: number,
                queryOff: number,
                querySize: number,
                replySize: number,
                timestampOffset: number,
                procId: number,
                period: number,
                notifyPrev: number,
                fee: bigint,
            ): number =>
                synced(() =>
                    sim.host.subscribeOracle(
                        mainSlot,
                        interfaceIdx >>> 0,
                        read(queryOff, querySize),
                        replySize >>> 0,
                        timestampOffset >>> 0,
                        procId >>> 0,
                        period >>> 0,
                        notifyPrev !== 0,
                        fee,
                        callerFrame(),
                    ),
                ),
            unsubscribeOracle: (subscriptionId: number): number => synced(() => sim.host.unsubscribeOracle(mainSlot, subscriptionId | 0)),
            getOracleQuery: (queryId: bigint, outOff: number, size: number): number => {
                const query = sim.host.getOracleQuery(queryId, size);
                if (!query) return 0;
                write(outOff, query);
                return 1;
            },
            getOracleReply: (queryId: bigint, outOff: number, size: number): number => {
                const reply = sim.host.getOracleReply(queryId, size);
                if (!reply) return 0;
                write(outOff, reply);
                return 1;
            },
            liteSetShareholderProposal: (calleeIdx: number, proposalOff: number, reward: bigint): number =>
                synced(() => sim.host.setShareholderProposal(mainSlot, calleeIdx >>> 0, read(proposalOff, 1024), reward, originator())),
            liteSetShareholderVotes: (calleeIdx: number, voteOff: number, voteSize: number, reward: bigint): number =>
                synced(() => sim.host.setShareholderVotes(mainSlot, calleeIdx >>> 0, read(voteOff, voteSize), reward, originator())),
        };
    };

    // Read-only host surface for in-runner QPI contexts.
    const lhost: Record<string, Function> = {
        k12: (inOff: number, len: number, outOff: number) => mem().set(k12Bytes(read(inOff, len)), outOff >>> 0),
        epoch: () => sim.currentEpoch & 0xffff,
        tick: () => sim.currentTick >>> 0,
        day: () => dateFields(sim.nowMs()).day,
        year: () => dateFields(sim.nowMs()).year,
        hour: () => dateFields(sim.nowMs()).hour,
        minute: () => dateFields(sim.nowMs()).minute,
        month: () => dateFields(sim.nowMs()).month,
        second: () => dateFields(sim.nowMs()).second,
        millisecond: () => dateFields(sim.nowMs()).milli,
        now: (out: number) => new DataView(mem().buffer).setBigUint64(out >>> 0, packDateAndTime(sim.nowMs()), true),
        prevSpectrumDigest: (out: number) => mem().set((sim.prevSpectrumDigestOverride ?? new Uint8Array(32)).subarray(0, 32), out >>> 0),
        // Real host transfer, not a noop: QTF's CheckContractBalance reads qpi.getEntity(SELF), and delegating keeps the deployed runtime's semantics.
        transfer: (destOff: number, amount: bigint): bigint => {
            pushShadowsToEngine();
            const remaining = sim.host.transfer(mainSlot, id32(destOff), amount, 2 /*qpiTransfer*/, parties().originator);
            pullShadowsFromEngine();
            return remaining;
        },
        burn: (amount: bigint, ciBurnedFor: number): bigint => sim.host.burn(mainSlot, amount, ciBurnedFor >>> 0),
        // In-runner inter-contract calls via the corpus qpi context: the caller is the contract under test, and reward moves caller -> callee as in runtime.ts.
        liteCallFunction: (calleeIdx: number, inputType: number, inOff: number, inSize: number, outOff: number, outSize: number): number => {
            pushShadowsToEngine();
            const out = sim.query(calleeIdx >>> 0, inputType & 0xffff, read(inOff, inSize));
            if (out.length) write(outOff, out.subarray(0, Math.min(outSize >>> 0, out.length)));
            return 0;
        },
        liteInvokeProcedure: (calleeIdx: number, inputType: number, inOff: number, inSize: number, outOff: number, outSize: number, reward: bigint): number => {
            const originator = parties().originator;
            pushShadowsToEngine();
            const result = sim.host.invokeProcedure(mainSlot, calleeIdx >>> 0, inputType & 0xffff, read(inOff, inSize), reward, originator);
            pullShadowsFromEngine();
            if (result.error === 0 && result.output.length > 0) {
                write(outOff, result.output.subarray(0, Math.min(outSize >>> 0, result.output.length)));
            }
            return result.error;
        },
        getEntity: (idOff: number, entityOff: number): number => {
            const id = id32(idOff);
            const e = sim.getEntity(id);
            const rec = EntityRecord.wrap(mem(), entityOff >>> 0);
            rec.publicKey = M256i.wrap(id);
            rec.incomingAmount = e ? e.incomingAmount : 0n;
            rec.outgoingAmount = e ? e.outgoingAmount : 0n;
            rec.numberOfIncomingTransfers = e ? e.numberOfIncomingTransfers : 0;
            rec.numberOfOutgoingTransfers = e ? e.numberOfOutgoingTransfers : 0;
            rec.latestIncomingTransferTick = e ? e.latestIncomingTransferTick : 0;
            rec.latestOutgoingTransferTick = e ? e.latestOutgoingTransferTick : 0;
            return e ? 1 : 0;
        },
        ...runnerQpiImports(),
        // CALL() locals and container cleanup in the runner. The harness's own malloc when it exports one, so the scratch never lands on heap pages.
        acquireScratch: (size: bigint, initZero: number): number => {
            const acquire = runner?.exports?.qinit_scratch_acquire as Function | undefined;
            return acquire ? acquire(Number(size), initZero) >>> 0 : scratchAcquire(size, initZero);
        },
        releaseScratch: (off: number) => {
            const release = runner?.exports?.qinit_scratch_release as Function | undefined;
            if (release) {
                release(off);
                return;
            }
            const p = off >>> 0;
            if (p >= scratchBase && p <= scratchBump) scratchBump = p;
        },
    };

    // env: PRNG (global in the runner) + contract-specific symbols.
    const envObj: Record<string, Function> = { ...env };

    // wasi: fd_write keeps what the test prints for its report and reports the byte count (an under-count hangs ostream), clock_time_get for QTRY/Nostromo.
    const wasiObj: Record<string, Function> = {
        fd_write: (_fd: number, iovs: number, iovsLen: number, nwritten: number): number => {
            const dv = new DataView(mem().buffer);
            let total = 0;
            for (let k = 0; k < iovsLen >>> 0; k++) {
                const ptr = dv.getUint32((iovs >>> 0) + k * 8, true);
                const len = dv.getUint32((iovs >>> 0) + k * 8 + 4, true);
                appendOutput(read(ptr, len));
                total += len;
            }
            dv.setUint32(nwritten >>> 0, total >>> 0, true);
            return 0;
        },
        // Real wall-clock: the native harness seeds etalonTick from system_clock::now(), so a zero stub puts the corpus at 1970 while the oracle runs today.
        clock_time_get: (_id: number, _precision: bigint, timePtr: number): number => {
            new DataView(mem().buffer).setBigUint64(timePtr >>> 0, BigInt(Date.now()) * 1_000_000n, true);
            return 0;
        },
    };

    // Fill in explicit stubs for every import the module declares but we have not wired, so no Proxy is needed in the import object Bun sees.
    // core's corpora link against globals the harness never models, so they get zero and one stderr line; a project test calling an unwired QPI function fails instead.
    const strictQpi = opts.profile !== "core-gtest";
    for (const imp of WebAssembly.Module.imports(mod)) {
        const entry = imp.module === "lhost" ? lhost : imp.module === "env" ? envObj : imp.module === "wasi_snapshot_preview1" ? wasiObj : null;
        if (entry && !(imp.name in entry)) {
            const resultTypes: string[] = ((imp as any).type?.results ?? []) as string[];
            const zero = resultTypes.includes("i64") ? noopBig : noopVal;
            let warned = false;
            (entry as any)[imp.name] = (...args: unknown[]) => {
                if (strictQpi && imp.module === "lhost") {
                    throw new Error(`unwired import ${imp.module}.${imp.name}: the test called a host function the harness does not provide; drive the contract through callFunction or invokeUserProcedure instead`);
                }
                if (!warned) {
                    warned = true;
                    (globalThis as any).process?.stderr?.write?.(`[gtest] unwired import ${imp.module}.${imp.name} — stubbed to zero\n`);
                }
                return zero(...args);
            };
        }
    }

    const imports: Record<string, Record<string, Function>> = { thost: syncedClock(thost) };
    if (Object.keys(lhost).length) imports.lhost = syncedClock(lhost);
    if (Object.keys(envObj).length) imports.env = envObj;
    imports.wasi_snapshot_preview1 = wasiObj;

    runner = await WebAssembly.instantiate(mod, imports as any);
    systemAddr = ((runner.exports.qinit_system as Function)?.() ?? 0) >>> 0;
    etalonAddr = ((runner.exports.qinit_etalon as Function)?.() ?? 0) >>> 0;
    // Deploy after instantiation so _initialize can call the host with live shared memory.
    deployAll();
    (runner.exports._initialize as Function)?.();

    const count = (runner.exports.test_count as Function)() >>> 0;
    // The registry is a fixed array; registrations past its cap would otherwise vanish without a trace.
    const dropped = ((runner.exports.tests_dropped as Function)?.() ?? 0) >>> 0;
    if (dropped) {
        (globalThis as any).process?.stderr?.write?.(`[gtest] ${dropped} test(s) past the QINIT_GTEST_MAX registry cap were not registered\n`);
    }

    // Name each traced test before execution so a hanging corpus test is identifiable.
    const trace = !!(globalThis as any).process?.env?.QINIT_GTEST_TRACE;
    // Run only matching tests (opts.filterTests or comma-separated QINIT_GTEST_FILTER) to skip the green bulk of a heavy corpus.
    const filterRaw = ((globalThis as any).process?.env?.QINIT_GTEST_FILTER ?? "") as string;
    const filters = [...(opts.filterTests ?? []), ...filterRaw.split(",")].map((s) => s.trim().toLowerCase()).filter(Boolean);
    const excludedTests = opts.excludeTests ?? [];
    // Name lookups write into the runner's io scratch, so they need a real io_base — and names are how a trapped test is identified, so always resolve.
    const ioBase = ((runner.exports.io_base as Function)?.() ?? 0) >>> 0;
    const traceName = (i: number): string => {
        if (!ioBase) return `#${i}`;
        const cap = 256;
        const n = (runner.exports.test_name as Function)(i, ioBase, cap) >>> 0;
        return dec.decode(read(ioBase, Math.min(n, cap)));
    };

    const t0run = now();
    for (let i = 0; i < count; i++) {
        if (filters.length || excludedTests.length) {
            const nm = traceName(i);
            if (excludedTests.includes(nm) || (filters.length && !filters.some((f) => nm.toLowerCase().includes(f)))) {
                continue;
            }
        }
        if (trace) (globalThis as any).process.stderr.write(`[gtest] #${i} ${traceName(i)}\n`);
        const before = results.length;
        const tt = now();
        trapNotes.length = 0;
        testOutput = "";
        // A trap escaping the harness rather than a dispatch would reject the whole run; report it as this test's failure and keep going.
        try {
            (runner.exports.run_test as Function)(i);
        } catch (e: any) {
            const stack = (globalThis as any).process?.env?.QINIT_GTEST_TRAP_STACK ? `\n${e?.stack ?? ""}` : "";
            const why = [`test body trapped: ${String(e?.message ?? e).slice(0, 200)}${stack}`, ...trapNotes];
            results.push({ name: traceName(i), passed: false, message: why.join("\n  "), ...(testOutput ? { output: testOutput } : {}) });
        }
        const ms = Math.round(now() - tt);
        for (let k = before; k < results.length; k++) {
            results[k].ms = ms;
        }
        if (prof) (globalThis as any).process.stderr.write(`[gtest] #${i} ${traceName(i)} wall=${ms}ms\n`);
        if (opts.onResult) {
            for (let k = before; k < results.length; k++) {
                await opts.onResult(results[k]);
            }
            await new Promise((res) => setTimeout(res, 0));
        }
    }
    if (prof) {
        const wall = Math.round(now() - t0run);
        const copiedMB = Math.round(stat.copyBytes / (1 << 20));
        (globalThis as any).process.stderr.write(
            `[gtest-prof] wall=${wall}ms dispatches=${stat.dispN} dispatchMs=${Math.round(stat.dispMs)} ` +
                `copies=${stat.copies} copiedMB=${copiedMB} copyMs=${Math.round(stat.copyMs)} ` +
                `other=${Math.round(wall - stat.dispMs - stat.copyMs)}ms\n`,
        );
    }
    return results;
}
