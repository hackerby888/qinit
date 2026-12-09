// An overloaded name means the function C++ picks for it; a call this compiler cannot rank is refused, never handed to the first one written.
import { beforeAll, describe, expect, test } from "bun:test";
import { initK12 } from "@qinit/core";
import { DiagnosticSeverity } from "../../src/shared/enums";
import { toolchainTest, wasiToolchain } from "../support/container-toolchains";
import { edgeCompiler, edgeProbe } from "../support/edge-compile";
import { clangState } from "../support/parity-runner";
import { HAS_CORE } from "../../../../test-utils/paths";

const NAME = "OverEdge";
const compile = edgeCompiler(NAME);
const probe = edgeProbe(NAME);

// each member is one line of source, so two definitions share a line only where a row writes them as one member.
// the state holds two words: one word alone is handed to a helper as a scalar, which the row that passes the state on would trip over.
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

type Rows = Record<string, [members: string[], body: string, expected: bigint, fileScope?: string[]]>;

const result = (expression: string) => `state.mut().result = ${expression};`;
const PAIR = "struct Pair { uint64 first; uint64 second; };";
const OTHER = "struct Other { uint64 first; uint64 second; };";
const MORE = "struct More : public Pair { uint64 third; };";
const SMALL_AND_BIG = "uint8 small = 1; uint64 big = 1;";

const HELPERS: Rows = {
    "by the number of arguments": [["static uint64 pick(uint64 a) { return a; }", "static uint64 pick(uint64 a, uint64 b) { return a + b * 10; }"], result("pick(1) + pick(1, 2) * 100"), 2101n],
    "by the first argument, a scalar or an id": [["static uint64 pick(uint64 a) { return 1; }", "static uint64 pick(const id& a) { return 2; }"], result("pick(5) + pick(SELF) * 10"), 21n],
    "the same, the id in a local": [["static uint64 pick(uint64 a) { return 1; }", "static uint64 pick(const id& a) { return 2; }"], `id who = SELF; ${result("pick(5) + pick(who) * 10")}`, 21n],
    "by the second argument only, a scalar or an id": [["static uint64 pick(uint64 a, uint64 b) { return 1; }", "static uint64 pick(uint64 a, const id& b) { return 2; }"], `id who = SELF; ${result("pick(5, 6) + pick(5, who) * 10")}`, 21n],
    "by the second argument only, two widths": [["static uint64 pick(uint64 a, uint8 b) { return 1; }", "static uint64 pick(uint64 a, uint64 b) { return 2; }"], `${SMALL_AND_BIG} ${result("pick(5, small) + pick(5, big) * 10")}`, 21n],
    "by the width of the first argument": [["static uint64 pick(uint8 a) { return 1; }", "static uint64 pick(uint64 a) { return 2; }"], `${SMALL_AND_BIG} ${result("pick(small) + pick(big) * 10")}`, 21n],
    "a narrow unsigned promotes to int before it widens": [["static uint64 pick(uint64 a) { return 2; }", "static uint64 pick(sint32 a) { return 1; }"], `${SMALL_AND_BIG} ${result("pick(small) + pick(big) * 10")}`, 21n],
    "a narrow pair against a wide pair": [["static uint64 pick(sint32 a, sint32 b) { return 1; }", "static uint64 pick(sint64 a, sint64 b) { return 2; }"], `uint64 big = 1; sint64 wide = 1; sint32 mid = 1; ${result("pick(mid, mid) + pick(big, wide) * 10")}`, 21n],
    "by class, two classes of one layout": [[PAIR, OTHER, "static uint64 pick(const Pair& a) { return 1; }", "static uint64 pick(const Other& a) { return 2; }"], `Pair pair; Other other; ${result("pick(pair) + pick(other) * 10")}`, 21n],
    "the same, declared the other way round": [[PAIR, OTHER, "static uint64 pick(const Other& a) { return 2; }", "static uint64 pick(const Pair& a) { return 1; }"], `Pair pair; Other other; ${result("pick(pair) + pick(other) * 10")}`, 21n],
    "a literal where a class overload stands first": [[PAIR, "static uint64 pick(const Pair& a) { return 1; }", "static uint64 pick(uint64 a) { return 2; }"], `Pair pair; ${result("pick(pair) + pick(5) * 10")}`, 21n],
    "a derived class given to the overload for its base": [[PAIR, MORE, "static uint64 pick(const Pair& a) { return 1; }", "static uint64 pick(uint64 a) { return 2; }"], `More more; ${result("pick(more) + pick(5) * 10")}`, 21n],
    "an overload for the base and one for the derived class": [[PAIR, MORE, "static uint64 pick(const Pair& a) { return 1; }", "static uint64 pick(const More& a) { return 2; }"], `More more; Pair pair; ${result("pick(more) + pick(pair) * 10")}`, 12n],
    "a derived class between its base and a stranger": [[PAIR, OTHER, MORE, "static uint64 pick(const Other& a) { return 2; }", "static uint64 pick(const Pair& a) { return 1; }"], `More more; ${result("pick(more)")}`, 1n],
    "the state handed on to the overload that takes its data": [["static uint64 pick(uint64 x, const StateData& data) { return data.result + x; }", "static uint64 pick(uint64 x, const ContractState<StateData, CONTRACT_INDEX>& state) { return pick(x, state.get()) * 10; }"], `state.mut().result = 3; ${result("pick(1, state)")}`, 40n],
};

const METHODS: Rows = {
    "a struct method by the first argument": [["struct Box { uint64 kept; uint64 which(uint8 a) const { return 1; } uint64 which(uint64 a) const { return 2; } };"], `Box box; ${SMALL_AND_BIG} ${result("box.which(small) + box.which(big) * 10")}`, 21n],
    "a file-scope struct method by the first argument": [[], `OverEdgeBox box; ${SMALL_AND_BIG} ${result("box.which(small) + box.which(big) * 10")}`, 21n, ["struct OverEdgeBox { uint64 kept; uint64 which(uint8 a) const { return 1; } uint64 which(uint64 a) const { return 2; } };"]],
    "a struct method, a narrow unsigned promotes to int": [["struct Box { uint64 kept; uint64 pick(uint64 a) const { return 2; } uint64 pick(sint32 a) const { return 1; } };"], `Box box; ${SMALL_AND_BIG} ${result("box.pick(small) + box.pick(big) * 10")}`, 21n],
    "a struct method beside a method template, one arity": [["struct Box { uint64 kept; uint64 probe(uint64 a) const { return 1; } template <typename T> uint64 probe(T a) const { return 2; } };"], `Box box; ${SMALL_AND_BIG} ${result("box.probe(big) + box.probe(small) * 10")}`, 21n],
    "a struct method template takes a class": [[PAIR, "struct Box { uint64 kept; uint64 probe(uint64 a) const { return 1; } template <typename T> uint64 probe(const T& a) const { return 2; } };"], `Box box; Pair pair; uint64 big = 1; ${result("box.probe(big) + box.probe(pair) * 10")}`, 21n],
    "a struct method, a literal beside a template": [["struct Box { uint64 kept; uint64 probe(uint64 a) const { return 1; } template <typename T> uint64 probe(T a) const { return 2; } };"], `Box box; ${result("box.probe(5)")}`, 2n],
    "a struct method, an int literal beside an int method and a template": [["struct Box { uint64 kept; template <typename T> uint64 probe(T a) const { return 2; } uint64 probe(sint32 a) const { return 1; } };"], `Box box; ${result("box.probe(5)")}`, 1n],
    "a struct method and a method template, another arity": [["struct Box { uint64 kept; uint64 probe(uint64 a) const { return a; } template <typename T> uint64 probe(T a, uint64 b) const { return a + b * 10; } };"], `Box box; uint8 small = 1; ${result("box.probe(1) + box.probe(small, 2) * 100")}`, 2101n],
    "a pair for a const object that is never called": [["struct Box { uint64 kept; uint64 which() { return 1; } uint64 which() const { return 2; } uint64 other() const { return 4; } };"], `Box box; ${result("box.other()")}`, 4n],
};

// an overload that hands its work to another overload of its name calls another function, whichever of the two is written first.
const BETWEEN: Rows = {
    "another arity, the callee first": [["static uint64 pick(uint64 a, uint64 b) { return a + b * 10; }", "static uint64 pick(uint64 a) { return pick(a, 2); }"], result("pick(1)"), 21n],
    "another arity, the caller first": [["static uint64 pick(uint64 a) { return pick(a, 2); }", "static uint64 pick(uint64 a, uint64 b) { return a + b * 10; }"], result("pick(1)"), 21n],
    "another first type, the callee first": [["static uint64 pick(const id& a) { return 7; }", "static uint64 pick(uint64 a) { return pick(SELF) + a * 10; }"], result("pick(1)"), 17n],
    "another first type, the caller first": [["static uint64 pick(uint64 a) { return pick(SELF) + a * 10; }", "static uint64 pick(const id& a) { return 7; }"], result("pick(1)"), 17n],
    "three in a chain": [["static uint64 pick(uint64 a, uint64 b, uint64 c) { return a + b * 10 + c * 100; }", "static uint64 pick(uint64 a, uint64 b) { return pick(a, b, 3); }", "static uint64 pick(uint64 a) { return pick(a, 2); }"], result("pick(1)"), 321n],
    "a struct method, by its bare name": [["struct Box { uint64 kept; uint64 get() const { return get(3); } uint64 get(uint64 scale) const { return kept * scale; } };"], `Box box; box.kept = 7; ${result("box.get()")}`, 21n],
    "a struct method, through this": [["struct Box { uint64 kept; uint64 get() const { return this->get(3); } uint64 get(uint64 scale) const { return kept * scale; } };"], `Box box; box.kept = 7; ${result("box.get()")}`, 21n],
    "an overload with a default calls another": [["static uint64 pick(const id& a) { return 7; }", "static uint64 pick(uint64 a, uint64 b = 2) { return pick(SELF) + a * 10 + b * 100; }"], result("pick(1)"), 217n],
    // which overload `pick(a - 1)` means is not told from the argument here, so the call is taken to mean the other one and is not reported.
    "a call the check cannot place is not called recursion": [["static uint64 pick(const id& a) { return 7; }", "static uint64 pick(uint64 a, uint64 b = 2) { return a == 0 ? b : pick(a - 1); }"], result("pick(2)"), 2n],
};

const TEMPLATES: Rows = {
    "another arity, the call means the function": [["static uint64 probe(uint64 a) { return a; }", "template <typename T> static uint64 probe(T a, uint64 b) { return a + b * 10; }"], result("probe(1)"), 1n],
    "another arity, the call means the template": [["static uint64 probe(uint64 a) { return a; }", "template <typename T> static uint64 probe(T a, uint64 b) { return a + b * 10; }"], `uint8 small = 1; ${result("probe(small, 2)")}`, 21n],
    "the template written first, the call means the template": [["template <typename T> static uint64 probe(T a, uint64 b) { return a + b * 10; }", "static uint64 probe(uint64 a) { return a; }"], `uint8 small = 1; ${result("probe(small, 2)")}`, 21n],
    "the template written first, the call means the function": [["template <typename T> static uint64 probe(T a, uint64 b) { return a + b * 10; }", "static uint64 probe(uint64 a) { return a; }"], result("probe(1)"), 1n],
    "one arity, an exact argument takes the function": [["static uint64 probe(uint64 a) { return 1; }", "template <typename T> static uint64 probe(T a) { return 2; }"], `uint64 big = 5; ${result("probe(big)")}`, 1n],
    "one arity, another width takes the template": [["static uint64 probe(uint64 a) { return 1; }", "template <typename T> static uint64 probe(T a) { return 2; }"], `uint8 small = 5; ${result("probe(small)")}`, 2n],
    "one arity, a literal takes the template": [["static uint64 probe(uint64 a) { return 1; }", "template <typename T> static uint64 probe(T a) { return 2; }"], result("probe(5)"), 2n],
    "one arity, another class takes the template": [[PAIR, OTHER, "static uint64 probe(const Pair& a) { return 1; }", "template <typename T> static uint64 probe(const T& a) { return 2; }"], `Pair pair; Other other; ${result("probe(pair) + probe(other) * 10")}`, 21n],
    "template arguments written at the call, another arity": [["static uint64 probe(uint64 a) { return a; }", "template <typename T> static uint64 probe(T a, uint64 b) { return a + b * 10; }"], result("probe<uint8>(1, 2)"), 21n],
    "template arguments written at the call, one arity": [["static uint64 probe(uint64 a) { return 1; }", "template <typename T> static uint64 probe(T a) { return 2; }"], `uint64 big = 5; ${result("probe<uint64>(big)")}`, 2n],
    "a template and a function with the same parameters": [["static uint64 probe(uint64 a) { return 1; }", "template <typename T> static uint64 probe(uint64 a) { return 2; }"], `uint64 big = 5; ${result("probe(big) + probe<uint8>(big) * 10")}`, 21n],
    "the same parameters, the template written first": [["template <typename T> static uint64 probe(uint64 a) { return 2; }", "static uint64 probe(uint64 a) { return 1; }"], `uint64 big = 5; ${result("probe(big) + probe<uint8>(big) * 10")}`, 21n],
    "a member template hides a file-scope function of its name": [["static uint64 OverEdgeFree(uint64 a) { return 1; }", "template <typename T> static uint64 OverEdgeFree(const T& a) { return 2; }"], `id who = SELF; ${result("OverEdgeFree(who)")}`, 2n, ["static uint64 OverEdgeFree(const id& a) { return 3; }"]],
    "the template calls the function of its name": [["static uint64 probe(uint64 a) { return a * 3; }", "template <typename T> static uint64 probe(T a, uint64 b) { return probe(b) + a; }"], `uint8 small = 1; ${result("probe(small, 2)")}`, 7n],
    "two templates of one name": [["template <typename T> static uint64 probe(T a) { return a; }", "template <typename T> static uint64 probe(T a, uint64 b) { return a + b * 10; }"], `uint8 small = 1; ${result("probe(small) + probe(small, 2) * 100")}`, 2101n],
};

// a compiled body used to be remembered under its source line, which two definitions on one line share.
const ONE_LINE: Rows = {
    "two templates of one name on one line": [["template <typename T> static uint64 probe(T a) { return a; } template <typename T> static uint64 probe(T a, uint64 b) { return a + b * 10; }"], `uint8 small = 1; ${result("probe(small) + probe(small, 2) * 100")}`, 2101n],
    "two file-scope templates on one line": [[], `uint8 small = 1; ${result("OverEdgeFree(small) + OverEdgeFree(small, 2) * 100")}`, 2101n, ["template <typename T> static uint64 OverEdgeFree(T a) { return a; } template <typename T> static uint64 OverEdgeFree(T a, uint64 b) { return a + b * 10; }"]],
    "two file-scope functions on one line": [[], `id who = SELF; ${result("OverEdgeFree(5) + OverEdgeFree(who) * 10")}`, 21n, ["static uint64 OverEdgeFree(uint64 a) { return 1; } static uint64 OverEdgeFree(const id& a) { return 2; }"]],
    "two file-scope operators on one line, used as statements": [[], `OverEdgeA a; OverEdgeB b; a.kept = 0; b.kept = 0; a >> 0; b >> 0; ${result("a.kept + b.kept * 10")}`, 21n, ["struct OverEdgeA { uint64 kept; }; struct OverEdgeB { uint64 kept; }; static void operator>>(OverEdgeA& a, uint64 b) { a.kept = b + 1; } static void operator>>(OverEdgeB& a, uint64 b) { a.kept = b + 2; }"]],
    "two file-scope operators on one line": [[], `OverEdgeA a; OverEdgeB b; ${result("(a + a) + (b + b) * 10")}`, 21n, ["struct OverEdgeA { uint64 kept; }; struct OverEdgeB { uint64 kept; }; static uint64 operator+(const OverEdgeA& a, const OverEdgeA& b) { return 1; } static uint64 operator+(const OverEdgeB& a, const OverEdgeB& b) { return 2; }"]],
};

// a call that returns a reference is an object, so it can be assigned to; the check that refused every call ran for clang builds too.
const REFERENCE_RESULTS: Rows = {
    "a reference accessor, written through": [["struct Box { uint64 kept; uint64& at() { return kept; } };"], `Box box; box.kept = 1; box.at() = 5; ${result("box.at()")}`, 5n],
    "a reference accessor, incremented and added to": [["struct Box { uint64 kept; uint64& at() { return kept; } };"], `Box box; box.kept = 1; box.at()++; box.at() += 3; ${result("box.at()")}`, 5n],
};

// one set of overloads on every kind of class: two that part at the second parameter, two at the first, two by count with a default behind.
const SET = "uint64 later(uint64 a, uint8 b) const { return 1; } uint64 later(uint64 a, uint64 b) const { return 2; } uint64 first(uint8 a) const { return 1; } uint64 first(uint64 a) const { return 2; } uint64 count(uint64 a) const { return 1; } uint64 count(uint64 a, uint64 b, uint64 c = 3) const { return 2; }";
const BOX = `struct Box { uint64 kept; ${SET} };`;
const everyCall = (object: string) => `${SMALL_AND_BIG} ${result(`${object}.later(5, small) + ${object}.later(5, big) * 10 + ${object}.first(small) * 100 + ${object}.first(big) * 1000 + ${object}.count(1) * 10000 + ${object}.count(1, 2) * 100000`)}`;
const PARTS_LATER = "struct Box { uint64 kept; uint64 pick(uint64 a, uint8 b) const { return 1; } uint64 pick(uint64 a, uint64 b) const { return 2; } };";

// a method is picked on every argument, whatever kind of class declares it.
const EVERY_ARGUMENT: Rows = {
    "a struct of the contract": [[BOX], `Box box; ${everyCall("box")}`, 212121n],
    "a struct nested in a struct": [[`struct Outer { ${BOX} };`], `Outer::Box box; ${everyCall("box")}`, 212121n],
    "a file-scope struct": [[], `OverEdgeBox box; ${everyCall("box")}`, 212121n, [`struct OverEdgeBox { uint64 kept; ${SET} };`]],
    "a class template of the contract": [[`template <typename T> struct Holder { T kept; ${SET} };`], `Holder<uint64> box; ${everyCall("box")}`, 212121n],
    "a file-scope class template": [[], `OverEdgeHolder<uint64> box; ${everyCall("box")}`, 212121n, [`template <typename T> struct OverEdgeHolder { T kept; ${SET} };`]],
    "a member of a struct": [[BOX, "struct Wrap { Box box; };"], `Wrap wrap; ${everyCall("wrap.box")}`, 212121n],
    "through a derived struct": [[BOX, "struct More : public Box { uint64 extra; };"], `More more; ${everyCall("more")}`, 212121n],
    "a derived struct that hides one name": [[BOX, "struct More : public Box { uint64 extra; uint64 first(uint64 a) const { return 7; } };"], `More more; ${SMALL_AND_BIG} ${result("more.first(small) + more.later(5, big) * 10")}`, 27n],
    "a class template, parameters of its own type": [["template <typename T> struct Holder { T kept; uint64 pick(T a, uint8 b) const { return 1; } uint64 pick(T a, uint64 b) const { return 2; } uint64 pick(uint8 a) const { return 3; } uint64 pick(T a) const { return 4; } };"], `Holder<uint64> box; ${SMALL_AND_BIG} ${result("box.pick(big, small) + box.pick(big, big) * 10 + box.pick(small) * 100 + box.pick(big) * 1000")}`, 4321n],
    "a reference result, by a later type": [["struct Box { uint64 one; uint64 two; uint64& at(uint64 a, uint8 b) { return one; } uint64& at(uint64 a, uint64 b) { return two; } };"], `Box box; box.one = 1; box.two = 2; ${SMALL_AND_BIG} ${result("box.at(5, small) + box.at(5, big) * 10")}`, 21n],
    "the result's width follows the body picked": [["struct Box { uint64 kept; uint8 pick(uint64 a, uint8 b) const { return 200; } uint64 pick(uint64 a, uint64 b) const { return 1000; } };"], `Box box; ${SMALL_AND_BIG} ${result("(box.pick(5, small) + 200) + (box.pick(5, big) + 200)")}`, 1600n],
    "the result's sign follows the body picked": [["struct Box { uint64 kept; sint64 pick(uint64 a, uint8 b) const { return -6; } uint64 pick(uint64 a, uint64 b) const { return 6; } };"], `Box box; ${SMALL_AND_BIG} ${result("(box.pick(5, small) < 0 ? 1 : 0) + (box.pick(5, big) < 0 ? 10 : 0)")}`, 1n],
    "a default behind two that part at the second parameter": [["struct Box { uint64 kept; uint64 pick(uint64 a) const { return 1; } uint64 pick(uint64 a, uint8 b, uint64 c = 3) const { return 2; } uint64 pick(uint64 a, uint64 b, uint64 c = 3) const { return 3; } };"], `Box box; ${SMALL_AND_BIG} ${result("box.pick(big) + box.pick(big, small) * 10 + box.pick(big, big) * 100 + box.pick(big, big, big) * 1000")}`, 3321n],
    "two classes in a later position": [[PAIR, OTHER, "struct Box { uint64 kept; uint64 pick(uint64 a, const Pair& b) const { return 1; } uint64 pick(uint64 a, const Other& b) const { return 2; } };"], `Box box; Pair pair; Other other; ${result("box.pick(1, pair) + box.pick(1, other) * 10")}`, 21n],
    "a class or a scalar in a later position": [[PAIR, "struct Box { uint64 kept; uint64 pick(uint64 a, const Pair& b) const { return 1; } uint64 pick(uint64 a, uint64 b) const { return 2; } };"], `Box box; Pair pair; uint64 big = 1; ${result("box.pick(1, pair) + box.pick(1, big) * 10")}`, 21n],
    "a literal in a later position": [["struct Box { uint64 kept; uint64 pick(uint64 a, sint32 b) const { return 1; } uint64 pick(uint64 a, uint64 b) const { return 2; } };"], `Box box; ${result("box.pick(1, 5) + box.pick(1, 5ULL) * 10")}`, 21n],
    "three overloads over two parameters": [["struct Box { uint64 kept; uint64 pick(uint8 a, uint8 b) const { return 1; } uint64 pick(uint8 a, uint64 b) const { return 2; } uint64 pick(uint64 a, uint64 b) const { return 3; } };"], `Box box; ${SMALL_AND_BIG} ${result("box.pick(small, small) + box.pick(small, big) * 10 + box.pick(big, big) * 100")}`, 321n],
    "a method template beside a method, at a later parameter": [["struct Box { uint64 kept; uint64 probe(uint64 a, uint64 b) const { return 1; } template <typename T> uint64 probe(uint64 a, T b) const { return 2; } };"], `Box box; ${SMALL_AND_BIG} ${result("box.probe(big, big) + box.probe(big, small) * 10")}`, 21n],
    "an argument that changes something runs once": [["static uint64 bump(uint64& counter) { counter += 1; return counter; }", "struct Box { uint64 kept; uint64 pick(uint64 a, uint8 b) const { return a; } uint64 pick(uint64 a, uint64 b) const { return a * 10; } };"], `Box box; uint64 counter = 0; ${SMALL_AND_BIG} ${result("box.pick(bump(counter), big) + counter * 1000")}`, 1010n],
    "a member operator, by its operand": [["struct Box { uint64 kept; uint64 operator+(uint8 a) const { return 1; } uint64 operator+(uint64 a) const { return 2; } };"], `Box box; ${SMALL_AND_BIG} ${result("(box + small) + (box + big) * 10")}`, 21n],
    "one method of the name, a narrower argument": [["struct Box { uint64 kept; uint64 pick(uint64 a, uint64 b) const { return a + b; } };"], `Box box; uint8 small = 1; ${result("box.pick(small, small)")}`, 2n],
    "a struct, one body inline and one written outside": [[], `OverEdgeBox box; ${SMALL_AND_BIG} ${result("box.pick(small) + box.pick(big) * 10")}`, 21n, ["struct OverEdgeBox { uint64 kept; uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const; };", "uint64 OverEdgeBox::pick(uint64 a) const { return 2; }"]],
    "a struct, both bodies written outside, parting at the second parameter": [[], `OverEdgeBox box; ${SMALL_AND_BIG} ${result("box.pick(5, small) + box.pick(5, big) * 10")}`, 21n, ["struct OverEdgeBox { uint64 kept; uint64 pick(uint64 a, uint8 b) const; uint64 pick(uint64 a, uint64 b) const; };", "uint64 OverEdgeBox::pick(uint64 a, uint8 b) const { return 1; }", "uint64 OverEdgeBox::pick(uint64 a, uint64 b) const { return 2; }"]],
    "a class template, one body inline and one written outside": [[], `OverEdgeHolder<uint64> box; ${SMALL_AND_BIG} ${result("box.pick(small) + box.pick(big) * 10")}`, 21n, ["template <typename T> struct OverEdgeHolder { T kept; uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const; };", "template <typename T> uint64 OverEdgeHolder<T>::pick(uint64 a) const { return 2; }"]],
    "a class template, both written outside, each with its own default": [[], `OverEdgeHolder<uint64> box; ${SMALL_AND_BIG} ${result("box.pick(small) + box.pick(big) * 100")}`, 503n, ["template <typename T> struct OverEdgeHolder { T kept; uint64 pick(uint8 a, uint64 b = 3) const; uint64 pick(uint64 a, uint64 b = 5) const; };", "template <typename T> uint64 OverEdgeHolder<T>::pick(uint8 a, uint64 b) const { return b; }", "template <typename T> uint64 OverEdgeHolder<T>::pick(uint64 a, uint64 b) const { return b; }"]],
    "template arguments spelled out name the template": [["struct Box { uint64 kept; uint64 probe(uint64 a) const { return 1; } template <typename T> uint64 probe(T a) const { return sizeof(T) * 10; } };"], `Box box; uint64 big = 1; ${result("box.probe(big) + box.probe<uint8>(big) + box.probe<uint64>(big) * 100")}`, 8011n],
    "a struct named like a qpi class": [["struct DateAndTime { uint64 kept; uint64 pick(uint64 a, uint8 b) const { return 1; } uint64 pick(uint64 a, uint64 b) const { return 2; } };"], `DateAndTime box; ${SMALL_AND_BIG} ${result("box.pick(5, small) + box.pick(5, big) * 10")}`, 21n],
    "uint128 and a uint128, and a scalar": [[], `uint128 a(3, 12); uint128 b(1, 10); uint64 c = 6; ${result("(a & b).low + (a & b).high * 100 + (a & c).low * 10000 + (a & c).high * 1000000")}`, 40108n],
    "uint128 shifted by a uint128, by a scalar": [[], `uint128 a(0, 64); uint128 b(0, 2); uint64 c = 3; ${result("(a >> b).low + (a >> c).low * 100")}`, 816n],
    "uint128 with a narrow scalar and a literal": [[], `uint128 a(0, 64); uint8 small = 1; ${result("(a >> small).low + (a >> 4).low * 100 + (a & 96).low * 10000")}`, 640432n],
    "uint128 with a scalar, every operator": [[], `uint128 a(0, 64); uint64 c = 3; ${result("(a + c).low + (a - c).low * 100 + (a * c).low * 10000 + (a / c).low * 1000000 + (a << c).low * 100000000")}`, 51222926167n],
    "a sibling call and a call on an object, one name": [["struct Box { uint64 kept; uint64 which(uint8 a) const { return 1; } uint64 which(uint64 a) const { return 2; } uint64 ask(uint8 small) const { return which(small); } };"], `Box box; ${SMALL_AND_BIG} ${result("box.ask(small) + box.which(big) * 10")}`, 21n],
    "sibling calls told apart by count": [["struct Box { uint64 kept; uint64 count(uint64 a) const { return 1; } uint64 count(uint64 a, uint64 b, uint64 c = 3) const { return 2; } uint64 ask() const { return count(1) + count(1, 2) * 10; } };"], `Box box; ${result("box.ask()")}`, 21n],
    "a partial specialization with its own inline body": [[], `OverEdgeHolder<uint64, 2> two; OverEdgeHolder<uint64, 3> three; ${result("two.pick(1) + three.pick(1) * 10")}`, 12n, ["template <typename T, uint64 N> struct OverEdgeHolder { T kept; uint64 pick(uint64 a) const; };", "template <typename T, uint64 N> uint64 OverEdgeHolder<T, N>::pick(uint64 a) const { return 1; }", "template <typename T> struct OverEdgeHolder<T, 2> { T kept; uint64 pick(uint64 a) const { return 2; } };"]],
    "a struct named like a qpi class, a method named like one of its": [["struct DateAndTime { uint64 kept; uint64 getYear() const { return 7; } };"], `DateAndTime box; ${result("box.getYear()")}`, 7n],
    "a template argument spelled out takes part in the ranking": [["struct Box { uint64 kept; template <typename T> uint64 probe(T a, uint8 b) const { return 1; } template <typename T> uint64 probe(uint64 a, T b) const { return 2; } };"], `Box box; ${SMALL_AND_BIG} ${result("box.probe<uint8>(big, small)")}`, 2n],
    "the result's sign with template arguments spelled out": [["struct Box { uint64 kept; sint64 probe(uint64 a) const { return 1; } template <typename T> uint64 probe(T a) const { return 0 - 2; } };"], `Box box; uint64 big = 1; ${result("box.probe<uint64>(big) / 2 > 100 ? 1 : 0")}`, 1n],
    "a class result of the body picked, compared": [["struct Pair { uint64 first; uint64 second; bool operator==(const Pair& other) const { return first == other.first; } };", "struct Box { uint64 kept; Pair make(uint64 a, uint8 b) const { Pair made; made.first = 1; made.second = 0; return made; } Pair make(uint64 a, uint64 b) const { Pair made; made.first = 2; made.second = 0; return made; } };"], `Box box; ${SMALL_AND_BIG} ${result("(box.make(5, small) == box.make(5, big) ? 10 : 20) + box.make(5, big).first")}`, 22n],
    "a class template, a sibling call and a call on an object": [["template <typename T> struct Holder { T kept; uint64 which(uint8 a) const { return 1; } uint64 which(uint64 a) const { return 2; } uint64 ask(uint8 small) const { return which(small); } };"], `Holder<uint64> box; ${SMALL_AND_BIG} ${result("box.ask(small) + box.which(big) * 10")}`, 21n],
    "uint128 and a scalar wider than int, cut to an int": [[], `uint128 a(0, 4294967311); uint64 c = 4294967302; ${result("(a & c).low")}`, 6n],
    "uint128 shifted by a scalar wider than int": [[], `uint128 a(0, 64); uint64 c = 4294967298; ${result("(a >> c).low")}`, 16n],
    "uint128 and a negative int": [[], `uint128 a(7, 12); sint32 c = -4; ${result("(a & c).low + (a & c).high * 100")}`, 12n],
    "a method that returns a uint128, added to": [["struct Box { uint64 kept; uint128 wide() const { return uint128(1, 5); } };"], `Box box; uint128 more(0, 3); ${result("(box.wide() + more).low + (box.wide() + more).high * 100")}`, 108n],
    "overloads, one returns a uint128": [["struct Box { uint64 kept; uint128 wide(uint8 a) const { return uint128(1, 5); } uint64 wide(uint64 a) const { return 7; } };"], `Box box; ${SMALL_AND_BIG} uint128 more(0, 3); ${result("(box.wide(small) + more).low + (box.wide(big) + 1) * 100")}`, 808n],
    "overloads, one returns a uint128, the scalar one first": [["struct Box { uint64 kept; uint64 wide(uint64 a) const { return 7; } uint128 wide(uint8 a) const { return uint128(1, 5); } };"], `Box box; ${SMALL_AND_BIG} uint128 more(0, 3); ${result("(box.wide(small) + more).low + (box.wide(big) + 1) * 100")}`, 808n],
    "class-template overloads, one returns a uint128": [["template <typename T> struct Holder { T kept; uint128 wide(uint8 a) const { return uint128(1, 5); } uint64 wide(uint64 a) const { return 7; } };"], `Holder<uint64> box; ${SMALL_AND_BIG} uint128 more(0, 3); ${result("(box.wide(small) + more).low + (box.wide(big) + 1) * 100")}`, 808n],
    // runs after the rows that declare a DateAndTime of their own: a build must not leave its bodies in the class every later build reads.
    "the qpi DateAndTime, after a contract declared one": [[], `DateAndTime d; d.setDate(2025, 1, 1); ${result("d.getYear()")}`, 2025n],
    "an id built in place, passed to a helper": [["static uint64 low(const id& a) { return a.u64._0; }"], result("low(id(27, 0, 0, 0))"), 27n],
    "an id copied from an id": [[], `id one = id(27, 0, 0, 0); id two = id(one); ${result("two.u64._0")}`, 27n],
};

const ASK = "uint64 ask(uint8 small, uint64 big) const { return later(5, small) + later(5, big) * 10 + first(small) * 100 + first(big) * 1000 + count(1) * 10000 + count(1, 2) * 100000; }";
const THROUGH_THIS = ASK.replace(/(later|first|count)\(/g, "this->$1(");
const asked = (object: string) => `${SMALL_AND_BIG} ${result(`${object}.ask(small, big)`)}`;

// a method calling another method of its own object: the same choice as a call on an object.
const SIBLINGS: Rows = {
    "by a bare name": [[`struct Box { uint64 kept; ${SET} ${ASK} };`], `Box box; ${asked("box")}`, 212121n],
    "through this": [[`struct Box { uint64 kept; ${SET} ${THROUGH_THIS} };`], `Box box; ${asked("box")}`, 212121n],
    "in a class template": [[`template <typename T> struct Holder { T kept; ${SET} ${ASK} };`], `Holder<uint64> box; ${asked("box")}`, 212121n],
    "through this in a class template": [[`template <typename T> struct Holder { T kept; ${SET} ${THROUGH_THIS} };`], `Holder<uint64> box; ${asked("box")}`, 212121n],
    "in a file-scope struct": [[], `OverEdgeBox box; ${asked("box")}`, 212121n, [`struct OverEdgeBox { uint64 kept; ${SET} ${ASK} };`]],
    "from a derived struct to its base": [[BOX, "struct More : public Box { uint64 extra; uint64 ask(uint8 small, uint64 big) const { return later(5, small) + later(5, big) * 10 + first(small) * 100 + first(big) * 1000; } };"], `More more; ${asked("more")}`, 2121n],
    "a method beside a method template": [["struct Box { uint64 kept; uint64 probe(uint64 a) const { return 1; } template <typename T> uint64 probe(T a) const { return 2; } uint64 ask(uint8 small, uint64 big) const { return probe(big) + probe(small) * 10; } };"], `Box box; ${asked("box")}`, 21n],
    "the result is as wide as the body chosen": [["struct Box { uint64 kept; uint8 pick(uint64 a, uint8 b) const { return 200; } uint64 pick(uint64 a, uint64 b) const { return 1000; } uint64 ask(uint8 small, uint64 big) const { return (pick(5, small) + 200) + (pick(5, big) + 200); } };"], `Box box; ${asked("box")}`, 1600n],
    "an argument that changes something runs once": [["static uint64 bump(uint64& counter) { counter += 1; return counter; }", "struct Box { uint64 kept; uint64 pick(uint64 a, uint8 b) const { return a; } uint64 pick(uint64 a, uint64 b) const { return a * 10; } uint64 ask(uint64& counter, uint64 big) const { return pick(bump(counter), big); } };"], `Box box; uint64 counter = 0; ${SMALL_AND_BIG} ${result("box.ask(counter, big) + counter * 1000")}`, 1010n],
    "one overload calls the other": [["struct Box { uint64 kept; uint64 pick(uint64 a, uint64 b) const { return a + b; } uint64 pick(uint64 a, uint8 b) const { return pick(a, (uint64)b) * 10; } };"], `Box box; ${SMALL_AND_BIG} ${result("box.pick(big, small) + box.pick(big, big) * 1000")}`, 2020n],
    "one method of the name": [["struct Box { uint64 kept; uint64 pick(uint64 a, uint64 b) const { return a + b; } uint64 ask(uint8 small) const { return pick(small, small); } };"], `Box box; ${SMALL_AND_BIG} ${result("box.ask(small)")}`, 2n],
    "methods that write, given a reference": [["struct Box { uint64 kept; void put(uint64& out, uint8 b) { out = 1; kept = 5; } void put(uint64& out, uint64 b) { out = 2; kept = 6; } uint64 ask(uint8 small, uint64 big) { uint64 one = 0; uint64 two = 0; put(one, small); put(two, big); return one + two * 10 + kept * 100; } };"], `Box box; box.kept = 0; ${asked("box")}`, 621n],
};

const holder = (members: string) => `template <typename T> struct OverEdgeHolder { T kept; uint64 one; uint64 two; ${members} };`;
const HOLDER = holder("uint64 pick(uint64 a) const { return 1; }");
const FOR_UINT8 = "template <> uint64 OverEdgeHolder<uint8>::pick(uint64 a) const { return 9; }";
const NARROW_AND_WIDE = "OverEdgeHolder<uint8> narrow; OverEdgeHolder<uint64> wide;";
const DUO = "template <typename T, typename U = uint64> struct OverEdgeDuo { T one; U two; uint64 pick(uint64 a) const { return 1; } };";
const DUOS = `OverEdgeDuo<uint8> plain; OverEdgeDuo<uint8, uint16> other; OverEdgeDuo<uint8, uint64> spelled; OverEdgeDuo<uint16> third; ${result("plain.pick(1) + other.pick(1) * 10 + spelled.pick(1) * 100 + third.pick(1) * 1000")}`;
const OWN_KEY ="struct OverEdgeKey { uint64 first; uint64 second; bool operator==(const OverEdgeKey& other) const { return first == other.first && second == other.second; } };";
const KEYED = `HashMap<OverEdgeKey, uint64, 16> byKey; byKey.reset(); OverEdgeKey key; key.first = 5; key.second = 0; byKey.set(key, 1); ${result("byKey.getElementIndex(key)")}`;

// `template <> ... Holder<uint8>::pick`: a body for one instance of a class template stands in for the general body there, and nowhere else.
const INSTANCE_BODIES: Rows = {
    "beside an inline general body": [[], `${NARROW_AND_WIDE} ${result("narrow.pick(1) + wide.pick(1) * 10")}`, 19n, [HOLDER, FOR_UINT8]],
    "beside a general body written outside": [[], `${NARROW_AND_WIDE} ${result("narrow.pick(1) + wide.pick(1) * 10")}`, 19n, [holder("uint64 pick(uint64 a) const;"), "template <typename T> uint64 OverEdgeHolder<T>::pick(uint64 a) const { return 1; }", FOR_UINT8]],
    "a parameter that spells the template argument": [[], `${NARROW_AND_WIDE} uint8 a = 1; uint64 b = 1; ${result("narrow.pick(a) + wide.pick(b) * 10")}`, 19n, [holder("uint64 pick(const T& a) const;"), "template <typename T> uint64 OverEdgeHolder<T>::pick(const T& a) const { return 1; }", "template <> uint64 OverEdgeHolder<uint8>::pick(const uint8& a) const { return 9; }"]],
    "a method with no parameter": [[], `${NARROW_AND_WIDE} ${result("narrow.size() + wide.size() * 10")}`, 19n, [holder("uint64 size() const { return 1; }"), "template <> uint64 OverEdgeHolder<uint8>::size() const { return 9; }"]],
    "two template parameters, the second decides": [[], `OverEdgePair<uint8, uint8> same; OverEdgePair<uint8, uint64> mixed; ${result("same.pick(1) + mixed.pick(1) * 10")}`, 91n, ["template <typename A, typename B> struct OverEdgePair { A one; B two; uint64 pick(uint64 a) const { return 1; } };", "template <> uint64 OverEdgePair<uint8, uint64>::pick(uint64 a) const { return 9; }"]],
    "other instances take the general body": [[], `OverEdgeHolder<uint16> middle; OverEdgeHolder<sint8> other; ${result("middle.pick(1) + other.pick(1) * 10")}`, 11n, [HOLDER, FOR_UINT8]],
    "two bodies, for two instances": [[], `${NARROW_AND_WIDE} OverEdgeHolder<uint16> middle; ${result("narrow.pick(1) + middle.pick(1) * 10 + wide.pick(1) * 100")}`, 189n, [HOLDER, FOR_UINT8, "template <> uint64 OverEdgeHolder<uint16>::pick(uint64 a) const { return 8; }"]],
    "one overload of two": [[], `${NARROW_AND_WIDE} ${SMALL_AND_BIG} ${result("narrow.pick(small) + narrow.pick(big) * 10 + wide.pick(small) * 100 + wide.pick(big) * 1000")}`, 2191n, [holder("uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; }"), FOR_UINT8]],
    "general bodies written outside, overloaded by count": [[], `${NARROW_AND_WIDE} ${result("narrow.pick(1) + narrow.pick(1, 2) * 10 + wide.pick(1) * 100 + wide.pick(1, 2) * 1000")}`, 2191n, [holder("uint64 pick(uint64 a) const; uint64 pick(uint64 a, uint64 b) const;"), "template <typename T> uint64 OverEdgeHolder<T>::pick(uint64 a) const { return 1; }", "template <typename T> uint64 OverEdgeHolder<T>::pick(uint64 a, uint64 b) const { return 2; }", "template <> uint64 OverEdgeHolder<uint8>::pick(uint64 a, uint64 b) const { return 9; }"]],
    "a default written in the class": [[], `${NARROW_AND_WIDE} ${result("narrow.pick(1) + wide.pick(1) * 100")}`, 108n, [holder("uint64 pick(uint64 a, uint64 b = 7) const { return 1; }"), "template <> uint64 OverEdgeHolder<uint8>::pick(uint64 a, uint64 b) const { return a + b; }"]],
    "the body reads the instance's members": [[], `${NARROW_AND_WIDE} narrow.kept = 3; narrow.two = 40; wide.kept = 3; wide.two = 40; ${result("narrow.pick(1) + wide.pick(1) * 1000")}`, 4044n, [holder("uint64 pick(uint64 a) const { return kept + a; }"), "template <> uint64 OverEdgeHolder<uint8>::pick(uint64 a) const { return kept + two + a; }"]],
    "a reference result": [[], `${NARROW_AND_WIDE} narrow.one = 0; narrow.two = 0; wide.one = 0; wide.two = 0; narrow.slot() = 5; wide.slot() = 7; ${result("narrow.one + narrow.two * 10 + wide.one * 100 + wide.two * 1000")}`, 750n, [holder("uint64& slot() { return one; }"), "template <> uint64& OverEdgeHolder<uint8>::slot() { return two; }"]],
    "reached by a sibling call": [[], `${NARROW_AND_WIDE} ${result("narrow.ask() + wide.ask() * 10")}`, 19n, [holder("uint64 pick(uint64 a) const { return 1; } uint64 ask() const { return pick(5); }"), FOR_UINT8]],
    "the instance named through aliases": [[], `OverEdgeNarrow narrow; OverEdgeHolder<uint64> wide; ${result("narrow.pick(1) + wide.pick(1) * 10")}`, 19n, [HOLDER, "typedef uint8 OverEdgeByte;", "typedef OverEdgeHolder<OverEdgeByte> OverEdgeNarrow;", FOR_UINT8]],
    "an instance over a class": [[], `OverEdgeHolder<id> named; OverEdgeHolder<uint64> wide; ${result("named.pick(1) + wide.pick(1) * 10")}`, 19n, [HOLDER, "template <> uint64 OverEdgeHolder<id>::pick(uint64 a) const { return 9; }"]],
    "an instance over an instance": [[], `OverEdgeHolder<Array<uint8, 4>> listed; OverEdgeHolder<Array<uint8, 8>> longer; ${result("listed.pick(1) + longer.pick(1) * 10")}`, 19n, [HOLDER, "template <> uint64 OverEdgeHolder<Array<uint8, 4>>::pick(uint64 a) const { return 9; }"]],
    "a number as the template argument": [[], `OverEdgeSized<4> four; OverEdgeSized<8> eight; ${result("four.pick(1) + eight.pick(1) * 10")}`, 19n, ["template <uint64 L> struct OverEdgeSized { uint64 kept; uint64 pick(uint64 a) const { return 1; } };", "template <> uint64 OverEdgeSized<4>::pick(uint64 a) const { return 9; }"]],
    "a struct derived from the instance": [[], `OverEdgeMore more; OverEdgeOther other; ${result("more.pick(1) + other.pick(1) * 10")}`, 19n, [HOLDER, FOR_UINT8, "struct OverEdgeMore : public OverEdgeHolder<uint8> { uint64 extra; };", "struct OverEdgeOther : public OverEdgeHolder<uint64> { uint64 extra; };"]],
    "two levels below the instance": [[], `OverEdgeMost most; ${result("most.pick(1)")}`, 9n, [HOLDER, FOR_UINT8, "struct OverEdgeMore : public OverEdgeHolder<uint8> { uint64 extra; };", "struct OverEdgeMost : public OverEdgeMore { uint64 last; };"]],
    "a derived struct that has the name itself": [[], `OverEdgeMore more; ${result("more.pick(1)")}`, 4n, [HOLDER, FOR_UINT8, "struct OverEdgeMore : public OverEdgeHolder<uint8> { uint64 extra; uint64 pick(uint64 a) const { return 4; } };"]],
    "a sibling call in a derived struct": [[], `OverEdgeMore more; ${result("more.ask()")}`, 99n, [HOLDER, FOR_UINT8, "struct OverEdgeMore : public OverEdgeHolder<uint8> { uint64 extra; uint64 ask() const { return pick(1) + this->pick(1) * 10; } };"]],
    "a derived struct with the name written outside": [[], `OverEdgeMore more; ${result("more.pick(1)")}`, 4n, [HOLDER, FOR_UINT8, "struct OverEdgeMore : public OverEdgeHolder<uint8> { uint64 extra; uint64 pick(uint64 a) const; };", "uint64 OverEdgeMore::pick(uint64 a) const { return 4; }"]],
    "a body in a namespace, calling a function of that namespace": [[], `OverEdgeSpace::Holder<uint8> narrow; OverEdgeSpace::Holder<uint64> wide; ${result("narrow.pick(1) + wide.pick(1) * 10")}`, 19n, ["namespace OverEdgeSpace { static uint64 nine() { return 9; } template <typename T> struct Holder { T kept; uint64 pick(uint64 a) const { return 1; } }; template <> uint64 Holder<uint8>::pick(uint64 a) const { return nine(); } }"]],
    "a static method, called on a const object": [[], `${NARROW_AND_WIDE} ${result("OverEdgeNarrow(narrow) + OverEdgeWide(wide) * 10")}`, 19n, [holder("static uint64 make(uint64 a) { return 1; }"), "template <> uint64 OverEdgeHolder<uint8>::make(uint64 a) { return 9; }", "static uint64 OverEdgeNarrow(const OverEdgeHolder<uint8>& box) { return box.make(1); }", "static uint64 OverEdgeWide(const OverEdgeHolder<uint64>& box) { return box.make(1); }"]],
    "a default template argument, the body names one": [[], DUOS, 1919n, [DUO, "template <> uint64 OverEdgeDuo<uint8>::pick(uint64 a) const { return 9; }"]],
    "a default template argument, the body names both": [[], DUOS, 1919n, [DUO, "template <> uint64 OverEdgeDuo<uint8, uint64>::pick(uint64 a) const { return 9; }"]],
    "a default number argument": [[], `OverEdgeSized<uint8> plain; OverEdgeSized<uint8, 4> spelled; OverEdgeSized<uint8, 8> other; ${result("plain.pick(1) + spelled.pick(1) * 10 + other.pick(1) * 100")}`, 199n, ["template <typename T, uint64 L = 4> struct OverEdgeSized { T kept; uint64 pick(uint64 a) const { return 1; } };", "template <> uint64 OverEdgeSized<uint8>::pick(uint64 a) const { return 9; }"]],
    "a default that follows the first argument": [[], `OverEdgeSame<uint8> plain; OverEdgeSame<uint8, uint8> spelled; OverEdgeSame<uint8, uint64> other; ${result("plain.pick(1) + spelled.pick(1) * 10 + other.pick(1) * 100")}`, 199n, ["template <typename T, typename U = T> struct OverEdgeSame { T one; U two; uint64 pick(uint64 a) const { return 1; } };", "template <> uint64 OverEdgeSame<uint8>::pick(uint64 a) const { return 9; }"]],
    "the hash of an id, as the library writes it": [[], `HashMap<id, uint64, 16> byId; byId.reset(); id one = id(5, 2, 3, 4); id two = id(6, 7, 8, 9); byId.set(one, 1); byId.set(two, 2); ${result("byId.getElementIndex(one) + byId.getElementIndex(two) * 100")}`, 605n],
    "a hash written for the contract's own key": [[], KEYED, 5n, [OWN_KEY, "template <> uint64 QPI::HashFunction<OverEdgeKey>::hash(const OverEdgeKey& key) { return key.first; }"]],
    "the same map with the general hash": [[], KEYED, 6n, [OWN_KEY]],
};

const TABLES: Record<string, Rows> = {
    "a body written for one instance of a class template": INSTANCE_BODIES,
    "a helper of the contract": HELPERS,
    "a method of a struct": METHODS,
    "a method by every argument": EVERY_ARGUMENT,
    "a method called by a sibling": SIBLINGS,
    "an overload that calls another": BETWEEN,
    "a function and a template of one name": TEMPLATES,
    "definitions that share a line": ONE_LINE,
    "a call result as an object": REFERENCE_RESULTS,
};

const RECURSION = (cycle: string) => new RegExp(`recursion is not allowed in a contract: ${cycle}$`, "m");
const DEFINED = (name: string, owner: string) => new RegExp(`'${name}' is already defined in struct '${owner}' with the same signature`);
const NO_FIT = /no overload of 'pick' takes these arguments/;

const REFUSED: Record<string, [members: string[], body: string, message: RegExp, fileScope?: string[]]> = {
    "a function that calls itself": [["static uint64 pick(uint64 a) { return a == 0 ? 5 : pick(a - 1); }"], result("pick(3)"), RECURSION("pick -> pick")],
    "an overload that calls itself, another arity beside it": [["static uint64 pick(uint64 a) { return a == 0 ? 5 : pick(a - 1); }", "static uint64 pick(uint64 a, uint64 b) { return a + b; }"], result("pick(3)"), RECURSION("pick -> pick")],
    "an overload that calls itself, the same arity beside it": [["static uint64 pick(uint8 a) { return a == 0 ? 5 : pick((uint8)(a - 1)); }", "static uint64 pick(uint64 a) { return a; }"], `uint8 small = 2; ${result("pick(small)")}`, RECURSION("pick -> pick")],
    "an overload that hands its own parameter to itself": [["static uint64 pick(uint8 a) { return a == 0 ? 5 : pick(a); }", "static uint64 pick(uint64 a) { return a; }"], `uint8 small = 2; ${result("pick(small)")}`, RECURSION("pick -> pick")],
    "an overload that hands a local of its own to itself": [["static uint64 pick(uint8 a) { uint8 next = a; return a == 0 ? 5 : pick(next); }", "static uint64 pick(uint64 a) { return a; }"], `uint8 small = 2; ${result("pick(small)")}`, RECURSION("pick -> pick")],
    "a function with a default that calls itself": [["static uint64 pick(uint64 a, uint64 b = 2) { return a == 0 ? b : pick(a - 1); }"], result("pick(2)"), RECURSION("pick -> pick")],
    "a defaulted overload that calls itself, another arity beside it": [["static uint64 pick(uint64 a, uint64 b, uint64 c) { return a + b + c; }", "static uint64 pick(uint64 a, uint64 b = 2) { return a == 0 ? b : pick(a - 1); }"], result("pick(2)"), RECURSION("pick -> pick")],
    "two overloads that call each other": [["static uint64 pick(uint64 a) { return a == 0 ? 5 : pick(a, 1); }", "static uint64 pick(uint64 a, uint64 b) { return pick(a - b); }"], result("pick(3)"), RECURSION("pick -> pick -> pick")],
    "two functions that call each other": [["static uint64 even(uint64 a) { return a == 0 ? 1 : odd(a - 1); }", "static uint64 odd(uint64 a) { return a == 0 ? 0 : even(a - 1); }"], result("even(4)"), RECURSION("even -> odd -> even")],
    "a method that calls itself through this": [["struct Box { uint64 kept; uint64 get() const { return kept == 0 ? 0 : this->get(); } uint64 get(uint64 scale) const { return kept * scale; } };"], `Box box; ${result("box.get()")}`, RECURSION("get -> get")],
    "the same signature twice": [["static uint64 pick(uint64 a) { return 1; }", "static uint64 pick(uint64 a) { return 2; }"], result("pick(1)"), DEFINED("pick", NAME)],
    "the same parameters, another return type": [["static uint64 pick(uint64 a) { return 1; }", "static uint8 pick(uint64 a) { return 2; }"], result("pick(1)"), DEFINED("pick", NAME)],
    "a third overload that repeats the second": [["static uint64 pick(uint64 a) { return 1; }", "static uint64 pick(uint8 a) { return 2; }", "static uint64 pick(uint8 a) { return 3; }"], `uint8 small = 1; ${result("pick(small)")}`, DEFINED("pick", NAME)],
    "a method for a const object, twice": [["struct Box { uint64 kept; uint64 which() const { return 1; } uint64 which() const { return 2; } };"], `Box box; ${result("box.which()")}`, DEFINED("which", "Box")],
    "a third method body for a const object": [["struct Box { uint64 kept; uint64 which() const { return 1; } uint64 which() { return 2; } uint64 which() const { return 3; } };"], `Box box; ${result("box.which()")}`, DEFINED("which", "Box")],
    "a static method beside a method of its signature": [["struct Box { uint64 kept; static uint64 which() { return 1; } uint64 which() { return 2; } };"], `Box box; ${result("box.which()")}`, DEFINED("which", "Box")],
    "a static method beside a const method of its signature": [["struct Box { uint64 kept; static uint64 which() { return 1; } uint64 which() const { return 2; } };"], `Box box; ${result("box.which()")}`, DEFINED("which", "Box")],
    "no overload takes the number of arguments": [["static uint64 pick(uint64 a) { return 1; }", "static uint64 pick(uint64 a, uint64 b) { return 2; }"], result("pick(1, 2, 3)"), NO_FIT],
    "a class where every overload takes a scalar": [[PAIR, "static uint64 pick(uint64 a) { return 1; }", "static uint64 pick(uint8 a) { return 2; }"], `Pair pair; ${result("pick(pair)")}`, NO_FIT],
    "template arguments where the name has no template": [["static uint64 pick(uint64 a) { return 1; }", "static uint64 pick(uint64 a, uint64 b) { return 2; }"], result("pick<uint64>(5)"), NO_FIT],
    "a member overload set hides a file-scope function of its name": [["static uint64 OverEdgeFree(uint64 a) { return 1; }", "template <typename T> static uint64 OverEdgeFree(T a, uint64 b) { return 2; }"], `id who = SELF; ${result("OverEdgeFree(who)")}`, /no overload of 'OverEdgeFree' takes these arguments/, ["static uint64 OverEdgeFree(const id& a) { return 3; }"]],
    "one argument where another overload defaults its second": [["static uint64 pick(uint64 a) { return 1; }", "static uint64 pick(uint64 a, uint64 b = 2) { return 2; }"], `uint64 big = 1; ${result("pick(big)")}`, /unsupported choice between the overloads of 'pick'/],
    "each overload better in another argument": [["static uint64 pick(uint8 a, uint64 b) { return 1; }", "static uint64 pick(uint64 a, uint8 b) { return 2; }"], `uint8 small = 1; ${result("pick(small, small)")}`, /unsupported choice between the overloads of 'pick'/],
    "two class overloads and a scalar": [[PAIR, OTHER, "static uint64 pick(const Pair& a) { return 1; }", "static uint64 pick(const Other& a) { return 2; }"], result("pick(5)"), /unsupported choice between the overloads of 'pick'/],
    "two file-scope class overloads and a scalar": [[], result("OverEdgeFree(5)"), /unsupported choice between the overloads of 'OverEdgeFree'/, ["struct OverEdgeA { uint64 kept; }; struct OverEdgeB { uint64 kept; };", "static uint64 OverEdgeFree(const OverEdgeA& a) { return 1; }", "static uint64 OverEdgeFree(const OverEdgeB& a) { return 2; }"]],
    "a struct method, two conversions": [["struct Box { uint64 kept; uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; } };"], `Box box; uint16 middle = 1; ${result("box.pick(middle)")}`, /ambiguous call to Box::pick/],
    "a struct method, two conversions at a later parameter": [[PARTS_LATER], `Box box; uint16 middle = 1; ${result("box.pick(5, middle)")}`, /ambiguous call to Box::pick/],
    "a struct method, each better in another argument": [["struct Box { uint64 kept; uint64 pick(uint8 a, uint64 b) const { return 1; } uint64 pick(uint64 a, uint8 b) const { return 2; } };"], `Box box; uint8 small = 1; ${result("box.pick(small, small)")}`, /ambiguous call to Box::pick/],
    "a struct method, a class where every overload takes a scalar": [[PAIR, PARTS_LATER], `Box box; Pair pair; ${result("box.pick(5, pair)")}`, /no overload of 'Box::pick' takes these arguments/],
    "a sibling call, two conversions": [["struct Box { uint64 kept; uint64 pick(uint64 a, uint8 b) const { return 1; } uint64 pick(uint64 a, uint64 b) const { return 2; } uint64 ask(uint16 middle) const { return pick(5, middle); } };"], `Box box; uint16 middle = 1; ${result("box.ask(middle)")}`, /ambiguous call to Box::pick/],
    "a sibling call, a class where every overload takes a scalar": [[PAIR, "struct Box { uint64 kept; uint64 pick(uint64 a, uint8 b) const { return 1; } uint64 pick(uint64 a, uint64 b) const { return 2; } uint64 ask(const Pair& pair) const { return pick(5, pair); } };"], `Box box; Pair pair; ${result("box.ask(pair)")}`, /no overload of 'Box::pick' takes these arguments/],
    "a sibling call with an argument missing": [["struct Box { uint64 kept; uint64 pick(uint64 a, uint64 b) const { return a + b; } uint64 ask() const { return pick(1); } };"], `Box box; ${result("box.ask()")}`, /'pick' expects 2 argument\(s\) but got 1/],
    "a sibling call with an argument missing, in a class template": [["template <typename T> struct Holder { T kept; uint64 pick(uint64 a, uint64 b) const { return a + b; } uint64 ask() const { return pick(1); } };"], `Holder<uint64> box; ${result("box.ask()")}`, /'pick' expects 2 argument\(s\) but got 1/],
    "a call that returns a value, assigned to": [["static uint64 pick(uint64 a) { return a; }"], `pick(1) = 5; ${result("7")}`, /assignment target is not a modifiable lvalue/],
    "a method that returns a value, assigned to": [["struct Box { uint64 kept; uint64 get() const { return kept; } };"], `Box box; box.get() = 5; ${result("7")}`, /unsupported assignment target/],
    "a call that returns a value, incremented": [["static uint64 pick(uint64 a) { return a; }"], `pick(1)++; ${result("7")}`, /operand of '\+\+' is not a modifiable lvalue/],
};

const CHOICE = (name: string) => new RegExp(`unsupported choice between the overloads of '${name}' — the TypeScript compiler does not implement this yet; build this contract with clang`);
const WHICH = "struct Box { uint64 kept; uint64 which() { return 1; } uint64 which() const { return 2; } };";

// valid C++ this compiler does not rank: it says so and names clang, and the clang build has to go through with the value pinned here.
const CLANG_ONLY: Record<string, [members: string[], body: string, message: RegExp, expected: bigint, fileScope?: string[]]> = {
    "a pair for a const object, an accessor written through": [["struct Box { uint64 kept; uint64& at() { return kept; } const uint64& at() const { return kept; } };"], `Box box; box.kept = 1; box.at() = 5; ${result("box.at()")}`, CHOICE("Box::at"), 5n],
    "a pair for a const object, called on an object": [[WHICH], `Box box; ${result("box.which()")}`, CHOICE("Box::which"), 1n],
    "a pair for a const object, called through a const reference": [[WHICH, "static uint64 viaConst(const Box& box) { return box.which(); }"], `Box box; ${result("viaConst(box)")}`, CHOICE("Box::which"), 2n],
    "a pair for a const object, called from a const method": [["struct Box { uint64 kept; uint64 which() { return 1; } uint64 which() const { return 2; } uint64 ask() const { return which(); } };"], `Box box; ${result("box.ask()")}`, CHOICE("Box::which"), 2n],
    "a pair for a const object, called from a method": [["struct Box { uint64 kept; uint64 which() { return 1; } uint64 which() const { return 2; } uint64 ask() { return which(); } };"], `Box box; ${result("box.ask()")}`, CHOICE("Box::which"), 1n],
    "a pair for a const object, with a parameter": [["struct Box { uint64 kept; uint64 which(uint64 a) { return a; } uint64 which(uint64 a) const { return a * 10; } };", "static uint64 viaConst(const Box& box) { return box.which(3); }"], `Box box; ${result("box.which(3) + viaConst(box) * 100")}`, CHOICE("Box::which"), 3003n],
    "a pair for a const object, the const one first": [["struct Box { uint64 kept; uint64 which() const { return 2; } uint64 which() { return 1; } };", "static uint64 viaConst(const Box& box) { return box.which(); }"], `Box box; ${result("box.which() + viaConst(box) * 10")}`, CHOICE("Box::which"), 21n],
    "a pair for a const object, on a member": [[WHICH, "struct Wrap { Box box; };"], `Wrap wrap; ${result("wrap.box.which()")}`, CHOICE("Box::which"), 1n],
    "a pair for a const object, in a file-scope struct": [[], `OverEdgeBox box; ${result("box.which()")}`, CHOICE("OverEdgeBox::which"), 1n, ["struct OverEdgeBox { uint64 kept; uint64 which() { return 1; } uint64 which() const { return 2; } };"]],
    "an argument with no type to name, beside a template": [["static uint64 probe(uint64 a) { return 1; }", "template <typename T> static uint64 probe(T a) { return 2; }"], result("probe(nullptr)"), CHOICE("probe"), 2n],
    // a scalar is ranked as reaching any class through a constructor, which is not looked up, so the overload that cannot take the call still ties.
    "an exact and a class argument against two promotions": [["static uint64 pick(uint8 a, const id& b) { return 2; }", "static uint64 pick(sint32 a, sint32 b) { return 1; }"], `uint8 small = 1; ${result("pick(small, small)")}`, CHOICE("pick"), 1n],
    "a function and a template that also fixes a type": [["static uint64 probe(uint64 a, uint64 b) { return 1; }", "template <typename T> static uint64 probe(T a, uint8 b) { return 2; }"], `uint8 small = 5; ${result("probe(small, small)")}`, CHOICE("probe"), 2n],
};

const errorsOf = async (source: string) => (await compile(source)).diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.ERROR).map((diagnostic) => diagnostic.message).join("\n");

describe.skipIf(!HAS_CORE)("edge audit — overloaded names", () => {
    beforeAll(async () => {
        await initK12();
    });

    for (const [table, rows] of Object.entries(TABLES)) {
        describe(table, () => {
            for (const [name, [members, body, expected, fileScope]] of Object.entries(rows)) {
                test(name, async () => {
                    expect((await probe(contract(members, body, fileScope))).resultWord).toBe(expected);
                });

                // clang says first whether the pinned value is what C++ gives, then every byte of state has to match.
                toolchainTest(`${name}, as clang builds it`, wasiToolchain(), async () => {
                    const clang = await clangState(NAME, contract(members, body, fileScope), "edge");
                    expect(clang.resultWord).toBe(expected);
                    expect((await probe(contract(members, body, fileScope))).digest).toBe(clang.digest);
                });
            }
        });
    }

    describe("what is refused", () => {
        for (const [name, [members, body, message, fileScope]] of Object.entries(REFUSED)) {
            test(name, async () => {
                expect(await errorsOf(contract(members, body, fileScope))).toMatch(message);
            });
        }
    });

    describe("what only clang builds", () => {
        for (const [name, [members, body, message, expected, fileScope]] of Object.entries(CLANG_ONLY)) {
            test(`${name}, refused here`, async () => {
                expect(await errorsOf(contract(members, body, fileScope))).toMatch(message);
            });

            // the clang build runs the same validator, so a build that goes through shows the validator let the source pass.
            toolchainTest(`${name}, as clang builds it`, wasiToolchain(), async () => {
                expect((await clangState(NAME, contract(members, body, fileScope), "edge")).resultWord).toBe(expected);
            });
        }
    });
});
