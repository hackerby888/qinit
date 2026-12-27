import { QINIT_IDL_VERSION, parseContractIdlFile, type ContractIdlArtifact, type ContractIdlFile } from "@qinit/proto/contract-idl";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const DEFAULT_IDL_PATH = "qinit.idl.json";

export function emptyContractIdlFile(): ContractIdlFile {
    return {
        version: QINIT_IDL_VERSION,
        contracts: {},
    };
}

export function loadContractIdlFile(path = DEFAULT_IDL_PATH): ContractIdlFile {
    if (!existsSync(path)) {
        return emptyContractIdlFile();
    }

    let value: unknown;
    try {
        value = JSON.parse(readFileSync(path, "utf8"));
    } catch (error: any) {
        throw new Error(`${path}: ${String(error?.message ?? error)}`);
    }

    // A file from an older Qinit is a stale cache, not an error: drop it so readers fall back to the source and the next deploy rewrites it.
    if (!value || typeof value !== "object" || (value as { version?: unknown }).version !== QINIT_IDL_VERSION) {
        return emptyContractIdlFile();
    }

    try {
        return parseContractIdlFile(value);
    } catch (error: any) {
        throw new Error(`${path}: ${String(error?.message ?? error)}. Regenerate it with Qinit.`);
    }
}

export function contractIdlForSlot(file: ContractIdlFile, slot: number, codeHash?: string): ContractIdlArtifact | undefined {
    const contract = file.contracts[String(slot)];
    if (contract?.codeHash && codeHash && contract.codeHash.toLowerCase() !== codeHash.toLowerCase()) {
        return undefined;
    }
    return contract;
}

export function saveContractIdl(slot: number, contract: ContractIdlArtifact, path = DEFAULT_IDL_PATH): ContractIdlFile {
    const file = loadContractIdlFile(path);

    // a contract has one slot per project: an older one is from another chain, and `gen` could not tell the two apart.
    for (const [recordedSlot, recorded] of Object.entries(file.contracts)) {
        if (recorded.name === contract.name) {
            delete file.contracts[recordedSlot];
        }
    }

    file.contracts[String(slot)] = contract;
    const parsed = parseContractIdlFile(file);
    writeFileSync(path, JSON.stringify(parsed, null, 2) + "\n");
    return parsed;
}
