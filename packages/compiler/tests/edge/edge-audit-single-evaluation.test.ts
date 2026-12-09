// An expression runs as often as C++ runs it: asking for its type runs nothing, and an operand one operator reads and writes is evaluated once.
import { beforeAll, describe, expect, test } from "bun:test";
import { initK12 } from "@qinit/core";
import { toolchainTest, wasiToolchain } from "../support/container-toolchains";
import { edgeWords } from "../support/edge-compile";
import { clangState } from "../support/parity-runner";

const NAME = "OnceEdge";
const words = edgeWords(NAME);

const MEMBERS = [
    "struct Pair { uint64 first; uint64 second; };",
    "struct Wrap { uint64 seen; uint64 pad; };",
    // counts its calls through a scalar reference, which hoists the call ahead of the expression holding it.
    "static uint64 bump(uint64& counter) { counter += 1; return counter; }",
    // counts through a struct reference, which leaves the call inside the expression.
    "static uint64 tick(Wrap& w) { w.seen += 1; return w.seen; }",
    "static Pair make(uint64& counter) { counter += 1; Pair made; made.first = counter + 6; made.second = 0; return made; }",
    "static uint64 give(uint64 v) { return v; }",
    "static uint128 wide(uint64& counter) { counter += 1; return uint128(0, counter + 6); }",
    "struct Cell { uint64 kept; uint64 peek() const { return kept; } uint64 plus(uint64 more) const { return kept + more; } void poke() { kept += 5; } Pair both() const { Pair made; made.first = kept; made.second = 0; return made; } uint64& slot() { return kept; } };",
    "struct Holder { Array<uint64, 4> items; };",
    "template <typename T> static uint64 many(T a) { return a; }",
    "template <typename T, typename U> static uint64 many(T a, U b) { return a + b; }",
    "struct Maker { uint64 seed; Pair build(uint64& counter) const { counter += 1; Pair made; made.first = counter + 6; made.second = 0; return made; } static Pair cast(uint64& counter) { counter += 1; Pair made; made.first = counter + 6; made.second = 0; return made; } };",
    // methods that return a reference are lowered into each caller, so one body is lowered once per call.
    "struct Slots { uint64 list[4]; uint64 last; uint64& add(uint64 i) { list[i] += 5; return list[i]; } uint64& step(uint64 i) { list[i]++; return list[i]; } uint64& next(uint64 i) { last = ++list[i]; return last; } };",
    "static uint64 one(uint64 a) { return a; }",
    "static uint64 two(uint8 a) { return 50; }",
    "static uint64 two(uint64 a) { return a; }",
    "struct Box { uint64 kept; uint64 pick(uint8 a) const { return 50; } uint64 pick(uint64 a) const { return a; } };",
    "struct Any { uint64 kept; template <typename T> uint64 pick(T a) const { return a; } };",
    "template <typename T> static uint64 lone(T a) { return a; }",
    "static uint64 both(const id& a) { return 50; }",
    "template <typename T> static uint64 both(T a) { return a; }",
    "static uint64 head(const Pair& p) { return p.first; }",
    "static id who(uint64& counter) { counter += 1; return id(counter + 6, 0, 0, 0); }",
    "static Pair chosen(uint64 which, uint64& counter) { Pair other; other.first = 3; other.second = 0; return which == 0 ? make(counter) : other; }",
];

// `#` is the position's number: every position has its own locals and its own state word.
const SETUP = "uint64 counter# = 0; Wrap w#; w#.seen = 0; w#.pad = 0; uint64 list#[4]; list#[0] = 3; list#[1] = 7; list#[2] = 8; list#[3] = 9; uint64 got# = 0; uint64 n# = 0; uint64 one# = 1; uint64 zero# = 0; Cell cells#[2]; cells#[0].kept = 7; cells#[1].kept = 8; Maker maker#; maker#.seed = 0;";
// what the position computed, how often the counted calls ran, and the two elements a position may write.
const RECORD = "state.mut().r# = got# + n# * 1000 + (counter# + w#.seen) * 100000 + list#[1] * 1000000 + list#[2] * 100000000;";

const contract = (bodies: string[]) => `using namespace QPI;
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct StateData { ${bodies.map((_, index) => `uint64 r${index};`).join(" ")} uint64 spare; };
  ${MEMBERS.join("\n  ")}
  struct Go_input {}; struct Go_output {};
  struct Go_locals { uint64 wide; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Go) {
    ${bodies.map((body, index) => `${SETUP} ${body} ${RECORD}`.replaceAll("#", String(index))).join("\n    ")}
  }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Go, 1); }
};`;

// the operand `@` stands for in a position. The last one calls nothing: its column shows a position is right before any call is counted.
const OPERANDS: Record<string, string> = {
    "an element at an index a hoisted call gives": "list#[bump(counter#)]",
    "a member of the struct a call returns": "make(counter#).first",
    "an element at an index a call inside the expression gives": "list#[tick(w#)]",
    "an element at a plain index": "list#[one#]",
    "what a method gives on an element at a call's index": "cells#[bump(counter#) - 1].peek()",
    "a limb of the 128-bit value a call returns": "wide(counter#).low",
    "a member of the struct a method returns": "maker#.build(counter#).first",
    "a member of the struct a static method returns": "Maker::cast(counter#).first",
};

// a position's body, then what it records for each operand in the order above; null where the operand cannot stand there: it is not an lvalue, or `auto` from a local it names is not deduced yet.
const POSITIONS: Record<string, [body: string, recorded: (bigint | null)[]]> = {
    "an initializer": ["uint64 x# = @; got# = x#;", [807100007n, 807100007n, 807100007n, 807000007n, 807100007n, 807100007n, 807100007n, 807100007n]],
    "an auto initializer": ["auto x# = @; got# = x#;", [null, 807100007n, null, null, null, 807100007n, null, 807100007n]],
    "an addition": ["got# = @ + 0;", [807100007n, 807100007n, 807100007n, 807000007n, 807100007n, 807100007n, 807100007n, 807100007n]],
    "a product and a difference": ["got# = @ * 2 - 1;", [807100013n, 807100013n, 807100013n, 807000013n, 807100013n, 807100013n, 807100013n, 807100013n]],
    "an equality in an if": ["if (@ == 7) { got# = 1; } else { got# = 2; }", [807100001n, 807100001n, 807100001n, 807000001n, 807100001n, 807100001n, 807100001n, 807100001n]],
    "an ordering in an if": ["if (@ < 9) { got# = 1; }", [807100001n, 807100001n, 807100001n, 807000001n, 807100001n, 807100001n, 807100001n, 807100001n]],
    "a logical and": ["got# = (@ && one#) ? 4 : 5;", [807100004n, 807100004n, 807100004n, 807000004n, 807100004n, 807100004n, 807100004n, 807100004n]],
    "a logical not": ["got# = !@ ? 4 : 5;", [807100005n, 807100005n, 807100005n, 807000005n, 807100005n, 807100005n, 807100005n, 807100005n]],
    "a negation": ["got# = (uint64)(-(sint64)@) + ~zero#;", [807099992n, 807099992n, 807099992n, 806999992n, 807099992n, 807099992n, 807099992n, 807099992n]],
    "a shift": ["got# = @ << 1;", [807100014n, 807100014n, 807100014n, 807000014n, 807100014n, 807100014n, 807100014n, 807100014n]],
    "a narrowing cast": ["got# = (uint8)@;", [807100007n, 807100007n, 807100007n, 807000007n, 807100007n, 807100007n, 807100007n, 807100007n]],
    "a ternary arm that is taken": ["got# = one# ? @ : 5;", [807100007n, 807100007n, 807100007n, 807000007n, 807100007n, 807100007n, 807100007n, 807100007n]],
    "a ternary arm that is not taken": ["got# = zero# ? @ : 5;", [807000005n, 807000005n, 807000005n, 807000005n, 807000005n, 807000005n, 807000005n, 807000005n]],
    "a while condition": ["while (@ < 9 && n# < 3) { n# += 1; }", [807302000n, 807302000n, 807302000n, 807003000n, 807403000n, 807302000n, 807302000n, 807302000n]],
    "a do-while condition": ["do { n# += 1; } while (@ < 9 && n# < 3);", [807303000n, 807303000n, 807303000n, 807003000n, 807303000n, 807303000n, 807303000n, 807303000n]],
    "a for condition": ["for (uint64 i# = 0; i# < @ && i# < 3; i#++) { n# += 1; }", [807403000n, 807403000n, 807403000n, 807003000n, 807302000n, 807403000n, 807403000n, 807403000n]],
    "a switch value": ["switch (@) { case 7: got# = 1; break; case 8: got# = 2; break; default: got# = 3; }", [807100001n, 807100001n, 807100001n, 807000001n, 807100001n, 807100001n, 807100001n, 807100001n]],
    "a helper argument": ["got# = give(@);", [807100007n, 807100007n, 807100007n, 807000007n, 807100007n, 807100007n, 807100007n, 807100007n]],
    "a store to the state": ["state.mut().spare = @; got# = state.get().spare;", [807100007n, 807100007n, 807100007n, 807000007n, 807100007n, 807100007n, 807100007n, 807100007n]],
    "a store to a field": ["Pair p#; p#.first = @; p#.second = 0; got# = p#.first;", [807100007n, 807100007n, 807100007n, 807000007n, 807100007n, 807100007n, 807100007n, 807100007n]],
    "a store to an element": ["list#[3] = @; got# = list#[3];", [807100007n, 807100007n, 807100007n, 807000007n, 807100007n, 807100007n, 807100007n, 807100007n]],
    "a braced initializer": ["Pair p# = {@, 0}; got# = p#.first;", [807100007n, 807100007n, 807100007n, 807000007n, 807100007n, 807100007n, 807100007n, 807100007n]],
    "a narrowing initializer": ["uint8 small# = @; got# = small#;", [807100007n, 807100007n, 807100007n, 807000007n, 807100007n, 807100007n, 807100007n, 807100007n]],
    "the source of a compound assignment": ["got# += @;", [807100007n, 807100007n, 807100007n, 807000007n, 807100007n, 807100007n, 807100007n, 807100007n]],
    "a quotient and a remainder": ["got# = @ / 2 % 3;", [807100000n, 807100000n, 807100000n, 807000000n, 807100000n, 807100000n, 807100000n, 807100000n]],
    "an index": ["got# = list#[@ - 7];", [807100003n, 807100003n, 807100003n, 807000003n, 807100003n, 807100003n, 807100003n, 807100003n]],
    "parentheses": ["got# = (@);", [807100007n, 807100007n, 807100007n, 807000007n, 807100007n, 807100007n, 807100007n, 807100007n]],
    "both sides of an equality": ["got# = (@ == @) ? 4 : 5;", [807200005n, 807200005n, 807200005n, 807000004n, 807200005n, 807200005n, 807200005n, 807200005n]],
    "a logical and that stops before it": ["got# = (zero# && @) ? 4 : 5;", [807000005n, 807000005n, 807000005n, 807000005n, 807000005n, 807000005n, 807000005n, 807000005n]],
    "a signed comparison": ["got# = ((sint64)@ - 10 < 0) ? 4 : 5;", [807100004n, 807100004n, 807100004n, 807000004n, 807100004n, 807100004n, 807100004n, 807100004n]],
    "a value read twice in two statements": ["got# = @; if (got#) { state.mut().spare = @; }", [807200007n, 807200007n, 807200007n, 807000007n, 807200007n, 807200007n, 807200007n, 807200007n]],
    "the target of a compound assignment": ["@ += 5; got# = list#[1];", [812100012n, null, 812100012n, 812000012n, null, null, null, null]],
    "the target of a shift assignment": ["@ <<= 1; got# = list#[1];", [814100014n, null, 814100014n, 814000014n, null, null, null, null]],
    "a postfix increment statement": ["@++; got# = list#[1];", [808100008n, null, 808100008n, 808000008n, null, null, null, null]],
    "a prefix increment statement": ["++@; got# = list#[1];", [808100008n, null, 808100008n, 808000008n, null, null, null, null]],
    "a postfix increment read as a value": ["got# = @++;", [808100007n, null, 808100007n, 808000007n, null, null, null, null]],
    "a prefix decrement read as a value": ["got# = --@;", [806100006n, null, 806100006n, 806000006n, null, null, null, null]],
};

// a call that has to type its argument to find what it calls, written with `@` for the argument.
const CALLERS: Record<string, string> = {
    "a helper": "got# = one(@);",
    "a helper with an overload": "got# = two(@);",
    "a method with an overload": "Box box#; box#.kept = 0; got# = box#.pick(@);",
    "a method template": "Any any#; any#.kept = 0; got# = any#.pick(@);",
    "a function template": "got# = lone(@);",
    "a function beside a template": "got# = both(@);",
    "a function template with an overload": "got# = many(@);",
};

// an argument, then what each caller above records when given it.
const ARGUMENTS: Record<string, [argument: string, recorded: bigint[]]> = {
    "an element at an index a call gives": ["list#[bump(counter#)]", [807100007n, 807100007n, 807100007n, 807100007n, 807100007n, 807100007n, 807100007n]],
    "a member of the struct a call returns": ["make(counter#).first", [807100007n, 807100007n, 807100007n, 807100007n, 807100007n, 807100007n, 807100007n]],
    "a call": ["bump(counter#)", [807100001n, 807100001n, 807100001n, 807100001n, 807100001n, 807100001n, 807100001n]],
    "arithmetic over a call": ["bump(counter#) + 0", [807100001n, 807100001n, 807100001n, 807100001n, 807100001n, 807100001n, 807100001n]],
    "a cast of a call": ["(uint64)bump(counter#)", [807100001n, 807100001n, 807100001n, 807100001n, 807100001n, 807100001n, 807100001n]],
    "a ternary over two calls": ["(counter# == 0 ? bump(counter#) : bump(counter#))", [807100001n, 807100001n, 807100001n, 807100001n, 807100001n, 807100001n, 807100001n]],
};

// one body lowered at two calls: what the first call held must not be what the second one uses.
const INLINED: Record<string, [body: string, recorded: bigint]> = {
    "a compound assignment": ["Slots slots#; slots#.list[1] = 7; slots#.list[2] = 8; uint64 x# = slots#.add(1); uint64 y# = slots#.add(2); got# = x# + y# * 100; list#[1] = slots#.list[1]; list#[2] = slots#.list[2];", 1312001312n],
    "an increment statement": ["Slots slots#; slots#.list[1] = 7; slots#.list[2] = 8; uint64 x# = slots#.step(1); uint64 y# = slots#.step(2); got# = x# + y# * 100; list#[1] = slots#.list[1]; list#[2] = slots#.list[2];", 908000908n],
    "an increment read as a value": ["Slots slots#; slots#.list[1] = 7; slots#.list[2] = 8; uint64 x# = slots#.next(1); uint64 y# = slots#.next(2); got# = x# + y# * 100; list#[1] = slots#.list[1]; list#[2] = slots#.list[2];", 908000908n],
};

// the object of a method call is an element a counted call picks; every way of lowering the call has to run that call once.
const METHODS: Record<string, [body: string, recorded: bigint]> = {
    "read for its value": ["got# = cells#[bump(counter#) - 1].peek();", 807100007n],
    "given an argument": ["got# = cells#[bump(counter#) - 1].plus(1);", 807100008n],
    "called as a statement": ["cells#[bump(counter#) - 1].poke(); got# = cells#[0].kept;", 807100012n],
    "returning a struct": ["Pair p# = cells#[bump(counter#) - 1].both(); got# = p#.first;", 807100007n],
    "a member of the struct it returns": ["got# = cells#[bump(counter#) - 1].both().first;", 807100007n],
    "returning a reference that is written": ["cells#[bump(counter#) - 1].slot() = 5; got# = cells#[0].kept;", 807100005n],
    "returning a reference that is read": ["got# = cells#[bump(counter#) - 1].slot();", 807100007n],
    "returning a reference that is stepped": ["cells#[bump(counter#) - 1].slot() += 5; got# = cells#[0].kept;", 807100012n],
    "of a container member, read": ["Holder holders#[2]; holders#[0].items.set(1, 7); holders#[1].items.set(1, 8); got# = holders#[bump(counter#) - 1].items.get(1);", 807100007n],
    "of a container member, written": ["Holder holders#[2]; holders#[0].items.set(1, 7); holders#[1].items.set(1, 8); holders#[bump(counter#) - 1].items.set(1, 9); got# = holders#[0].items.get(1) + holders#[1].items.get(1) * 10;", 807100089n],
};

// a choice between two values: the condition runs first, then the arm it takes and no other.
const CHOICES: Record<string, [body: string, recorded: bigint]> = {
    "the arm taken is a call": ["Pair other#; other#.first = 3; other#.second = 0; Pair p# = zero# == 0 ? make(counter#) : other#; got# = p#.first;", 807100007n],
    "the arm not taken is a call": ["Pair other#; other#.first = 3; other#.second = 0; Pair p# = one# == 0 ? make(counter#) : other#; got# = p#.first;", 807000003n],
    "the second arm, not taken, is a call": ["Pair other#; other#.first = 3; other#.second = 0; Pair p# = zero# == 0 ? other# : make(counter#); got# = p#.first;", 807000003n],
    "the second arm, taken, is a call": ["Pair other#; other#.first = 3; other#.second = 0; Pair p# = one# == 0 ? other# : make(counter#); got# = p#.first;", 807100007n],
    "both arms are calls": ["Pair p# = zero# == 0 ? make(counter#) : make(counter#); got# = p#.first;", 807100007n],
    "the condition is a call the arm reads after it": ["Pair other#; other#.first = 3; other#.second = 0; Pair p# = bump(counter#) == 1 ? make(counter#) : other#; got# = p#.first;", 807200008n],
    "the arm taken is a method call": ["Pair other#; other#.first = 3; other#.second = 0; Pair p# = zero# == 0 ? maker#.build(counter#) : other#; got# = p#.first;", 807100007n],
    "the arm not taken is a static method call": ["Pair other#; other#.first = 3; other#.second = 0; Pair p# = one# == 0 ? Maker::cast(counter#) : other#; got# = p#.first;", 807000003n],
    "handed to a helper": ["Pair other#; other#.first = 3; other#.second = 0; got# = head(one# == 0 ? make(counter#) : other#);", 807000003n],
    "assigned": ["Pair other#; other#.first = 3; other#.second = 0; Pair p#; p# = one# == 0 ? make(counter#) : other#; got# = p#.first;", 807000003n],
    "returned by a helper": ["got# = chosen(one#, counter#).first;", 807000003n],
    "a choice inside a choice": ["Pair other#; other#.first = 3; other#.second = 0; Pair p# = one# == 0 ? make(counter#) : zero# == 0 ? make(counter#) : other#; got# = p#.first;", 807100007n],
    "an id the arm not taken makes": ["id none# = id::zero(); id a# = one# == 0 ? who(counter#) : none#; got# = a#.u64._0;", 807000000n],
    "an id the arm taken makes": ["id none# = id::zero(); id a# = zero# == 0 ? who(counter#) : none#; got# = a#.u64._0;", 807100007n],
    "two objects, no call": ["Pair other#; other#.first = 3; other#.second = 0; Pair mine#; mine#.first = 4; mine#.second = 0; Pair p# = one# == 0 ? mine# : other#; got# = p#.first;", 807000003n],
    "a 128-bit value the arm not taken makes": ["uint128 u# = one# == 0 ? wide(counter#) : uint128(0, 3); got# = u#.low;", 807000003n],
    "a number the arm not taken makes": ["uint64 x# = one# == 0 ? bump(counter#) : 3; got# = x#;", 807000003n],
};

// one contract a suite: every position in it is a state word, named in what a failure prints.
function suite(name: string, positions: [name: string, body: string, recorded: bigint][]): void {
    const source = contract(positions.map(([, body]) => body));
    const named = (recorded: bigint[]) => Object.fromEntries(positions.map(([position], index) => [position, recorded[index]]));
    const pinned = named(positions.map(([, , recorded]) => recorded));

    test(name, async () => {
        expect(named(await words(source))).toEqual(pinned);
    });

    // clang says first whether the pinned values are what C++ gives.
    toolchainTest(`${name}, as clang builds it`, wasiToolchain(), async () => {
        const state = Buffer.from((await clangState(NAME, source, "edge")).stateHex, "hex");

        expect(named(Array.from({ length: positions.length }, (_, index) => state.readBigUint64LE(index * 8)))).toEqual(pinned);
    });
}

describe("an expression is evaluated once", () => {
    beforeAll(async () => {
        await initK12();
    });

    describe("an operand with a call in it, in every position", () => {
        for (const [index, [name, operand]] of Object.entries(OPERANDS).entries()) {
            const positions = Object.entries(POSITIONS).filter(([, [, recorded]]) => recorded[index] !== null);

            suite(name, positions.map(([position, [body, recorded]]) => [position, body.replaceAll("@", operand), recorded[index]!]));
        }
    });

    describe("an operand held for one operator", () => {
        suite("a body lowered at two calls", Object.entries(INLINED).map(([position, [body, recorded]]) => [position, body, recorded]));
    });

    describe("the object of a method call", () => {
        suite("an element a call picks", Object.entries(METHODS).map(([position, [body, recorded]]) => [position, body, recorded]));
    });

    describe("a choice between two values", () => {
        suite("the arm it takes runs, after the condition", Object.entries(CHOICES).map(([position, [body, recorded]]) => [position, body, recorded]));
    });

    describe("an argument a call has to type before it knows what it calls", () => {
        for (const [index, [name, call]] of Object.entries(CALLERS).entries()) {
            suite(name, Object.entries(ARGUMENTS).map(([argument, [text, recorded]]) => [argument, call.replace("@", text), recorded[index]]));
        }
    });
});
