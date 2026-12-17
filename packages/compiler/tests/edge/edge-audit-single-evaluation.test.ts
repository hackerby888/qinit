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

const around = (body: string) => `${SETUP} ${body} ${RECORD}`;

const contract = (bodies: string[], members = MEMBERS, fileScope: string[] = []) => `using namespace QPI;
${fileScope.join("\n")}
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct StateData { ${bodies.map((_, index) => `uint64 r${index};`).join(" ")} uint64 spare; };
  ${members.join("\n  ")}
  struct Go_input {}; struct Go_output {};
  struct Go_locals { uint64 wide; AssetOwnershipIterator iters[2]; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Go) {
    ${bodies.map((body, index) => body.replaceAll("#", String(index))).join("\n    ")}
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

// the right side of an assignment runs before its target, whatever the target is and whatever takes the value. Every row is a block of its own.
const ORDER_FILE_SCOPE = [
    "static uint64 overEdgeStep(uint64& c) { c += 1; return c; }",
    "static void overEdgePut(uint64* list, uint64& c) { list[overEdgeStep(c)] = overEdgeStep(c); }",
];
const ORDER_MEMBERS = [
    "struct Seq { uint64 at; uint64 next() { at += 1; return at; } };",
    "struct Box { uint64 kept; uint64 tail; Box& up() { kept += 1; return *this; } uint64 raise() { kept += 1; return kept; } };",
    "struct Sum { uint64 kept; Sum& operator+=(uint64 n) { kept += n; return *this; } Sum& operator-=(const Box& b) { kept += b.kept; return *this; } Sum& operator*=(const uint64& n) { kept += n; return *this; } Sum& operator=(uint64 n) { kept = n; return *this; } };",
    "struct Line { uint64 list[4]; uint64& operator[](uint64 i) { return list[i]; } };",
    "struct Self { uint64 at; uint64 list[4]; uint64 next() { at += 1; return at; } void put() { list[next()] = next(); } void add() { list[next()] += next(); } void own() { at += next(); } void slot() { list[at] = next(); } };",
    "struct Hold { uint64* at; uint64 small; };",
    "enum class Tone : uint8 { NONE = 0, LOW = 1, MID = 2, HIGH = 3 };",
    "friend Tone& operator|=(Tone& a, Tone b) { a = b; return a; }",
    "friend Box& operator<<(Box& a, uint64 n) { a.kept += n; return a; }",
    "friend Box& operator^=(Box& a, uint64 n) { a.tail += n; return a; }",
    "static uint64 step(uint64& c) { c += 1; return c; }",
    "static Box& bump(Box& a) { a.kept += 1; return a; }",
    "static uint64& tailOf(Box& a) { a.kept += 1; return a.tail; }",
    "static Box& into(Box& to, Box& from) { from.kept += 1; return to; }",
    "static Sum& sumInto(Sum& to, Box& from) { from.kept += 1; return to; }",
    "static uint128& wideInto(uint128& to, uint128& from) { from = uint128(0, 77); return to; }",
    "static Box make(uint64& c) { c += 1; Box made; made.kept = c * 10; made.tail = c; return made; }",
    "static uint128 wide(uint64& c) { c += 1; return uint128(0, c * 10); }",
    "static Tone tone(uint64& c) { c += 1; return static_cast<Tone>(c); }",
    "static uint64* shift(uint64*& p) { p += 1; return p; }",
    "static uint64 slide(uint64*& p) { p += 1; return *p; }",
    "static uint64 poke(uint64& a) { a += 5; return a; }",
    "static uint64 wake(Box& a) { a.kept += 1; return 1; }",
    "static Box* slideBox(Box*& p) { p += 1; return p; }",
    "static uint64& slot(Line& line, Seq& seq) { return line.list[seq.next()] = seq.next() + 6; }",
    "static uint64 look(uint64 a) { return a; }",
    "static uint64 lookBox(const Box& a) { return a.kept * 100 + a.tail; }",
    "static uint64* find(Line& line, uint64& c) { c += 1; return &line.list[0]; }",
    "struct Kind { uint64 kept; Kind& operator+=(Box& b) { kept = 100 + b.kept; return *this; } Kind& operator+=(const Box& b) { kept = 200 + b.kept; return *this; } Kind& operator|=(Box b) { kept = b.kept; return *this; } Kind& operator&=(uint64& n) { n += 7; kept = n; return *this; } Kind& operator^=(const Box& b) { kept = b.kept + b.tail; return *this; } };",
    "struct Made { uint64 kept; uint64 tail; Made() { kept = 0; tail = 0; } Made(uint64& c, uint64 n) { c += n; kept = c; tail = n; } Made(const Box& b) { kept = b.kept; tail = 9; } };",
    "struct Turn { uint64 kept; operator Box() const { Box made; made.kept = kept + 50; made.tail = 1; return made; } };",
    "struct Cap : Box { uint64 more; };",
    "static uint64 turnOn(Turn& a) { a.kept += 1; return 1; }",
    "struct Wrap { uint64 kept; Wrap() { kept = 0; } Wrap(uint64 n) { kept = n + 10; } Wrap& operator+=(const Wrap& b) { kept += b.kept; return *this; } };",
    "struct Copy { uint64 kept; Copy& operator=(const Copy& from) { kept = from.kept + 100; return *this; } };",
    "friend Box& operator%=(Box& a, uint64& n) { n += 10; a.tail = n; return a; }",
    "friend Box& operator|=(Box& a, Box b) { a.tail = b.kept; return a; }",
    "template <uint64 N> static void put(Line& line, uint64& c) { line.list[step(c)] = step(c) + N; }",
    "template <typename T> struct Pack { T kept; Pack& operator+=(T n) { kept += n; return *this; } };",
    "struct Deep : Sum { uint64 more; };",
    "enum Shade : uint8 { DIM = 1, LIT = 2 };",
    "struct Walk { uint64 at; uint64 list[5]; uint64 next() { at += 1; return at; } Walk& go() { list[next()] = next(); return *this; } };",
    "static uint64 which(uint64 a) { return 1; } static uint64 which(Tone a) { return 2 + static_cast<uint64>(a); }",
    "struct Gate { uint64 kept; uint64& operator<<(uint64 n) { kept += n; return kept; } };",
    "struct Slim { uint8 kept; uint8 more; uint8& operator<<(uint64 n) { kept += n; return kept; } };",
    "struct Named { id kept; id& operator<<(uint64 n) { kept.u64._3 += (n == 1 ? 1 : 0); return kept; } };",
    "static Box& bumped(uint64& n, Box& from) { n += 1; from.kept += 5; return from; }",
    "struct Hand { Box box; Box& pick(uint64& n) { n += 1; box.kept = 9; return box; } };",
    "friend void operator*=(Box& a, const Box& b) { a.tail = b.kept; }",
    "friend void operator-=(Box& a, Box b) { a.tail = b.kept; }",
    "friend uint64 operator&=(Box& a, const Box& b) { a.tail = b.kept; return b.tail; }",
    "friend uint64 operator>>=(Box& a, Box b) { a.tail = b.kept; return b.kept; }",
    "static uint128 tall(uint64& c) { c += 1; return uint128(c + 3, c * 10); }",
    "friend Box& operator/=(Box& a, const Box& b) { a.tail = b.kept; return a; }",
    "static uint64 keptOf(const Sum& a) { return a.kept; }",
];

const ORDER: Record<string, { setup: string; seen: string; rows: Record<string, [assignment: string, recorded: bigint, seen?: string]> }> = {
    "an element of an array": {
        setup: "uint64 c = 0; uint64 list[4]; list[0] = 0; list[1] = 0; list[2] = 0; list[3] = 0;",
        seen: "c * 10000 + list[0] * 1000 + list[1] * 100 + list[2] * 10 + list[3]",
        rows: {
            "an element a function picks": ["list[step(c)] = step(c);", 20010n],
            "an element a function picks, added to": ["list[step(c)] += step(c);", 20010n],
            "an element a method picks": ["Seq seq; seq.at = 0; list[seq.next()] = seq.next();", 10n],
            "an element a method picks, its field read": ["Seq seq; seq.at = 0; list[seq.next()] = seq.at + 5;", 500n],
            "an element a step picks": ["c = 1; list[c++] = c;", 20100n],
            "an element a step before picks": ["list[++c] = c + 5;", 10500n],
            "a step on either side": ["c = 1; list[c++] = c++;", 30010n],
            "an element an assignment picks": ["list[c = 2] = c + 5;", 20050n],
            "an assignment on either side": ["list[c = 1] = c = 2;", 10200n],
            "a choice on the right": ["list[step(c)] = c == 0 ? step(c) : 9;", 20010n],
            "a logical value on the right": ["list[step(c)] = c == 0 && step(c) == 1;", 20010n],
            "an element whose index the call changes": ["list[c] = step(c);", 10100n],
            "an element whose index a step changes": ["list[c] = c++;", 10000n],
            "an element whose index an assignment changes": ["list[c] = (c = 2);", 20020n],
            "an element whose index is a field a method changes": ["Box box; box.kept = 0; list[box.kept] = box.raise();", 100n],
            "an element whose index is the procedure's local": ["locals.wide = 0; list[locals.wide] = step(locals.wide);", 100n],
            "an element whose index is the state's field": ["state.mut().spare = 0; list[state.get().spare] = step(state.mut().spare);", 100n],
            "its value": ["uint64 got = 0; got = (list[step(c)] = step(c)); list[0] = got;", 21010n],
            "its value, added to": ["uint64 got = (list[step(c)] += step(c)); list[0] = got;", 21010n],
            "its value, the index changed": ["uint64 got = (list[c] = step(c)); list[3] = got;", 10101n],
            "a chain": ["list[step(c)] = list[step(c)] = step(c);", 30011n],
            "a chain through a local": ["uint64 got = 0; list[step(c)] = got = step(c); list[3] = got;", 20011n],
            "in a condition": ["if ((list[step(c)] = step(c)) == 1) { list[3] = 4; }", 20014n],
            "in a loop": ["for (uint64 i = 0; i < 3; list[i++] = i + 1) {}", 1230n],
            "in a loop's update with calls": ["for (; c < 2; list[step(c)] = step(c)) {}", 20010n],
            "in a file-scope function": ["overEdgePut(list, c);", 20010n],
            "an index that is an assignment": ["list[(list[step(c)] = step(c))] = step(c);", 30012n],
            "a right side that holds one": ["list[step(c)] = look(list[step(c)] = step(c)) + 1;", 30012n],
            "behind &&": ["bool done = c == 0 && (list[step(c)] = step(c)) == 1; list[3] = done;", 20011n],
            "behind && not run": ["c = 1; bool done = c == 0 && (list[step(c)] = step(c)) == 1; list[3] = done;", 10000n],
            "in an arm of a choice": ["uint64 got = c == 0 ? (list[step(c)] = step(c)) : 9; list[3] = got;", 20011n],
            "given to a function by value": ["list[3] = look(list[step(c)] = step(c));", 20011n],
            "three in a row": ["list[step(c)] = step(c); c = 0; list[step(c)] += step(c); c = 0; list[step(c)] += step(c);", 20030n],
            "an index the right changes inside a sum": ["list[c] = 1 + step(c);", 10200n],
            "an index the right changes inside a sum, added to": ["list[0] = 3; list[1] = 4; list[c] += 1 + step(c);", 13600n],
            "an index the right changes through an argument": ["list[c] = look(step(c));", 10100n],
            "an index kept in memory the right changes inside a sum": ["locals.wide = 0; list[locals.wide] = 1 + step(locals.wide);", 200n],
            "an index kept in memory the right changes inside a sum, added to": ["locals.wide = 0; list[0] = 3; list[1] = 4; list[locals.wide] += 1 + step(locals.wide);", 3600n],
            "a fixed element": ["list[2] = step(c);", 10010n],
            "a number written down": ["list[step(c)] = 5;", 10500n],
            "a local no side changes": ["uint64 got = 3; list[step(c)] = got;", 10300n],
        },
    },
    "an element that holds a number": {
        setup: "uint64 c = 0; uint64 list[4]; list[0] = 5; list[1] = 6; list[2] = 7; list[3] = 8;",
        seen: "c * 10000 + list[0] * 1000 + list[1] * 100 + list[2] * 10 + list[3]",
        rows: {
            "an element a function picks, taken from": ["list[step(c)] -= step(c);", 25668n],
            "an element a function picks, shifted": ["list[step(c)] <<= step(c);", 25748n],
            "an element a step before picks, added to": ["list[++c] += c;", 15678n],
            "an element whose index the call changes, added to": ["list[c] += step(c);", 15778n],
            "an element whose index a step changes, added to": ["list[c] += ++c;", 15778n],
            "an element an element picks": ["list[0] = 1; list[list[0]] = step(list[0]);", 2628n],
            "an element through a kept pointer": ["Hold hold; hold.at = &list[0]; hold.at[step(c)] = step(c);", 25618n],
            "a kept pointer moved by the right side": ["Hold hold; hold.at = &list[0]; *hold.at = slide(hold.at);", 5678n],
            "a chain of additions": ["list[step(c)] += list[step(c)] += step(c);", 35696n],
            "the right side an element a call picks": ["list[step(c)] = list[step(c)];", 25668n],
            "the right side an element a call picks, added": ["list[step(c)] += list[step(c)];", 25738n],
        },
    },
    "a field of an object": {
        setup: "uint64 c = 0; Box box; box.kept = 5; box.tail = 7; Box other; other.kept = 20; other.tail = 30;",
        seen: "c * 100000 + box.kept * 1000 + box.tail * 100 + other.kept + other.tail",
        rows: {
            "a field a method's result holds": ["box.up().tail = box.kept;", 6550n],
            "a field a method's result holds, added to": ["box.up().tail += box.kept;", 7250n],
            "a field a function's result holds": ["bump(box).tail = box.kept;", 6550n],
            "a field a function's result holds, added to": ["bump(box).tail += box.kept;", 7250n],
            "a number a function hands back": ["tailOf(box) = box.kept;", 6550n],
            "a number a function hands back, added to": ["tailOf(box) += box.kept;", 7250n],
            "a field added to by a method that changes it": ["box.kept += box.raise();", 12750n],
            "a field added to by a function that changes it": ["box.kept += poke(box.kept);", 20750n],
            "an object the left changes": ["into(box, other) = other;", 24051n],
            "a number of an object the left changes": ["into(box, other).kept = other.kept;", 20751n],
            "a copy of an object the left changes": ["into(box, other) = Box(other);", 23051n],
            "one of two objects the left changes": ["into(box, other) = c == 0 ? other : box;", 24051n],
            "an object set from itself": ["bump(box) = box;", 6750n],
            "an object by its name": ["box = make(c);", 110150n],
            "a braced list that reads its object": ["box = {box.tail, box.kept};", 7550n],
        },
    },
    "an object in an array": {
        setup: "uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3;",
        seen: "c * 1000000 + boxes[0].kept * 10000 + boxes[1].kept * 100 + boxes[2].kept",
        rows: {
            "an object a function picks": ["boxes[step(c)] = make(c);", 2010210n],
            "a braced list": ["boxes[step(c)] = {step(c), 1};", 2010201n],
            "a temporary": ["boxes[step(c)] = Box{step(c) + 50, 1};", 2010251n],
            "an object an index the left changes picks": ["boxes[step(c)] = boxes[c];", 1010103n],
            "an object an index the right changes picks": ["boxes[c] = boxes[step(c)];", 1010203n],
            "an object, the right side a call": ["boxes[c] = make(c);", 1011003n],
            "an object, the right side a braced list": ["boxes[c] = {step(c) + 10, 1};", 1011103n],
            "a braced list in a loop": ["for (uint64 i = 0; i < 2; i++) { boxes[step(c)] = {step(c) + i, 1}; c = i; }", 1010202n],
            "a class through a conversion function": ["Turn turn; turn.kept = 4; boxes[step(c)] = turn;", 1015403n],
            "a derived object": ["Cap cap; cap.kept = 44; cap.tail = 1; cap.more = 2; boxes[step(c)] = cap;", 1014403n],
            "an object a pointer names": ["Box* at = &boxes[2]; boxes[step(c)] = *at;", 1010303n],
            "a choice of objects": ["boxes[step(c)] = c == 0 ? boxes[2] : boxes[0];", 1010303n],
            "a choice of made objects": ["boxes[step(c)] = c == 0 ? make(c) : boxes[0];", 2010210n],
            "an object a function hands back, the index changed": ["boxes[c] = bumped(c, boxes[2]);", 1010808n],
            "an object a function hands back, an index kept in memory": ["locals.wide = 0; boxes[locals.wide] = bumped(locals.wide, boxes[2]);", 10808n],
            "an object a method hands back, an index kept in memory": ["Hand hand; hand.box.kept = 6; hand.box.tail = 4; locals.wide = 0; boxes[locals.wide] = hand.pick(locals.wide);", 10903n],
        },
    },
    "an object with operators of its own": {
        setup: "uint64 c = 0; Sum sums[3]; sums[0].kept = 1; sums[1].kept = 2; sums[2].kept = 3;",
        seen: "c * 1000000 + sums[0].kept * 10000 + sums[1].kept * 100 + sums[2].kept",
        rows: {
            "a class's operator+=": ["sums[step(c)] += step(c);", 2010204n],
            "a class's operator=": ["sums[step(c)] = step(c);", 2010201n],
            "a class's operator+=, the index changed": ["sums[c] += step(c);", 1010303n],
            "a class's operator=, the index changed": ["sums[c] = step(c);", 1010103n],
            "a class given by reference": ["Box box; box.kept = 5; box.tail = 7; Box other; other.kept = 20; other.tail = 30; sums[wake(box)] -= box;", 10803n],
            "a class given by reference, made by a call": ["sums[step(c)] -= make(c);", 2010213n],
            "a number given by value": ["Box box; box.kept = 5; box.tail = 7; Box other; other.kept = 20; other.tail = 30; sumInto(sums[0], box) += box.kept;", 60203n],
            "a number given by reference": ["Box box; box.kept = 5; box.tail = 7; Box other; other.kept = 20; other.tail = 30; sumInto(sums[0], box) *= box.kept;", 70203n],
            "a local given by reference": ["sums[step(c)] *= c;", 1010303n],
            "a local given by value": ["sums[step(c)] += c;", 1010203n],
            "an index kept in the state, a declared operator": ["state.mut().spare = 0; sums[state.get().spare] += step(state.mut().spare);", 10303n],
            "an object beside an operator= for a number": ["sums[step(c)] = sums[c];", 1010103n],
            "a declared operator inside the right side of another": ["sums[step(c) - 2] += keptOf(sums[step(c)] += step(c));", 3010604n],
        },
    },
    "a 128-bit number": {
        setup: "uint64 c = 0; uint128 wides[3]; wides[0] = uint128(0, 1); wides[1] = uint128(0, 2); wides[2] = uint128(0, 3);",
        seen: "c * 1000000 + wides[0].low * 10000 + wides[1].low * 100 + wides[2].low",
        rows: {
            "a 128-bit element": ["wides[step(c)] = wide(c);", 2010210n],
            "a 128-bit element, added to": ["wides[step(c)] += wide(c);", 2010213n],
            "a 128-bit element an index the left changes picks": ["wides[step(c)] = wides[c];", 1010103n],
            "a 128-bit element an index the left changes picks, added": ["wides[step(c)] += wides[c];", 1010303n],
            "a 128-bit element whose index the right changes": ["wides[c] = wide(c);", 1011003n],
            "a 128-bit element whose index the right changes, added to": ["wides[c] += wide(c);", 1011203n],
            "a 128-bit number the left changes": ["wideInto(wides[0], wides[1]) = wides[1];", 777703n],
            "a 128-bit number the left changes, added": ["wideInto(wides[0], wides[1]) += wides[1];", 787703n],
            "a 128-bit element from a number": ["wides[step(c)] = step(c);", 2010201n],
            "a 128-bit value": ["uint128 got = (wides[step(c)] = wide(c)); wides[0] = got;", 2100210n],
            "a 128-bit value, added to": ["uint128 got = (wides[step(c)] += wide(c)); wides[0] = got;", 2130213n],
            "a 128-bit braced list": ["wides[step(c)] = {0, step(c)};", 2010201n],
            "a 128-bit number built": ["wides[step(c)] = uint128(0, step(c));", 2010201n],
            "a 128-bit choice": ["wides[step(c)] = c == 0 ? wides[2] : wides[0];", 1010303n],
            "a 128-bit sum": ["wides[step(c)] = wides[c] + wides[2];", 1010403n],
            "a 128-bit number taken from": ["wides[2] = uint128(0, 90); wides[step(c)] -= uint128(0, step(c));", 2010289n],
            "a half of a 128-bit element": ["wides[step(c)].low = step(c);", 2010201n],
            "a 128-bit element added a number": ["wides[step(c)] += step(c);", 2010204n],
            "a 128-bit element its step reads": ["wides[0] += wideInto(wides[0], wides[1]);", 27703n],
            "a 128-bit element shifted": ["wides[step(c)] <<= step(c);", 2010206n],
        },
    },
    "an enum": {
        setup: "uint64 c = 0; Tone tones[4]; tones[0] = Tone::NONE; tones[1] = Tone::NONE; tones[2] = Tone::NONE; tones[3] = Tone::NONE;",
        seen: "c * 10000 + static_cast<uint64>(tones[0]) * 1000 + static_cast<uint64>(tones[1]) * 100 + static_cast<uint64>(tones[2]) * 10 + static_cast<uint64>(tones[3])",
        rows: {
            "an element that is an enum": ["tones[step(c)] = tone(c);", 20010n],
            "an enum whose index the right changes": ["tones[c] = tone(c);", 10100n],
            "an enum's declared operator": ["tones[step(c)] |= tone(c);", 20010n],
            "an enum's declared operator, the index changed": ["tones[c] |= tone(c);", 10100n],
            "an enum's value": ["Tone got = (tones[step(c)] = tone(c)); tones[3] = got;", 20011n],
            "a declared operator's assignment in a condition": ["if ((tones[step(c)] |= tone(c)) == Tone::MID) { tones[3] = Tone::HIGH; }", 20010n],
            "an enum's declared operator, its value kept": ["Tone got = (tones[step(c)] |= tone(c)); tones[3] = got;", 20011n],
            "an index kept in the state, an enum's operator": ["state.mut().spare = 0; tones[state.get().spare] |= tone(state.mut().spare);", 100n],
            "an enum operator's reference compared": ["if ((tones[1] |= tone(c)) == Tone::LOW) { tones[3] = Tone::HIGH; }", 10103n],
            "an enum's operator inside the right side of another": ["tones[step(c)] |= (tones[step(c)] |= tone(c));", 30011n],
        },
    },
    "what a pointer names": {
        setup: "uint64 c = 0; uint64 list[4]; list[0] = 5; list[1] = 6; list[2] = 7; list[3] = 8; uint64* p = &list[0];",
        seen: "(p - &list[0]) * 100000 + list[0] * 1000 + list[1] * 100 + list[2] * 10 + list[3]",
        rows: {
            "what a pointer points at, moved by the right side": ["*p = slide(p);", 105678n],
            "what a pointer points at, added to": ["*p += slide(p);", 106278n],
            "an element through a pointer the right side moves": ["p[1] = slide(p);", 105668n],
            "a pointer stepped on the left": ["*p++ = p[1];", 106678n],
            "a pointer stepped before on the left": ["*++p = *p + 4;", 105978n],
            "a pointer a function moves on the left": ["*shift(p) = *p;", 105578n],
            "a pointer moved by what a call gives": ["p += step(c); p += c == 1 ? step(c) : 0;", 305678n],
            "a pointer moved by a call that moves it": ["p += slide(p) - 5;", 205678n],
            "a sum of a pointer and a call": ["*(p + step(c)) = step(c);", 5618n],
            "the right side what a pointer points at": ["list[slide(p) - 5] = *p;", 105578n],
        },
    },
    "a pointer in an array": {
        setup: "uint64 c = 0; uint64 list[4]; list[0] = 5; list[1] = 6; list[2] = 7; list[3] = 8; uint64* ptrs[3]; ptrs[0] = &list[0]; ptrs[1] = &list[0]; ptrs[2] = &list[0];",
        seen: "c * 1000 + (ptrs[0] - &list[0]) * 100 + (ptrs[1] - &list[0]) * 10 + (ptrs[2] - &list[0])",
        rows: {
            "an element that is a pointer": ["ptrs[step(c)] = &list[step(c)];", 2001n],
            "an element that is a pointer, moved": ["ptrs[step(c)] += step(c);", 2001n],
            "an element that is a pointer, its index changed": ["ptrs[c] = &list[step(c) + 1];", 1020n],
            "a pointer element from a variable": ["uint64* p = &list[2]; ptrs[step(c)] = p;", 1020n],
        },
    },
    "other places": {
        setup: "",
        seen: "",
        rows: {
            "an element through operator[]": ["uint64 c = 0; Line line; line.list[1] = 0; line.list[2] = 0; line[step(c)] = step(c);", 1n, "line.list[1] * 10 + line.list[2]"],
            "an element through operator[], added to": ["uint64 c = 0; Line line; line.list[1] = 3; line.list[2] = 4; line[step(c)] += step(c);", 35n, "line.list[1] * 10 + line.list[2]"],
            "a narrow element": ["uint64 c = 0; uint8 slim[3]; slim[1] = 1; slim[2] = 2; slim[step(c)] += step(c) + 300;", 1047n, "slim[1] * 1000 + slim[2]"],
            "a signed narrow element": ["uint64 c = 0; sint32 slim[3]; slim[1] = -1; slim[2] = -2; slim[step(c)] -= static_cast<sint32>(step(c)) * 5;", 18446744073709550609n, "slim[1] * 1000 + slim[2]"],
            "a narrow value in a wide element": ["uint64 c = 0; sint64 far[3]; far[1] = 1; far[2] = 2; sint8 low = -3; far[step(c)] = low;", 18446744073709548618n, "far[1] * 1000 + far[2]"],
            "a bool element": ["uint64 c = 0; bool flags[3]; flags[1] = false; flags[2] = false; flags[step(c)] = step(c);", 1n, "flags[1] * 10 + flags[2]"],
            "a comparison": ["uint64 c = 0; bool flags[3]; flags[1] = false; flags[2] = false; flags[step(c)] = step(c) == 1;", 1n, "flags[1] * 10 + flags[2]"],
            "a field of uint32 from a wide value": ["uint64 c = 0; uint32 slim[3]; slim[1] = 1; slim[2] = 2; slim[step(c)] = step(c) + 0x1FFFFFFFFULL;", 1000n, "slim[1] * 1000 + slim[2]"],
            "the state's field": ["uint64 c = 0; uint64 list[4]; list[0] = 0; list[1] = 0; list[2] = 0; list[3] = 0; state.mut().spare = 3; state.mut().spare += poke(state.mut().spare);", 16n, "state.get().spare"],
            "the procedure's local": ["uint64 c = 0; uint64 list[4]; list[0] = 0; list[1] = 0; list[2] = 0; list[3] = 0; locals.wide = 3; locals.wide += poke(locals.wide);", 16n, "locals.wide"],
            "a local added to by a call that changes it": ["uint64 c = 0; c = 5; c += step(c);", 12n, "c"],
            "a local taken from by a call that changes it": ["uint64 c = 0; c = 5; c -= step(c);", 1n, "c + 1"],
            "a local set by a call that changes it": ["uint64 c = 0; c = 5; c = step(c) + 1;", 7n, "c"],
            "a local added to by its own step": ["uint64 c = 0; c = 5; c += c++;", 11n, "c"],
            "a local set by its own step": ["uint64 c = 0; c = 5; c = c++;", 5n, "c"],
            "a local added to by its own assignment": ["uint64 c = 0; c = 5; c += (c = 3);", 6n, "c"],
            "a narrow local added to by its step": ["uint8 slim = 250; slim += slim++;", 245n, "slim"],
            "an id an index the left changes picks": ["uint64 c = 0; id ids[2]; ids[0] = id(1, 2, 3, 4); ids[1] = id(5, 6, 7, 8); ids[step(c)] = ids[c];", 11n, "ids[0].u64._0 * 10 + ids[1].u64._0"],
            "an id made in place": ["uint64 c = 0; id ids[2]; ids[0] = id(1, 2, 3, 4); ids[1] = id(5, 6, 7, 8); ids[c] = id(step(c), 2, 3, 4);", 11n, "ids[0].u64._0 * 10 + ids[1].u64._0"],
            "an operator outside the class": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; boxes[step(c)] ^= step(c);", 24n, "boxes[1].tail * 10 + boxes[2].tail"],
            "an operator outside the class, the index changed": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; boxes[c] ^= step(c);", 13n, "boxes[0].tail * 10 + boxes[1].tail"],
            "in a method, its own array": ["Self self; self.at = 0; self.list[1] = 0; self.list[2] = 0; self.put();", 201n, "self.at * 100 + self.list[1] * 10 + self.list[2]"],
            "in a method, its own array added to": ["Self self; self.at = 0; self.list[1] = 3; self.list[2] = 4; self.add();", 235n, "self.at * 100 + self.list[1] * 10 + self.list[2]"],
            "in a method, its own field": ["Self self; self.at = 5; self.own();", 12n, "self.at"],
            "in a method, the index its own field": ["Self self; self.at = 0; self.list[0] = 0; self.list[1] = 0; self.slot();", 1n, "self.list[0] * 10 + self.list[1]"],
            "in a function template": ["uint64 c = 0; Line line; line.list[1] = 0; line.list[2] = 0; put<5>(line, c);", 6n, "line.list[1] * 10 + line.list[2]"],
            "a reference to what it wrote": ["Seq seq; seq.at = 0; Line line; line.list[1] = 0; line.list[2] = 0; slot(line, seq) += 10;", 2017n, "seq.at * 1000 + line.list[1] * 100 + line.list[2]"],
            "an element of what a function hands back": ["uint64 c = 0; Line line; line.list[1] = 0; line.list[2] = 0; line.list[3] = 0; find(line, c)[step(c)] = step(c);", 1n, "line.list[1] * 100 + line.list[2] * 10 + line.list[3]"],
            "a field through a pointer the right side moves": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; Box* at = &boxes[0]; at->tail = slideBox(at)->kept;", 12n, "boxes[0].tail * 10 + boxes[1].tail"],
            "a class by writable or const reference, an object": ["Kind kinds[2]; kinds[1].kept = 0; Box box; box.kept = 5; kinds[wake(box)] += box;", 106n, "kinds[1].kept"],
            "a class by writable or const reference, a temporary": ["uint64 c = 0; Kind kinds[3]; kinds[1].kept = 0; kinds[2].kept = 0; kinds[step(c)] += make(c);", 210n, "kinds[1].kept * 1000 + kinds[2].kept"],
            "a class by reference, a braced temporary": ["uint64 c = 0; Kind kinds[3]; kinds[1].kept = 0; kinds[2].kept = 0; kinds[step(c)] ^= Box{step(c), 3};", 4n, "kinds[1].kept * 1000 + kinds[2].kept"],
            "a class by reference, a choice": ["uint64 c = 0; Kind kinds[3]; kinds[1].kept = 0; kinds[2].kept = 0; Box box; box.kept = 5; box.tail = 1; Box other; other.kept = 7; other.tail = 1; kinds[step(c)] ^= c == 0 ? box : other;", 6000n, "kinds[1].kept * 1000 + kinds[2].kept"],
            "a class by reference, an element a call picks": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; Kind kinds[3]; kinds[1].kept = 0; kinds[2].kept = 0; kinds[step(c)] ^= boxes[step(c)];", 4n, "kinds[1].kept * 1000 + kinds[2].kept"],
            "a class by reference, what a function hands back": ["Kind kinds[2]; kinds[1].kept = 0; Box box; box.kept = 5; box.tail = 0; kinds[wake(box)] ^= bump(box);", 77n, "kinds[1].kept * 10 + box.kept"],
            "a class by value": ["Kind kinds[2]; kinds[1].kept = 0; Box box; box.kept = 5; kinds[wake(box)] |= box;", 5n, "kinds[1].kept"],
            "a class by value, outside the class": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; Box box; box.kept = 5; boxes[wake(box)] |= box;", 5n, "boxes[1].tail"],
            "a class by value, a temporary": ["uint64 c = 0; Kind kinds[3]; kinds[1].kept = 0; kinds[2].kept = 0; kinds[step(c)] |= make(c);", 10n, "kinds[1].kept * 1000 + kinds[2].kept"],
            "a number by writable reference": ["uint64 c = 0; Kind kinds[3]; kinds[1].kept = 0; kinds[2].kept = 0; kinds[step(c)] &= c;", 8080n, "c * 1000 + kinds[1].kept * 10 + kinds[2].kept"],
            "a number by writable reference, in memory": ["Kind kinds[2]; kinds[1].kept = 0; Box box; box.kept = 5; kinds[wake(box)] &= box.kept;", 1313n, "kinds[1].kept * 100 + box.kept"],
            "a number by writable reference, an element a call picks": ["uint64 c = 0; uint64 list[4]; list[0] = 5; list[1] = 6; list[2] = 7; list[3] = 8; Kind kinds[3]; kinds[1].kept = 0; kinds[2].kept = 0; kinds[step(c)] &= list[step(c)];", 131307n, "kinds[1].kept * 1000000 + kinds[2].kept * 10000 + list[1] * 100 + list[2]"],
            "a number by writable reference, outside the class": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; boxes[step(c)] %= c;", 1111n, "c * 100 + boxes[1].tail"],
            "an operator= for the class itself": ["uint64 c = 0; Copy copies[3]; copies[0].kept = 1; copies[1].kept = 2; copies[2].kept = 3; copies[step(c)] = copies[c];", 1101003n, "copies[0].kept * 1000000 + copies[1].kept * 1000 + copies[2].kept"],
            "a class with a constructor that counts": ["uint64 c = 0; Made mades[4]; mades[step(c)] = Made(c, 1);", 2010n, "c * 1000 + mades[1].kept * 100 + mades[2].kept * 10 + mades[1].tail"],
            "a class with a constructor that counts, a braced list": ["uint64 c = 0; Made mades[4]; mades[step(c)] = {c, 1};", 2010n, "c * 1000 + mades[1].kept * 100 + mades[2].kept * 10 + mades[1].tail"],
            "a class made from another": ["Made mades[2]; Box box; box.kept = 5; mades[wake(box)] = box;", 59n, "mades[1].kept * 10 + mades[1].tail"],
            "a class made from another, a braced list": ["Made mades[2]; Box box; box.kept = 5; mades[wake(box)] = {box};", 59n, "mades[1].kept * 10 + mades[1].tail"],
            "a class by const reference, through a conversion function": ["Kind kinds[2]; kinds[1].kept = 0; Turn turn; turn.kept = 5; kinds[turnOn(turn)] ^= turn;", 56n, "kinds[1].kept"],
            "a class by const reference, made from a number": ["uint64 c = 0; Wrap wraps[3]; wraps[1].kept = 0; wraps[2].kept = 0; wraps[step(c)] += c;", 1000n, "wraps[1].kept * 100 + wraps[2].kept"],
            "a class the same operator takes, a braced list": ["uint64 c = 0; Kind kinds[3]; kinds[1].kept = 0; kinds[2].kept = 0; kinds[step(c)] ^= {step(c), 3};", 4n, "kinds[1].kept * 1000 + kinds[2].kept"],
            "an operator of a class template": ["uint64 c = 0; Pack<uint8> packs[3]; packs[1].kept = 0; packs[2].kept = 0; packs[step(c)] += step(c);", 1n, "packs[1].kept * 10 + packs[2].kept"],
            "an operator of a base": ["uint64 c = 0; Deep deeps[3]; deeps[1].kept = 0; deeps[2].kept = 0; deeps[step(c)] += step(c);", 1n, "deeps[1].kept * 10 + deeps[2].kept"],
            "an array inside a class": ["uint64 c = 0; Line lines[3]; lines[0].list[3] = 7; lines[1].list[3] = 8; lines[2].list[3] = 9; lines[step(c)] = lines[c];", 779n, "lines[0].list[3] * 100 + lines[1].list[3] * 10 + lines[2].list[3]"],
            "a library container": ["uint64 c = 0; Array<uint64, 2> rows[3]; rows[0].set(0, 7); rows[1].set(0, 8); rows[2].set(0, 9); rows[step(c)] = rows[c];", 779n, "rows[0].get(0) * 100 + rows[1].get(0) * 10 + rows[2].get(0)"],
            "a number from a 128-bit half": ["uint64 c = 0; uint128 wides[3]; wides[0] = uint128(0, 1); wides[1] = uint128(0, 2); wides[2] = uint128(0, 3); uint64 list[3]; list[1] = 0; list[2] = 0; list[step(c)] = wides[c].low;", 10n, "list[1] * 10 + list[2]"],
            "a plain enum's element": ["uint64 c = 0; Shade shades[3]; shades[1] = DIM; shades[2] = DIM; shades[step(c)] = c == 0 ? LIT : DIM;", 21n, "shades[1] * 10 + shades[2]"],
            "a bit element": ["uint64 c = 0; bit bits[3]; bits[1] = 0; bits[2] = 0; bits[step(c)] = c == 0;", 10n, "uint64(bits[1]) * 10 + uint64(bits[2])"],
            "a pointer element set to nothing": ["uint64 c = 0; uint64 list[4]; list[0] = 5; list[1] = 6; list[2] = 7; list[3] = 8; uint64* ptrs[3]; ptrs[0] = &list[0]; ptrs[1] = &list[0]; ptrs[2] = &list[0]; ptrs[step(c)] = NULL;", 1n, "ptrs[1] == NULL"],
            "a body inlined at two calls": ["Walk walk; walk.at = 0; walk.list[1] = 0; walk.list[2] = 0; walk.list[3] = 0; walk.list[4] = 0; walk.go().go();", 103n, "walk.list[1] * 1000 + walk.list[2] * 100 + walk.list[3] * 10 + walk.list[4]"],
            "a compound operator's result copied": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; Box got = (boxes[step(c)] ^= step(c)); got.kept = 50;", 202424n, "c * 100000 + boxes[1].kept * 1000 + got.tail * 100 + boxes[1].tail * 10 + boxes[2].tail"],
            "a compound operator's result given to a reference to const": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3;", 304n, "lookBox(boxes[step(c)] ^= step(c))"],
            "a member operator's result copied": ["uint64 c = 0; Kind kinds[3]; kinds[1].kept = 0; kinds[2].kept = 0; Kind got = (kinds[step(c)] += make(c));", 2102n, "got.kept * 10 + c"],
            "an iterator whose index is kept in memory": ["locals.wide = 1; Asset asset; asset.issuer = id(1, 2, 3, 4); asset.assetName = 5; locals.iters[locals.wide] = AssetOwnershipIterator(asset);", 11n, "locals.iters[1].reachedEnd() * 10 + (locals.iters[1].assetName() == 5)"],
            "an iterator a call picks": ["uint64 c = 0; Asset assets[2]; assets[0].issuer = id(1, 2, 3, 4); assets[0].assetName = 5; assets[1].issuer = id(1, 2, 3, 4); assets[1].assetName = 6; locals.iters[step(c)] = AssetOwnershipIterator(assets[c]);", 5n, "locals.iters[1].assetName()"],
            "an iterator by its name": ["Asset asset; asset.issuer = id(1, 2, 3, 4); asset.assetName = 5; locals.iters[1] = AssetOwnershipIterator(asset);", 5n, "locals.iters[1].assetName()"],
            "its value given to an overload": ["uint64 c = 0; Tone tones[4]; tones[0] = Tone::NONE; tones[1] = Tone::NONE; tones[2] = Tone::NONE; tones[3] = Tone::NONE; uint64 got = which(tones[step(c)] |= tone(c)); c = 0; got = got * 10 + which(tones[step(c)] = tone(c));", 332n, "got * 10 + c"],
            "its value in a sum": ["uint64 c = 0; Tone tones[4]; tones[0] = Tone::NONE; tones[1] = Tone::NONE; tones[2] = Tone::NONE; tones[3] = Tone::NONE; uint64 list[4]; list[0] = 0; list[1] = 0; list[2] = 0; list[3] = 0;", 6n, "(list[step(c)] = step(c)) + 5"],
            "a class operator's number reference compared": ["uint64 c = 0; Line line; line.list[0] = 0; line.list[1] = 4;", 11n, "(line[step(c)] == 4) * 10 + c"],
            "an enum operator's reference, added": ["uint64 c = 0; Tone tones[4]; tones[0] = Tone::NONE; tones[1] = Tone::NONE; tones[2] = Tone::NONE; tones[3] = Tone::NONE;", 11n, "static_cast<uint64>(tones[1] |= tone(c)) * 10 + c"],
            "an operator's number reference compared": ["uint64 c = 0; Gate gate; gate.kept = 4;", 11n, "((gate << step(c)) == 5) * 10 + c"],
            "an operator's number reference, the right operand": ["uint64 c = 0; Gate gate; gate.kept = 4;", 11n, "(5 == (gate << step(c))) * 10 + c"],
            "an operator's narrow number reference compared": ["uint64 c = 0; Slim gate; gate.kept = 4; gate.more = 9;", 112n, "((gate << step(c)) == 5) * 100 + ((gate << step(c)) != 5) * 10 + c"],
            "an operator's id compared": ["uint64 c = 0; Named gate; gate.kept = id(1, 2, 3, 4);", 102n, "((gate << step(c)) == id(1, 2, 3, 5)) * 100 + ((gate << step(c)) == id(1, 2, 3, 4)) * 10 + c"],
            "an operator that returns nothing": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; boxes[step(c)] *= make(c);", 10210n, "boxes[0].tail * 10000 + boxes[1].tail * 100 + boxes[2].tail"],
            "an operator that returns nothing, the object changed": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; into(boxes[1], boxes[0]) *= boxes[0];", 22n, "boxes[0].kept * 10 + boxes[1].tail"],
            "an operator that returns nothing, by value": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; into(boxes[1], boxes[0]) -= boxes[0];", 21n, "boxes[0].kept * 10 + boxes[1].tail"],
            "an operator that returns a number, the index changed": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; uint64 got = (boxes[step(c)] &= make(c));", 1010210n, "got * 1000000 + boxes[0].tail * 10000 + boxes[1].tail * 100 + boxes[2].tail"],
            "an operator that returns a number, by value": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; uint64 got = (into(boxes[1], boxes[0]) >>= boxes[0]);", 121n, "got * 100 + boxes[0].kept * 10 + boxes[1].tail"],
            "a whole 128-bit element": ["uint64 c = 0; uint128 wides[3]; wides[0] = uint128(0, 1); wides[1] = uint128(0, 2); wides[2] = uint128(0, 3); wides[step(c)] = tall(c);", 242n, "wides[1].high * 10000 + wides[1].low * 100 + wides[2].high * 10 + c"],
            "a whole 128-bit element, added to": ["uint64 c = 0; uint128 wides[3]; wides[0] = uint128(0, 1); wides[1] = uint128(0, 2); wides[2] = uint128(0, 3); wides[step(c)] += tall(c);", 242n, "wides[1].high * 10000 + wides[1].low * 100 + wides[2].high * 10 + c"],
            "an object outside its class's operator, taken by value": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; into(boxes[1], boxes[0]) |= boxes[0];", 21n, "boxes[0].kept * 10 + boxes[1].tail"],
            "an object outside its class's operator, taken by reference": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; into(boxes[1], boxes[0]) /= boxes[0];", 22n, "boxes[0].kept * 10 + boxes[1].tail"],
            "an object outside its class's operator, the index changed": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; boxes[step(c)] /= make(c);", 10210n, "boxes[0].tail * 10000 + boxes[1].tail * 100 + boxes[2].tail"],
            "an object outside its class's operator, by value, the index changed": ["uint64 c = 0; Box boxes[3]; boxes[0].kept = 1; boxes[0].tail = 1; boxes[1].kept = 2; boxes[1].tail = 2; boxes[2].kept = 3; boxes[2].tail = 3; boxes[step(c)] |= make(c);", 10210n, "boxes[0].tail * 10000 + boxes[1].tail * 100 + boxes[2].tail"],
        },
    },
};

// one contract a suite: every position in it is a state word, named in what a failure prints.
function suite(name: string, positions: [name: string, body: string, recorded: bigint][], source = contract(positions.map(([, body]) => around(body)))): void {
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

    describe("the right side of an assignment runs first", () => {
        for (const [name, { setup, seen, rows }] of Object.entries(ORDER)) {
            const positions = Object.entries(rows).map(([position, [assignment, recorded, own]]): [string, string, bigint] => [position, `{ ${setup} ${assignment} state.mut().r# = ${own ?? seen}; }`, recorded]);

            suite(name, positions, contract(positions.map(([, body]) => body), ORDER_MEMBERS, ORDER_FILE_SCOPE));
        }
    });

    describe("an argument a call has to type before it knows what it calls", () => {
        for (const [index, [name, call]] of Object.entries(CALLERS).entries()) {
            suite(name, Object.entries(ARGUMENTS).map(([argument, [text, recorded]]) => [argument, call.replace("@", text), recorded[index]]));
        }
    });
});
