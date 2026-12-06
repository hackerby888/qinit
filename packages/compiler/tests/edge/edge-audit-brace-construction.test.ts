// A struct made from braces holds what C++ puts in it, field by field; what cannot be put there is refused, never left zero.
import { beforeAll, describe, expect, test } from "bun:test";
import { initK12 } from "@qinit/core";
import { DiagnosticSeverity } from "../../src/shared/enums";
import { toolchainTest, wasiToolchain } from "../support/container-toolchains";
import { edgeCompiler, edgeProbe } from "../support/edge-compile";
import { clangState } from "../support/parity-runner";
import { HAS_CORE } from "../../../../test-utils/paths";

const NAME = "BraceEdge";
const compile = edgeCompiler(NAME);
const probe = edgeProbe(NAME);

// the helpers here compile for every row; a member only one row can afford comes with that row.
const MEMBERS = `
  struct Pair { uint64 first; uint64 second; };
  struct Outer { Pair inner; uint64 tail; };
  struct Front { uint64 head; Pair inner; };
  struct WithId { id owner; uint64 tail; };
  struct WithArray { Array<uint64, 4> list; uint64 tail; };
  struct WithC { uint64 list[3]; uint64 tail; };
  struct Deep { Outer outer; uint64 tail; };
  struct Wide { uint128 big; uint64 tail; };
  struct Grid { uint64 cells[2][2]; uint64 tail; };
  struct Pairs { Pair list[2]; uint64 tail; };
  struct HasWithC { WithC inner; uint64 tail; };
  struct Defaults { uint64 a; uint64 b = 7; };
  struct BracedDefault { uint64 a; uint64 b{9}; };
  struct StructDefault { uint64 a; Pair pair = {1, 2}; };
  struct CallDefault { uint64 a; uint64 b = sizeof(Pair) + 1; };
  struct IdDefault { uint64 a; id owner = NULL_ID; };
  struct ZeroDefaults { uint64 a = 0; bool flag = false; Pair pair = {}; uint64 list[2] = {0, 0}; uint64 none{}; uint64 tail; };
  struct HasDefaults { Defaults inner; uint64 tail; };
  struct HasDefaultList { Defaults list[2]; uint64 tail; };
  struct DerivedDefaults : public Defaults { uint64 tail; };
  struct Maker { uint64 kept; Pair make() const { Pair pair; pair.first = kept; pair.second = 2; return pair; } };
  static Pair makePair(uint64 a, uint64 b) { Pair pair; pair.first = a; pair.second = b; return pair; }
  static uint64 fold(const Outer& outer) { return outer.inner.first + outer.inner.second * 10 + outer.tail * 100; }
  static uint64 foldC(const WithC& made) { return made.list[0] + made.list[2] * 10 + made.tail * 100; }
  static uint64 foldPairs(const Pairs& made) { return made.list[0].first + made.list[0].second * 10 + made.list[1].first * 100 + made.list[1].second * 1000 + made.tail * 10000; }
  static Outer wrapReturn(uint64 a) { return Outer{makePair(a, 2), 3}; }
  static Outer wrapRef(const Pair& pair) { Outer made = {pair, 3}; return made; }
  static Outer wrapValue(Pair pair) { Outer made = {pair, 3}; return made; }
  template <typename T> static Outer wrapT(T pair) { Outer made = {pair, 3}; return made; }
  static WithC makeC() { return WithC{{1, 2, 3}, 4}; }`;

const contract = (body: string, members = "") => `using namespace QPI;
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
${MEMBERS}
  ${members}
  struct StateData { uint64 result; };
  struct Go_input {}; struct Go_output {};
  struct Go_locals { uint64 wide; Pair pair; Maker maker; Array<Pair, 4> pairs; Defaults defaults; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Go) { ${body} }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Go, 1); }
};`;

type Rows = Record<string, [body: string, expected: bigint]>;

const PAIR = "Pair pair; pair.first = 1; pair.second = 2;";
const OTHER = "Pair other; other.first = 3; other.second = 4;";
const result = (expression: string) => `state.mut().result = ${expression};`;
const LIST = "list[0].first + list[0].second * 10 + list[1].first * 100 + list[1].second * 1000";

// the struct field of `Outer` takes its value from each kind of expression; 321 is first 1, second 2, tail 3.
const ARGUMENTS: Rows = {
    "fields set one by one": [`${PAIR} Outer made; made.inner = pair; made.tail = 3; ${result("fold(made)")}`, 321n],
    "a struct local": [`${PAIR} Outer made = {pair, 3}; ${result("fold(made)")}`, 321n],
    "a struct local in parentheses": [`${PAIR} Outer made = {(pair), 3}; ${result("fold(made)")}`, 321n],
    "a call result": [`Outer made = {makePair(1, 2), 3}; ${result("fold(made)")}`, 321n],
    "a call result as the last field": [`Front made = {3, makePair(1, 2)}; ${result("made.inner.first + made.inner.second * 10 + made.head * 100")}`, 321n],
    "a method result": [`locals.maker.kept = 1; Outer made = {locals.maker.make(), 3}; ${result("fold(made)")}`, 321n],
    "a ternary of two structs": [`${PAIR} ${OTHER} uint64 yes = 1; Outer made = {yes ? pair : other, 3}; ${result("fold(made)")}`, 321n],
    "a field of locals": [`locals.pair.first = 1; locals.pair.second = 2; Outer made = {locals.pair, 3}; ${result("fold(made)")}`, 321n],
    "an element of an array of structs": [`locals.pairs.set(1, makePair(1, 2)); Outer made = {locals.pairs.get(1), 3}; ${result("fold(made)")}`, 321n],
    "nested braces": [`Outer made = {{1, 2}, 3}; ${result("fold(made)")}`, 321n],
    "a named construction": [`Outer made = {Pair{1, 2}, 3}; ${result("fold(made)")}`, 321n],
    "a const reference parameter": [`${PAIR} Outer made = wrapRef(pair); ${result("fold(made)")}`, 321n],
    "a by-value parameter": [`${PAIR} Outer made = wrapValue(pair); ${result("fold(made)")}`, 321n],
    "a template parameter": [`${PAIR} Outer made = wrapT(pair); ${result("fold(made)")}`, 321n],
    "fewer arguments than fields": [`Outer made = {makePair(1, 2)}; ${result("fold(made)")}`, 21n],
};

const FORMS: Rows = {
    "direct braces": [`Outer made{makePair(1, 2), 3}; ${result("fold(made)")}`, 321n],
    "a temporary as an argument": [result("fold(Outer{makePair(1, 2), 3})"), 321n],
    "a temporary of a local as an argument": [`${PAIR} ${result("fold(Outer{pair, 3})")}`, 321n],
    "returned from a helper": [`Outer made = wrapReturn(1); ${result("fold(made)")}`, 321n],
    "assigned from braces": [`Outer made; made = {makePair(1, 2), 3}; ${result("fold(made)")}`, 321n],
    "assigned from a named construction": [`Outer made; made = Outer{makePair(1, 2), 3}; ${result("fold(made)")}`, 321n],
    "three levels of braces": [`Deep made = {{{1, 2}, 3}, 4}; ${result("fold(made.outer) + made.tail * 1000")}`, 4321n],
    "a construction two levels deep": [`Deep made = {Outer{makePair(1, 2), 3}, 4}; ${result("fold(made.outer) + made.tail * 1000")}`, 4321n],
    "a call result inside nested braces": [`Deep made = {{makePair(1, 2), 3}, 4}; ${result("fold(made.outer) + made.tail * 1000")}`, 4321n],
};

const FIELD_TYPES: Rows = {
    "the invocator as an id field": [`WithId made = {qpi.invocator(), 3}; ${result("made.owner == qpi.invocator() ? made.tail : 99")}`, 3n],
    "NULL_ID as an id field": [`WithId made = {NULL_ID, 3}; ${result("isZero(made.owner) ? made.tail : 99")}`, 3n],
    "SELF as an id field": [`WithId made = {SELF, 3}; ${result("made.owner == SELF ? made.tail : 99")}`, 3n],
    "an id built from four words": [`WithId made = {id(1, 2, 3, 4), 3}; ${result("made.owner.u64._0 + made.owner.u64._3 * 10 + made.tail * 100")}`, 341n],
    "an id local": [`id owner = qpi.invocator(); WithId made = {owner, 3}; ${result("made.owner == qpi.invocator() ? made.tail : 99")}`, 3n],
    "a container local as a field": [`Array<uint64, 4> list; list.setAll(5); WithArray made = {list, 3}; ${result("made.list.get(2) + made.tail * 10")}`, 35n],
    "a uint128 field": [`Wide made = {uint128(1, 2), 3}; ${result("made.big.low + made.big.high * 10 + made.tail * 100")}`, 312n],
};

// a field that is a C array takes its own braces, element by element.
const ARRAY_FIELDS: Rows = {
    "braces for an array field": [`WithC made = {{1, 2, 3}, 4}; ${result("foldC(made)")}`, 431n],
    "the same, direct braces": [`WithC made{{1, 2, 3}, 4}; ${result("foldC(made)")}`, 431n],
    "fewer elements than the array holds": [`WithC made = {{1, 2}, 4}; ${result("foldC(made)")}`, 401n],
    "empty braces for the array": [`WithC made = {{}, 4}; ${result("foldC(made)")}`, 400n],
    "a temporary with an array field": [result("foldC(WithC{{1, 2, 3}, 4})"), 431n],
    "returned with an array field": [`WithC made = makeC(); ${result("foldC(made)")}`, 431n],
    "assigned from braces with an array field": [`WithC made; made = {{1, 2, 3}, 4}; ${result("foldC(made)")}`, 431n],
    "an array field of arrays": [`Grid made = {{{1, 2}, {3, 4}}, 5}; ${result("made.cells[0][0] + made.cells[0][1] * 10 + made.cells[1][0] * 100 + made.cells[1][1] * 1000 + made.tail * 10000")}`, 54321n],
    "an array field of structs, in braces": [`Pairs made = {{{1, 2}, {3, 4}}, 5}; ${result("foldPairs(made)")}`, 54321n],
    "an array field of structs, from two locals": [`${PAIR} ${OTHER} Pairs made = {{pair, other}, 5}; ${result("foldPairs(made)")}`, 54321n],
    "an array field of structs, from a local and a call": [`${PAIR} Pairs made = {{pair, makePair(3, 4)}, 5}; ${result("foldPairs(made)")}`, 54321n],
    "a struct with an array field, nested": [`HasWithC made = {{{1, 2, 3}, 4}, 5}; ${result("foldC(made.inner) + made.tail * 1000")}`, 5431n],
};

const LOCAL_ARRAYS: Rows = {
    "a local array of structs, in braces": [`Pair list[2] = {{1, 2}, {3, 4}}; ${result(LIST)}`, 4321n],
    "a local array of structs, from two locals": [`${PAIR} ${OTHER} Pair list[2] = {pair, other}; ${result(LIST)}`, 4321n],
    "a local array of structs, from a local and a call": [`${PAIR} Pair list[2] = {pair, makePair(3, 4)}; ${result(LIST)}`, 4321n],
    "a local array with no written bound": [`uint64 list[] = {1, 2, 3}; ${result("list[0] + list[2] * 10")}`, 31n],
    "a local array of ids": [`id list[2] = {qpi.invocator(), SELF}; ${result("(list[0] == qpi.invocator() ? 1 : 0) + (list[1] == SELF ? 10 : 0)")}`, 11n],
};

// a default of zero is what every object starts as; a default in the locals struct is never applied in C++ either, since no constructor runs there.
const DEFAULTS_KEPT: Rows = {
    "defaults that are all zero": [`ZeroDefaults made; made.tail = 3; ${result("made.a + made.pair.first + made.list[1] + made.none + made.tail")}`, 3n],
    "defaults that are all zero, from braces": [`ZeroDefaults made = {}; ${result("made.a + made.pair.first + made.list[1] + made.none + made.tail + 5")}`, 5n],
    "a default in the locals struct": [result("locals.defaults.b + 1"), 1n],
};

const TABLES: Record<string, Rows> = {
    "what the struct field is given": ARGUMENTS,
    "the form of the construction": FORMS,
    "the type of the field": FIELD_TYPES,
    "a field that is an array": ARRAY_FIELDS,
    "a local array": LOCAL_ARRAYS,
    "default member values that change nothing": DEFAULTS_KEPT,
};

const LOST = (member: string, type: string) => new RegExp(`member '${member}' of '${type}' has a default value, which is not applied`);

// each of these gave a number of its own before, with no error.
const REFUSED: Record<string, [body: string, message: RegExp, members?: string]> = {
    "more elements than the array field holds": [`WithC made = {{1, 2, 3, 9}, 4}; ${result("foldC(made)")}`, /4 initialisers for an array of 3/],
    "a scalar where a struct field stands": [`uint64 one = 1; Outer made = {one, 3}; ${result("fold(made)")}`, /field 'inner' of 'Outer' cannot be initialised from this expression/],
    "a scalar where a struct element stands": [`uint64 one = 1; Pair list[2] = {one, 2}; ${result("list[0].first")}`, /element 0 of the array cannot be initialised from this expression/],
    "braces left out around an array field": [`WithC made = {1, 2, 3, 4}; ${result("foldC(made)")}`, /too many initializers for aggregate 'WithC'/],
    "braces left out around a struct field": [`Outer made = {1, 2, 3}; ${result("fold(made)")}`, /too many initializers for aggregate 'Outer'/],
    "a default member value, no braces": [`Defaults made; made.a = 1; ${result("made.a + made.b * 10")}`, LOST("b", "Defaults")],
    "a default member value, one brace argument": [`Defaults made{1}; ${result("made.a + made.b * 10")}`, LOST("b", "Defaults")],
    "a default member value, empty braces": [`Defaults made{}; ${result("made.a + made.b * 10")}`, LOST("b", "Defaults")],
    "a default member value, every field given": [`Defaults made = {1, 2}; ${result("made.a + made.b * 10")}`, LOST("b", "Defaults")],
    "a default member value, assigned from braces": [`locals.defaults = {1}; ${result("locals.defaults.b")}`, LOST("b", "Defaults")],
    "a default member value, in a temporary": [result("takes(Defaults{1})"), LOST("b", "Defaults"), "static uint64 takes(const Defaults& made) { return made.b; }"],
    "a default member value, in a returned object": [result("gives().b"), LOST("b", "Defaults"), "static Defaults gives() { return {1}; }"],
    "a default member value, written in braces": [`BracedDefault made; ${result("made.b")}`, LOST("b", "BracedDefault")],
    "a default member value that is a struct": [`StructDefault made; ${result("made.pair.first")}`, LOST("pair", "StructDefault")],
    "a default member value that does not fold to zero": [`CallDefault made; ${result("made.b")}`, LOST("b", "CallDefault")],
    "a default member value this compiler cannot fold": [`IdDefault made; ${result("made.a")}`, LOST("owner", "IdDefault")],
    "a default member value, in a member": [`HasDefaults made; made.tail = 3; ${result("made.inner.b + made.tail * 10")}`, LOST("inner.b", "HasDefaults")],
    "a default member value, in a member array": [`HasDefaultList made; ${result("made.list[1].b")}`, LOST("list.b", "HasDefaultList")],
    "a default member value, in a base": [`DerivedDefaults made; made.tail = 3; ${result("made.b + made.tail * 10")}`, LOST("b", "DerivedDefaults")],
    "a default member value, in a local array": [`Defaults list[2]; ${result("list[1].b")}`, LOST("b", "Defaults")],
    "a default member value, in a container local": [`Array<Defaults, 4> list; ${result("list.get(1).b")}`, /member '_values.b' of 'Array<Defaults,#4>' has a default value/],
    "a default member value, in an unnamed union member": [`Unnamed made; ${result("made.inner")}`, LOST("inner", "Unnamed"), "struct Unnamed { union { uint64 inner = 5; uint32 half; }; uint64 tail; };"],
    "a default member value, in a union": [`Either made; ${result("made.whole")}`, LOST("whole", "Either"), "union Either { uint64 whole = 5; uint32 half; };"],
};

describe.skipIf(!HAS_CORE)("edge audit — a struct made from braces", () => {
    beforeAll(async () => {
        await initK12();
    });

    for (const [table, rows] of Object.entries(TABLES)) {
        describe(table, () => {
            for (const [name, [body, expected]] of Object.entries(rows)) {
                test(name, async () => {
                    expect((await probe(contract(body))).resultWord).toBe(expected);
                });

                // clang says first whether the pinned value is what C++ gives, then every byte of state has to match.
                toolchainTest(`${name}, as clang builds it`, wasiToolchain(), async () => {
                    const clang = await clangState(NAME, contract(body), "edge");
                    expect(clang.resultWord).toBe(expected);
                    expect((await probe(contract(body))).digest).toBe(clang.digest);
                });
            }
        });
    }

    describe("what is refused, not left zero", () => {
        for (const [name, [body, message, members]] of Object.entries(REFUSED)) {
            test(name, async () => {
                const errors = (await compile(contract(body, members))).diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.ERROR);
                expect(errors.map((diagnostic) => diagnostic.message).join("\n")).toMatch(message);
            });
        }
    });
});
