// Dividend-label payer: issues an asset, then pays qu by payDividend, transfer and distributeDividends,
// handing back what each call returns.
using namespace QPI;

struct DividendPayer2
{
};

struct DividendPayer : public ContractBase
{
    struct StateData
    {
        uint64 dummy;
    };

    struct Fund_input {};
    struct Fund_output {};
    struct Issue_input
    {
        uint64 name;
        sint64 shares;
    };
    struct Issue_output { sint64 issued; };
    struct Pay_input
    {
        id destination;
        sint64 amount;
        Asset asset;
    };
    struct Pay_output { sint64 remaining; };
    struct Send_input
    {
        id destination;
        sint64 amount;
    };
    struct Send_output { sint64 remaining; };
    struct Distribute_input { sint64 amountPerShare; };
    struct Distribute_output { uint64 ok; };

    PUBLIC_PROCEDURE(Fund)
    {
        // no-op: the invocationReward sent with the tx is credited to the contract by the protocol
    }

    PUBLIC_PROCEDURE(Issue)
    {
        output.issued = qpi.issueAsset(input.name, SELF, 0, input.shares, 0);
    }

    PUBLIC_PROCEDURE(Pay)
    {
        output.remaining = qpi.payDividend(input.destination, input.amount, input.asset);
    }

    PUBLIC_PROCEDURE(Send)
    {
        output.remaining = qpi.transfer(input.destination, input.amount);
    }

    PUBLIC_PROCEDURE(Distribute)
    {
        output.ok = qpi.distributeDividends(input.amountPerShare) ? 1 : 0;
    }

    REGISTER_USER_FUNCTIONS_AND_PROCEDURES()
    {
        REGISTER_USER_PROCEDURE(Fund, 1);
        REGISTER_USER_PROCEDURE(Issue, 2);
        REGISTER_USER_PROCEDURE(Pay, 3);
        REGISTER_USER_PROCEDURE(Send, 4);
        REGISTER_USER_PROCEDURE(Distribute, 5);
    }
};
