// Every declaration is its own variable, and a name means what C++ says it means: the nearest declaration in scope, then the member, then the constant.
import { beforeAll, describe, expect, test } from "bun:test";
import { initK12 } from "@qinit/core";
import { getQpiContext } from "../../src/driver/qpi-context";
import { resolveBlockScopes } from "../../src/frontend/validation/block-scope-resolver";
import { compileContractWithTypeScript, Lexer, loadQpiHeader, Parser } from "../../src/index";
import { DiagnosticSeverity } from "../../src/shared/enums";
import { toolchainTest, wasiToolchain } from "../support/container-toolchains";
import { edgeCompiler, edgeProbe } from "../support/edge-compile";
import { clangState, PARITY_ARENA_BYTES, PARITY_SLOT, runState } from "../support/parity-runner";
import { CORE_PATH, HAS_CORE } from "../../../../test-utils/paths";

const NAME = "ScopeEdge";
const compile = edgeCompiler(NAME);
const probe = edgeProbe(NAME);

// no member here is named `held` or `index`: a block local that hides a member's name was renamed before this fix, and the rows must not lean on that.
const MEMBERS = `
  static constexpr uint64 LIMIT = 7;
  static constexpr uint64 SIZE = 2;
  enum Shade { DARK = 3, LIGHT = 4 };
  struct Pair { uint64 first; uint64 second; };
  struct Other { uint64 only; };
  struct Box { uint64 kept; uint64 get() const { return kept; } template <typename T> uint64 as() const { return (T)kept; } };
  static uint64 take(uint64 value) { return value; }
  static uint64 mark(uint64& target, uint64 value) { target += value; return value; }
  static void five8(sint8& target) { target = 5; }
  static void five32(sint32& target) { target = 5; }
  static uint64 siblings() { uint64 total = 0; { uint8 held = 200; held += 100; total = held; } { uint64 held = 300; total += held; } return total; }
  static uint64 pickLater() { { uint8 held = 9; if (held == 0) { return 1; } } uint64 held = 300; return held; }
  template <typename T> static uint64 twice(T value) { { uint8 value = 200; value += 100; } return value; }
  template <typename T> static uint64 siblingsT(T seed) { uint64 total = seed; { uint8 held = 200; held += 100; total += held; } { uint64 held = 300; total += held; } return total; }
  struct Worker { uint64 runs; uint64 run() { uint64 total = 0; { uint8 held = 200; held += 100; total = held; } { uint64 held = 300; total += held; } runs++; return total; } };
  struct Starter { uint64 seen; Starter() { { uint8 held = 200; held += 100; seen = held; } { uint64 held = 300; seen += held; } } };
  struct Counted { uint64 count; Counted() { count = 7; count += 1; } };
  struct Stamp {
    uint64 a;
    friend bool operator==(const Stamp& left, const Stamp& right) {
      { uint8 held = 200; held += 100; if (held != 44) { return false; } }
      { uint64 held = 300; if (held != 300) { return false; } }
      return left.a == right.a;
    }
  };
  struct Acc {
    uint64 total;
    void assign(uint64& out) { uint64 total = 1; total = 2; out = total; }
    void compound(uint64& out) { uint64 total = 1; total += 5; total++; out = total; }
    void byReference(uint64& out) { sint32 total = -1; five32(total); out = total; }
    void member(uint64& out) { total += 2; out = total; }
  };`;

const contract = (body: string, members = "") => `using namespace QPI;
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
${MEMBERS}
${members}
  struct StateData { uint64 result; };
  struct Go_input {}; struct Go_output {};
  struct Go_locals { uint64 wide; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Go) { ${body} }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Go, 1); }
};`;

// a row may bring a member of its own: a helper is emitted whether or not it is called, so one that fails to compile would fail every row.
type Rows = Record<string, [body: string, expected: bigint, members?: string]>;

const NAMED = "static uint64 named() { uint64 input = 1; uint64 output = 2; uint64 locals = 3; uint64 state = 4; input += 10; output += 20; locals += 30; state += 40; return input + output + locals + state; }";

const NARROW = "uint8 held = 200; held += 100;";
const WIDE = "uint64 held = 300;";
const set = "state.mut().result = held;";
const add = "state.mut().result += held;";
const result = (expression: string) => `state.mut().result = ${expression};`;

// every loop carries its own exit, so a counter that wraps at the wrong width ends the row with a wrong number, not a hang.
const SHAPES: Rows = {
    "two blocks": [`{ ${NARROW} ${set} } { ${WIDE} ${add} }`, 344n],
    "three blocks": ["{ uint8 held = 255; held += 1; state.mut().result = held; } { uint16 held = 65535; held += 1; state.mut().result += held; } { uint64 held = 65536; state.mut().result += held; }", 65536n],
    "two for loops": ["uint64 rounds = 0; for (uint8 index = 0; index < 3; index++) { rounds++; } for (uint64 index = 250; index < 260; index++) { rounds++; if (rounds > 40) { break; } } state.mut().result = rounds;", 13n],
    "a for header, then a block": [`uint64 rounds = 0; for (uint8 held = 250; rounds < 1; rounds++) { held += 10; ${set} } { ${WIDE} ${add} }`, 304n],
    "two while bodies": [`uint64 once = 0; while (once < 1) { ${NARROW} ${set} once++; } while (once < 2) { ${WIDE} ${add} once++; }`, 344n],
    "two do-while bodies": [`do { ${NARROW} ${set} } while (0); do { ${WIDE} ${add} } while (0);`, 344n],
    "the arms of an if": [`uint64 yes = 1; if (yes) { ${NARROW} ${set} } else { ${WIDE} ${set} } if (!yes) { uint8 held = 1; ${add} } else { ${WIDE} ${add} }`, 344n],
    "unbraced arms": ["uint64 no = 0; locals.wide = 0; if (no) uint8 held = mark(locals.wide, 1); else uint64 held = mark(locals.wide, 300); state.mut().result = locals.wide;", 300n],
    "two switch cases": [`for (uint64 pick = 1; pick <= 2; pick++) { switch (pick) { case 1: { ${NARROW} ${add} break; } case 2: { ${WIDE} ${add} break; } default: break; } }`, 344n],
    "a block, then the function level": [`{ ${NARROW} ${set} } ${WIDE} ${add}`, 344n],
    "a block in a loop body, then a block": [`for (uint64 at = 0; at < 3; at++) { uint8 held = 250; held += 10; ${add} } { ${WIDE} ${add} }`, 312n],
    "a block two levels deep, then a block": [`{ { ${NARROW} ${set} } } { ${WIDE} ${add} }`, 344n],
    "a shadow inside each of two blocks": [`{ uint8 held = 200; { uint16 held = 65535; held += 2; ${set} } held += 100; ${add} } { uint64 held = 300; { uint32 held = 7; ${add} } ${add} }`, 352n],
};

const TYPE_PAIRS: Rows = {
    "narrow, then wide": [`{ ${NARROW} ${set} } { ${WIDE} ${add} }`, 344n],
    "wide, then narrow": [`{ ${WIDE} ${set} } { ${NARROW} ${add} }`, 344n],
    "unsigned, then signed": ["{ uint32 held = 0; held -= 1; state.mut().result = held > 5 ? 10 : 0; } { sint32 held = 0; held -= 1; state.mut().result += held < 0 ? 1 : 0; }", 11n],
    "signed, then unsigned": ["{ sint32 held = 0; held -= 1; state.mut().result = held < 0 ? 10 : 0; } { uint32 held = 0; held -= 1; state.mut().result += held > 5 ? 1 : 0; }", 11n],
    "a scalar, then a struct": ["{ uint64 held = 1; state.mut().result = held; } { Pair held; held.first = 2; held.second = 3; state.mut().result += held.first + held.second; }", 6n],
    "a struct, then a scalar": ["{ Pair held; held.first = 2; held.second = 3; state.mut().result = held.first + held.second; } { uint64 held = 1; state.mut().result += held; }", 6n],
    "a scalar, then an array": ["{ uint64 held = 1; state.mut().result = held; } { uint64 held[2] = {2, 3}; state.mut().result += held[0] + held[1]; }", 6n],
    "an array, then a scalar": ["{ uint64 held[2] = {2, 3}; state.mut().result = held[0] + held[1]; } { uint64 held = 1; state.mut().result += held; }", 6n],
    "a scalar, then a container": ["{ uint64 held = 1; state.mut().result = held; } { HashMap<uint64, uint64, 16> held; held.reset(); held.set(1, 5); uint64 got = 0; held.get(1, got); state.mut().result += got; }", 6n],
    "bool, then uint64": ["{ bool held = true; state.mut().result = held ? 1 : 0; } { uint64 held = 300; state.mut().result += held; }", 301n],
    "uint64, then bool": ["{ uint64 held = 300; state.mut().result = held; } { bool held = 5; state.mut().result += held; }", 301n],
    "two auto locals of two types": ["{ auto held = (uint8)200; held += 100; state.mut().result = held; } { auto held = 300ULL; state.mut().result += held; }", 344n],
    "two struct types": ["{ Pair held; held.first = 2; held.second = 3; Pair copy; copy = held; state.mut().result = copy.first + copy.second; } { Other held; held.only = 4; Other copy; copy = held; state.mut().result += copy.only; }", 9n],
};

// a first block holds 9 under the same name: a read the pass failed to rewrite would find that 9, not the 300 its own block declares.
const READS: Rows = Object.fromEntries(
    Object.entries({
        "a unary operand": [`${WIDE} ${result("~held")}`, BigInt.asUintN(64, ~300n)],
        "a binary operand": [`${WIDE} ${result("held + 1")}`, 301n],
        "a compound assignment": [`${WIDE} held += 5; ${set}`, 305n],
        "an increment": [`${WIDE} held++; ${set}`, 301n],
        "a ternary": [`${WIDE} ${result("held > 250 ? held : 0")}`, 300n],
        "a member access": [`Pair held; held.first = 300; held.second = 0; ${result("held.first")}`, 300n],
        "a subscript object": [`uint64 held[2] = {300, 7}; ${result("held[0]")}`, 300n],
        "a subscript index": [`uint64 list[2] = {7, 300}; uint64 held = 1; ${result("list[held]")}`, 300n],
        "a call argument": [`${WIDE} ${result("take(held)")}`, 300n],
        "the object of a method call": [`Box held; held.kept = 300; ${result("held.get()")}`, 300n],
        "the object of a template method call": [`Box held; held.kept = 300; ${result("held.as<uint64>()")}`, 300n],
        "a constructor argument": [`${WIDE} Pair made{held, 1}; ${result("made.first")}`, 300n],
        "a braces list": [`${WIDE} uint64 list[2] = {held, 1}; ${result("list[0]")}`, 300n],
        "a C cast": [`${WIDE} ${result("(uint64)held")}`, 300n],
        "a static_cast": [`${WIDE} ${result("static_cast<uint64>(held)")}`, 300n],
        "parentheses": [`${WIDE} ${result("(held)")}`, 300n],
        "sizeof": [`${WIDE} ${result("sizeof(held)")}`, 8n],
        "a declaration initializer": [`${WIDE} uint64 copy = held; ${result("copy")}`, 300n],
        "an if condition": [`${WIDE} if (held == 300) { ${result("5")} }`, 5n],
        "a while condition": [`${WIDE} uint64 once = 0; while (held == 300 && once < 1) { once++; ${result("5")} }`, 5n],
        "a do-while condition": [`${WIDE} uint64 rounds = 0; do { rounds++; } while (held != 300 && rounds < 3); ${result("rounds")}`, 1n],
        "a for condition": [`${WIDE} uint64 rounds = 0; for (; held == 300 && rounds < 1; rounds++) { } ${result("rounds")}`, 1n],
        "a for update": [`${WIDE} uint64 seen = 0; for (uint64 at = 0; at < 1; at++, seen += held) { } ${result("seen")}`, 300n],
        "a switch condition": [`${WIDE} switch (held) { case 300: ${result("5")} break; default: ${result("6")} break; }`, 5n],
    } as Rows).map(([name, [body, expected]]) => [name, [`{ uint8 held = 9; ${set} } { ${body} }`, expected]]),
);

const BODIES: Rows = {
    "a static helper": [result("siblings()"), 344n],
    "a helper that returns the later one": [result("pickLater()"), 300n],
    "a compiled struct method": [`Worker worker; worker.runs = 0; ${result("worker.run() + worker.runs")}`, 345n],
    "a default constructor": [`Starter starter; ${result("starter.seen")}`, 344n],
    "a function template": [result("siblingsT<uint64>(0)"), 344n],
    "a template parameter shadowed in a block": [result("twice<uint64>(300)"), 300n],
    "a friend operator body": [`Stamp one; one.a = 1; Stamp two; two.a = 1; ${result("one == two ? 5 : 9")}`, 5n],
};

const OUTER_NAMES: Rows = {
    "a constant read before a local of its name": [`${result("LIMIT")} uint64 LIMIT = 2; state.mut().result += LIMIT;`, 9n],
    "a constant read after a block that declared its name": [`{ uint64 LIMIT = 2; ${result("LIMIT")} } state.mut().result += LIMIT;`, 9n],
    "a constant read after an unbraced declaration of its name": [`uint64 yes = 1; if (yes) uint64 LIMIT = 1; ${result("LIMIT")}`, 7n],
    "a constant read after an unbraced else": [`uint64 no = 0; if (no) { } else uint64 LIMIT = 1; ${result("LIMIT")}`, 7n],
    "a constant read after an unbraced while body": [`uint64 once = 0; while (once < 1) uint64 LIMIT = ++once; ${result("LIMIT")}`, 7n],
    "a constant read after an unbraced do body": [`do uint64 LIMIT = 1; while (0); ${result("LIMIT")}`, 7n],
    "a local named like an enumerator": [`uint64 DARK = 10; DARK += 1; ${result("DARK + LIGHT")}`, 15n],
    "a local named like a type": [`uint64 Pair = 10; Pair += 1; ${result("Pair")}`, 11n],
    "locals named input, output, locals and state in a helper": [result("named()"), 110n, NAMED],
    "a method local named like a field, assigned": [`Acc acc; acc.total = 40; locals.wide = 0; acc.assign(locals.wide); ${result("locals.wide + acc.total")}`, 42n],
    "a method local named like a field, compound": [`Acc acc; acc.total = 40; locals.wide = 0; acc.compound(locals.wide); ${result("locals.wide + acc.total")}`, 47n],
    "a method local named like a field, by reference": [`Acc acc; acc.total = 40; locals.wide = 0; acc.byReference(locals.wide); ${result("locals.wide + acc.total")}`, 45n],
    "a field with no local of its name": [`Acc acc; acc.total = 40; locals.wide = 0; acc.member(locals.wide); ${result("locals.wide + acc.total")}`, 84n],
    "a caller local named like a constructor's field": [`uint64 count = 100; Counted made; ${result("made.count * 1000 + count")}`, 8100n],
};

const WITH_REFERENCES: Rows = {
    "a narrow local passed by reference in each block": [`{ sint8 held = -1; five8(held); ${set} } { sint32 held = -1; five32(held); ${add} }`, 10n],
};

// every declarator of a for header belongs to the loop: set once before the first round, kept across rounds, and gone after the last.
const FOR_HEADERS: Rows = {
    "two declarators, both stepped": [`uint64 sum = 0; for (uint64 at = 0, step = 10; at < 3; at++, step++) { sum += step; } ${result("sum")}`, 33n],
    "the second changed in the body": [`uint64 sum = 0; for (uint64 at = 0, step = 10; at < 3; at++) { sum += step; step += 5; } ${result("sum")}`, 45n],
    "three declarators": [`uint64 sum = 0; for (uint64 at = 0, step = 10, far = 100; at < 2; at++, step++, far++) { sum += step + far; } ${result("sum")}`, 222n],
    "the second as the bound": [`uint64 sum = 0; for (uint64 at = 0, end = 3; at < end; at++) { sum += 1; } ${result("sum")}`, 3n],
    "the second set from the first": [`uint64 sum = 0; for (uint64 at = 2, step = at * 10; at < 4; at++) { sum += step; } ${result("sum")}`, 40n],
    "the second hides an outer local": [`uint64 step = 100; uint64 sum = 0; for (uint64 at = 0, step = 1; at < 2; at++) { sum += step; } ${result("sum * 1000 + step")}`, 2100n],
    "two loops with two types for the second": [`uint64 sum = 0; for (uint64 at = 0, held = 300; at < 1; at++) { sum += held; } for (uint8 at = 0, held = 200; at < 1; at++) { held += 100; sum += held; } ${result("sum")}`, 344n],
    "a narrow second that wraps": [`uint64 sum = 0; for (uint8 at = 0, small = 250; at < 3; at++) { small += 4; sum += small; } ${result("sum")}`, 262n],
    "nested loops, two declarators each": [`uint64 sum = 0; for (uint64 a = 0, b = 10; a < 2; a++, b++) { for (uint64 c = 0, d = 100; c < 2; c++, d++) { sum += b + d; } } ${result("sum")}`, 444n],
    "an array as the second declarator": [`uint64 sum = 0; for (uint64 at = 0, list[2] = {5, 6}; at < 2; at++) { sum += list[at]; } ${result("sum")}`, 11n],
    "the second passed by reference": [`uint64 sum = 0; for (sint32 at = 0, held = -1; at < 1; at++) { five32(held); sum = held; } ${result("sum")}`, 5n],
    "an expression list in place of a declaration": [`uint64 a; uint64 b; uint64 sum = 0; for (a = 0, b = 10; a < 3; a++, b++) { sum += b; } ${result("sum")}`, 33n],
    "two declarators in a statement inside the body": [`uint64 sum = 0; for (uint64 at = 0; at < 3; at++) { const uint64 one = 1, two = 2; sum += one + two; } ${result("sum")}`, 9n],
};

// what already worked must stay as it is.
const UNCHANGED: Rows = {
    "the same type in both blocks": ["{ uint64 held = 300; state.mut().result = held; } { uint64 held = 44; state.mut().result += held; }", 344n],
    "a nested block that shadows": [`uint8 held = 200; { ${WIDE} ${set} } held += 100; ${add}`, 344n],
    "a name used once": [`${NARROW} ${set}`, 44n],
    "a struct declared in the body": ["struct Local { uint64 a; uint64 b; }; Local made; made.a = 5; made.b = 6; state.mut().result = made.a * 10 + made.b;", 56n],
    "a typedef declared in the body": ["typedef uint8 Small; Small small = 200; small += 100; state.mut().result = small;", 44n],
    "the same struct declared in two bodies": ["struct Local { uint64 x; }; Local made; made.x = 1; state.mut().result = sizeof(Local) * 100 + other();", 808n, "static uint64 other() { struct Local { uint64 x; }; Local made; made.x = 5; return sizeof(Local); }"],
};

const TABLES: Record<string, Rows> = {
    "the shape of the scopes": SHAPES,
    "the two types": TYPE_PAIRS,
    "a read of the renamed local": READS,
    "the kind of function body": BODIES,
    "a local against an outer name": OUTER_NAMES,
    "with a reference": WITH_REFERENCES,
    "the declarators of a for header": FOR_HEADERS,
    "what must not change": UNCHANGED,
};

// errors that must stay errors, each naming the variable as it was written.
const REFUSED: Record<string, [string, string, RegExp]> = {
    "the same name twice in one block": ["uint64 held = 1; uint64 held = 2;", "", /'held' is already declared in this scope/],
    "the same name twice after an earlier block": ["{ uint8 held = 1; } uint64 held = 2; uint64 held = 3;", "", /'held' is already declared in this scope/],
    "a use before the declaration": ["state.mut().result = held; uint64 held = 1;", "", /'held' is used before its declaration/],
    "a use after the block closed": ["{ uint64 held = 1; } state.mut().result = held;", "", /'held' is used before its declaration/],
    "a use between a closed block and a later declaration": ["{ uint8 held = 1; } state.mut().result = held; uint64 held = 2;", "", /'held' is used before its declaration/],
    "a local that redeclares a parameter": ["state.mut().result = again(1);", "static uint64 again(uint64 value) { uint64 value = 2; return value; }", /'value' is already declared in this scope/],
    "a second for declarator used after its loop": ["for (uint64 at = 0, step = 1; at < 1; at++) { } state.mut().result = step;", "", /'step' is used before its declaration/],
    "the same name twice in a for header": ["for (uint64 at = 0, at = 1; at < 2; at++) { }", "", /'at' is already declared in this scope/],
    "a static local in a second block": ["{ uint8 held = 1; } { static uint64 held = 2; }", "", /static local variable 'held' is not allowed/],
    // type names are kept program-wide: a second meaning for one is refused, never given the first one's layout.
    "two structs of one name in two bodies": ["struct Local { uint64 x; uint64 y; }; Local made; made.x = 1; made.y = 2; state.mut().result = sizeof(Local) + other();", "static uint64 other() { struct Local { uint64 x; }; Local made; made.x = 5; return sizeof(Local); }", /struct 'Local' is declared in a function body/],
    "two structs of one name in two blocks": ["{ struct Local { uint64 x; }; Local made; made.x = 1; } { struct Local { uint64 x; uint64 y; }; Local made; made.y = 2; }", "", /struct 'Local' is declared in a function body/],
    "a struct in a body named like a contract struct": ["struct Pair { uint64 single; }; Pair made; made.single = 3; state.mut().result = sizeof(Pair);", "", /struct 'Pair' is declared in a function body/],
    "two typedefs of one name in two bodies": ["typedef uint64 Wide; Wide wide = 300; state.mut().result = wide + other();", "static uint64 other() { typedef uint8 Wide; Wide wide = 200; wide += 100; return wide; }", /typedef 'Wide' is declared in a function body/],
    // a local is not a constant this compiler can evaluate; the contract constant of the same name must not answer in its place.
    "a const local of a constant's name as an array bound": ["const uint64 SIZE = 4; uint64 list[SIZE]; state.mut().result = sizeof(list);", "", /cannot evaluate 'SIZE' as a constant/],
    "the same in a second block": ["{ uint64 SIZE = 1; } { const uint64 SIZE = 4; uint64 list[SIZE]; state.mut().result = sizeof(list); }", "", /cannot evaluate 'SIZE' as a constant/],
    "a const local of a constant's name as a template argument": ["const uint64 SIZE = 4; Array<uint64, SIZE> list; state.mut().result = sizeof(list);", "", /cannot evaluate 'SIZE' as a constant/],
};

describe.skipIf(!HAS_CORE)("edge audit — one name in several scopes", () => {
    beforeAll(async () => {
        await initK12();
    });

    for (const [table, rows] of Object.entries(TABLES)) {
        describe(table, () => {
            for (const [name, [body, expected, members]] of Object.entries(rows)) {
                test(name, async () => {
                    expect((await probe(contract(body, members))).resultWord).toBe(expected);
                });

                // clang says first whether the pinned value is what C++ gives, then every byte of state has to match.
                toolchainTest(`${name}, as clang builds it`, wasiToolchain(), async () => {
                    const clang = await clangState(NAME, contract(body, members), "edge");
                    expect(clang.resultWord).toBe(expected);
                    expect((await probe(contract(body, members))).digest).toBe(clang.digest);
                });
            }
        });
    }

    describe("what stays an error", () => {
        for (const [name, [body, members, message]] of Object.entries(REFUSED)) {
            test(name, async () => {
                const errors = (await compile(contract(body, members))).diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.ERROR);
                const text = errors.map((diagnostic) => diagnostic.message).join("\n");

                expect(text).toMatch(message);
                expect(text).not.toContain("__blk");
            });
        }
    });

    // a callee is parsed apart from the caller and never validated; its bodies are lowered into the caller all the same.
    test("a helper of a callee contract", async () => {
        const options = { qpiHeader: loadQpiHeader(CORE_PATH), arenaSizeBytes: PARITY_ARENA_BYTES };
        const calleeSource = contract("state.mut().result = 0;");
        const callee = await compileContractWithTypeScript({ ...options, source: calleeSource, contractName: "Counter", slot: PARITY_SLOT - 1 });
        const callerSource = contract("state.mut().result = Counter::siblings();");
        const callees = { callees: [callee.idl!], calleeSources: [{ name: "Counter", source: calleeSource, slot: PARITY_SLOT - 1 }] };
        const caller = await compileContractWithTypeScript({ ...options, ...callees, source: callerSource, contractName: NAME, slot: PARITY_SLOT });

        expect(caller.diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.ERROR)).toEqual([]);
        expect(runState(caller.wasm).resultWord).toBe(344n);
    });

    // the proxy bodies are found by these two names, so the pass must leave them as written.
    test("the library pass keeps the proxy aliases their names", () => {
        const setProposal = getQpiContext(loadQpiHeader(CORE_PATH)).lib.templateMethods.get("QpiContextProposalProcedureCall")?.get("setProposal");
        const declared = JSON.stringify(setProposal?.body ?? null);

        expect(declared).toContain('"name":"pv"');
        expect(declared).toContain('"name":"qpi"');
        expect(declared).toContain("__blk");
    });

    // an impl file holds bodies only: a block local there hides a name only its header declares.
    test("a body-only unit takes the outer names of its header", () => {
        const parse = (source: string) => new Parser(new Lexer(source).tokenize()).parseTranslationUnit().declarations;
        const header = parse("uint64 limit;");
        const alone = parse("void f() { { uint64 limit = 1; } }");
        const withHeader = parse("void f() { { uint64 limit = 1; } }");

        resolveBlockScopes(alone);
        resolveBlockScopes(withHeader, header);

        expect(JSON.stringify(alone)).not.toContain("__blk");
        expect(JSON.stringify(withHeader)).toContain("limit__blk1");
    });

    test("a second run of the scope pass changes nothing", () => {
        const unit = new Parser(new Lexer("void f(uint64 p) { { uint8 x = 1; } { uint64 x = 2; x = x + p; } uint64 x = 3; }").tokenize()).parseTranslationUnit();

        resolveBlockScopes(unit.declarations);
        const once = JSON.stringify(unit.declarations);
        resolveBlockScopes(unit.declarations);

        expect(once).toContain("x__blk1");
        expect(once).toContain("x__blk2");
        expect(JSON.stringify(unit.declarations)).toBe(once);
    });

    test("a print of a renamed local is labelled with the name as written", async () => {
        const compiled = await compile(contract("for (uint8 index = 0; index < 1; index++) { } for (uint64 index = 0; index < 1; index++) { CC_PRINT(index); }"));
        const labels = (compiled.idl?.cheats ?? []).flatMap((cheat) => cheat.parts.map((part) => part.expr));

        expect(labels).toContain("index");
    });
});
