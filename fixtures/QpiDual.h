// Deterministic compiler/runtime parity driver. The same source is compiled by
// Qinit and Clang, then deployed to the virtual node and core-lite.
using namespace QPI;

struct QpiDualLowBitHash
{
    static uint64 hash(const uint64& key)
    {
        return key & 1ull;
    }
};

struct QpiDual2 {};

struct QpiDual : public ContractBase
{
    struct StateData
    {
        Array<uint64, 8> arrayValues;
        BitArray<128> bits;
        HashMap<uint64, uint64, 32, QpiDualLowBitHash> values;
        HashSet<uint64, 32, QpiDualLowBitHash> seen;
        Collection<uint64, 32> queue;
        LinkedList<uint64, 16> list;
        uint128 wide;
        id hash;
        uint64 checksum;
        uint64 flags;
        uint64 pitCount;
        uint64 calleeValue;
        uint64 calleeCalls;
        uint64 nestedTrapError;
        uint64 nestedAfterHealthy;
        uint64 nestedCalls;
        uint64 recoveries;
        uint64 runs;
        uint64 initialized;
        uint64 cheatFlags;
        id selfPitOriginator;
        sint64 burnRemaining;
        sint64 burnSelfDelta;
        sint64 burnTargetDelta;
        uint64 burns;
        sint64 rightsReleaseFee;
        sint64 rightsAcquireFee;
        sint64 rightsManagedAfter;
    };

    struct CalleeRead_input {};
    struct CalleeRead_output
    {
        uint64 value;
        uint64 calls;
        uint64 initialized;
    };
    struct CalleeAdd_input { uint64 amount; };
    struct CalleeAdd_output { uint64 value; };
    struct CalleeFailAfterWrite_input
    {
        uint64 amount;
        sint64 divisor;
    };
    struct CalleeFailAfterWrite_output { sint64 quotient; };
    struct CalleeObserve_input {};
    struct CalleeObserve_output
    {
        uint64 tick;
        uint64 epoch;
        id originator;
        id invocator;
    };
    struct CalleeWarp_input { uint64 ticks; };
    struct CalleeWarp_output {};

    struct Run_input
    {
        uint64 seed;
        uint64 expectedSelfIndex;
    };
    struct Run_output {};
    struct Run_locals
    {
        id expectedSelf;
        id pov;
        uint128 a;
        uint128 b;
        uint64 i;
        uint64 j;
        uint64 key;
        uint64 value;
        uint64 valid;
        uint64 rootValue;
        uint64 root;
        uint64 rootBit;
        sint64 index;
        CalleeRead_input readInput;
        CalleeRead_output before;
        CalleeRead_output after;
        CalleeAdd_input addInput;
        CalleeAdd_output addOutput;
    };

    struct Read_input {};
    struct Read_output
    {
        uint64 checksum;
        uint64 flags;
        uint64 pitCount;
        uint64 mapPopulation;
        uint64 setPopulation;
        uint64 collectionPopulation;
        uint64 listPopulation;
        uint64 calleeValue;
        uint64 calleeCalls;
        uint64 nestedTrapError;
        uint64 nestedAfterHealthy;
        uint64 nestedCalls;
        uint64 recoveries;
        uint64 runs;
        uint64 initialized;
    };

    struct Recover_input
    {
        uint64 failedAmount;
        uint64 healthyAmount;
        sint64 divisor;
    };
    struct Recover_output
    {
        uint64 trapError;
        uint64 healthyError;
        uint64 before;
        uint64 afterTrap;
        uint64 afterHealthy;
        uint64 calls;
    };
    struct Recover_locals
    {
        CalleeRead_input readInput;
        CalleeRead_output before;
        CalleeRead_output afterTrap;
        CalleeRead_output afterHealthy;
        CalleeFailAfterWrite_input failedInput;
        CalleeFailAfterWrite_output failedOutput;
        CalleeAdd_input healthyInput;
        CalleeAdd_output healthyOutput;
    };

    struct Cheat_input { uint64 expectedTick; };
    struct Cheat_output { uint64 flags; };
    struct Cheat_locals
    {
        id who;
        id entryOriginator;
        id entryInvocator;
        sint64 entryReward;
        uint64 entryTick;
        uint64 entryEpoch;
        sint64 issuedBefore;
        sint64 issuedDuring;
        CalleeObserve_input observeInput;
        CalleeObserve_output observed;
        CalleeWarp_input warpInput;
        CalleeWarp_output warpOutput;
    };

    INITIALIZE()
    {
        state.mut().initialized = 0x51494E4954574153ull;
    }

    POST_INCOMING_TRANSFER()
    {
        state.mut().pitCount++;
        if (qpi.invocator() == SELF)
        {
            state.mut().selfPitOriginator = qpi.originator();
        }
    }

    PUBLIC_PROCEDURE_WITH_LOCALS(Run)
    {
        {
            CALL_OTHER_CONTRACT_FUNCTION(
                QpiDualCallee,
                Read,
                locals.readInput,
                locals.before);
        }
        locals.addInput.amount = input.seed & 255;
        {
            INVOKE_OTHER_CONTRACT_PROCEDURE(
                QpiDualCallee,
                Add,
                locals.addInput,
                locals.addOutput,
                0);
        }
        {
            CALL_OTHER_CONTRACT_FUNCTION(
                QpiDualCallee,
                Read,
                locals.readInput,
                locals.after);
        }

        state.mut().arrayValues.setAll(input.seed);
        state.mut().arrayValues.set(input.seed & 7, input.seed + 99);
        state.mut().bits.setAll(false);
        state.mut().bits.set(input.seed & 127, true);
        state.mut().bits.set((input.seed + 65) & 127, true);
        state.mut().values.reset();
        state.mut().seen.reset();
        state.mut().queue.reset();
        state.mut().list.reset();
        state.mut().checksum = 0;
        state.mut().flags = 0;

        locals.expectedSelf = id(input.expectedSelfIndex, 0, 0, 0);
        if (SELF_INDEX == input.expectedSelfIndex)
        {
            state.mut().flags |= 1;
        }
        if (SELF == locals.expectedSelf)
        {
            state.mut().flags |= 2;
        }
        if (qpi.invocator() != NULL_ID && qpi.invocationReward() == 2)
        {
            state.mut().flags |= 4;
        }

        locals.pov = id(input.seed, input.seed + 1, input.seed + 2, input.seed + 3);
        for (locals.i = 0; locals.i < 24; locals.i++)
        {
            state.mut().values.set(locals.i, input.seed + locals.i * 17);
            state.mut().seen.add(locals.i);
            state.mut().queue.add(locals.pov, input.seed ^ locals.i, (sint64)(locals.i * 3));
            if (locals.i < 12)
            {
                state.mut().list.addTail(input.seed + locals.i);
            }
        }

        for (locals.i = 0; locals.i < 8; locals.i++)
        {
            state.mut().values.removeByKey(locals.i * 2);
            state.mut().seen.remove(locals.i * 2);
            locals.index = state.get().queue.headIndex(locals.pov);
            if (locals.index >= 0)
            {
                state.mut().queue.remove(locals.index);
            }
        }
        state.mut().values.cleanupIfNeeded(0);
        state.mut().seen.cleanupIfNeeded(0);
        state.mut().queue.cleanupIfNeeded(0);

        locals.valid = 1;
        if (state.get().values.population() != 16 || state.get().seen.population() != 16)
        {
            locals.valid = 0;
        }
        locals.j = 0;
        locals.index = state.get().values.nextElementIndex(-1);
        while (locals.index >= 0)
        {
            locals.value = state.get().values.key(locals.index);
            if (locals.value >= 24
                || (locals.value < 16 && (locals.value & 1) == 0)
                || state.get().values.value(locals.index) != input.seed + locals.value * 17)
            {
                locals.valid = 0;
            }
            locals.j++;
            locals.index = state.get().values.nextElementIndex(locals.index);
        }
        if (locals.j != 16)
        {
            locals.valid = 0;
        }
        locals.j = 0;
        locals.index = state.get().seen.nextElementIndex(-1);
        while (locals.index >= 0)
        {
            locals.value = state.get().seen.key(locals.index);
            if (locals.value >= 24 || (locals.value < 16 && (locals.value & 1) == 0))
            {
                locals.valid = 0;
            }
            locals.j++;
            locals.index = state.get().seen.nextElementIndex(locals.index);
        }
        if (locals.j != 16)
        {
            locals.valid = 0;
        }
        if (locals.valid)
        {
            state.mut().flags |= 8;
        }

        locals.valid = 1;
        for (locals.i = 0; locals.i < 128; locals.i++)
        {
            locals.key = ((locals.i & 7) << 1) + 1;
            if (state.mut().values.removeByKey(locals.key) < 0
                || state.mut().seen.remove(locals.key) < 0)
            {
                locals.valid = 0;
            }
            if (locals.i & 1)
            {
                state.mut().values.cleanup();
                state.mut().seen.cleanup();
            }
            else
            {
                state.mut().seen.cleanup();
                state.mut().values.cleanup();
            }
            if (state.get().values.population() != 15 || state.get().seen.population() != 15)
            {
                locals.valid = 0;
            }
            locals.j = 0;
            locals.index = state.get().values.nextElementIndex(-1);
            while (locals.index >= 0)
            {
                locals.value = state.get().values.key(locals.index);
                if (locals.value >= 24
                    || (locals.value < 16 && (locals.value & 1) == 0)
                    || locals.value == locals.key
                    || state.get().values.value(locals.index) != input.seed + locals.value * 17)
                {
                    locals.valid = 0;
                }
                locals.j++;
                locals.index = state.get().values.nextElementIndex(locals.index);
            }
            if (locals.j != 15)
            {
                locals.valid = 0;
            }
            locals.j = 0;
            locals.index = state.get().seen.nextElementIndex(-1);
            while (locals.index >= 0)
            {
                locals.value = state.get().seen.key(locals.index);
                if (locals.value >= 24
                    || (locals.value < 16 && (locals.value & 1) == 0)
                    || locals.value == locals.key)
                {
                    locals.valid = 0;
                }
                locals.j++;
                locals.index = state.get().seen.nextElementIndex(locals.index);
            }
            if (locals.j != 15)
            {
                locals.valid = 0;
            }
            if (state.mut().values.set(locals.key, input.seed + locals.key * 17) < 0
                || state.mut().seen.add(locals.key) < 0
                || state.get().values.population() != 16
                || state.get().seen.population() != 16)
            {
                locals.valid = 0;
            }
            locals.j = 0;
            locals.index = state.get().values.nextElementIndex(-1);
            while (locals.index >= 0)
            {
                locals.value = state.get().values.key(locals.index);
                if (locals.value >= 24
                    || (locals.value < 16 && (locals.value & 1) == 0)
                    || state.get().values.value(locals.index) != input.seed + locals.value * 17)
                {
                    locals.valid = 0;
                }
                locals.j++;
                locals.index = state.get().values.nextElementIndex(locals.index);
            }
            if (locals.j != 16)
            {
                locals.valid = 0;
            }
            locals.j = 0;
            locals.index = state.get().seen.nextElementIndex(-1);
            while (locals.index >= 0)
            {
                locals.value = state.get().seen.key(locals.index);
                if (locals.value >= 24 || (locals.value < 16 && (locals.value & 1) == 0))
                {
                    locals.valid = 0;
                }
                locals.j++;
                locals.index = state.get().seen.nextElementIndex(locals.index);
            }
            if (locals.j != 16)
            {
                locals.valid = 0;
            }
        }
        if (locals.valid)
        {
            state.mut().flags |= 16;
        }

        locals.index = state.get().list.headIndex();
        if (locals.index >= 0)
        {
            state.mut().list.remove(locals.index);
        }
        locals.index = state.get().list.headIndex();
        if (locals.index >= 0)
        {
            state.mut().list.replace(locals.index, input.seed + 999);
        }

        if (locals.before.initialized == 0x43414C4C45455741ull
            && locals.after.calls == locals.before.calls + 1
            && locals.after.value == locals.before.value + locals.addInput.amount
            && locals.addOutput.value == locals.after.value)
        {
            state.mut().flags |= 32;
        }
        state.mut().calleeValue = locals.after.value;
        state.mut().calleeCalls = locals.after.calls;

        locals.a = uint128(input.seed + 7, 0xfffffffffffffff0ull - input.seed);
        locals.b = uint128(0, (input.seed & 255ull) + 3);
        locals.a = ((locals.a * locals.b) + (uint128)17) << (uint128)5;
        state.mut().wide = div<uint128>(locals.a, locals.b);
        state.mut().hash = qpi.K12(input.seed);

        locals.index = state.get().values.nextElementIndex(-1);
        while (locals.index >= 0)
        {
            state.mut().checksum += state.get().values.key(locals.index);
            state.mut().checksum += state.get().values.value(locals.index);
            locals.index = state.get().values.nextElementIndex(locals.index);
        }
        state.mut().checksum += state.get().arrayValues.get(input.seed & 7);
        state.mut().checksum += state.get().bits.get(input.seed & 127) ? 1 : 0;
        state.mut().checksum += state.get().seen.population();
        state.mut().checksum += state.get().queue.population(locals.pov);
        state.mut().checksum += state.get().list.population();
        state.mut().checksum += state.get().wide.low;
        state.mut().checksum += state.get().wide.high;
        state.mut().checksum += QPI::smul(input.seed, 33ull);
        state.mut().checksum += QPI::sadd(input.seed, 44ull);
        state.mut().checksum += input.seed > 55ull ? input.seed : 55ull;
        state.mut().checksum += input.seed < 66ull ? input.seed : 66ull;
        locals.rootValue = input.seed * input.seed;
        locals.root = 0;
        locals.rootBit = 1ull << 62;
        while (locals.rootBit > locals.rootValue)
        {
            locals.rootBit >>= 2;
        }
        while (locals.rootBit != 0)
        {
            if (locals.rootValue >= locals.root + locals.rootBit)
            {
                locals.rootValue -= locals.root + locals.rootBit;
                locals.root = (locals.root >> 1) + locals.rootBit;
            }
            else
            {
                locals.root >>= 1;
            }
            locals.rootBit >>= 2;
        }
        state.mut().checksum += locals.root;
        state.mut().checksum += state.get().calleeValue;

        qpi.transfer(locals.pov, 1);
        state.mut().runs++;
    }

    PUBLIC_FUNCTION(Read)
    {
        output.checksum = state.get().checksum;
        output.flags = state.get().flags;
        output.pitCount = state.get().pitCount;
        output.mapPopulation = state.get().values.population();
        output.setPopulation = state.get().seen.population();
        output.collectionPopulation = state.get().queue.population();
        output.listPopulation = state.get().list.population();
        output.calleeValue = state.get().calleeValue;
        output.calleeCalls = state.get().calleeCalls;
        output.nestedTrapError = state.get().nestedTrapError;
        output.nestedAfterHealthy = state.get().nestedAfterHealthy;
        output.nestedCalls = state.get().nestedCalls;
        output.recoveries = state.get().recoveries;
        output.runs = state.get().runs;
        output.initialized = state.get().initialized;
    }

    PUBLIC_PROCEDURE_WITH_LOCALS(Recover)
    {
        CALL_OTHER_CONTRACT_FUNCTION(
            QpiDualCallee,
            Read,
            locals.readInput,
            locals.before);

        locals.failedInput.amount = input.failedAmount;
        locals.failedInput.divisor = input.divisor;
        INVOKE_OTHER_CONTRACT_PROCEDURE_E(
            QpiDualCallee,
            FailAfterWrite,
            locals.failedInput,
            locals.failedOutput,
            0,
            trapError);

        CALL_OTHER_CONTRACT_FUNCTION_E(
            QpiDualCallee,
            Read,
            locals.readInput,
            locals.afterTrap,
            readAfterTrapError);

        locals.healthyInput.amount = input.healthyAmount;
        INVOKE_OTHER_CONTRACT_PROCEDURE_E(
            QpiDualCallee,
            Add,
            locals.healthyInput,
            locals.healthyOutput,
            0,
            healthyError);

        CALL_OTHER_CONTRACT_FUNCTION_E(
            QpiDualCallee,
            Read,
            locals.readInput,
            locals.afterHealthy,
            readAfterHealthyError);

        state.mut().nestedTrapError = trapError;
        state.mut().nestedAfterHealthy = locals.afterHealthy.value;
        state.mut().nestedCalls = locals.afterHealthy.calls;
        state.mut().recoveries++;

        output.trapError = trapError;
        output.healthyError = healthyError;
        output.before = locals.before.value;
        output.afterTrap = locals.afterTrap.value;
        output.afterHealthy = locals.afterHealthy.value;
        output.calls = locals.afterHealthy.calls;
    }

    // each check sets a flag instead of asserting, since an abort in a procedure halts core. All nine set is 0x1ff.
    PUBLIC_PROCEDURE_WITH_LOCALS(Cheat)
    {
        // per slot, so the TS and Clang drivers on one node issue different assets.
        locals.who = id(SELF_INDEX, 0x5052414E4B, 0, 0);
        locals.entryTick = qpi.tick();
        locals.entryEpoch = qpi.epoch();
        locals.entryOriginator = qpi.originator();
        locals.entryInvocator = qpi.invocator();
        locals.entryReward = qpi.invocationReward();
        if (locals.entryTick == input.expectedTick)
        {
            output.flags |= 1;
        }

        CC_WARP_TICK(10);
        {
            CALL_OTHER_CONTRACT_FUNCTION(
                QpiDualCallee,
                Observe,
                locals.observeInput,
                locals.observed);
        }
        if (qpi.tick() == locals.entryTick + 10 && locals.observed.tick == locals.entryTick + 10)
        {
            output.flags |= 2;
        }

        locals.warpInput.ticks = 5;
        {
            INVOKE_OTHER_CONTRACT_PROCEDURE(
                QpiDualCallee,
                Warp,
                locals.warpInput,
                locals.warpOutput,
                0);
        }
        if (qpi.tick() == locals.entryTick + 15)
        {
            output.flags |= 4;
        }

        CC_WARP_EPOCH(1);
        {
            CALL_OTHER_CONTRACT_FUNCTION(
                QpiDualCallee,
                Observe,
                locals.observeInput,
                locals.observed);
        }
        if (qpi.epoch() == locals.entryEpoch + 1
            && locals.observed.epoch == locals.entryEpoch + 1
            && locals.observed.tick == locals.entryTick + 15)
        {
            output.flags |= 8;
        }

        // "PRANK": only the issuer or the invocator may issue, so this succeeds only once the prank names the issuer.
        locals.issuedBefore = qpi.issueAsset(0x4B4E415250ull, locals.who, 0, 1, 0);
        CC_PRANK(locals.who, 9);
        if (qpi.invocator() == locals.who && qpi.originator() == locals.who && qpi.invocationReward() == 9)
        {
            output.flags |= 16;
        }

        {
            CALL_OTHER_CONTRACT_FUNCTION(
                QpiDualCallee,
                Observe,
                locals.observeInput,
                locals.observed);
        }
        if (locals.observed.originator == locals.who && locals.observed.invocator == SELF)
        {
            output.flags |= 32;
        }

        locals.issuedDuring = qpi.issueAsset(0x4B4E415250ull, locals.who, 0, 1, 0);
        if (locals.issuedBefore == 0 && locals.issuedDuring == 1)
        {
            output.flags |= 64;
        }

        qpi.transfer(SELF, 1);
        if (state.get().selfPitOriginator == locals.who)
        {
            output.flags |= 128;
        }
        // cleared so the TS and Clang drivers end with identical state.
        state.mut().selfPitOriginator = NULL_ID;

        CC_UNPRANK();
        if (qpi.invocator() == locals.entryInvocator
            && qpi.originator() == locals.entryOriginator
            && qpi.invocationReward() == locals.entryReward)
        {
            output.flags |= 256;
        }

        state.mut().cheatFlags = output.flags;
    }

    struct Burn_input
    {
        sint64 amount;
        uint64 burnedFor;
    };
    struct Burn_output
    {
        sint64 remaining;
        sint64 selfDelta;
        sint64 targetDelta;
    };
    struct Burn_locals
    {
        sint64 selfBefore;
        sint64 targetBefore;
    };

    // both reserve reads sit inside one invocation, so no execution fee lands between them.
    PUBLIC_PROCEDURE_WITH_LOCALS(Burn)
    {
        locals.selfBefore = qpi.queryFeeReserve(SELF_INDEX);
        locals.targetBefore = qpi.queryFeeReserve((uint32)input.burnedFor);
        output.remaining = qpi.burn(input.amount, (uint32)input.burnedFor);
        output.selfDelta = qpi.queryFeeReserve(SELF_INDEX) - locals.selfBefore;
        output.targetDelta = qpi.queryFeeReserve((uint32)input.burnedFor) - locals.targetBefore;

        state.mut().burnRemaining = output.remaining;
        state.mut().burnSelfDelta += output.selfDelta;
        state.mut().burnTargetDelta += output.targetDelta;
        state.mut().burns++;
    }

    struct Rights_input { uint64 calleeIndex; };
    struct Rights_output
    {
        sint64 issued;
        sint64 releaseFee;
        sint64 managedByCallee;
        sint64 acquireFee;
        sint64 managedBySelf;
        sint64 transferRemaining;
    };
    struct Rights_locals { Asset asset; };

    // approves a release back to this contract, so the callee's nested release is stopped by the guard and by nothing else.
    PRE_ACQUIRE_SHARES()
    {
        output.allowTransfer = true;
    }

    // "RIGHTS": released to the callee for a fee of 5, acquired back for 7, both under an offer of 10.
    PUBLIC_PROCEDURE_WITH_LOCALS(Rights)
    {
        locals.asset.issuer = SELF;
        locals.asset.assetName = 0x535448474952ull;
        output.issued = qpi.issueAsset(locals.asset.assetName, SELF, 0, 100, 0);
        output.releaseFee = qpi.releaseShares(locals.asset, SELF, SELF, 40, (uint16)input.calleeIndex, (uint16)input.calleeIndex, 10);
        output.managedByCallee =
            qpi.numberOfPossessedShares(locals.asset.assetName, SELF, SELF, SELF, (uint16)input.calleeIndex, (uint16)input.calleeIndex);
        output.acquireFee = qpi.acquireShares(locals.asset, SELF, SELF, 40, (uint16)input.calleeIndex, (uint16)input.calleeIndex, 10);
        output.managedBySelf = qpi.numberOfPossessedShares(locals.asset.assetName, SELF, SELF, SELF, SELF_INDEX, SELF_INDEX);
        // what the source still holds after 30 of the 100 leave it.
        output.transferRemaining = qpi.transferShareOwnershipAndPossession(locals.asset.assetName, SELF, SELF, SELF, 30, id(SELF_INDEX, 0x5348415245, 0, 0));

        state.mut().rightsReleaseFee = output.releaseFee;
        state.mut().rightsAcquireFee = output.acquireFee;
        state.mut().rightsManagedAfter = output.managedBySelf;
    }

    struct Dividend_input { uint64 calleeIndex; };
    struct Dividend_output
    {
        sint64 notIssued;
        sint64 paid;
    };
    struct Dividend_locals { Asset asset; };

    // a dividend of an asset nobody issued moves nothing; one of the shares Rights issued reaches the callee with their name on it.
    PUBLIC_PROCEDURE_WITH_LOCALS(Dividend)
    {
        locals.asset.issuer = SELF;
        locals.asset.assetName = 0x454E4F4Eull;
        output.notIssued = qpi.payDividend(id(input.calleeIndex, 0, 0, 0), 3, locals.asset);
        locals.asset.assetName = 0x535448474952ull;
        output.paid = qpi.payDividend(id(input.calleeIndex, 0, 0, 0), 3, locals.asset);
    }

    REGISTER_USER_FUNCTIONS_AND_PROCEDURES()
    {
        REGISTER_USER_PROCEDURE(Run, 1);
        REGISTER_USER_PROCEDURE(Recover, 2);
        REGISTER_USER_PROCEDURE(Cheat, 3);
        REGISTER_USER_FUNCTION(Read, 1);
        REGISTER_USER_PROCEDURE(Burn, 4);
        REGISTER_USER_PROCEDURE(Rights, 5);
        REGISTER_USER_PROCEDURE(Dividend, 6);
    }
};
