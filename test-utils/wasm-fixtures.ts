import type { CompileResult, ContractIdl } from "@qinit/compiler/browser";
import { compileContractWithTypeScript } from "@qinit/compiler/browser";
import { TEST_SLOT_LAYOUT } from "./slot-layout";
import API_PROBE_SOURCE from "../fixtures/ApiProbe.h" with { type: "text" };
import BIG_STATE_SOURCE from "../fixtures/BigState.h" with { type: "text" };
import CALL_OUT_STATE_SOURCE from "../fixtures/CallOutState.h" with { type: "text" };
import COUNTER_SOURCE from "../fixtures/Counter.h" with { type: "text" };
import COUNTER_V2_SOURCE from "../fixtures/CounterV2.h" with { type: "text" };
import DIGEST_PROBE_SOURCE from "../fixtures/DigestProbe.h" with { type: "text" };
import DIVIDEND_SOURCE from "../fixtures/Dividend.h" with { type: "text" };
import DIVIDEND_PAYER_SOURCE from "../fixtures/DividendPayer.h" with { type: "text" };
import DIVIDEND_SINK_SOURCE from "../fixtures/DividendSink.h" with { type: "text" };
import EPOCH_WITNESS_SOURCE from "../fixtures/EpochWitness.h" with { type: "text" };
import FAULT_ZOO_SOURCE from "../fixtures/FaultZoo.h" with { type: "text" };
import HOOK_FAULT_SOURCE from "../fixtures/HookFault.h" with { type: "text" };
import HOOKS_SOURCE from "../fixtures/Hooks.h" with { type: "text" };
import HOST_WRITE_SOURCE from "../fixtures/HostWrite.h" with { type: "text" };
import INCOMING_LOGGER_SOURCE from "../fixtures/IncomingLogger.h" with { type: "text" };
import INIT_WITNESS_SOURCE from "../fixtures/InitWitness.h" with { type: "text" };
import MIGRATE_TRAP_SOURCE from "../fixtures/MigrateTrap.h" with { type: "text" };
import MIGRATE_TRAP_V1_SOURCE from "../fixtures/MigrateTrapV1.h" with { type: "text" };
import CHEATS_SOURCE from "../fixtures/Cheats.h" with { type: "text" };
import CHEAT_OPS_SOURCE from "../fixtures/CheatOps.h" with { type: "text" };
import CHEAT_SHAPES_SOURCE from "../fixtures/CheatShapes.h" with { type: "text" };
import OC_PROBE_SOURCE from "../fixtures/OcProbe.h" with { type: "text" };
import ORACLE_INLINE_SOURCE from "../fixtures/OracleInline.h" with { type: "text" };
import ORACLE_PROBE_SOURCE from "../fixtures/OracleProbe.h" with { type: "text" };
import PROXY_SOURCE from "../fixtures/Proxy.h" with { type: "text" };
import QPI_DUAL_SOURCE from "../fixtures/QpiDual.h" with { type: "text" };
import QPI_DUAL_CALLEE_SOURCE from "../fixtures/QpiDualCallee.h" with { type: "text" };
import REFUND_SOURCE from "../fixtures/Refund.h" with { type: "text" };
import RIGHTS_TAKER_SOURCE from "../fixtures/RightsTaker.h" with { type: "text" };
import RIGHTS_WITNESS_SOURCE from "../fixtures/RightsWitness.h" with { type: "text" };
import SHARE_APPROVER_SOURCE from "../fixtures/ShareApprover.h" with { type: "text" };
import SHARE_MANAGER_SOURCE from "../fixtures/ShareManager.h" with { type: "text" };
import SHARE_PROPOSER_SOURCE from "../fixtures/ShareProposer.h" with { type: "text" };
import SHARE_RECEIVER_SOURCE from "../fixtures/ShareReceiver.h" with { type: "text" };
import STATE_ZOO_SOURCE from "../fixtures/StateZoo.h" with { type: "text" };
import TOKEN_SOURCE from "../fixtures/Token.h" with { type: "text" };
import TRAP_SOURCE from "../fixtures/Trap.h" with { type: "text" };
import VAULT_SOURCE from "../fixtures/Vault.h" with { type: "text" };
import WATCHER_SOURCE from "../fixtures/Watcher.h" with { type: "text" };
import WIDE_WRITE_SOURCE from "../fixtures/WideWrite.h" with { type: "text" };

interface FixtureDefinitionBase {
    readonly sourceFile: `${string}.h`;
    readonly source: string;
    readonly contractName: string;
    readonly slot: number;
    /** Shrinks the state-write journal so a fixture can overflow it without needing a huge state. */
    readonly journalCapBytes?: number;
}

interface FixtureDefinition<Dependencies extends readonly string[] | undefined> extends FixtureDefinitionBase {
    readonly dependencies?: Dependencies;
}

function fixture<const Dependencies extends readonly string[] | undefined = undefined>(
    sourceFile: `${string}.h`,
    source: string,
    contractName: string,
    slot: number,
    dependencies?: Dependencies,
    journalCapBytes?: number,
): FixtureDefinition<Dependencies> {
    return {
        sourceFile,
        source,
        contractName,
        slot,
        ...(dependencies ? { dependencies } : {}),
        ...(journalCapBytes === undefined ? {} : { journalCapBytes }),
    };
}

export const wasmFixtureManifest = {
    ApiProbe: fixture("ApiProbe.h", API_PROBE_SOURCE, "ApiProbe", 29),
    BigState: fixture("BigState.h", BIG_STATE_SOURCE, "BigState", 28),
    CallOutState: fixture("CallOutState.h", CALL_OUT_STATE_SOURCE, "CallOutState", 29, ["Counter"]),
    CheatOps: fixture("CheatOps.h", CHEAT_OPS_SOURCE, "CheatOps", 28),
    CheatShapes: fixture("CheatShapes.h", CHEAT_SHAPES_SOURCE, "CheatShapes", 28),
    Cheats: fixture("Cheats.h", CHEATS_SOURCE, "Cheats", 28),
    Counter: fixture("Counter.h", COUNTER_SOURCE, "Counter", 28),
    Counter1: fixture("Counter.h", COUNTER_SOURCE, "Counter", 1),
    Counter5: fixture("Counter.h", COUNTER_SOURCE, "Counter", 5),
    Counter29: fixture("Counter.h", COUNTER_SOURCE, "Counter", 29),
    // Baked at the live dynamic window, for tests that deploy where a node would place them.
    CounterDyn0: fixture("Counter.h", COUNTER_SOURCE, "Counter", TEST_SLOT_LAYOUT.slotBase),
    CounterDyn1: fixture("Counter.h", COUNTER_SOURCE, "Counter", TEST_SLOT_LAYOUT.slotBase + 1),
    CounterDyn2: fixture("Counter.h", COUNTER_SOURCE, "Counter", TEST_SLOT_LAYOUT.slotBase + 2),
    Counter40: fixture("Counter.h", COUNTER_SOURCE, "Counter", 40),
    CounterV1: fixture("Counter.h", COUNTER_SOURCE, "Counter", 28),
    CounterV2: fixture("CounterV2.h", COUNTER_V2_SOURCE, "Counter", 28),
    DigestProbe: fixture("DigestProbe.h", DIGEST_PROBE_SOURCE, "DigestProbe", 29),
    DigestProbeDyn0: fixture("DigestProbe.h", DIGEST_PROBE_SOURCE, "DigestProbe", TEST_SLOT_LAYOUT.slotBase),
    Dividend: fixture("Dividend.h", DIVIDEND_SOURCE, "Dividend", 28),
    DividendPayer: fixture("DividendPayer.h", DIVIDEND_PAYER_SOURCE, "DividendPayer", 29),
    DividendSink: fixture("DividendSink.h", DIVIDEND_SINK_SOURCE, "DividendSink", 28),
    EpochWitness: fixture("EpochWitness.h", EPOCH_WITNESS_SOURCE, "EpochWitness", 28),
    FaultZoo: fixture("FaultZoo.h", FAULT_ZOO_SOURCE, "FaultZoo", 28),
    HookFault: fixture("HookFault.h", HOOK_FAULT_SOURCE, "HookFault", 29),
    Hooks: fixture("Hooks.h", HOOKS_SOURCE, "Hooks", 28),
    HostWrite: fixture("HostWrite.h", HOST_WRITE_SOURCE, "HostWrite", 28),
    IncomingLogger: fixture("IncomingLogger.h", INCOMING_LOGGER_SOURCE, "IncomingLogger", 29),
    InitWitness: fixture("InitWitness.h", INIT_WITNESS_SOURCE, "InitWitness", 28),
    MigrateTrap: fixture("MigrateTrap.h", MIGRATE_TRAP_SOURCE, "MigrateTrap", 28),
    MigrateTrapV1: fixture("MigrateTrapV1.h", MIGRATE_TRAP_V1_SOURCE, "MigrateTrap", 28),
    OcProbe: fixture("OcProbe.h", OC_PROBE_SOURCE, "OcProbe", 28),
    OracleInline: fixture("OracleInline.h", ORACLE_INLINE_SOURCE, "OracleInline", 29),
    OracleProbe: fixture("OracleProbe.h", ORACLE_PROBE_SOURCE, "OracleProbe", 29),
    Proxy: fixture("Proxy.h", PROXY_SOURCE, "Proxy", 29, ["Counter"]),
    QpiDualCallee: fixture("QpiDualCallee.h", QPI_DUAL_CALLEE_SOURCE, "QpiDualCallee", 28),
    QpiDual: fixture("QpiDual.h", QPI_DUAL_SOURCE, "QpiDual", 29, ["QpiDualCallee"]),
    Refund: fixture("Refund.h", REFUND_SOURCE, "Refund", 28),
    RightsTaker: fixture("RightsTaker.h", RIGHTS_TAKER_SOURCE, "RightsTaker", 29),
    RightsWitness: fixture("RightsWitness.h", RIGHTS_WITNESS_SOURCE, "RightsWitness", 28),
    ShareApprover: fixture("ShareApprover.h", SHARE_APPROVER_SOURCE, "ShareApprover", 28),
    ShareManager: fixture("ShareManager.h", SHARE_MANAGER_SOURCE, "ShareManager", 29),
    ShareProposer: fixture("ShareProposer.h", SHARE_PROPOSER_SOURCE, "ShareProposer", 29),
    ShareReceiver: fixture("ShareReceiver.h", SHARE_RECEIVER_SOURCE, "ShareReceiver", 28),
    StateZoo: fixture("StateZoo.h", STATE_ZOO_SOURCE, "StateZoo", 28),
    Token: fixture("Token.h", TOKEN_SOURCE, "Token", 28),
    Trap: fixture("Trap.h", TRAP_SOURCE, "Trap", 28),
    Vault: fixture("Vault.h", VAULT_SOURCE, "Vault", 28),
    Vault29: fixture("Vault.h", VAULT_SOURCE, "Vault", 29),
    Watcher: fixture("Watcher.h", WATCHER_SOURCE, "Watcher", 28),
    // A 64 KiB journal holds ~250 blocks against a 2048-block state, so overflow stays reachable without a huge state.
    WideWrite: fixture("WideWrite.h", WIDE_WRITE_SOURCE, "WideWrite", 28, undefined, 64 * 1024),
} as const;

export type WasmFixtureName = keyof typeof wasmFixtureManifest;

export interface WasmFixtureDefinition extends FixtureDefinitionBase {
    readonly dependencies?: readonly WasmFixtureName[];
}

export const wasmFixtureNames = Object.freeze(Object.keys(wasmFixtureManifest) as WasmFixtureName[]);

const compilationCache = new Map<WasmFixtureName, Promise<CompileResult>>();
const FIXTURE_ARENA_SIZE = 1024 * 1024;

function toCalleeIdl(definition: WasmFixtureDefinition, result: CompileResult): ContractIdl {
    if (!result.idl) {
        throw new Error(`successful ${definition.contractName} compile returned no IDL`);
    }
    return {
        ...result.idl,
        name: definition.contractName,
        slot: definition.slot,
    };
}

function formatDiagnostics(result: CompileResult): string {
    if (result.diagnostics.length === 0) {
        return "  no compiler diagnostics";
    }

    return result.diagnostics
        .map((diagnostic) => `  ${diagnostic.severity} L${diagnostic.span.line}:${diagnostic.span.column} ${diagnostic.message}`)
        .join("\n");
}

async function compileFixture(name: WasmFixtureName): Promise<CompileResult> {
    const cached = compilationCache.get(name);
    if (cached) {
        return cached;
    }

    const compilation = compileFixtureUncached(name);
    compilationCache.set(name, compilation);
    return compilation;
}

async function compileFixtureUncached(name: WasmFixtureName): Promise<CompileResult> {
    const definition = wasmFixtureManifest[name];

    try {
        const dependencyNames = definition.dependencies ?? [];
        const dependencyResults = await Promise.all(dependencyNames.map((dependencyName) => compileFixture(dependencyName)));
        const callees = dependencyNames.map((dependencyName, index) => toCalleeIdl(wasmFixtureManifest[dependencyName], dependencyResults[index]));
        const calleeSources = dependencyNames.map((dependencyName) => ({
            name: wasmFixtureManifest[dependencyName].contractName,
            source: wasmFixtureManifest[dependencyName].source,
        }));

        const result = await compileContractWithTypeScript({
            source: definition.source,
            contractName: definition.contractName,
            slot: definition.slot,
            arenaSizeBytes: FIXTURE_ARENA_SIZE,
            ...(definition.journalCapBytes === undefined ? {} : { journalCapBytes: definition.journalCapBytes }),
            ...(callees.length > 0 ? { callees, calleeSources } : {}),
        });
        const errors = result.diagnostics.filter((diagnostic) => diagnostic.severity === "error");

        if (errors.length > 0 || result.wasm.byteLength === 0) {
            throw new Error(formatDiagnostics(result));
        }

        return result;
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Failed to compile Wasm fixture '${name}' (${definition.sourceFile}) at slot ${definition.slot}:\n${detail}`, { cause: error });
    }
}

export async function loadWasmFixture(name: WasmFixtureName): Promise<Uint8Array> {
    const result = await compileFixture(name);
    return Uint8Array.from(result.wasm);
}

// The IDL of the same cached compile, for tests that read the wire back against it.
export async function loadWasmFixtureIdl(name: WasmFixtureName): Promise<ContractIdl> {
    return toCalleeIdl(wasmFixtureManifest[name], await compileFixture(name));
}
