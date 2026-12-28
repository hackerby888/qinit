import { LiteRpc, debug } from "@qinit/core";
import { decodeAbi, jsonToInputFormat } from "@qinit/proto";
import { AbiTypeKind, type ContractEntry, type ContractIdl, type ContractIdlFile } from "@qinit/proto/contract-idl";
import { extractIdl } from "@qinit/build";
import { loadConfiguredQpiHeader } from "../config";
import { contractIdlForSlot, loadContractIdlFile } from "./idl-file";
import { loadContracts, mergeContracts, siblingCalleeSources, type ContractSets } from "./registry";
import { abiValueText } from "../trace/state-format";

// all a reader needs of the table is one slot's idl; a Map fits, so an empty start or a test passes one.
export interface ContractIdls {
    get(slot: number): ContractIdl | undefined;
}

// Every contract slot the node knows, mapped to its IDL, so a caller holding only an inputType can name and decode it.
export async function loadContractIdls(rpc: LiteRpc): Promise<ContractIdls> {
    const sets = await loadContracts(rpc);
    if (sets.nodeError) {
        debug("loadContractIdls: node registry unavailable, deployed slots will decode by number", sets.nodeError);
    }

    let idlFile: ContractIdlFile | undefined;
    try {
        idlFile = loadContractIdlFile();
    } catch (error) {
        debug("loadContractIdls: local IDL file unusable", error);
    }

    let qpiHeader: string | undefined;
    try {
        qpiHeader = loadConfiguredQpiHeader();
    } catch (error) {
        debug("loadContractIdls: no core checkout for the qpi header", error);
    }

    return lazyContractIdls(sets, idlFile, qpiHeader);
}

// Building an idl parses a header, up to 0.4 s for a system contract, so a slot's is built when first asked for and kept. A slot that will not parse answers undefined.
export function lazyContractIdls(sets: ContractSets, idlFile?: ContractIdlFile, qpiHeader?: string): ContractIdls {
    const catalog = new Map(sets.system.map((contract) => [contract.index, contract]));
    const deployed = mergeContracts(sets).all;
    const built = new Map<number, ContractIdl | undefined>();

    const build = (slot: number): ContractIdl | undefined => {
        const contract = deployed.find((candidate) => candidate.index === slot);
        if (!contract) {
            return undefined;
        }

        const local = idlFile && contractIdlForSlot(idlFile, contract.index, contract.codeHash);
        if (local) {
            return local;
        }

        try {
            // The catalog builds a built-in's idl itself; reuse that whenever the deployed source is the same one.
            const builtin = catalog.get(contract.index);
            if (builtin && builtin.source === contract.source) {
                return builtin.idl;
            }
            if (!contract.source) {
                return undefined;
            }
            return extractIdl(contract.source, contract.name, {
                slot: contract.index,
                qpiHeader,
                calleeSources: siblingCalleeSources(deployed, contract.index, qpiHeader),
            });
        } catch (error) {
            debug(`loadContractIdls: slot ${contract.index} did not parse`, error);
            return undefined;
        }
    };

    return {
        get(slot) {
            if (!built.has(slot)) {
                built.set(slot, build(slot));
            }
            return built.get(slot);
        },
    };
}

// The entry a transaction's inputType names. Procedures only — a transaction cannot invoke a function.
export function entryFor(slot: number | null | undefined, inputType: number, idls: ContractIdls): ContractEntry | undefined {
    if (slot == null) {
        return undefined;
    }
    return idls.get(slot)?.procedures.find((entry) => entry.inputType === inputType);
}

export interface DecodedInput {
    fields: [name: string, value: string][];
    inputFormat?: string;
}

// Decode a call's input against its entry, padded or truncated to the registered size as the engine's dispatch frame does, so a short input decodes as it ran.
export async function decodeTxInput(entry: ContractEntry, bytes: Uint8Array): Promise<DecodedInput> {
    const type = entry.input;
    if (type.kind !== AbiTypeKind.STRUCT || type.fields.length === 0) {
        return { fields: [] };
    }

    const padded = new Uint8Array(type.size);
    padded.set(bytes.subarray(0, Math.min(bytes.length, type.size)));

    const decoded = await decodeAbi(padded, type);
    const values = type.fields.length === 1 ? [decoded] : decoded;
    const fields = type.fields.map((field, index): [string, string] => [field.name, abiValueText(values[index], field.type)]);

    // The value grammar is a bonus on top of the named fields — linked_list and overlapping inputs have no representation in it and must not cost those fields.
    try {
        return { fields, inputFormat: jsonToInputFormat(type, values) };
    } catch (error) {
        debug("decodeTxInput: no value format for this input", error);
        return { fields };
    }
}
