// Dividend-label witness: remembers what its last POST_INCOMING_TRANSFER callback was given,
// and what a payDividend to a contract answers from inside that callback.
using namespace QPI;

struct DividendSink2
{
};

struct DividendSink : public ContractBase
{
    struct StateData
    {
        id source;
        sint64 amount;
        uint64 type;
        Asset dividendAsset;
        uint64 count;
        sint64 paidInCallback;
        id originator;
    };

    struct Fund_input {};
    struct Fund_output {};
    struct Last_input {};
    struct Last_output
    {
        id source;
        sint64 amount;
        uint64 type;
        Asset dividendAsset;
        uint64 count;
        sint64 paidInCallback;
        id originator;
    };

    POST_INCOMING_TRANSFER()
    {
        state.mut().source = input.sourceId;
        state.mut().amount = input.amount;
        state.mut().type = input.type;
        state.mut().dividendAsset = input.dividendAsset;
        state.mut().count++;
        state.mut().paidInCallback = qpi.payDividend(SELF, 1, input.dividendAsset);
        state.mut().originator = qpi.originator();
    }

    PUBLIC_PROCEDURE(Fund)
    {
        // no-op: the invocationReward sent with the tx is credited to the contract by the protocol
    }

    PUBLIC_FUNCTION(Last)
    {
        output.source = state.get().source;
        output.amount = state.get().amount;
        output.type = state.get().type;
        output.dividendAsset = state.get().dividendAsset;
        output.count = state.get().count;
        output.paidInCallback = state.get().paidInCallback;
        output.originator = state.get().originator;
    }

    REGISTER_USER_FUNCTIONS_AND_PROCEDURES()
    {
        REGISTER_USER_PROCEDURE(Fund, 1);
        REGISTER_USER_FUNCTION(Last, 1);
    }
};
