// The explorer reads a transaction's input from nothing but its inputType and the contract's IDL, so these pin naming an entry and decoding bytes back.
import { expect, test } from "bun:test";
import { extractIdl } from "@qinit/build";
import { encodeInputFormat } from "@qinit/proto";
import { decodeTxInput, entryFor, lazyContractIdls } from "../../src/contracts/idl-lookup";
import { inputTypeLabel } from "../../src/commands/deploy-interact/explorer/chrome";

const SOURCE = `
using namespace QPI;
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct StateData { uint64 counter; };

  struct IssueAsset_input { uint64 assetName; sint64 numberOfShares; sint8 decimals; };
  typedef NoData IssueAsset_output;
  PUBLIC_PROCEDURE(IssueAsset)
  {
    state.mut().counter = input.assetName;
  }

  struct Point { sint32 x; sint32 y; };
  struct Move_input { Point at; uint64 when; };
  typedef NoData Move_output;
  PUBLIC_PROCEDURE(Move)
  {
    state.mut().counter = input.when;
  }

  typedef NoData Ping_input;
  typedef NoData Ping_output;
  PUBLIC_PROCEDURE(Ping)
  {
    state.mut().counter = 1;
  }

  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_PROCEDURE(IssueAsset, 1);
    REGISTER_USER_PROCEDURE(Ping, 2);
    REGISTER_USER_PROCEDURE(Move, 3);
  }
};
`;

const idl = extractIdl(SOURCE, "Sample", { slot: 4 });
const idls = new Map([[4, idl]]);
const entryNamed = (name: string) => idl.procedures.find((entry) => entry.name === name)!;

test("an entry is resolved by slot and inputType, and named", () => {
    expect(entryFor(4, 1, idls)?.name).toBe("IssueAsset");
    expect(entryFor(4, 99, idls)).toBeUndefined();
    expect(entryFor(9, 1, idls)).toBeUndefined();
    expect(entryFor(null, 1, idls)).toBeUndefined();

    expect(inputTypeLabel(4, 1, idls)).toBe("1 IssueAsset");
    expect(inputTypeLabel(4, 0, idls)).toBe("0");
    expect(inputTypeLabel(null, 3, idls)).toBe("3");
});

test("input bytes decode to named fields and back to the --in format", async () => {
    const entry = entryNamed("IssueAsset");
    const bytes = await encodeInputFormat("1096040772uint64, 1000000000sint64, -3sint8");

    const decoded = await decodeTxInput(entry, bytes);

    expect(decoded.fields).toEqual([
        ["assetName", "1096040772"],
        ["numberOfShares", "1000000000"],
        ["decimals", "-3"],
    ]);
    expect(decoded.inputFormat).toBe("1096040772uint64, 1000000000sint64, -3sint8");
    expect(await encodeInputFormat(decoded.inputFormat!)).toEqual(bytes);
});

test("a short input is zero-padded the way the engine's dispatch frame pads it", async () => {
    const entry = entryNamed("IssueAsset");
    const full = await encodeInputFormat("7uint64, 0sint64, 0sint8");

    const decoded = await decodeTxInput(entry, full.subarray(0, 8));

    expect(decoded.fields.map(([, value]) => value)).toEqual(["7", "0", "0"]);
});

// A struct field is a record, not a list: it has to keep its own field names rather than collapse to the positional array the ABI decoder hands back.
test("a nested struct field keeps its field names", async () => {
    const entry = entryNamed("Move");
    const bytes = await encodeInputFormat("{1sint32, 2sint32}, 3026uint64");

    const decoded = await decodeTxInput(entry, bytes);

    expect(decoded.fields).toEqual([
        ["at", "{x: 1, y: 2}"],
        ["when", "3026"],
    ]);
});

test("an entry with no input has nothing to show", async () => {
    const decoded = await decodeTxInput(entryNamed("Ping"), new Uint8Array(0));

    expect(decoded.fields).toEqual([]);
    expect(decoded.inputFormat).toBeUndefined();
});

// the explorer, the debugger and a traced call hold one table of every contract's idl; building one parses a header, so the table may only build what is asked for.
test("the idl table builds a slot's idl when it is asked for, once", () => {
    const reads: string[] = [];
    const system = (name: string, index: number, broken = false) => ({
        index,
        name,
        stateType: name,
        file: `${name}.h`,
        source: `SOURCE_OF_${name}`,
        get idl() {
            reads.push(name);
            if (broken) {
                throw new Error(`${name} does not parse`);
            }
            return { name, functions: [], procedures: [{ name: "Go", inputType: 7 }] };
        },
    });
    const idls = lazyContractIdls({ user: [], system: [system("QX", 1), system("QUTIL", 4), system("BROKEN", 9, true)] as any });

    expect(reads).toEqual([]);
    expect(idls.get(4)?.name).toBe("QUTIL");
    expect(entryFor(4, 7, idls)?.name).toBe("Go");
    expect(reads).toEqual(["QUTIL"]);

    expect(idls.get(9)).toBeUndefined();
    expect(idls.get(9)).toBeUndefined();
    expect(idls.get(77)).toBeUndefined();
    expect(reads).toEqual(["QUTIL", "BROKEN"]);
});
