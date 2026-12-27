import { CHEAT_ERR, CONTRACT_ENTRY_POINTS, SYSTEM_PROCEDURES, WASM_TRAP_ERROR_CODE, type DebugTrace, type EngineFaultInfo } from "@qinit/core";
import {
    CUSTOM_MESSAGE_OP,
    encodeBurningLog,
    encodeContractReserveDeductionLog,
    encodeCustomMessageLog,
    encodeQuTransferLog,
    MAX_INPUT_SIZE,
    MAX_ORACLE_QUERY_SIZE,
    MAX_ORACLE_REPLY_SIZE,
    MAX_SIMULTANEOUS_ORACLE_QUERIES,
    MIN_ORACLE_QUERY_FEE,
    MIN_ORACLE_SUBSCRIPTION_FEE,
    ORACLE_FLAG_OM_ERROR_FLAGS,
    ORACLE_FLAG_ORACLE_UNAVAIL,
    ORACLE_FLAG_REPLY_RECEIVED,
    ORACLE_STATUS,
    QUBIC_LOG_TYPE,
    TXS_PER_TICK,
} from "@qinit/proto";
import { Contract, CONTRACT_ENTRY_KIND, ContractAbort, ContractExecutionError, Entity, HostServices, type ContractCallContext } from "./contract/runtime";
import { toHex, verifySync } from "./support/k12";
import { TraceRecorder } from "./logging/trace";
import { Committee, MAX_NUMBER_OF_CONTRACTS, quorumOf, type CommitteeOpts } from "./chain/consensus";
import { DEFAULT_CONTRACT_COUNT, FeeManager, type FeeMode } from "./contract/fees";
import { SpectrumLedger } from "./ledger/spectrum";
import { OcManager } from "./chain/oc";
import { OracleEngine } from "./chain/oracle-engine";
import { ORACLE_INTERFACES } from "./oracle-interfaces/registry";
import {
    AssetLedger,
    INVALID_AMOUNT,
    MAX_AMOUNT,
    packAssetName,
    type AssetIssuanceFilter,
    type AssetOwnershipFilter,
    type AssetPossessionFilter,
    type AssetSnapshot,
} from "./ledger/assets";
import { DEFAULT_TICK_HISTORY, TickConsensus, type TickRecord } from "./chain/ticking";
import { MAX_TRANSACTION_SIZE, OracleMachineReply, OracleNotificationInput, type TickData } from "./protocol/wire";
import { first32BytesEqual, type Id } from "./support/bytes";
import { PreManagementRightsTransferInput, PreManagementRightsTransferOutput, PostIncomingTransferInput, ContractId } from "./contract/abi";
import { TxPool, type TxRecord } from "./chain/txs";
import { ContractRegistry, K12_MAX_LEAF_BYTES } from "./contract/registry";
import type { LogSink, LogLevel } from "./logging/log";
import type { QubicLogStore } from "./logging/qubic-log-store";
import { LOG_SC_BEGIN_EPOCH, LOG_SC_BEGIN_TICK, LOG_SC_END_EPOCH, LOG_SC_END_TICK, LOG_SC_INITIALIZE, LOG_SC_NOTIFICATION } from "./logging/qubic-log-store";

export type { AssetSnapshot };
export type { FeeMode } from "./contract/fees";
export type { TickRecord } from "./chain/ticking";
export type { TxRecord } from "./chain/txs";

const EP_USER_PROCEDURE = CONTRACT_ENTRY_POINTS.userProcedure;
const EP_USER_PROCEDURE_NOTIFICATION = CONTRACT_ENTRY_POINTS.userProcedureNotification;
// core keys a notification by `(slot << 22) | line` in its registry; the module entry, its trace and the IDL use the low 16 bits, as core's wasm host does when it registers it.
const notificationEntry = (procedureId: number): number => procedureId & 0xffff;
const ZERO32 = new Uint8Array(32);
const IPO_SHARE_PRICE = 1000000n; // default IPO price per share (Qu)

const TRANSFER_TYPE_STANDARD_TRANSACTION = 0;
const TRANSFER_TYPE_PROCEDURE_TRANSACTION = 1;
const TRANSFER_TYPE_QPI_TRANSFER = 2;
const TRANSFER_TYPE_QPI_DISTRIBUTE_DIVIDENDS = 3;
const TRANSFER_TYPE_PROCEDURE_INVOCATION_BY_OTHER_CONTRACT = 6;

// the asset a payment is a dividend of, as POST_INCOMING_TRANSFER is told it.
interface DividendAsset {
    issuer: Id;
    name: bigint;
}

const EP_USER_FUNCTION = CONTRACT_ENTRY_POINTS.userFunction;
const NUMBER_OF_CONTRACT_EXECUTION_BUFFERS = 10; // recursion-depth guard
const EMPTY = new Uint8Array(0);

const NO_CALL_ERROR = 0;
const UINT32_MAX = 0xffffffff;
const DATE_AND_TIME_SIZE = 8;
const CALL_ERROR_INSUFFICIENT_FEES = 2;
const CALL_ERROR_ALLOCATION_FAILED = 3;
const CALL_ERROR_CONTRACT_INACTIVE = 4;

const INVALID_PROPOSAL_INDEX = 0xffff;
// core's contractCallbacksRunning bits; a contract calling back into the same family from inside its callback is refused.
const CALLBACK_MANAGEMENT_RIGHTS_TRANSFER = 1;
const CALLBACK_SHAREHOLDER_PROPOSAL_AND_VOTING = 4;
// core's ContractErrorAllocContextOtherProcedureCallFailed, the abort code for a callee outside its epoch window.
const CONTRACT_ERROR_CALLEE_INACTIVE = 4;
const CONTRACT_ERROR_IPO_FAILED = 8;

export interface ProcedureCallOptions {
    invocator?: Id;
    originator?: Id;
    reward?: bigint;
    // false runs only the procedure, as core's QpiContextUserProcedureCall does once its caller moved the reward
    transferReward?: boolean;
}

interface PendingOracleNotification {
    slot: number;
    procedureId: number;
    input: Uint8Array;
}

// core_om_network_messages.h OracleMachineReply: the header, then the reply.
function oracleMachineReply(queryId: bigint, reply: Uint8Array, oracleMachineErrorFlags: number): Uint8Array {
    const replyMessage = new Uint8Array(OracleMachineReply.SIZE + reply.length);
    const metadata = OracleMachineReply.wrap(replyMessage);
    metadata.oracleQueryId = BigInt.asUintN(64, queryId);
    metadata.oracleMachineErrorFlags = oracleMachineErrorFlags;
    replyMessage.set(reply, OracleMachineReply.SIZE);
    return replyMessage;
}

export class EngineFaultedError extends Error {
    readonly cause: unknown;

    constructor(
        public readonly fault: EngineFaultInfo,
        cause?: unknown,
    ) {
        super(`engine faulted: ${fault.message}`);
        this.name = "EngineFaultedError";
        this.cause = cause;
    }
}

// Bounds the undrained pruned-transaction backlog; the transport drains far below this every tick.
const MAX_PRUNED_TRANSACTION_IDS = 100_000;

// Ticks per epoch on the live network. A shorter one lets a test or the IDE reach END_EPOCH without ticking three thousand times; 0 turns rollover off.
// core's testnet epoch duration: the switch follows the tick that is this far past the epoch's first tick.
export const DEFAULT_EPOCH_LENGTH = 2701;

export class QubicSimulator {
    currentTick = 0;
    currentEpoch = 0;
    epochLength: number;
    // the current epoch's first tick, set at boot and at every switch as core sets system.initialTick.
    initialTick = 0;
    readonly contractCount: number;
    host: HostServices;
    onLog?: LogSink;
    private registry: ContractRegistry;
    private spectrum = new SpectrumLedger({ tick: () => this.currentTick });
    // core's oracleEngine global; a gtest drives it directly, as core's own tests do
    readonly oracleEngine: OracleEngine;
    private oc: OcManager;
    private pitDepth = 0;
    private callbacksRunning = 0;
    // core's contractError: the code a failed procedure, system procedure or migration left behind. A function failure leaves none.
    private contractErrors = new Map<number, number>();
    private contractLifetimes = new Map<number, { constructionEpoch: number; destructionEpoch: number }>();
    private frozenIdentities: ReadonlySet<string>;
    private assets = new AssetLedger({
        contractId: (slot) => this.contractId(slot),
        logAssetMutation: (type, message) => this.logStore?.logMessage(type, message, this.currentEpoch),
    });
    private txpool = new TxPool();
    private tickTxCount = 0;
    private callDepth = 0;
    private recorder = new TraceRecorder();
    private ticking: TickConsensus;
    tickDuration = 50;
    timeBaseMs = Date.UTC(2024, 0, 1);
    // "tick": a deterministic clock the gtest corpus needs (it freezes tickDuration and sets the date
    // directly). "real": Date.now(), the wall clock a live node has to serve.
    clockMode: "tick" | "real" = "tick";
    // the wall clock read once per tick, as core stamps its etalon tick: every time call inside the tick sees one instant.
    private tickClockMs: number | undefined;
    private mempoolMode: boolean;
    private fees: FeeManager;
    private logStore?: QubicLogStore;
    private computorOverride = new Map<number, Uint8Array>();
    prevSpectrumDigestOverride?: Uint8Array;
    // a gtest sets system.initialTick itself, as core's harness does, rather than deriving it from the epoch.
    initialTickOverride?: number;
    private readonly historyTicks: number;
    // off for a test harness: a contract error comes back to the caller instead of halting the engine, as core's own harness does
    private readonly haltOnContractFault: boolean;
    // Drained by the transport each tick. A caller that advances the simulator directly never drains it, so the backlog is capped rather than growing.
    private prunedTransactionIds: string[] = [];
    private deferredEngineLogs: { type: number; message: Uint8Array }[] = [];
    private terminalFault: EngineFaultInfo | null = null;
    private lastFinalizedTick = 0;
    private lastFinalizedEpoch = 0;
    // notifications of a refused request whose caller has no frame to run them in; they go out with the tick's other notifications.
    private pendingOracleNotifications: PendingOracleNotification[] = [];
    // a reveal is a transaction of the tick after the commits; the simulator keeps oracle transactions out of its tick data and holds them here.
    private heldOracleRevealTransactions: Uint8Array[] = [];
    private oracleProvider: ((interfaceIndex: number, query: Uint8Array) => Uint8Array | null) | null = null;
    private computorIndices: Map<string, number> | undefined;

    constructor(
        options: {
            consensus?: CommitteeOpts;
            mempool?: boolean;
            fees?: FeeMode;
            defaultReserve?: bigint;
            liteTicking?: boolean;
            logStore?: QubicLogStore;
            historyTicks?: number;
            epochLength?: number;
            haltOnContractFault?: boolean;
            // core's contractCount; an index at or past it names the caller in burn, queryFeeReserve and the share calls.
            contractCount?: number;
            // core's compiled-in frozen list, keyed like the spectrum; absent, nobody is frozen.
            frozenIdentities?: ReadonlySet<string>;
        } = {},
    ) {
        this.mempoolMode = options.mempool ?? false;
        this.haltOnContractFault = options.haltOnContractFault ?? true;
        this.epochLength = Math.max(0, Math.trunc(options.epochLength ?? DEFAULT_EPOCH_LENGTH));
        this.historyTicks = Math.max(1, Math.trunc(options.historyTicks ?? DEFAULT_TICK_HISTORY));
        this.contractCount = options.contractCount ?? DEFAULT_CONTRACT_COUNT;
        this.frozenIdentities = options.frozenIdentities ?? new Set();
        this.fees = new FeeManager(options.fees ?? "off", options.defaultReserve, this.contractCount);
        this.logStore = options.logStore;
        this.registry = new ContractRegistry(this.fees, this.recorder);
        this.ticking = new TickConsensus(
            {
                getSpectrumDigest: () => this.getSpectrumDigest(),
                getUniverseDigest: () => this.getUniverseDigest(),
                getComputerDigest: () => this.getComputerDigest(),
                tickTransactionDigests: (tick) => this.tickTransactions(tick).map((record) => record.digest),
                nowMs: () => this.nowMs(),
                tick: () => this.currentTick,
                epoch: () => this.currentEpoch,
            },
            options.consensus ?? {},
            options.liteTicking ?? true,
            this.historyTicks,
        );
        // a fee phase is one pass over the committee, so it follows whatever computor count this engine ticks with.
        this.fees.numberOfComputors = this.ticking.committeeSize();

        // an oracle or oc fee is destroyed, and handed back when the engine refuses the request it paid for; both moves are logged as core logs them.
        const contractEnergy = {
            energyOf: (slot: number) => this.balanceOf(slot),
            decreaseEnergyOf: (slot: number, amount: bigint) => {
                const source = this.contractId(slot);
                this.decreaseEnergy(this.spectrumIndex(source), amount);
                this.logQuTransfer(source, ZERO32, amount);
            },
            refundEnergyOf: (slot: number, amount: bigint) => {
                const target = this.contractId(slot);
                this.increaseEnergy(target, amount);
                this.logQuTransfer(ZERO32, target, amount);
            },
        };

        this.oracleEngine = new OracleEngine({
            nowMs: () => this.nowMs(),
            currentTick: () => this.currentTick,
            numberOfComputors: () => this.ticking.committeeSize(),
            // the committee's own quorum, without deriving the committee's keys for it
            quorum: () => quorumOf(this.ticking.committeeSize()),
            computorPublicKey: (computorIdx) => this.host.computor(computorIdx),
            computorIndex: (publicKey) => this.computorIndex(publicKey),
            log: (type, message) => this.logEngineMessage(type, message),
        });

        // core's host takes the fee, asks the engine, and hands the fee back when the engine refuses.
        const decreaseOracleFee = (slot: number, fee: bigint): boolean => {
            if (contractEnergy.energyOf(slot) < fee) {
                return false;
            }

            contractEnergy.decreaseEnergyOf(slot, fee);
            return true;
        };

        this.oc = new OcManager({
            ...contractEnergy,
            currentTick: () => this.currentTick,
            log: (type, message) => this.logEngineMessage(type, message),
        });
        this.host = {
            tick: () => this.currentTick + this.cheatTickOffset,
            // Deliberately unshifted: a warp moves where the contract thinks it is within the epoch, not where the epoch began, so elapsed still reads right.
            initialTick: () => this.initialTickOverride ?? this.initialTick,
            epoch: () => this.currentEpoch + this.cheatEpochOffset,
            nowMs: () => this.nowMs(),
            numberOfTickTransactions: () => this.tickTxCount,
            markDirty: (slot) => this.dirty.add(slot),
            bumpStateVersion: (slot) => this.registry.bumpStateVersion(slot),
            stateVersion: (slot) => this.registry.stateVersion(slot),
            log: (slot, level, msg) => {
                this.recorder.log(level, msg);
                this.logStore?.log(slot, level, msg, this.currentEpoch);
            },
            cheatPrint: (slot, id, part, value, bytes) => this.recorder.cheat(slot, id, part, value, bytes),
            cheatDeal: (id, amount) => this.cheatDeal(id, amount),
            cheatWarp: (ticks, epochs) => {
                this.cheatTickOffset += ticks;
                this.cheatEpochOffset += epochs;
                return BigInt(ticks ? this.cheatTickOffset : this.cheatEpochOffset);
            },
            enterFrame: () => {
                this.openFrames++;
            },
            exitFrame: () => {
                this.openFrames--;

                if (this.openFrames === 0) {
                    this.cheatTickOffset = 0;
                    this.cheatEpochOffset = 0;
                }
            },
            pauseLog: () => this.logStore?.pause(),
            resumeLog: () => this.logStore?.resume(),
            transfer: (slot, dest, amount, type, originator) => this.transfer(slot, dest, amount, type, originator),
            payDividend: (slot, dest, amount, issuer, name, originator) => this.payDividend(slot, dest, amount, { issuer, name }, originator),
            burn: (slot, amount, burnedFor) => this.burn(slot, amount, burnedFor),
            getEntity: (id) => this.getEntity(id),
            queryFeeReserve: (callerSlot, contractIndex) => this.fees.queryFeeReserve(callerSlot, contractIndex),
            issueAsset: (slot, name, issuer, decimals, shares, unit, invocator) =>
                this.assets.issueAsset(slot, name, issuer, decimals, shares, unit, invocator),
            isAssetIssued: (issuer, name) => (this.assets.isAssetIssued(issuer, name) ? 1 : 0),
            numberOfShares: (asset, ownership, possession) => this.assets.numberOfShares(asset, ownership, possession),
            numberOfPossessedShares: (name, issuer, owner, possessor, ownershipManager, possessionManager) =>
                this.assets.numberOfPossessedShares(name, issuer, owner, possessor, ownershipManager, possessionManager),
            assetIterBegin: (kind, asset, ownership, possession) => this.assets.iterBegin(kind, asset, ownership, possession),
            assetIterNext: (kind, position, ownership, possession) => this.assets.iterNext(kind, position, ownership, possession),
            assetIterRecord: (kind, ownershipIndex, possessionIndex) => this.assets.iterRecord(kind, ownershipIndex, possessionIndex),
            transferShareOwnershipAndPossession: (slot, name, issuer, owner, possessor, shares, newOwner) =>
                this.assets.transferShareOwnershipAndPossession(slot, name, issuer, owner, possessor, shares, newOwner),
            acquireShares: (slot, name, issuer, owner, possessor, shares, sourceOwnershipManager, sourcePossessionManager, fee, originator) =>
                this.acquireShares(slot, name, issuer, owner, possessor, shares, sourceOwnershipManager, sourcePossessionManager, fee, originator),
            releaseShares: (slot, name, issuer, owner, possessor, shares, destinationOwnershipManager, destinationPossessionManager, fee, originator) =>
                this.releaseShares(slot, name, issuer, owner, possessor, shares, destinationOwnershipManager, destinationPossessionManager, fee, originator),
            dayOfWeek: (year, month, day) => (new Date(Date.UTC(2000 + year, month - 1, day)).getUTCDay() + 4) % 7,
            signatureValidity: (entity, digest, signature) => (verifySync(entity, digest, signature) ? 1 : 0),
            bidInIPO: () => -1n,
            // one ipo share per committee seat, as the node's own computor count sizes it.
            ipoBidId: (_contractIndex, index) =>
                index >= 0 && index < this.ticking.committeeSize() ? this.ticking.getCommittee().computors[index].publicKey : ZERO32,
            ipoBidPrice: (_contractIndex, index) => (index >= 0 && index < this.ticking.committeeSize() ? IPO_SHARE_PRICE : -3n),
            computeMiningFunction: () => ZERO32,
            initMiningSeed: () => {},
            getOracleQueryStatus: (queryId) => this.oracleEngine.getOracleQueryStatus(queryId),
            getOcInvocationStatus: (invocationId) => this.oc.getOcInvocationStatus(invocationId),
            invokeOc: (slot, interfaceIndex, request) => this.oc.startContractInvocation(slot, interfaceIndex, request),
            unsubscribeOracle: (slot, subscriptionId) => (this.oracleEngine.stopContractSubscription(subscriptionId, slot) ? 1 : 0),
            // the fee is the interface's, whatever the contract passed
            queryOracle: (slot, interfaceIndex, query, replySize, procedureId, timeout, _fee, callerFrame) => {
                const oracleInterface = ORACLE_INTERFACES[interfaceIndex];
                if (!oracleInterface || query.length !== oracleInterface.query.SIZE || replySize !== oracleInterface.reply.SIZE) {
                    return -1n;
                }
                if (!this.isValidOracleCallback(slot, procedureId, replySize)) {
                    return -1n;
                }

                const fee = oracleInterface.getQueryFee(query);
                if (fee >= MIN_ORACLE_QUERY_FEE && decreaseOracleFee(slot, fee)) {
                    const queryId = this.oracleEngine.startContractQuery(slot, interfaceIndex, query, timeout, procedureId);
                    if (queryId >= 0n) {
                        return queryId;
                    }
                    contractEnergy.refundEnergyOf(slot, fee);
                }

                this.callOracleNotification(slot, procedureId, callerFrame, -1n, -1, ORACLE_STATUS.UNKNOWN, null, replySize);
                return -1n;
            },
            subscribeOracle: (slot, interfaceIndex, query, replySize, timestampOffset, procedureId, period, notifyPrevious, fee, callerFrame) => {
                const oracleInterface = ORACLE_INTERFACES[interfaceIndex];
                const valid =
                    oracleInterface !== undefined &&
                    query.length === oracleInterface.query.SIZE &&
                    replySize === oracleInterface.reply.SIZE &&
                    query.length >= DATE_AND_TIME_SIZE &&
                    timestampOffset <= query.length - DATE_AND_TIME_SIZE;
                if (!valid || !this.isValidOracleCallback(slot, procedureId, replySize)) {
                    return -1;
                }

                if (fee >= MIN_ORACLE_SUBSCRIPTION_FEE && decreaseOracleFee(slot, fee)) {
                    const subscriptionId = this.oracleEngine.startContractSubscription(slot, interfaceIndex, query, period, procedureId, timestampOffset);
                    if (subscriptionId >= 0) {
                        const lastRevealedQueryId = this.oracleEngine.getOracleSubscription(subscriptionId)?.lastRevealedQueryId ?? -1n;
                        const reply = new Uint8Array(replySize);
                        if (notifyPrevious && lastRevealedQueryId >= 0n && this.oracleEngine.getOracleReply(lastRevealedQueryId, reply)) {
                            this.callOracleNotification(slot, procedureId, callerFrame, lastRevealedQueryId, subscriptionId, ORACLE_STATUS.SUCCESS, reply, replySize);
                        }
                        return subscriptionId;
                    }
                    contractEnergy.refundEnergyOf(slot, fee);
                }

                this.callOracleNotification(slot, procedureId, callerFrame, -1n, -1, ORACLE_STATUS.UNKNOWN, null, replySize);
                return -1;
            },
            getOracleQuery: (queryId, size) => {
                const query = new Uint8Array(size >>> 0 > MAX_ORACLE_QUERY_SIZE ? 0 : size);
                return this.oracleEngine.getOracleQuery(queryId, query) ? query : null;
            },
            getOracleReply: (queryId, size) => {
                const reply = new Uint8Array(size >>> 0 > MAX_ORACLE_REPLY_SIZE ? 0 : size);
                return this.oracleEngine.getOracleReply(queryId, reply) ? reply : null;
            },
            isContractId: (id) => (this.isContractAddress(id) ? 1 : 0),
            isFrozenIdentity: (id) => (this.frozenIdentities.has(toHex(id.subarray(0, 32))) ? 1 : 0),
            arbitrator: () => this.ticking.getCommittee().arbitrator.publicKey,
            computor: (index) =>
                this.computorOverride.get(index >>> 0) ?? this.ticking.getCommittee().computors[index % this.ticking.committeeSize()]?.publicKey ?? ZERO32,
            getPrevSpectrumDigest: () => this.prevSpectrumDigestOverride ?? this.ticking.getPrevSpectrumDigest(),
            getPrevUniverseDigest: () => this.ticking.getPrevUniverseDigest(),
            getPrevComputerDigest: () => this.ticking.getPrevComputerDigest(),
            distributeDividends: (slot, amountPerShare, originator) => this.distributeDividends(slot, amountPerShare, originator),
            callFunction: (callerSlot, calleeIndex, inputType, input, originator) => this.callFunction(callerSlot, calleeIndex, inputType, input, originator),
            invokeProcedure: (callerSlot, calleeIndex, inputType, input, reward, originator) =>
                this.invokeProcedure(callerSlot, calleeIndex, inputType, input, reward, originator),
            nextId: (id) => this.nextId(id),
            prevId: (id) => this.prevId(id),
            setShareholderProposal: (callerSlot, calleeIndex, proposal, reward, originator) =>
                this.setShareholderProposal(callerSlot, calleeIndex, proposal, reward, originator),
            setShareholderVotes: (callerSlot, calleeIndex, vote, reward, originator) =>
                this.setShareholderVotes(callerSlot, calleeIndex, vote, reward, originator),
        };
    }

    faultInfo(): EngineFaultInfo | null {
        return this.terminalFault ? { ...this.terminalFault } : null;
    }

    attachFaultTransaction(txId: string): void {
        if (this.terminalFault && !this.terminalFault.txId) {
            this.terminalFault.txId = txId;
        }
    }

    isFaulted(): boolean {
        return this.terminalFault !== null;
    }

    finalizedTick(): number {
        return this.lastFinalizedTick;
    }

    finalizedEpoch(): number {
        return this.lastFinalizedEpoch;
    }

    bootstrapEpoch(epoch = 1): void {
        this.assertOperational();
        if (
            this.currentTick !== 0 ||
            this.currentEpoch !== 0 ||
            this.lastFinalizedTick !== 0 ||
            this.lastFinalizedEpoch !== 0 ||
            this.contracts.size !== 0 ||
            this.txpool.size !== 0
        ) {
            throw new Error("epoch bootstrap requires a pristine simulator");
        }

        const normalizedEpoch = Math.max(0, Math.trunc(epoch));
        const initialTick = normalizedEpoch * this.epochLength;
        this.currentEpoch = normalizedEpoch;
        this.currentTick = initialTick;
        this.initialTick = initialTick;
        this.lastFinalizedEpoch = normalizedEpoch;
        this.lastFinalizedTick = initialTick;
        this.oracleEngine.beginEpoch();
        this.oc.beginEpoch();
        this.pendingOracleNotifications = [];
        this.heldOracleRevealTransactions = [];
        this.deferredEngineLogs = [];
        this.logStore?.reset(initialTick);
        // a node boots on an epoch's first tick, which opens that epoch's log like any other.
        this.logStartOfEpoch(initialTick);
        this.logStore?.finalizeTick(initialTick);
    }

    assertOperational(): void {
        if (this.terminalFault) {
            throw new EngineFaultedError(this.terminalFault);
        }
    }

    // The first fault is the one that describes the halt; later ones are consequences of it.
    private recordFault(error: unknown, phase: string, txId?: string): EngineFaultInfo {
        const contractError = error instanceof ContractExecutionError ? error : null;
        const fault: EngineFaultInfo = {
            message: String((error as Error)?.message ?? error),
            phase,
            failedTick: this.currentTick,
            failedEpoch: this.currentEpoch,
            lastFinalizedTick: this.lastFinalizedTick,
            lastFinalizedEpoch: this.lastFinalizedEpoch,
            slot: contractError?.slot,
            kind: contractError?.kind,
            entry: contractError?.entry,
            txId,
        };

        this.terminalFault ??= fault;

        return this.terminalFault;
    }

    // Core logs a commit inside the computor transaction that carries it, in a tick. Here `resolveOracle` commits when the reply arrives,
    // between ticks, where the store has no range open — so the record waits for the next tick's oracle pass instead of being lost.
    private logEngineMessage(type: number, message: Uint8Array): void {
        if (this.logStore?.betweenRanges) {
            this.deferredEngineLogs.push({ type, message: message.slice() });
            return;
        }
        this.logStore?.logMessage(type, message, this.currentEpoch);
    }

    private runOperation<T>(
        phase: string,
        operation: () => T,
        context: {
            txId?: string;
            contractErrorsOnly?: boolean;
        } = {},
    ): T {
        this.assertOperational();

        try {
            return operation();
        } catch (error) {
            if (error instanceof EngineFaultedError) {
                throw error;
            }

            const contractError = error instanceof ContractExecutionError ? error : null;
            if (context.contractErrorsOnly && !contractError) {
                throw error;
            }
            if (contractError && !this.haltOnContractFault) {
                this.noteContractError(contractError);
                throw contractError;
            }

            throw new EngineFaultedError(this.recordFault(error, phase, context.txId), error);
        }
    }

    getContractFeeReserve(slot: number): bigint {
        return this.fees.getContractFeeReserve(slot);
    }

    // what qpi.queryFeeReserve answers for the contract: with fees off a reserve nobody set reads as the legacy constant, not 0,
    // so a reader of the registry does not take every contract for dormant.
    reportedFeeReserve(slot: number): bigint {
        return this.fees.queryFeeReserve(slot, slot);
    }

    // What this phase has accumulated for a contract but not yet charged; the reserve only moves at the phase boundary.
    executionFee(slot: number): bigint {
        return this.fees.executionFee(slot);
    }

    setContractFeeReserve(slot: number, amount: bigint): void {
        this.assertOperational();
        this.fees.setContractFeeReserve(slot, amount);
    }

    ipo(slot: number, finalPrice: bigint): void {
        this.assertOperational();
        this.fees.ipo(slot, finalPrice);
    }

    get contracts(): Map<number, Contract> {
        return this.registry.contracts;
    }

    get dirty(): Set<number> {
        return this.registry.dirty;
    }

    // Slot state version, for a reader spanning several range reads.
    stateVersion(slot: number): number {
        return this.registry.stateVersion(slot);
    }

    // How far back finalized ticks are still kept. Anything older has been pruned and reads as an empty tick.
    get tickHistoryDepth(): number {
        return this.historyTicks;
    }

    contractId(slot: number): Uint8Array {
        const id = ContractId.alloc();
        id.lane0 = BigInt(slot);
        return id.bytes;
    }

    private key(id: Id): string {
        return toHex(id.subarray(0, 32));
    }

    getEntity(id: Id): Entity | null {
        return this.spectrum.getEntity(id);
    }

    spectrumIndex(publicKey: Id): number {
        return this.spectrum.spectrumIndex(publicKey);
    }

    // Core has no id-keyed energy read — it resolves a spectrum index first; kept as a convenience. Warp offsets shift only what a contract observes.
    private cheatTickOffset = 0;
    private cheatEpochOffset = 0;
    // contract frames open across every instance; the warp is dropped when the root one closes, so its trace entry keeps the real tick.
    private openFrames = 0;

    /** Sets a balance outright rather than transferring, which is the point of a deal. */
    private cheatDeal(id: Id, amount: bigint): bigint {
        // The amount arrives as an unsigned word, so anything past the signed range lands negative — meaningless, and it would decrease a missing entry.
        if (amount < 0n) {
            return CHEAT_ERR.unknownOp;
        }

        const current = this.balance(id);

        if (current > amount) {
            this.decreaseEnergy(this.spectrumIndex(id), current - amount);
        } else if (current < amount) {
            this.increaseEnergy(id, amount - current);
        }

        return amount;
    }

    balance(id: Id): bigint {
        return this.spectrum.energy(this.spectrum.spectrumIndex(id));
    }

    balanceOf(slot: number): bigint {
        return this.balance(this.contractId(slot));
    }

    energy(index: number): bigint {
        return this.spectrum.energy(index);
    }

    increaseEnergy(publicKey: Id, amount: bigint): void {
        this.assertOperational();
        this.spectrum.increaseEnergy(publicKey, amount);
    }

    decreaseEnergy(index: number, amount: bigint): boolean {
        this.assertOperational();
        return this.spectrum.decreaseEnergy(index, amount);
    }

    fund(id: Id, amount: bigint): void {
        this.assertOperational();
        this.spectrum.increaseEnergy(id, amount);
    }

    private logQuTransfer(source: Id, destination: Id, amount: bigint): void {
        this.logStore?.logMessage(QUBIC_LOG_TYPE.QU_TRANSFER, encodeQuTransferLog(source, destination, amount), this.currentEpoch);
    }

    private logCustomMessage(marker: bigint): void {
        this.logStore?.logMessage(QUBIC_LOG_TYPE.CUSTOM_MESSAGE, encodeCustomMessageLog(marker), this.currentEpoch);
    }

    private transferBalance(source: Id, destination: Id, amount: bigint): boolean {
        if (!this.decreaseEnergy(this.spectrumIndex(source), amount)) {
            return false;
        }
        this.increaseEnergy(destination, amount);
        this.logQuTransfer(source, destination, amount);
        return true;
    }

    notifyIncomingTransfer(source: Id, destination: Id, amount: bigint, type: number): void {
        this.assertOperational();
        if (!this.decreaseEnergy(this.spectrumIndex(source), amount)) {
            return;
        }
        this.increaseEnergy(destination, amount);
        this.notifyContractOfIncomingTransfer(destination, source, amount, type);
        this.logQuTransfer(source, destination, amount);
    }

    setComputorKey(index: number, key: Uint8Array): void {
        this.assertOperational();
        this.computorIndices = undefined;
        if (key.every((byte) => byte === 0)) {
            this.computorOverride.delete(index >>> 0);
        } else {
            this.computorOverride.set(index >>> 0, key.slice(0, 32));
        }
    }

    resetLedger(): void {
        this.assertOperational();
        this.spectrum = new SpectrumLedger({ tick: () => this.currentTick });
        this.assets = new AssetLedger({
            contractId: (slot) => this.contractId(slot),
            logAssetMutation: (type, message) => this.logStore?.logMessage(type, message, this.currentEpoch),
        });
    }

    nextId(id: Id): Uint8Array {
        return this.spectrum.nextId(id);
    }

    prevId(id: Id): Uint8Array {
        return this.spectrum.prevId(id);
    }

    contractSlotOf(id: Id): number {
        const contractId = ContractId.wrap(id);
        if (contractId.lane1 !== 0n || contractId.lane2 !== 0n || contractId.lane3 !== 0n) {
            return -1;
        }

        const slot = Number(contractId.lane0);
        return this.contracts.has(slot) ? slot : -1;
    }

    isContractAddress(id: Id): boolean {
        const contractId = ContractId.wrap(id);
        return contractId.lane1 === 0n && contractId.lane2 === 0n && contractId.lane3 === 0n && contractId.lane0 < BigInt(MAX_NUMBER_OF_CONTRACTS);
    }

    private transfer(slot: number, destination: Id, amount: bigint, type: number, originator?: Id, dividendAsset?: DividendAsset): bigint {
        const destinationSlot = this.contractSlotOf(destination);
        if (this.pitDepth > 0 && destinationSlot >= 0) {
            return INVALID_AMOUNT;
        }
        // core's __transfer: a contract that cannot run its callback (errored, or outside its epochs) takes nothing
        if (destinationSlot >= 0 && (this.contractErrorOf(destinationSlot) !== 0 || !this.isActiveThisEpoch(destinationSlot))) {
            return INVALID_AMOUNT;
        }
        if (amount < 0n || amount > MAX_AMOUNT) {
            return -(MAX_AMOUNT + 1n);
        }

        const source = this.contractId(slot);
        const sourceIndex = this.spectrumIndex(source);
        if (sourceIndex < 0) {
            return -amount;
        }
        const remaining = this.energy(sourceIndex) - amount;
        if (remaining < 0n) {
            return remaining;
        }

        this.decreaseEnergy(sourceIndex, amount);
        this.increaseEnergy(destination, amount);
        this.notifyContractOfIncomingTransfer(destination, source, amount, type, originator, dividendAsset);
        this.logQuTransfer(source, destination, amount);

        return remaining;
    }

    // core's payDividend: a transfer that names the asset it is a dividend of, refused when no such asset is issued.
    private payDividend(slot: number, destination: Id, amount: bigint, dividendAsset: DividendAsset, originator?: Id): bigint {
        if (!this.assets.isAssetIssued(dividendAsset.issuer, dividendAsset.name)) {
            return INVALID_AMOUNT;
        }

        return this.transfer(slot, destination, amount, TRANSFER_TYPE_QPI_TRANSFER, originator, dividendAsset);
    }

    private burn(slot: number, amount: bigint, burnedFor: number): bigint {
        if (amount < 0n || amount > MAX_AMOUNT) {
            return -(MAX_AMOUNT + 1n);
        }

        const source = this.contractId(slot);
        const sourceIndex = this.spectrumIndex(source);
        if (sourceIndex < 0) {
            return -amount;
        }

        // a contract whose IPO failed can never be refilled, whatever the fee mode.
        const target = this.fees.resolveIndex(slot, burnedFor);
        if (this.fees.isFailed(target)) {
            return -amount;
        }

        const remaining = this.energy(sourceIndex) - amount;
        if (remaining < 0n) {
            return remaining;
        }

        this.decreaseEnergy(sourceIndex, amount);
        this.fees.addToContractFeeReserve(target, amount);
        this.logStore?.logMessage(QUBIC_LOG_TYPE.BURNING, encodeBurningLog(source, amount, target), this.currentEpoch);

        return remaining;
    }

    transferShareManagementRights(name: bigint, issuer: Id, owner: Id, possessor: Id, srcMgmt: number, dstMgmt: number, shares: bigint): boolean {
        this.assertOperational();
        return this.assets.transferShareManagementRights(name, issuer, owner, possessor, srcMgmt, dstMgmt, shares);
    }

    private runManagementCallback(
        targetSlot: number,
        spId: number,
        name: bigint,
        issuer: Id,
        owner: Id,
        possessor: Id,
        shares: bigint,
        fee: bigint,
        otherSlot: number,
        originator: Id,
    ): { allow: boolean; fee: bigint } {
        const request = PreManagementRightsTransferInput.alloc();
        request.asset.issuer = issuer;
        request.asset.assetName = name;
        request.owner = owner;
        request.possessor = possessor;
        request.shares = shares;
        request.offeredFee = fee;
        request.otherContractIndex = otherSlot;

        // Core runs these callbacks in the caller's context: invocator = the contract moving the rights, originator = the tx signer.
        const output = this.runSystemCallback(CALLBACK_MANAGEMENT_RIGHTS_TRANSFER, otherSlot, targetSlot, spId, request.bytes, 0n, originator);
        if (!output) {
            return { allow: false, fee: 0n };
        }
        const reply = PreManagementRightsTransferOutput.wrap(output);
        const allow = output.length >= 1 && reply.allowTransfer !== 0;
        const requestedFee = output.length >= 16 ? reply.requestedFee : 0n;

        return { allow, fee: requestedFee };
    }

    // acquireShares and releaseShares are the same protocol in opposite directions: one side asks the other's management contract, pays the fee, rights move.
    private moveManagementRights(request: {
        callerSlot: number;
        name: bigint;
        issuer: Id;
        owner: Id;
        possessor: Id;
        shares: bigint;
        offeredFee: bigint;
        counterpartyOwnershipManager: number;
        counterpartyPossessionManager: number;
        preSysproc: number;
        postSysproc: number;
        // Release moves rights away from the caller; acquire pulls them in from the counterparty.
        heldByCaller: boolean;
        originator: Id;
    }): bigint {
        const { callerSlot, name, issuer, owner, possessor, shares, offeredFee, originator } = request;
        const { counterpartyOwnershipManager, counterpartyPossessionManager, heldByCaller } = request;

        this.assertOperational();
        // a PRE or POST callback moving rights itself would nest the transfer it is answering.
        if ((this.callbacksRunning & CALLBACK_MANAGEMENT_RIGHTS_TRANSFER) !== 0) {
            return INVALID_AMOUNT;
        }

        if (!first32BytesEqual(owner, possessor) || counterpartyOwnershipManager !== counterpartyPossessionManager) {
            return INVALID_AMOUNT;
        }

        if (
            counterpartyPossessionManager === callerSlot ||
            counterpartyPossessionManager < 1 ||
            counterpartyPossessionManager >= this.contractCount ||
            !this.isActiveThisEpoch(counterpartyPossessionManager) ||
            shares <= 0n ||
            offeredFee < 0n ||
            callerSlot >= this.contractCount
        ) {
            return INVALID_AMOUNT;
        }

        const holder = heldByCaller ? callerSlot : counterpartyPossessionManager;
        const availableShares = this.assets.numberOfPossessedShares(name, issuer, owner, possessor, holder, holder);
        if (availableShares < shares) {
            return INVALID_AMOUNT;
        }

        const callback = this.runManagementCallback(
            counterpartyOwnershipManager,
            request.preSysproc,
            name,
            issuer,
            owner,
            possessor,
            shares,
            offeredFee,
            callerSlot,
            originator,
        );

        if (!callback.allow || callback.fee < 0n || callback.fee > MAX_AMOUNT) {
            return INVALID_AMOUNT;
        }

        if (callback.fee > offeredFee) {
            return -callback.fee;
        }

        // core transfers the fee unconditionally, so a free transfer still leaves a zero-amount record in the log.
        const feeResult = this.transfer(callerSlot, this.contractId(counterpartyOwnershipManager), callback.fee, TRANSFER_TYPE_QPI_TRANSFER, originator);
        if (feeResult < 0n) {
            return callback.fee ? -callback.fee : INVALID_AMOUNT;
        }

        const from = heldByCaller ? callerSlot : counterpartyPossessionManager;
        const to = heldByCaller ? counterpartyPossessionManager : callerSlot;
        if (!this.transferShareManagementRights(name, issuer, owner, possessor, from, to, shares)) {
            return INVALID_AMOUNT;
        }

        this.runManagementCallback(
            counterpartyOwnershipManager,
            request.postSysproc,
            name,
            issuer,
            owner,
            possessor,
            shares,
            callback.fee,
            callerSlot,
            originator,
        );

        return callback.fee;
    }

    acquireShares(
        callerSlot: number,
        name: bigint,
        issuer: Id,
        owner: Id,
        possessor: Id,
        shares: bigint,
        sourceOwnershipManager: number,
        sourcePossessionManager: number,
        offeredFee: bigint,
        originator: Id = ZERO32,
    ): bigint {
        return this.moveManagementRights({
            callerSlot,
            name,
            issuer,
            owner,
            possessor,
            shares,
            offeredFee,
            counterpartyOwnershipManager: sourceOwnershipManager,
            counterpartyPossessionManager: sourcePossessionManager,
            preSysproc: SYSTEM_PROCEDURES.PRE_RELEASE_SHARES,
            postSysproc: SYSTEM_PROCEDURES.POST_RELEASE_SHARES,
            heldByCaller: false,
            originator,
        });
    }

    releaseShares(
        callerSlot: number,
        name: bigint,
        issuer: Id,
        owner: Id,
        possessor: Id,
        shares: bigint,
        destinationOwnershipManager: number,
        destinationPossessionManager: number,
        offeredFee: bigint,
        originator: Id = ZERO32,
    ): bigint {
        return this.moveManagementRights({
            callerSlot,
            name,
            issuer,
            owner,
            possessor,
            shares,
            offeredFee,
            counterpartyOwnershipManager: destinationOwnershipManager,
            counterpartyPossessionManager: destinationPossessionManager,
            preSysproc: SYSTEM_PROCEDURES.PRE_ACQUIRE_SHARES,
            postSysproc: SYSTEM_PROCEDURES.POST_ACQUIRE_SHARES,
            heldByCaller: true,
            originator,
        });
    }

    private distributeDividends(slot: number, amountPerShare: bigint, originator?: Id): number {
        if (this.pitDepth > 0) {
            return 0;
        }

        if (amountPerShare < 0n) {
            return 0;
        }

        const total = amountPerShare * BigInt(this.ticking.committeeSize());
        if (total > MAX_AMOUNT) {
            return 0;
        }

        const contractId = this.contractId(slot);
        const sourceIndex = this.spectrumIndex(contractId);
        if (sourceIndex < 0 || this.energy(sourceIndex) < total) {
            return 0;
        }

        // the payout is one debit against many credits, so core brackets it with two marker records for whoever reads the log.
        this.logCustomMessage(CUSTOM_MESSAGE_OP.START_DISTRIBUTE_DIVIDENDS);
        this.decreaseEnergy(sourceIndex, total);

        const name = this.contractAssetNames.get(slot);
        // core labels each payment with the paying contract's own shares.
        const shares = name === undefined ? undefined : { issuer: ZERO32, name };
        for (const possession of name === undefined ? [] : this.assets.possessionsOf(ZERO32, name)) {
            if (possession.shares === 0n) {
                continue;
            }

            const dividend = amountPerShare * possession.shares;
            this.increaseEnergy(possession.possessor, dividend);
            this.notifyContractOfIncomingTransfer(possession.possessor, contractId, dividend, TRANSFER_TYPE_QPI_DISTRIBUTE_DIVIDENDS, originator, shares);
            this.logQuTransfer(contractId, possession.possessor, dividend);
        }
        this.logCustomMessage(CUSTOM_MESSAGE_OP.END_DISTRIBUTE_DIVIDENDS);

        return 1;
    }

    private contractAssetNames = new Map<number, bigint>();

    setContractAssetName(slot: number, name: bigint | string): void {
        this.assertOperational();
        this.contractAssetNames.set(slot, typeof name === "string" ? packAssetName(name) : name & 0xffffffffffffffn);
    }

    // one share per committee seat, as the node issues them; a caller mirroring another node names its count.
    mintDeployShares(slot: number, name: bigint | string, holder: Id, shares: bigint = BigInt(this.ticking.committeeSize())): void {
        this.assertOperational();
        const packedName = typeof name === "string" ? packAssetName(name) : name & 0xffffffffffffffn;
        this.setContractAssetName(slot, packedName);

        if (this.assets.isAssetIssued(ZERO32, packedName)) {
            return;
        }

        this.assets.mintContractShares(1, packedName, shares);
        this.assets.transferShareOwnershipAndPossession(1, packedName, ZERO32, ZERO32, ZERO32, shares, holder);
    }

    assetUniverse(): AssetSnapshot[] {
        return this.assets.assetUniverse();
    }

    // a contract's transfer passes its frame's originator, and core then shows the callback that originator with the source contract as invocator.
    notifyContractOfIncomingTransfer(destination: Id, source: Id, amount: bigint, type: number, originator?: Id, dividendAsset?: DividendAsset): void {
        if (amount <= 0n) {
            return;
        }

        const slot = this.contractSlotOf(destination);
        if (slot < 0) {
            return;
        }

        const contract = this.contracts.get(slot)!;
        if (!contract.hasSysproc(SYSTEM_PROCEDURES.POST_INCOMING_TRANSFER)) {
            return;
        }
        // as on core, a contract in an error state or outside its epochs is not told
        if (this.contractErrorOf(slot) !== 0 || !this.isActiveThisEpoch(slot)) {
            return;
        }

        const notice = PostIncomingTransferInput.alloc();
        notice.source = source;
        notice.amount = amount;
        notice.type = type;
        if (dividendAsset) {
            notice.dividendAsset.issuer = dividendAsset.issuer;
            notice.dividendAsset.assetName = dividendAsset.name;
        }
        const input = notice.bytes;

        this.pitDepth++;
        try {
            this.registry.fire(contract, CONTRACT_ENTRY_KIND.SYSPROC, SYSTEM_PROCEDURES.POST_INCOMING_TRANSFER, input, {
                ...(originator ? { invocator: source, originator } : {}),
                entryPoint: SYSTEM_PROCEDURES.POST_INCOMING_TRANSFER,
            });
        } finally {
            this.pitDepth--;
        }
    }

    deploy(
        slot: number,
        wasm: Uint8Array,
        externalMemory?: WebAssembly.Memory,
        options: { initialize?: boolean; initialState?: Uint8Array; minIoBytes?: number; deferActivation?: boolean } = {},
    ): Contract {
        return this.runOperation(
            "deploy",
            () => {
                this.logStore?.begin(this.nextLogTick(), LOG_SC_INITIALIZE);
                let contract: Contract;

                try {
                    contract = this.registry.deploy(
                        slot,
                        wasm,
                        this.host,
                        externalMemory,
                        options.initialize ?? true,
                        options.initialState,
                        options.minIoBytes,
                        options.deferActivation,
                    );
                } finally {
                    this.logStore?.end();
                }

                this.emit("info", "deploy", `slot ${slot} deployed · ${(wasm.length / 1024) | 0}KB wasm`);
                if (options.initialState) {
                    const seededBytes = options.initialState.length;
                    const migrated = contract.hasMigrate && contract.migrateOldStateSize === seededBytes;
                    const outcome = migrated ? "MIGRATE ran" : "INITIALIZE skipped";
                    this.emit("info", "deploy", `slot ${slot} state seeded · ${seededBytes} B · ${outcome}`);
                }
                if (contract.stateSize > K12_MAX_LEAF_BYTES) {
                    this.emit(
                        "warn",
                        "digest",
                        `slot ${slot} state ${(contract.stateSize / 1048576) | 0}MB > ${K12_MAX_LEAF_BYTES / 1048576}MB — excluded from computer digest (zero leaf)`,
                    );
                }

                return contract;
            },
            { contractErrorsOnly: true },
        );
    }

    undeploy(slot: number): boolean {
        this.assertOperational();
        const removed = this.registry.undeploy(slot);
        if (removed) {
            this.emit("info", "deploy", `slot ${slot} undeployed`);
        }

        return removed;
    }

    setDebug(on: boolean): void {
        this.recorder.setEnabled(on);
    }

    getTrace(since?: number, limit?: number): DebugTrace {
        return this.recorder.trace(since, limit);
    }

    private emit(level: LogLevel, category: string, message: string): void {
        this.onLog?.({
            level,
            tick: this.currentTick,
            cat: category,
            msg: message,
        });
    }

    private nextLogTick(): number {
        return Math.max(this.currentTick, this.lastFinalizedTick + 1);
    }

    private isValidOracleCallback(slot: number, procedureId: number, replySize: number): boolean {
        if (replySize < 0) {
            return false;
        }

        return (
            this.contracts
                .get(slot)
                ?.entries.some(
                    (entry) =>
                        entry.kind === CONTRACT_ENTRY_KIND.PROCEDURE && entry.inputType === notificationEntry(procedureId) && entry.inputSizeBytes === 16 + replySize,
                ) ?? false
        );
    }

    // a commit or reveal transaction is only taken from a computor; the first index wins when two seats hold one key, as core's search does.
    private computorIndex(publicKey: Uint8Array): number {
        if (!this.computorIndices) {
            this.computorIndices = new Map();
            for (let computorIdx = this.ticking.committeeSize() - 1; computorIdx >= 0; --computorIdx) {
                this.computorIndices.set(toHex(this.host.computor(computorIdx)), computorIdx);
            }
        }

        return this.computorIndices.get(toHex(publicKey)) ?? -1;
    }

    // core runs a notification about a request it refused, or about a subscription's previous reply, before the call returns.
    private callOracleNotification(
        slot: number,
        procedureId: number,
        callerFrame: ContractCallContext | undefined,
        queryId: bigint,
        subscriptionId: number,
        status: number,
        reply: Uint8Array | null,
        replySize: number,
    ): void {
        const input = new Uint8Array(OracleNotificationInput.SIZE + replySize);
        const header = OracleNotificationInput.wrap(input);
        header.queryId = queryId;
        header.subscriptionId = subscriptionId;
        header.status = status;
        if (reply) {
            input.set(reply.subarray(0, replySize), OracleNotificationInput.SIZE);
        }

        const contract = callerFrame ? this.contracts.get(slot) : undefined;
        if (contract) {
            this.registry.fire(contract, CONTRACT_ENTRY_KIND.PROCEDURE, notificationEntry(procedureId), input, callerFrame!);
            return;
        }

        this.pendingOracleNotifications.push({ slot, procedureId, input });
    }

    // a reply reached the node. The simulator's computors all commit to it at once, and the reveal is a transaction of the next tick.
    private processOracleMachineReply(replyMessage: Uint8Array): void {
        this.oracleEngine.processOracleMachineReply(replyMessage);

        const txScheduleTick = this.currentTick + 1;
        const txBuffer = new Uint8Array(MAX_TRANSACTION_SIZE);
        const numberOfComputors = this.ticking.committeeSize();
        for (let computorIdx = 0; computorIdx < numberOfComputors; ++computorIdx) {
            // processing a commit invalidates the start index, so a computor's transactions are collected first
            const commitTransactions: Uint8Array[] = [];
            let startIdx = 0;
            do {
                startIdx = this.oracleEngine.getReplyCommitTransaction(txBuffer, computorIdx, txScheduleTick, startIdx);
                if (startIdx) {
                    commitTransactions.push(txBuffer.slice());
                }
            } while (startIdx && startIdx !== UINT32_MAX);

            // once the quorum stands nothing waits for a commit, and the remaining computors are asked for none
            if (commitTransactions.length === 0) {
                break;
            }
            for (const transaction of commitTransactions) {
                this.oracleEngine.processOracleReplyCommitTransaction(transaction);
            }
        }

        let startIdx = 0;
        while ((startIdx = this.oracleEngine.getReplyRevealTransaction(txBuffer, 0, txScheduleTick, startIdx)) !== 0) {
            this.heldOracleRevealTransactions.push(txBuffer.slice());
        }
    }

    // core's pass over the oracle engine in a tick: the tick's reveal transactions, new subscription queries, then timeouts.
    private processOracleTick(): void {
        const revealTransactions = this.heldOracleRevealTransactions;
        this.heldOracleRevealTransactions = [];
        revealTransactions.forEach((transaction, txSlotInTickData) => this.oracleEngine.processOracleReplyRevealTransaction(transaction, txSlotInTickData));

        this.oracleEngine.generateSubscriptionQueries();
        this.oracleEngine.processTimeouts();

        // a provider stands in for the oracle machine, whose reply comes in after the tick asked for it
        if (!this.oracleProvider) {
            return;
        }
        for (const pending of this.pendingOracleQueries()) {
            const reply = this.oracleProvider(pending.interfaceIndex, pending.query);
            if (reply) {
                this.processOracleMachineReply(oracleMachineReply(pending.queryId, reply, 0));
            }
        }
    }

    private fireUserProcedureNotification(contract: Contract, procedureId: number, input: Uint8Array): Uint8Array {
        return this.registry.fire(contract, CONTRACT_ENTRY_KIND.PROCEDURE, notificationEntry(procedureId), input, {
            invocator: ZERO32,
            originator: ZERO32,
            invocationReward: 0n,
            entryPoint: EP_USER_PROCEDURE_NOTIFICATION,
        });
    }

    // core's QpiContextUserProcedureNotificationCall: the procedure runs for nobody and with no reward.
    callUserProcedureNotification(slot: number, procedureId: number, input: Uint8Array): Uint8Array {
        this.assertOperational();
        const contract = this.contracts.get(slot);
        if (!contract) {
            throw new Error(`unknown contract ${slot}`);
        }

        return this.runOperation("oracle-notification", () => this.fireUserProcedureNotification(contract, procedureId, input), { contractErrorsOnly: true });
    }

    private deliverOracleNotifications(): void {
        let rangeOpen = false;
        const notify = (slot: number, procedureId: number, input: Uint8Array): void => {
            const contract = this.contracts.get(slot);
            if (!contract) {
                return;
            }
            // a redeploy that moved the notification to another line leaves the query naming an entry the contract no longer has;
            // core finds no procedure behind the id and runs nothing, so no frame is recorded for it here either
            const entry = notificationEntry(procedureId);
            if (!contract.entries.some((candidate) => candidate.kind === CONTRACT_ENTRY_KIND.PROCEDURE && candidate.inputType === entry)) {
                return;
            }

            if (!rangeOpen) {
                this.logStore?.begin(this.currentTick, LOG_SC_NOTIFICATION);
                rangeOpen = true;
            }
            this.fireUserProcedureNotification(contract, procedureId, input);
        };

        try {
            while (this.pendingOracleNotifications.length > 0) {
                const notification = this.pendingOracleNotifications.shift()!;
                notify(notification.slot, notification.procedureId, notification.input);
            }

            // the engine hands out one buffer, which the procedure it is copied for may make the engine fill again
            for (let notification = this.oracleEngine.getNotification(); notification; notification = this.oracleEngine.getNotification()) {
                notify(notification.contractIndex, notification.procedureId, notification.inputBuffer.slice(0, notification.inputSize));
            }
        } finally {
            if (rangeOpen) {
                this.logStore?.end();
            }
        }
    }

    // Fires one system procedure across every registered contract: begin-phases walk slots ascending, end-phases descending, and tick phases skip out-of-fees.
    private contractProcessor(sysproc: number, ascendingSlots: boolean, requireFeeReserve: boolean): void {
        for (const slot of this.registry.slots(ascendingSlots)) {
            const contract = this.contracts.get(slot)!;
            if (!contract.hasSysproc(sysproc)) {
                continue;
            }
            // core runs no phase for a contract in an error state or outside its construction and destruction epochs.
            if (this.contractErrorOf(slot) !== 0 || !this.isActiveThisEpoch(slot)) {
                continue;
            }
            if (requireFeeReserve && !this.fees.reserveOk(slot)) {
                continue;
            }

            this.registry.fire(contract, CONTRACT_ENTRY_KIND.SYSPROC, sysproc, new Uint8Array(0), { entryPoint: sysproc });
        }
    }

    beginEpoch(): void {
        this.runOperation("begin-epoch", () => this.runBeginEpoch());
    }

    // core opens an epoch's log with this marker, in the INITIALIZE range of the epoch's first tick.
    private logStartOfEpoch(tick: number): void {
        this.logStore?.begin(tick, LOG_SC_INITIALIZE);
        this.logCustomMessage(CUSTOM_MESSAGE_OP.START_EPOCH);
        this.logStore?.end();
    }

    private runBeginEpoch(): void {
        this.oracleEngine.beginEpoch();
        this.oc.beginEpoch();
        this.pendingOracleNotifications = [];
        this.heldOracleRevealTransactions = [];
        this.deferredEngineLogs = [];
        const logTick = this.nextLogTick();
        this.logStore?.reset(logTick);
        this.logStartOfEpoch(logTick);
        this.logStore?.begin(logTick, LOG_SC_BEGIN_EPOCH);

        try {
            this.contractProcessor(SYSTEM_PROCEDURES.BEGIN_EPOCH, true, false);
        } finally {
            this.logStore?.end();
        }
    }

    endEpoch(): void {
        this.runOperation("end-epoch", () => this.runEndEpoch());
    }

    private runEndEpoch(): void {
        this.logStore?.begin(this.nextLogTick(), LOG_SC_END_EPOCH);

        try {
            this.contractProcessor(SYSTEM_PROCEDURES.END_EPOCH, false, false);
            // the last record an epoch writes, as on core.
            this.logCustomMessage(CUSTOM_MESSAGE_OP.END_EPOCH);
        } finally {
            this.logStore?.end();
        }
    }

    beginTick(): void {
        this.runOperation("begin-tick", () => this.runBeginTick());
    }

    private enterNextTick(): void {
        this.currentTick++;
        // a tick's timestamp never goes back, as core's etalonTick is forced forward by a millisecond
        this.tickClockMs = Math.max(Date.now(), (this.tickClockMs ?? 0) + 1);
    }

    // Charge the phase that just ended. Core's deduction belongs to no transaction, so it goes in the tick's BEGIN_TICK range.
    private processExecutionFeeReports(): void {
        const settlements = this.fees.processReportsOnNewPhase(this.currentTick);
        if (!settlements.length) {
            return;
        }

        this.logStore?.begin(this.currentTick, LOG_SC_BEGIN_TICK);
        try {
            for (const settlement of settlements) {
                this.logStore?.logMessage(
                    QUBIC_LOG_TYPE.CONTRACT_RESERVE_DEDUCTION,
                    encodeContractReserveDeductionLog(settlement.deductedAmount, settlement.remainingAmount, settlement.contractIndex),
                    this.currentEpoch,
                );
            }
        } finally {
            this.logStore?.end();
        }
    }

    /** true from a deferred deploy until the tick that runs its INITIALIZE or MIGRATE. */
    isActivationPending(slot: number): boolean {
        return this.registry.pendingConstructionSlots().includes(slot);
    }

    // core constructs a deployed slot at the head of the tick after its DEPLOY: past BEGIN_EPOCH, ahead of BEGIN_TICK, in the INITIALIZE log range.
    private activatePendingContracts(): void {
        const slots = this.registry.pendingConstructionSlots();
        if (!slots.length) {
            return;
        }

        this.logStore?.begin(this.currentTick, LOG_SC_INITIALIZE);
        try {
            for (const slot of slots) {
                this.registry.constructPending(slot);
                this.emit("info", "deploy", `slot ${slot} constructed`);
            }
        } finally {
            this.logStore?.end();
        }
    }

    private runBeginTick(tickEntered = false): void {
        if (!tickEntered) {
            this.enterNextTick();
        }
        // ahead of any entry this tick could run, so an INITIALIZE below is measured against the new phase.
        this.processExecutionFeeReports();
        this.activatePendingContracts();
        this.tickTxCount = this.txpool.dueCount(this.currentTick);
        this.emit("debug", "tick", `tick ${this.currentTick} begin · ${this.tickTxCount} tx`);

        this.logStore?.begin(this.currentTick, LOG_SC_BEGIN_TICK);
        try {
            this.contractProcessor(SYSTEM_PROCEDURES.BEGIN_TICK, true, true);
        } finally {
            this.logStore?.end();
        }
    }

    endTick(): void {
        this.runOperation("end-tick", () => this.runEndTick());
    }

    private runEndTick(): void {
        this.logStore?.begin(this.currentTick, LOG_SC_END_TICK);

        try {
            this.contractProcessor(SYSTEM_PROCEDURES.END_TICK, false, true);
        } finally {
            this.logStore?.end();
        }

        this.emit("debug", "tick", `tick ${this.currentTick} end`);
    }

    advance(): void {
        this.runOperation("advance-tick", () => this.runAdvance());
    }

    private runAdvance(): void {
        // core measures the epoch on the tick it just finished, so a switch comes once that tick is a full length past the epoch's first. Then
        // the tick number moves, END_EPOCH runs under it in the old epoch, the epoch and its first tick change, and BEGIN_EPOCH and BEGIN_TICK
        // run under that same tick number.
        const switchesEpoch = this.epochLength > 0 && this.currentTick - this.initialTick >= this.epochLength;

        if (switchesEpoch) {
            this.enterNextTick();
            this.endEpoch();
            this.logStore?.finalizeTick(this.currentTick);
            // core sets the prev digests from the post-END_EPOCH ledgers and counts the new tick's transactions before BEGIN_EPOCH runs
            this.ticking.refreshPrevDigests();
            this.tickTxCount = this.txpool.dueCount(this.currentTick);
            this.currentEpoch++;
            this.initialTick = this.currentTick;
            this.beginEpoch();
            this.emit("info", "epoch", `epoch ${this.currentEpoch - 1} → ${this.currentEpoch}`);
        }

        this.runOperation("begin-tick", () => this.runBeginTick(switchesEpoch));
        this.drainMempool();
        // a reply or a timeout changes a query's status here, outside any transaction; its record goes where the notification it causes goes.
        this.logStore?.begin(this.currentTick, LOG_SC_NOTIFICATION);
        try {
            for (const { type, message } of this.deferredEngineLogs.splice(0)) {
                this.logStore?.logMessage(type, message, this.currentEpoch);
            }
            this.processOracleTick();
            // an oc authorization, timeout or delivery also lands between transactions, like core's per-tick engine pass.
            this.oc.pump();
        } finally {
            this.logStore?.end();
        }
        this.deliverOracleNotifications();
        this.endTick();
        this.ticking.finalizeTick();
        this.logStore?.finalizeTick(this.currentTick);
        this.lastFinalizedTick = this.currentTick;
        this.lastFinalizedEpoch = this.currentEpoch;
        this.prunedTransactionIds.push(...this.txpool.pruneFinalized(this.currentTick, this.historyTicks));
        if (this.prunedTransactionIds.length > MAX_PRUNED_TRANSACTION_IDS) {
            this.prunedTransactionIds = this.prunedTransactionIds.slice(-MAX_PRUNED_TRANSACTION_IDS);
        }
    }

    // A function that aborts or traps fails only its own query: the frame stays in the trace and the node keeps ticking, as it does on core.
    query(slot: number, inputType: number, input?: Uint8Array): Uint8Array {
        this.assertOperational();
        const contract = this.contracts.get(slot);
        const entry = contract?.entries.find((candidate) => candidate.kind === CONTRACT_ENTRY_KIND.FUNCTION && candidate.inputType === inputType);
        if (!contract || !entry) {
            throw new Error(`unknown contract function ${slot}:${inputType}`);
        }

        return contract.invoke(CONTRACT_ENTRY_KIND.FUNCTION, inputType, input);
    }

    // Runs the user procedure only; callers fire POST_INCOMING_TRANSFER first, because core resets the action tracker here and callback money must not count.
    private processTickTransactionContractProcedure(
        slot: number,
        inputType: number,
        input: Uint8Array,
        invocator: Id,
        originator: Id,
        reward: bigint,
    ): Uint8Array {
        const contract = this.contracts.get(slot)!;

        return this.registry.fire(contract, CONTRACT_ENTRY_KIND.PROCEDURE, inputType, input, {
            invocator,
            originator,
            invocationReward: reward,
            entryPoint: EP_USER_PROCEDURE,
        });
    }

    // answers a pending query as an oracle machine would: a reply for success, "oracle unavailable" for unresolvable, which then waits for its timeout.
    resolveOracle(queryId: bigint, reply: Uint8Array, status: number = ORACLE_STATUS.SUCCESS): boolean {
        return this.runOperation(
            "oracle-notification",
            () => {
                const succeeds = status === ORACLE_STATUS.SUCCESS;
                if ((!succeeds && status !== ORACLE_STATUS.UNRESOLVABLE) || (succeeds && reply.length > MAX_ORACLE_REPLY_SIZE)) {
                    return false;
                }

                // the engine returns nothing, so acceptance is read back from the flags it records on the query
                const statusBefore = this.oracleEngine.getOracleQueryStatus(queryId);
                this.processOracleMachineReply(oracleMachineReply(queryId, succeeds ? reply : EMPTY, succeeds ? 0 : ORACLE_FLAG_ORACLE_UNAVAIL));
                const acceptedFlag = succeeds ? ORACLE_FLAG_REPLY_RECEIVED : ORACLE_FLAG_OM_ERROR_FLAGS;
                return statusBefore === ORACLE_STATUS.PENDING && (this.oracleEngine.getOracleQueryStatusFlags(queryId) & acceptedFlag) !== 0;
            },
            { contractErrorsOnly: true },
        );
    }

    oracleQueryStatus(queryId: bigint): number {
        return this.oracleEngine.getOracleQueryStatus(queryId);
    }

    pendingOracleQueries(): {
        queryId: bigint;
        slot: number;
        interfaceIndex: number;
        query: Uint8Array;
    }[] {
        const pendingQueries = [];
        for (const pending of this.oracleEngine.getPendingContractQueries(MAX_SIMULTANEOUS_ORACLE_QUERIES)) {
            const query = new Uint8Array(ORACLE_INTERFACES[pending.interfaceIndex].query.SIZE);
            if (this.oracleEngine.getOracleQuery(pending.queryId, query)) {
                pendingQueries.push({ queryId: pending.queryId, slot: pending.contractIndex, interfaceIndex: pending.interfaceIndex, query });
            }
        }
        return pendingQueries;
    }

    setOracleProvider(provider: ((interfaceIndex: number, query: Uint8Array) => Uint8Array | null) | null): void {
        this.assertOperational();
        this.oracleProvider = provider;
    }

    callFunction(callerSlot: number, calleeIndex: number, inputType: number, input: Uint8Array, originator: Id): { error: number; output: Uint8Array } {
        this.assertOperational();
        const callee = this.contracts.get(calleeIndex);
        if (!callee || calleeIndex >= callerSlot) {
            return { error: CALL_ERROR_CONTRACT_INACTIVE, output: EMPTY };
        }
        if (!this.fees.reserveOk(calleeIndex)) {
            return { error: CALL_ERROR_INSUFFICIENT_FEES, output: EMPTY };
        }
        if (this.callDepth >= NUMBER_OF_CONTRACT_EXECUTION_BUFFERS) {
            return { error: CALL_ERROR_ALLOCATION_FAILED, output: EMPTY };
        }

        this.callDepth++;

        try {
            const invocator = this.contractId(callerSlot);
            // straight to invoke(), not fire(): core never measures a function, so the callee accrues nothing and only the
            // caller's liteCallFunction weight stands in for the call's own overhead.
            const output = callee.invoke(CONTRACT_ENTRY_KIND.FUNCTION, inputType, input, {
                invocator,
                originator,
                invocationReward: 0n,
                entryPoint: EP_USER_FUNCTION,
            });
            return { error: NO_CALL_ERROR, output };
        } catch (error) {
            return this.nestedTrapResult(callee, CONTRACT_ENTRY_KIND.FUNCTION, inputType, error, "contract-function");
        } finally {
            this.callDepth--;
        }
    }

    invokeProcedure(
        callerSlot: number,
        calleeIndex: number,
        inputType: number,
        input: Uint8Array,
        reward: bigint,
        originator: Id,
    ): { error: number; output: Uint8Array } {
        this.assertOperational();
        const callee = this.contracts.get(calleeIndex);
        if (!callee || calleeIndex >= callerSlot) {
            return { error: CALL_ERROR_CONTRACT_INACTIVE, output: EMPTY };
        }
        if (!this.fees.reserveOk(calleeIndex)) {
            return { error: CALL_ERROR_INSUFFICIENT_FEES, output: EMPTY };
        }
        if (this.callDepth >= NUMBER_OF_CONTRACT_EXECUTION_BUFFERS) {
            return { error: CALL_ERROR_ALLOCATION_FAILED, output: EMPTY };
        }

        const transferredReward = this.transferInvocationReward(callerSlot, calleeIndex, reward, originator);

        this.callDepth++;

        try {
            const invocator = this.contractId(callerSlot);
            // transferInvocationReward already fired the callee's POST_INCOMING_TRANSFER for the reward.
            // both sides pay, like core's enclosing __rdtsc span: the caller its liteInvokeProcedure weight, the callee its own time.
            const output = this.processTickTransactionContractProcedure(calleeIndex, inputType, input, invocator, originator, transferredReward);
            return { error: NO_CALL_ERROR, output };
        } catch (error) {
            return this.nestedTrapResult(callee, CONTRACT_ENTRY_KIND.PROCEDURE, inputType, error, "contract-procedure");
        } finally {
            this.callDepth--;
        }
    }

    // A callee that aborted deliberately halts the node; a Wasm trap stays recoverable, and the caller gets NoCallError with a zero-filled output.
    private nestedTrapResult(callee: Contract, kind: number, inputType: number, error: unknown, phase: string): { error: number; output: Uint8Array } {
        if (!(error instanceof ContractExecutionError)) {
            throw error;
        }
        if (error.cause instanceof ContractAbort) {
            // Recorded here rather than in an enclosing runOperation: these entry points are also called directly, with no enclosing operation.
            this.recordFault(error, phase);
            throw error;
        }

        const outputSize = callee.entries.find((entry) => entry.kind === kind && entry.inputType === inputType)?.outputSizeBytes;
        return {
            error: NO_CALL_ERROR,
            output: new Uint8Array(outputSize ?? 0),
        };
    }

    private transferInvocationReward(callerSlot: number, calleeIndex: number, reward: bigint, originator: Id): bigint {
        const callerId = this.contractId(callerSlot);
        if (this.pitDepth > 0 || reward < 0n || reward > MAX_AMOUNT || !this.decreaseEnergy(this.spectrumIndex(callerId), reward)) {
            return 0n;
        }

        const calleeId = this.contractId(calleeIndex);
        this.increaseEnergy(calleeId, reward);
        this.notifyContractOfIncomingTransfer(calleeId, callerId, reward, TRANSFER_TYPE_PROCEDURE_INVOCATION_BY_OTHER_CONTRACT, originator);
        this.logQuTransfer(callerId, calleeId, reward);
        return reward;
    }

    // the epochs a contract exists in, core's constructionEpoch <= epoch < destructionEpoch. A slot nobody described is always active.
    setContractLifetime(slot: number, constructionEpoch: number, destructionEpoch: number): void {
        this.contractLifetimes.set(slot, { constructionEpoch, destructionEpoch });
    }

    isActiveThisEpoch(slot: number): boolean {
        const lifetime = this.contractLifetimes.get(slot);
        return !lifetime || (this.currentEpoch >= lifetime.constructionEpoch && this.currentEpoch < lifetime.destructionEpoch);
    }

    // the error that takes a contract out of service, 0 while it is healthy.
    contractErrorOf(slot: number): number {
        return this.contractErrors.get(slot) ?? (this.fees.isFailed(slot) ? CONTRACT_ERROR_IPO_FAILED : 0);
    }

    // only a node that keeps running after a contract fault has use for the error: a halting one serves nothing past it.
    private noteContractError(error: ContractExecutionError): void {
        let rootCause: unknown = error;
        while (rootCause instanceof ContractExecutionError) {
            rootCause = rootCause.cause;
        }
        const code = rootCause instanceof ContractAbort ? rootCause.code : WASM_TRAP_ERROR_CODE;

        // an abort climbs frame by frame to the root, so every procedure frame it passed through is left errored.
        for (let failure: unknown = error; failure instanceof ContractExecutionError; failure = failure.cause) {
            if (failure.kind !== CONTRACT_ENTRY_KIND.FUNCTION && !this.contractErrors.has(failure.slot)) {
                this.contractErrors.set(failure.slot, code);
            }
        }
    }

    // core's __qpiCallSystemProc: a callback another contract runs for the caller. It skips the fee gate, and a callee that is errored or
    // outside its epochs aborts the caller instead of answering. Null means the callee does not define the procedure.
    private runSystemCallback(
        callbackFlag: number,
        callerSlot: number,
        calleeIndex: number,
        systemProcedure: number,
        input: Uint8Array,
        reward: bigint,
        originator: Id,
    ): Uint8Array | null {
        const callee = this.contracts.get(calleeIndex);
        if (!callee || !callee.hasSysproc(systemProcedure)) {
            return null;
        }

        const callbacksRunningBefore = this.callbacksRunning;
        this.callbacksRunning |= callbackFlag;
        this.callDepth++;

        try {
            const calleeError = this.contractErrorOf(calleeIndex);
            if (calleeError !== 0) {
                throw new ContractAbort(calleeError);
            }
            if (!this.isActiveThisEpoch(calleeIndex)) {
                throw new ContractAbort(CONTRACT_ERROR_CALLEE_INACTIVE);
            }

            const invocationReward = this.transferInvocationReward(callerSlot, calleeIndex, reward, originator);

            return this.registry.fire(callee, CONTRACT_ENTRY_KIND.SYSPROC, systemProcedure, input, {
                invocator: this.contractId(callerSlot),
                originator,
                invocationReward,
                entryPoint: systemProcedure,
            });
        } finally {
            this.callDepth--;
            this.callbacksRunning = callbacksRunningBefore;
        }
    }

    private shareholderCallbackRefused(callerSlot: number, calleeIndex: number, reward: bigint): boolean {
        return (
            (this.callbacksRunning & CALLBACK_SHAREHOLDER_PROPOSAL_AND_VOTING) !== 0 ||
            calleeIndex === callerSlot ||
            calleeIndex === 0 ||
            calleeIndex >= this.contractCount ||
            reward < 0n ||
            this.callDepth >= NUMBER_OF_CONTRACT_EXECUTION_BUFFERS
        );
    }

    setShareholderProposal(callerSlot: number, calleeIndex: number, proposal: Uint8Array, reward: bigint, originator: Id): number {
        this.assertOperational();
        if (this.shareholderCallbackRefused(callerSlot, calleeIndex, reward)) {
            return INVALID_PROPOSAL_INDEX;
        }

        const output = this.runSystemCallback(
            CALLBACK_SHAREHOLDER_PROPOSAL_AND_VOTING,
            callerSlot,
            calleeIndex,
            SYSTEM_PROCEDURES.SET_SHAREHOLDER_PROPOSAL,
            proposal,
            reward,
            originator,
        );
        if (!output) {
            return INVALID_PROPOSAL_INDEX;
        }

        return output.length >= 2 ? new DataView(output.buffer, output.byteOffset, output.byteLength).getUint16(0, true) : 0;
    }

    setShareholderVotes(callerSlot: number, calleeIndex: number, vote: Uint8Array, reward: bigint, originator: Id): number {
        this.assertOperational();
        if (this.shareholderCallbackRefused(callerSlot, calleeIndex, reward)) {
            return 0;
        }

        const output = this.runSystemCallback(
            CALLBACK_SHAREHOLDER_PROPOSAL_AND_VOTING,
            callerSlot,
            calleeIndex,
            SYSTEM_PROCEDURES.SET_SHAREHOLDER_VOTES,
            vote,
            reward,
            originator,
        );

        return output && output.length >= 1 ? output[0] : 0;
    }

    procedure(slot: number, inputType: number, input?: Uint8Array, options: ProcedureCallOptions = {}): Uint8Array {
        this.assertOperational();
        const contract = this.contracts.get(slot);
        const entry = contract?.entries.find((candidate) => candidate.kind === CONTRACT_ENTRY_KIND.PROCEDURE && candidate.inputType === inputType);
        if (!contract || !entry) {
            throw new Error(`unknown contract procedure ${slot}:${inputType}`);
        }

        const reward = options.reward ?? 0n;
        const invocator = options.invocator ?? ZERO32;
        const originator = options.originator ?? invocator;

        if (!this.fees.reserveOk(slot)) {
            return EMPTY;
        }

        return this.runOperation(
            "contract-procedure",
            () => {
                // like core's test harness: the reward comes out of the invocator, and a caller who cannot pay does not get the procedure run
                if (options.transferReward !== false) {
                    if (reward > 0n) {
                        if (!this.transferBalance(invocator, this.contractId(slot), reward)) {
                            return EMPTY;
                        }
                        this.notifyContractOfIncomingTransfer(this.contractId(slot), invocator, reward, TRANSFER_TYPE_PROCEDURE_TRANSACTION);
                    } else {
                        // core's harness credits the contract even with nothing, which creates its spectrum record
                        this.increaseEnergy(this.contractId(slot), 0n);
                    }
                }

                return this.processTickTransactionContractProcedure(slot, inputType, input ?? new Uint8Array(0), invocator, originator, reward);
            },
            { contractErrorsOnly: true },
        );
    }

    processTickTransaction(
        source: Id,
        destination: Id,
        amount: bigint,
        inputType: number,
        payload: Uint8Array,
        txId: string,
        digest: Uint8Array = ZERO32,
    ): { moneyFlew: boolean } {
        this.assertOperational();
        if (this.isContractAddress(source)) {
            throw new Error("contract addresses cannot sign transactions");
        }
        if (this.txpool.txByHash(txId)) {
            throw new Error(`duplicate transaction ${txId}`);
        }
        if (amount < 0n || amount > MAX_AMOUNT) {
            throw new Error(`invalid transaction amount ${amount}`);
        }
        if (payload.length > MAX_INPUT_SIZE) {
            throw new Error(`transaction input exceeds ${MAX_INPUT_SIZE} bytes`);
        }

        const tick = this.currentTick;
        const txIndex = this.txpool.tickTransactions(tick).length;
        if (txIndex >= TXS_PER_TICK) {
            throw new Error(`tick ${tick} already has ${TXS_PER_TICK} transactions`);
        }

        return this.runOperation(
            "transaction",
            () => {
                this.logStore?.begin(this.nextLogTick(), txIndex);
                try {
                    const sourceIndex = this.spectrumIndex(source);
                    const slot = this.contractSlotOf(destination);
                    let moneyFlew = false;

                    if (this.transferBalance(source, destination, amount)) {
                        if (amount > 0n) {
                            moneyFlew = true;
                        }

                        if (slot >= 0) {
                            const contract = this.contracts.get(slot)!;
                            const isProcedure = contract.entries.some((entry) => entry.kind === CONTRACT_ENTRY_KIND.PROCEDURE && entry.inputType === inputType);

                            // outside its epochs a contract runs nothing and the amount stays where it landed, as on core.
                            if (!this.isActiveThisEpoch(slot)) {
                                this.emit("warn", "tx", `slot ${slot} is outside its epochs — tx it=${inputType} skipped`);
                            } else if (!this.fees.reserveOk(slot) || this.contractErrorOf(slot) !== 0) {
                                // a dormant or errored contract takes no transaction at all — the amount goes back and neither the procedure nor the callback runs.
                                if (amount > 0n) {
                                    this.transferBalance(destination, source, amount);
                                }
                                moneyFlew = false;

                                const reason = this.fees.reserveOk(slot) ? `in error state ${this.contractErrorOf(slot)}` : "dormant";
                                this.emit("warn", "fee", `slot ${slot} ${reason} — tx it=${inputType} skipped${amount > 0n ? `, refunded ${amount}` : ""}`);
                            } else if (isProcedure) {
                                if (amount > 0n) {
                                    this.notifyContractOfIncomingTransfer(destination, source, amount, TRANSFER_TYPE_PROCEDURE_TRANSACTION);
                                }

                                // moneyFlew mirrors core's action tracker, which starts at the user procedure: what the callback moved is already past.
                                const sourceBalanceAfterCallback = this.energy(sourceIndex);
                                this.processTickTransactionContractProcedure(slot, inputType, payload, source, source, amount);
                                moneyFlew = this.energy(sourceIndex) - sourceBalanceAfterCallback - amount !== 0n;
                            } else if (amount > 0n) {
                                this.notifyContractOfIncomingTransfer(destination, source, amount, TRANSFER_TYPE_STANDARD_TRANSACTION);
                            }
                        }
                    }

                    this.emit("info", "tx", `tx → ${slot >= 0 ? `slot ${slot}` : "user"} it=${inputType} amount=${amount} moneyFlew=${moneyFlew}`);
                    this.txpool.record({
                        txId,
                        tick,
                        source: this.key(source),
                        dest: this.key(destination),
                        amount,
                        inputType,
                        moneyFlew,
                        digest,
                        statusRecorded: sourceIndex >= 0,
                    });
                    return { moneyFlew };
                } finally {
                    this.logStore?.end();
                }
            },
            { txId },
        );
    }

    // Queue future transactions in mempool mode; otherwise apply them immediately.
    enqueueTx(
        scheduledTick: number,
        source: Id,
        destination: Id,
        amount: bigint,
        inputType: number,
        payload: Uint8Array,
        txId: string,
        digest: Uint8Array = ZERO32,
    ): { moneyFlew: boolean; queued: boolean } {
        this.assertOperational();
        if (this.txpool.has(txId)) {
            throw new Error(`duplicate transaction ${txId}`);
        }

        if (!this.mempoolMode || scheduledTick <= this.currentTick) {
            const result = this.processTickTransaction(source, destination, amount, inputType, payload, txId, digest);

            return { moneyFlew: result.moneyFlew, queued: false };
        }

        if (this.txpool.dueCount(scheduledTick) >= TXS_PER_TICK) {
            throw new Error(`tick ${scheduledTick} already has ${TXS_PER_TICK} queued transactions`);
        }

        this.txpool.queue(scheduledTick, {
            source,
            dest: destination,
            amount,
            inputType,
            payload,
            txId,
            digest,
        });

        return { moneyFlew: false, queued: true };
    }

    private drainMempool(): void {
        for (const transaction of this.txpool.takeDue(this.currentTick)) {
            this.processTickTransaction(
                transaction.source,
                transaction.dest,
                transaction.amount,
                transaction.inputType,
                transaction.payload,
                transaction.txId,
                transaction.digest,
            );
        }
    }

    tickTransactions(tick: number): TxRecord[] {
        if (this.terminalFault && tick > this.lastFinalizedTick) {
            return [];
        }

        return this.txpool.tickTransactions(tick);
    }

    txByHash(txId: string): TxRecord | undefined {
        const transaction = this.txpool.txByHash(txId);
        if (this.terminalFault && transaction && transaction.tick > this.lastFinalizedTick) {
            return undefined;
        }

        return transaction;
    }

    txHistoryPruned(tick: number): boolean {
        return this.txpool.isPruned(tick);
    }

    takePrunedTransactionIds(): string[] {
        const ids = this.prunedTransactionIds;
        this.prunedTransactionIds = [];
        return ids;
    }

    digest(slot: number): string {
        return this.registry.digest(slot);
    }

    getCommittee(): Committee {
        return this.ticking.getCommittee();
    }

    quorum(): number {
        return this.ticking.quorum();
    }

    nowMs(): number {
        if (this.clockMode === "real") {
            return (this.tickClockMs ??= Date.now());
        }

        return this.timeBaseMs + this.currentTick * this.tickDuration;
    }

    numberOfEntities(): number {
        return this.spectrum.numberOfEntities;
    }

    // Txs still waiting for their scheduled tick (mempool mode only — otherwise always empty).
    mempoolCounts(): { tick: number; count: number }[] {
        return this.txpool.pendingByTick();
    }

    spectrumInfo(): { totalAmount: bigint; numberOfEntities: number } {
        return {
            totalAmount: this.spectrum.totalAmount(),
            numberOfEntities: this.spectrum.numberOfEntities,
        };
    }

    txCount(): number {
        return this.txpool.size;
    }

    getComputerDigest(): Uint8Array {
        return this.registry.getComputerDigest();
    }

    getSpectrumDigest(): Uint8Array {
        return this.spectrum.getSpectrumDigest();
    }

    getUniverseDigest(): Uint8Array {
        return this.assets.getUniverseDigest();
    }

    universeProofOwned(ownerId: Id) {
        return this.assets.universeProofOwned(ownerId);
    }

    universeProofPossessed(possessorId: Id) {
        return this.assets.universeProofPossessed(possessorId);
    }

    universeProofAt(index: number) {
        return this.assets.universeProofAt(index);
    }

    universeProofIssuances(filter: AssetIssuanceFilter = {}) {
        return this.assets.universeProofIssuances(filter);
    }

    universeProofOwnerships(filter: AssetOwnershipFilter) {
        return this.assets.universeProofOwnerships(filter);
    }

    universeProofPossessions(filter: AssetPossessionFilter) {
        return this.assets.universeProofPossessions(filter);
    }

    spectrumProof(id: Id): {
        record: Uint8Array;
        index: number;
        siblings: Uint8Array[];
    } {
        return this.spectrum.spectrumProof(id);
    }

    tickRecord(tick: number): TickRecord | undefined {
        return tick <= this.lastFinalizedTick ? this.ticking.tickRecord(tick) : undefined;
    }

    tickData(tick: number): TickData | undefined {
        return tick <= this.lastFinalizedTick ? this.ticking.tickData(tick) : undefined;
    }

    alignedVotes(tick = this.currentTick): number {
        return tick <= this.lastFinalizedTick ? this.ticking.alignedVotes(tick) : 0;
    }

    signedComputorList(slotCount?: number): Uint8Array {
        return this.ticking.signedComputorList(slotCount);
    }
}
