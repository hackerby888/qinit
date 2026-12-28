import { join, resolve } from "node:path";
import { readFileSync, statSync } from "node:fs";
import { buildContractWithClang, type ContractBuildResult, type ContractIdl } from "@qinit/build";
import { loadQpiHeader } from "@qinit/compiler";
import { LiteRpc, k12Hex, type DeployOutcome, type NodeBackendIdentity } from "@qinit/core";
import { encodeDeploy, LITE_TX, resolveDeploymentSlot, TX_TICK_OFFSET } from "@qinit/proto";
import { DEFAULT_COMPILER_BACKEND, savedCompilerBackend, type CompilerBackend } from "../../config";
import { buildContractWithTypeScript } from "../typescript-build";
import { DEFAULT_CLIENTS_DIR, staleClientNote } from "../../contracts/generated-client";
import { saveContractIdl } from "../../contracts/idl-file";
import { resolveNodeCallees } from "../../contracts/callees";
import { parseContractSlot } from "../../contracts/registry";
import { clearStagedState, stageContractState } from "../../contracts/state-stage";
import { classifyConfirm, type DeploymentEvent } from "./steps";
import { buildUploadTx, uploadContract } from "./upload";
import { resolveFundedSigner, unfundedSignerMessage } from "../signer";
import { describeFault, readFault } from "../fault";
import { assertChainFastEnough, deployToSimulator, resolveSigningSeed, runPreflightChecks, waitForTickReadiness } from "./phases";
import { deployedStateIdl, initialStateRejection, stateCarryoverRejection } from "./state-layout";
export { resolveNodeCallees } from "../../contracts/callees";
export { STEPS, classifyConfirm, deploymentLog, tickFailureMessage, updateDeploymentSteps } from "./steps";
export type { ContractStatus, DeploymentEvent, DeploymentLog, DeploymentNote, DeploymentStepEvent, DeploymentStepState, StepKey } from "./steps";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface DeployOpts {
    contractPath: string;
    name: string;
    // the struct the header declares when it differs from the deploy name
    stateType?: string;
    core: string;
    rpcBaseUrl: string;
    seed?: string;
    dynCallees?: Record<string, { header: string; slot: number }>;
    slotOverride?: number;
    outDir?: string;
    idlPath?: string;
    // false leaves the IDL file alone: the chain ends with this run, so its slots say nothing about the project's own.
    recordIdl?: boolean;
    skipVerify?: boolean;
    buildRules?: boolean;
    // Redeploy over a changed StateData layout without a MIGRATE handler, keeping the old bytes as they are.
    allowStateCarryover?: boolean;
    // raw state bytes the contract starts from instead of zero state + INITIALIZE; same format as `qinit state --dump`.
    initialStatePath?: string;
    compiler?: CompilerBackend;
    backend?: NodeBackendIdentity["backend"];
    artifact?: {
        wasm: Uint8Array;
        hash?: string;
        idl?: ContractIdl;
        registration?: { functions: number; procedures: number };
    };
    rpc?: LiteRpc;
}
export interface DeployResult {
    ok: boolean;
    slot?: number;
    reused?: boolean;
    hash?: string;
    txId?: string;
    armed?: boolean;
    constructed?: boolean;
    reason?: string;
    // the same two strings the human view prints, so `--json` carries the whole failure, not just `reason`.
    detail?: string;
    note?: string;
    idl?: ContractIdl;
    error?: string;
}

// a staged state the deploy never consumed would seed the slot's next deploy, so every failure clears it.
export async function deployContract(options: DeployOpts, emit: (event: DeploymentEvent) => void): Promise<DeployResult> {
    const rpc = options.rpc ?? new LiteRpc(options.rpcBaseUrl);
    const staging: StagingRecord = {};
    let deployed = false;

    try {
        const result = await runDeployment({ ...options, rpc }, rpc, staging, emit);
        deployed = result.ok;
        return result;
    } finally {
        if (!deployed && staging.slot !== undefined) {
            await clearStagedState(rpc, staging.slot);
        }
    }
}

interface StagingRecord {
    slot?: number;
}

async function runDeployment(options: DeployOpts, rpc: LiteRpc, staging: StagingRecord, emit: (event: DeploymentEvent) => void): Promise<DeployResult> {
    const slotOverride = options.slotOverride === undefined ? undefined : parseContractSlot(options.slotOverride);
    let currentTick = 0;

    const readTick = async () => {
        try {
            const tickInfo = await rpc.tickInfo();
            return tickInfo.tick;
        } catch {
            return currentTick;
        }
    };

    const waitForTick = async (target: number, attempts = 300) => {
        let tick = await rpc.hurryToTick(target);
        for (let i = 0; i < attempts && tick < target; i++) {
            tick = await readTick();
            if (tick >= target) {
                break;
            }
            await sleep(1000);
        }
        return tick;
    };

    const preflight = await runPreflightChecks(rpc, options, emit, { readTick, waitForTick });
    if (preflight) {
        return { ok: false, error: preflight.error };
    }

    const readiness = await waitForTickReadiness(rpc, options.rpcBaseUrl, emit);
    if (!readiness.ok) {
        return { ok: false, error: readiness.error };
    }
    currentTick = readiness.tick;

    let seed = await resolveSigningSeed(rpc, options.seed, emit);

    emit({ step: "slot", state: "active" });
    const { slot, reused } = await resolveDeploymentSlot(rpc, options.name, slotOverride);
    emit({
        step: "slot",
        state: "ok",
        detail: `slot ${slot} ${reused ? "(reuse)" : "(new)"}`,
    });

    const discoveredCallees = options.artifact
        ? (options.dynCallees ?? {})
        : await resolveNodeCallees(rpc, readFileSync(options.contractPath, "utf8"), options.dynCallees ?? {}, (note) => emit({ note }), {
              contractName: options.stateType ?? options.name,
              slot,
              qpiHeader: loadQpiHeader(options.core),
          });
    const dynCallees = Object.fromEntries(
        Object.entries(discoveredCallees).map(([name, callee]) => {
            if (callee.slot === undefined) {
                throw new Error(`callee '${name}' has no slot; use the project deployment planner or pass --callee ${name}=path@index`);
            }
            return [name, { header: callee.header, slot: callee.slot }];
        }),
    );

    const compiler: CompilerBackend = options.compiler ?? savedCompilerBackend() ?? DEFAULT_COMPILER_BACKEND;
    const outDir = options.outDir ?? resolve("dist/contracts");
    if (options.artifact) {
        emit({ topic: "compiler", note: "prebuilt artifact (exact bytes)" });
    } else if (compiler === "typescript") {
        emit({ topic: "compiler", note: "TypeScript (qinit compiler typescript)" });
    }

    emit({
        step: "build",
        state: "active",
        detail: options.artifact ? "validating prebuilt bytes…" : compiler === "typescript" ? "compiling (TypeScript)…" : "compiling…",
    });
    const build: ContractBuildResult = options.artifact
        ? { ok: options.artifact.wasm.byteLength > 0, idl: options.artifact.idl }
        : compiler === "typescript"
          ? await buildContractWithTypeScript({
                contractPath: options.contractPath,
                contractName: options.name,
                stateType: options.stateType,
                slot,
                corePath: options.core,
                outDir,
                dynCallees,
                skipVerify: options.skipVerify,
                buildRules: options.buildRules,
            })
          : await buildContractWithClang({
                contractPath: options.contractPath,
                contractName: options.name,
                stateType: options.stateType,
                slot,
                corePath: options.core,
                outDir,
                dynCallees,
                skipVerify: options.skipVerify,
                buildRules: options.buildRules,
            });

    if (!build.ok) {
        const verification = build.verify;
        const error = verification && !verification.ok && verification.errors.length ? `protocol: ${verification.errors[0]}` : "compile failed";
        emit({ step: "build", state: "fail", detail: error });
        emit({ note: (build.stderr ?? "").split("\n").slice(0, 14).join("\n") });
        return { ok: false, slot, error };
    }

    const wasm = options.artifact ? Buffer.from(options.artifact.wasm) : readFileSync(build.wasmPath!);
    const hash = options.artifact?.hash ?? build.wasmK12DigestHex ?? (await k12Hex(new Uint8Array(wasm)));
    emit({
        step: "build",
        state: "ok",
        detail: `${wasm.length}B · k12 ${hash}`,
    });
    // only a *failed* analysis: a prebuilt artifact carrying no IDL at all is a legitimate path.
    if (build.idlError) {
        const why = build.idlError;
        emit({ step: "confirm", state: "fail", detail: "IDL unavailable — refusing to deploy" });
        emit({ note: "⚠ compiler IDL analysis failed — every entry would be unreachable by name: " + why });
        return {
            ok: false,
            slot,
            reason: "idl-failed",
            detail: "IDL unavailable — refusing to deploy",
            note: why,
            error: "compiler IDL analysis failed: " + why,
        };
    }

    const saveIdl = () => {
        if (!build.idl || options.recordIdl === false) {
            return;
        }

        try {
            saveContractIdl(
                slot,
                {
                    ...build.idl,
                    slot,
                    codeHash: hash,
                },
                options.idlPath,
            );
        } catch (error: any) {
            emit({ topic: "idl", note: String(error?.message ?? error) });
        }
    };

    // a generated client holds one deploy's slot and entry layouts, so every deploy that lands says when it left the file behind.
    const reportStaleClient = () => {
        const staleClient = build.idl ? staleClientNote(join(DEFAULT_CLIENTS_DIR, `${options.name}.ts`), build.idl, slot) : null;
        if (staleClient) {
            emit({ topic: "client", note: `⚠ ${staleClient}` });
        }
    };

    // A reused slot keeps its state bytes; a changed StateData that no runnable MIGRATE rewrites would read them at the wrong offsets, so the redeploy is refused.
    if (reused && build.idl && !options.allowStateCarryover && !options.initialStatePath) {
        const previous = await deployedStateIdl(rpc, slot, options.core, options.idlPath);
        const rejection = previous ? stateCarryoverRejection(options.name, previous, build.idl) : null;
        if (rejection) {
            emit({ step: "upload", state: "fail", detail: "state layout would be reinterpreted" });
            return { ok: false, slot, hash, error: rejection };
        }
    }

    if (options.initialStatePath) {
        const rejection = build.idl ? initialStateRejection(options.name, statSync(options.initialStatePath).size, build.idl) : null;
        if (rejection) {
            emit({ step: "upload", state: "fail", detail: "state file does not fit" });
            return { ok: false, slot, hash, error: rejection };
        }

        staging.slot = slot;
        const stagedBytes = await stageContractState(rpc, slot, options.initialStatePath);
        emit({ topic: "state", note: `${options.initialStatePath} · ${stagedBytes} B staged` });
    }

    const backend = options.backend ?? (await rpc.whoami()).backend;
    if (backend !== "core" && backend !== "simulator") {
        return {
            ok: false,
            slot,
            hash,
            error: `unsupported runtime '${String(backend)}'`,
        };
    }

    if (backend === "simulator") {
        const direct = await deployToSimulator({
            rpc,
            slot,
            wasm: new Uint8Array(wasm),
            hash,
            name: options.name,
            contractPath: options.contractPath,
            saveIdl,
            emit,
        });
        if (!direct.ok) {
            return { ok: false, slot, hash, error: direct.error };
        }

        reportStaleClient();
        return { ok: true, slot, reused, hash, armed: true, constructed: direct.constructed ?? true, idl: build.idl };
    }

    // Only this path signs anything — the direct route deploys without a transaction, so a node reporting no balance cannot fail a simulator deploy.
    const signer = await resolveFundedSigner(rpc, seed, {
        explicit: Boolean(options.seed),
    });
    if (signer.switched) {
        emit({
            note: `⚠ seed unfunded here — signing with the node's funded seed (${signer.identity})`,
        });
        seed = signer.seed;
    } else if (signer.unfunded) {
        emit({ step: "upload", state: "fail", detail: "signer unfunded" });
        return { ok: false, slot, hash, error: unfundedSignerMessage(signer.identity) };
    }

    try {
        const tickInfo = await rpc.tickInfo();
        currentTick = tickInfo.tick;
    } catch {
        // The last tick from the readiness probe remains usable.
    }

    const slowChain = await assertChainFastEnough(rpc, currentTick, readTick, emit);
    if (slowChain) {
        return { ok: false, slot, hash, error: slowChain.error };
    }

    currentTick = await readTick();
    const upload = await uploadContract({
        rpc,
        seed,
        wasm: new Uint8Array(wasm),
        hash,
        emit,
        readTick,
        waitForTick,
    });
    if (!upload.ok) {
        return { ok: false, slot, hash, error: upload.error };
    }
    const session = upload.session;

    emit({ step: "deploy", state: "active" });

    // A DEPLOY names the tick it must execute in, so signing past TX_TICK_OFFSET drops it; the node clears the session on success, so a resend is refused.
    const broadcastDeploy = async () => {
        const tick = (await readTick()) + TX_TICK_OFFSET;
        const result = await rpc.broadcastTx(
            await buildUploadTx(
                seed,
                LITE_TX.DEPLOY,
                encodeDeploy({
                    sessionId: session,
                    targetSlot: slot,
                    finalHashHex: hash,
                    name: options.name,
                }),
                tick,
            ),
        );
        return { ok: result.ok, code: result.code, message: result.message, transactionId: result.transactionId, tick };
    };

    let deployResult = await broadcastDeploy();
    let deployTick = deployResult.tick;

    if (!deployResult.ok) {
        emit({ step: "deploy", state: "fail", detail: deployResult.message ?? `code ${deployResult.code}` });
        emit({ step: "confirm", state: "fail", detail: "nothing landed" });
        return {
            ok: false,
            slot,
            hash,
            reason: "not-broadcast",
            error: "deploy not broadcast",
        };
    }

    emit({
        step: "deploy",
        state: "ok",
        detail: `tx ${deployResult.transactionId ?? "—"}`,
    });

    emit({ step: "confirm", state: "active", detail: "polling arm…" });
    // Ticks past the target to allow before calling the transaction lost, and how many times to resend.
    const DEPLOY_MISS_GRACE_TICKS = 3;
    const DEPLOY_MAX_RESENDS = 3;
    let deployResends = 0;
    // The DEPLOY tx sits three ticks out; arming and INITIALIZE follow, so the poll below still runs.
    await rpc.hurryToTick(deployTick + 1);
    const expectedHash = hash.toLowerCase();
    let armed = false;
    let constructed = false;
    let present = false;
    let onNode = "";
    let lastTick = currentTick;
    let registryRead = false;
    // what the node said it did with this session's DEPLOY, when it says.
    let refusal: DeployOutcome | undefined;
    let registrationMismatch = false;
    let halted: string | undefined;

    for (let i = 0; i < 420; i++) {
        // Arming and INITIALIZE each need a tick: drive them when the node allows it, wait otherwise.
        if (i > 0 && (await rpc.hurryToTick(lastTick + 1)) <= lastTick) {
            await sleep(1000);
        }

        try {
            const tickInfo = await rpc.tickInfo();
            lastTick = tickInfo.tick;
            // A MIGRATE or INITIALIZE that trapped halts the node before the slot reports constructed; a node without the route is simply not halted.
            const fault = await readFault(rpc).catch(() => null);
            if (fault) {
                halted = await describeFault(rpc, fault);
                break;
            }
            const registry = await rpc.dynRegistry();
            registryRead = true;
            const contract = (registry.contracts ?? []).find((candidate) => candidate.index === slot);

            if (contract) {
                present = !!contract.armed;
                onNode = (contract.codeHash || "").toLowerCase();

                if (contract.armed && onNode === expectedHash) {
                    armed = true;
                    const expected = options.artifact?.registration;
                    const registrationReady =
                        !expected || ((contract.functions?.length ?? 0) === expected.functions && (contract.procedures?.length ?? 0) === expected.procedures);

                    if (contract.constructed && registrationReady) {
                        constructed = true;
                        break;
                    }

                    if (contract.constructed && !registrationReady) {
                        registrationMismatch = true;
                        emit({
                            step: "confirm",
                            state: "active",
                            detail: "armed · registration missing (wasm load failed?)",
                        });
                        break;
                    }

                    emit({
                        step: "confirm",
                        state: "active",
                        detail: `armed · constructing… tick ${lastTick}`,
                    });
                    continue;
                }
            }

            // every refusal but a still-incomplete upload is final for the session: a resend would be refused earlier and for a vaguer reason.
            if (lastTick > deployTick) {
                const outcome = (await rpc.dynUpload().catch(() => null))?.lastDeploy;
                if (outcome && outcome.sessionId === String(session) && !outcome.ok) {
                    refusal = outcome;
                    if (outcome.code !== "incomplete") {
                        break;
                    }
                }
            }

            // Its tick is well past and the slot has not changed, so the transaction is gone: a fresh one costs a tick, waiting out this poll costs minutes.
            if (lastTick > deployTick + DEPLOY_MISS_GRACE_TICKS && deployResends < DEPLOY_MAX_RESENDS) {
                const missedTick = deployTick;
                deployResends++;
                const resent = await broadcastDeploy();
                deployTick = resent.tick;

                if (resent.ok) {
                    deployResult = resent;
                }

                emit({
                    topic: "deploy",
                    note: `tx did not land for tick ${missedTick}; resent for tick ${resent.tick} [${deployResends}/${DEPLOY_MAX_RESENDS}]`,
                });
                continue;
            }

            emit({ step: "confirm", state: "active", detail: `tick ${lastTick}` });
        } catch {
            // Keep polling through transient RPC failures.
        }
    }

    let reason: string | undefined;
    let failureDetail: string | undefined;
    let failureNote: string | undefined;
    if (halted) {
        reason = halted;
        failureDetail = halted;
        emit({ step: "confirm", state: "fail", detail: halted });
    } else if (armed && !registrationMismatch) {
        try {
            await rpc.putContractSource(slot, readFileSync(options.contractPath, "utf8"));
        } catch {
            // Source metadata is optional for a successful deployment.
        }

        saveIdl();
        reportStaleClient();
        if (constructed) {
            emit({
                step: "confirm",
                state: "ok",
                detail: `ready · ${expectedHash}`,
            });
        } else {
            emit({
                step: "confirm",
                state: "ok",
                detail: `armed (construct pending) · ${expectedHash}`,
            });
            emit({
                note: "⚠ armed but INITIALIZE hasn't settled — a call now may read pre-init state; retry shortly",
            });
        }
    } else if (registrationMismatch) {
        reason = "registration-mismatch";
        failureDetail = "armed code has no matching WAMR registration table";
        failureNote = "slot armed with the expected hash, but the module did not register its functions/procedures — inspect the node's LITEWASM load error";
        emit({ step: "confirm", state: "fail", detail: failureDetail });
        emit({ note: failureNote });
    } else {
        const classification = classifyConfirm({
            present,
            regOk: registryRead,
            onNode,
            want: expectedHash,
            refusal,
        });
        reason = classification.reason;
        failureDetail = classification.detail;
        failureNote = classification.note;
        emit({ step: "confirm", state: "fail", detail: classification.detail });
        emit({ note: classification.note });
    }

    return {
        ok: armed && !registrationMismatch && !halted,
        slot,
        reused,
        hash,
        txId: deployResult.transactionId,
        armed,
        constructed,
        reason,
        detail: failureDetail,
        note: failureNote,
        idl: build.idl,
    };
}
