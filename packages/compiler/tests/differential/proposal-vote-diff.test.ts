import { DiagnosticSeverity } from "../../src/shared/enums";
import { CORE_PATH, HAS_CORE } from "../../../../test-utils/paths";
// one scalar proposal from proposal to count on both compilers: a shareholder votes 10, 20, 10, 30, 20, 10 and the contract reads the count back.
// core's getVotes finds a value's bucket through an out-parameter that is a body local, and vote() has two overloads of one arity: either one going wrong moves the counts.
import { toolchainTest, wasiToolchain } from "../support/container-toolchains";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, beforeAll, test } from "bun:test";
import { buildContractWithClang } from "@qinit/build";
import { QubicSimulator } from "@qinit/engine";
import { initK12 } from "@qinit/core";
import { packAssetName } from "@qinit/proto";
import { compileContractWithTypeScript, loadQpiHeader } from "../../src/index";

const NAME = "VoteCount";
const SLOT = 27;
const SHARE_NAME = "VOTES";
const VOTES = [10n, 20n, 10n, 30n, 20n, 10n];

const SOURCE = `using namespace QPI;
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
  typedef ProposalDataV1<true> ProposalDataT;
  typedef ProposalAndVotingByShareholders<8, ${packAssetName(SHARE_NAME)}ULL> ProposersAndVotersT;
  typedef ProposalVoting<ProposersAndVotersT, ProposalDataT> ProposalVotingT;

  struct StateData {
    uint64 proposalIndex;
    uint64 voted;
    uint64 counted;
    Array<sint64, 8> values;
    Array<uint32, 8> counts;
    uint64 votesCast;
    sint64 mean;
    ProposalVotingT proposals;
  };

  struct Propose_input {}; struct Propose_output {};
  struct Propose_locals { ProposalDataT proposal; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Propose)
  {
    locals.proposal.epoch = qpi.epoch();
    locals.proposal.type = ProposalTypes::VariableScalarMean;
    locals.proposal.data.variableScalar.minValue = 0;
    locals.proposal.data.variableScalar.maxValue = 100;
    locals.proposal.data.variableScalar.proposedValue = 50;
    state.mut().proposalIndex = qpi(state.mut().proposals).setProposal(qpi.invocator(), locals.proposal);
  }

  struct Vote_input {}; struct Vote_output {};
  struct Vote_locals { ProposalDataT proposal; ProposalMultiVoteDataV1 votes; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Vote)
  {
    state.mut().voted = 2;
    if (!qpi(state.get().proposals).getProposal((uint16)state.get().proposalIndex, locals.proposal))
    {
      return;
    }
    locals.votes.proposalIndex = (uint16)state.get().proposalIndex;
    locals.votes.proposalType = locals.proposal.type;
    locals.votes.proposalTick = locals.proposal.tick;
${VOTES.map((value, index) => `    locals.votes.voteValues.set(${index}, ${value}); locals.votes.voteCounts.set(${index}, 1);`).join("\n")}
    state.mut().voted = qpi(state.mut().proposals).vote(qpi.invocator(), locals.votes) ? 1 : 3;
  }

  struct VoteSingle_input {}; struct VoteSingle_output {};
  struct VoteSingle_locals { ProposalDataT proposal; ProposalSingleVoteDataV1 vote; };
  PUBLIC_PROCEDURE_WITH_LOCALS(VoteSingle)
  {
    state.mut().voted = 2;
    if (!qpi(state.get().proposals).getProposal((uint16)state.get().proposalIndex, locals.proposal))
    {
      return;
    }
    locals.vote.proposalIndex = (uint16)state.get().proposalIndex;
    locals.vote.proposalType = locals.proposal.type;
    locals.vote.proposalTick = locals.proposal.tick;
    locals.vote.voteValue = 40;
    state.mut().voted = qpi(state.mut().proposals).vote(qpi.invocator(), locals.vote) ? 1 : 3;
  }

  typedef ProposalMultiVoteDataV1 Ballot;
  struct VoteBallot_input {}; struct VoteBallot_output {};
  struct VoteBallot_locals { ProposalDataT proposal; Ballot ballot; };
  PUBLIC_PROCEDURE_WITH_LOCALS(VoteBallot)
  {
    state.mut().voted = 2;
    if (!qpi(state.get().proposals).getProposal((uint16)state.get().proposalIndex, locals.proposal))
    {
      return;
    }
    locals.ballot.proposalIndex = (uint16)state.get().proposalIndex;
    locals.ballot.proposalType = locals.proposal.type;
    locals.ballot.proposalTick = locals.proposal.tick;
${VOTES.map((value, index) => `    locals.ballot.voteValues.set(${index}, ${value}); locals.ballot.voteCounts.set(${index}, 1);`).join("\n")}
    state.mut().voted = qpi(state.mut().proposals).vote(qpi.invocator(), locals.ballot) ? 1 : 3;
  }

  struct Count_input {}; struct Count_output {};
  struct Count_locals { ProposalMultiVoteDataV1 votes; ProposalSummarizedVotingDataV1 summary; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Count)
  {
    state.mut().counted = qpi(state.get().proposals).getVotes((uint16)state.get().proposalIndex, qpi.invocator(), locals.votes) ? 1 : 2;
    state.mut().values = locals.votes.voteValues;
    state.mut().counts = locals.votes.voteCounts;
    if (qpi(state.get().proposals).getVotingSummary((uint16)state.get().proposalIndex, locals.summary))
    {
      state.mut().votesCast = locals.summary.totalVotesCasted;
      state.mut().mean = locals.summary.scalarVotingResult;
    }
  }

  REGISTER_USER_FUNCTIONS_AND_PROCEDURES()
  {
    REGISTER_USER_PROCEDURE(Propose, 1);
    REGISTER_USER_PROCEDURE(Vote, 2);
    REGISTER_USER_PROCEDURE(Count, 3);
    REGISTER_USER_PROCEDURE(VoteSingle, 4);
    REGISTER_USER_PROCEDURE(VoteBallot, 5);
  }
};`;

const PROPOSE = 1;
const COUNT = 3;

// the shareholder holds every share, proposes, votes through one of the vote procedures and asks for the count.
function runVote(wasm: Uint8Array, voteProcedure: number): Uint8Array {
    const simulator = new QubicSimulator({ mempool: false, fees: "off", liteTicking: true });
    const shareholder = new Uint8Array(32).fill(4);

    // epoch 0 in a proposal means "clear it", so the vote needs a later one.
    simulator.bootstrapEpoch(200);
    simulator.fund(shareholder, 1_000_000n);
    simulator.deploy(SLOT, wasm);
    simulator.mintDeployShares(SLOT, SHARE_NAME, shareholder);

    for (const procedure of [PROPOSE, voteProcedure, COUNT]) {
        simulator.procedure(SLOT, procedure, undefined, { invocator: shareholder });
    }

    return simulator.contracts.get(SLOT)!.state().slice();
}

function readCount(state: Uint8Array) {
    const view = new DataView(state.buffer, state.byteOffset);
    const word = (offset: number) => view.getBigUint64(offset, true);

    return {
        proposalIndex: word(0),
        voted: word(8),
        counted: word(16),
        values: [0, 1, 2, 3].map((index) => view.getBigInt64(24 + index * 8, true)),
        counts: [0, 1, 2, 3].map((index) => view.getUint32(88 + index * 4, true)),
        votesCast: word(120),
        mean: view.getBigInt64(128, true),
    };
}

async function compileOurs(): Promise<Uint8Array> {
    const compiled = await compileContractWithTypeScript({ source: SOURCE, contractName: NAME, slot: SLOT, qpiHeader: loadQpiHeader(CORE_PATH), arenaSizeBytes: 4 * 1024 * 1024 });

    expect(compiled.diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.ERROR)).toHaveLength(0);
    return compiled.wasm;
}

const SEVERAL = { proposalIndex: 0n, voted: 1n, counted: 1n, values: [10n, 20n, 30n, 0n], counts: [3, 2, 1, 0], votesCast: 6n, mean: 16n };

// the vote procedure of each case and what the count has to say after it; one vote speaks for all 676 shares.
const CASES: Record<string, [number, typeof SEVERAL]> = {
    "several values, each counted in its own bucket": [2, SEVERAL],
    "one vote for every share": [4, { ...SEVERAL, values: [40n, 0n, 0n, 0n], counts: [676, 0, 0, 0], votesCast: 676n, mean: 40n }],
    "several values on a ballot named through a typedef": [5, SEVERAL],
};

describe.skipIf(!HAS_CORE)("differential — a scalar proposal voted and counted", () => {
    beforeAll(async () => {
        await initK12();
    });

    for (const [name, [voteProcedure, expected]] of Object.entries(CASES)) {
        test(name, async () => {
            expect(readCount(runVote(await compileOurs(), voteProcedure))).toEqual(expected);
        }, 120_000);
    }

    toolchainTest(
        "every byte of state matches the clang build",
        wasiToolchain(),
        async () => {
            const directory = mkdtempSync(join(tmpdir(), "vote-count-"));

            try {
                const contractPath = join(directory, `${NAME}.h`);
                writeFileSync(contractPath, SOURCE);

                const built = await buildContractWithClang({ contractPath, contractName: NAME, slot: SLOT, corePath: CORE_PATH, outDir: directory, skipVerify: true });
                expect(built.ok).toBe(true);

                const native = new Uint8Array(readFileSync(built.wasmPath!));
                const ours = await compileOurs();

                for (const [voteProcedure, expected] of Object.values(CASES)) {
                    const nativeState = runVote(native, voteProcedure);

                    expect(readCount(nativeState)).toEqual(expected);
                    expect(runVote(ours, voteProcedure).findIndex((byte, index) => nativeState[index] !== byte)).toBe(-1);
                }
            } finally {
                rmSync(directory, { recursive: true, force: true });
            }
        },
        180_000,
    );
});
