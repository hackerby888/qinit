import { useEffect, useState } from "react";
import { Box, Text, useApp } from "ink";
import { LiteRpc, bytesToIdentity, hexToBytes, type DebugEntry } from "@qinit/core";
import {
    contractAddress,
    callFunction,
    invokeProcedure,
    encodeInputFormat,
    encodeInputJson,
    encodeInputFormatAs,
    decodedAbiToJson,
    parseInputJson,
    assertInputSize,
    zeroInputFormat,
    layoutOf,
    TX_TICK_OFFSET,
} from "@qinit/proto";
import { AbiTypeKind, formatAbiType, type ContractEntry, type ContractIdl } from "@qinit/proto/contract-idl";
import { hostCallError, traceChildren, traceDescendants } from "@qinit/proto";
import { extractIdl, type CalleeSource } from "@qinit/build";
import { describeTrace, mergePrints, type DecodedTrace } from "../../trace/format";
import { valueText, abiValueText, bigintText } from "../../trace/state-format";
import { entryLabel } from "../../trace/entry-label";
import { pastCapacityWarnings } from "../../trace/state-diff";
import { TraceView } from "../../trace/views";
import { CallInteractive, type CollectedCall } from "./call-interactive";
import { loadConfig, loadConfiguredQpiHeader, resolveSeed, resolveRpc } from "../../config";
import { insufficientBalanceMessage, resolveFundedSigner, unfundedSignerMessage } from "../../ops/signer";
import { describeContractError, describeFault, readFault } from "../../ops/fault";
import { loadContracts, mergeContracts, missingContractMessage, notLoadedMessage, resolveContract, siblingCalleeSources, projectCopiesOf } from "../../contracts/registry";
import { contractIdlForSlot, loadContractIdlFile } from "../../contracts/idl-file";
import { loadContractIdls } from "../../contracts/idl-lookup";
import { Header, KV, SectionHeader, Spinner, Status, Bar, TxHint, termCols, theme } from "../../ui";
import { invalidArgs, output, type CommandArguments } from "../../args";

type Result = {
    ok: boolean | null;
    label: string;
    detail?: string;
    rows?: [string, string][];
    err?: string;
};
// a frame another contract ran inside this call, decoded against its own IDL.
type CalleeTrace = { e: DebugEntry; name: string; entry: string; view: DecodedTrace; depth: number };
type Trace = { e: DebugEntry; name: string; entry: string; view: DecodedTrace; callees: CalleeTrace[] };
// What --json reports beyond the result itself: `out` is the rendered row, `outJson` the same value as data.
type CallFacts = {
    contract: string;
    slot: number;
    entry: string;
    tick?: number;
    tx?: string;
    out?: string;
    outJson?: unknown;
    address?: string;
    balance?: string;
};
type Confirm = { start: number; net: number; target: number };
type CallMode = "fn" | "proc";

const TRACE_POLL_LIMIT = 200;

// the toggle is only to blame when the node says tracing is off.
export function missingTraceNote(tracing: boolean, polled: number): string {
    if (!tracing) {
        return "(no trace captured — is the debug toggle available on this node?)";
    }
    if (polled >= TRACE_POLL_LIMIT) {
        return `(no trace: ${polled} newer frames filled the polled window, so this call's frame may sit before them — \`qinit debug\` lists every frame)`;
    }
    return "(no trace: tracing is on and the node recorded no frame for this call, so it has not run)";
}

// Non-interactive forms (qubic-cli style): qinit call --fn <idx> <functionId> --in <values> --out <type>.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --json: the rendered rows as data. Trace keys are absent without --trace rather than empty, so a consumer can tell nothing-changed from never-captured.
export function callJsonResult(
    mode: CallMode,
    contract: string,
    entryName: string,
    result: Result | null,
    facts: CallFacts | null,
    trace: Trace | null,
    warnings: readonly string[] = [],
) {
    const trapped = trace?.e.ok === false;
    return {
        ok: trapped ? false : (result?.ok ?? false),
        contract: facts?.contract ?? contract,
        slot: facts?.slot ?? null,
        address: facts?.address ?? null,
        balance: facts?.balance ?? null,
        entry: facts?.entry ?? entryName,
        kind: mode === "fn" ? "function" : "procedure",
        tick: facts?.tick ?? trace?.e.tick ?? null,
        tx: facts?.tx ?? null,
        out: facts?.outJson ?? trace?.view.outJson ?? trace?.view.outDecoded ?? null,
        // a failure without a message of its own (a transaction the node never included) is named by its verdict, as the text form does.
        error: result?.err ?? (result?.ok === false ? (result.detail ?? null) : null),
        ...(trapped ? { trap: trace?.e.trap ?? null } : {}),
        ...(warnings.length ? { warnings: [...warnings] } : {}),
        ...(trace
            ? {
                  ...frameJson(trace.e, trace.view),
                  // the callee frames in the order they ran, each with the state diff of its own slot.
                  ...(trace.callees?.length
                      ? {
                            callees: trace.callees.map((callee) => ({
                                contract: callee.name,
                                slot: callee.e.index,
                                entry: callee.entry,
                                kind: callee.e.kind === 0 ? "function" : "procedure",
                                depth: callee.depth,
                                ok: callee.e.ok,
                                ...(callee.e.ok ? {} : { trap: callee.e.trap ?? null }),
                                ...frameJson(callee.e, callee.view),
                            })),
                        }
                      : {}),
              }
            : {}),
    };
}

// what one decoded frame reports, whether it is the call's own or a callee's.
function frameJson(e: DebugEntry, view: DecodedTrace) {
    return {
        execNs: e.execNs,
        caller: view.caller,
        in: view.inJson ?? view.inDecoded,
        state: view.stateDiff.map((line) => ({
            label: line.label,
            detail: line.detail,
            text: line.text,
            internal: line.internal,
            ...("before" in line ? { before: line.before, after: line.after } : {}),
            ...(line.change ? { change: line.change } : {}),
            // Bucket index, not the contract's key.
            ...(line.keyUnresolved ? { keyUnresolved: true } : {}),
            ...(line.pastCapacity !== undefined ? { pastCapacity: line.pastCapacity } : {}),
        })),
        logs: view.logs.map((log) => ({
            severity: log.severity,
            type: log.type,
            name: log.name ?? null,
            // Enum name shown beside the struct name.
            ...(log.typeName ? { typeName: log.typeName } : {}),
            // the structs an unnamed log could still be
            ...(log.candidates ? { candidates: log.candidates } : {}),
            fields: log.fields ?? null,
            hex: log.hex,
        })),
        // Host rows; without them a successful nested call leaves no mark.
        ...(e.hostCalls?.length
            ? {
                  calls: e.hostCalls.map((call) => {
                      const error = hostCallError(call.detail);
                      return { name: call.name, detail: call.detail, ...(error ? { error: error.reason } : {}) };
                  }),
              }
            : {}),
    };
}

// Each callee frame decodes against its own slot's IDL, since its state and prints are only readable through the contract that made them; a trapped callee is named too.
async function calleeFrames(rpc: LiteRpc, frames: readonly DebugEntry[], warn: (line: string) => void): Promise<CalleeTrace[]> {
    const idls = await loadContractIdls(rpc);
    const decoded: CalleeTrace[] = [];

    for (const frame of frames) {
        const idl = idls.get(frame.index);
        const contract = idl?.name ?? String(frame.index);
        const view = await describeTrace(frame, undefined, contract, undefined, idl);
        if (!frame.ok) {
            // the caller only sees NO_CALL_ERROR with a zero-filled output, so the callee's own input and logs are the only record of what actually failed.
            warn(`⚠ ${contract} ${entryLabel(frame.kind, frame.entry)} trapped inside this call${frame.trap ? `: ${frame.trap}` : ""}`);
            if (view.inDecoded) {
                warn(`    called with ${view.inDecoded}`);
            }
            if (frame.logs?.length) {
                warn(`    emitted ${frame.logs.length} log${frame.logs.length === 1 ? "" : "s"} before trapping (\`qinit debug ${contract}\` decodes them)`);
            }
        }
        decoded.push({ e: frame, name: contract, entry: entryLabel(frame.kind, frame.entry, idl), view, depth: 0 });
    }

    return decoded;
}

// A format that does not parse is left for the decode to report, where the error already has its wording.
function outputSizeOf(format: string): number | undefined {
    try {
        return layoutOf(format).size;
    } catch {
        return undefined;
    }
}

// A transfer amount is whole qu on the wire, so anything Number() would reshape (1e3, 0x10, past 2^53) is refused — the amount signed is the amount typed.
export function parseAmountQu(text: string | undefined): bigint {
    if (text === undefined || text === "") {
        return 0n;
    }
    if (!/^\d+$/.test(text)) {
        invalidArgs(`--amount must be a whole number of qu (got '${text}')`);
    }
    const amount = BigInt(text);
    if (amount > 2n ** 63n - 1n) {
        invalidArgs(`--amount ${text} exceeds the signed 64-bit range`);
    }
    return amount;
}

export { bigintText };

export function dormantContractMessage(name: string, slot: number, reserve: bigint): string {
    return (
        `contract ${name}@${slot} is dormant: fee reserve ${reserve} qu — refill it with a burn to the contract ` +
        `(qpi.burn from one of its procedures, or QUtil BurnQubicForContract)`
    );
}

// The wizard's answers as if typed. A key present in `overrides` wins even when undefined, so a stray --args/--out/--amount cannot outlive its prompt.
export function overlayArgs(base: CommandArguments, positionals: string[], overrides: Record<string, string | undefined>): CommandArguments {
    return {
        positionals,
        has: (name) => (name in overrides ? overrides[name] !== undefined : base.has(name)),
        get: (name) => (name in overrides ? overrides[name] : base.get(name)),
        getAll: (name) => base.getAll(name),
    };
}

export function Call({ commandArgs }: { commandArgs: CommandArguments }) {
    // Declared before the argument checks so no throw below can skip the hook.
    const [collected, setCollected] = useState<CollectedCall | null>(null);
    const fn = commandArgs.has("fn");
    const proc = commandArgs.has("proc");
    if (fn && proc) {
        invalidArgs("choose either --fn or --proc");
    }
    // two spellings of the same input: refuse rather than let one silently win.
    if (commandArgs.has("in") && commandArgs.has("args")) {
        invalidArgs("choose either --in or --args, not both");
    }

    const mode = fn ? "fn" : proc ? "proc" : undefined;
    const contract = commandArgs.positionals[0];
    const entryName = commandArgs.positionals[1];
    if (mode && (!contract || !entryName)) {
        invalidArgs(`${mode} requires <contract> and <entry>`);
    }
    // The wizard draws frames on stdout, which would land in front of the JSON document it produced.
    if (output.json && !mode) {
        invalidArgs("--json needs --fn or --proc");
    }
    // Refused before the wizard mounts: its useInput would ask ink for raw mode and throw ink's own message.
    if (!process.stdin.isTTY && !mode) {
        invalidArgs("call needs --fn or --proc without a terminal — `qinit ls` lists contracts and their entries");
    }
    const rpcBaseUrl = resolveRpc(commandArgs.get("rpc"), loadConfig());
    if (collected) {
        return (
            <CallOneShot
                commandArgs={overlayArgs(commandArgs, [collected.contract, collected.entry], collected.overrides)}
                mode={collected.mode}
                contract={collected.contract}
                entryName={collected.entry}
                rpcBaseUrl={rpcBaseUrl}
                cmdHint={collected.hint}
            />
        );
    }
    if (!mode) {
        return <CallInteractive rpcBaseUrl={rpcBaseUrl} onRun={setCollected} />;
    }
    return <CallOneShot commandArgs={commandArgs} mode={mode} contract={contract!} entryName={entryName!} rpcBaseUrl={rpcBaseUrl} />;
}

function CallOneShot({
    commandArgs,
    mode,
    contract,
    entryName,
    rpcBaseUrl,
    cmdHint,
}: {
    commandArgs: CommandArguments;
    mode: CallMode;
    contract: string;
    entryName: string;
    rpcBaseUrl: string;
    cmdHint?: string;
}) {
    const { exit } = useApp();
    const inputJson = commandArgs.get("args");
    const inputFormat = commandArgs.get("in");
    const outputFormat = commandArgs.get("out");
    const showAll = commandArgs.has("all");
    const showInternals = commandArgs.has("trace-full");
    const wantTrace = commandArgs.has("trace") || showInternals;
    const settle = !commandArgs.has("no-settle");
    const seed = commandArgs.get("seed");
    const amount = parseAmountQu(commandArgs.get("amount"));
    const [result, setResult] = useState<Result | null>(null);
    const [trace, setTrace] = useState<Trace | null>(null);
    const [facts, setFacts] = useState<CallFacts | null>(null);
    const [confirm, setConfirm] = useState<Confirm | null>(null);
    const [notes, setNotes] = useState<string[]>([]);
    const addNote = (line: string) => setNotes((lines) => [...lines, line]);
    const [done, setDone] = useState(false);

    useEffect(() => {
        (async () => {
            try {
                const rpc = new LiteRpc(rpcBaseUrl);
                const idlFile = loadContractIdlFile();

                // contract: resolve a name or index across user-deployed (first) then built-in system contracts.
                const sets = await loadContracts(rpc);
                const rc = resolveContract(contract, sets);
                if (!rc) throw new Error(missingContractMessage(sets, contract));
                if (rc.loaded === false) throw new Error(notLoadedMessage(rc.name, projectCopiesOf(sets, rc.stateType ?? rc.name)));
                const idx = rc.index;
                // The declarations of the contracts this one names: a state field may use a type a callee declares. Asked for only by a source parse or a trace.
                let siblings: CalleeSource[] | undefined;
                const calleeSources = (qpiHeader?: string) => (siblings ??= siblingCalleeSources(mergeContracts(sets).all, idx, qpiHeader));
                // entry: a fn/proc name or inputType number. The build artifact's IDL wins; a shipped system IDL only names entries when there is none.
                const localContractIdl = contractIdlForSlot(idlFile, idx, rc.codeHash);
                let contractIdl: ContractIdl | undefined = localContractIdl ?? rc.idl;
                let entries = mode === "fn" ? contractIdl?.functions : contractIdl?.procedures;
                if ((!entries || entries.length === 0) && rc.source) {
                    // Without a core checkout there is no header to derive names from, which leaves numeric entries usable.
                    try {
                        const qpiHeader = loadConfiguredQpiHeader();
                        contractIdl = extractIdl(rc.source, rc.name, {
                            slot: idx,
                            qpiHeader,
                            stateType: rc.stateType,
                            calleeSources: calleeSources(qpiHeader),
                        });
                        entries = mode === "fn" ? contractIdl.functions : contractIdl.procedures;
                    } catch {
                        contractIdl = localContractIdl;
                    }
                }
                entries ??= [];
                let entry = Number(entryName);
                let entryIdl: ContractEntry | undefined = entries.find((candidate) => candidate.inputType === entry);
                if (Number.isNaN(entry)) {
                    entryIdl = entries.find((candidate) => candidate.name.toLowerCase() === entryName.toLowerCase());
                    if (!entryIdl) {
                        // With an IDL in hand the name is simply wrong; only without one is the IDL to blame.
                        const reason = entries.length
                            ? `known: ${entries.map((candidate) => candidate.name).join(", ")}`
                            : "no local IDL and node has no source for this slot";
                        throw new Error(`no ${mode} named '${entryName}' on contract ${idx} (${reason})`);
                    }
                    entry = entryIdl.inputType;
                }
                // the node dispatches a notification with the oracle's reply; a transaction there would stand in for the oracle.
                if (mode === "proc" && entryIdl?.notification) {
                    throw new Error(`${entryIdl.name} is an oracle notification on contract ${idx}: the node calls it, a transaction cannot (answer the query with \`qinit oracle resolve\`)`);
                }
                // A number the node never registered: a fn read can only be a mistake, a proc is still a tx to send.
                const registered = mergeContracts(sets).all.find((candidate) => candidate.index === idx);
                const known = (mode === "fn" ? registered?.functions : registered?.procedures) ?? [];
                let unregistered: string | undefined;
                if (known.length && !known.some((candidate) => candidate.inputType === entry)) {
                    const message = `no ${mode} ${entry} on contract ${idx} (registered: ${known.map((candidate) => candidate.inputType).join(", ")})`;
                    if (mode === "fn") {
                        throw new Error(message);
                    }
                    addNote(`⚠ ${message} — sending the tx anyway`);
                    unregistered = message;
                }
                // --args JSON encodes through the IDL schema; otherwise use raw --in format.
                let input: Uint8Array;
                if (inputJson !== undefined) {
                    if (!entryIdl) {
                        throw new Error(
                            `--args needs the input schema for ${mode} ${idx}/${entry} (build/deploy locally, or the node must have the contract source)`,
                        );
                    }
                    try {
                        input = await encodeInputJson(entryIdl.input, parseInputJson(inputJson));
                    } catch (er: any) {
                        throw new Error("--args: " + String(er?.message ?? er));
                    }
                } else {
                    try {
                        // No --in/--args encodes as empty: the entry's format is a type string, not a value, so feeding it reported a phantom parse error.
                        input =
                            inputFormat !== undefined && entryIdl
                                ? await encodeInputFormatAs(entryIdl.input, inputFormat)
                                : await encodeInputFormat(inputFormat ?? "");
                    } catch (enc: any) {
                        let z = "";
                        try {
                            if (entryIdl && !(entryIdl.input.kind === AbiTypeKind.STRUCT && entryIdl.input.fields.length === 0)) {
                                z = zeroInputFormat(entryIdl.input);
                            }
                        } catch {}
                        const jsonHint = /^\s*[[{]/.test(inputFormat ?? "") ? '\n--in takes positional values such as "100sint64, 0id"; JSON input goes in --args' : "";
                        throw new Error(`bad input: ${enc?.message ?? enc}${z ? `\nall-zero sample: ${z}` : ""}${jsonHint}`);
                    }
                }
                if (entryIdl) {
                    try {
                        assertInputSize(entryIdl.input, input, `${mode} ${idx}/${entry}`);
                    } catch (size: any) {
                        throw new Error(`bad input: ${size?.message ?? size}`);
                    }
                } else {
                    // no schema: the size the node registered is the only one on record, and the engine zero-fills or cuts an input of another size.
                    const registeredSize = known.find((candidate) => candidate.inputType === entry)?.inputSize;
                    if (registeredSize !== undefined && registeredSize !== input.length) {
                        throw new Error(`bad input: encodes to ${input.length} bytes, the node registered ${mode} ${idx}/${entry} with ${registeredSize}`);
                    }
                }

                // note the latest seq BEFORE dispatch; only --trace switches capture on. Entry seq is 1-based on both backends, so 0 means everything from here.
                let sinceSeq = 0;
                // a procedure's output exists only in its frame, so a processed one is read back even without --trace.
                let readOutput = false;
                // Why the procedure was never submitted, worded for the trace note and remembered past dispatch so an empty trace can name the real reason.
                let skipped: string | undefined;
                const traceSrc = rc.source;
                // the trace is labelled by the name the dev addressed, so a project copy of QX never reads as the native one; the IDL still finds the struct in the source
                const traceName = rc.name;
                if (wantTrace || mode === "proc") {
                    try {
                        if (wantTrace) {
                            await rpc.setDebug(true);
                        }
                        // the limit keeps the newest frames, so one frame carries the newest seq.
                        sinceSeq = ((await rpc.debugTrace(0, 1)).entries ?? []).reduce((mx, en) => Math.max(mx, en.seq), 0);
                    } catch {}
                }

                // The slot's dyn-registry entry: its most recent dispatch trap (lastError) and its fee reserve.
                const registryEntry = async () => {
                    try {
                        return ((await rpc.dynRegistry()).contracts ?? []).find((x) => x.index === idx);
                    } catch {
                        return undefined;
                    }
                };
                const nodeErr = async (): Promise<string> => (await registryEntry())?.lastError ?? "";
                // Only a node that reports the reserve can say the contract is dormant; older ones report nothing.
                const feeReserve = async (): Promise<bigint | undefined> => {
                    const reported = (await registryEntry())?.feeReserve;
                    return reported === undefined ? undefined : BigInt(reported);
                };
                // the contract's identity + qu balance, so a call that should have moved money shows it landed.
                const contractInfo = async (): Promise<{ address: string; balance: string } | undefined> => {
                    try {
                        const address = await bytesToIdentity(contractAddress(idx));
                        return { address, balance: (await rpc.balance(address)).balance };
                    } catch {
                        return undefined;
                    }
                };
                // A slot index resolves but reads poorly as a label, so fall back to the built name the way the picker does.
                const contractName = rc.name === String(idx) ? (localContractIdl?.name ?? rc.name) : rc.name;
                const label = `${contractName}.${entryIdl?.name ?? (mode === "fn" ? "fn#" : "proc#") + entry}`;

                const entryLabelName = entryIdl?.name ?? String(entry);

                if (mode === "fn") {
                    if (outputFormat && entryIdl) {
                        const outSize = outputSizeOf(outputFormat);
                        if (outSize !== undefined && outSize !== entryIdl.outSize) {
                            throw new Error(
                                `--out ${outputFormat} reads ${outSize} bytes; ${label} returns ${formatAbiType(entryIdl.output)} (${entryIdl.outSize} bytes). ` +
                                    `A narrower --out used to return a prefix of the value as if it were the whole one.`,
                            );
                        }
                    }
                    const out = await callFunction(rpc, idx, entry, input, outputFormat ?? entryIdl?.output ?? "");
                    const empty = out == null || (typeof out === "object" && Object.keys(out).length === 0);
                    const ne = empty ? await nodeErr() : "";
                    // An explicit --out format overrides the IDL, and only the IDL type carries field names.
                    const rendered = !outputFormat && entryIdl ? abiValueText(out, entryIdl.output, { showAll, topLevel: true }) : valueText(out, showAll);
                    const outJson = !outputFormat && entryIdl ? decodedAbiToJson(out, entryIdl.output) : out;
                    const info = ne ? undefined : await contractInfo();
                    setFacts({ contract: rc.name, slot: idx, entry: entryLabelName, out: rendered, outJson, address: info?.address, balance: info?.balance });
                    setResult({
                        ok: ne ? false : true,
                        label,
                        rows: [["out", rendered]],
                        err: ne || undefined,
                    });
                } else {
                    const tickInfo = await rpc.tickInfo();
                    // TX_TICK_OFFSET is fixed, so --tick is the only way to aim two calls at one tick and test an ordering-dependent contract.
                    const explicitTick = commandArgs.get("tick");
                    let tick = tickInfo.tick + TX_TICK_OFFSET;
                    if (explicitTick !== undefined) {
                        const wanted = Number(explicitTick);
                        if (!Number.isInteger(wanted) || wanted <= 0) {
                            throw new Error(`--tick must be a positive integer (got ${JSON.stringify(explicitTick)})`);
                        }
                        if (wanted <= tickInfo.tick) {
                            throw new Error(`--tick ${wanted} has already passed (the node is at ${tickInfo.tick})`);
                        }
                        tick = wanted;
                    }
                    // a tick past the epoch's last is never reached, so the transaction is accepted and never
                    // executed. epochInfo is dev/testnet-only, so a node without it is left alone.
                    try {
                        const epoch = await rpc.epochInfo();
                        if (epoch.epochLastTick && tick > epoch.epochLastTick) {
                            throw new Error(
                                `tick ${tick} is past the last tick of epoch ${epoch.epoch} (${epoch.epochLastTick}) — it will never be reached, ` +
                                    `so the transaction would be accepted and never executed. Advance the epoch first (\`qinit epoch advance\`).`,
                            );
                        }
                    } catch (error: any) {
                        if (String(error?.message ?? "").includes("will never be reached")) {
                            throw error;
                        }
                        // no epoch-info endpoint on this node: nothing to check against.
                    }
                    const signer = await resolveFundedSigner(rpc, await resolveSeed(rpc, seed), {
                        explicit: Boolean(seed),
                    });
                    if (signer.switched) {
                        addNote(`⚠ seed unfunded here — signing as ${signer.identity}`);
                    }
                    // An unfunded signer's tx is accepted then dropped without running, so fail before submitting — the exit code is 1 on both, no resends.
                    const reserve = await feeReserve();
                    if (signer.unfunded) {
                        setConfirm(null);
                        skipped = "the signer has no balance";
                        setFacts({ contract: rc.name, slot: idx, entry: entryLabelName, tick });
                        setResult({
                            ok: false,
                            label,
                            detail: "not submitted — signer unfunded",
                            rows: [["tick", String(tick)]],
                            err: unfundedSignerMessage(signer.identity),
                        });
                    } else if (amount > 0n && signer.balance !== undefined && BigInt(signer.balance) < amount) {
                        // A transfer the balance cannot cover is accepted and dropped the same way, with the procedure never run.
                        skipped = "the signer's balance is below --amount";
                        setFacts({ contract: rc.name, slot: idx, entry: entryLabelName, tick });
                        setResult({
                            ok: false,
                            label,
                            detail: "not submitted — balance below --amount",
                            rows: [["tick", String(tick)]],
                            err: insufficientBalanceMessage(signer.identity, signer.balance, amount),
                        });
                    } else if (reserve !== undefined && reserve <= 0n) {
                        // The node takes the tx, refunds it and runs nothing, so it never leaves here.
                        skipped = "the contract is dormant";
                        setFacts({ contract: rc.name, slot: idx, entry: entryLabelName, tick });
                        setResult({
                            ok: false,
                            label,
                            detail: "not submitted — contract dormant",
                            rows: [["tick", String(tick)]],
                            err: dormantContractMessage(rc.name, idx, reserve),
                        });
                    } else {
                        const r = await invokeProcedure({
                            seed: signer.seed,
                            rpcBaseUrl: rpcBaseUrl,
                            contractIndex: idx,
                            procedureId: entry,
                            amount,
                            input,
                            tick,
                            // a resend re-signs for `now + TX_TICK_OFFSET`, abandoning the tick the caller named.
                            resends: explicitTick !== undefined ? 0 : undefined,
                            confirm: settle,
                            rpc,
                            onProgress: ({ tick: net, target }) => setConfirm((c) => ({ start: c?.start ?? net, net, target })),
                        });
                        setConfirm(null);
                        const txs = (r.txId ?? "") || "—"; // full txid — user pastes it into the explorer
                        const detail = !r.ok
                            ? `FAIL${r.code != null ? " code=" + r.code : ""}`
                            : !settle
                              ? "broadcast"
                              : r.confirmed && r.included
                                ? "processed"
                                : r.confirmed && !r.included
                                  ? "dropped — not included"
                                  : "broadcast · unconfirmed";
                        // a processed tx to a number the node never registered ran nothing, unless it carried qu: that moved and the contract was told.
                        // only the node's own list says so; a catalog entry for a contract core runs natively can be behind it.
                        const listedByNode = sets.user.some((contract) => contract.index === idx);
                        const ranNothing = unregistered !== undefined && detail === "processed" && amount === 0n && listedByNode;
                        const ok = !r.ok ? false : r.confirmed && !r.included ? false : !ranNothing;
                        // Only a processed tx has a settled balance; a pre-inclusion read would be the silent-wrong value.
                        const info = detail === "processed" ? await contractInfo() : undefined;
                        // a contract core runs natively leaves no frame to wait for.
                        readOutput = detail === "processed" && listedByNode && !ranNothing;
                        setFacts({
                            contract: rc.name,
                            slot: idx,
                            entry: entryLabelName,
                            tick,
                            tx: r.txId || undefined,
                            address: info?.address,
                            balance: info?.balance,
                        });
                        setResult({
                            ok,
                            label,
                            detail,
                            rows: [
                                ["tx", txs],
                                ["tick", String(tick)],
                            ],
                            err:
                                (await nodeErr()) ||
                                (!r.ok ? r.message : undefined) ||
                                (ranNothing ? `${unregistered}: the transaction was processed and ran nothing` : undefined) ||
                                (r.duplicateTxIds ? `⚠ executed ${r.duplicateTxIds.length + 1} times — the other copies: ${r.duplicateTxIds.join(", ")}` : undefined),
                        });
                        const after = detail === "processed" ? await feeReserve() : undefined;
                        if (after !== undefined && after <= 0n) {
                            // execution fees are charged per phase, so the exhausted reserve is never attributable to this one call.
                            addNote("⚠ fee reserve exhausted — the next procedure is skipped until the contract is refilled");
                        }
                    }
                }

                if (wantTrace || readOutput) {
                    let te: DebugEntry | undefined;
                    let polled: DebugEntry[] = [];
                    let tracing = false;
                    for (let i = 0; i < (wantTrace ? 12 : 3) && !te && !skipped; i++) {
                        const answer = await rpc.debugTrace(sinceSeq, TRACE_POLL_LIMIT);
                        tracing = answer.enabled === true;
                        polled = answer.entries ?? [];
                        te = polled.filter((x) => x.index === idx && x.seq > sinceSeq && x.kind === (mode === "fn" ? 0 : 1) && x.entry === entry).pop();
                        // tracing was switched off and nothing here switches it on: no frame is coming.
                        if (!te && !tracing && !wantTrace) break;
                        if (!te) await sleep(700);
                    }
                    const descendants = te ? traceDescendants(te, polled, sinceSeq) : [];
                    if (wantTrace && te?.children && traceChildren(te, polled, sinceSeq).length < te.children.length) {
                        addNote(`${te.children.length - traceChildren(te, polled, sinceSeq).length} callee frame(s) fell outside the polled trace window`);
                    }
                    // The header only matters for deriving an IDL from source and the build gave us one, so a core checkout must not fail a call that ran.
                    let traceHeader: string | undefined;
                    try {
                        traceHeader = traceSrc ? loadConfiguredQpiHeader() : undefined;
                    } catch {}

                    if (te) {
                        // Key not in the diff; read it back, refusing it if the version moved.
                        const readKey =
                            te.stateVersion === undefined
                                ? undefined
                                : async (off: number, size: number) => {
                                      const answer = await rpc.stateRead(te.index, off, size);
                                      if (answer.version !== te.stateVersion || answer.hex.length !== size * 2) {
                                          return undefined;
                                      }
                                      return hexToBytes(answer.hex);
                                  };
                        const view = await describeTrace(te, traceHeader ? traceSrc : undefined, traceName, traceHeader, contractIdl, calleeSources(traceHeader), readKey);
                        const callees = descendants.length
                            ? (
                                  await calleeFrames(
                                      rpc,
                                      descendants.map((descendant) => descendant.entry),
                                      addNote,
                                  )
                              ).map((callee, position) => ({ ...callee, depth: descendants[position]!.depth }))
                            : [];
                        for (const frame of [view, ...callees.map((callee) => callee.view)]) {
                            for (const warning of pastCapacityWarnings(frame.stateDiff)) {
                                addNote(warning);
                            }
                        }
                        if (wantTrace && callees.length) {
                            view.cheats = mergePrints([
                                { contract: contractName, cheats: view.cheats },
                                ...callees.map((callee) => ({ contract: callee.name, cheats: callee.view.cheats })),
                            ]);
                            if (view.cheats.some((cheat) => cheat.ord === undefined)) {
                                addNote("(this node sends no print order — callee prints follow the caller's)");
                            }
                        }
                        if (wantTrace) {
                            setTrace({
                                e: te,
                                name: traceName,
                                entry: entryLabel(mode === "fn" ? 0 : 1, entry, entryIdl?.name),
                                view,
                                callees,
                            });
                        } else if (te.outHex && !(entryIdl?.output.kind === AbiTypeKind.STRUCT && entryIdl.output.fields.length === 0)) {
                            // no --trace: only what the call returned, when it returns anything. Its state rows, logs and prints stay behind the flag.
                            setFacts((known) => known && { ...known, out: view.outDecoded, outJson: view.outJson ?? view.outDecoded });
                            setResult((shown) => shown && { ...shown, rows: [...(shown.rows ?? []), ["out", view.outDecoded]] });
                        }
                    } else if (wantTrace) {
                        addNote(skipped ? `(no trace: the procedure never ran, because ${skipped})` : missingTraceNote(tracing, polled.length));
                    }
                }

                // A halted node accepts a transaction and never runs it, so a broadcast that looks fine here is not. Reported last: the fault follows the call.
                const fault = await readFault(rpc);
                if (fault) {
                    const halted = await describeFault(rpc, fault);
                    setResult((r) => ({ ...(r ?? { label }), ok: false, err: halted }));
                }
                setDone(true);
            } catch (e: any) {
                setResult({ ok: false, label: "call", err: describeContractError(String(e?.message ?? e)) });
                setDone(true);
            }
        })();
    }, []);
    useEffect(() => {
        if (done) {
            if (output.json) process.stdout.write(JSON.stringify(callJsonResult(mode, contract, entryName, result, facts, trace, notes), bigintText) + "\n");
            if (result?.ok === false) process.exitCode = 1;
            exit();
        }
    }, [done]); // failure -> non-zero for scripts/CI

    if (output.json) return null;

    const rw = Math.max(2, ...(result?.rows ?? []).map(([k]) => k.length));
    const pct = confirm && confirm.target > confirm.start ? (confirm.net - confirm.start) / (confirm.target - confirm.start) : 1;
    return (
        <Box flexDirection="column">
            <Header cmd="call" />
            {result && (
                <Box flexDirection="column">
                    <Status ok={result.ok} label={result.label} detail={result.detail} pad={Math.max(14, result.label.length + 2)} />
                    {result.rows?.length ? (
                        <Box flexDirection="column" marginLeft={2}>
                            {result.rows.map(([k, v], i) => (
                                <Text key={i}>
                                    <Text color={theme.info}>{k.padEnd(rw)}</Text> {v}
                                </Text>
                            ))}
                        </Box>
                    ) : null}
                    {result.err ? (
                        <Box marginLeft={2}>
                            <Text color={theme.err}>{result.err}</Text>
                        </Box>
                    ) : null}
                </Box>
            )}
            {trace && (
                <Box marginTop={1}>
                    <TraceView e={trace.e} name={trace.name} entry={trace.entry} view={trace.view} showInternals={showInternals} internalsHint="--trace-full" />
                </Box>
            )}
            {trace?.callees.map((callee) => (
                // the callee's prints already sit in the caller's stream above, in run order; a callee's own callee sits one step further in.
                <Box key={callee.e.seq} marginLeft={2 + 2 * callee.depth}>
                    <TraceView
                        e={callee.e}
                        name={callee.name}
                        entry={callee.entry}
                        view={{ ...callee.view, cheats: [] }}
                        showInternals={showInternals}
                        internalsHint="--trace-full"
                    />
                </Box>
            ))}
            {notes.map((line, i) => (
                <Text key={i} dimColor>
                    {line}
                </Text>
            ))}
            {!done &&
                (confirm ? (
                    <Text>
                        <Bar pct={pct} />{" "}
                        <Text dimColor>
                            tick {confirm.net}→{confirm.target}
                        </Text>
                    </Text>
                ) : (
                    <Spinner label="calling" />
                ))}
            {cmdHint && result ? (
                <Box marginTop={1}>
                    <Text bold color={theme.accent}>
                        ≡ {cmdHint}
                    </Text>
                </Box>
            ) : null}
            <CallFooter address={facts?.address} balance={facts?.balance} tx={facts?.tx} />
        </Box>
    );
}

// the contract's own facts sit apart from the call's result, which is about the entry that ran
export function CallFooter({ address, balance, tx }: { address?: string; balance?: string; tx?: string }) {
    return (
        <Box flexDirection="column">
            {address ? (
                <Box flexDirection="column">
                    <SectionHeader title="contract" width={Math.min(termCols(), 60)} />
                    <Box marginLeft={2}>
                        <KV
                            full
                            rows={[
                                ["SC balance", balance ?? "—"],
                                ["SC address", address],
                            ]}
                        />
                    </Box>
                </Box>
            ) : null}
            {tx ? (
                <Box marginTop={1}>
                    <TxHint txId={tx} />
                </Box>
            ) : null}
        </Box>
    );
}
