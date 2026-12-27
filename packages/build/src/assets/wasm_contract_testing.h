#pragma once

#include <algorithm>
#include <ctime>
#include <map>
#include <ostream>
#include <set>
#include <vector>
#if __has_include("platform/common_types.h")
#include "platform/common_types.h"
#else
typedef wchar_t CHAR16;
#endif

// Routes core-lite ContractTesting helpers to Qinit's "thost" imports.

// ---- thost import declarations (module "thost", names fixed by runContractTesting) ----

#define QBCT_IMPORT(n) __attribute__((import_module("thost"), import_name(#n)))

extern "C" {
QBCT_IMPORT(q_reset)     void          bq_reset();
QBCT_IMPORT(q_init)      void          bq_init(unsigned int idx);
// the dispatches return the contract error code, 0 on success: an abort code, WASM_TRAP_ERROR_CODE, or ContractErrorFuncProcUnknown
QBCT_IMPORT(q_invoke)    unsigned int  bq_invoke(unsigned int idx, unsigned int it, const void* in, unsigned int inLen, long long amount, const void* origin32, void* out, unsigned int outCap);
// runs only the procedure: the reward is visible to it but not moved, as in core's QpiContextUserProcedureCall
QBCT_IMPORT(q_call_procedure) unsigned int bq_call_procedure(unsigned int idx, unsigned int it, const void* in, unsigned int inLen, long long amount, const void* origin32, void* out, unsigned int outCap);
QBCT_IMPORT(q_output_size) unsigned int bq_output_size(unsigned int idx, unsigned int isProcedure, unsigned int it);
QBCT_IMPORT(q_input_size) unsigned int bq_input_size(unsigned int idx, unsigned int isProcedure, unsigned int it);
QBCT_IMPORT(q_query)     unsigned int  bq_query(unsigned int idx, unsigned int it, const void* in, unsigned int inLen, void* out, unsigned int outCap);
QBCT_IMPORT(q_sysproc)   unsigned int  bq_sysproc(unsigned int idx, unsigned int sp);
QBCT_IMPORT(q_fund)      void          bq_fund(const void* id32, long long amount);
QBCT_IMPORT(q_balance)   long long     bq_balance(const void* id32);
QBCT_IMPORT(q_fire_pit)  unsigned int  bq_fire_pit(const void* src32, const void* dst32, long long amount, unsigned int type, const void* dividendIssuer32, unsigned long long dividendName);
QBCT_IMPORT(q_issue_asset) long long   bq_issue_asset(const void* issuer32, unsigned long long name, int decimals, long long shares, unsigned long long unit, unsigned int slot);
QBCT_IMPORT(q_shares)    long long     bq_shares(const void* issuer32, unsigned long long assetName);
QBCT_IMPORT(q_universe_count) unsigned int bq_universe_count();
QBCT_IMPORT(q_universe_capacity) unsigned int bq_universe_capacity();
QBCT_IMPORT(q_universe_record) int bq_universe_record(unsigned int position, void* out48);
QBCT_IMPORT(q_universe_write) int bq_universe_write(unsigned int index, const void* record48);
QBCT_IMPORT(q_possessed) long long     bq_possessed(unsigned long long name, const void* issuer32, const void* owner32, const void* possessor32, unsigned int om, unsigned int pm);
QBCT_IMPORT(q_number_of_shares) long long bq_number_of_shares(const void* asset, const void* ownershipSelect, const void* possessionSelect);
QBCT_IMPORT(q_mint_contract_shares) void bq_mint_contract_shares(unsigned long long name, long long shares, unsigned int qxSlot);
QBCT_IMPORT(q_transfer_shares) long long bq_transfer_shares(unsigned long long name, const void* src32, const void* dst32, long long shares, unsigned int qxSlot);
QBCT_IMPORT(q_transfer_holding) long long bq_transfer_holding(unsigned long long name, const void* issuer32, const void* owner32, const void* newOwner32, long long shares, unsigned int mgmt);
QBCT_IMPORT(q_spectrum)  int           bq_spectrum(const void* id32);
QBCT_IMPORT(q_decrease)  unsigned int  bq_decrease(int idx, long long amount);
QBCT_IMPORT(q_energy)    long long     bq_energy(int idx);
QBCT_IMPORT(q_state_size) unsigned int bq_state_size(unsigned int i);
QBCT_IMPORT(q_state_in)   void         bq_state_in(unsigned int i, void* dst, unsigned int len);
QBCT_IMPORT(q_state_addr) unsigned int bq_state_addr(unsigned int i);
QBCT_IMPORT(q_set_computor) void       bq_set_computor(unsigned int i, const void* id32);
QBCT_IMPORT(q_get_fee_reserve) long long bq_get_fee_reserve(unsigned int idx);
QBCT_IMPORT(q_set_fee_reserve) void      bq_set_fee_reserve(unsigned int idx, long long amount);
// core's oracleEngine: every call goes to the engine the contracts run in, so a test and the contract under test see one state
QBCT_IMPORT(q_oracle_reset) void bq_oracle_reset();
QBCT_IMPORT(q_oracle_start_contract_query) long long bq_oracle_start_contract_query(unsigned int contractIndex, unsigned int interfaceIndex, const void* queryData, unsigned int querySize, unsigned int timeoutMillisec, unsigned int notificationProcId);
QBCT_IMPORT(q_oracle_start_contract_subscription) int bq_oracle_start_contract_subscription(unsigned int contractIndex, unsigned int interfaceIndex, const void* queryData, unsigned int querySize, unsigned int notificationPeriodMillisec, unsigned int notificationProcId, unsigned int timestampOffsetInQuery);
QBCT_IMPORT(q_oracle_stop_contract_subscription) unsigned int bq_oracle_stop_contract_subscription(int subscriptionId, unsigned int contractIndex);
QBCT_IMPORT(q_oracle_generate_subscription_queries) void bq_oracle_generate_subscription_queries();
QBCT_IMPORT(q_oracle_process_machine_reply) void bq_oracle_process_machine_reply(const void* replyMessage, unsigned int replyMessageSize);
QBCT_IMPORT(q_oracle_get_reply_commit_tx) unsigned int bq_oracle_get_reply_commit_tx(void* txBuffer, unsigned int computorIdx, unsigned int txScheduleTick, unsigned int startIdx);
QBCT_IMPORT(q_oracle_process_reply_commit_tx) unsigned int bq_oracle_process_reply_commit_tx(const void* transaction);
QBCT_IMPORT(q_oracle_get_reply_reveal_tx) unsigned int bq_oracle_get_reply_reveal_tx(void* txBuffer, unsigned int computorIdx, unsigned int txScheduleTick, unsigned int startIdx);
QBCT_IMPORT(q_oracle_announce_reveal_tx) void bq_oracle_announce_reveal_tx(const void* transaction);
QBCT_IMPORT(q_oracle_process_reply_reveal_tx) unsigned int bq_oracle_process_reply_reveal_tx(const void* transaction, unsigned int txSlotInTickData);
QBCT_IMPORT(q_oracle_process_timeouts) void bq_oracle_process_timeouts();
QBCT_IMPORT(q_oracle_get_notification) unsigned int bq_oracle_get_notification(void* notification);
QBCT_IMPORT(q_oracle_get_query) unsigned int bq_oracle_get_query(long long queryId, void* queryData, unsigned int querySize);
QBCT_IMPORT(q_oracle_get_reply) unsigned int bq_oracle_get_reply(long long queryId, void* replyData, unsigned int replySize);
QBCT_IMPORT(q_oracle_get_query_status) unsigned int bq_oracle_get_query_status(long long queryId);
QBCT_IMPORT(q_oracle_get_query_status_flags) unsigned int bq_oracle_get_query_status_flags(long long queryId);
QBCT_IMPORT(q_oracle_get_pending_contract_queries) unsigned int bq_oracle_get_pending_contract_queries(void* pendingQueries, unsigned int maxCount);
QBCT_IMPORT(q_oracle_get_subscription) unsigned int bq_oracle_get_subscription(int subscriptionId, void* subscription);
QBCT_IMPORT(q_oracle_check_state) void bq_oracle_check_state();
// a procedure a contract registered for notifications, and a call of it as core's notification context makes it
QBCT_IMPORT(q_user_procedure) unsigned int bq_user_procedure(unsigned int procedureId, void* userProcedureData);
QBCT_IMPORT(q_call_notification) unsigned int bq_call_notification(unsigned int contractIndex, unsigned int procedureId, const void* input, unsigned int inputSize);
}

// ---- core's asset universe as a test sees it: assets[i] is the engine's record at index i, read from a mirror of the
// occupied records, and a record the test edited in place (core's QX test rewrites an issuance name) is written back whole
// before the next host call ----
#define EMPTY 0
#define ISSUANCE 1
#define OWNERSHIP 2
#define POSSESSION 3

struct AssetRecord {
    union {
        struct { m256i publicKey; unsigned char type; char name[7]; char numberOfDecimalPlaces; char unitOfMeasurement[7]; } issuance;
        struct { m256i publicKey; unsigned char type; char padding[1]; unsigned short managingContractIndex; unsigned int issuanceIndex; long long numberOfShares; } ownership;
        struct { m256i publicKey; unsigned char type; char padding[1]; unsigned short managingContractIndex; unsigned int ownershipIndex; long long numberOfShares; } possession;
    } varStruct;
};
static_assert(sizeof(AssetRecord) == 48, "AssetRecord must match core's layout");

// the extent of core's assets[] table, as the engine has it
static unsigned long long qbct_universe_capacity() {
    static const unsigned long long capacity = bq_universe_capacity();
    return capacity;
}
#define ASSETS_CAPACITY (qbct_universe_capacity())

// one node per occupied index, so a record keeps its address across reloads as on core's array; `seen` is the last load the flush diffs against
struct QbctSlot {
    AssetRecord live;
    AssetRecord seen;
    unsigned int loaded;
};
static_assert(offsetof(QbctSlot, seen) == sizeof(AssetRecord), "live and seen are zeroed as one span");
static std::map<unsigned int, QbctSlot> qbct_universe;
// one zeroed record stands in for every empty index; a write into it fails the test naming that index
static AssetRecord qbct_universe_spare;
static const AssetRecord qbct_universe_empty = {};
static unsigned int qbct_universe_last_miss = 0;
static bool qbct_universe_used = false;
// bumped after every host call that can touch the universe; a test that has read assets[] gets the mirror reloaded right there, so a held reference stays current as on core
static unsigned int qbct_call_serial = 1;
static unsigned int qbct_mirror_serial = 0;

static inline void qbct_universe_refresh() {
    const unsigned int n = bq_universe_count();
    AssetRecord record;
    for (unsigned int i = 0; i < n; ++i) {
        const unsigned int index = (unsigned int)bq_universe_record(i, &record);
        QbctSlot& slot = qbct_universe[index];
        copyMem(&slot.live, &record, sizeof(AssetRecord));
        copyMem(&slot.seen, &record, sizeof(AssetRecord));
        slot.loaded = qbct_call_serial;
    }
    // a node the engine no longer reports (the universe was reset) reads EMPTY at its old address, as core's zeroed array does
    for (auto& entry : qbct_universe) if (entry.second.loaded != qbct_call_serial) setMem(&entry.second, sizeof(AssetRecord) * 2, 0);
    qbct_mirror_serial = qbct_call_serial;
}

static inline void qbct_universe_reload() {
    ++qbct_call_serial;
    if (qbct_universe_used) qbct_universe_refresh();
}

// reported through gtest, which is declared further down
static void qbct_universe_overflow(unsigned int index);

static inline bool qbct_universe_same(const AssetRecord& a, const AssetRecord& b) {
    const unsigned char* x = (const unsigned char*)&a;
    const unsigned char* y = (const unsigned char*)&b;
    for (unsigned int k = 0; k < sizeof(AssetRecord); ++k) if (x[k] != y[k]) return false;
    return true;
}

static inline void qbct_universe_flush() {
    if (qbct_mirror_serial != qbct_call_serial) return;
    for (auto& entry : qbct_universe) {
        QbctSlot& slot = entry.second;
        if (qbct_universe_same(slot.live, slot.seen)) continue;
        // the engine refuses a record it does not hold; the mirror drops the edit, as the spare does
        if (!bq_universe_write(entry.first, &slot.live)) {
            qbct_universe_overflow(entry.first);
            setMem(&slot.live, sizeof(AssetRecord), 0);
        }
        copyMem(&slot.seen, &slot.live, sizeof(AssetRecord));
    }
    if (!qbct_universe_same(qbct_universe_spare, qbct_universe_empty)) {
        qbct_universe_overflow(qbct_universe_last_miss);
        setMem(&qbct_universe_spare, sizeof(AssetRecord), 0);
    }
}

struct QbctUniverse {
    AssetRecord& operator[](unsigned int i) {
        qbct_universe_used = true;
        if (qbct_mirror_serial != qbct_call_serial) qbct_universe_refresh();
        const auto it = qbct_universe.find(i);
        if (it != qbct_universe.end()) return it->second.live;
        qbct_universe_last_miss = i;
        return qbct_universe_spare;
    }
};
static QbctUniverse assets;

// flushes the test's universe edits before a host call and reloads the mirror after it
struct QbctUniverseScope {
    QbctUniverseScope() { qbct_universe_flush(); }
    ~QbctUniverseScope() { qbct_universe_reload(); }
};

#undef QBCT_IMPORT

// ---- std::cout / std::cerr / std::endl ----
// A project test gets the real streams, which reach the report through fd_write; a corpus keeps the no-op sinks its PRINT_TEST_INFO output went to, unless it includes <iostream> itself.

#ifdef QINIT_HAVE_IOSTREAM
#include <iostream>
#else

namespace std {

struct QbNullStream {
    template <typename T>
    const QbNullStream& operator<<(const T&) const {
        return *this;
    }

    const QbNullStream& operator<<(const QbNullStream& (*)(const QbNullStream&)) const {
        return *this;
    }
};

inline const QbNullStream& endl(const QbNullStream& s) {
    return s;
}

static const QbNullStream cout;
static const QbNullStream cerr;

}

#endif

// ---- system procedure identifiers generated by core-lite's canonical table ----
#include "__QINIT_CORE_WASM_ABI_METADATA__"
#define QINIT_SYSTEM_PROCEDURE_ENUM(symbol, id, method, emptyMember) symbol = id,
enum SystemProcedureID { WASM_SYSTEM_PROCEDURE_ROWS(QINIT_SYSTEM_PROCEDURE_ENUM) };
#undef QINIT_SYSTEM_PROCEDURE_ENUM

// ---- user-function call context (a read-only function call that also carries an invocator) ----
// core-lite's contract_core/contract_def.h defines USER_FUNCTION_CALL as an OtherEntryPointIDs value
#define QINIT_SYSTEM_PROCEDURE_COUNT(symbol, id, method, emptyMember) + 1
enum : unsigned char {
    contractSystemProcedureCount = 0 WASM_SYSTEM_PROCEDURE_ROWS(QINIT_SYSTEM_PROCEDURE_COUNT),
    USER_PROCEDURE_CALL = contractSystemProcedureCount + 1,
    USER_FUNCTION_CALL = contractSystemProcedureCount + 2,
    USER_PROCEDURE_NOTIFICATION_CALL = contractSystemProcedureCount + 4,
};
#undef QINIT_SYSTEM_PROCEDURE_COUNT

// contractError[slot]: contract execution status array from contract_exec.h. Sticky like core's: a failed procedure
// or system procedure sets it, only a new ContractTesting fixture clears it.
static unsigned int contractError[MAX_NUMBER_OF_CONTRACTS];

// core-lite's contract_exec.h error codes, so a corpus can spell NoContractError; a wasm run only ever yields the last one.
enum ContractError
{
    NoContractError = 0,
    ContractErrorAllocInputOutputFailed,
    ContractErrorAllocLocalsFailed,
    ContractErrorAllocContextOtherFunctionCallFailed,
    ContractErrorAllocContextOtherProcedureCallFailed,
    ContractErrorTooManyActions,
    ContractErrorTimeout,
    ContractErrorStoppedToResolveDeadlock,
    ContractErrorIPOFailed,
    ContractErrorFuncProcUnknown,
};

// the innermost call context a test built. contract code the test runs with it reaches the host through lhost imports that
// carry no context, so the host asks here whom a transfer or issuance acts for, as core's context would say.
static const QPI::QpiContextFunctionCall* qbTestContext = nullptr;

struct QbTestContextScope {
    const QPI::QpiContextFunctionCall* outer = nullptr;

    void enter(const QPI::QpiContextFunctionCall* context) {
        outer = qbTestContext;
        qbTestContext = context;
    }

    void leave() {
        qbTestContext = outer;
    }
};

extern "C" {
__attribute__((export_name("qinit_context_parties"))) unsigned int qinit_context_parties(void* invocator32, void* originator32) {
    if (!qbTestContext) {
        return 0;
    }
    const QPI::id invocator = qbTestContext->invocator();
    const QPI::id originator = qbTestContext->originator();
    copyMem(invocator32, &invocator, 32);
    copyMem(originator32, &originator, 32);
    return 1;
}
}

// core's call contexts keep the output they ran into, sized as the contract registered it, until freeBuffer().
struct QbCallOutput {
    char* outputBuffer = nullptr;
    unsigned short outputSize = 0;

    void allocate(unsigned int contractIndex, unsigned int isProcedure, unsigned short inputType) {
        freeBuffer();
        outputSize = (unsigned short)bq_output_size(contractIndex, isProcedure, inputType);
        outputBuffer = (char*)malloc(outputSize ? outputSize : 1);
        setMem(outputBuffer, outputSize, 0);
    }

    void freeBuffer() {
        free(outputBuffer);
        outputBuffer = nullptr;
    }
};

struct QpiContextUserFunctionCall : public QPI::QpiContextFunctionCall, public QbCallOutput {
    QbTestContextScope scope;

    QpiContextUserFunctionCall(unsigned int contractIndex)
        : QPI::QpiContextFunctionCall(contractIndex, QPI::id::zero(), 0, USER_FUNCTION_CALL) {
        scope.enter(this);
    }

    ~QpiContextUserFunctionCall() {
        scope.leave();
        freeBuffer();
    }

    // Call a user FUNCTION: route through the engine's query path (read-only, no state mutation).
    unsigned int call(unsigned short inputType, const void* input, unsigned short inputSize) {
        allocate(_currentContractIndex, 0, inputType);
        return bq_query(_currentContractIndex, inputType, input, (unsigned int)inputSize, outputBuffer, outputSize);
    }
};

// Mirror of contract_exec.h's QpiContextUserProcedureCall: a corpus constructs one to call a user
// PROCEDURE (mutable dispatch) in-process, seeded with the invocator and reward.
struct QpiContextUserProcedureCall : public QPI::QpiContextProcedureCall, public QbCallOutput {
    QbTestContextScope scope;

    QpiContextUserProcedureCall(unsigned int contractIndex, const m256i& originator, long long invocationReward)
        : QPI::QpiContextProcedureCall(contractIndex, originator, invocationReward, USER_PROCEDURE_CALL) {
        scope.enter(this);
    }

    ~QpiContextUserProcedureCall() {
        scope.leave();
        freeBuffer();
    }

    // like core's, it runs only the procedure: invokeUserProcedure moves the reward before it gets here.
    void call(unsigned short inputType, const void* input, unsigned short inputSize) {
        allocate(_currentContractIndex, 1, inputType);
        const unsigned int errorCode = bq_call_procedure(_currentContractIndex, inputType, input, (unsigned int)inputSize, _invocationReward, &_originator.u64._0, outputBuffer, outputSize);
        if (errorCode) {
            contractError[_currentContractIndex] = errorCode;
        }
    }

    // In-runner qpi asset mutations (QTRY seeds its QUSD supply this way). These act for this context's contract;
    // the runner's lhost surface has no contract index and acts for the contract under test.
    long long issueAsset(unsigned long long name, const QPI::id& issuer, signed char numberOfDecimalPlaces,
                         long long numberOfShares, unsigned long long unitOfMeasurement) const {
        QbctUniverseScope qbctUniverseScope;
        return bq_issue_asset(&issuer, name, (int)numberOfDecimalPlaces, numberOfShares, unitOfMeasurement,
                              _currentContractIndex);
    }

    // The engine transfers ownership and possession together (owner doubles as possessor on the holding
    // side), which matches every corpus use (owner == possessor).
    long long transferShareOwnershipAndPossession(unsigned long long assetName, const QPI::id& issuer,
                                                  const QPI::id& owner, const QPI::id& possessor,
                                                  long long numberOfShares, const QPI::id& newOwnerAndPossessor) const {
        QbctUniverseScope qbctUniverseScope;
        (void)possessor;
        return bq_transfer_holding(assetName, &issuer, &owner, &newOwnerAndPossessor, numberOfShares,
                                   _currentContractIndex);
    }
};

// Mirror of contract_def.h's UserProcedureRegistry: what a contract registered for notifications, looked up by procedure id.
// The procedure itself lives in the contract's module, so the member only says that there is one.
class UserProcedureRegistry {
public:
    struct UserProcedureData {
        unsigned int procedure;
        unsigned int contractIndex;
        unsigned int localsSize;
        unsigned short inputSize;
        unsigned short outputSize;
    };

    // core hands out a pointer into its table; here the last looked-up entry, so a caller that keeps it copies it, as core's context does
    const UserProcedureData* get(unsigned int procedureId) const {
        static UserProcedureData userProcData;
        return bq_user_procedure(procedureId, &userProcData) ? &userProcData : nullptr;
    }
};
static_assert(sizeof(UserProcedureRegistry::UserProcedureData) == 16 && offsetof(UserProcedureRegistry::UserProcedureData, inputSize) == 12, "gtest.ts writes this layout");

static UserProcedureRegistry qbUserProcedureRegistry;
static UserProcedureRegistry* userProcedureRegistry = &qbUserProcedureRegistry;

// Mirror of contract_exec.h's QpiContextUserProcedureNotificationCall: runs a notification procedure as the tick processor does.
struct QpiContextUserProcedureNotificationCall : public QPI::QpiContextProcedureCall {
    UserProcedureRegistry::UserProcedureData notif;

    QpiContextUserProcedureNotificationCall(const UserProcedureRegistry::UserProcedureData& notification)
        : QPI::QpiContextProcedureCall(notification.contractIndex, QPI::id::zero(), 0, USER_PROCEDURE_NOTIFICATION_CALL), notif(notification) {}

    void call(const void* inputPtr) {
        if (!notif.procedure) {
            return;
        }

        QbctUniverseScope qbctUniverseScope;
        const unsigned int errorCode = bq_call_notification(_currentContractIndex, notif.procedure, inputPtr, notif.inputSize);
        if (errorCode) {
            contractError[_currentContractIndex] = errorCode;
        }
    }
};

// Mirror of contract_exec.h's QpiContextSystemProcedureCall, which core's own tests construct directly. Like core's,
// the POST_INCOMING_TRANSFER call runs only the callback: the caller has already moved the qu.
struct QpiContextSystemProcedureCall : public QPI::QpiContextProcedureCall {
    QpiContextSystemProcedureCall(unsigned int contractIndex, SystemProcedureID systemProcId)
        : QPI::QpiContextProcedureCall(contractIndex, QPI::id::zero(), 0, systemProcId) {}

    void call() {
        QbctUniverseScope qbctUniverseScope;
        record(bq_sysproc(_currentContractIndex, _entryPoint));
    }

    void call(QPI::PostIncomingTransfer_input& input) {
        QbctUniverseScope qbctUniverseScope;
        const QPI::id contract(_currentContractIndex, 0, 0, 0);
        record(bq_fire_pit(&input.sourceId, &contract, input.amount, input.type, &input.dividendAsset.issuer, input.dividendAsset.assetName));
    }

private:
    void record(unsigned int errorCode) {
        if (errorCode) {
            contractError[_currentContractIndex] = errorCode;
        }
    }
};

// scratch for contract code the test runs in the runner (CALL() locals, container cleanup): the host takes it from this
// module's own heap, since memory it grew by hand could later be handed out by malloc too.
extern "C" {
__attribute__((export_name("qinit_scratch_acquire"))) void* qinit_scratch_acquire(unsigned int size, unsigned int initZero) {
    return initZero ? calloc(1, size ? size : 1) : malloc(size ? size : 1);
}

__attribute__((export_name("qinit_scratch_release"))) void qinit_scratch_release(void* pointer) {
    free(pointer);
}
}

// ---- contractStates: lazy shadow-buffer proxy synced from engine on each access ----

static void* qb_state_bufs[MAX_NUMBER_OF_CONTRACTS];

static inline void* qb_state_ptr(unsigned int i) {
    // Shared-memory contract (deployed inside this module's memory): the engine hands back the live state
    // address — identical semantics to the native harness's contractStates[i] pointer, no copies, no sync.
    unsigned int live = bq_state_addr(i);
    if (live) {
        return (void*)(unsigned long)live;
    }

    if (!qb_state_bufs[i]) {
        qb_state_bufs[i] = malloc(bq_state_size(i));
    }
    bq_state_in(i, qb_state_bufs[i], bq_state_size(i));
    return qb_state_bufs[i];
}

struct QbStatesProxy {
    void* operator[](unsigned int i) const {
        return qb_state_ptr(i);
    }
};

static QbStatesProxy contractStates;

// Generated from the selected core's contract_def.h. The rows carry no state size (the header exists before the contracts are built);
// a fixture fills it from the engine once the contracts are deployed.

struct QbContractDescription {
    char assetName[8];
    unsigned short constructionEpoch;
    unsigned short destructionEpoch;
    unsigned long long stateSize;
};

static QbContractDescription contractDescriptions[MAX_NUMBER_OF_CONTRACTS] = {
__QINIT_CONTRACT_DESCRIPTIONS__
};

static const unsigned int contractCount = __QINIT_CONTRACT_COUNT__;

// core's harness EXPECTs contractStates[contractIndex] != nullptr before a call; here the engine knows which slots hold a contract
static inline bool qbct_deployed(unsigned int contractIndex, const char* file, int line) {
    if (contractIndex < contractCount && bq_state_size(contractIndex) != 0) {
        return true;
    }
    ::qinit_gtest::failAt(file, line, "no contract deployed in slot");
    ::qinit_gtest::appendStr(" ");
    ::qinit_gtest::appendU64(contractIndex);
    return false;
}

// core EXPECTs the structs a test passes to match the sizes the contract registered, where the engine would pad or cut them silently;
// an input type the contract never registered has no sizes to compare, its error code says so
static inline void qbct_expect_sizes(unsigned int contractIndex, unsigned int isProcedure, unsigned int inputType, unsigned int inputSize, unsigned int outputSize, bool checkInputSize, const char* file, int line) {
    const unsigned int registeredInput = bq_input_size(contractIndex, isProcedure, inputType);
    const unsigned int registeredOutput = bq_output_size(contractIndex, isProcedure, inputType);
    if (registeredInput == 0 && registeredOutput == 0) {
        return;
    }
    if (checkInputSize && registeredInput != inputSize) {
        ::qinit_gtest::failAt(file, line, "sizeof(input) differs from the input size the contract registered");
        ::qinit_gtest::appendStr(" (");
        ::qinit_gtest::appendU64(inputSize);
        ::qinit_gtest::appendStr(" vs ");
        ::qinit_gtest::appendU64(registeredInput);
        ::qinit_gtest::appendStr(")");
    }
    if (registeredOutput != outputSize) {
        ::qinit_gtest::failAt(file, line, "sizeof(output) differs from the output size the contract registered");
        ::qinit_gtest::appendStr(" (");
        ::qinit_gtest::appendU64(outputSize);
        ::qinit_gtest::appendStr(" vs ");
        ::qinit_gtest::appendU64(registeredOutput);
        ::qinit_gtest::appendStr(")");
    }
}

// Stub disk I/O for corpora that define but never invoke persistence helpers.
static inline long long load(const CHAR16*, unsigned long long, void*, const CHAR16* = nullptr) {
    return -1;
}

static inline long long save(const CHAR16*, unsigned long long, const void*, const CHAR16* = nullptr) {
    return -1;
}

// ---- ContractTesting class: same public surface as core-lite ContractTesting ----


class ContractTesting {
public:
    ContractTesting() {
        bq_reset();
        for (unsigned int i = 0; i < contractCount; i++) {
            contractDescriptions[i].stateSize = bq_state_size(i);
        }
        setMem(contractError, sizeof(contractError), 0);
        // the reset wiped the universe and with it any edit not yet flushed, as core's does
        setMem(&qbct_universe_spare, sizeof(AssetRecord), 0);
        qbct_universe_reload();
    }

    void initEmptySpectrum() {
    }

    void initEmptyUniverse() {
    }

    // core's helper reads a state file of exactly the contract's size; disk io is a stub here, so it reports no file, as load does
    bool loadContractState(unsigned int contractIndex, const CHAR16* filename) {
        const unsigned long long stateSize = contractDescriptions[contractIndex].stateSize;
        return load(filename, stateSize, contractStates[contractIndex]) == (long long)stateSize;
    }

    template <typename InputType, typename OutputType>
    unsigned int callFunction(unsigned int contractIndex, unsigned short fnInputType, const InputType& input, OutputType& output, bool checkInputSize = true, bool expectSuccess = true) const {
        QbctUniverseScope qbctUniverseScope;
        qbct_deployed(contractIndex, __FILE__, __LINE__);
        qbct_expect_sizes(contractIndex, 0, fnInputType, sizeof(input), sizeof(output), checkInputSize, __FILE__, __LINE__);
        setMem(&output, sizeof(output), 0);
        const unsigned int errorCode = bq_query(contractIndex, fnInputType, &input, sizeof(input), &output, sizeof(output));
        if (expectSuccess) {
            EXPECT_EQ(errorCode, 0u);
        }
        return errorCode;
    }

    template <typename InputType, typename OutputType>
    bool invokeUserProcedure(unsigned int contractIndex, unsigned short procInputType, const InputType& input, OutputType& output, const QPI::id& user, QPI::sint64 amount, bool checkInputSize = true, bool expectSuccess = true) {
        QbctUniverseScope qbctUniverseScope;
        qbct_deployed(contractIndex, __FILE__, __LINE__);
        qbct_expect_sizes(contractIndex, 1, procInputType, sizeof(input), sizeof(output), checkInputSize, __FILE__, __LINE__);
        setMem(&output, sizeof(output), 0);
        // Mirror core-lite contract_testing.h: the invocation fails (no procedure run, nothing transferred)
        // when the user has NO spectrum record at all (spectrumIndex < 0 — even with amount 0), or can't
        if (bq_spectrum(&user) < 0) {
            return false;
        }
        if (amount < 0 || bq_balance(&user) < amount) {
            return false;
        }
        const unsigned int errorCode = bq_invoke(contractIndex, procInputType, &input, sizeof(input), (long long)amount, &user, &output, sizeof(output));
        if (errorCode) {
            contractError[contractIndex] = errorCode;
        }
        if (expectSuccess) {
            EXPECT_EQ(contractError[contractIndex], 0u);
        }
        return true;
    }

    void callSystemProcedure(unsigned int contractIndex, SystemProcedureID sysProcId, bool expectSuccess = true) {
        QbctUniverseScope qbctUniverseScope;
        qbct_deployed(contractIndex, __FILE__, __LINE__);
        const unsigned int errorCode = bq_sysproc(contractIndex, (unsigned int)sysProcId);
        if (errorCode) {
            contractError[contractIndex] = errorCode;
        }
        if (expectSuccess) {
            EXPECT_EQ(contractError[contractIndex], 0u);
        }
    }
};

// ---- system / utcTime / etalonTick: core's plain globals ----
// The test reads and writes them like any variable; the host reads them from here before every call into the engine,
// so a contract sees what the test last wrote. The engine keeps time in milliseconds, so an out-of-range date arrives normalized.

struct QbSystemStruct {
    unsigned short epoch;
    unsigned int tick;
    unsigned int initialTick;
};
static_assert(offsetof(QbSystemStruct, epoch) == 0 && offsetof(QbSystemStruct, tick) == 4 && offsetof(QbSystemStruct, initialTick) == 8, "gtest.ts reads this layout");

struct QbEfiTime {
    unsigned short Year;
    unsigned char Month, Day, Hour, Minute, Second, Pad1;
    unsigned int Nanosecond;
    short TimeZone;
    unsigned char Daylight, Pad2;
};
static QbEfiTime utcTime = { 2024, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0 };

// the Tick fields a test drives: the date (year is 2-digit) is the chain time contracts read, prevSpectrumDigest their entropy.
struct QbEtalonTick {
    m256i prevSpectrumDigest;
    unsigned short millisecond;
    unsigned char second, minute, hour, day, month, year;
    unsigned int tick;  // QTRY/Nostromo corpus: etalonTick.tick += offset; system.tick = etalonTick.tick
};
static_assert(offsetof(QbEtalonTick, millisecond) == 32 && offsetof(QbEtalonTick, second) == 34 && offsetof(QbEtalonTick, year) == 39 && offsetof(QbEtalonTick, tick) == 40, "gtest.ts reads this layout");

static QbEtalonTick etalonTick = { {}, 0, 0, 0, 0, 1, 1, 24, 0 };
static QbSystemStruct qubicSystemStruct;

extern "C" {
__attribute__((export_name("qinit_system"))) void* qinit_system() {
    return &qubicSystemStruct;
}

__attribute__((export_name("qinit_etalon"))) void* qinit_etalon() {
    return &etalonTick;
}
}

// core's stdlib_impl.cpp: utcTime becomes the wall clock (UTC).
static inline void updateTime() {
    const time_t now = time(nullptr);
    const struct tm* utc = gmtime(&now);
    utcTime.Year = (unsigned short)(utc->tm_year + 1900);
    utcTime.Month = (unsigned char)(utc->tm_mon + 1);
    utcTime.Day = (unsigned char)utc->tm_mday;
    utcTime.Hour = (unsigned char)utc->tm_hour;
    utcTime.Minute = (unsigned char)utc->tm_min;
    utcTime.Second = (unsigned char)utc->tm_sec;
    utcTime.Nanosecond = 0;
    utcTime.TimeZone = 0;
    utcTime.Daylight = 0;
}

static inline void updateQpiTime() {
    etalonTick.millisecond = utcTime.Nanosecond / 1000000;
    etalonTick.second = utcTime.Second;
    etalonTick.minute = utcTime.Minute;
    etalonTick.hour = utcTime.Hour;
    etalonTick.day = utcTime.Day;
    etalonTick.month = utcTime.Month;
    etalonTick.year = utcTime.Year - 2000;
}

// Matches core-lite's `#define system qubicSystemStruct`
#define system qubicSystemStruct

// core's qpi_ticking_impl.h definition.
QPI::DateAndTime QPI::DateAndTime::now() {
    return QPI::DateAndTime(etalonTick.year + 2000, etalonTick.month, etalonTick.day, etalonTick.hour, etalonTick.minute, etalonTick.second, etalonTick.millisecond);
}

// core's test_util.h helper.
static void advanceTimeAndTick(unsigned long long milliseconds) {
    QPI::DateAndTime now = QPI::DateAndTime::now();
    EXPECT_TRUE(now.addMillisec(milliseconds));
    etalonTick.year = now.getYear() - 2000;
    etalonTick.month = now.getMonth();
    etalonTick.day = now.getDay();
    etalonTick.hour = now.getHour();
    etalonTick.minute = now.getMinute();
    etalonTick.second = now.getSecond();
    etalonTick.millisecond = now.getMillisec();
    ++system.tick;
}

// core's accessors for a contract's execution-fee reserve, which the engine keeps.
static long long getContractFeeReserve(unsigned int contractIndex) {
    return bq_get_fee_reserve(contractIndex);
}

static void setContractFeeReserve(unsigned int contractIndex, long long newValue) {
    bq_set_fee_reserve(contractIndex, newValue);
}

// ---- static constants from contract_def.h / assets.h needed by corpora (QTRY/Nostromo) ----

static constexpr char CONTRACT_ASSET_UNIT_OF_MEASUREMENT[7] = { 0, 0, 0, 0, 0, 0, 0 };

static inline bool isPublicKeyOfContract(const m256i& publicKey) {
    return !publicKey.u64._3 && !publicKey.u64._2 && !publicKey.u64._1 &&
           publicKey.u64._0 < contractCount;
}

// core's special_entities.h isFrozenAddress: the host's frozen list answers, as it does for qpi.isFrozenIdentity
extern "C" {
__attribute__((import_module("lhost"), import_name("isFrozenIdentity"))) unsigned int qbct_isFrozenIdentity(const void* id32);
}
static inline bool isFrozenAddress(const m256i& publicKey) {
    return qbct_isFrozenIdentity(&publicKey) != 0;
}

// ---- broadcastedComputors: layout-compatible stub of core-lite's global ----
// GQMPROP/CCF corpora seed committee identities via `broadcastedComputors.computors.publicKeys[i] = id`.

struct QbComputorKeys {
    m256i _keys[NUMBER_OF_COMPUTORS];

    struct Slot {
        m256i* keys;
        unsigned int idx;

        Slot& operator=(const m256i& v) {
            keys[idx] = v;
            bq_set_computor(idx, &v);
            return *this;
        }

        operator const m256i&() const {
            return keys[idx];
        }
    };

    Slot operator[](unsigned long long i) {
        return Slot{_keys, (unsigned int)i};
    }

    const m256i& operator[](unsigned long long i) const {
        return _keys[i % NUMBER_OF_COMPUTORS];
    }
};

struct QbBroadcastComputors {
    struct {
        unsigned short epoch;
        QbComputorKeys publicKeys;
        unsigned char signature[64];
    } computors;
};

static QbBroadcastComputors broadcastedComputors;

// ---- oracleEngine: core's oracle_core/oracle_engine.h object and what core's oracle_testing.h adds for driving it ----
// The engine is the one the contracts under test reach through qpi, so a query a contract started can be answered here, and a
// subscription started here is one the contract shares. Statistics, revenue points, snapshots and user queries are not kept.

#include "oracle_core/oracle_transactions.h"
#include "oracle_core/core_om_network_messages.h"

#ifndef MAX_TRANSACTION_SIZE
#define MAX_TRANSACTION_SIZE (MAX_INPUT_SIZE + sizeof(Transaction) + SIGNATURE_SIZE)
#endif

constexpr unsigned int MAX_SIMULTANEOUS_ORACLE_QUERIES = 1024;
constexpr unsigned int MAX_ORACLE_TIMEOUT_MILLISEC = 3600 * 1000;
constexpr long long MIN_ORACLE_QUERY_FEE = 10;
constexpr long long MIN_ORACLE_SUBSCRIPTION_FEE = 100;

struct OracleSubscription {
    unsigned long long initialQueryStorageOffset;
    unsigned int interfaceIndex;
    unsigned short queryTimestampOffset;
    unsigned short subscriberCount;
    long long lastPendingQueryId;
    long long lastRevealedQueryId;
    QPI::DateAndTime nextQueryTimestamp;
    unsigned int generatedQueriesCount;
    int firstSubscriberIndex;
};
static_assert(sizeof(OracleSubscription) == 48 && offsetof(OracleSubscription, nextQueryTimestamp) == 32, "gtest.ts writes this layout");

struct OracleNotificationData {
    unsigned int procedureId;
    unsigned short contractIndex;
    unsigned short inputSize;
    unsigned char inputBuffer[16 + MAX_ORACLE_REPLY_SIZE];
};
static_assert(sizeof(OracleNotificationData) == 8 + 16 + MAX_ORACLE_REPLY_SIZE, "gtest.ts writes this layout");

class OracleEngine {
public:
    struct PendingContractQuery {
        long long queryId;
        unsigned int interfaceIndex;
        unsigned short contractIndex;
    };

    // writing broadcastedComputors already told the engine the keys
    bool init(const QbComputorKeys&) {
        bq_oracle_reset();
        return true;
    }

    bool init(const m256i* computorPublicKeys) {
        for (unsigned int computorIdx = 0; computorIdx < NUMBER_OF_COMPUTORS; ++computorIdx) {
            bq_set_computor(computorIdx, &computorPublicKeys[computorIdx]);
        }
        bq_oracle_reset();
        return true;
    }

    void reset() {
        bq_oracle_reset();
    }

    void deinit() {
    }

    void beginEpoch() {
        bq_oracle_reset();
    }

    long long startContractQuery(unsigned short contractIndex, unsigned int interfaceIndex, const void* queryData, unsigned short querySize,
                                 unsigned int timeoutMillisec, unsigned int notificationProcId) {
        return bq_oracle_start_contract_query(contractIndex, interfaceIndex, queryData, querySize, timeoutMillisec, notificationProcId);
    }

    int startContractSubscription(unsigned short contractIndex, unsigned int interfaceIndex, const void* queryData, unsigned short querySize,
                                  unsigned int notificationPeriodMillisec, unsigned int notificationProcId, unsigned short timestampOffsetInQuery) {
        return bq_oracle_start_contract_subscription(contractIndex, interfaceIndex, queryData, querySize, notificationPeriodMillisec, notificationProcId, timestampOffsetInQuery);
    }

    bool stopContractSubscription(int subscriptionId, unsigned short contractIndex) {
        return bq_oracle_stop_contract_subscription(subscriptionId, contractIndex) != 0;
    }

    void generateSubscriptionQueries() {
        bq_oracle_generate_subscription_queries();
    }

    void processOracleMachineReply(const OracleMachineReply* replyMessage, unsigned int replyMessageSize) {
        bq_oracle_process_machine_reply(replyMessage, replyMessageSize);
    }

    unsigned int getReplyCommitTransaction(void* txBuffer, unsigned short computorIdx, unsigned int txScheduleTick, unsigned int startIdx = 0) {
        return bq_oracle_get_reply_commit_tx(txBuffer, computorIdx, txScheduleTick, startIdx);
    }

    bool processOracleReplyCommitTransaction(const OracleReplyCommitTransactionPrefix* transaction) {
        return bq_oracle_process_reply_commit_tx(transaction) != 0;
    }

    unsigned int getReplyRevealTransaction(void* txBuffer, unsigned short computorIdx, unsigned int txScheduleTick, unsigned int startIdx = 0) {
        return bq_oracle_get_reply_reveal_tx(txBuffer, computorIdx, txScheduleTick, startIdx);
    }

    void announceExpectedRevealTransaction(const OracleReplyRevealTransactionPrefix* transaction) {
        bq_oracle_announce_reveal_tx(transaction);
    }

    bool processOracleReplyRevealTransaction(const OracleReplyRevealTransactionPrefix* transaction, unsigned int txSlotInTickData) {
        return bq_oracle_process_reply_reveal_tx(transaction, txSlotInTickData) != 0;
    }

    void processTimeouts() {
        bq_oracle_process_timeouts();
    }

    // one buffer for every call, as in core
    const OracleNotificationData* getNotification() {
        static OracleNotificationData notificationOutputBuffer;
        return bq_oracle_get_notification(&notificationOutputBuffer) ? &notificationOutputBuffer : nullptr;
    }

    // the engine keeps no user queries, so none ever finishes
    const void* getFinishedUserQuery() {
        return nullptr;
    }

    bool getOracleQuery(long long queryId, void* queryData, unsigned short querySize) const {
        return bq_oracle_get_query(queryId, queryData, querySize) != 0;
    }

    bool getOracleReply(long long queryId, void* replyData, unsigned short replySize) const {
        return bq_oracle_get_reply(queryId, replyData, replySize) != 0;
    }

    unsigned char getOracleQueryStatus(long long queryId) const {
        return (unsigned char)bq_oracle_get_query_status(queryId);
    }

    unsigned short getOracleQueryStatusFlags(long long queryId) const {
        return (unsigned short)bq_oracle_get_query_status_flags(queryId);
    }

    unsigned int getPendingContractQueries(PendingContractQuery* pendingQueries, unsigned int maxCount) const {
        return bq_oracle_get_pending_contract_queries(pendingQueries, maxCount);
    }

    // core hands out a pointer into its table; here the last looked-up subscription
    const OracleSubscription* getOracleSubscription(int subscriptionId) const {
        static OracleSubscription subscription;
        return bq_oracle_get_subscription(subscriptionId, &subscription) ? &subscription : nullptr;
    }

    // the engine fails the test with what it found
    void checkStateConsistencyWithAssert() const {
        bq_oracle_check_state();
    }
};
static_assert(sizeof(OracleEngine::PendingContractQuery) == 16, "gtest.ts writes this layout");

static OracleEngine oracleEngine;

// core's tick storage keeps a revealed reply for the engine to read back; the engine here keeps it itself.
struct QbTickStorage {
    bool init() {
        return true;
    }

    void deinit() {
    }

    void beginEpoch(unsigned int) {
    }

    void checkStateConsistencyWithAssert() const {
    }
};
static QbTickStorage ts;

static const Transaction* addOracleTransactionToTickStorage(const Transaction* tx, unsigned int) {
    return tx;
}

static inline QPI::uint64 getContractOracleQueryId(QPI::uint32 tick, QPI::uint32 indexInTick) {
    return ((QPI::uint64)tick << 31) | (indexInTick + NUMBER_OF_TRANSACTIONS_PER_TICK);
}

// ---- free helpers ----

static inline void increaseEnergy(const QPI::id& who, QPI::sint64 amount) {
    bq_fund(&who, (long long)amount);
}

static inline long long getBalance(const QPI::id& who) {
    return bq_balance(&who);
}

// core's test/common_def.cpp version: runs only the POST_INCOMING_TRANSFER callback, moving the qu is the caller's job.
static inline void notifyContractOfIncomingTransfer(const QPI::id& source, const QPI::id& dest, long long amount, unsigned char type) {
    if (amount <= 0 || !isPublicKeyOfContract(dest)) {
        return;
    }

    QpiContextSystemProcedureCall qpiContext((unsigned int)dest.u64._0, POST_INCOMING_TRANSFER);
    QPI::PostIncomingTransfer_input input{ source, amount, type };
    qpiContext.call(input);
}

static inline unsigned long long assetNameFromString(const char* s);  // defined below; used by issueAsset

// records are found the way core's assets.h places them: from the key's hash, probing forward until an empty slot
static inline bool qbctSameAssetName(const char* stored, unsigned long long name) {
    unsigned long long value = 0;
    copyMem(&value, stored, 7);
    return value == (name & 0xFFFFFFFFFFFFFFull);
}

static inline int qbctFindIssuance(const QPI::id& issuer, unsigned long long name) {
    const unsigned int mask = (unsigned int)(ASSETS_CAPACITY - 1);
    for (unsigned int i = issuer.m256i_u32[0] & mask; assets[i].varStruct.issuance.type != EMPTY; i = (i + 1) & mask) {
        const auto& issuance = assets[i].varStruct.issuance;
        // core keys an issuance by the issuer's low 192 bits; QX and QSWAP put the asset name in the top word
        if (issuance.type == ISSUANCE && qbctSameAssetName(issuance.name, name) && issuance.publicKey.m256i_u64[0] == issuer.m256i_u64[0] && issuance.publicKey.m256i_u64[1] == issuer.m256i_u64[1] && issuance.publicKey.m256i_u64[2] == issuer.m256i_u64[2]) return (int)i;
    }
    return -1;
}

static inline int qbctFindOwnership(unsigned int start, int issuanceIndex, const QPI::id& owner, unsigned short managingContract) {
    const unsigned int mask = (unsigned int)(ASSETS_CAPACITY - 1);
    for (unsigned int i = start & mask; assets[i].varStruct.ownership.type != EMPTY; i = (i + 1) & mask) {
        const auto& ownership = assets[i].varStruct.ownership;
        if (ownership.type == OWNERSHIP && ownership.issuanceIndex == (unsigned int)issuanceIndex && ownership.managingContractIndex == managingContract && ownership.publicKey == owner) return (int)i;
    }
    return -1;
}

static inline int qbctFindPossession(unsigned int start, int ownershipIndex, const QPI::id& possessor, unsigned short managingContract) {
    const unsigned int mask = (unsigned int)(ASSETS_CAPACITY - 1);
    for (unsigned int i = start & mask; assets[i].varStruct.possession.type != EMPTY; i = (i + 1) & mask) {
        const auto& possession = assets[i].varStruct.possession;
        if (possession.type == POSSESSION && possession.ownershipIndex == (unsigned int)ownershipIndex && possession.managingContractIndex == managingContract && possession.publicKey == possessor) return (int)i;
    }
    return -1;
}

// Mint an asset for a test; name/unit are short ASCII strings. A NULL_ID issuer is the QX contract-share
// convention, which the engine's contract-facing issueAsset rejects, so route it through the holding-based mint.
// The index outputs are core's universe indices: the issuance at the issuer's hash, ownership and possession at the next free slots.
static inline long long issueAsset(const QPI::id& issuer, const char* name, signed char decimals, const char* unit,
                                   long long numberOfShares, unsigned short managingContract,
                                   int* issuanceIndex, int* ownershipIndex, int* possessionIndex) {
    const unsigned long long assetName = assetNameFromString(name);
    const bool existed = qbctFindIssuance(issuer, assetName) >= 0;

    long long issued;
    {
        QbctUniverseScope qbctUniverseScope;
        if (issuer == m256i::zero()) {
            bq_mint_contract_shares(assetName, numberOfShares, (unsigned int)managingContract);
            issued = numberOfShares;
        } else {
            issued = bq_issue_asset(&issuer, assetName, (int)decimals, numberOfShares, assetNameFromString(unit), (unsigned int)managingContract);
        }
    }

    const int ii = qbctFindIssuance(issuer, assetName);
    if (issuanceIndex) *issuanceIndex = ii;
    // a repeated issuance leaves the ownership and possession outputs alone, as core does
    if (existed) return issued;
    const int oi = qbctFindOwnership((unsigned int)ii + 1, ii, issuer, managingContract);
    if (ownershipIndex) *ownershipIndex = oi;
    if (possessionIndex) *possessionIndex = qbctFindPossession((unsigned int)oi + 1, oi, issuer, managingContract);
    return issued;
}

static inline int spectrumIndex(const QPI::id& who) {
    return bq_spectrum(&who);
}

// core's spectrum.h: false and nothing taken when amount is negative or above the balance.
static inline bool decreaseEnergy(int idx, QPI::sint64 amount) {
    return bq_decrease(idx, (long long)amount) != 0;
}

static inline long long energy(int idx) {
    return bq_energy(idx);
}

static inline QPI::sint64 numberOfShares(const QPI::Asset& a,
    const QPI::AssetOwnershipSelect& own = QPI::AssetOwnershipSelect::any(),
    const QPI::AssetPossessionSelect& pos = QPI::AssetPossessionSelect::any()) {
    QbctUniverseScope qbctUniverseScope;
    // No owner/possessor filter → total issued shares. Otherwise the selects go whole to the query contracts use, so an
    // "any managing contract" flag is honoured rather than read as contract 0.
    if (own.anyOwner && own.anyManagingContract && pos.anyPossessor && pos.anyManagingContract)
        return bq_shares(&a.issuer, a.assetName);
    return bq_number_of_shares(&a, &own, &pos);
}

// Issue a contract's shares (NULL_ID issuer convention, managed by QX) and transfer them to the initial owners.
static inline void issueContractShares(unsigned int contractIndex, std::vector<std::pair<m256i, unsigned int>>& initialOwnerShares, bool warnOnTooFewShares = true) {
    QbctUniverseScope qbctUniverseScope;
    (void)warnOnTooFewShares;
    const unsigned long long assetName = assetNameFromString(contractDescriptions[contractIndex].assetName);
    bq_mint_contract_shares(assetName, NUMBER_OF_COMPUTORS, QX_CONTRACT_INDEX);

    long long totalShareCount = 0;
    for (const auto& ownerShareCountPair : initialOwnerShares)
        totalShareCount += ownerShareCountPair.second;
    if (totalShareCount < NUMBER_OF_COMPUTORS)
        initialOwnerShares[0].second += (unsigned int)(NUMBER_OF_COMPUTORS - totalShareCount);

    const m256i nullId = m256i::zero();
    for (const auto& ownerShareCountPair : initialOwnerShares)
        EXPECT_GE(bq_transfer_shares(assetName, &nullId, &ownerShareCountPair.first, (long long)ownerShareCountPair.second, QX_CONTRACT_INDEX), 0LL);
    EXPECT_EQ(numberOfShares(QPI::Asset{ nullId, assetName }), (QPI::sint64)NUMBER_OF_COMPUTORS);
}

// Move shares to a new owner by universe index, as core does: the source records name the asset, its owner and the
// managing contract, and the destination records sit at the new owner's hash.
static inline bool transferShareOwnershipAndPossession(int sourceOwnershipIndex, int sourcePossessionIndex,
                                                       const QPI::id& newOwner, long long numberOfShares,
                                                       int* destinationOwnershipIndex, int* destinationPossessionIndex,
                                                       bool lock) {
    // core's universe mutex; the harness is single-threaded
    (void)lock;
    if (numberOfShares <= 0) return false;
    const auto& ownership = assets[(unsigned int)sourceOwnershipIndex].varStruct.ownership;
    const auto& possession = assets[(unsigned int)sourcePossessionIndex].varStruct.possession;
    if (ownership.type != OWNERSHIP || ownership.numberOfShares < numberOfShares || possession.type != POSSESSION || possession.numberOfShares < numberOfShares || possession.ownershipIndex != (unsigned int)sourceOwnershipIndex) return false;

    const auto& issuance = assets[ownership.issuanceIndex].varStruct.issuance;
    unsigned long long assetName = 0;
    copyMem(&assetName, issuance.name, 7);
    const QPI::id issuer = issuance.publicKey;
    const QPI::id owner = ownership.publicKey;
    const unsigned short managingContract = ownership.managingContractIndex;
    const int issuanceIndex = (int)ownership.issuanceIndex;

    long long remaining;
    {
        QbctUniverseScope qbctUniverseScope;
        remaining = bq_transfer_holding(assetName, &issuer, &owner, &newOwner, numberOfShares, managingContract);
    }
    if (remaining < 0) return false;

    const int dstOi = qbctFindOwnership(newOwner.m256i_u32[0], issuanceIndex, newOwner, managingContract);
    if (destinationOwnershipIndex) *destinationOwnershipIndex = dstOi;
    if (destinationPossessionIndex) *destinationPossessionIndex = qbctFindPossession(newOwner.m256i_u32[0], dstOi, newOwner, managingContract);
    return true;
}

// Support stream suffixes such as `EXPECT_EQ(a, b) << "note"`. Only the failing branch reaches the chain,
// so the streamed operands land in that assertion's message.
namespace qinit_gtest {
    struct Sink {
        bool started = false;
        void sep() { if (!started) { started = true; appendStr("\n    "); } }
        Sink& operator<<(const char* s) { sep(); appendStr(s); return *this; }
        template <class T> Sink& operator<<(const T& v) { sep(); appendVal(v); return *this; }
    };
    // Swallows a Sink chain and yields void, so ASSERT_* can `return` it out of a void test body.
    struct FatalSink { void operator=(const Sink&) const {} };
}
#define QBCT_REC_CMP(suffix, op)                                                                             \
    namespace qinit_gtest {                                                                                 \
        template <class A, class B>                                                                          \
        static inline bool recCmp##suffix(const char* f, int l, const char* w, const A& a, const B& b) {     \
            if (a op b) { return true; }                                                                     \
            failAt(f, l, w); appendStr(" ("); appendVal(a); appendStr(" vs "); appendVal(b); appendStr(")");  \
            return false;                                                                                     \
        }                                                                                                    \
    }
QBCT_REC_CMP(Eq, ==) QBCT_REC_CMP(Ne, !=) QBCT_REC_CMP(Lt, <) QBCT_REC_CMP(Le, <=) QBCT_REC_CMP(Gt, >) QBCT_REC_CMP(Ge, >=)
namespace qinit_gtest {
    static inline bool recBool(const char* f, int l, const char* w, bool cond) { if (!cond) failAt(f, l, w); return cond; }
    // googletest's C-string compare: two nulls are equal, a null and a string are not
    static inline bool cStrEq(const char* a, const char* b) {
        if (!a || !b) { return a == b; }
        while (*a && *a == *b) { ++a; ++b; }
        return *a == *b;
    }
    static inline void appendCStr(const char* s) { if (s) { appendStr("\""); appendStr(s); appendStr("\""); } else { appendStr("(null)"); } }
    static inline bool recStr(const char* f, int l, const char* w, const char* a, const char* b, bool wantEqual) {
        if (cStrEq(a, b) == wantEqual) { return true; }
        failAt(f, l, w); appendStr(" ("); appendCStr(a); appendStr(" vs "); appendCStr(b); appendStr(")");
        return false;
    }
}
#define QBCT_EXPECT(suffix, a, b, label)                                                                     \
    switch (0) case 0: default:                                                                              \
        if (::qinit_gtest::recCmp##suffix(__FILE__, __LINE__, label, (a), (b))) ; else ::qinit_gtest::Sink()
#undef EXPECT_EQ
#undef EXPECT_NE
#undef EXPECT_LT
#undef EXPECT_LE
#undef EXPECT_GT
#undef EXPECT_GE
#undef EXPECT_TRUE
#undef EXPECT_FALSE
#define EXPECT_EQ(a, b) QBCT_EXPECT(Eq, a, b, "EXPECT_EQ(" #a ", " #b ")")
#define EXPECT_NE(a, b) QBCT_EXPECT(Ne, a, b, "EXPECT_NE(" #a ", " #b ")")
#define EXPECT_LT(a, b) QBCT_EXPECT(Lt, a, b, "EXPECT_LT(" #a ", " #b ")")
#define EXPECT_LE(a, b) QBCT_EXPECT(Le, a, b, "EXPECT_LE(" #a ", " #b ")")
#define EXPECT_GT(a, b) QBCT_EXPECT(Gt, a, b, "EXPECT_GT(" #a ", " #b ")")
#define EXPECT_GE(a, b) QBCT_EXPECT(Ge, a, b, "EXPECT_GE(" #a ", " #b ")")
#define EXPECT_TRUE(x)  switch (0) case 0: default: if (::qinit_gtest::recBool(__FILE__, __LINE__, "EXPECT_TRUE(" #x ")", (bool)(x))) ; else ::qinit_gtest::Sink()
#define EXPECT_FALSE(x) switch (0) case 0: default: if (::qinit_gtest::recBool(__FILE__, __LINE__, "EXPECT_FALSE(" #x ")", !(bool)(x))) ; else ::qinit_gtest::Sink()
// ASSERT_* is fatal, the way googletest's own macros are: a statement-position `return` in front of an
// expression that ends in void, so `ASSERT_*(...) << "msg"` still compiles. Test bodies return void, and
// upstream builds these same corpora against real googletest, so every site already allows the return.
#define QBCT_ASSERT(suffix, a, b, label)                                                                     \
    switch (0) case 0: default:                                                                              \
        if (::qinit_gtest::recCmp##suffix(__FILE__, __LINE__, label, (a), (b))) ; else return ::qinit_gtest::FatalSink() = ::qinit_gtest::Sink()
#undef ASSERT_EQ
#undef ASSERT_NE
#undef ASSERT_LT
#undef ASSERT_LE
#undef ASSERT_GT
#undef ASSERT_GE
#undef ASSERT_TRUE
#undef ASSERT_FALSE
#define ASSERT_EQ(a, b) QBCT_ASSERT(Eq, a, b, "ASSERT_EQ(" #a ", " #b ")")
#define ASSERT_NE(a, b) QBCT_ASSERT(Ne, a, b, "ASSERT_NE(" #a ", " #b ")")
#define ASSERT_LT(a, b) QBCT_ASSERT(Lt, a, b, "ASSERT_LT(" #a ", " #b ")")
#define ASSERT_LE(a, b) QBCT_ASSERT(Le, a, b, "ASSERT_LE(" #a ", " #b ")")
#define ASSERT_GT(a, b) QBCT_ASSERT(Gt, a, b, "ASSERT_GT(" #a ", " #b ")")
#define ASSERT_GE(a, b) QBCT_ASSERT(Ge, a, b, "ASSERT_GE(" #a ", " #b ")")
#define ASSERT_TRUE(x)  switch (0) case 0: default: if (::qinit_gtest::recBool(__FILE__, __LINE__, "ASSERT_TRUE(" #x ")", (bool)(x))) ; else return ::qinit_gtest::FatalSink() = ::qinit_gtest::Sink()
#define ASSERT_FALSE(x) switch (0) case 0: default: if (::qinit_gtest::recBool(__FILE__, __LINE__, "ASSERT_FALSE(" #x ")", !(bool)(x))) ; else return ::qinit_gtest::FatalSink() = ::qinit_gtest::Sink()
namespace qinit_gtest {
    template <class A, class B, class E>
    static inline bool recNear(const char* f, int l, const char* w, const A& a, const B& b, const E& error) {
        if (withinError(a, b, error)) { return true; }
        failAt(f, l, w); appendStr(" ("); appendVal(a); appendStr(" vs "); appendVal(b); appendStr(")");
        return false;
    }
    // SUCCEED() streams into this, so its text never lands in a failure message.
    struct NullSink { template <class T> NullSink& operator<<(const T&) { return *this; } };
    // GTEST_SKIP() streams its reason into a Sink, then marks the test skipped
    struct SkipSink { void operator=(const Sink&) const { g_ctx.skipped = true; } };
}
#undef EXPECT_NEAR
#undef ASSERT_NEAR
#define EXPECT_NEAR(a, b, error) switch (0) case 0: default: if (::qinit_gtest::recNear(__FILE__, __LINE__, "EXPECT_NEAR(" #a ", " #b ", " #error ")", (a), (b), (error))) ; else ::qinit_gtest::Sink()
#define ASSERT_NEAR(a, b, error) switch (0) case 0: default: if (::qinit_gtest::recNear(__FILE__, __LINE__, "ASSERT_NEAR(" #a ", " #b ", " #error ")", (a), (b), (error))) ; else return ::qinit_gtest::FatalSink() = ::qinit_gtest::Sink()
#define EXPECT_STREQ(a, b) switch (0) case 0: default: if (::qinit_gtest::recStr(__FILE__, __LINE__, "EXPECT_STREQ(" #a ", " #b ")", (a), (b), true)) ; else ::qinit_gtest::Sink()
#define EXPECT_STRNE(a, b) switch (0) case 0: default: if (::qinit_gtest::recStr(__FILE__, __LINE__, "EXPECT_STRNE(" #a ", " #b ")", (a), (b), false)) ; else ::qinit_gtest::Sink()
#define ASSERT_STREQ(a, b) switch (0) case 0: default: if (::qinit_gtest::recStr(__FILE__, __LINE__, "ASSERT_STREQ(" #a ", " #b ")", (a), (b), true)) ; else return ::qinit_gtest::FatalSink() = ::qinit_gtest::Sink()
#define ASSERT_STRNE(a, b) switch (0) case 0: default: if (::qinit_gtest::recStr(__FILE__, __LINE__, "ASSERT_STRNE(" #a ", " #b ")", (a), (b), false)) ; else return ::qinit_gtest::FatalSink() = ::qinit_gtest::Sink()
#define ADD_FAILURE() switch (0) case 0: default: if (::qinit_gtest::recBool(__FILE__, __LINE__, "ADD_FAILURE()", false)) ; else ::qinit_gtest::Sink()

static void qbct_universe_overflow(unsigned int index) {
    ADD_FAILURE() << "assets[" << index << "] was written, but the engine holds no record at that index and the harness cannot create one";
}
#define FAIL() switch (0) case 0: default: if (::qinit_gtest::recBool(__FILE__, __LINE__, "FAIL()", false)) ; else return ::qinit_gtest::FatalSink() = ::qinit_gtest::Sink()
#define SUCCEED() ::qinit_gtest::NullSink()
#define GTEST_SKIP() return ::qinit_gtest::SkipSink() = ::qinit_gtest::Sink()

static inline long long numberOfPossessedShares(unsigned long long name, const QPI::id& issuer, const QPI::id& owner, const QPI::id& possessor, unsigned int om, unsigned int pm) {
    QbctUniverseScope qbctUniverseScope;
    return bq_possessed(name, &issuer, &owner, &possessor, om, pm);
}

static inline unsigned long long assetNameFromString(const char* s) {
    unsigned long long n = 0;
    for (int i = 0; i < 8 && s[i]; ++i) {
        n |= (unsigned long long)(unsigned char)s[i] << (8 * i);
    }
    return n;
}

static inline std::string assetNameFromInt64(unsigned long long assetName) {
    char buffer[8];
    copyMem(buffer, &assetName, sizeof(assetName));
    buffer[7] = 0;
    return buffer;
}

static inline void checkContractExecCleanup() {
}

// Identity (56 A-Z chars + 4-char checksum) -> 32-byte public key: base26 decode, 14 chars per 64-bit limb,
// little-endian; the trailing checksum chars are not needed to recover the key. Mirrors core-lite four_q.h
static inline bool getPublicKeyFromIdentity(const unsigned char* identity, unsigned char* publicKey) {
    for (int i = 0; i < 4; i++) {
        unsigned long long limb = 0;
        for (int j = 14; j-- > 0; ) {
            unsigned char c = identity[i * 14 + j];
            if (c < 'A' || c > 'Z') {
                return false;
            }
            limb = limb * 26 + (unsigned long long)(c - 'A');
        }
        for (int b = 0; b < 8; b++) {
            publicKey[(i << 3) + b] = (unsigned char)(limb >> (8 * b));
        }
    }
    return true;
}

// core's test_util.h streams an id as its 60-char identity; the checksum is the host's k12 of the key, as four_q.h getIdentity computes it.
static std::ostream& operator<<(std::ostream& s, const m256i& v) {
    char identity[61];
    for (int i = 0; i < 4; i++) {
        unsigned long long fragment;
        copyMem(&fragment, &v.m256i_u8[i << 3], 8);
        for (int j = 0; j < 14; j++) {
            identity[i * 14 + j] = (char)('A' + fragment % 26);
            fragment /= 26;
        }
    }
    unsigned char digest[32];
    lh_k12(v.m256i_u8, 32, digest);
    unsigned int checksum = ((unsigned int)digest[0] | ((unsigned int)digest[1] << 8) | ((unsigned int)digest[2] << 16)) & 0x3FFFF;
    for (int i = 0; i < 4; i++) {
        identity[56 + i] = (char)('A' + checksum % 26);
        checksum /= 26;
    }
    identity[60] = 0;
    return s << identity;
}

// ---- INIT_CONTRACT macro ----

// core's harness seeds the execution-fee reserve here too, so a contract reading its own reserve sees the same value.
#define INIT_CONTRACT(name)                                         \
    {                                                               \
        bq_init(name##_CONTRACT_INDEX);                             \
        setContractFeeReserve(name##_CONTRACT_INDEX, 10000000);     \
    }
