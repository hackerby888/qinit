// A contract calls the static functions of another contract. Several of one name are an overload set, and the call picks among them as C++ does.
import { beforeAll, describe, expect, test } from "bun:test";
import { initK12 } from "@qinit/core";
import { compileContractWithTypeScript, loadQpiHeader } from "../../src/index";
import { DiagnosticSeverity } from "../../src/shared/enums";
import { toolchainTest, wasiToolchain } from "../support/container-toolchains";
import { clangBuilds, clangState, PARITY_ARENA_BYTES, PARITY_SLOT, runState } from "../support/parity-runner";
import { CORE_PATH, HAS_CORE } from "../../../../test-utils/paths";

const NAME = "OverEdge";

const contract = (members: string[], body: string, fileScope: string[] = []) => `using namespace QPI;
${fileScope.join("\n")}
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct StateData { uint64 result; uint64 spare; };
  ${members.join("\n  ")}
  struct Go_input {}; struct Go_output {};
  struct Go_locals { uint64 wide; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Go) { ${body} }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Go, 1); }
};`;

// what clang builds: one contract, with the called contract's members in a struct of its name at file scope. The lookup and the ranking are the same.
const twin = (callee: string[], caller: string[], body: string) => contract(caller, body, [`struct Counter { ${callee.join(" ")} uint64 unused; };`]);

const CODE = "enum class Code : uint8 { OK = 0, BAD = 1 };";
const PART = "struct Part { uint64 kept; };";
const NARROW = "static uint64 of(uint8 a) { return 1; }";
const WIDE = "static uint64 of(uint64 a) { return 2; }";

const PICKED: Record<string, [callee: string[], caller: string[], body: string, expected: bigint]> = {
    "an enum beside its integer": [[CODE, NARROW, "static uint64 of(Code a) { return 2; }"], [], "state.mut().result = Counter::of(Counter::Code::BAD) * 10 + Counter::of(static_cast<uint8>(1));", 21n],
    "an enum beside its integer, the enum's first": [[CODE, "static uint64 of(Code a) { return 2; }", NARROW], [], "state.mut().result = Counter::of(Counter::Code::BAD) * 10 + Counter::of(static_cast<uint8>(1));", 21n],
    "by width": [[NARROW, WIDE], [], "uint8 a = 1; uint64 b = 1; state.mut().result = Counter::of(a) * 10 + Counter::of(b);", 12n],
    "by width, the wide one first": [[WIDE, NARROW], [], "uint8 a = 1; uint64 b = 1; state.mut().result = Counter::of(a) * 10 + Counter::of(b);", 12n],
    "by sign": [["static uint64 of(sint64 a) { return 1; }", WIDE], [], "sint64 a = 1; uint64 b = 1; state.mut().result = Counter::of(a) * 10 + Counter::of(b);", 12n],
    "a promotion beside a conversion": [["static uint64 of(sint32 a) { return 1; }", WIDE], [], "uint8 a = 1; uint64 b = 1; state.mut().result = Counter::of(a);", 1n],
    "by count": [["static uint64 of(uint64 a) { return 1; }", "static uint64 of(uint64 a, uint64 b) { return 2; }"], [], "state.mut().result = Counter::of(1) * 10 + Counter::of(1, 2);", 12n],
    "a default argument": [["static uint64 of(uint64 a, uint64 b = 5) { return a + b; }", NARROW], [], "uint8 a = 1; uint64 b = 1; state.mut().result = Counter::of(b) * 10 + Counter::of(a);", 61n],
    "a class beside a number": [[PART, "static uint64 of(const Part& p) { return 1; }", WIDE], [], "Counter::Part part; part.kept = 3; state.mut().result = Counter::of(part) * 10 + Counter::of(7);", 12n],
    "by what is const": [[PART, "static uint64 of(Part& p) { return 1; }", "static uint64 of(const Part& p) { return 2; }"], [], "Counter::Part part; part.kept = 3; const Counter::Part& seen = part; state.mut().result = Counter::of(part) * 10 + Counter::of(seen);", 12n],
    "a class, one function alone": [[PART, "static uint64 of(const Part& p) { return p.kept; }"], [], "Counter::Part part; part.kept = 3; state.mut().result = Counter::of(part);", 3n],
    "a class written with the contract's name": [[PART, "static uint64 of(const Counter::Part& p) { return 1; }", WIDE], [], "Counter::Part part; part.kept = 3; state.mut().result = Counter::of(part) * 10 + Counter::of(7);", 12n],
    "the sign of the result, the second one's": [["static uint8 of(uint8 a) { return 1; }", "static sint64 of(uint64 a) { return -1; }"], [], "uint8 a = 1; uint64 b = 1; state.mut().result = static_cast<uint64>(Counter::of(a) < 0) * 10 + static_cast<uint64>(Counter::of(b) < 0);", 1n],
    "the width of the result, the second one's": [["static uint64 of(uint64 a) { return 1; }", "static uint8 of(uint8 a) { return 250; }"], [], "uint8 a = 1; uint64 b = 1; state.mut().result = static_cast<uint64>(Counter::of(a) + Counter::of(a) > 255) * 10 + static_cast<uint64>(~Counter::of(b) > 255);", 11n],
    "the result given to an overload": [["static uint8 of(uint8 a) { return 1; }", "static uint64 of(uint64 a) { return 5; }"], ["static uint64 which(uint8 a) { return 1; }", "static uint64 which(uint64 a) { return 2; }"], "uint8 a = 1; uint64 b = 1; state.mut().result = which(Counter::of(a)) * 10 + which(Counter::of(b));", 12n],
    "the result given to an overload, the wide one first": [["static uint64 of(uint64 a) { return 5; }", "static uint8 of(uint8 a) { return 1; }"], ["static uint64 which(uint8 a) { return 1; }", "static uint64 which(uint64 a) { return 2; }"], "uint8 a = 1; uint64 b = 1; state.mut().result = which(Counter::of(a)) * 10 + which(Counter::of(b));", 12n],
    "arithmetic at the width of the result": [["static uint64 of(uint64 a) { return 5; }", "static uint32 of(uint8 a) { return 5; }"], [], "uint8 a = 1; uint64 b = 1; state.mut().result = static_cast<uint64>((Counter::of(a) - 6) > 4294967295) * 10 + static_cast<uint64>((Counter::of(b) - 6) > 4294967295);", 1n],
    "arithmetic at the width of the result, the narrow one first": [["static uint32 of(uint8 a) { return 5; }", "static uint64 of(uint64 a) { return 5; }"], [], "uint8 a = 1; uint64 b = 1; state.mut().result = static_cast<uint64>((Counter::of(a) - 6) > 4294967295) * 10 + static_cast<uint64>((Counter::of(b) - 6) > 4294967295);", 1n],
    "the sign of the result, one function alone": [["static sint8 of(uint8 a) { return -1; }"], [], "uint8 a = 1; uint64 b = 1; state.mut().result = static_cast<uint64>(Counter::of(a) < 0);", 1n],
    "a function beside a template": [["static uint64 of(uint64 a) { return 1; }", "template <typename T> static uint64 of(const T& a) { return 2; }"], [], "uint8 a = 1; uint64 b = 1; state.mut().result = Counter::of(b) * 10 + Counter::of(a);", 12n],
    "a function beside a template, the type written": [["static uint64 of(uint64 a) { return 1; }", "template <typename T> static uint64 of(const T& a) { return 2; }"], [], "uint8 a = 1; uint64 b = 1; state.mut().result = Counter::of<uint64>(b);", 2n],
    "the sign of the result": [["static sint8 of(uint8 a) { return -1; }", "static uint64 of(uint64 a) { return 5; }"], [], "uint8 a = 1; uint64 b = 1; state.mut().result = static_cast<uint64>(Counter::of(a) < 0) * 10 + static_cast<uint64>(Counter::of(b) < 0);", 10n],
    "a result that refers to an object": [[PART, "static uint64& of(Part& p) { return p.kept; }", "static uint64 of(uint64 a) { return a; }"], [], "Counter::Part part; part.kept = 3; Counter::of(part) = 7; state.mut().result = part.kept * 10 + Counter::of(static_cast<uint64>(2));", 72n],
    "called by a function of its contract": [[NARROW, WIDE, "static uint64 both(uint8 a) { return of(a) * 10 + of(static_cast<uint64>(a)); }"], [], "state.mut().result = Counter::both(1);", 12n],
    "called by a function of its contract, by its whole name": [[NARROW, WIDE, "static uint64 both(uint8 a) { return Counter::of(a) * 10 + Counter::of(static_cast<uint64>(a)); }"], [], "state.mut().result = Counter::both(1);", 12n],
    "one function alone": [["static uint64 of(uint64 a) { return a + 1; }"], [], "uint8 a = 1; uint64 b = 1; state.mut().result = Counter::of(a);", 2n],
    "functions that return nothing": [["static void set(uint64& out, uint8 a) { out = 1; }", "static void set(uint64& out, uint64 a) { out = 2; }"], [], "uint8 a = 1; uint64 b = 1; uint64 x = 0; uint64 y = 0; Counter::set(x, a); Counter::set(y, b); state.mut().result = x * 10 + y;", 12n],
    "beside the caller's own of the name": [[NARROW, WIDE], ["static uint64 of(uint64 a) { return 9; }"], "uint8 a = 1; uint64 b = 1; state.mut().result = of(b) * 100 + Counter::of(a) * 10 + Counter::of(b);", 912n],
    "an argument that changes something": [[NARROW, WIDE], ["static uint64 step(uint64& c) { c += 1; return c; }"], "uint64 c = 0; state.mut().result = Counter::of(step(c)) * 10 + c;", 21n],
};

const REFUSED_BY_BOTH: Record<string, [callee: string[], caller: string[], body: string, message: RegExp]> = {
    "a literal between two widths": [[NARROW, WIDE], [], "state.mut().result = Counter::of(1);", /ambiguous call to Counter::of/],
    "none takes it": [[PART, NARROW, WIDE], [], "Counter::Part part; part.kept = 3; state.mut().result = Counter::of(part);", /no overload of 'Counter::of' takes these/],
};

const errorsOf = (built: { diagnostics: Array<{ severity: DiagnosticSeverity; message: string }> }) => built.diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.ERROR).map((diagnostic) => diagnostic.message).join(" | ");

async function throughACall(calleeMembers: string[], members: string[], body: string) {
    const options = { qpiHeader: loadQpiHeader(CORE_PATH), arenaSizeBytes: PARITY_ARENA_BYTES };
    const called = { name: "Counter", source: contract(calleeMembers, "state.mut().result = 0;"), slot: PARITY_SLOT - 1 };
    const callee = await compileContractWithTypeScript({ ...options, source: called.source, contractName: called.name, slot: called.slot });
    expect(errorsOf(callee)).toBe("");

    return compileContractWithTypeScript({ ...options, callees: [callee.idl!], calleeSources: [called], source: contract(members, body), contractName: NAME, slot: PARITY_SLOT });
}

describe.skipIf(!HAS_CORE)("edge audit — the static functions of a called contract", () => {
    beforeAll(async () => {
        await initK12();
    });

    describe("several of one name", () => {
        for (const [name, [callee, caller, body, expected]] of Object.entries(PICKED)) {
            test(name, async () => {
                const built = await throughACall(callee, caller, body);

                expect(errorsOf(built)).toBe("");
                expect(runState(built.wasm).resultWord).toBe(expected);
            });

            toolchainTest(`${name}, as clang builds it`, wasiToolchain(), async () => {
                expect((await clangState(NAME, twin(callee, caller, body), "edge")).resultWord).toBe(expected);
            });
        }
    });

    describe("what both compilers refuse", () => {
        for (const [name, [callee, caller, body, message]] of Object.entries(REFUSED_BY_BOTH)) {
            test(name, async () => {
                let refusal: string;
                try {
                    refusal = errorsOf(await throughACall(callee, caller, body));
                } catch (error) {
                    refusal = String(error);
                }

                expect(refusal).toMatch(message);
            });

            toolchainTest(`${name}, as clang refuses it`, wasiToolchain(), async () => {
                expect(await clangBuilds(NAME, twin(callee, caller, body), "edge")).toBe(false);
            });
        }
    });
});
