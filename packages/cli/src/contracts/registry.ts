import { LiteRpc, debug, type DynamicContractRegistryEntry } from "@qinit/core";
import { scanCallees, systemContracts, type CalleeSource, type SystemContract } from "@qinit/build";
import { declaredStateType } from "@qinit/compiler/analyzer";
import { MAX_NUMBER_OF_CONTRACTS } from "@qinit/proto";
import type { ContractEntry, ContractIdl } from "@qinit/proto/contract-idl";
import { resolveCoreDir } from "../config";

export type ContractSets = {
    user: DynamicContractRegistryEntry[];
    system: SystemContract[];
    /** Set when the node did not answer, so an empty `user` means "unknown", not "none deployed". */
    nodeError?: string;
    /** Which runtime answered; absent when the node is down or too old to say. */
    backend?: "simulator" | "core";
};

export function parseContractSlot(value: unknown): number {
    const slot = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
    if (!Number.isInteger(slot) || slot < 1 || slot >= MAX_NUMBER_OF_CONTRACTS) {
        throw new Error(`contract slot must be an integer from 1 to ${MAX_NUMBER_OF_CONTRACTS - 1}`);
    }
    return slot;
}

export function loadSystem(): SystemContract[] {
    let core: string;

    try {
        core = resolveCoreDir();
    } catch {
        return [];
    }

    try {
        return systemContracts(core);
    } catch (error) {
        debug("loadSystem: system catalog parse failed", error);
        return [];
    }
}

export async function loadContracts(rpc: LiteRpc): Promise<ContractSets> {
    let user: DynamicContractRegistryEntry[] = [];
    let nodeError: string | undefined;
    let backend: ContractSets["backend"];

    try {
        // a node too old for the whoami route reads as core: its system contracts are native either way.
        const [registry, identity] = await Promise.all([rpc.dynRegistry(), rpc.whoami().catch(() => undefined)]);
        user = (registry.contracts ?? []).filter((contract) => contract.armed);
        backend = identity?.backend;
    } catch (error) {
        // System contracts remain available while the node is down.
        nodeError = String((error as Error)?.message ?? error);
    }

    return { user, system: loadSystem(), ...(backend ? { backend } : {}), ...(nodeError ? { nodeError } : {}) };
}

// the simulator lists every system contract it runs in its dyn registry, so one found only in the catalog is not running there; core embeds them all.
export function systemLoaded(sets: ContractSets): boolean {
    return sets.backend !== "simulator";
}

// the user contracts on this node that declare a system contract's struct: a developer's copies, which the system name never reaches
export function projectCopiesOf(sets: ContractSets, stateType: string): string[] {
    return sets.user.filter((entry) => entry.armed && entry.source && declaredStateType(entry.source) === stateType).map((entry) => entry.name || String(entry.index));
}

export function notLoadedMessage(name: string, copies: readonly string[] = []): string {
    const hint = copies.length ? ` · this node runs ${copies.join(", ")}, project copies of ${name}` : "";
    return `${name} is not running on this simulator — qinit system add ${name}${hint}`;
}

// A registry the node never answered is not an empty registry, and reporting no contract would send the developer off to redeploy something still there.
export function missingContractMessage(sets: ContractSets, target?: string): string {
    if (sets.nodeError) {
        return `the node did not answer, so its contracts are unknown — is it running or busy? (\`qinit node status\`)  [${sets.nodeError}]`;
    }

    // QUOTTERY is a struct name, not a contract name: the developer wants QTRY.
    const byStruct =
        target &&
        sets.system.find(
            (contract) => contract.stateType.toLowerCase() === target.trim().toLowerCase() && contract.name.toLowerCase() !== target.trim().toLowerCase(),
        );
    if (byStruct) {
        return `${byStruct.stateType} is ${byStruct.name}'s state struct — use ${byStruct.name}`;
    }

    return target
        ? `no contract '${target}' (deployed or system — \`qinit system add <name>\` loads a system contract on the simulator)`
        : "no contracts — deploy one, or `qinit system add <name>` to load a system contract on the simulator";
}

// a catalog entry knows its struct name; one from a node has to be read out of its source.
export type RegistryContract = DynamicContractRegistryEntry & { stateType?: string };

export function systemAsDyn(contract: SystemContract): RegistryContract {
    const entries = (items: ContractEntry[]) =>
        items.map((entry) => ({
            inputType: entry.inputType,
            inputSize: entry.inSize,
            outputSize: entry.outSize,
        }));

    return {
        index: contract.index,
        name: contract.name,
        armed: true,
        constructed: true,
        version: 0,
        codeHash: "",
        // getters, so merging the catalog into a node's list builds no idl until an entry's are read.
        get functions() {
            return entries(contract.idl.functions);
        },
        get procedures() {
            return entries(contract.idl.procedures);
        },
        source: contract.source,
        stateType: contract.stateType,
    };
}

// A deployed system contract sits in both the node's dyn registry and the catalog under one slot, so merge on index and take source from the catalog.
export function mergeContracts(sets: ContractSets): {
    all: RegistryContract[];
    userCount: number;
} {
    const catalog = new Map(sets.system.map((contract) => [contract.index, contract]));
    const user = sets.user.map((contract) => (contract.source ? contract : { ...contract, source: catalog.get(contract.index)?.source }));
    const deployed = new Set(user.map((contract) => contract.index));
    const system = sets.system.filter((contract) => !deployed.has(contract.index)).map(systemAsDyn);

    return { all: [...user, ...system], userCount: user.length };
}

// The other contracts a source names, and the ones those name, as analyzer callee sources: a state field may use a sibling's type, and only an IDL built with it decodes correctly.
// The analyzer parses every source it is handed, so only the named ones go in; `scanCallees` is the rule the build picks callee headers by.
export function siblingCalleeSources(contracts: readonly RegistryContract[], index: number, qpiHeader?: string): CalleeSource[] {
    const target = contracts.find((contract) => contract.index === index);
    const others: CalleeSource[] = [];
    const byName = new Map<string, CalleeSource>();

    for (const contract of contracts) {
        if (contract.index === index || !contract.source) {
            continue;
        }
        // the analyzer keys a callee by its struct, which a deploy name need not match
        const callee = { name: (contract.stateType ?? declaredStateType(contract.source) ?? contract.name) || String(contract.index), source: contract.source, slot: contract.index };
        others.push(callee);
        byName.set(callee.name, callee);
        if (contract.name && !byName.has(contract.name)) {
            byName.set(contract.name, callee);
        }
    }
    if (!target?.source || others.length === 0) {
        return [];
    }

    const named = new Set<CalleeSource>();
    const visit = (source: string, self?: string): void => {
        for (const name of scanCallees(source, { contractName: self, qpiHeader }, byName.keys())) {
            const callee = byName.get(name);
            if (callee && !named.has(callee)) {
                named.add(callee);
                visit(callee.source, callee.name);
            }
        }
    };
    try {
        visit(target.source);
    } catch (error) {
        // a source that cannot be scanned cannot be narrowed: every other contract goes in, as before the narrowing.
        debug("siblingCalleeSources: source did not scan", error);
        return others;
    }

    return others.filter((callee) => named.has(callee));
}

export type ResolvedContract = {
    index: number;
    name: string;
    kind: "user" | "system";
    source?: string;
    // a system contract already carries both, so `call` need not re-derive an IDL from source.
    idl?: ContractIdl;
    stateType?: string;
    codeHash?: string;
    // a system contract the node runs; false only on a simulator that never added it.
    loaded?: boolean;
};

export function resolveContract(target: string, sets: ContractSets): ResolvedContract | null {
    const normalized = target.trim().toLowerCase();
    const index = Number(target);
    const userContract = sets.user.find((contract) => contract.index === index || (contract.name || "").toLowerCase() === normalized);

    if (userContract) {
        const catalogEntry = sets.system.find((contract) => contract.index === userContract.index);
        // only the contract's own source names its struct; the catalog's is a fallback for a slot that shares an index
        const stateType = userContract.source ? declaredStateType(userContract.source) : undefined;
        return {
            index: userContract.index,
            name: userContract.name || String(userContract.index),
            kind: "user",
            source: userContract.source || catalogEntry?.source,
            ...(stateType ? { stateType } : {}),
            ...(userContract.codeHash ? { codeHash: userContract.codeHash } : {}),
        };
    }

    const systemContract = sets.system.find((contract) => contract.index === index || contract.name.toLowerCase() === normalized);
    if (systemContract) {
        return {
            index: systemContract.index,
            name: systemContract.name,
            kind: "system",
            source: systemContract.source,
            idl: systemContract.idl,
            stateType: systemContract.stateType,
            loaded: systemLoaded(sets),
        };
    }

    return null;
}
