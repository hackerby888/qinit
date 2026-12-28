import { CheatMode } from "@qinit/compiler";
import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { resolveContracts, systemContractClosure, type CalleeInput, type ContractIdl } from "@qinit/build";
import { LiteRpc, k12Hex, type DynamicContractRegistryEntry, type NodeBackendIdentity } from "@qinit/core";
import type { CompilerBackend } from "../config";
import { stageContractState } from "../contracts/state-stage";
import { systemWasm, writeSystemSource } from "../contracts/system-wasm";
import { addSystemSelection } from "../contracts/system-selection";
import { compileContracts, type BuiltContract, type SlottedContract } from "./project-build";
import { abiAdviceText, checkHeadersAbi, nodeAbiAdvice } from "./abi-advice";
import { assignSlots } from "@qinit/build/contracts/project-slots";
import { deployContract, type DeployResult } from "./deploy";
import type { ContractStatus, DeploymentEvent } from "./deploy/steps";
import { DEFAULT_IDL_PATH, loadContractIdlFile, saveContractIdl } from "../contracts/idl-file";
import { foreignSlotRejection } from "./deploy/slot-owner";

export interface ProjectDeploymentRecord {
    name: string;
    slot: number;
    kind: "system" | "custom" | "main";
    action: "skipped" | "deployed" | "updated";
    hash: string;
    // where the system contract's header was copied in the project, relative to its root
    source?: string;
    // The build's IDL for a project contract, so a test SDK can carry a client for every deployed callee.
    idl?: ContractIdl;
}

export interface ProjectDeployResult extends DeployResult {
    backend?: NodeBackendIdentity["backend"];
    deployments: ProjectDeploymentRecord[];
    failedContract?: string;
    remainingContracts?: string[];
}

function normalizedHash(value: string | undefined): string {
    return (value ?? "").toLowerCase();
}

function deployedAt(contracts: readonly DynamicContractRegistryEntry[], slot: number): DynamicContractRegistryEntry | undefined {
    return contracts.find((contract) => contract.index === slot && contract.armed);
}

function contractEvent(emit: (event: DeploymentEvent) => void, contract: ContractStatus): void {
    const source = contract.source ? ` · ${contract.source}` : "";
    emit({ note: `${contract.kind} ${contract.name} @ ${contract.slot}: ${contract.status}${source}`, contract });
}

async function saveBuiltMetadata(rpc: LiteRpc, built: BuiltContract, idlPath: string, recordIdl: boolean): Promise<void> {
    await rpc.putContractSource(built.contract.slot, built.contract.source);
    if (!built.result.idl || !recordIdl) {
        return;
    }

    saveContractIdl(
        built.contract.slot,
        {
            ...built.result.idl,
            slot: built.contract.slot,
            codeHash: built.hash,
        },
        idlPath,
    );
}

export async function deployProjectContracts(
    options: {
        projectRoot: string;
        contractPath: string;
        name: string;
        // the struct the header declares when it differs from the deploy name
        stateType?: string;
        core: string;
        rpcBaseUrl: string;
        seed?: string;
        explicitCallees?: Readonly<Record<string, CalleeInput>>;
        slotOverride?: number;
        outDir?: string;
        skipVerify?: boolean;
        buildRules?: boolean;
        allowStateCarryover?: boolean;
        // contract name -> raw state file it starts from; a named contract is redeployed even when its code is unchanged
        initialStates?: Readonly<Record<string, string>>;
        // false for a chain that ends with this run: its slots stay out of qinit.idl.json
        recordIdl?: boolean;
        compiler: CompilerBackend;
        // Deploying is not submitting to Core, so cheatcodes stay on unless the caller says otherwise.
        cheats?: CheatMode;
        rpc?: LiteRpc;
    },
    emit: (event: DeploymentEvent) => void,
): Promise<ProjectDeployResult> {
    const rpc = options.rpc ?? new LiteRpc(options.rpcBaseUrl);
    const identity = await rpc.whoami();
    if (identity.backend !== "core" && identity.backend !== "simulator") {
        throw new Error(`unsupported runtime '${String(identity.backend)}'`);
    }

    const registry = await rpc.dynRegistry();
    emit({ step: "slot", state: "active", detail: "planning project slots…" });
    const graph = resolveContracts({
        projectRoot: options.projectRoot,
        corePath: options.core,
        contractPath: options.contractPath,
        contractName: options.name,
        stateType: options.stateType,
        slot: options.slotOverride,
        explicitCallees: options.explicitCallees,
    });
    const plan = assignSlots(graph, registry, registry);
    const main = plan.at(-1);
    if (!main || main.kind !== "custom" || main.name !== options.name) {
        throw new Error(`project dependency graph did not end with Main '${options.name}'`);
    }
    // a slot matched by name alone must be one this project deployed; an explicitly requested slot is the dev's say-so
    const requestedSlots = new Set(graph.filter((node) => node.kind === "custom" && node.slot !== undefined).map((node) => node.stateType));
    const reusedByName = plan.filter((contract) => contract.kind === "custom" && contract.alreadyDeployed && !requestedSlots.has(contract.stateType));
    const idlFile = loadContractIdlFile(resolve(options.projectRoot, DEFAULT_IDL_PATH));
    // a callee waits for its build: the same code is the same contract, whoever deployed it.
    const foreign = foreignSlotRejection(
        reusedByName.filter((contract) => contract.stateType === main.stateType),
        idlFile,
        DEFAULT_IDL_PATH,
    );
    if (foreign) {
        emit({ step: "slot", state: "fail", detail: "slot belongs to another project" });
        return { ok: false, backend: identity.backend, deployments: [], error: foreign };
    }
    emit({
        step: "slot",
        state: "ok",
        detail: `${plan.filter((contract) => contract.kind === "custom").length} custom · Main slot ${main.slot}`,
    });
    const report = (contract: SlottedContract, status: string, tone: ContractStatus["tone"], source?: string) =>
        contractEvent(emit, {
            name: contract.name,
            slot: contract.slot,
            kind: contract.kind === "system" ? "system" : contract.stateType === main.stateType ? "main" : "callee",
            status,
            tone,
            source: source ?? (contract.kind === "system" ? undefined : relative(resolve(options.projectRoot), contract.sourcePath).replaceAll("\\", "/")),
        });

    const initialStates = options.initialStates ?? {};
    const strayStateName = Object.keys(initialStates).find((name) => !plan.some((contract) => contract.name === name));
    if (strayStateName !== undefined) {
        throw new Error(`--state names '${strayStateName}', which is not part of this deployment (${plan.map((contract) => contract.name).join(", ")})`);
    }

    // an artifact built against another ABI links on no node this CLI can deploy to, so it is refused before the compile.
    const abiMismatch = await checkHeadersAbi(options.core);
    if (abiMismatch) {
        throw new Error(abiAdviceText(abiMismatch));
    }
    // a node started by another version would refuse only after the upload, and a simulator with a link error that names no ABI.
    const nodeAbi = nodeAbiAdvice(identity);
    if (nodeAbi?.blocking) {
        throw new Error(nodeAbi.text);
    }
    if (nodeAbi) {
        emit({ topic: "node", note: `⚠ ${nodeAbi.text}` });
    }
    // such a simulator fails the way a version mismatch does, so the advice goes into the error as well as above it.
    const withNodeAdvice = (error: string | undefined) => (nodeAbi && error ? `${error} — ${nodeAbi.text}` : error);

    emit({ step: "build", state: "active", detail: "compiling project graph…" });
    const projectBuild = await compileContracts({
        plan,
        core: options.core,
        compiler: options.compiler,
        outDir: resolve(options.outDir ?? "dist/contracts"),
        skipVerify: options.skipVerify,
        buildRules: options.buildRules,
        cheats: options.cheats,
        onContract: (contract) => report(contract, "building", "active"),
    });
    for (const built of projectBuild.contracts) {
        report(built.contract, "built", "quiet");
    }
    if (!projectBuild.ok) {
        const error = projectBuild.result?.stderr ?? "compile failed";
        if (projectBuild.failed) {
            report(projectBuild.failed, "build failed", "fail");
        }
        emit({
            step: "build",
            state: "fail",
            detail: `${projectBuild.failed?.name ?? "contract"}: compile failed`,
        });
        emit({ note: error.split("\n").slice(0, 14).join("\n") });
        return {
            ok: false,
            backend: identity.backend,
            deployments: [],
            failedContract: projectBuild.failed?.name,
            remainingContracts: plan.filter((contract) => contract.kind === "custom").map((contract) => contract.name),
            error,
        };
    }

    interface BuiltSystem {
        contract: SlottedContract;
        wasm: Uint8Array;
        hash: string;
    }
    const systems: BuiltSystem[] = [];
    if (identity.backend === "simulator") {
        // a project copy of a core contract takes that struct's place in the graph, but core's own callers are compiled
        // against the canonical slot, so every native dependency of a system contract is deployed as well.
        const systemRows = new Map<number, SlottedContract>();
        for (const contract of plan) {
            if (contract.kind !== "system") {
                continue;
            }
            for (const dependency of systemContractClosure(options.core, contract.name)) {
                const sourcePath = join(options.core, "src", "contracts", dependency.file);
                systemRows.set(dependency.index, plan.find((node) => node.kind === "system" && node.slot === dependency.index) ?? {
                    kind: "system",
                    name: dependency.name,
                    stateType: dependency.stateType,
                    sourcePath,
                    source: readFileSync(sourcePath, "utf8"),
                    slot: dependency.index,
                    alreadyDeployed: false,
                    callees: [],
                });
            }
        }
        for (const contract of [...systemRows.values()].sort((left, right) => left.slot - right.slot)) {
            report(contract, `building (${options.compiler})`, "active");
            const built = await systemWasm(contract.name, options.core, options.compiler);
            report(contract, "built", "quiet");
            systems.push({
                contract,
                wasm: built.wasm,
                hash: await k12Hex(built.wasm),
            });
        }
    }

    const registryContracts = registry.contracts ?? [];
    for (const system of systems) {
        const occupant = deployedAt(registryContracts, system.contract.slot);
        if (occupant && occupant.name !== system.contract.name) {
            report(system.contract, `slot occupied by ${occupant.name}`, "fail");
            return {
                ok: false,
                backend: identity.backend,
                deployments: [],
                failedContract: system.contract.name,
                remainingContracts: [
                    ...systems.map((candidate) => candidate.contract.name),
                    ...projectBuild.contracts.map((candidate) => candidate.contract.name),
                ],
                error: `system slot ${system.contract.slot} is occupied by '${occupant.name}', ` + `expected '${system.contract.name}'`,
            };
        }
    }
    emit({
        step: "build",
        state: "ok",
        detail: `${projectBuild.contracts.length} custom` + (systems.length ? ` · ${systems.length} system` : ""),
    });

    const foreignCallee = foreignSlotRejection(
        projectBuild.contracts
            .filter((built) => built.contract.stateType !== main.stateType && reusedByName.some((contract) => contract.stateType === built.contract.stateType))
            .filter((built) => normalizedHash(deployedAt(registryContracts, built.contract.slot)?.codeHash) !== normalizedHash(built.hash))
            .map((built) => ({
                name: built.contract.name,
                slot: built.contract.slot,
                calleeSource: relative(resolve(options.projectRoot), built.contract.sourcePath).replaceAll("\\", "/"),
            })),
        idlFile,
        DEFAULT_IDL_PATH,
    );
    if (foreignCallee) {
        emit({ step: "slot", state: "fail", detail: "callee slot belongs to another project" });
        return {
            ok: false,
            backend: identity.backend,
            deployments: [],
            remainingContracts: projectBuild.contracts.map((candidate) => candidate.contract.name),
            error: foreignCallee,
        };
    }

    const deployments: ProjectDeploymentRecord[] = [];

    // a core node embeds its system contracts, so there is no deploy to take the state: the node applies it at its next tick
    if (identity.backend === "core") {
        for (const contract of plan) {
            if (contract.kind !== "system") {
                continue;
            }
            const sourceCopy = writeSystemSource(options.projectRoot, contract.sourcePath);
            report(contract, "embedded by the core node", "quiet", sourceCopy);
            const systemStatePath = initialStates[contract.name];
            if (!systemStatePath) {
                continue;
            }

            await stageContractState(rpc, contract.slot, systemStatePath);
            report(contract, "state staged, applies at the next tick", "ok", sourceCopy);
        }
    }
    for (const [systemIndex, system] of systems.entries()) {
        let occupant = deployedAt(registryContracts, system.contract.slot);
        if (normalizedHash(occupant?.codeHash) === normalizedHash(system.hash)) {
            try {
                occupant = deployedAt((await rpc.dynRegistry()).contracts ?? [], system.contract.slot);
            } catch {
                occupant = undefined;
            }
        }
        const systemStatePath = initialStates[system.contract.name];
        const sourceCopy = writeSystemSource(options.projectRoot, system.contract.sourcePath);
        if (!systemStatePath && normalizedHash(occupant?.codeHash) === normalizedHash(system.hash)) {
            deployments.push({
                name: system.contract.name,
                slot: system.contract.slot,
                kind: "system",
                action: "skipped",
                hash: system.hash,
                source: sourceCopy,
            });
            report(system.contract, "unchanged", "quiet", sourceCopy);
            continue;
        }

        report(system.contract, "deploying", "active", sourceCopy);
        let deployed;
        try {
            if (systemStatePath) {
                await stageContractState(rpc, system.contract.slot, systemStatePath);
            }
            deployed = await rpc.directDeploy(system.contract.slot, system.wasm, system.contract.name, "system");
        } catch (error: any) {
            report(system.contract, "deploy failed", "fail", sourceCopy);
            return {
                ok: false,
                backend: identity.backend,
                deployments,
                failedContract: system.contract.name,
                remainingContracts: [
                    ...systems.slice(systemIndex + 1).map((candidate) => candidate.contract.name),
                    ...projectBuild.contracts.map((candidate) => candidate.contract.name),
                ],
                error: String(error?.message ?? error),
            };
        }
        if (!deployed) {
            report(system.contract, "deploy failed", "fail", sourceCopy);
            return {
                ok: false,
                backend: identity.backend,
                deployments,
                failedContract: system.contract.name,
                remainingContracts: [
                    ...systems.slice(systemIndex + 1).map((candidate) => candidate.contract.name),
                    ...projectBuild.contracts.map((candidate) => candidate.contract.name),
                ],
                error: "simulator does not expose system deployment; upgrade the Qinit simulator",
            };
        }
        deployments.push({
            name: system.contract.name,
            slot: system.contract.slot,
            kind: "system",
            action: occupant ? "updated" : "deployed",
            hash: system.hash,
            source: sourceCopy,
        });
        report(system.contract, occupant ? "updated" : "deployed", "ok", sourceCopy);
    }
    // the node now runs these; a restart seeds qinit.json's selection, so the two must agree. a bare directory gets no qinit.json invented for it.
    if (systems.length) {
        const names = systems.map((system) => system.contract.name);
        const saved = addSystemSelection(names, resolve(options.projectRoot, "qinit.json"));
        emit({ topic: "qinit.json", note: saved ? `system += ${names.join(", ")}` : `system selection not saved: none in ${options.projectRoot}` });
    }

    const builtMain = projectBuild.contracts.at(-1);
    if (!builtMain || builtMain.contract.stateType !== main.stateType) {
        throw new Error(`project build did not produce Main '${options.name}'`);
    }

    let mainResult: DeployResult | undefined;
    for (const [builtIndex, built] of projectBuild.contracts.entries()) {
        const isMain = built.contract.stateType === main.stateType;
        const initialStatePath = initialStates[built.contract.name];
        const skippable = !isMain && !initialStatePath;
        let occupant = deployedAt(registryContracts, built.contract.slot);
        if (skippable && occupant?.name === built.contract.name && normalizedHash(occupant.codeHash) === normalizedHash(built.hash)) {
            try {
                occupant = deployedAt((await rpc.dynRegistry()).contracts ?? [], built.contract.slot);
            } catch {
                occupant = undefined;
            }
        }
        if (skippable && occupant?.name === built.contract.name && normalizedHash(occupant.codeHash) === normalizedHash(built.hash)) {
            try {
                await saveBuiltMetadata(rpc, built, resolve(options.projectRoot, DEFAULT_IDL_PATH), options.recordIdl !== false);
            } catch (error: any) {
                emit({ topic: "metadata", note: `${built.contract.name}: ${String(error?.message ?? error)}` });
            }
            deployments.push({
                name: built.contract.name,
                slot: built.contract.slot,
                kind: "custom",
                action: "skipped",
                hash: built.hash,
                idl: built.result.idl,
            });
            report(built.contract, "unchanged", "quiet");
            continue;
        }

        report(built.contract, "deploying", "active");
        let result: DeployResult;
        try {
            result = await deployBuiltContract(built, options, identity.backend, rpc, isMain ? emit : () => {}, initialStatePath);
        } catch (error: any) {
            report(built.contract, "deploy failed", "fail");
            return {
                ok: false,
                backend: identity.backend,
                deployments,
                failedContract: built.contract.name,
                remainingContracts: projectBuild.contracts.slice(builtIndex + 1).map((candidate) => candidate.contract.name),
                error: withNodeAdvice(String(error?.message ?? error)),
            };
        }
        if (!result.ok) {
            report(built.contract, "deploy failed", "fail");
            return {
                ...result,
                error: withNodeAdvice(result.error),
                backend: identity.backend,
                deployments,
                failedContract: built.contract.name,
                remainingContracts: projectBuild.contracts.slice(builtIndex + 1).map((candidate) => candidate.contract.name),
            };
        }
        if (isMain) {
            mainResult = result;
        }

        report(built.contract, occupant ? "updated" : "deployed", "ok");
        deployments.push({
            name: built.contract.name,
            slot: built.contract.slot,
            kind: isMain ? "main" : "custom",
            action: occupant ? "updated" : "deployed",
            hash: built.hash,
            idl: built.result.idl,
        });
    }

    if (!mainResult) {
        throw new Error(`project deployment did not run Main '${options.name}'`);
    }

    return {
        ...mainResult,
        backend: identity.backend,
        deployments,
    };
}

async function deployBuiltContract(
    built: BuiltContract,
    options: {
        projectRoot: string;
        core: string;
        rpcBaseUrl: string;
        seed?: string;
        outDir?: string;
        skipVerify?: boolean;
        buildRules?: boolean;
        allowStateCarryover?: boolean;
        recordIdl?: boolean;
        compiler: CompilerBackend;
    },
    backend: NodeBackendIdentity["backend"],
    rpc: LiteRpc,
    emit: (event: DeploymentEvent) => void,
    initialStatePath?: string,
): Promise<DeployResult> {
    return deployContract(
        {
            contractPath: built.contract.sourcePath,
            name: built.contract.name,
            core: options.core,
            rpcBaseUrl: options.rpcBaseUrl,
            seed: options.seed,
            slotOverride: built.contract.slot,
            outDir: options.outDir,
            idlPath: resolve(options.projectRoot, DEFAULT_IDL_PATH),
            skipVerify: options.skipVerify,
            buildRules: options.buildRules,
            allowStateCarryover: options.allowStateCarryover,
            recordIdl: options.recordIdl,
            initialStatePath,
            compiler: options.compiler,
            backend,
            artifact: {
                wasm: built.wasm,
                hash: built.hash,
                idl: built.result.idl,
            },
            rpc,
        },
        emit,
    );
}
