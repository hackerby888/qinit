// An overloaded name means the function C++ picks for it; a call this compiler cannot rank is refused, never handed to the first one written.
import { beforeAll, describe, expect, test } from "bun:test";
import { initK12 } from "@qinit/core";
import { DiagnosticSeverity } from "../../src/shared/enums";
import { toolchainTest, wasiToolchain } from "../support/container-toolchains";
import { edgeCompiler, edgeProbe } from "../support/edge-compile";
import { clangBuilds, clangState } from "../support/parity-runner";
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
const WIDE = "struct Wide { uint64 kept; Wide(uint64 a) { kept = a * 2; } };";
const FROM_PAIR = "struct From { uint64 kept; From(const Pair& p) { kept = p.first * 3; } };";
const TAKES_PAIR = "static uint64 take(const Pair& p) { return p.first + 100; }";
const TAKES_ID = "static uint64 take(const id& who) { return who.u64._0 + 100; }";
const BOX_OF_ID = "struct Box { uint64 kept; uint64 take(const id& who) const { return who.u64._0 + 100; } };";
const TURN = "struct Turn { uint64 a; uint64 b; operator Pair() const { return { b, a }; } };";
const BOX_OF_PAIR = "struct Box { uint64 kept; uint64 take(const Pair& p) const { return p.first + 100; } };";
const MINE = "struct Mine { id issuer; uint64 assetName; operator Asset() const { return { issuer, assetName + 1 }; } };";
const LOC = "struct Loc { uint64 pad; Mine currentAsset; };";
const OUT = "struct Out { Array<Asset, 4> assets; uint64 count; };";
const TAKES_WIDE = "static uint64 take(const uint128& w) { return w.high * 1000 + w.low; }";
const TWO_WIDE = "uint128 a(1, 5); uint128 b(0, 3);";
const TWO_WAYS = "struct Two { uint64 kept; Two(const Pair& p) { kept = p.first; } Two(uint64 a) { kept = a * 2; } };";
const TWO_WAYS_BACK = "struct Two { uint64 kept; Two(uint64 a) { kept = a * 2; } Two(const Pair& p) { kept = p.first; } };";
const TAKES_TWO = "static uint64 take(const Two& t) { return t.kept; }";
const ONE_MINE = "Mine mine; mine.issuer = id(5, 0, 0, 0); mine.assetName = 7;";
const HELD = "template <typename T> struct Holder { T kept; };";
const WRAP = "template <typename T> struct Wrap : public Holder<T> { uint64 extra; };";
const PICKS_NUMBER = "static uint64 pick(uint64 a) { return 1; }";
const PICKS_ID = "static uint64 pick(const id& who) { return who.u64._0 + 100; }";
const BOX_OF_EITHER = "struct Box { uint64 kept; uint64 pick(uint64 a) const { return 1; } uint64 pick(const id& who) const { return who.u64._0 + 100; } };";
const TAKES_FROM = "static uint64 take(const From& f) { return f.kept; }";
const BOX_OF_FROM = "struct Box { uint64 kept; uint64 take(const From& f) const { return f.kept; } };";
const BOX_OF_ARRAY = "struct Box { uint64 kept; uint64 take(const Array<uint64, 4>& a) const { return a.get(0) + 100; } };";
const SUM = "struct Sum { uint64 kept; Sum operator+(const Sum& other) const { Sum out; out.kept = kept + other.kept; return out; } };";
const BOX_OF_SUM = "struct Box { uint64 kept; uint64 pick(uint64 a) const { return 1; } uint64 pick(const Sum& s) const { return s.kept + 100; } };";
const TWO_SUMS = "Sum a; a.kept = 5; Sum b; b.kept = 6;";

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

// a value reaches a class parameter as that class, as a base of its own, through one constructor of the class, or through a conversion function of its own.
const CLASS_ARGUMENTS: Rows = {
    "a number for a struct with a constructor from one": [[WIDE, "static uint64 take(const Wide& w) { return w.kept; }"], result("take(5)"), 10n],
    "a local number for a struct with a constructor from one": [[WIDE, "static uint64 take(const Wide& w) { return w.kept; }"], `uint8 small = 5; ${result("take(small)")}`, 10n],
    "an exact and a class argument against two promotions": [["static uint64 pick(uint8 a, const id& b) { return 2; }", "static uint64 pick(sint32 a, sint32 b) { return 1; }"], `uint8 small = 1; ${result("pick(small, small)")}`, 1n],
    "a number for a uint128": [["static uint64 take(const uint128& w) { return w.low + 100; }"], result("take(5)"), 105n],
    "a struct or a number, given a number": [[PAIR, "static uint64 pick(const Pair& a) { return 1; }", "static uint64 pick(uint64 a) { return 2; }"], result("pick(5)"), 2n],
    "a struct with a constructor or one without, given a number": [[PAIR, WIDE, "static uint64 pick(const Pair& a) { return 1; }", "static uint64 pick(const Wide& a) { return 2; }"], result("pick(5)"), 2n],
    "a derived struct for its base": [[PAIR, MORE, TAKES_PAIR], `More more; more.first = 5; more.second = 0; more.third = 0; ${result("take(more)")}`, 105n],
    "a method, a number for a struct with a constructor": [[WIDE, "struct Box { uint64 kept; uint64 take(const Wide& w) const { return w.kept; } };"], `Box box; ${result("box.take(5)")}`, 10n],
    "a method, a struct with a constructor or a wider number": [[WIDE, "struct Box { uint64 kept; uint64 take(const Wide& w) const { return 1; } uint64 take(uint64 a) const { return 2; } };"], `Box box; uint8 small = 5; ${result("box.take(small)")}`, 2n],
    "a braced list for a struct": [[PAIR, "static uint64 take(const Pair& p) { return p.first + p.second * 10; }"], result("take({ 5, 6 })"), 65n],
    "a struct with a constructor from a struct": [[PAIR, FROM_PAIR, TAKES_FROM], `Pair pair; pair.first = 5; pair.second = 0; ${result("take(pair)")}`, 15n],
    "a constructor whose second parameter has a default": [["struct Two { uint64 kept; Two(uint64 a, uint64 b = 4) { kept = a + b; } };", "static uint64 take(const Two& t) { return t.kept; }"], result("take(5)"), 9n],
    "a derived struct for a struct built from its base": [[PAIR, MORE, FROM_PAIR, TAKES_FROM], `More more; more.first = 5; more.second = 0; more.third = 0; ${result("take(more)")}`, 15n],
    "the same struct by value and by reference": [[PAIR, "static uint64 byValue(Pair p) { return p.first + 100; }", "static uint64 byReference(const Pair& p) { return p.first; }"], `Pair pair; pair.first = 5; pair.second = 0; ${result("byValue(pair) + byReference(pair) * 1000")}`, 5105n],
    "an id for an id, a null id constant": [[TAKES_ID], `id who = id(5, 0, 0, 0); ${result("take(who) + take(NULL_ID) * 1000")}`, 100105n],
    "a uint128 expression for a uint128": [["static uint64 take(const uint128& w) { return w.low + 100; }"], `uint128 a(0, 5); uint128 b(0, 6); ${result("take(a + b)")}`, 111n],
    "a method, a struct with a constructor from a struct": [[PAIR, FROM_PAIR, BOX_OF_FROM], `Box box; Pair pair; pair.first = 5; pair.second = 0; ${result("box.take(pair)")}`, 15n],
    "a method, a derived struct for its base": [[PAIR, MORE, BOX_OF_PAIR], `Box box; More more; more.first = 5; more.second = 0; more.third = 0; ${result("box.take(more)")}`, 105n],
    "a method, its own struct built in place": [[PAIR, BOX_OF_PAIR], `Box box; ${result("box.take(Pair{ 5, 6 })")}`, 105n],
    "a method, a struct or a struct built from it": [[PAIR, OTHER, FROM_PAIR, "struct Box { uint64 kept; uint64 pick(const Other& o) const { return 1; } uint64 pick(const From& f) const { return f.kept; } };"], `Box box; Pair pair; pair.first = 5; pair.second = 0; ${result("box.pick(pair)")}`, 15n],
    "a same-type alias for a struct": [[PAIR, "typedef Pair Twin;", BOX_OF_PAIR, "static uint64 take(const Pair& p) { return p.first; }"], `Box box; Twin twin; twin.first = 5; twin.second = 0; ${result("box.take(twin) + take(twin) * 1000")}`, 5105n],
    "an array spelled with a constant": [["static constexpr uint64 CAP = 4;", "struct Box { uint64 kept; uint64 take(const Array<uint64, CAP>& a) const { return a.get(0) + 100; } };", "static uint64 take(const Array<uint64, CAP>& a) { return a.get(0); }"], `Box box; Array<uint64, 4> list; list.setAll(0); list.set(0, 5); ${result("box.take(list) + take(list) * 1000")}`, 5105n],
    "a derived struct for the instance its base is": [["template <typename T> struct Holder { T kept; };", "struct More : public Holder<uint8> { uint64 extra; };", "struct Box { uint64 kept; uint64 take(const Holder<uint8>& h) const { return h.kept + 100; } };"], `Box box; More more; more.kept = 5; ${result("box.take(more)")}`, 105n],
    "a mutable reference to a struct": [[PAIR, "struct Box { uint64 kept; void fill(Pair& p) { p.first = 9; } };"], `Box box; Pair pair; pair.first = 5; pair.second = 0; box.fill(pair); ${result("pair.first")}`, 9n],
    "a method result of its own struct, passed on": [[PAIR, "struct Box { uint64 kept; Pair make() const { Pair p; p.first = 5; p.second = 0; return p; } uint64 take(const Pair& p) const { return p.first + 100; } };"], `Box box; ${result("box.take(box.make())")}`, 105n],
    "a helper, the null id": [[TAKES_ID], result("take(NULL_ID)"), 100n],
    "a helper, id::zero()": [[TAKES_ID], result("take(id::zero())"), 100n],
    "a helper, an id built in place": [[TAKES_ID], result("take(id(5, 0, 0, 0))"), 105n],
    "a helper, SELF": [[TAKES_ID], result("take(SELF) > 0 ? 1 : 0"), 1n],
    "a helper, the invocator": [[TAKES_ID], result("take(qpi.invocator()) > 0 ? 1 : 0"), 1n],
    "a method, the null id": [[BOX_OF_ID], `Box box; ${result("box.take(NULL_ID)")}`, 100n],
    "a method, id::zero()": [[BOX_OF_ID], `Box box; ${result("box.take(id::zero())")}`, 100n],
    "a method, an id built in place": [[BOX_OF_ID], `Box box; ${result("box.take(id(5, 0, 0, 0))")}`, 105n],
    "a method, the invocator": [[BOX_OF_ID], `Box box; ${result("box.take(qpi.invocator()) > 0 ? 1 : 0")}`, 1n],
    "a local id from the null id, passed on": [[TAKES_ID], `id who = NULL_ID; ${result("take(who)")}`, 100n],
    "an id by value": [["static uint64 take(id who) { return who.u64._0 + 100; }"], result("take(NULL_ID) + take(id(5, 0, 0, 0)) * 1000"), 105100n],
    "a container key, the null id": [[], `HashMap<id, uint64, 16> byId; byId.reset(); byId.set(NULL_ID, 7); uint64 out = 0; byId.get(NULL_ID, out); ${result("out")}`, 7n],
    "an id compared with the null id in a helper": [["static uint64 same(const id& a, const id& b) { return a == b ? 1 : 0; }"], `id who = id(5, 0, 0, 0); ${result("same(who, NULL_ID) + same(NULL_ID, NULL_ID) * 10")}`, 10n],
    "a struct with an id field built from the null id": [["struct Named { id who; uint64 count; };", "static uint64 take(const Named& n) { return n.who.u64._0 + n.count; }"], result("take({ NULL_ID, 5 })"), 5n],
    "a method, a struct that converts by its own function": [[PAIR, TURN, BOX_OF_PAIR], `Box box; Turn turn; turn.a = 5; turn.b = 7; ${result("box.take(turn)")}`, 107n],
    "a helper, a struct that converts by its own function": [[PAIR, TURN, TAKES_PAIR], `Turn turn; turn.a = 5; turn.b = 7; ${result("take(turn)")}`, 107n],
    "a container, a struct that converts by its own function": [[PAIR, TURN], `Array<Pair, 4> list; Turn turn; turn.a = 5; turn.b = 7; list.set(1, turn); ${result("list.get(1).first * 10 + list.get(1).second")}`, 75n],
    "overloads, one reached by a conversion function": [[PAIR, "struct Third { uint64 first; };", TURN, "struct Box { uint64 kept; uint64 pick(const Third& o) const { return 1; } uint64 pick(const Pair& p) const { return p.first + 100; } };"], `Box box; Turn turn; turn.a = 5; turn.b = 7; ${result("box.pick(turn)")}`, 107n],
    "a by-value parameter, a conversion function": [[PAIR, TURN, "struct Box { uint64 kept; uint64 take(Pair p) const { return p.first + 100; } };"], `Box box; Turn turn; turn.a = 5; turn.b = 7; ${result("box.take(turn)")}`, 107n],
    "its own struct after a conversion function is declared": [[PAIR, TURN, "struct Box { uint64 kept; uint64 same(const Turn& t) const { return t.a + 100; } };"], `Box box; Turn turn; turn.a = 5; turn.b = 7; ${result("box.same(turn)")}`, 105n],
    "a sibling method, a conversion function": [[PAIR, TURN, "struct Box { uint64 kept; uint64 take(const Pair& p) const { return p.first + 100; } uint64 outer(const Turn& t) const { return take(t); } };"], `Box box; Turn turn; turn.a = 5; turn.b = 7; ${result("box.outer(turn)")}`, 107n],
    "a field given to a field's array, through a conversion function": [[MINE, OUT, LOC], `Out out; out.count = 1; Loc loc; loc.currentAsset.issuer = id(5, 0, 0, 0); loc.currentAsset.assetName = 7; out.assets.set(out.count, loc.currentAsset); ${result("out.assets.get(1).assetName * 10 + out.assets.get(1).issuer.u64._0")}`, 85n],
    "a hash map value through a conversion function": [[MINE, LOC], `HashMap<uint64, Asset, 16> held; held.reset(); Loc loc; loc.currentAsset.issuer = id(5, 0, 0, 0); loc.currentAsset.assetName = 7; held.set(3, loc.currentAsset); Asset got; held.get(3, got); ${result("got.assetName * 10 + got.issuer.u64._0")}`, 85n],
    "a collection element through a conversion function": [[MINE, LOC], `Collection<Asset, 16> held; held.reset(); Loc loc; loc.currentAsset.issuer = id(5, 0, 0, 0); loc.currentAsset.assetName = 7; held.add(id(1, 0, 0, 0), loc.currentAsset, 0); ${result("held.element(0).assetName * 10 + held.element(0).issuer.u64._0")}`, 85n],
    "two nested structs of one name, each for its own array": [["struct A { struct Order { uint64 first; }; Array<Order, 2> list; Order one; };", "struct B { struct Order { uint64 first; uint64 second; }; Array<Order, 2> list; Order one; };"], `A a; B b; a.one.first = 5; b.one.first = 6; b.one.second = 7; a.list.set(0, a.one); b.list.set(0, b.one); ${result("a.list.get(0).first * 100 + b.list.get(0).first * 10 + b.list.get(0).second")}`, 567n],
    "a library struct by its namespace name": [["struct Box { uint64 kept; uint64 take(const QPI::Asset& a) const { return a.assetName + 100; } };"], `Box box; Asset asset; asset.issuer = id(5, 0, 0, 0); asset.assetName = 7; ${result("box.take(asset)")}`, 107n],
    "a helper, an operator result beside a number overload": [[SUM, "static uint64 pick(uint64 a) { return 1; }", "static uint64 pick(const Sum& s) { return s.kept + 100; }"], `${TWO_SUMS} ${result("pick(a + b)")}`, 111n],
    "a method, an operator result beside a number overload": [[SUM, BOX_OF_SUM], `Box box; ${TWO_SUMS} ${result("box.pick(a + b)")}`, 111n],
    "a method, an operator result in brackets": [[SUM, BOX_OF_SUM], `Box box; ${TWO_SUMS} ${result("box.pick((a + b))")}`, 111n],
    "a method, one of two objects": [[SUM, BOX_OF_SUM], `Box box; uint64 flag = 1; ${TWO_SUMS} ${result("box.pick(flag ? a : b)")}`, 105n],
    "a helper, one overload, an operator result": [[SUM, "static uint64 pick(const Sum& s) { return s.kept + 100; }"], `${TWO_SUMS} ${result("pick(a + b)")}`, 111n],
    "a method, a number sum beside a class overload": [[SUM, BOX_OF_SUM], `Box box; uint64 one = 5; uint64 two = 6; ${result("box.pick(one + two)")}`, 1n],
    "a sibling, an operator result": [[SUM, "struct Box { uint64 kept; uint64 pick(uint64 a) const { return 1; } uint64 pick(const Sum& s) const { return s.kept + 100; } uint64 ask(const Sum& a, const Sum& b) const { return pick(a + b); } };"], `Box box; ${TWO_SUMS} ${result("box.ask(a, b)")}`, 111n],
    "an operator result compared by an operator": [["struct Sum { uint64 kept; Sum operator+(const Sum& other) const { Sum out; out.kept = kept + other.kept; return out; } bool operator==(const Sum& other) const { return kept == other.kept; } };"], `${TWO_SUMS} Sum total; total.kept = 11; ${result("(total == (a + b)) ? 1 : 0")}`, 1n],
    "an array through an alias of its element": [["typedef uint64 Wide;", BOX_OF_ARRAY], `Box box; Array<Wide, 4> list; list.setAll(5); ${result("box.take(list)")}`, 105n],
    "an id for an m256i": [["struct Box { uint64 kept; uint64 take(const m256i& m) const { return m.u64._0 + 100; } };"], `Box box; id who = id(5, 0, 0, 0); ${result("box.take(who)")}`, 105n],
    "a uint128 product": [[TAKES_WIDE], `${TWO_WIDE} ${result("take(a * b)")}`, 3015n],
    "a uint128 difference": [[TAKES_WIDE], `${TWO_WIDE} ${result("take(a - b)")}`, 1002n],
    "one of two uint128": [[TAKES_WIDE], `${TWO_WIDE} uint64 flag = 1; ${result("take(flag ? a : b)")}`, 1005n],
    "a uint128 times a number": [[TAKES_WIDE], `${TWO_WIDE} ${result("take(a * 3)")}`, 3015n],
    "a method, a uint128 product": [["struct Box { uint64 kept; uint64 take(const uint128& w) const { return w.high * 1000 + w.low; } };"], `Box box; ${TWO_WIDE} ${result("box.take(a * b)")}`, 3015n],
    "two constructors, a number given": [[PAIR, TWO_WAYS, TAKES_TWO], result("take(5)"), 10n],
    "two constructors, a struct given": [[PAIR, TWO_WAYS, TAKES_TWO], `Pair pair; pair.first = 5; pair.second = 0; ${result("take(pair)")}`, 5n],
    "two constructors the other way, a number given": [[PAIR, TWO_WAYS_BACK, TAKES_TWO], result("take(5)"), 10n],
    "two constructors the other way, a struct given": [[PAIR, TWO_WAYS_BACK, TAKES_TWO], `Pair pair; pair.first = 5; pair.second = 0; ${result("take(pair)")}`, 5n],
    "a method, two constructors, a number and a struct": [[PAIR, TWO_WAYS, "struct Box { uint64 kept; uint64 take(const Two& t) const { return t.kept; } };"], `Box box; Pair pair; pair.first = 5; pair.second = 0; ${result("box.take(5) * 100 + box.take(pair)")}`, 1005n],
    "a conversion function, the parameter named through its namespace": [[MINE, "struct Box { uint64 kept; uint64 take(const QPI::Asset& a) const { return a.assetName + 100; } };"], `Box box; ${ONE_MINE} ${result("box.take(mine)")}`, 108n],
    "a conversion function named through its namespace": [["struct Mine { id issuer; uint64 assetName; operator QPI::Asset() const { return { issuer, assetName + 1 }; } };", "struct Box { uint64 kept; uint64 take(const Asset& a) const { return a.assetName + 100; } };"], `Box box; ${ONE_MINE} ${result("box.take(mine)")}`, 108n],
    "a class template derived through its parameter, for its base": [[HELD, WRAP, "struct Box { uint64 kept; uint64 take(const Holder<uint8>& h) const { return h.kept + 100; } };"], `Box box; Wrap<uint8> wrap; wrap.kept = 5; ${result("box.take(wrap)")}`, 105n],
    "an instance body, the argument named through its namespace": [[], `OverEdgeHolder<Asset> held; OverEdgeHolder<uint8> plain; ${result("held.pick() * 10 + plain.pick()")}`, 91n, ["template <typename T> struct OverEdgeHolder { T kept; uint64 pick() const; };", "template <typename T> uint64 OverEdgeHolder<T>::pick() const { return 1; }", "template <> uint64 OverEdgeHolder<QPI::Asset>::pick() const { return 9; }"]],
    "helpers on a number and an id, the null id": [[PICKS_NUMBER, PICKS_ID], result("pick(NULL_ID)"), 100n],
    "helpers on a number and an id, id::zero()": [[PICKS_NUMBER, PICKS_ID], result("pick(id::zero())"), 100n],
    "methods on a number and an id, the null id": [[BOX_OF_EITHER], `Box box; ${result("box.pick(NULL_ID)")}`, 100n],
    "methods on a number and an id, an id built in place": [[BOX_OF_EITHER], `Box box; ${result("box.pick(id(5, 0, 0, 0))")}`, 105n],
    "methods on a number and an id, the invocator": [[BOX_OF_EITHER], `Box box; ${result("box.pick(qpi.invocator()) > 100 ? 2 : 1")}`, 2n],
    "a uint128 quotient": [[TAKES_WIDE], `uint128 a(6, 9); uint128 b(0, 3); ${result("take(a / b)")}`, 2003n],
    "a uint128 shifted left": [[TAKES_WIDE], `uint128 a(6, 9); ${result("take(a << 1)")}`, 12018n],
    "a uint128 sum under a cast": [[TAKES_WIDE], `uint128 a(6, 9); uint128 b(0, 3); ${result("take((uint128)(a + b))")}`, 6012n],
};

const COLOR = "enum Color : uint8 { RED, GREEN };";
const SHADE = "enum Shade : uint8 { DARK, LIGHT };";
const MODE = "enum class Mode : uint8 { A, B };";
const PLAIN = "enum Plain { P0, P1 };";
const KIND_FIELDS = "struct Held { Color color; bool flag; bit one; };";
const KIND_RESULTS = "struct Box { uint64 kept; Color color() const { return GREEN; } bool yes() const { return true; } };";
const KINDS = "Color c = GREEN; Color d = RED; bool flag = true; bit one = true; uint8 small = 1; uint64 big = 1; Held held; held.color = GREEN; held.flag = true; held.one = true; Box box; Over over;";
const FLAGS = "bool flag = true; bit one = true; uint8 small = 1; uint64 big = 1;";
const THROUGH = "template <typename T> static uint64 through(T a) { return pick(a); }";
const picks = (...types: string[]) => types.map((type, index) => `static uint64 pick(${type} a) { return ${index + 1}; }`);
const over = (...types: string[]) => `struct Over { uint64 kept; ${types.map((type, index) => `uint64 pick(${type} a) const { return ${index + 1}; }`).join(" ")} };`;
const ENUM_PATHS = [COLOR, KIND_FIELDS, "static Color make() { return GREEN; }", KIND_RESULTS, over("Color", "uint8"), ...picks("Color", "uint8"), "static uint64 take(Color a) { return a == GREEN ? 7 : 3; }"];
const BOOL_PATHS = [COLOR, KIND_FIELDS, "static bool yes() { return true; }", KIND_RESULTS, over("bool", "uint8"), ...picks("bool", "uint8"), "static uint64 take(bool a) { return a ? 7 : 3; }"];
// one shape of argument down three call paths: two helpers, one helper, two methods. Each digit is one path.
const everyPath = (members: string[], shape: string, expected = 171n): Rows[string] => [members, `${KINDS} ${result(`pick(${shape}) * 100 + take(${shape}) * 10 + over.pick(${shape})`)}`, expected];

// bool, bit and an enum are types of their own to an overload, whatever shape of expression gives them.
const SCALAR_KINDS: Rows = {
    "an enum, a local": everyPath(ENUM_PATHS, "c"),
    "an enum, an enumerator": everyPath(ENUM_PATHS, "GREEN"),
    "an enum, an enumerator named through its enum": everyPath(ENUM_PATHS, "Color::GREEN"),
    "an enum, a c cast": everyPath(ENUM_PATHS, "(Color)1"),
    "an enum, a static cast": everyPath(ENUM_PATHS, "static_cast<Color>(1)"),
    "an enum, a struct field": everyPath(ENUM_PATHS, "held.color"),
    "an enum, one of two enumerators": everyPath(ENUM_PATHS, "flag ? GREEN : RED"),
    "an enum, one of two locals": everyPath(ENUM_PATHS, "flag ? c : d"),
    "an enum, a helper result": everyPath(ENUM_PATHS, "make()"),
    "an enum, a method result": everyPath(ENUM_PATHS, "box.color()"),
    "an enum, an assignment": everyPath(ENUM_PATHS, "(d = GREEN)"),
    "an enum, in brackets": everyPath(ENUM_PATHS, "(c)"),
    "a bool, a local": everyPath(BOOL_PATHS, "flag"),
    "a bool, true": everyPath(BOOL_PATHS, "true"),
    "a bool, a comparison": everyPath(BOOL_PATHS, "big == 1"),
    "a bool, a negation": everyPath(BOOL_PATHS, "!flag", 131n),
    "a bool, a logical and": everyPath(BOOL_PATHS, "flag && big > 0"),
    "a bool, a c cast": everyPath(BOOL_PATHS, "(bool)big"),
    "a bool, a static cast": everyPath(BOOL_PATHS, "static_cast<bool>(big)"),
    "a bool, a struct field": everyPath(BOOL_PATHS, "held.flag"),
    "a bool, a helper result": everyPath(BOOL_PATHS, "yes()"),
    "a bool, a method result": everyPath(BOOL_PATHS, "box.yes()"),
    "a bool, a library function's result": everyPath(BOOL_PATHS, "isZero(SELF)", 131n),
    "a bool, two ids compared": everyPath(BOOL_PATHS, "SELF == SELF"),
    "a bool, an assignment": everyPath(BOOL_PATHS, "(flag = true)"),
    "a bit for a bool, a local": everyPath(BOOL_PATHS, "one"),
    "a bit for a bool, a struct field": everyPath(BOOL_PATHS, "held.one"),
    "bool beside uint8, each given": [picks("bool", "uint8"), `${FLAGS} ${result("pick(flag) + pick(small) * 10")}`, 21n],
    "bool beside sint32, a narrow number and a bool given": [picks("bool", "sint32"), `${FLAGS} ${result("pick(small) + pick(flag) * 10")}`, 12n],
    "bool for sint32 or uint64": [picks("sint32", "uint64"), `${FLAGS} ${result("pick(flag)")}`, 1n],
    "bool for uint8 or sint32": [picks("uint8", "sint32"), `${FLAGS} ${result("pick(flag)")}`, 2n],
    "bool for a wide number alone": [picks("uint64"), `${FLAGS} ${result("pick(flag) + 100")}`, 101n],
    "true beside sint32": [picks("bool", "sint32"), result("pick(true)"), 1n],
    "a number literal beside bool": [picks("bool", "sint32"), result("pick(1)"), 2n],
    "a typedef of bool": [["typedef bool Flag;", ...picks("bool", "uint8")], `Flag f = true; uint8 small = 1; ${result("pick(f) * 10 + pick(small)")}`, 12n],
    "an auto local from a comparison": [picks("bool", "uint8"), `${FLAGS} auto f = big == 1; ${result("pick(f)")}`, 1n],
    "a template deduces a bool, then picks": [[...picks("bool", "uint8"), THROUGH], `${FLAGS} ${result("through(flag) * 10 + through(big == 1)")}`, 11n],
    "a sibling picks by a bool": [["struct Box { uint64 kept; uint64 pick(bool a) const { return 1; } uint64 pick(uint8 a) const { return 2; } uint64 run() const { bool f = true; uint8 small = 1; return pick(f) * 100 + pick(small == 1) * 10 + pick(small); } };"], `Box box; ${result("box.run()")}`, 112n],
    "a struct built from a bool, given a number": [["struct Wrap { uint64 kept; Wrap(bool b) { kept = 9; } };", "static uint64 pick(const Wrap& w) { return w.kept; }"], `${FLAGS} ${result("pick(small)")}`, 9n],
    "bit beside uint8, a bool given": [picks("bit", "uint8"), `${FLAGS} ${result("pick(flag)")}`, 2n],
    "bit beside sint32, true given": [picks("bit", "sint32"), result("pick(true)"), 2n],
    "bit beside uint8, a bit given": [picks("bit", "uint8"), `${FLAGS} ${result("pick(one)")}`, 1n],
    "sint32 beside uint64, a bit given": [picks("sint32", "uint64"), `${FLAGS} ${result("pick(one)")}`, 1n],
    "bit beside bool, each given": [picks("bit", "bool"), `${FLAGS} ${result("pick(flag) * 10 + pick(one)")}`, 21n],
    "bit beside uint8, a comparison given": [picks("bit", "uint8"), `${FLAGS} ${result("pick(big == 1)")}`, 2n],
    "bit beside uint64, a narrow number given": [picks("bit", "uint64"), `${FLAGS} ${result("pick(small)")}`, 2n],
    "one helper on a bit, each kind given": [["static uint64 take(bit a) { return a ? 7 : 3; }"], `${FLAGS} ${result("take(flag) * 100 + take(small) * 10 + take(big == 2)")}`, 773n],
    "a BitArray element for bool or uint8": [picks("bool", "uint8"), `BitArray<8> bits; bits.setAll(0); bits.set(1, true); ${result("pick(bits.get(1)) * 10 + (bits.get(1) ? 1 : 0)")}`, 11n],
    "methods, bit beside uint8, each given": [[over("bit", "uint8")], `Over over; ${FLAGS} ${result("over.pick(flag) * 100 + over.pick(one) * 10 + over.pick(small)")}`, 212n],
    "a method on a bit alone, a number and a bool given": [[over("bit")], `Over over; ${FLAGS} ${result("over.pick(small) * 10 + over.pick(flag)")}`, 11n],
    "a template deduces a bit, then picks": [[...picks("bit", "bool"), THROUGH], `${FLAGS} ${result("through(one) * 10 + through(flag)")}`, 12n],
    "one of two bits": [picks("bit", "bool"), `${FLAGS} ${result("pick(flag ? one : one)")}`, 1n],
    "a bit negated": [picks("bit", "bool"), `${FLAGS} ${result("pick(!one)")}`, 2n],
    "an enum beside its integer, each given": [[COLOR, ...picks("Color", "uint8")], `Color c = GREEN; uint8 small = 1; ${result("pick(c) + pick(small) * 10")}`, 21n],
    "an enum for a number alone": [[COLOR, ...picks("uint64")], `Color c = GREEN; ${result("pick(c)")}`, 1n],
    "an enum for its integer or a wider number": [[COLOR, ...picks("uint8", "uint64")], `Color c = GREEN; ${result("pick(c)")}`, 1n],
    "an enum for sint32 or uint64": [[COLOR, ...picks("sint32", "uint64")], `Color c = GREEN; ${result("pick(c)")}`, 1n],
    "an enum for its integer or the int past it": [[COLOR, ...picks("sint32", "uint8")], `Color c = GREEN; ${result("pick(c)")}`, 2n],
    "an enum for the int past it or a wide number": [[COLOR, ...picks("uint64", "sint32")], `Color c = GREEN; ${result("pick(c)")}`, 2n],
    "two enums, one of them given": [[COLOR, SHADE, ...picks("Color", "Shade")], `Shade s = LIGHT; ${result("pick(s)")}`, 2n],
    "an enum beside bool": [[COLOR, ...picks("bool", "Color")], `Color c = GREEN; ${result("pick(c)")}`, 2n],
    "two enums compared, beside the enum": [[COLOR, ...picks("bool", "Color")], `Color c = GREEN; ${result("pick(c == GREEN)")}`, 1n],
    "an enum or'ed with a number is a number": [[COLOR, ...picks("Color", "sint32")], `Color c = GREEN; ${result("pick(c | 1)")}`, 2n],
    "an unnamed enum's constant is an int": [["enum { LIMIT = 5 };", ...picks("uint8", "sint32", "uint64")], result("pick(LIMIT)"), 2n],
    "an enum of no fixed type beside sint32": [[PLAIN, ...picks("Plain", "sint32")], result("pick(P1)"), 1n],
    "an enum of no fixed type for sint32 or uint64": [[PLAIN, ...picks("sint32", "uint64")], result("pick(P1)"), 1n],
    "a scoped enum for its own parameter": [[MODE, "static uint64 pick(Mode a) { return a == Mode::B ? 7 : 3; }"], result("pick(Mode::B)"), 7n],
    "a scoped enum beside a number, a number given": [[MODE, ...picks("Mode", "uint64")], `uint8 small = 1; ${result("pick(small)")}`, 2n],
    "a scoped enum beside a number, the enum given": [[MODE, ...picks("Mode", "uint64")], result("pick(Mode::B)"), 1n],
    "a scoped enumerator beside uint8": [[MODE, ...picks("Mode", "uint8")], result("pick(Mode::B)"), 1n],
    "a scoped cast beside uint8": [[MODE, ...picks("Mode", "uint8")], result("pick((Mode)1)"), 1n],
    "a scoped enum under a cast for a number": [[MODE, ...picks("uint64")], result("pick((uint64)Mode::B) + 100"), 101n],
    "a struct built from a scoped enum, beside a number": [[MODE, "struct Wrap { uint64 kept; Wrap(Mode m) { kept = 9; } };", "static uint64 pick(const Wrap& w) { return w.kept; }", "static uint64 pick(uint64 a) { return 2; }"], result("pick(Mode::B)"), 9n],
    "an auto local from an enumerator": [[COLOR, ...picks("Color", "uint8")], `auto e = GREEN; ${result("pick(e)")}`, 1n],
    "an auto local from a helper that gives an enum": [[COLOR, "static Color make() { return GREEN; }", ...picks("Color", "uint8")], `auto e = make(); ${result("pick(e)")}`, 1n],
    "a template deduces an enum, then picks": [[COLOR, ...picks("Color", "uint8"), THROUGH], `Color c = GREEN; ${result("through(c) * 10 + through(GREEN)")}`, 11n],
    "a method template's parameter takes an enum": [[COLOR, "struct Box { uint64 kept; template <typename T> uint64 size(T a) const { return sizeof(T); } };"], `Box box; Color c = GREEN; ${result("box.size(c) * 10 + box.size(GREEN)")}`, 11n],
    "a sibling picks by an enum": [[COLOR, "struct Box { uint64 kept; uint64 pick(Color a) const { return 1; } uint64 pick(uint8 a) const { return 2; } uint64 run() const { Color c = GREEN; uint8 small = 1; return pick(c) * 100 + pick(GREEN) * 10 + pick(small); } };"], `Box box; ${result("box.run()")}`, 112n],
    "a typedef of an enum": [[COLOR, "typedef Color Hue;", ...picks("Color", "uint8")], `Hue h = GREEN; ${result("pick(h)")}`, 1n],
    "a file-scope enum and helpers": [[], `Tone t = HIGH; ${result("choose(t) * 10 + choose(HIGH)")}`, 11n, ["enum Tone : uint8 { LOW, HIGH };", "static uint64 choose(Tone a) { return 1; }", "static uint64 choose(uint8 a) { return 2; }"]],
    "an enum in a namespace, named through it": [["static uint64 pick(Far::Reach a) { return 1; }", "static uint64 pick(uint8 a) { return 2; }"], result("pick(Far::NEAR) * 10 + pick((uint8)1)"), 12n, ["namespace Far { enum Reach : uint8 { NEAR, AWAY }; }"]],
    "a library enum, its enumerator and a local": [picks("InterContractCallError", "uint8"), `InterContractCallError e = NoCallError; ${result("pick(CallErrorInsufficientFees) * 100 + pick(e) * 10 + pick((uint8)1)")}`, 112n],
    "an int-wide enum shifted, negated or plussed is an int": [[PLAIN, ...picks("Plain", "sint32")], `Plain p = P1; ${result("pick(p << 1) * 100 + pick(-p) * 10 + pick(+p)")}`, 222n],
    "a template gives back the bool it took": [[...picks("bool", "uint8"), "template <typename T> static T same(T a) { return a; }"], `${FLAGS} ${result("pick(same(flag)) * 10 + pick(same(small))")}`, 12n],
    "a method template gives back the bool it took": [[...picks("bool", "uint8"), "struct Box { uint64 kept; template <typename T> T same(T a) const { return a; } };"], `Box box; ${FLAGS} ${result("pick(box.same(flag)) * 10 + pick(box.same(small))")}`, 12n],
    "a template gives back the enum it took": [[COLOR, ...picks("Color", "uint8"), "template <typename T> static T same(T a) { return a; }"], `Color c = GREEN; ${result("pick(same(c)) * 10 + pick(same(GREEN))")}`, 11n],
    "a namespace's function on its own enum": [[], result("Far::reach(Far::NEAR) * 10 + Far::reach((uint8)1)"), 12n, ["namespace Far { enum Reach : uint8 { NEAR, AWAY }; static uint64 reach(Reach a) { return 1; } static uint64 reach(uint8 a) { return 2; } }"]],
    "a constant named like an enumerator hides it": [["static constexpr uint64 HIGH = 5;", ...picks("Tone", "uint64")], result("pick(HIGH)"), 2n, ["enum Tone : uint8 { LOW, HIGH };"]],
    "a parameter of an alias of an enum": [[COLOR, "typedef Color Hue;", ...picks("Hue", "uint8")], `Color c = GREEN; uint8 small = 1; ${result("pick(c) * 100 + pick(GREEN) * 10 + pick(small)")}`, 112n],
    "an alias of a scoped enum beside a number": [[MODE, "typedef Mode Way;", ...picks("Mode", "uint64")], `Way w = Mode::B; ${result("pick(w)")}`, 1n],
    "two enums of one name in two namespaces, each its own width": [picks("uint8", "uint64"), result("pick(Wide::LONG) * 10 + pick(Far::AWAY)"), 21n, ["namespace Far { enum Reach : uint8 { NEAR, AWAY }; }", "namespace Wide { enum Reach : uint64 { SHORT, LONG }; }"]],
    "the same two namespaces, written the other way round": [picks("uint8", "uint64"), result("pick(Wide::LONG) * 10 + pick(Far::AWAY)"), 21n, ["namespace Wide { enum Reach : uint64 { SHORT, LONG }; }", "namespace Far { enum Reach : uint8 { NEAR, AWAY }; }"]],
    "an unnamed enum's constant over a namespace's enumerator": [["enum { NEAR = 5 };", ...picks("uint8", "sint32", "uint64")], result("pick(Far::NEAR) * 10 + pick(NEAR)"), 12n, ["namespace Far { enum Reach : uint8 { NEAR, AWAY }; }"]],
};

const KIT = "struct Kit { uint64 kept; static uint64 make(uint8 a) { return 1; } static uint64 make(uint64 a) { return 2; } };";

// `Owner::method(...)` is ranked like any call: every static method of the name, by every argument.
const STATIC_METHODS: Rows = {
    "by the argument's type": [[KIT], `${SMALL_AND_BIG} ${result("Kit::make(small) * 10 + Kit::make(big)")}`, 12n],
    "by a later argument's type": [["struct Kit { uint64 kept; static uint64 make(uint64 n, uint8 a) { return 1; } static uint64 make(uint64 n, uint64 a) { return 2; } };"], `${SMALL_AND_BIG} ${result("Kit::make(big, small) * 10 + Kit::make(big, big)")}`, 12n],
    "called by a sibling": [["struct Kit { uint64 kept; static uint64 make(uint8 a) { return 1; } static uint64 make(uint64 a) { return 2; } uint64 run() const { uint8 small = 1; uint64 big = 1; return make(small) * 10 + make(big); } };"], `Kit kit; ${result("kit.run()")}`, 12n],
    "on a struct or a number": [[PAIR, "struct Kit { uint64 kept; static uint64 make(const Pair& p) { return 1; } static uint64 make(uint64 a) { return 2; } };"], `Pair pair; pair.first = 5; pair.second = 0; ${result("Kit::make(pair) * 10 + Kit::make(7)")}`, 12n],
    "the sign of the result, by the argument": [["struct Kit { uint64 kept; static sint8 make(uint8 a) { return -1; } static uint64 make(uint64 a) { return 1; } };"], `${SMALL_AND_BIG} ${result("(Kit::make(small) < 0 ? 7 : 3) * 10 + (Kit::make(big) < 0 ? 7 : 3)")}`, 73n],
    "the width of the result, by the argument": [["struct Kit { uint64 kept; static uint8 make(uint8 a) { return 10; } static uint64 make(uint64 a) { return 1; } };"], `${SMALL_AND_BIG} ${result("(Kit::make(small) + 250 > 255 ? 1 : 0) * 10 + (uint64)(sizeof(Kit::make(small)))")}`, 11n],
    "beside a method of the same name": [["struct Kit { uint64 kept; static uint64 make(uint8 a) { return 1; } uint64 make(uint64 a) const { return 2; } };"], `${SMALL_AND_BIG} Kit kit; ${result("Kit::make(small) * 10 + kit.make(big)")}`, 12n],
    "through a template's parameter": [[KIT, "template <typename T> static uint64 via8(uint8 a) { return T::make(a); }", "template <typename T> static uint64 via64(uint64 a) { return T::make(a); }"], `${SMALL_AND_BIG} ${result("via8<Kit>(small) * 10 + via64<Kit>(big)")}`, 12n],
    "through a template that deduces the argument": [[KIT, "template <typename T, typename A> static uint64 via(A a) { return T::make(a); }"], `${SMALL_AND_BIG} ${result("via<Kit, uint8>(small) * 10 + via<Kit, uint64>(big)")}`, 12n],
    "results of two structs": [[PAIR, OTHER, "struct Kit { uint64 kept; static Pair make(uint8 a) { Pair p; p.first = 1; p.second = 0; return p; } static Other make(uint64 a) { Other o; o.first = 2; o.second = 0; return o; } };", "static uint64 take(const Pair& p) { return p.first; }", "static uint64 take(const Other& o) { return o.first + 5; }"], `${SMALL_AND_BIG} ${result("take(Kit::make(small)) * 10 + take(Kit::make(big))")}`, 17n],
    "a default beside a shorter one": [["struct Kit { uint64 kept; static uint64 make(uint64 a, uint64 b = 5) { return b == 5 ? 1 : 2; } static uint64 make(uint8 a) { return 3; } };"], `${SMALL_AND_BIG} ${result("Kit::make(big) * 100 + Kit::make(big, big) * 10 + Kit::make(small)")}`, 123n],
    "on a bool, an enum and a number": [[COLOR, "struct Kit { uint64 kept; static uint64 make(bool a) { return 1; } static uint64 make(Color a) { return 2; } static uint64 make(uint8 a) { return 3; } };"], `bool flag = true; Color c = GREEN; uint8 small = 1; ${result("Kit::make(flag) * 100 + Kit::make(c) * 10 + Kit::make(small)")}`, 123n],
    "of a file-scope struct": [[], `${SMALL_AND_BIG} ${result("OverEdgeKit::make(small) * 10 + OverEdgeKit::make(big)")}`, 12n, ["struct OverEdgeKit { uint64 kept; static uint64 make(uint8 a) { return 1; } static uint64 make(uint64 a) { return 2; } };"]],
    "a result that picks a helper": [["struct Kit { uint64 kept; static uint8 make(uint8 a) { return a; } static uint64 make(uint64 a) { return a; } };", "static uint64 pick(uint8 a) { return 1; }", "static uint64 pick(uint64 a) { return 2; }"], `${SMALL_AND_BIG} ${result("pick(Kit::make(small)) * 10 + pick(Kit::make(big))")}`, 12n],
    "one static method, a narrow argument": [["struct Kit { uint64 kept; static uint64 make(uint64 a) { return a + 2; } };"], `${SMALL_AND_BIG} ${result("Kit::make(small) + Kit::make(big)")}`, 6n],
    "by count": [["struct Kit { uint64 kept; static uint64 make(uint64 a) { return 1; } static uint64 make(uint64 a, uint64 b) { return 2; } };"], `${SMALL_AND_BIG} ${result("Kit::make(small) * 10 + Kit::make(small, big)")}`, 12n],
    "of a nested struct": [["struct Kit { struct Inner { uint64 kept; static uint64 make(uint8 a) { return 1; } static uint64 make(uint64 a) { return 2; } }; uint64 kept; };"], `${SMALL_AND_BIG} ${result("Kit::Inner::make(small) * 10 + Kit::Inner::make(big)")}`, 12n],
    "on a struct of the owner's own": [["struct Kit { struct Part { uint64 kept; }; uint64 kept; static uint64 make(const Part& p) { return 1; } static uint64 make(uint64 a) { return 2; } };"], `Kit::Part part; part.kept = 5; ${result("Kit::make(part) * 10 + Kit::make(7)")}`, 12n],
    "by a literal": [["struct Kit { uint64 kept; static uint64 make(sint32 a) { return 1; } static uint64 make(sint64 a) { return 2; } };"], result("Kit::make(1) * 10 + Kit::make(5000000000)"), 12n],
    "one overload calls the other by its full name": [["struct Kit { uint64 kept; static uint64 make(uint64 a) { return a + 2; } static uint64 make(uint8 a) { return Kit::make((uint64)a) * 10; } };"], `${SMALL_AND_BIG} ${result("Kit::make(small)")}`, 30n],
    "on two structs of the owner's own": [["struct Kit { struct Part { uint64 kept; }; struct Bolt { uint64 kept; }; uint64 kept; static uint64 make(const Part& p) { return 1; } static uint64 make(const Bolt& b) { return 2; } };"], `Kit::Part part; part.kept = 5; Kit::Bolt bolt; bolt.kept = 5; ${result("Kit::make(part) * 10 + Kit::make(bolt)")}`, 12n],
};

const BUILT = "struct Two { uint64 kept; Two(const Pair& p) { kept = p.first + 10; } Two(uint64 a) { kept = a * 2; } };";
const ONE = "struct One { uint64 first; };";
const UNO = "struct Uno { uint64 kept; Uno(const One& p) { kept = p.first + 10; } Uno(uint64 a) { kept = a * 2; } };";
const LENDS = "static Pair lend() { Pair pair; pair.first = 5; pair.second = 6; return pair; }";
const ONE_PAIR = "Pair pair; pair.first = 5; pair.second = 6;";
const ONE_MORE = "More more; more.first = 5; more.second = 6; more.third = 7;";
const BOX_OF_COUNTS = "struct Box { uint64 kept; uint64 more; Box(uint64 a, uint8 b) { kept = a; more = 1; } Box(uint64 a, uint64 b) { kept = a; more = 2; } Box(uint64 a, uint64 b, uint64 c) { kept = a + b + c; more = 3; } };";

type Stored = [members: string[], setup: string, type: string, value: string, fresh: string, read: (object: string) => string, expected: bigint];
const firstAndSecond = (object: string) => `${object}.first * 10 + ${object}.second`;
const kept = (object: string) => `${object}.kept`;
// a value, the class of the object it is stored in, another object of that class to overwrite, and what clang reads back.
const STORED: Record<string, Stored> = {
    "its own class": [[PAIR], ONE_PAIR, "Pair", "pair", "Pair{0, 0}", firstAndSecond, 56n],
    "a temporary of its own class": [[PAIR], "", "Pair", "Pair{5, 6}", "Pair{0, 0}", firstAndSecond, 56n],
    "a derived struct": [[PAIR, MORE], ONE_MORE, "Pair", "more", "Pair{0, 0}", firstAndSecond, 56n],
    "a struct with a conversion function": [[MINE], ONE_MINE, "Asset", "mine", "Asset{NULL_ID, 0}", (object) => `${object}.assetName`, 8n],
    "a struct its constructor takes": [[PAIR, BUILT], ONE_PAIR, "Two", "pair", "Two(1)", kept, 15n],
    "a number its constructor takes": [[PAIR, BUILT], "", "Two", "7", "Two(1)", kept, 14n],
    "a temporary of a struct its constructor takes": [[ONE, UNO], "", "Uno", "One{5}", "Uno(1)", kept, 15n],
    "a helper's struct its constructor takes": [[PAIR, BUILT, LENDS], "", "Two", "lend()", "Two(1)", kept, 15n],
    "a number for a uint128": [[], "", "uint128", "7", "uint128(0, 1)", (object) => `${object}.low + ${object}.high`, 7n],
};
const shelf = (type: string) => `struct Shelf { ${type} got; uint64 spare; };`;
// every place an object of a class takes a value.
const SITES: Record<string, (stored: Stored) => [members: string[], body: string]> = {
    "declared": ([members, setup, type, value, , read]) => [members, `${setup} ${type} got = ${value}; ${result(read("got"))}`],
    "declared const": ([members, setup, type, value, , read]) => [members, `${setup} const ${type} got = ${value}; ${result(read("got"))}`],
    "assigned": ([members, setup, type, value, fresh, read]) => [members, `${setup} ${type} got = ${fresh}; got = ${value}; ${result(read("got"))}`],
    "returned": ([members, setup, type, value, , read]) => [[...members, `static ${type} make() { ${setup} return ${value}; }`], `${type} got = make(); ${result(read("got"))}`],
    "a braced field": ([members, setup, type, value, , read]) => [[...members, shelf(type)], `${setup} Shelf shelf{${value}, 1}; ${result(read("shelf.got"))}`],
    "a field assigned": ([members, setup, type, value, fresh, read]) => [[...members, shelf(type)], `${setup} Shelf shelf{${fresh}, 1}; shelf.got = ${value}; ${result(read("shelf.got"))}`],
    "an array element": ([members, setup, type, value, fresh, read]) => [members, `${setup} ${type} list[2] = {${fresh}, ${value}}; ${result(read("list[1]"))}`],
};

// an object takes a value as a parameter of its class would: as the class, a base, or through a constructor or a conversion function, wherever the object stands.
const CLASS_STORES: Rows = {
    ...Object.fromEntries(Object.entries(STORED).flatMap(([what, stored]) => Object.entries(SITES).map(([site, shape]): [string, Rows[string]] => [`${what}, ${site}`, [...shape(stored), stored[6]]]))),
    "an assignment through a constructor that reads the object": [[PAIR, BUILT], `${ONE_PAIR} Two two(1); pair.first = two.kept; two = pair; ${result("two.kept")}`, 12n],
    "a struct from a method's result, as itself and through a constructor": [[PAIR, BUILT, "struct Kit { uint64 kept; Pair lend() const { Pair p; p.first = kept; p.second = 0; return p; } };"], `Kit kit; kit.kept = 5; Pair pair = kit.lend(); Two two = kit.lend(); ${result("pair.first * 100 + two.kept")}`, 515n],
    "a struct from a container's element, through a constructor": [[PAIR, BUILT], `Array<Pair, 4> list; ${ONE_PAIR} list.setAll(pair); Two two = list.get(1); Two other(1); other = list.get(2); ${result("two.kept * 100 + other.kept")}`, 1515n],
    "a method returns through a constructor": [[PAIR, BUILT, "struct Kit { uint64 kept; Two make() const { Pair pair; pair.first = 5; pair.second = 0; return pair; } };"], `Kit kit; Two two = kit.make(); ${result("two.kept")}`, 15n],
    "a braced assignment and a braced return, one field converts": [[MINE, "struct Held { Asset got; uint64 spare; };", `static Held make() { ${ONE_MINE} return {mine, 5}; }`], `${ONE_MINE} Held held = make(); Held other = make(); other = {mine, 20}; ${result("held.got.assetName + held.spare + other.got.assetName + other.spare")}`, 41n],
    "a braced argument, one field converts": [[MINE, "struct Held { Asset got; uint64 spare; };", "static uint64 take(const Held& h) { return h.got.assetName + h.spare; }"], `${ONE_MINE} ${result("take({mine, 5})")}`, 13n],
    "a field of a class template's parameter type": [[PAIR, BUILT, "template <typename T> struct Rack { T kept; uint64 spare; };"], `${ONE_PAIR} Rack<Pair> rack{pair, 1}; Rack<Two> other{pair, 1}; ${result("rack.kept.first * 100 + other.kept.kept")}`, 515n],
    "an array field from an array": [["struct Keep { Array<uint64, 4> list; uint64 spare; };"], `Array<uint64, 4> list; list.setAll(5); Keep keep{list, 1}; ${result("keep.list.get(2) * 10 + keep.spare")}`, 51n],
    "id fields and id elements": [[], `Asset a{SELF, 5}; Asset b{qpi.invocator(), 6}; Asset c{NULL_ID, 7}; id list[2] = {SELF, NULL_ID}; ${result("(a.issuer == SELF ? 1000 : 0) + (list[0] == SELF ? 100 : 0) + b.assetName * 10 + c.assetName")}`, 1167n],
    "a template returns its argument as another class": [[MINE, "template <typename T> static Asset conv(const T& v) { return v; }"], `${ONE_MINE} Asset got = conv<Mine>(mine); ${result("got.assetName")}`, 8n],
    "a template declares another class from its argument": [[MINE, "template <typename T> static uint64 hold(const T& v) { Asset got = v; return got.assetName; }"], `${ONE_MINE} ${result("hold<Mine>(mine)")}`, 8n],
    "a template assigns its argument to another class": [[MINE, "template <typename T> static uint64 hold(const T& v) { Asset got; got.assetName = 0; got = v; return got.assetName; }"], `${ONE_MINE} ${result("hold<Mine>(mine)")}`, 8n],
    "a cast to the template's type, given for a struct parameter": [[PAIR, "static uint64 sumPair(const Pair& pair) { return pair.first + pair.second * 10; }", "template <typename T> static uint64 pass(T value) { return sumPair((T)value); }"], `${ONE_PAIR} ${result("pass(pair)")}`, 65n],
    "a cast to the template's type, returned as a struct": [[PAIR, "template <typename T> static Pair conv(T value) { value.first = 9; return (T)value; }"], `${ONE_PAIR} Pair got = Pair{0, 0}; got = conv(pair); ${result("got.first * 10 + got.second + pair.first * 100")}`, 596n],
    "a cast to the template's type, declared as a struct": [[PAIR, "template <typename T> static uint64 hold(const T& value) { Pair got = (T)value; return got.first * 10 + got.second; }"], `${ONE_PAIR} ${result("hold(pair)")}`, 56n],
    "a constructor with two arguments, by the second": [[BOX_OF_COUNTS], `${SMALL_AND_BIG} Box one(5, small); Box two(5, big); Box three(1, 2, 3); ${result("one.more * 100 + two.more * 10 + three.more")}`, 123n],
    "a temporary with two arguments, by the second": [[BOX_OF_COUNTS], `${SMALL_AND_BIG} Box one = Box(5, small); Box two = Box{5, big}; ${result("one.more * 10 + two.more")}`, 12n],
    "a temporary of a derived struct, more arguments than its base has fields": [[ONE, "struct Big : public One { uint64 extra; Big(uint64 a, uint64 b, uint64 c) { first = a + b + c; extra = 0; } };"], `One one = Big{1, 2, 3}; ${result("one.first")}`, 6n],
};

const HOLD = "struct Hold { Pair pair; uint64 spare; };";
const SWAPS = "static Pair swap(const Pair& p) { return {p.second, p.first}; }";

// a braced list or a temporary is a value of its own: it is whole before the object it replaces is written, so it may read that object.
const SELF_READS: Rows = {
    "a braced list of the object's own fields": [[PAIR], `${ONE_PAIR} pair = {pair.second, pair.first}; ${result(firstAndSecond("pair"))}`, 65n],
    "a temporary of the object's own fields": [[PAIR], `${ONE_PAIR} pair = Pair{pair.second, pair.first}; ${result(firstAndSecond("pair"))}`, 65n],
    "read through a reference to the object": [[PAIR], `${ONE_PAIR} Pair& ref = pair; pair = {ref.second, ref.first}; ${result(firstAndSecond("pair"))}`, 65n],
    "a field braced from itself": [[PAIR, HOLD], `Hold hold{{5, 6}, 1}; hold.pair = {hold.pair.second, hold.pair.first}; ${result(firstAndSecond("hold.pair"))}`, 65n],
    "an inner struct braced from its outer": [[PAIR, HOLD], `Hold hold{{5, 6}, 1}; hold = {{hold.pair.second, hold.pair.first}, hold.spare + 1}; ${result("hold.pair.first * 100 + hold.pair.second * 10 + hold.spare")}`, 652n],
    "an array element braced from itself": [[PAIR], `Pair list[2] = {{5, 6}, {1, 2}}; list[0] = {list[0].second, list[0].first}; ${result(firstAndSecond("list[0]"))}`, 65n],
    "a container element set from itself": [[PAIR], `Array<Pair, 4> list; ${ONE_PAIR} list.setAll(pair); list.set(1, {list.get(1).second, list.get(1).first}); ${result("list.get(1).first * 10 + list.get(1).second")}`, 65n],
    "through a helper's mutable reference": [[PAIR, "static void flip(Pair& p) { p = {p.second, p.first}; }"], `${ONE_PAIR} flip(pair); ${result(firstAndSecond("pair"))}`, 65n],
    "a helper's braced return, assigned to its argument": [[PAIR, SWAPS], `${ONE_PAIR} pair = swap(pair); ${result(firstAndSecond("pair"))}`, 65n],
    "a helper's temporary return, assigned to its argument": [[PAIR, "static Pair swap(const Pair& p) { return Pair{p.second, p.first}; }"], `${ONE_PAIR} pair = swap(pair); ${result(firstAndSecond("pair"))}`, 65n],
    "a helper's return through a mutable reference, assigned to its argument": [[PAIR, "static Pair swap(Pair& p) { return {p.second, p.first}; }"], `${ONE_PAIR} pair = swap(pair); ${result(firstAndSecond("pair"))}`, 65n],
    "a method's braced return, assigned to its object": [["struct Sw { uint64 first; uint64 second; Sw swapped() const { return {second, first}; } };"], `Sw sw; sw.first = 5; sw.second = 6; sw = sw.swapped(); ${result(firstAndSecond("sw"))}`, 65n],
    "a uint128 from its own halves": [[], `uint128 wide(5, 6); wide = uint128(wide.low, wide.high); ${result("wide.high * 10 + wide.low")}`, 65n],
    "an id from its own words": [[], `id who = id(5, 6, 0, 0); who = id(who.u64._1, who.u64._0, 0, 0); ${result("who.u64._0 * 10 + who.u64._1")}`, 65n],
    "a temporary through a constructor that reads the object": [[WIDE], `Wide wide(1); wide = Wide(wide.kept + 5); ${result("wide.kept")}`, 14n],
    "in a loop of more turns than the arena has room for a block each": [[PAIR], `${ONE_PAIR} for (uint64 at = 0; at < 100000; at++) { pair = {pair.second, pair.first + 1}; } ${result(firstAndSecond("pair"))}`, 550056n],
    "empty braces": [[PAIR], `${ONE_PAIR} pair = {}; ${result(firstAndSecond("pair"))}`, 0n],
    "fewer values than fields": [[PAIR], `${ONE_PAIR} pair = {9}; ${result(firstAndSecond("pair"))}`, 90n],
    "a nested list for an array field": [["struct Keep { uint64 list[3]; uint64 spare; };"], `Keep keep; keep.spare = 1; keep = {{1, 2, 3}, 4}; ${result("keep.list[2] * 10 + keep.spare")}`, 34n],
};

const BOX_AND_PAIR = "struct Box { uint64 kept; Box(uint64 a) { kept = a * 2; } Box(const Pair& p) { kept = p.first; } };";
const BOX_DOUBLES = "struct Box { uint64 kept; Box(uint64 a) { kept = a * 2; } };";
// its copy constructor adds one, so a value tells how many times it ran.
const COUNTING = "struct Box { uint64 kept; Box(uint64 a) { kept = a * 2; } Box(const Box& other) { kept = other.kept + 1; } };";
const COUNTING_SHELF = "struct Shelf { Box got; uint64 spare; Box& ref() { return got; } const Box& look() const { return got; } Box out() const { return got; } uint64 viaThis() { Box two = this->ref(); return two.kept; } };";
const COUNTING_BASE = ["struct Base { uint64 kept; Base() { kept = 0; } Base(const Base& other) { kept = other.kept + 1; } };", "struct Wide : public Base { uint64 more; };"];

// an object built from one of its own class is a copy: bytes when the class writes no copy constructor, that constructor when it does. A temporary is the object itself and is not copied.
const COPIES: Rows = {
    "the implicit copy beside two constructors, parentheses": [[PAIR, BOX_AND_PAIR], `Box one(5); Box two(one); ${result("two.kept")}`, 10n],
    "the implicit copy beside two constructors, braces": [[PAIR, BOX_AND_PAIR], `Box one(5); Box two{one}; ${result("two.kept")}`, 10n],
    "the implicit copy beside two constructors, a temporary": [[PAIR, BOX_AND_PAIR], `Box one(5); Box two = Box(one); Box three = Box{one}; ${result("two.kept * 100 + three.kept")}`, 1010n],
    "the implicit copy beside one constructor": [[BOX_DOUBLES], `Box one(5); Box two(one); Box three{one}; ${result("two.kept * 100 + three.kept")}`, 1010n],
    "a plain struct, parentheses and braces": [[PAIR], `${ONE_PAIR} Pair a(pair); Pair b{pair}; ${result("a.first * 1000 + a.second * 100 + b.first * 10 + b.second")}`, 5656n],
    "a plain struct from a derived one": [[PAIR, MORE], `${ONE_MORE} Pair a(more); Pair b{more}; ${result("a.first * 1000 + a.second * 100 + b.first * 10 + b.second")}`, 5656n],
    "a derived object, beside a constructor from a number": [["struct Base { uint64 kept; Base() { kept = 0; } Base(uint64 a) { kept = a * 2; } };", "struct Wide : public Base { uint64 more; };"], `Wide wide; wide.kept = 5; wide.more = 6; Base one(wide); Base two = wide; ${result("one.kept * 100 + two.kept")}`, 505n],
    "a derived object, beside a constructor from a base further up": [["struct A { uint64 a; };", "struct B : public A { uint64 b; B() { a = 0; b = 0; } B(const A& x) { a = x.a; b = 77; } };", "struct C : public B { uint64 c; };"], `C c; c.a = 5; c.b = 6; c.c = 7; B one(c); B two = c; ${result("one.b * 100 + two.b")}`, 606n],
    "a class template": [["template <typename T> struct Holder { T kept; };"], `Holder<uint64> a; a.kept = 5; Holder<uint64> b(a); Holder<uint64> c{a}; ${result("b.kept * 10 + c.kept")}`, 55n],
    "a uint128 and an id": [[], `uint128 a(5, 6); uint128 b(a); uint128 c{a}; id who = SELF; id other(who); ${result("b.high * 100 + c.low * 10 + (other == SELF ? 7 : 3)")}`, 567n],
    "an id every way": [["struct Keep { id who; uint64 spare; };"], `id who = id(5, 0, 0, 0); id a = who; id b(who); id c{who}; Keep keep{who, 1}; id list[2] = {who, who}; ${result("a.u64._0 * 10000 + b.u64._0 * 1000 + c.u64._0 * 100 + keep.who.u64._0 * 10 + list[1].u64._0")}`, 55555n],
    "a nested struct braced inside a list": [[PAIR, HOLD], `${ONE_PAIR} Hold hold{Pair{pair}, 1}; ${result(firstAndSecond("hold.pair"))}`, 56n],
    "a written copy constructor, parentheses": [[COUNTING], `Box one(5); Box two(one); ${result("two.kept")}`, 11n],
    "a written copy constructor, declared with =": [[COUNTING], `Box one(5); Box two = one; ${result("two.kept")}`, 11n],
    "a written copy constructor, a parenthesised object": [[COUNTING], `Box one(5); Box two = (one); ${result("two.kept")}`, 11n],
    "a written copy constructor, a reference local": [[COUNTING], `Box one(5); Box& named = one; Box two = named; ${result("two.kept")}`, 11n],
    "a written copy constructor, an element": [[COUNTING], `Box list[2] = {Box(5), Box(6)}; Box two = list[1]; ${result("two.kept")}`, 13n],
    "a written copy constructor, a field": [[COUNTING, shelf("Box")], `Shelf shelf{Box(5), 1}; Box two = shelf.got; ${result("two.kept")}`, 11n],
    "a written copy constructor, a field braced": [[COUNTING, shelf("Box")], `Box one(5); Shelf shelf{one, 1}; ${result("shelf.got.kept")}`, 11n],
    "a written copy constructor, a braced copy inside a list": [[COUNTING, shelf("Box")], `Box one(5); Shelf shelf{Box{one}, 1}; ${result("shelf.got.kept")}`, 11n],
    "a written copy constructor, an array of two": [[COUNTING], `Box one(5); Box list[2] = {one, one}; ${result("list[0].kept * 100 + list[1].kept")}`, 1111n],
    "a written copy constructor, a reference parameter returned": [[COUNTING, "static Box back(const Box& b) { return b; }"], `Box one(5); Box two = back(one); ${result("two.kept")}`, 11n],
    "a written copy constructor, a reference parameter returned by a method": [[COUNTING, "struct Kit { uint64 kept; Box back(const Box& b) const { return b; } };"], `Kit kit; Box one(5); Box two = kit.back(one); ${result("two.kept")}`, 11n],
    "a written copy constructor, a field returned": [[COUNTING, COUNTING_SHELF], `Shelf shelf{Box(5), 1}; Box two = shelf.out(); ${result("two.kept")}`, 11n],
    "a written copy constructor, *this returned": [["struct Box { uint64 kept; Box(uint64 a) { kept = a * 2; } Box(const Box& other) { kept = other.kept + 1; } Box self() const { return *this; } };"], `Box one(5); Box two = one.self(); ${result("two.kept")}`, 11n],
    "a written copy constructor, a reference result": [[COUNTING, COUNTING_SHELF], `Shelf shelf{Box(5), 1}; Box two = shelf.ref(); Box three = shelf.look(); ${result("two.kept * 100 + three.kept")}`, 1111n],
    "a written copy constructor, a sibling's reference result": [[COUNTING, COUNTING_SHELF], `Shelf shelf{Box(5), 1}; ${result("shelf.viaThis()")}`, 11n],
    "a written copy constructor, a choice between two objects": [[COUNTING], `Box one(5); Box other(6); bit flag = true; Box two = flag ? one : other; ${result("two.kept")}`, 11n],
    "a written copy constructor of a class template": [["template <typename T> struct Holder { T kept; Holder() { kept = 0; } Holder(const Holder& other) { kept = other.kept + 1; } };"], `Holder<uint64> a; a.kept = 5; Holder<uint64> b(a); Holder<uint64> c = a; ${result("b.kept * 100 + c.kept")}`, 606n],
    "a written copy constructor that takes a plain reference": [["struct Box { uint64 kept; Box(uint64 a) { kept = a * 2; } Box(Box& other) { kept = other.kept + 1; } };"], `Box one(5); Box two(one); Box three = one; ${result("two.kept * 100 + three.kept")}`, 1111n],
    "a written copy constructor of a base, given a derived object": [COUNTING_BASE, `Wide wide; wide.kept = 5; wide.more = 6; Base one = wide; Base two(wide); ${result("one.kept * 100 + two.kept")}`, 606n],
    "no copy: a temporary is the object itself": [[COUNTING], `Box two = Box(5); Box three = Box{5}; ${result("two.kept * 100 + three.kept")}`, 1010n],
    "a written copy constructor, a reference local returned": [[COUNTING, "static Box viaRef(Box& b) { Box& named = b; return named; }"], `Box one(5); Box two = viaRef(one); ${result("two.kept")}`, 11n],
    "no copy: a local that hides a parameter of its name": [[COUNTING, "static Box hides(const Box& b) { { Box b(7); return b; } }"], `Box one(5); Box two = hides(one); ${result("two.kept")}`, 14n],
    "no copy: a helper's local result": [[COUNTING, "static Box make(uint64 a) { Box built(a); return built; }"], `Box two = make(5); ${result("two.kept")}`, 10n],
    "no copy: a helper's temporary result": [[COUNTING, "static Box make(uint64 a) { return Box(a); }"], `Box two = make(5); ${result("two.kept")}`, 10n],
    "no copy: a method's local result": [[COUNTING, "struct Kit { uint64 kept; Box make(uint64 a) const { Box built(a); return built; } };"], `Kit kit; Box two = kit.make(5); ${result("two.kept")}`, 10n],
    "no copy: a choice between two temporaries": [[COUNTING], `bit flag = true; Box two = flag ? Box(5) : Box(6); ${result("two.kept")}`, 10n],
    "no copy: an assignment": [[COUNTING], `Box one(5); Box two(1); two = one; ${result("two.kept")}`, 10n],
};

const takes = (take: string) => `struct Kit { uint64 kept; ${take} };`;
const BUMPED = (call: string) => `${ONE_PAIR} Kit kit; kit.kept = 1; ${result(`${call} * 100 + pair.first`)}`;
const GIVEN_TWICE = (call: (argument: string) => string) => `Box one(5); Kit kit; kit.kept = 0; ${result(`${call("one")} * 100 + ${call("Box(7)")}`)}`;

// a class taken by value is the callee's own object: what the callee writes stays there, and an object given for it is copied as its class copies.
const BY_VALUE: Rows = {
    "a helper writes its parameter": [[PAIR, "static uint64 bump(Pair p) { p.first = 9; return p.first; }"], `${ONE_PAIR} ${result("bump(pair) * 100 + pair.first")}`, 905n],
    "a template helper writes its parameter": [[PAIR, "template <typename T> static uint64 bump(T p) { p.first = 9; return p.first; }"], `${ONE_PAIR} ${result("bump(pair) * 100 + pair.first")}`, 905n],
    "a const method writes its parameter": [[PAIR, takes("uint64 bump(Pair p) const { p.first = 9; return p.first; }")], BUMPED("kit.bump(pair)"), 905n],
    "a method writes its parameter": [[PAIR, takes("uint64 bump(Pair p) { p.first = 9; kept = 1; return p.first; }")], BUMPED("kit.bump(pair)"), 905n],
    "a static method writes its parameter": [[PAIR, takes("static uint64 bump(Pair p) { p.first = 9; return p.first; }")], BUMPED("Kit::bump(pair)"), 905n],
    "a method that returns a reference writes its parameter": [[PAIR, takes("uint64& bump(Pair p) { p.first = 9; kept = p.first; return kept; }")], BUMPED("kit.bump(pair)"), 905n],
    "a method of a struct inside a struct writes its parameter": [[PAIR, "struct Outer { struct Inner { uint64 kept; Inner& take(Pair p) { p.first = 9; kept = p.first; return *this; } }; Inner inner; };"], `${ONE_PAIR} Outer outer; outer.inner.kept = 1; ${result("outer.inner.take(pair).kept * 100 + pair.first")}`, 905n],
    "a class template's method writes its parameter": [[PAIR, "template <typename T> struct Holder { T kept; uint64 bump(Pair p) const { p.first = 9; return p.first; } };"], `${ONE_PAIR} Holder<uint64> h; ${result("h.bump(pair) * 100 + pair.first")}`, 905n],
    "a sibling writes its parameter": [[PAIR, takes("uint64 inner(Pair p) const { p.first = 9; return p.first; } uint64 outer(const Pair& q) const { return inner(q) + q.first; }")], BUMPED("kit.outer(pair)"), 1405n],
    "an operator writes its operand": [["struct Sum { uint64 kept; Sum operator+(Sum other) const { other.kept = other.kept + kept; return other; } };"], `Sum a; a.kept = 5; Sum b; b.kept = 6; Sum c = a + b; ${result("c.kept * 100 + b.kept")}`, 1106n],
    "a free operator writes its operand": [[], `OverEdgeSum a; a.kept = 5; OverEdgeSum b; b.kept = 6; ${result("(a + b) * 100 + a.kept")}`, 1105n, ["struct OverEdgeSum { uint64 kept; };", "static uint64 operator+(OverEdgeSum a, OverEdgeSum b) { a.kept = a.kept + b.kept; return a.kept; }"]],
    "a method that returns its object writes its parameter": [[PAIR, takes("Kit& take(Pair p) { p.first = 9; kept = p.first; return *this; }")], `${ONE_PAIR} Kit kit; kit.kept = 1; ${result("kit.take(pair).kept * 100 + pair.first")}`, 905n],
    "a constructor writes its parameter": [[PAIR, "struct Two { uint64 kept; Two(Pair p) { p.first = 9; kept = p.first; } };"], `${ONE_PAIR} Two two(pair); ${result("two.kept * 100 + pair.first")}`, 905n],
    "a method writes its id parameter": [[takes("uint64 bump(id w) const { w.u64._0 = 9; return w.u64._0; }")], `id who = id(5, 0, 0, 0); Kit kit; ${result("kit.bump(who) * 100 + who.u64._0")}`, 905n],
    "a method writes its uint128 parameter": [[takes("uint64 bump(uint128 v) const { v = v + uint128(0, 3); return v.low; }")], `uint128 a(5, 6); Kit kit; ${result("kit.bump(a) * 100 + a.low")}`, 906n],
    "a method writes the object its parameter came from": [[PAIR, "struct Kit { Pair held; uint64 swap(Pair p) { held.first = 9; return p.first; } };"], `Kit kit; kit.held.first = 5; kit.held.second = 6; ${result("kit.swap(kit.held) * 100 + kit.held.first")}`, 509n],
    "a method writes its defaulted parameter": [[PAIR, takes("uint64 bump(Pair p = Pair{5, 6}) const { p.first = 9; return p.first * 10 + p.second; }")], `Kit kit; ${result("kit.bump()")}`, 96n],
    "a method reads its const parameter": [[PAIR, takes("uint64 read(const Pair p) const { return p.first * 10 + p.second; }")], `${ONE_PAIR} Kit kit; ${result("kit.read(pair)")}`, 56n],
    "a written copy constructor, by const reference is no copy": [[COUNTING, "static uint64 take(const Box& b) { return b.kept; }"], `Box one(5); ${result("take(one)")}`, 10n],
    "a written copy constructor, a helper": [[COUNTING, "static uint64 take(Box b) { return b.kept; }"], `Box one(5); ${result("take(one) * 100 + take(Box(7))")}`, 1114n],
    "a written copy constructor, a method": [[COUNTING, takes("uint64 take(Box b) const { return b.kept; }")], GIVEN_TWICE((argument) => `kit.take(${argument})`), 1114n],
    "a written copy constructor, a static method": [[COUNTING, takes("static uint64 take(Box b) { return b.kept; }")], GIVEN_TWICE((argument) => `Kit::take(${argument})`), 1114n],
    "a written copy constructor, a method that returns a reference": [[COUNTING, takes("uint64& take(Box b) { kept = b.kept; return kept; }")], GIVEN_TWICE((argument) => `kit.take(${argument})`), 1114n],
    "a written copy constructor, a method of a struct inside a struct": [[COUNTING, "struct Outer { struct Inner { uint64 kept; Inner& take(Box b) { kept = b.kept; return *this; } }; Inner inner; };"], `Box one(5); Outer outer; outer.inner.kept = 0; uint64 first = outer.inner.take(one).kept; uint64 second = outer.inner.take(Box(7)).kept; ${result("first * 100 + second")}`, 1114n],
    "a written copy constructor, a class template's method": [[COUNTING, "template <typename T> struct Holder { T kept; uint64 take(Box b) const { return b.kept; } };"], `Box one(5); Holder<uint64> h; ${result("h.take(one) * 100 + h.take(Box(7))")}`, 1114n],
    "a written copy constructor, a sibling": [[COUNTING, takes("uint64 inner(Box b) const { return b.kept; } uint64 outer(const Box& b) const { return inner(b) * 100 + inner(Box(7)); }")], `Box one(5); Kit kit; ${result("kit.outer(one)")}`, 1114n],
    "a written copy constructor, an operator": [["struct Box { uint64 kept; Box(uint64 a) { kept = a * 2; } Box(const Box& other) { kept = other.kept + 1; } uint64 operator+(Box other) const { return kept + other.kept; } };"], `Box one(5); Box other(6); ${result("one + other")}`, 23n],
    "a written copy constructor, a free operator": [[], `OverEdgeCount one(5); OverEdgeCount other(6); ${result("one + other")}`, 24n, ["struct OverEdgeCount { uint64 kept; OverEdgeCount(uint64 a) { kept = a * 2; } OverEdgeCount(const OverEdgeCount& other) { kept = other.kept + 1; } };", "static uint64 operator+(OverEdgeCount a, OverEdgeCount b) { return a.kept + b.kept; }"]],
    "a written copy constructor, a method that returns its object": [[COUNTING, takes("Kit& take(Box b) { kept = b.kept; return *this; }")], `Box one(5); Kit kit; kit.kept = 0; ${result("kit.take(one).kept * 100 + kit.take(Box(7)).kept")}`, 1114n],
    "a written copy constructor, a constructor": [[COUNTING, "struct Two { uint64 kept; Two(Box b) { kept = b.kept; } };"], `Box one(5); Two two(one); Two three(Box(7)); ${result("two.kept * 100 + three.kept")}`, 1114n],
    "a written copy constructor, handed on by value": [[COUNTING, "static uint64 inner(Box b) { return b.kept; }", "static uint64 outer(Box b) { return inner(b); }"], `Box one(5); ${result("outer(one)")}`, 12n],
    "a written copy constructor, a default argument": [[COUNTING, takes("uint64 take(Box b = Box(7)) const { return b.kept; }")], `Kit kit; ${result("kit.take()")}`, 14n],
    "a written copy constructor, a by-value parameter returned": [[COUNTING, "static Box back(Box b) { return b; }"], `Box one(5); Box two = back(one); ${result("two.kept")}`, 12n],
    "a written copy constructor of a base, a derived object given": [[...COUNTING_BASE, "static uint64 take(Base b) { return b.kept; }"], `Wide wide; wide.kept = 5; wide.more = 6; ${result("take(wide)")}`, 6n],
};

// an operator is a function its class declares: the body is picked on every operand, a member and a non-member of one name are one overload set, and the result has the type the body declares.
const OPERATORS: Rows = {
    "subscript by width": [["struct Box { uint64 kept; uint64 operator[](uint8 i) const { return 1; } uint64 operator[](uint64 i) const { return 2; } };"], `uint8 small = 1; uint64 big = 1; Box box; ${result("box[small] * 10 + box[big]")}`, 12n],
    "subscript by class": [["struct Box { uint64 kept; uint64 operator[](const id& who) const { return 1; } uint64 operator[](uint64 i) const { return 2; } };"], `Box box; id who = SELF; ${result("box[who] * 10 + box[5]")}`, 12n],
    "subscript written through": [["struct Box { uint64 a; uint64 b; uint64& operator[](uint64 i) { if (i == 0) return a; return b; } };"], `Box box; box.a = 1; box.b = 2; box[1] = 7; ${result("box.a * 10 + box.b")}`, 17n],
    "binary by right class": [["struct Box { uint64 kept; uint64 operator+(uint64 n) const { return 1; } uint64 operator+(const Box& o) const { return 2; } };"], `uint8 small = 1; uint64 big = 1; Box box; Box other; ${result("(box + big) * 10 + (box + other)")}`, 12n],
    "binary by width": [["struct Box { uint64 kept; uint64 operator+(uint8 n) const { return 1; } uint64 operator+(uint64 n) const { return 2; } };"], `uint8 small = 1; uint64 big = 1; Box box; ${result("(box + small) * 10 + (box + big)")}`, 12n],
    "compound by width": [["struct Box { uint64 kept; Box& operator+=(uint8 n) { kept += 1; return *this; } Box& operator+=(uint64 n) { kept += 10; return *this; } };"], `uint8 small = 1; uint64 big = 1; Box box; box.kept = 0; box += small; box += big; ${result("box.kept")}`, 11n],
    "equality by class": [["struct Box { uint64 kept; bool operator==(uint64 n) const { return kept == n; } bool operator==(const Box& o) const { return kept == o.kept + 1; } };"], `Box a; a.kept = 5; Box b; b.kept = 5; ${result("(a == 5 ? 10 : 20) + (a == b ? 1 : 2)")}`, 12n],
    "a class stepped before and after": [["struct Box { uint64 kept; Box& operator++() { kept += 1; return *this; } Box operator++(int) { Box old = *this; kept += 10; return old; } };"], `Box box; box.kept = 0; ++box; box++; ${result("box.kept")}`, 11n],
    "unary minus and not": [["struct Box { uint64 kept; uint64 operator-() const { return 7; } bool operator!() const { return kept == 0; } };"], `Box box; box.kept = 0; ${result("(-box) * 10 + (!box ? 1 : 2)")}`, 71n],
    "non-member operators by width": [[], `uint8 small = 1; uint64 big = 1; OverEdgeV v; ${result("(v + small) * 10 + (v + big)")}`, 12n, ["struct OverEdgeV { uint64 kept; };", "static uint64 operator+(const OverEdgeV& a, uint8 n) { return 1; }", "static uint64 operator+(const OverEdgeV& a, uint64 n) { return 2; }"]],
    "a free operator beside a member": [[], `uint8 small = 1; uint64 big = 1; OverEdgeW v; ${result("(v + small) * 10 + (v + big)")}`, 21n, ["struct OverEdgeW { uint64 kept; uint64 operator+(uint64 n) const { return 1; } };", "static uint64 operator+(const OverEdgeW& a, uint8 n) { return 2; }"]],
    "reference overloads on a plain struct": [["struct Kit { uint64 one; uint64 two; uint64& at(uint8 a) { return one; } uint64& at(uint64 a) { return two; } };"], `uint8 small = 1; uint64 big = 1; Kit kit; kit.one = 0; kit.two = 0; kit.at(small) = 5; kit.at(big) = 6; ${result("kit.one * 10 + kit.two")}`, 56n],
    "subscript on a class template": [["template <typename T> struct Holder { T kept; uint64 operator[](uint8 i) const { return 1; } uint64 operator[](uint64 i) const { return 2; } };"], `uint8 small = 1; uint64 big = 1; Holder<uint64> h; ${result("h[small] * 10 + h[big]")}`, 12n],
    "subscript on a field": [["struct Box { uint64 kept; uint64 operator[](uint8 i) const { return 1; } uint64 operator[](uint64 i) const { return 2; } };", "struct Wrap { Box box; };"], `uint8 small = 1; uint64 big = 1; Wrap wrap; ${result("wrap.box[small] * 10 + wrap.box[big]")}`, 12n],
    "subscript from a base": [["struct Box { uint64 kept; uint64 operator[](uint8 i) const { return 1; } uint64 operator[](uint64 i) const { return 2; } };", "struct Wide : public Box { uint64 more; };"], `uint8 small = 1; uint64 big = 1; Wide wide; ${result("wide[small] * 10 + wide[big]")}`, 12n],
    "binary with a class result, by right type": [["struct Box { uint64 kept; Box operator+(const Box& o) const { Box r; r.kept = kept + o.kept; return r; } Box operator+(uint64 n) const { Box r; r.kept = kept + n * 2; return r; } };"], `uint64 big = 5; Box a; a.kept = 1; Box b; b.kept = 2; Box c = a + b; Box d = a + big; ${result("c.kept * 100 + d.kept")}`, 311n],
    "binary chained": [["struct Box { uint64 kept; Box operator+(const Box& o) const { Box r; r.kept = kept + o.kept; return r; } Box operator+(uint64 n) const { Box r; r.kept = kept + n * 2; return r; } };"], `uint64 big = 5; Box a; a.kept = 1; Box b; b.kept = 2; Box e = a + b + big; ${result("e.kept")}`, 13n],
    "a free operator with a class result": [[], `OverEdgeX a; a.kept = 1; OverEdgeX b; b.kept = 2; OverEdgeX c = a + b; ${result("c.kept")}`, 3n, ["struct OverEdgeX { uint64 kept; };", "static OverEdgeX operator+(const OverEdgeX& a, const OverEdgeX& b) { OverEdgeX r; r.kept = a.kept + b.kept; return r; }"]],
    "friend operators by width": [["struct Box { uint64 kept; friend uint64 operator+(const Box& a, uint8 n) { return 1; } friend uint64 operator+(const Box& a, uint64 n) { return 2; } };"], `uint8 small = 1; uint64 big = 1; Box box; ${result("(box + small) * 10 + (box + big)")}`, 12n],
    "a free equality beside a member one": [[], `OverEdgeZ a; a.kept = 5; OverEdgeZ b; b.kept = 5; ${result("(a == b ? 1 : 2) * 10 + (a == 5 ? 1 : 2)")}`, 11n, ["struct OverEdgeZ { uint64 kept; bool operator==(const OverEdgeZ& o) const { return kept == o.kept; } };", "static bool operator==(const OverEdgeZ& a, uint64 n) { return a.kept == n; }"]],
    "a free operator beside a member, class results": [[], `uint8 small = 1; uint64 big = 1; OverEdgeQ v; v.kept = 1; OverEdgeQ a = v + small; OverEdgeQ b = v + big; ${result("a.kept * 10 + b.kept")}`, 21n, ["struct OverEdgeQ { uint64 kept; OverEdgeQ operator+(uint64 n) const { OverEdgeQ r; r.kept = 1; return r; } };", "static OverEdgeQ operator+(const OverEdgeQ& a, uint8 n) { OverEdgeQ r; r.kept = 2; return r; }"]],
    "a reference subscript read in arithmetic": [["struct Box { uint64 a; uint64 b; uint64& operator[](uint64 i) { if (i == 0) return a; return b; } };"], `Box box; box.a = 1; box.b = 2; ${result("box[1] * 10 + box[0]")}`, 21n],
    "a reference subscript read into a local": [["struct Box { uint64 a; uint64 b; uint64& operator[](uint64 i) { if (i == 0) return a; return b; } };"], `Box box; box.a = 1; box.b = 2; uint64 got = box[1]; ${result("got")}`, 2n],
    "a reference subscript changed in place": [["struct Box { uint64 a; uint64 b; uint64& operator[](uint64 i) { if (i == 0) return a; return b; } };"], `Box box; box.a = 1; box.b = 2; box[1] += 5; box[0]++; ${result("box.a * 10 + box.b")}`, 27n],
    "a subscript that hands back a struct": [["struct Pair { uint64 first; uint64 second; };", "struct Box { uint64 kept; Pair operator[](uint64 i) const { Pair p; p.first = i; p.second = i + 1; return p; } };"], `Box box; Pair got = box[5]; ${result("got.first * 100 + got.second * 10 + box[7].second")}`, 568n],
    "a subscript that hands back a struct reference": [["struct Pair { uint64 first; uint64 second; };", "struct Box { Pair a; Pair b; Pair& operator[](uint64 i) { if (i == 0) return a; return b; } };"], `Box box; box.b.first = 1; box[1].first = 7; ${result("box.b.first * 10 + box[1].first")}`, 77n],
    "a subscript's index runs once": [["struct Box { uint64 kept; uint64 operator[](uint8 i) const { return 1; } uint64 operator[](uint64 i) const { return 2; } };", "static uint64 bump(uint64& n) { n += 1; return n; }"], `uint8 small = 1; uint64 big = 1; uint64 n = 0; Box box; ${result("box[bump(n)] * 10 + n")}`, 21n],
    "a reference subscript's index runs once": [["struct Box { uint64 a; uint64 b; uint64& operator[](uint64 i) { if (i == 0) return a; return b; } };", "static uint64 bump(uint64& n) { n += 1; return n; }"], `uint64 n = 0; Box box; box.a = 1; box.b = 2; box[bump(n)] += 5; ${result("box.b * 10 + n")}`, 71n],
    "a reference result of a unary operator read": [["struct Box { uint64 kept; uint64& operator*() { return kept; } };"], `Box box; box.kept = 5; ${result("*box + 1")}`, 6n],
    "a signed unary result divided": [["struct Box { uint64 kept; sint32 operator-() const { return -6; } };"], `Box box; box.kept = 0; ${result("(-box) / 2 + 100")}`, 97n],
    "a signed binary result divided": [["struct Box { uint64 kept; sint32 operator+(const Box& o) const { return -6; } };"], `Box a; a.kept = 1; Box b; b.kept = 2; ${result("(a + b) / 2 + 100")}`, 97n],
    "a signed subscript result divided": [["struct Box { uint64 kept; sint8 operator[](uint64 i) const { return -6; } };"], `Box box; box.kept = 0; ${result("box[0] / 2 + 100")}`, 97n],
    "a signed subscript result compared": [["struct Box { uint64 kept; sint8 operator[](uint64 i) const { return -6; } };"], `Box box; box.kept = 0; ${result("(box[0] < 0 ? 1 : 2) * 10 + (box[0] >> 1 < 0 ? 1 : 2)")}`, 11n],
    "a signed free operator result divided": [[], `OverEdgeG a; a.kept = 1; OverEdgeG b; b.kept = 2; ${result("(a + b) / 2 + 100")}`, 97n, ["struct OverEdgeG { uint64 kept; };", "static sint32 operator+(const OverEdgeG& a, const OverEdgeG& b) { return -6; }"]],
    "a uint32 unary result that wraps": [["struct Box { uint64 kept; uint32 operator-() const { return 1; } };"], `Box box; box.kept = 0; ${result("(-box) - 2")}`, 4294967295n],
    "a uint32 binary result that wraps": [["struct Box { uint64 kept; uint32 operator+(const Box& o) const { return 1; } };"], `Box a; a.kept = 1; Box b; b.kept = 2; ${result("(a + b) - 2")}`, 4294967295n],
    "a signed reference subscript divided": [["struct Box { sint32 kept; sint32& operator[](uint64 i) { return kept; } };"], `Box box; box.kept = -6; ${result("box[0] / 2 + 100")}`, 97n],
    "a signed binary result compared": [["struct Box { uint64 kept; sint32 operator+(const Box& o) const { return -6; } };"], `Box a; a.kept = 1; Box b; b.kept = 2; ${result("(a + b) < 0 ? 1 : 2")}`, 1n],
    "a signed binary result shifted": [["struct Box { uint64 kept; sint32 operator+(const Box& o) const { return -6; } };"], `Box a; a.kept = 1; Box b; b.kept = 2; ${result("((a + b) >> 1) + 100")}`, 97n],
    "a uint8 binary result beside a uint64": [["struct Box { uint64 kept; uint8 operator+(const Box& o) const { return 200; } };"], `Box a; a.kept = 1; Box b; b.kept = 2; uint64 big = 1; ${result("(a + b) + big")}`, 201n],
    "a signed binary result given to an overload": [["struct Box { uint64 kept; sint32 operator+(const Box& o) const { return -6; } };"], `Box a; a.kept = 1; Box b; b.kept = 2; ${result("pick(a + b)")}`, 1n, ["static uint64 pick(sint32 v) { return 1; }", "static uint64 pick(uint64 v) { return 2; }"]],
    "a signed unary result given to an overload": [["struct Box { uint64 kept; sint32 operator-() const { return -6; } };"], `Box box; box.kept = 0; ${result("pick(-box)")}`, 1n, ["static uint64 pick(sint32 v) { return 1; }", "static uint64 pick(uint64 v) { return 2; }"]],
    "a subscript result given to an overload": [["struct Box { uint64 kept; sint8 operator[](uint64 i) const { return -6; } };"], `Box box; box.kept = 0; ${result("pick(box[0])")}`, 1n, ["static uint64 pick(sint8 v) { return 1; }", "static uint64 pick(uint64 v) { return 2; }"]],
    "a class stepped in a for loop": [["struct Box { uint64 kept; Box& operator++() { kept += 2; return *this; } };"], `Box box; box.kept = 0; for (uint64 i = 0; i < 3; i++) { ++box; } ${result("box.kept")}`, 6n],
    "a class field stepped": [["struct Box { uint64 kept; Box operator++(int) { Box old = *this; kept += 10; return old; } Box& operator--() { kept -= 1; return *this; } };", "struct Wrap { Box box; };"], `Wrap wrap; wrap.box.kept = 0; wrap.box++; --wrap.box; ${result("wrap.box.kept")}`, 9n],
    "a stepped class's result kept": [["struct Box { uint64 kept; Box& operator++() { kept += 1; return *this; } Box operator++(int) { Box old = *this; kept += 10; return old; } };"], `Box box; box.kept = 0; Box old = box++; Box now = ++box; ${result("old.kept * 100 + now.kept")}`, 11n],
    "a method that hands back *this in a class with a unary star": [["struct Box { uint64 kept; uint64& operator*() { return kept; } Box& bump() { kept += 1; return *this; } };"], `Box box; box.kept = 5; box.bump().bump(); ${result("*box")}`, 7n],
    "a uint128 stepped by its prefix operator": [[], `uint128 wide(0, 5); ++wide; ${result("wide.low")}`, 6n],
    "a uint128 field stepped by its prefix operator": [["struct Wrap { uint128 wide; };"], `Wrap wrap; wrap.wide = uint128(0, 5); ++wrap.wide; ${result("wrap.wide.low")}`, 6n],
    "a unary minus beside the binary one": [["struct Box { uint64 kept; uint64 operator-(const Box& o) const { return kept - o.kept; } uint64 operator-() const { return 3; } };"], `Box a; a.kept = 9; Box b; b.kept = 2; ${result("(a - b) * 10 + (-a)")}`, 73n],
    "a class with a binary star multiplied inside its own method": [["struct Box { uint64 kept; Box operator*(uint64 n) const { Box r; r.kept = kept * n; return r; } Box twice() const { return *this * 2; } };"], `Box a; a.kept = 3; ${result("a.twice().kept")}`, 6n],
    "a number stepped beside a class": [[], `uint64 n = 5; n++; ++n; uint8 small = 255; small++; ${result("n * 1000 + small")}`, 7000n],
    "a long chain of numbers": [[], `uint64 n = 1; ${result("n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n + n")}`, 40n],
    "a friend operator of two objects of one class": [["struct Box { uint64 kept; friend uint64 operator+(const Box& a, const Box& b) { return a.kept + b.kept; } };"], `Box a; a.kept = 5; Box b; b.kept = 6; ${result("a + b")}`, 11n],
    "a uint32 non-member result that wraps": [[], `OverEdgeU a; a.kept = 1; OverEdgeU b; b.kept = 2; ${result("(a + b) - 2")}`, 4294967295n, ["struct OverEdgeU { uint64 kept; };", "static uint32 operator+(const OverEdgeU& a, const OverEdgeU& b) { return 1; }"]],
    "a step operator's number result that wraps": [["struct Box { uint64 kept; uint32 operator++() { kept += 1; return 1; } uint32 operator++(int) { kept += 10; return 1; } };"], `Box box; box.kept = 0; uint64 got = (++box) - 2; uint64 more = (box++) - 2; ${result("(got == 4294967295 ? 1 : 2) * 1000 + (more == 4294967295 ? 1 : 2) * 100 + box.kept")}`, 1111n],
    "an operator result under an enclosing template": [["template <typename T> struct Neg { T kept; T operator-() const { return 1; } };", "template <typename T> struct Outer { Neg<T> neg; uint64 wrapped() const { return (-neg) - 2; } };"], `Outer<uint32> outer; ${result("outer.wrapped()")}`, 4294967295n],
    "a subscript result stepped as a class": [["struct Box { uint64 kept; Box& operator++() { kept += 1; return *this; } Box operator++(int) { Box old = *this; kept += 10; return old; } };", "struct Shelf { Box a; Box b; Box& operator[](uint64 i) { if (i == 0) return a; return b; } };"], `Shelf shelf; shelf.a.kept = 0; shelf.b.kept = 0; ++shelf[1]; shelf[1]++; ${result("shelf.a.kept * 100 + shelf.b.kept")}`, 11n],
    "a comparison operator that hands back a number": [["struct Box { uint64 kept; uint64 operator<(const Box& o) const { return 100; } };"], `Box a; a.kept = 1; Box b; b.kept = 2; ${result("(a < b) + 5")}`, 105n],
    "a minus on a class beside numbers": [["struct Box { uint64 kept; uint64 operator-(uint64 n) const { return kept - n; } uint64 operator-() const { return 3; } };"], `Box a; a.kept = 9; uint64 big = 4; ${result("(a - big) * 100 + (a - 2) * 10 + -a")}`, 573n],
    "a method that hands back *this, the star's own result further in": [["struct Box { uint64 pad; uint64 kept; uint64& operator*() { return kept; } Box& bump() { kept += 1; return *this; } };"], `Box box; box.pad = 3; box.kept = 5; box.bump().bump(); ${result("*box * 10 + box.pad")}`, 73n],
    "a struct a subscript hands back, its index run once": [["struct Pair { uint64 first; uint64 second; };", "struct Box { uint64 kept; Pair operator[](uint64 i) const { Pair p; p.first = i; p.second = i + 1; return p; } };", "static uint64 bump(uint64& n) { n += 1; return n; }"], `uint64 n = 0; Box box; ${result("box[bump(n)].second * 10 + n")}`, 21n],
    "a class template's own operator used in its method": [["template <typename T> struct Holder { T kept; T operator-() const { return 1; } uint64 wrapped() const { return (-(*this)) - 2; } };"], `Holder<uint32> h; ${result("h.wrapped()")}`, 4294967295n],
    "a uint128 beside a number on its left and right": [[], `uint128 x(0, 5); uint128 y = x * 3; uint128 z = x + y; ${result("y.low * 100 + z.low")}`, 1520n],
    "a struct a subscript hands back, read twice": [["struct Pair { uint64 first; uint64 second; };", "struct Box { uint64 kept; Pair operator[](uint64 i) const { Pair p; p.first = i; p.second = i + 1; return p; } };", "static uint64 bump(uint64& n) { n += 1; return n; }"], `uint64 n = 0; Box box; Pair got = box[bump(n)]; ${result("got.first * 100 + got.second * 10 + n")}`, 121n],
    "a class's own unary operator on *this": [["struct Box { uint64 kept; uint64 operator-() const { return 1; } bool operator!() { kept += 1; return true; } Box operator+(const Box& o) const { Box r; r.kept = kept + o.kept; return r; } uint64 own() const { return (-(*this)) + 10; } };"], `Box box; box.kept = 5; ${result("box.own()")}`, 11n],
    "a unary operator on a class in parentheses": [["struct Box { uint64 kept; uint64 operator-() const { return 1; } bool operator!() { kept += 1; return true; } Box operator+(const Box& o) const { Box r; r.kept = kept + o.kept; return r; } uint64 own() const { return (-(*this)) + 10; } };"], `Box box; box.kept = 5; ${result("(-(box)) * 10 + (!(box) ? 1 : 2)")}`, 11n],
    "a unary operator on what a binary operator hands back": [["struct Box { uint64 kept; uint64 operator-() const { return 1; } bool operator!() { kept += 1; return true; } Box operator+(const Box& o) const { Box r; r.kept = kept + o.kept; return r; } uint64 own() const { return (-(*this)) + 10; } };"], `Box a; a.kept = 5; Box b; b.kept = 6; ${result("-(a + b) + 20")}`, 21n],
    "a class's own subscript on *this": [["struct Box { uint64 a; uint64 b; uint64& operator[](uint64 i) { if (i == 0) return a; return b; } uint64 second() { return (*this)[1]; } };"], `Box box; box.a = 1; box.b = 2; ${result("box.second()")}`, 2n],
    "a unary operator on what a helper hands back": [["struct Box { uint64 kept; uint64 operator-() const { return 1; } bool operator!() { kept += 1; return true; } Box operator+(const Box& o) const { Box r; r.kept = kept + o.kept; return r; } uint64 own() const { return (-(*this)) + 10; } };", "static Box make(uint64 v) { Box b; b.kept = v; return b; }"], `${result("-make(5) + 30")}`, 31n],
    "a unary operator run for its effect": [["struct Box { uint64 kept; uint64 operator-() const { return 1; } bool operator!() { kept += 1; return true; } Box operator+(const Box& o) const { Box r; r.kept = kept + o.kept; return r; } uint64 own() const { return (-(*this)) + 10; } };"], `Box box; box.kept = 0; !(box); !box; ${result("box.kept")}`, 2n],
    "a subscript on a class in parentheses": [["struct Box { uint64 a; uint64 b; uint64& operator[](uint64 i) { if (i == 0) return a; return b; } uint64 second() { return (*this)[1]; } };"], `Box box; box.a = 1; box.b = 2; ${result("(box)[1] * 10 + (box)[0]")}`, 21n],
    "a subscript on what a helper hands back": [["struct Box { uint64 a; uint64 b; uint64& operator[](uint64 i) { if (i == 0) return a; return b; } uint64 second() { return (*this)[1]; } };", "static Box made(uint64 v) { Box b; b.a = 1; b.b = v; return b; }"], `${result("made(7)[1]")}`, 7n],
    "a minus on a number in parentheses and on a call": [["static sint64 neg(sint64 v) { return -v; }"], `uint64 n = 5; sint64 m = -(n); ${result("(uint64)(-(m)) * 10 + (uint64)(-neg(3))")}`, 53n],
    "a struct a subscript hands back, handed to a helper by reference": [["struct Pair { uint64 first; uint64 second; };", "struct Box { uint64 kept; Pair operator[](uint64 i) const { Pair p; p.first = i; p.second = i + 1; return p; } };", "static uint64 bump(uint64& n) { n += 1; return n; }", "static uint64 sum(const Pair& p) { return p.first + p.second; }"], `uint64 n = 0; Box box; ${result("sum(box[bump(n)]) * 10 + n")}`, 31n],
    "a struct a subscript hands back, handed to a helper by value": [["struct Pair { uint64 first; uint64 second; };", "struct Box { uint64 kept; Pair operator[](uint64 i) const { Pair p; p.first = i; p.second = i + 1; return p; } };", "static uint64 bump(uint64& n) { n += 1; return n; }", "static uint64 sum(Pair p) { return p.first + p.second; }"], `uint64 n = 0; Box box; ${result("sum(box[bump(n)]) * 10 + n")}`, 31n],
    "a struct a subscript hands back, assigned to an object": [["struct Pair { uint64 first; uint64 second; };", "struct Box { uint64 kept; Pair operator[](uint64 i) const { Pair p; p.first = i; p.second = i + 1; return p; } };", "static uint64 bump(uint64& n) { n += 1; return n; }"], `uint64 n = 0; Box box; Pair got; got = box[bump(n)]; ${result("got.second * 10 + n")}`, 21n],
    "a struct a subscript hands back, returned by a helper": [["struct Pair { uint64 first; uint64 second; };", "struct Box { uint64 kept; Pair operator[](uint64 i) const { Pair p; p.first = i; p.second = i + 1; return p; } };", "static uint64 bump(uint64& n) { n += 1; return n; }", "static Pair pass(const Box& box, uint64& n) { return box[bump(n)]; }"], `uint64 n = 0; Box box; Pair got = pass(box, n); ${result("got.second * 10 + n")}`, 21n],
    "a struct a subscript hands back, a field of a braced object": [["struct Pair { uint64 first; uint64 second; };", "struct Box { uint64 kept; Pair operator[](uint64 i) const { Pair p; p.first = i; p.second = i + 1; return p; } };", "static uint64 bump(uint64& n) { n += 1; return n; }", "struct Hold { Pair pair; uint64 spare; };"], `uint64 n = 0; Box box; Hold hold{box[bump(n)], 5}; ${result("hold.pair.second * 100 + hold.spare * 10 + n")}`, 251n],
    "a struct a subscript hands back, handed to a method": [["struct Pair { uint64 first; uint64 second; };", "struct Box { uint64 kept; Pair operator[](uint64 i) const { Pair p; p.first = i; p.second = i + 1; return p; } };", "static uint64 bump(uint64& n) { n += 1; return n; }", "struct Kit { uint64 kept; uint64 sum(const Pair& p) const { return p.first + p.second; } };"], `uint64 n = 0; Box box; Kit kit; ${result("kit.sum(box[bump(n)]) * 10 + n")}`, 31n],
    "a number a subscript hands back, in a condition and a loop bound": [["struct Nums { uint64 kept; uint64 operator[](uint64 i) const { return 3; } };", "static uint64 bump(uint64& n) { n += 1; return n; }"], `uint64 n = 0; Nums nums; uint64 total = 0; for (uint64 i = 0; i < nums[bump(n)]; i++) { total += 1; if (i == 5) break; } ${result("total * 100 + n")}`, 304n],
};

// two structs of one bare name, and no function where the bare name means the second one: each is found by its declaration, so its own fields and size are used.
const SHARED_NAMES: Rows = {
    "the fields of each": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };"], `Mine mine; mine.own.pad = 0; mine.own.kept = 0; mine.after = 5; Mine::Inner own; own.pad = 1; own.kept = 7; Inner out; out.kept = 3; ${result("own.kept * 100 + own.pad * 10 + out.kept")}`, 713n],
    "handed to a helper by reference": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };", "static uint64 see(const Mine::Inner& o) { return o.kept; }", "static uint64 look(const Inner& o) { return o.kept; }"], `Mine mine; mine.own.pad = 0; mine.own.kept = 0; mine.after = 5; Mine::Inner own; own.pad = 1; own.kept = 7; Inner out; out.kept = 3; ${result("see(own) * 10 + look(out)")}`, 73n],
    "handed to a helper by value": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };", "static uint64 see(Mine::Inner o) { return o.kept; }", "static uint64 look(Inner o) { return o.kept; }"], `Mine mine; mine.own.pad = 0; mine.own.kept = 0; mine.after = 5; Mine::Inner own; own.pad = 1; own.kept = 7; Inner out; out.kept = 3; ${result("see(own) * 10 + look(out)")}`, 73n],
    "returned by a helper": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };", "static Mine::Inner make() { Mine::Inner m; m.pad = 1; m.kept = 7; return m; }", "static Inner made() { Inner m; m.kept = 3; return m; }"], `Mine mine; mine.own.pad = 0; mine.own.kept = 0; mine.after = 5; Mine::Inner own; own.pad = 1; own.kept = 7; Inner out; out.kept = 3; Mine::Inner got = make(); Inner had = made(); ${result("got.kept * 100 + got.pad * 10 + had.kept")}`, 713n],
    "a field of its owner": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };"], `Mine mine; mine.own.pad = 0; mine.own.kept = 0; mine.after = 5; Mine::Inner own; own.pad = 1; own.kept = 7; Inner out; out.kept = 3; mine.own.kept = 7; mine.own.pad = 9; ${result("mine.own.kept * 100 + mine.own.pad * 10 + mine.after")}`, 795n],
    "an array of each": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };"], `Mine mine; mine.own.pad = 0; mine.own.kept = 0; mine.after = 5; Mine::Inner own; own.pad = 1; own.kept = 7; Inner out; out.kept = 3; Mine::Inner list[2]; list[1].kept = 7; list[1].pad = 9; list[0].kept = 1; list[0].pad = 2; Inner outs[2]; outs[0].kept = 4; outs[1].kept = 3; ${result("list[1].kept * 1000 + list[1].pad * 100 + list[0].kept * 10 + outs[1].kept")}`, 7913n],
    "the size of each": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };"], `${result("sizeof(Mine::Inner) * 100 + sizeof(Inner)")}`, 1608n],
    "copied": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };"], `Mine mine; mine.own.pad = 0; mine.own.kept = 0; mine.after = 5; Mine::Inner own; own.pad = 1; own.kept = 7; Inner out; out.kept = 3; Mine::Inner copy = own; Inner other = out; ${result("copy.kept * 100 + copy.pad * 10 + other.kept")}`, 713n],
    "built from braces": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };"], `Mine::Inner own{1, 7}; Inner out{3}; ${result("own.kept * 100 + own.pad * 10 + out.kept")}`, 713n],
    "assigned": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };"], `Mine mine; mine.own.pad = 0; mine.own.kept = 0; mine.after = 5; Mine::Inner own; own.pad = 1; own.kept = 7; Inner out; out.kept = 3; Mine::Inner copy; copy = own; Inner other; other = out; ${result("copy.kept * 100 + copy.pad * 10 + other.kept")}`, 713n],
    "handed to a method of another struct": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };", "struct Kit { uint64 k; uint64 see(const Mine::Inner& o) const { return o.kept; } uint64 look(const Inner& o) const { return o.kept; } };"], `Mine mine; mine.own.pad = 0; mine.own.kept = 0; mine.after = 5; Mine::Inner own; own.pad = 1; own.kept = 7; Inner out; out.kept = 3; Kit kit; ${result("kit.see(own) * 10 + kit.look(out)")}`, 73n],
    "the nested one written first": [["struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };", "struct Inner { uint64 kept; };", "static uint64 see(const Mine::Inner& o) { return o.kept; }", "static uint64 look(const Inner& o) { return o.kept; }"], `Mine mine; mine.own.pad = 0; mine.own.kept = 0; mine.after = 5; Mine::Inner own; own.pad = 1; own.kept = 7; Inner out; out.kept = 3; ${result("see(own) * 1000 + own.pad * 100 + look(out) * 10 + mine.after")}`, 7135n],
    "a field of another struct": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };", "struct Hold { Mine::Inner in; Inner out; uint64 after; };"], `Mine mine; mine.own.pad = 0; mine.own.kept = 0; mine.after = 5; Mine::Inner own; own.pad = 1; own.kept = 7; Inner out; out.kept = 3; Hold hold; hold.in.pad = 1; hold.in.kept = 7; hold.out.kept = 3; hold.after = 5; ${result("hold.in.kept * 1000 + hold.in.pad * 100 + hold.out.kept * 10 + hold.after")}`, 7135n],
    "the owner handed to a helper": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };", "static uint64 whole(const Mine& m) { return m.own.kept * 100 + m.own.pad * 10 + m.after; }"], `Mine mine; mine.own.pad = 0; mine.own.kept = 0; mine.after = 5; Mine::Inner own; own.pad = 1; own.kept = 7; Inner out; out.kept = 3; mine.own.kept = 7; mine.own.pad = 9; ${result("whole(mine)")}`, 795n],
    "compared field by field in a helper": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };", "static uint64 same(const Mine::Inner& a, const Mine::Inner& b) { return a.kept == b.kept && a.pad == b.pad ? 1 : 2; }"], `Mine mine; mine.own.pad = 0; mine.own.kept = 0; mine.after = 5; Mine::Inner own; own.pad = 1; own.kept = 7; Inner out; out.kept = 3; ${result("same(own, own) * 10 + same(own, mine.own)")}`, 12n],
    "the bare one has a default constructor": [["struct Inner { uint64 kept; Inner() { kept = 1; } };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };"], `Mine::Inner own{}; Inner out; ${result("own.kept * 100 + own.pad * 10 + out.kept")}`, 1n],
    "the bare one has a two-argument constructor": [["struct Inner { uint64 kept; Inner(uint64 a, uint64 b) { kept = a + b; } };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };"], `Mine::Inner own{5, 7}; Inner out(1, 2); ${result("own.kept * 100 + own.pad * 10 + out.kept")}`, 753n],
    "the bare one has a one-argument constructor": [["struct Inner { uint64 kept; Inner(uint64 a) { kept = a; } };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };"], `Mine::Inner one; one.pad = 5; one.kept = 7; Mine::Inner own = one; Inner out(3); ${result("own.kept * 100 + own.pad * 10 + out.kept")}`, 753n],
    "the bare one has a copy constructor": [["struct Inner { uint64 kept; Inner() { kept = 0; } Inner(const Inner& o) { kept = o.kept + 1; } };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };"], `Mine::Inner one; one.pad = 5; one.kept = 7; Mine::Inner own = one; Inner first; first.kept = 2; Inner out = first; ${result("own.kept * 100 + own.pad * 10 + out.kept")}`, 753n],
    "the bare one has a method, the owner is built": [["struct Inner { uint64 kept; uint64 pick() const { return kept; } };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };"], `Mine mine{}; Inner out; out.kept = 3; ${result("mine.own.kept * 1000 + mine.own.pad * 100 + mine.after * 10 + out.pick()")}`, 3n],
    "the bare one has a default constructor, the owner is built": [["struct Inner { uint64 kept; Inner() { kept = 1; } };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };"], `Mine mine{}; Inner out; ${result("mine.own.kept * 1000 + mine.own.pad * 100 + mine.after * 10 + out.kept")}`, 1n],
    "the bare one has a constructor, an array of the nested one": [["struct Inner { uint64 kept; Inner() { kept = 1; } };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };"], `Mine::Inner list[2]; list[0].pad = 0; list[0].kept = 0; list[1].pad = 5; list[1].kept = 7; Inner out; ${result("list[1].kept * 100 + list[1].pad * 10 + out.kept")}`, 751n],
    "the bare one has a constructor, the nested one handed by value": [["struct Inner { uint64 kept; Inner() { kept = 1; } Inner(const Inner& o) { kept = o.kept + 1; } };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };", "static uint64 see(Mine::Inner o) { return o.kept * 10 + o.pad; }"], `Mine::Inner own{5, 7}; Inner out; ${result("see(own) * 10 + out.kept")}`, 751n],
};

// a struct inside a nested struct is found under its owner's name, so its methods are picked and called as any other struct's.
const NESTED: Rows = {
    "nested in nested, value overloads": [["struct Outer { struct Inner { uint64 kept; uint64 one; uint64 two; uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; } }; Inner inner; };"], `uint8 small = 1; uint64 big = 1; Outer outer; ${result("outer.inner.pick(small) * 10 + outer.inner.pick(big)")}`, 12n],
    "nested in nested, reference overloads": [["struct Outer { struct Inner { uint64 kept; uint64 one; uint64 two; uint64& at(uint8 a) { return one; } uint64& at(uint64 a) { return two; } }; Inner inner; };"], `uint8 small = 1; uint64 big = 1; Outer outer; outer.inner.one = 0; outer.inner.two = 0; outer.inner.at(small) = 5; outer.inner.at(big) = 6; ${result("outer.inner.one * 10 + outer.inner.two")}`, 56n],
    "nested in nested, two calls in one expression": [["struct Outer { struct Inner { uint64 kept; uint64 one; uint64 two; Inner& take(uint64 a) { kept = a; return *this; } }; Inner inner; };"], `Outer outer; ${result("outer.inner.take(1).kept * 100 + outer.inner.take(2).kept")}`, 102n],
    "nested in nested, a method with a by-value struct": [["struct Pair { uint64 first; uint64 second; };", "struct Outer { struct Inner { uint64 kept; uint64 one; uint64 two; uint64 sum(Pair p) const { return p.first + p.second; } }; Inner inner; };"], `Pair pair; pair.first = 5; pair.second = 6; Outer outer; ${result("outer.inner.sum(pair)")}`, 11n],
    "nested in nested, called through a helper": [["struct Outer { struct Inner { uint64 kept; uint64 one; uint64 two; uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; } }; Inner inner; };", "static uint64 ask(const Outer::Inner& inner, uint8 a) { return inner.pick(a); }", "static uint64 ask(const Outer::Inner& inner, uint64 a) { return inner.pick(a); }"], `uint8 small = 1; uint64 big = 1; Outer outer; ${result("ask(outer.inner, small) * 10 + ask(outer.inner, big)")}`, 12n],
    "a struct nested in a class template": [["struct Pair { uint64 first; uint64 second; };", "template <typename T> struct Holder { struct Node { uint64 kept; Node& take(Pair p) { p.first = 9; kept = p.first; return *this; } }; Node node; };"], `Pair pair; pair.first = 5; pair.second = 6; Holder<uint64> h; h.node.kept = 1; ${result("h.node.take(pair).kept * 100 + pair.first")}`, 905n],
    "a nested struct reached through a derived class": [["struct Base { struct Inner { uint64 kept; Inner& take(uint8 a) { kept = 1; return *this; } Inner& take(uint64 a) { kept = 2; return *this; } }; Inner inner; };", "struct More : public Base { uint64 extra; };"], `uint8 small = 1; uint64 big = 1; More more; uint64 first = more.inner.take(small).kept; uint64 second = more.inner.take(big).kept; ${result("first * 10 + second")}`, 12n],
    "a struct nested in a class template, overloads": [["template <typename T> struct Holder { struct Node { uint64 kept; Node& take(uint8 a) { kept = 1; return *this; } Node& take(uint64 a) { kept = 2; return *this; } }; Node node; };"], `uint8 small = 1; uint64 big = 1; Holder<uint64> h; uint64 first = h.node.take(small).kept; uint64 second = h.node.take(big).kept; ${result("first * 10 + second")}`, 12n],
    "a nested struct named through its owner": [["struct Outer { struct Inner { uint64 kept; Inner& take(uint8 a) { kept = 1; return *this; } Inner& take(uint64 a) { kept = 2; return *this; } }; };"], `uint8 small = 1; uint64 big = 1; Outer::Inner inner; uint64 first = inner.take(small).kept; uint64 second = inner.take(big).kept; ${result("first * 10 + second")}`, 12n],
    "a struct nested three deep": [["struct Top { struct Mid { struct Inner { uint64 kept; Inner& take(uint8 a) { kept = 1; return *this; } Inner& take(uint64 a) { kept = 2; return *this; } }; Inner inner; }; Mid mid; };"], `uint8 small = 1; uint64 big = 1; Top top; uint64 first = top.mid.inner.take(small).kept; uint64 second = top.mid.inner.take(big).kept; ${result("first * 10 + second")}`, 12n],
    "a nested struct in an array field": [["struct Outer { struct Inner { uint64 kept; Inner& take(uint8 a) { kept = 1; return *this; } Inner& take(uint64 a) { kept = 2; return *this; } }; Inner inners[2]; };"], `uint8 small = 1; uint64 big = 1; Outer outer; uint64 first = outer.inners[1].take(small).kept; uint64 second = outer.inners[0].take(big).kept; ${result("first * 10 + second")}`, 12n],
    "a nested struct reached through a derived class, value overloads": [["struct Base { struct Inner { uint64 kept; uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; } }; Inner inner; };", "struct More : public Base { uint64 extra; };"], `uint8 small = 1; uint64 big = 1; More more; ${result("more.inner.pick(small) * 10 + more.inner.pick(big)")}`, 12n],
    "a written copy constructor, a method of a struct nested in a class template": [["struct Box { uint64 kept; Box(uint64 a) { kept = a * 2; } Box(const Box& other) { kept = other.kept + 1; } };", "template <typename T> struct Holder { struct Node { uint64 kept; Node& take(Box b) { kept = b.kept; return *this; } }; Node node; };"], `Box one(5); Holder<uint64> h; uint64 first = h.node.take(one).kept; uint64 second = h.node.take(Box(7)).kept; ${result("first * 100 + second")}`, 1114n],
    "a nested struct whose owner is named through an alias": [["struct Outer { struct Inner { uint64 kept; Inner& take(uint8 a) { kept = 1; return *this; } Inner& take(uint64 a) { kept = 2; return *this; } }; Inner inner; };", "typedef Outer Other;"], `uint8 small = 1; uint64 big = 1; Other other; uint64 first = other.inner.take(small).kept; uint64 second = other.inner.take(big).kept; ${result("first * 10 + second")}`, 12n],
};

const CONST_BOX = "struct Box { uint64 kept; uint64 list[2]; uint64 peek() const { return kept; } void poke() { kept += 5; } uint64& own() { return kept; } };";
const HOLDS_BOX = "struct Outer { Box inner; uint64 after; };";
const READS_BOX = "static uint64 read(const Box& b) { return b.kept; }";
const MADE = "Box made; made.kept = 7; made.list[0] = 0; made.list[1] = 3;";
const OTHER_BOX = "Box other; other.kept = 1; other.list[0] = 0; other.list[1] = 0;";
const WRITTEN = /cannot (assign to|modify) (const|read-only) /;
const NOT_CONST = (name: string) => new RegExp(`cannot call non-const method '${name}' on a read-only value`);
// how an object comes to be const, and the name it is then reached by.
const CONST_OBJECTS: Record<string, [setup: string, name: string]> = {
    "a const local": [`${MADE} const Box box = made;`, "box"],
    "a reference to const": [`${MADE} const Box& box = made;`, "box"],
    "a field of a const local": ["Outer made; made.inner.kept = 7; made.inner.list[0] = 0; made.inner.list[1] = 3; made.after = 0; const Outer outer = made;", "outer.inner"],
    "an element of a const array": [`${MADE} const Box boxes[2] = {made, made};`, "boxes[1]"],
    "a pointer to const": [`${MADE} const Box* held = &made;`, "(*held)"],
};
// the same object declared with no const: every write below goes through.
const PLAIN_OBJECTS: typeof CONST_OBJECTS = {
    "a plain local": [`${MADE} Box box = made;`, "box"],
    "a plain reference": [`${MADE} Box& box = made;`, "box"],
};
const CONST_READS: Record<string, [read: (object: string) => string, expected: bigint]> = {
    "a const method called": [(object) => `${object}.peek()`, 7n],
    "handed to a helper that reads it": [(object) => `read(${object})`, 7n],
    "a field and an element read": [(object) => `${object}.kept * 10 + ${object}.list[1]`, 73n],
};
// what writes the object, what refuses it on a const one, and what a plain one holds after it.
const CONST_WRITES: Record<string, [write: (object: string) => string, message: RegExp, expected: bigint]> = {
    "its field written": [(object) => `${object}.kept = 1;`, WRITTEN, 13n],
    "its field stepped": [(object) => `${object}.kept += 1;`, WRITTEN, 83n],
    "its field incremented": [(object) => `${object}.kept++;`, WRITTEN, 83n],
    "an element of its array written": [(object) => `${object}.list[1] = 1;`, WRITTEN, 71n],
    "a non-const method called": [(object) => `${object}.poke();`, NOT_CONST("Box::poke"), 123n],
    "the reference result of a non-const method written": [(object) => `${object}.own() = 1;`, NOT_CONST("Box::own"), 13n],
    "assigned whole": [(object) => `${OTHER_BOX} ${object} = other;`, WRITTEN, 10n],
};
const STATIC_IN = "struct Box { uint64 kept; static uint64 seven() { return 7; } uint64 ask() const { return seven() + kept; } };";
// `static` stands on the declaration in the class alone; the body written outside has to take it from there.
const STATIC_OUT = [
    "struct OverEdgeOut { uint64 kept; static uint64 seven(); uint64 ask() const; uint64 peek() const; void poke(); };",
    "uint64 OverEdgeOut::seven() { return 7; } uint64 OverEdgeOut::ask() const { return seven() + kept; } uint64 OverEdgeOut::peek() const { return kept; } void OverEdgeOut::poke() { kept += 5; }",
];
const STATIC_OUT_TEMPLATE = [
    "template <typename T> struct OverEdgeHold { T kept; static uint64 seven(); uint64 ask() const; void poke(); };",
    "template <typename T> uint64 OverEdgeHold<T>::seven() { return 7; } template <typename T> uint64 OverEdgeHold<T>::ask() const { return seven() + kept; } template <typename T> void OverEdgeHold<T>::poke() { kept += 5; }",
];
// a static and a non-static method of one name and one count, both written outside: each body takes the word from its own declaration.
const mixedStatics = (asks: string) => [
    "struct OverEdgeMix { uint64 kept; static uint64 pick(uint8 a); uint64 pick(uint64 a); uint64 ask() const; };",
    `uint64 OverEdgeMix::pick(uint8 a) { return 1; } uint64 OverEdgeMix::pick(uint64 a) { kept += 1; return 2; } uint64 OverEdgeMix::ask() const { ${asks} }`,
];
// a struct nested in a class template: its reference-returning methods are lowered in place, on a path of their own.
const nodeInHolder = (members: string, holder = "") => `template <typename T> struct Holder { struct Node { uint64 kept; ${members} }; Node node; uint64 own; ${holder} };`;
const LENDS_BOX = "static Box lend() { Box made; made.kept = 7; made.list[0] = 0; made.list[1] = 3; return made; }";
const CONST_MEMBERS = [CONST_BOX, HOLDS_BOX, READS_BOX];
const boxRead = CONST_READS["a field and an element read"][0];

// an object declared const is read as any other and never written; the word const changes nothing else.
const CONST_ROWS: Rows = {
    ...Object.fromEntries(Object.entries({ ...CONST_OBJECTS, ...PLAIN_OBJECTS }).flatMap(([object, [setup, name]]) => Object.entries(CONST_READS).map(([reading, [read, expected]]) => [`${object}, ${reading}`, [CONST_MEMBERS, `${setup} ${result(read(name))}`, expected]]))),
    ...Object.fromEntries(Object.entries(PLAIN_OBJECTS).flatMap(([object, [setup, name]]) => Object.entries(CONST_WRITES).map(([writing, [write, , expected]]) => [`${object}, ${writing}`, [CONST_MEMBERS, `${setup} ${write(name)} ${result(boxRead(name))}`, expected]]))),
    "a const number read": [[], `const uint64 n = 5; ${result("n + 1")}`, 6n],
    "a const number copied, the copy written": [[], `const uint64 n = 5; uint64 m = n; m += 1; ${result("m * 10 + n")}`, 65n],
    "a const local copied, the copy written": [[CONST_BOX], `${MADE} const Box box = made; Box copy = box; copy.poke(); ${result("copy.kept * 100 + box.kept")}`, 1207n],
    "the object a reference to const names, written by its own name": [[CONST_BOX], `${MADE} const Box& box = made; made.poke(); ${result("box.peek()")}`, 12n],
    "a reference to const of a field, the object written by its own name": [[CONST_BOX, HOLDS_BOX], `Outer outer; outer.inner.kept = 7; outer.after = 0; const Box& seen = outer.inner; outer.inner.poke(); ${result("seen.kept")}`, 12n],
    "a const local given by value to a helper that writes its copy": [[CONST_BOX, "static uint64 bump(Box b) { b.kept += 1; return b.kept; }"], `${MADE} const Box box = made; ${result("bump(box) * 100 + box.kept")}`, 807n],
    "a const local handed on to a method that reads it": [[CONST_BOX, "struct Use { uint64 kept; uint64 take(const Box& b) const { return b.peek() + b.list[1]; } };"], `${MADE} const Box box = made; Use use; use.kept = 0; ${result("use.take(box)")}`, 10n],
    "a const id, a limb read": [[], `const id who = id(5, 0, 0, 0); ${result("who.u64._0")}`, 5n],
    "a const wide number, its halves read": [[], `const uint128 wide(1, 5); ${result("wide.high * 10 + wide.low")}`, 15n],
    "a const array of numbers, its elements read": [[], `const uint64 list[2] = {5, 6}; ${result("list[0] * 10 + list[1]")}`, 56n],
    "a const reference to the state's data, read": [[], `state.mut().spare = 7; const StateData& seen = state.get(); ${result("seen.spare")}`, 7n],
    "a const method writes a local copy of its object": [["struct Good { uint64 kept; void poke() { kept += 5; } uint64 twice() const { Good mine = *this; mine.poke(); return mine.kept; } };"], `Good good; good.kept = 7; ${result("good.twice() * 100 + good.kept")}`, 1207n],
    "a const method writes a parameter taken by reference": [[CONST_BOX, "struct Good { uint64 kept; void feed(Box& other) const { other.poke(); other.kept += kept; } };"], `Good good; good.kept = 7; ${OTHER_BOX} good.feed(other); ${result("other.kept")}`, 13n],
    "a const method writes a local number": [["struct Good { uint64 kept; uint64 more() const { uint64 n = kept; n += 1; return n; } };"], `Good good; good.kept = 7; ${result("good.more()")}`, 8n],
    "a method writes after a const method of it ran": [["struct Good { uint64 kept; uint64 peek() const { return kept; } void grow() { kept = peek() + 1; kept += peek(); } };"], `Good good; good.kept = 7; good.grow(); ${result("good.kept")}`, 16n],
    "a const method calls a helper with its field": [["static uint64 twice(uint64 a) { return a * 2; }", "struct Good { uint64 kept; uint64 ask() const { return twice(kept); } };"], `Good good; good.kept = 7; ${result("good.ask()")}`, 14n],
    "a const method reads through a const sibling": [["struct Good { uint64 kept; uint64 peek() const { return kept; } uint64 ask() const { return peek() + this->peek(); } };"], `Good good; good.kept = 7; ${result("good.ask()")}`, 14n],
    "a method copies a parameter taken by reference to const and writes the copy": [[CONST_BOX, "struct Use { uint64 kept; uint64 take(const Box& b) const { Box mine = b; mine.poke(); return mine.kept; } };"], `${MADE} Use use; use.kept = 0; ${result("use.take(made) * 100 + made.kept")}`, 1207n],
    "a helper copies a parameter taken by reference to const and writes the copy": [[CONST_BOX, "static uint64 use(const Box& b) { Box mine = b; mine.poke(); return mine.kept; }"], `${MADE} ${result("use(made) * 100 + made.kept")}`, 1207n],
    "a helper binds such a parameter again and reads": [[CONST_BOX, "static uint64 use(const Box& b) { const Box& again = b; return again.peek(); }"], `${MADE} ${result("use(made)")}`, 7n],
    "a const method calls a static sibling": [[STATIC_IN], `Box box; box.kept = 1; ${result("box.ask()")}`, 8n],
    "a static method called on a const local": [[STATIC_IN], `Box made; made.kept = 1; const Box box = made; ${result("box.seven() + box.ask()")}`, 15n],
    "a static method named through its class from a const method": [["struct Box { uint64 kept; static uint64 seven() { return 7; } uint64 ask() const { return Box::seven() + kept; } };"], `Box box; box.kept = 1; ${result("box.ask()")}`, 8n],
    "a const method calls a static sibling written outside the class": [[], `OverEdgeOut box; box.kept = 1; ${result("box.ask()")}`, 8n, STATIC_OUT],
    "a static method written outside the class called on a const local": [[], `OverEdgeOut made; made.kept = 1; const OverEdgeOut box = made; ${result("box.seven() + box.ask() * 10 + box.peek() * 100")}`, 187n, STATIC_OUT],
    "a non-const method written outside the class called on a plain local": [[], `OverEdgeOut box; box.kept = 1; box.poke(); ${result("box.kept")}`, 6n, STATIC_OUT],
    "a class template, a const method calls a static sibling written outside": [[], `OverEdgeHold<uint64> hold; hold.kept = 1; ${result("hold.ask()")}`, 8n, STATIC_OUT_TEMPLATE],
    "a class template, a static method written outside called on a const local": [[], `OverEdgeHold<uint64> made; made.kept = 1; const OverEdgeHold<uint64> hold = made; ${result("hold.seven() + hold.ask() * 10")}`, 87n, STATIC_OUT_TEMPLATE],
    "a static method written outside beside a non-static one of its name": [[], `OverEdgeMix mix; mix.kept = 0; ${result("mix.ask() * 10 + mix.kept")}`, 10n, mixedStatics("uint8 small = 1; return pick(small);")],
    "a static method written outside whose declaration spells a type another way": [[], `OverEdgeAlias box; box.kept = 7; ${result("box.ask()")}`, 14n, ["typedef uint64 OverEdgeNum;", "struct OverEdgeAlias { uint64 kept; static uint64 twice(OverEdgeNum a); uint64 ask() const; };", "uint64 OverEdgeAlias::twice(uint64 a) { return a * 2; } uint64 OverEdgeAlias::ask() const { return twice(kept); }"]],
    "a static method written outside beside one of its name with another count": [[], `OverEdgeCount box; box.kept = 7; uint64 asked = box.ask(); ${result("asked * 100 + box.twice(1)")}`, 1508n, ["struct OverEdgeCount { uint64 kept; static uint64 twice(uint64 a, uint64 b); uint64 twice(uint64 a); uint64 ask() const; };", "uint64 OverEdgeCount::twice(uint64 a, uint64 b) { return a * 2 + b; } uint64 OverEdgeCount::twice(uint64 a) { kept += a; return kept; } uint64 OverEdgeCount::ask() const { return twice(kept, 1); }"]],
    "a method writes after a const method of a struct nested in a class template ran": [[nodeInHolder("const Node& me() const { return *this; }", "uint64 grow() { own = node.me().kept + 1; own += 1; return own; }")], `Holder<uint64> holder; holder.node.kept = 7; holder.own = 0; ${result("holder.grow()")}`, 9n],
    "a reference to const bound to a helper's result, read": [[CONST_BOX, LENDS_BOX], `const Box& box = lend(); ${result(boxRead("box"))}`, 73n],
    "a method writes after a const reference method of it ran": [["struct Good { uint64 kept; const uint64& seen() const { return kept; } void grow() { uint64 was = this->seen(); kept = was + 1; } };"], `Good good; good.kept = 7; good.grow(); ${result("good.kept")}`, 8n],
};

const SPOILS = (body: string) => `struct Bad { uint64 kept; uint64 list[2]; void poke() { kept += 5; } ${body} };`;
const ONE_BAD = "Bad bad; bad.kept = 7; bad.list[0] = 0; bad.list[1] = 0;";
const IN_CONST_METHOD = /cannot (assign to|modify) read-only '[^']*': 'spoil' is a const method/;
const CONST_REFUSALS: Record<string, [members: string[], body: string, message: RegExp, fileScope?: string[]]> = {
    ...Object.fromEntries(Object.entries(CONST_OBJECTS).flatMap(([object, [setup, name]]) => Object.entries(CONST_WRITES).map(([writing, [write, message]]) => [`${object}, ${writing}`, [CONST_MEMBERS, `${setup} ${write(name)} ${result(boxRead(name))}`, message]]))),
    "a const local handed to a helper that writes it": [[CONST_BOX, "static void write(Box& b) { b.kept = 1; }"], `${MADE} const Box box = made; write(box); ${result("box.kept")}`, /argument 1 to 'write' cannot bind to a non-const reference/],
    "a const number written": [[], `const uint64 n = 5; n = 6; ${result("n")}`, WRITTEN],
    "a reference to a const number written": [[], `locals.wide = 5; const uint64& n = locals.wide; n = 6; ${result("locals.wide")}`, WRITTEN],
    "a const id, a limb written": [[], `const id who = id(5, 0, 0, 0); who.u64._0 = 1; ${result("who.u64._0")}`, WRITTEN],
    "a const wide number, a half written": [[], `const uint128 wide(1, 5); wide.low = 1; ${result("wide.low")}`, WRITTEN],
    "a const array of numbers, an element written": [[], `const uint64 list[2] = {5, 6}; list[1] = 1; ${result("list[1]")}`, WRITTEN],
    "a const method writes its field": [[SPOILS("void spoil() const { kept = 9; }")], `${ONE_BAD} bad.spoil(); ${result("bad.kept")}`, IN_CONST_METHOD],
    "a const method writes its field through this": [[SPOILS("void spoil() const { this->kept = 9; }")], `${ONE_BAD} bad.spoil(); ${result("bad.kept")}`, IN_CONST_METHOD],
    "a const method steps its field": [[SPOILS("void spoil() const { kept++; }")], `${ONE_BAD} bad.spoil(); ${result("bad.kept")}`, IN_CONST_METHOD],
    "a const method writes an element of its array": [[SPOILS("void spoil() const { list[1] = 9; }")], `${ONE_BAD} bad.spoil(); ${result("bad.list[1]")}`, IN_CONST_METHOD],
    "a const method assigns its whole object": [[SPOILS("void spoil(const Bad& other) const { *this = other; }")], `${ONE_BAD} Bad other; other.kept = 1; other.list[0] = 0; other.list[1] = 0; bad.spoil(other); ${result("bad.kept")}`, IN_CONST_METHOD],
    "a const method that returns a reference writes its field": [[SPOILS("const uint64& spoil() const { kept = 9; return kept; }")], `${ONE_BAD} ${result("bad.spoil()")}`, IN_CONST_METHOD],
    "a const method of a class template writes its field": [["template <typename T> struct Hold { T kept; void spoil() const { kept = 9; } };"], `Hold<uint64> hold; hold.kept = 7; hold.spoil(); ${result("hold.kept")}`, IN_CONST_METHOD],
    "a const method calls a non-const sibling": [[SPOILS("uint64 spoil() const { poke(); return kept; }")], `${ONE_BAD} ${result("bad.spoil()")}`, NOT_CONST("Bad::poke")],
    "a const method calls a non-const sibling through this": [[SPOILS("uint64 spoil() const { this->poke(); return kept; }")], `${ONE_BAD} ${result("bad.spoil()")}`, NOT_CONST("Bad::poke")],
    "a const method calls a non-const method of its field": [[CONST_BOX, "struct Bad { Box inner; uint64 spoil() const { inner.poke(); return inner.kept; } };"], `Bad bad; bad.inner.kept = 7; ${result("bad.spoil()")}`, NOT_CONST("Box::poke")],
    "a helper writes its parameter taken by reference to const": [[CONST_BOX, "static uint64 use(const Box& b) { b.kept = 1; return b.kept; }"], `${MADE} ${result("use(made)")}`, WRITTEN],
    "a helper calls a non-const method on its parameter taken by reference to const": [[CONST_BOX, "static uint64 use(const Box& b) { b.poke(); return b.kept; }"], `${MADE} ${result("use(made)")}`, NOT_CONST("Box::poke")],
    "a helper calls a non-const method on its parameter taken by const value": [[CONST_BOX, "static uint64 use(const Box b) { b.poke(); return b.kept; }"], `${MADE} ${result("use(made)")}`, NOT_CONST("Box::poke")],
    "a helper binds its const parameter again and writes": [[CONST_BOX, "static uint64 use(const Box& b) { const Box& again = b; again.poke(); return again.kept; }"], `${MADE} ${result("use(made)")}`, NOT_CONST("Box::poke")],
    "a method writes its parameter taken by reference to const": [[CONST_BOX, "struct Use { uint64 kept; uint64 take(const Box& b) const { b.kept = 1; return b.kept; } };"], `${MADE} Use use; use.kept = 0; ${result("use.take(made)")}`, WRITTEN],
    "a method calls a non-const method on its parameter taken by reference to const": [[CONST_BOX, "struct Use { uint64 kept; uint64 take(const Box& b) const { b.poke(); return b.kept; } };"], `${MADE} Use use; use.kept = 0; ${result("use.take(made)")}`, NOT_CONST("Box::poke")],
    "a reference-returning method calls a non-const method on such a parameter": [[CONST_BOX, "struct Use { uint64 kept; uint64& take(const Box& b) { b.poke(); kept = b.kept; return kept; } };"], `${MADE} Use use; use.kept = 0; ${result("use.take(made)")}`, NOT_CONST("Box::poke")],
    "a method calls a non-const method on its parameter taken by const value": [[CONST_BOX, "struct Use { uint64 kept; uint64 take(const Box b) const { b.poke(); return b.kept; } };"], `${MADE} Use use; use.kept = 0; ${result("use.take(made)")}`, NOT_CONST("Box::poke")],
    "a method writes its number taken by const value": [["struct Use { uint64 kept; uint64 take(const uint64 n) const { n += 1; return n; } };"], `Use use; use.kept = 0; ${result("use.take(5)")}`, WRITTEN],
    "a non-const method written outside the class called on a const local": [[], `OverEdgeOut made; made.kept = 1; const OverEdgeOut box = made; box.poke(); ${result("box.kept")}`, NOT_CONST("OverEdgeOut::poke"), STATIC_OUT],
    "a const method written outside the class writes its field": [[], `OverEdgeOut box; box.kept = 1; ${result("box.bad()")}`, /cannot assign to read-only 'kept': 'bad' is a const method/, [STATIC_OUT[0].replace("void poke();", "void poke(); uint64 bad() const;"), `${STATIC_OUT[1]} uint64 OverEdgeOut::bad() const { kept = 9; return kept; }`]],
    "a const method written outside the class calls a non-const sibling": [[], `OverEdgeOut box; box.kept = 1; ${result("box.bad()")}`, NOT_CONST("OverEdgeOut::poke"), [STATIC_OUT[0].replace("void poke();", "void poke(); uint64 bad() const;"), `${STATIC_OUT[1]} uint64 OverEdgeOut::bad() const { poke(); return kept; }`]],
    "a class template, a non-const method written outside called on a const local": [[], `OverEdgeHold<uint64> made; made.kept = 1; const OverEdgeHold<uint64> hold = made; hold.poke(); ${result("hold.kept")}`, NOT_CONST("OverEdgeHold::poke"), STATIC_OUT_TEMPLATE],
    "a reference to const bound to a helper's result, a non-const method called": [[CONST_BOX, LENDS_BOX], `const Box& box = lend(); box.poke(); ${result("box.kept")}`, NOT_CONST("Box::poke")],
    "a pointer to const written through, named as the cause": [[CONST_BOX], `${MADE} const Box* held = &made; held->kept = 1; ${result("made.kept")}`, /cannot assign to read-only '[^']*': the pointer targets a const value/],
    "a pointer to const dereferenced and written, named as the cause": [[CONST_BOX], `${MADE} const Box* held = &made; (*held).kept = 1; ${result("made.kept")}`, /cannot assign to read-only '[^']*': the pointer targets a const value/],
    "a struct nested in a class template, its const method writes its field": [[nodeInHolder("const uint64& spoil() const { kept = 9; return kept; }")], `Holder<uint64> holder; holder.node.kept = 7; ${result("holder.node.spoil()")}`, IN_CONST_METHOD],
    "a struct nested in a class template, a non-const method called on its parameter taken by reference to const": [[CONST_BOX, nodeInHolder("uint64& take(const Box& b) { b.poke(); kept = b.kept; return kept; }")], `${MADE} Holder<uint64> holder; holder.node.kept = 0; ${result("holder.node.take(made)")}`, NOT_CONST("Box::poke")],
    "a function template calls a non-const method on its parameter taken by reference to const": [[CONST_BOX, "template <typename T> static uint64 use(const T& b) { b.poke(); return b.kept; }"], `${MADE} ${result("use(made)")}`, NOT_CONST("Box::poke")],
    "a file-scope function calls a non-const method on its parameter taken by reference to const": [[], `OverEdgeBoxed box; box.kept = 7; ${result("OverEdgeSpoil(box)")}`, NOT_CONST("OverEdgeBoxed::poke"), ["struct OverEdgeBoxed { uint64 kept; void poke() { kept += 5; } };", "static uint64 OverEdgeSpoil(const OverEdgeBoxed& b) { b.poke(); return b.kept; }"]],
};

const NARROW_BOX = "struct Box { uint64 kept; uint32 half; };";
// a reference local to a number holds the number's address: it is read, written and stepped through it, at the number's own width.
const NUMBER_REFERENCES: Rows = {
    "named as a constant of the header, read": [[], `locals.wide = 5; uint64& n = locals.wide; locals.wide = 6; ${result("n")}`, 6n],
    "read": [[], `locals.wide = 5; uint64& seen = locals.wide; locals.wide = 6; ${result("seen")}`, 6n],
    "to const, named as a constant of the header, read": [[], `locals.wide = 5; const uint64& n = locals.wide; locals.wide = 6; ${result("n")}`, 6n],
    "to const, read": [[], `locals.wide = 5; const uint64& seen = locals.wide; locals.wide = 6; ${result("seen")}`, 6n],
    "to const, in arithmetic": [[], `locals.wide = 5; const uint64& seen = locals.wide; locals.wide = 6; ${result("seen * 10 + seen")}`, 66n],
    "to const of a field, read": [[NARROW_BOX], `Box box; box.kept = 7; box.half = 3; const uint64& seen = box.kept; box.kept = 9; ${result("seen")}`, 9n],
    "to const of a narrow field, one added": [[NARROW_BOX], `Box box; box.kept = 7; box.half = 0xFFFFFFFF; const uint32& seen = box.half; ${result("seen + 1")}`, 0n],
    "to a narrow field, one added": [[NARROW_BOX], `Box box; box.kept = 7; box.half = 0xFFFFFFFF; uint32& seen = box.half; ${result("seen + 1")}`, 0n],
    "to const, given to a helper": [["static uint64 twice(uint64 a) { return a * 2; }"], `locals.wide = 5; const uint64& seen = locals.wide; locals.wide = 6; ${result("twice(seen)")}`, 12n],
    "to const, given to a helper by reference to const": [["static uint64 twice(const uint64& a) { return a * 2; }"], `locals.wide = 5; const uint64& seen = locals.wide; locals.wide = 6; ${result("twice(seen)")}`, 12n],
    "to const, compared": [[], `locals.wide = 5; const uint64& seen = locals.wide; locals.wide = 6; ${result("seen == 6 ? 7 : 3")}`, 7n],
    "to const of a signed field, read": [["struct Neg { sint32 low; sint32 pad; };"], `Neg neg; neg.low = -2; neg.pad = 0; const sint32& seen = neg.low; ${result("(uint64)(seen + 5)")}`, 3n],
    "to const of an element of an array, read": [[], `uint64 list[2] = {5, 6}; const uint64& seen = list[1]; list[1] = 9; ${result("seen")}`, 9n],
    "a reference to a const id, a limb read": [[], `id who = id(5, 0, 0, 0); const id& seen = who; who.u64._0 = 9; ${result("seen.u64._0")}`, 9n],
    "to const, copied and the copy stepped": [[], `locals.wide = 5; const uint64& seen = locals.wide; uint64 copy = seen; copy += 1; ${result("copy * 10 + seen")}`, 65n],
    "a reference to const of a struct, a field given to a helper": [[NARROW_BOX, "static uint64 twice(uint64 a) { return a * 2; }"], `Box box; box.kept = 7; box.half = 3; const Box& seen = box; ${result("twice(seen.kept) + seen.half")}`, 17n],
    "written": [[], `locals.wide = 5; uint64& seen = locals.wide; seen = 6; ${result("locals.wide")}`, 6n],
    "stepped": [[], `locals.wide = 5; uint64& seen = locals.wide; seen += 2; ${result("locals.wide")}`, 7n],
    "incremented": [[], `locals.wide = 5; uint64& seen = locals.wide; seen++; ${result("locals.wide")}`, 6n],
    "incremented as a value": [[], `locals.wide = 5; uint64& seen = locals.wide; uint64 now = ++seen; ${result("now * 10 + locals.wide")}`, 66n],
    "incremented after as a value": [[], `locals.wide = 5; uint64& seen = locals.wide; uint64 was = seen++; ${result("was * 10 + locals.wide")}`, 56n],
    "read and written in one statement": [[], `locals.wide = 5; uint64& seen = locals.wide; seen = seen + 1; ${result("locals.wide * 10 + seen")}`, 66n],
    "to a narrow field, stepped past its width": [[NARROW_BOX], `Box box; box.kept = 7; box.half = 0xFFFFFFFF; uint32& seen = box.half; seen += 1; ${result("box.half + box.kept")}`, 7n],
    "to a narrow field, written, its neighbour kept": [["struct Two { uint32 a; uint32 b; };"], `Two two; two.a = 1; two.b = 2; uint32& seen = two.a; seen = 0xFFFFFFFF; ${result("two.b * 10 + (two.a == 0xFFFFFFFF ? 1 : 0)")}`, 21n],
    "given to a helper that writes it": [["static void bump(uint64& a) { a += 1; }"], `locals.wide = 5; uint64& seen = locals.wide; bump(seen); ${result("locals.wide * 10 + seen")}`, 66n],
    "a condition": [[], `locals.wide = 5; uint64& seen = locals.wide; locals.wide = 6; state.mut().result = 3; if (seen == 6) { state.mut().result = 7; }`, 7n],
    "a loop bound": [[], `locals.wide = 3; uint64& seen = locals.wide; uint64 total = 0; for (uint64 i = 0; i < seen; i++) { total += i + 1; } ${result("total")}`, 6n],
    "an index": [[], `uint64 list[2] = {5, 6}; locals.wide = 1; uint64& seen = locals.wide; ${result("list[seen]")}`, 6n],
    "an argument of a method": [["struct Use { uint64 kept; uint64 twice(uint64 a) const { return a * 2 + kept; } };"], `Use use; use.kept = 1; locals.wide = 5; uint64& seen = locals.wide; locals.wide = 6; ${result("use.twice(seen)")}`, 13n],
    "to a signed field, negated": [["struct Neg { sint64 low; sint64 pad; };"], `Neg neg; neg.low = -2; neg.pad = 0; sint64& seen = neg.low; ${result("(uint64)(-seen + 7)")}`, 9n],
    "tested with not": [[], `locals.wide = 5; uint64& seen = locals.wide; ${result("!seen ? 7 : 3")}`, 3n],
    "cast down": [[], `locals.wide = 0x1FF; uint64& seen = locals.wide; ${result("(uint8)seen")}`, 255n],
    "the right side of a step": [[], `locals.wide = 5; uint64& seen = locals.wide; locals.wide = 6; uint64 total = 1; total += seen; ${result("total")}`, 7n],
    "to a signed byte, read": [["struct Tiny { sint8 low; sint8 pad; };"], `Tiny tiny; tiny.low = -2; tiny.pad = 0; sint8& seen = tiny.low; ${result("(uint64)(seen + 5)")}`, 3n],
    "to a bool, chosen on": [["struct Flags { bool on; bool off; };"], `Flags flags; flags.on = true; flags.off = false; bool& seen = flags.on; ${result("seen ? 7 : 3")}`, 7n],
    "to a bool, given to overloads": [["struct Flags { bool on; bool off; };", "static uint64 pick(bool a) { return 1; }", "static uint64 pick(uint64 a) { return 2; }"], `Flags flags; flags.on = true; flags.off = false; bool& seen = flags.on; ${result("pick(seen)")}`, 1n],
    "to a field of the state, written and read": [[], `uint64& seen = state.mut().spare; seen = 7; ${result("state.get().spare + seen")}`, 14n],
    "declared with auto": [[], `locals.wide = 5; auto& seen = locals.wide; locals.wide = 6; ${result("seen")}`, 6n],
    "in a helper": [[NARROW_BOX, "static uint64 use(Box& b) { uint64& seen = b.kept; b.kept = 9; return seen; }"], `Box box; box.kept = 7; box.half = 0; ${result("use(box)")}`, 9n],
    "in a method": [["struct Good { uint64 kept; uint64 ask() { uint64& seen = kept; kept = 9; return seen; } };"], `Good good; good.kept = 7; ${result("good.ask()")}`, 9n],
    "in a method, named as a static constant of its class": [["struct Good { static constexpr uint64 LIMIT = 4; uint64 kept; uint64 ask() { uint64& LIMIT = kept; kept = 9; return LIMIT; } };"], `Good good; good.kept = 7; ${result("good.ask()")}`, 9n],
    "named as a static constant of the contract": [["static constexpr uint64 LIMIT = 4;"], `locals.wide = 5; uint64& LIMIT = locals.wide; locals.wide = 6; ${result("LIMIT")}`, 6n],
    "in a method of a class template, named as a static constant of its class": [["template <typename T> struct Hold { static constexpr uint64 LIMIT = 4; T kept; uint64 ask() { T& LIMIT = kept; kept = 9; return LIMIT; } };"], `Hold<uint64> hold; hold.kept = 7; ${result("hold.ask()")}`, 9n],
    "in a method of a class template": [["template <typename T, uint64 L> struct Hold { T kept; uint64 ask() { T& seen = kept; kept = 9; return seen + L; } };"], `Hold<uint64, 3> hold; hold.kept = 7; ${result("hold.ask()")}`, 12n],
    "in a method that returns a reference": [["struct Good { uint64 kept; uint64 other; uint64& ask() { uint64& seen = kept; other = seen + 1; return other; } };"], `Good good; good.kept = 7; good.other = 0; ${result("good.ask()")}`, 8n],
    "a reference parameter bound again": [["static uint64 use(uint64& a) { uint64& again = a; a = 9; return again; }"], `locals.wide = 5; ${result("use(locals.wide)")}`, 9n],
    "a pointer to a number read": [[], `locals.wide = 5; uint64* held = &locals.wide; locals.wide = 6; ${result("*held")}`, 6n],
    "its address taken": [[], `locals.wide = 5; uint64& seen = locals.wide; uint64* held = &seen; locals.wide = 6; ${result("*held")}`, 6n],
    "bound to another reference": [[], `locals.wide = 5; uint64& seen = locals.wide; uint64& again = seen; locals.wide = 6; ${result("again")}`, 6n],
    "an arm of a choice": [[], `locals.wide = 5; uint64& seen = locals.wide; locals.wide = 6; uint8 small = 1; ${result("small == 1 ? seen : 3")}`, 6n],
    "to an enum, given to overloads": [["enum Color : uint8 { RED, GREEN };", "struct Paint { Color tone; uint8 pad; };", "static uint64 pick(Color a) { return 1; }", "static uint64 pick(uint64 a) { return 2; }"], `Paint paint; paint.tone = GREEN; paint.pad = 0; Color& seen = paint.tone; ${result("pick(seen) * 10 + (seen == GREEN ? 1 : 0)")}`, 11n],
    "to a signed field, compared with zero": [["struct Neg { sint64 low; sint64 pad; };"], `Neg neg; neg.low = -2; neg.pad = 0; sint64& seen = neg.low; ${result("seen < 0 ? 7 : 3")}`, 7n],
    "to a signed field, shifted": [["struct Neg { sint64 low; sint64 pad; };"], `Neg neg; neg.low = -2; neg.pad = 0; sint64& seen = neg.low; ${result("(uint64)(seen >> 1)")}`, 18446744073709551615n],
    "to a signed field, divided": [["struct Neg { sint64 low; sint64 pad; };"], `Neg neg; neg.low = -2; neg.pad = 0; sint64& seen = neg.low; ${result("(uint64)(seen / 2)")}`, 18446744073709551615n],
    "to a narrow field, divided": [[NARROW_BOX], `Box box; box.kept = 7; box.half = 0xFFFFFFFF; uint32& seen = box.half; ${result("seen / 2 + seen")}`, 2147483646n],
    "to a narrow field, given to overloads": [[NARROW_BOX, "static uint64 pick(uint32 a) { return 1; }", "static uint64 pick(uint64 a) { return 2; }"], `Box box; box.kept = 7; box.half = 3; uint32& seen = box.half; ${result("pick(seen)")}`, 1n],
    "to an element of an array, stepped": [[], `uint64 list[2] = {5, 6}; uint64& seen = list[1]; seen += 3; ${result("list[1] * 10 + seen")}`, 99n],
    "two references added": [[NARROW_BOX], `locals.wide = 5; uint64& seen = locals.wide; Box box; box.kept = 7; box.half = 0; uint64& other = box.kept; ${result("seen + other")}`, 12n],
    "given by value to a helper that writes its copy": [["static uint64 grow(uint64 a) { a += 1; return a; }"], `locals.wide = 5; uint64& seen = locals.wide; ${result("grow(seen) * 10 + seen")}`, 65n],
    "stored in a field": [[NARROW_BOX], `locals.wide = 5; uint64& seen = locals.wide; locals.wide = 6; Box box; box.kept = seen; box.half = 0; ${result("box.kept")}`, 6n],
    "a reference to a wide number, a half read": [[], `uint128 wide(1, 5); uint128& seen = wide; ${result("seen.high * 10 + seen.low")}`, 15n],
    "in a braced list": [["struct Pair { uint64 first; uint64 second; };"], `locals.wide = 5; uint64& seen = locals.wide; locals.wide = 6; Pair pair = {seen, 1}; ${result("pair.first * 10 + pair.second")}`, 61n],
    "what a pointer names, stepped": [[], `uint64 list[2] = {5, 9}; uint64* p = &list[0]; *p += 1; ${result("list[0] * 10 + *p")}`, 66n],
    "what a pointer names, incremented": [[], `uint64 list[2] = {5, 9}; uint64* p = &list[0]; (*p)++; ${result("list[0] * 10 + *p")}`, 66n],
    "a pointer local indexed": [[], `uint64 list[2] = {5, 9}; uint64* p = &list[0]; ${result("p[1]")}`, 9n],
    "what a pointer to a narrow field names, incremented": [["struct Two { uint32 a; uint32 b; };"], `Two two; two.a = 0xFFFFFFFF; two.b = 2; uint32* p = &two.a; (*p)++; ${result("two.a * 10 + two.b")}`, 2n],
    "a number local incremented": [[], `uint8 small = 255; small++; uint64 big = 5; big++; ++big; big--; ${result("small * 10 + big")}`, 6n],
    "a number parameter incremented": [["static uint64 grow(uint8 a) { a++; return a; }"], `${result("grow(255)")}`, 0n],
    "a number local set and stepped": [[], `uint32 half = 0xFFFFFFFF; half += 2; uint64 big = 5; big = half + big; ${result("big")}`, 6n],
};
// a pointer variable holds an address of its own: setting it again, moving it or stepping it changes the variable, never what it names.
const POINTER_VARIABLES: Rows = {
    "set again to an address": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; p = &list[1]; ${result("*p * 10 + list[0]")}`, 95n],
    "set to another pointer": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = &list[1]; p = q; ${result("*p * 10 + list[0]")}`, 95n],
    "moved by a step": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; p += 1; ${result("*p * 10 + list[0]")}`, 95n],
    "moved back by a step": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[2]; p -= 2; ${result("*p * 10 + list[2]")}`, 52n],
    "set to itself and one": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; p = p + 1; ${result("*p * 10 + list[0]")}`, 95n],
    "incremented": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; p++; ${result("*p * 10 + list[0]")}`, 95n],
    "incremented before": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; ++p; ${result("*p * 10 + list[0]")}`, 95n],
    "decremented": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[1]; p--; ${result("*p * 10 + list[1]")}`, 59n],
    "decremented before": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[1]; --p; ${result("*p * 10 + list[1]")}`, 59n],
    "incremented after, as a value": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = p++; ${result("*q * 10 + *p")}`, 59n],
    "incremented before, as a value": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = ++p; ${result("*q * 10 + *p")}`, 99n],
    "read and incremented in one": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64 got = *p++; ${result("got * 10 + *p")}`, 59n],
    "over narrow numbers": [[], `uint32 narrow[3] = {1, 2, 3}; uint32* p = &narrow[0]; p += 2; uint32* q = &narrow[0]; q++; ${result("*p * 10 + *q")}`, 32n],
    "over structs": [["struct Pair { uint64 first; uint64 second; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Pair* p = &pairs[0]; p++; ${result("p->first * 10 + p->second")}`, 78n],
    "a parameter set again": [["static uint64 pick(uint64* p, uint64* q) { p = q; return *p; }"], `uint64 list[3] = {5, 9, 2}; ${result("pick(&list[0], &list[1]) * 10 + list[0]")}`, 95n],
    "a parameter incremented": [["static uint64 second(uint64* p) { p++; return *p; }"], `uint64 list[3] = {5, 9, 2}; ${result("second(&list[0]) * 10 + list[0]")}`, 95n],
    "a parameter moved by a step": [["static uint64 third(uint64* p) { p += 2; return *p; }"], `uint64 list[3] = {5, 9, 2}; ${result("third(&list[0]) * 10 + list[0]")}`, 25n],
    "a parameter moved, the caller's pointer kept": [["static void walk(uint64* p) { p++; *p = 7; }"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; walk(p); ${result("*p * 10 + list[1]")}`, 57n],
    "a loop from a pointer to an end": [[], `uint64 list[3] = {5, 9, 2}; uint64 total = 0; uint64* stop = &list[0]; stop += 3; for (uint64* p = &list[0]; p != stop; p++) { total += *p; } ${result("total")}`, 16n],
    "set to null and tested": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; p = NULL; ${result("p == NULL ? 7 : 3")}`, 7n],
    "written through after it is set again": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; p = &list[1]; *p = 4; ${result("list[0] * 10 + list[1]")}`, 54n],
    "a pointer to const set again": [[], `uint64 list[3] = {5, 9, 2}; const uint64* p = &list[0]; p = &list[1]; ${result("*p * 10 + list[0]")}`, 95n],
    "the distance between two pointers": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = &list[2]; ${result("q - p")}`, 2n],
    "two pointers compared": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = &list[2]; ${result("(p < q ? 10 : 20) + (p == q ? 1 : 2)")}`, 12n],
    "an array given for a pointer, incremented": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = list; p++; ${result("*p * 10 + list[0]")}`, 95n],
    "set again to an array": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[2]; p = list; ${result("*p * 10 + list[2]")}`, 52n],
    "in a method": [["struct Walk { uint64 list[2]; uint64 second() { uint64* p = &list[0]; p++; return *p * 10 + list[0]; } };"], `Walk walk; walk.list[0] = 5; walk.list[1] = 9; ${result("walk.second()")}`, 95n],
    "indexed after it is incremented": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; p++; ${result("p[1] * 10 + p[0]")}`, 29n],
    "a pointer to bytes moved over a number": [[], `uint64 list[3] = {5, 9, 2}; uint8* bytes = (uint8*)&list[0]; bytes += 8; ${result("*(uint64*)bytes * 10 + list[0]")}`, 95n],
    "set again inside a branch": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint8 small = 1; if (small == 1) { p = &list[2]; } ${result("*p * 10 + list[0]")}`, 25n],
    "set again to itself and a number local": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64 by = 2; p = p + by; ${result("*p * 10 + list[0]")}`, 25n],
    "moved by a number local": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64 by = 2; p += by; ${result("*p * 10 + list[0]")}`, 25n],
    "a pointer local bound to a parameter and moved": [["static uint64 walk(uint64* p) { uint64* q = p; q += 2; return *q; }"], `uint64 list[3] = {5, 9, 2}; ${result("walk(&list[0]) * 10 + list[0]")}`, 25n],
    "what a pointer names stepped": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; *p += 1; ${result("list[0] * 10 + *p")}`, 66n],
    "what a pointer names incremented": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; (*p)++; ${result("list[0] * 10 + *p")}`, 66n],
    "what a pointer names written": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; *p = 4; ${result("list[0] * 10 + *p")}`, 44n],
    "a pointer local indexed and written": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; p[1] = 4; ${result("list[1] * 10 + p[0]")}`, 45n],
    "written through and incremented in one": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; *p++ = 4; ${result("list[0] * 100 + *p * 10 + list[2]")}`, 492n],
    "incremented before and read in one": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64 got = *++p; ${result("got * 10 + *p")}`, 99n],
    "a loop that reads and increments in one": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64 total = 0; for (uint64 i = 0; i < 3; i++) { total += *p++; } ${result("total")}`, 16n],
    "stepped through and incremented in one": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; *p++ += 1; ${result("list[0] * 100 + *p * 10 + list[2]")}`, 692n],
    "a moved pointer compared": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = &list[1]; ${result("(p + 1 == q ? 10 : 20) + (q - 1 == p ? 1 : 2)")}`, 11n],
    "a moved pointer less the pointer": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; ${result("(p + 2) - p")}`, 2n],
    "two addresses apart": [[], `uint64 list[3] = {5, 9, 2}; ${result("&list[2] - &list[0]")}`, 2n],
    "a number and a pointer": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = 1 + p; ${result("*q * 10 + list[0]")}`, 95n],
    "a choice between two pointers read through": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = &list[1]; uint8 small = 1; ${result("*(small == 1 ? q : p)")}`, 9n],
    "two pointers over structs apart": [["struct Pair { uint64 first; uint64 second; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Pair* p = &pairs[0]; Pair* q = &pairs[1]; ${result("q - p")}`, 1n],
    "two pointers over narrow numbers apart": [[], `uint32 narrow[3] = {1, 2, 3}; uint32* p = &narrow[0]; uint32* q = &narrow[2]; ${result("q - p")}`, 2n],
    "the earlier pointer less the later": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = &list[2]; sint64 gap = p - q; ${result("gap + 5")}`, 3n],
    "moved by the distance to another": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = &list[2]; p += q - p; ${result("*p * 10 + list[0]")}`, 25n],
    "two parameters apart": [["static uint64 apart(uint64* a, uint64* b) { return b - a; }"], `uint64 list[3] = {5, 9, 2}; ${result("apart(&list[0], &list[2])")}`, 2n],
    "set to itself less one": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[2]; p = p - 1; ${result("*p * 10 + list[2]")}`, 92n],
    "tested against null": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; ${result("(p != NULL ? 10 : 20) + (p == NULL ? 1 : 2)")}`, 12n],
    "set again to a choice between two addresses": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint8 small = 1; p = small == 1 ? &list[1] : &list[2]; ${result("*p * 10 + list[0]")}`, 95n],
    "declared from a choice between a pointer and an address": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint8 small = 2; uint64* q = small == 1 ? p : &list[2]; ${result("*q * 10 + list[0]")}`, 25n],
    "a loop until a pointer meets another": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* stop = p + 3; uint64 total = 0; while (p != stop) { total += *p; ++p; } ${result("total")}`, 16n],
    "indexed back after it is moved": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; p += 2; ${result("p[-1] * 10 + p[0]")}`, 92n],
    "two pointers swapped": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = &list[2]; uint64* held = p; p = q; q = held; ${result("*p * 10 + *q")}`, 25n],
    "a method that walks a pointer parameter": [["struct Walk { uint64 sum(uint64* p, uint64 count) { uint64 total = 0; for (uint64 i = 0; i < count; i++) { total += *p; p++; } return total; } };"], `uint64 list[3] = {5, 9, 2}; Walk walk; ${result("walk.sum(&list[0], 3)")}`, 16n],
    "a parameter to const incremented": [["static uint64 second(const uint64* p) { p++; return *p; }"], `uint64 list[3] = {5, 9, 2}; ${result("second(&list[0]) * 10 + list[0]")}`, 95n],
    "a pointer field moved by a step": [["struct Hold { uint64* ptr; uint64 pad; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.ptr += 1; ${result("hold.ptr == &list[1] ? 7 : 3")}`, 7n],
    "a pointer decremented after, as a value": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[1]; uint64* q = p--; ${result("*q * 10 + *p")}`, 95n],
    "the address of an element and one": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0] + 1; ${result("*p * 10 + list[0]")}`, 95n],
    "a pointer moved inside a call argument": [["static uint64 read(uint64* p) { return *p; }"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; ${result("read(p + 2) * 10 + read(p)")}`, 25n],
    "a pointer incremented inside a call argument": [["static uint64 read(uint64* p) { return *p; }"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; ${result("read(p++) * 10 + *p")}`, 59n],
    "null given for a pointer parameter": [["static uint64 isNull(uint64* p) { return p == NULL ? 7 : 3; }"], `${result("isNull(NULL) * 10 + isNull(nullptr)")}`, 77n],
    "a choice between two pointers given for a parameter": [["static uint64 read(uint64* p) { return *p; }"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = &list[1]; uint8 small = 1; ${result("read(small == 1 ? q : p) * 10 + read(small == 2 ? q : p)")}`, 95n],
    "a pointer incremented inside a method's argument": [["struct Walk { uint64 read(uint64* p) { return *p; } };"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; Walk walk; ${result("walk.read(p++) * 10 + *p")}`, 59n],
    "a pointer incremented before inside a call argument": [["static uint64 read(uint64* p) { return *p; }"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; ${result("read(++p) * 10 + *p")}`, 99n],
    "a choice between two pointers written through": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = &list[1]; uint8 small = 1; *(small == 1 ? q : p) = 4; ${result("list[0] * 10 + list[1]")}`, 54n],
    "null given for a method's pointer parameter": [["struct Walk { uint64 isNull(uint64* p) { return p == NULL ? 7 : 3; } };"], `Walk walk; ${result("walk.isNull(NULL) * 10 + walk.isNull(nullptr)")}`, 77n],
    "a choice between a pointer and null given for a parameter": [["static uint64 isNull(uint64* p) { return p == NULL ? 7 : 3; }"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint8 small = 1; ${result("isNull(small == 1 ? p : NULL) * 10 + isNull(small == 2 ? p : NULL)")}`, 37n],
    "a pointer result kept": [["static uint64* pass(uint64* p) { return p; }"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = pass(p + 2); ${result("*q * 10 + *p")}`, 25n],
    "in parentheses, incremented": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; (p)++; ${result("*p * 10 + list[0]")}`, 95n],
    "in parentheses, set again": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; (p) = &list[1]; ${result("*p * 10 + list[0]")}`, 95n],
    "a number local that hides a pointer parameter": [["static uint64 shadow(uint64* p) { uint64 total = *p; { uint64 p = 5; p++; total += p; } return total; }"], `uint64 list[3] = {5, 9, 2}; ${result("shadow(&list[0])")}`, 11n],
    "a choice between null and a pointer read through": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint8 small = 1; ${result("*(small == 2 ? NULL : p)")}`, 5n],
    "a distance and one": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = &list[2]; ${result("(q - p) + 1")}`, 3n],
    "the address of an element read through": [[], `uint64 list[3] = {5, 9, 2}; ${result("*&list[1] * 10 + *(&list[0])")}`, 95n],
    "the address of a field read through": [[], `locals.wide = 6; ${result("*&locals.wide")}`, 6n],
    "a pointer to nothing moved by bytes": [[], `uint64 list[3] = {5, 9, 2}; void* raw = &list[0]; raw = (uint8*)raw + 8; ${result("*(uint64*)raw * 10 + list[0]")}`, 95n],
    "moved by a call that runs once": [["static uint64 bump(uint64& n) { n += 1; return 1; }"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; locals.wide = 5; uint64* q = p + bump(locals.wide); ${result("*q * 10 + locals.wide")}`, 96n],
    "stepped by a call that runs once": [["static uint64 bump(uint64& n) { n += 1; return 1; }"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; locals.wide = 5; p += bump(locals.wide); ${result("*p * 10 + locals.wide")}`, 96n],
    "a pointer moved by a call compared": [["static uint64 bump(uint64& n) { n += 1; return 1; }"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; locals.wide = 5; uint64 hit = p + bump(locals.wide) == &list[1] ? 7 : 3; ${result("hit * 10 + locals.wide")}`, 76n],
    "set to another that is incremented in one": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = &list[2]; q = p++; ${result("*q * 10 + *p")}`, 59n],
    "set to nullptr and tested": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; p = nullptr; ${result("p == nullptr ? 7 : 3")}`, 7n],
    "two pointers set in one statement": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = &list[0]; p = q = &list[1]; ${result("*p * 100 + *q * 10 + list[0]")}`, 995n],
    "a pointer moved less a pointer moved": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64* q = &list[0]; ${result("(q + 2) - (p + 1)")}`, 1n],
    "a pointer to a struct moved as a value": [["struct Pair { uint64 first; uint64 second; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Pair* p = &pairs[0]; ${result("(p + 1)->first * 10 + (p + 1)->second")}`, 78n],
    "a pointer to a narrow number moved and compared": [[], `uint32 narrow[3] = {1, 2, 3}; uint32* p = &narrow[0]; uint32* q = &narrow[2]; ${result("(p + 2 == q ? 10 : 20) + (q - 2 == p ? 1 : 2)")}`, 11n],
    "a pointer moved by a negative number": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[2]; sint64 back = -2; p += back; ${result("*p * 10 + list[2]")}`, 52n],
    "a pointer stepped in a loop header beside a counter": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; uint64 total = 0; for (uint64 i = 0; i < 3; i++, p++) { total = total * 10 + *p; } ${result("total")}`, 592n],
    "a moved pointer to nothing given on": [["static uint64 wide(const void* raw) { return *(const uint64*)raw; }"], `uint64 list[3] = {5, 9, 2}; uint8* bytes = (uint8*)&list[0]; ${result("wide(bytes + 8) * 10 + list[0]")}`, 95n],
    "declared from a call that runs once": [["static uint64* passBump(uint64* p, uint64& n) { n += 1; return p; }"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; locals.wide = 5; uint64* q = passBump(p + 1, locals.wide); ${result("*q * 10 + locals.wide")}`, 96n],
    "set again to a call that runs once": [["static uint64* passBump(uint64* p, uint64& n) { n += 1; return p; }"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; locals.wide = 5; p = passBump(p + 1, locals.wide); ${result("*p * 10 + locals.wide")}`, 96n],
    "a call that runs once given on": [["static uint64* passBump(uint64* p, uint64& n) { n += 1; return p; }", "static uint64 read(uint64* p) { return *p; }"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; locals.wide = 5; ${result("read(passBump(p + 1, locals.wide)) * 10 + locals.wide")}`, 96n],
};

const POINTERS_IN_MEMORY: Rows = {
    "read through a field": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("*hold.ptr * 10 + list[0]")}`, 95n],
    "read through a field in brackets": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("*(hold.ptr) * 10 + list[0]")}`, 95n],
    "a field indexed": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; ${result("hold.ptr[0] * 100 + hold.ptr[1] * 10 + hold.ptr[2]")}`, 592n],
    "a field indexed back": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("hold.ptr[-1] * 10 + hold.other[-1]")}`, 59n],
    "a field and a number read through": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("*(hold.ptr + 1) * 10 + *(hold.ptr - 1)")}`, 25n],
    "an arrow on a field": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; ${result("keep.at->first * 10 + keep.at->second")}`, 56n],
    "a struct read through a field": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; ${result("(*keep.at).first * 10 + (*keep.at).second")}`, 56n],
    "a struct field indexed": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; ${result("keep.at[1].first * 10 + keep.at[1].second")}`, 78n],
    "an arrow on a field and a number": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; ${result("(keep.at + 1)->first * 10 + (keep.at + 1)->second")}`, 78n],
    "written through a field": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; *hold.ptr = 4; ${result("list[0] * 100 + list[1] * 10 + list[2]")}`, 542n],
    "added to through a field": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; *hold.ptr += 3; ${result("list[0] * 100 + list[1] * 10 + list[2]")}`, 622n],
    "stepped through a field": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; (*hold.ptr)++; ${result("list[0] * 1000 + list[1] * 10 + list[2]")}`, 5102n],
    "an indexed field written": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; hold.ptr[1] = 4; ${result("list[0] * 100 + list[1] * 10 + list[2]")}`, 542n],
    "written through an arrow on a field": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; keep.at->second = 4; ${result("pairs[0].first * 10 + pairs[0].second")}`, 54n],
    "an indexed struct field written": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; keep.at[1].first = 4; ${result("pairs[1].first * 10 + pairs[1].second")}`, 48n],
    "one field's object copied to another's": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; *hold.ptr = *hold.other; ${result("list[0] * 100 + list[1] * 10 + list[2]")}`, 522n],
    "a struct written through a field": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; *keep.at = pairs[1]; ${result("pairs[0].first * 10 + pairs[0].second")}`, 78n],
    "a struct declared from a field read through": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; Pair got = *keep.at; ${result("got.first * 10 + got.second")}`, 56n],
    "a pointer local declared from a field": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; uint64* p = hold.ptr; ${result("*p * 10 + list[0]")}`, 95n],
    "a pointer local set to a field": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; uint64* p = &list[0]; p = hold.ptr; ${result("*p * 10 + list[0]")}`, 95n],
    "a pointer local declared from a field and a number": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; uint64* p = hold.ptr + 1; ${result("*p * 10 + list[0]")}`, 95n],
    "a reference bound through a field": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; uint64& seen = *hold.ptr; seen = 4; ${result("list[0] * 100 + list[1] * 10 + list[2]")}`, 542n],
    "a struct pointer local declared from a field": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; Pair* p = keep.at; ${result("p->first * 10 + p->second")}`, 56n],
    "a struct reference bound through a field": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; Pair& seen = *keep.at; seen.second = 4; ${result("pairs[0].first * 10 + pairs[0].second")}`, 54n],
    "a number declared from a field read through": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; uint64 got = *hold.ptr; ${result("got * 10 + list[0]")}`, 95n],
    "a field moved, then read through": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; hold.ptr += 1; ${result("*hold.ptr * 10 + list[0]")}`, 95n],
    "a field set to itself less one": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; hold.ptr = hold.ptr - 1; ${result("*hold.ptr * 10 + list[1]")}`, 59n],
    "a field incremented, then read through": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; hold.ptr++; ${result("*hold.ptr * 10 + list[0]")}`, 95n],
    "a field decremented before, then read through": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; --hold.ptr; ${result("*hold.ptr * 10 + list[1]")}`, 59n],
    "a field set to another field": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; hold.ptr = hold.other; ${result("*hold.ptr * 10 + list[0]")}`, 25n],
    "two fields apart": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; ${result("hold.other - hold.ptr")}`, 2n],
    "a field compared with an address": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("hold.ptr == &list[1] ? 7 : 3")}`, 7n],
    "two fields compared": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("hold.ptr < hold.other ? 7 : 3")}`, 7n],
    "a field set to nothing": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; hold.ptr = NULL; ${result("hold.ptr == NULL ? 7 : 3")}`, 7n],
    "a field read through and incremented": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; uint64 got = *hold.ptr++; ${result("got * 10 + *hold.ptr")}`, 59n],
    "a field given for a pointer parameter": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static uint64 read(uint64* p) { return *p; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("read(hold.ptr) * 10 + list[0]")}`, 95n],
    "a field given to a helper that writes": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static void bump(uint64* p) { *p += 1; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; bump(hold.ptr); ${result("list[0] * 100 + list[1] * 10 + list[2]")}`, 602n],
    "a field read through, given by value": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static uint64 take(uint64 v) { return v + 1; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("take(*hold.ptr) * 10 + list[0]")}`, 105n],
    "a field read through, given by reference": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static void raise(uint64& v) { v += 1; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; raise(*hold.ptr); ${result("list[0] * 1000 + list[1] * 10 + list[2]")}`, 5102n],
    "a struct field given for a pointer parameter": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };", "static uint64 first(Pair* p) { return p->first * 10 + p->second; }"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; ${result("first(keep.at)")}`, 56n],
    "a struct read through a field, given by reference": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };", "static uint64 sum(const Pair& p) { return p.first * 10 + p.second; }"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; ${result("sum(*keep.at)")}`, 56n],
    "a holder given by reference": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static uint64 through(Hold& h) { return *h.ptr; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("through(hold) * 10 + list[0]")}`, 95n],
    "a holder given by reference to const, written through": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static void through(const Hold& h) { *h.ptr = 4; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; through(hold); ${result("list[0] * 100 + list[1] * 10 + list[2]")}`, 542n],
    "a field given back by a helper": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static uint64* give(Hold& h) { return h.ptr; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; uint64* p = give(hold); ${result("*p * 10 + list[0]")}`, 95n],
    "an array of pointers read through": [[], `uint64 list[3] = {5, 9, 2}; uint64* ptrs[2]; ptrs[0] = &list[1]; ptrs[1] = &list[2]; ${result("*ptrs[0] * 10 + *ptrs[1]")}`, 92n],
    "an array of pointers indexed twice": [[], `uint64 list[3] = {5, 9, 2}; uint64* ptrs[2]; ptrs[0] = &list[1]; ptrs[1] = &list[0]; ${result("ptrs[0][1] * 10 + ptrs[1][0]")}`, 25n],
    "a field behind a pointer to its holder": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; Hold* hp = &hold; ${result("*hp->ptr * 10 + hp->ptr[1]")}`, 92n],
    "a field behind a pointer written through": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; Hold* hp = &hold; *hp->ptr = 4; hp->other[0] = 3; ${result("list[0] * 100 + list[1] * 10 + list[2]")}`, 543n],
    "a member read through in a method": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; uint64 read() { return *ptr; } };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("hold.read() * 10 + list[0]")}`, 95n],
    "a member indexed in a method": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; uint64 at(uint64 i) { return ptr[i]; } };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; ${result("hold.at(1) * 10 + hold.at(2)")}`, 92n],
    "a member written through in a method": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; void put(uint64 v) { *ptr = v; } };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; hold.put(4); ${result("list[0] * 100 + list[1] * 10 + list[2]")}`, 542n],
    "a member moved in a method": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; void step() { ptr += 1; } };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; hold.step(); ${result("*hold.ptr * 10 + list[0]")}`, 95n],
    "a member given to a pointer local in a method": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; uint64 read() { uint64* p = ptr; return *p; } };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("hold.read() * 10 + list[0]")}`, 95n],
    "a field of a nested holder": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "struct Outer { uint64 pad; Hold hold; };"], `uint64 list[3] = {5, 9, 2}; Outer outer; outer.pad = 0; outer.hold.pad = 0; outer.hold.ptr = &list[1]; outer.hold.other = &list[2]; ${result("*outer.hold.ptr * 10 + outer.hold.other[0]")}`, 92n],
    "a copy of the holder": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; Hold other = hold; ${result("*other.ptr * 10 + list[0]")}`, 95n],
    "a reference to the holder": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; Hold& seen = hold; *seen.ptr = 4; ${result("list[0] * 100 + list[1] * 10 + seen.other[0]")}`, 542n],
    "a field cast to its own type": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("*(uint64*)hold.ptr * 10 + list[0]")}`, 95n],
    "a field cast to bytes": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; uint8* raw = (uint8*)hold.ptr; ${result("*raw * 10 + raw[8]")}`, 92n],
    "a field to nothing cast to a struct": [["struct Pair { uint64 first; uint64 second; };", "struct Raw { void* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Raw raw; raw.pad = 0; raw.at = &pairs[1]; ${result("((Pair*)raw.at)->first * 10 + ((Pair*)raw.at)->second")}`, 78n],
    "a choice between two fields read through": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; uint64 big = 1; ${result("*(big == 1 ? hold.ptr : hold.other) * 10 + *(big == 0 ? hold.ptr : hold.other)")}`, 92n],
    "the address of a field read through twice": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("**&hold.ptr * 10 + list[0]")}`, 95n],
    "a field to const read through": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "struct Seen { const uint64* ptr; uint64 pad; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; Seen seen; seen.pad = 0; seen.ptr = &list[1]; ${result("*seen.ptr * 10 + seen.ptr[1]")}`, 92n],
    "a const holder written through": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; const Hold& seen = hold; *seen.ptr = 4; ${result("list[0] * 100 + list[1] * 10 + list[2]")}`, 542n],
    "a loop over an indexed field": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; uint64 total = 0; for (uint64 i = 0; i < 3; i++) { total += hold.ptr[i]; } ${result("total")}`, 16n],
    "a loop that moves a field": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; uint64 total = 0; while (hold.ptr != hold.other) { total += *hold.ptr; hold.ptr += 1; } ${result("total * 10 + *hold.ptr")}`, 142n],
    "an index that runs once": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static uint64 next(uint64& n) { n += 1; return n; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; locals.wide = 0; ${result("hold.ptr[next(locals.wide)] * 10 + locals.wide")}`, 91n],
    "an index that runs once, added to": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static uint64 next(uint64& n) { n += 1; return n; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; locals.wide = 0; hold.ptr[next(locals.wide)] += 1; ${result("list[1] * 10 + locals.wide")}`, 101n],
    "a number field beside the pointer": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; hold.pad = 6; hold.pad += 1; ${result("hold.pad * 10 + *hold.ptr")}`, 79n],
    "a field read through, in arithmetic": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("*hold.ptr + *hold.other * 10 + (*hold.ptr > *hold.other ? 100 : 200)")}`, 129n],
    "a narrow number through a field": [["struct Thin { uint8* ptr; uint64 pad; };"], `uint8 bytes[3] = {5, 9, 2}; Thin thin; thin.pad = 0; thin.ptr = &bytes[1]; ${result("*thin.ptr * 10 + thin.ptr[1]")}`, 92n],
    "a signed number through a field": [["struct Sig { sint32* ptr; uint64 pad; };"], `sint32 nums[2] = {-5, 9}; Sig sig; sig.pad = 0; sig.ptr = &nums[0]; ${result("*sig.ptr + 20 + sig.ptr[1]")}`, 24n],
    "a field given to a method's pointer parameter": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "struct Walk { uint64 sum(uint64* p, uint64 count) { uint64 total = 0; for (uint64 i = 0; i < count; i++) { total += *p; p++; } return total; } };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; Walk walk; ${result("walk.sum(hold.ptr, 2)")}`, 11n],
    "a struct field's field address taken": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; uint64* p = &keep.at->second; *p = 4; ${result("pairs[0].first * 10 + pairs[0].second")}`, 54n],
    "a reference to the field by auto": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; auto& seen = hold.ptr; ${result("*seen * 10 + list[0]")}`, 95n],
    "the address of a field compared": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("*&hold.ptr == &list[1] ? 7 : 3")}`, 7n],
    "a field decremented after": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; hold.ptr--; ${result("*hold.ptr * 10 + list[1]")}`, 59n],
    "a struct field incremented": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; keep.at++; ${result("keep.at->first * 10 + keep.at->second")}`, 78n],
    "a member incremented in a method": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; void step() { ptr++; } };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; hold.step(); ${result("*hold.ptr * 10 + list[0]")}`, 95n],
    "an element of pointers incremented": [[], `uint64 list[3] = {5, 9, 2}; uint64* ptrs[2]; ptrs[0] = &list[0]; ptrs[1] = &list[0]; ptrs[1]++; ${result("*ptrs[0] * 10 + *ptrs[1]")}`, 59n],
    "a field incremented as a value": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; uint64* q = hold.ptr++; ${result("*q * 10 + *hold.ptr")}`, 59n],
    "a field to const moved, read through": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "struct Seen { const uint64* ptr; uint64 pad; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; Seen seen; seen.pad = 0; seen.ptr = &list[0]; seen.ptr++; ${result("*seen.ptr * 10 + list[0]")}`, 95n],
    "a field given where a reference to a number is taken": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static void raise(uint64& v) { v += 1; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; raise(*hold.other); raise(hold.ptr[0]); ${result("list[0] * 10000 + list[1] * 100 + list[2]")}`, 51003n],
    "a struct through a field given by value": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };", "static uint64 sum(Pair p) { p.first += 1; return p.first * 10 + p.second; }"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; ${result("sum(*keep.at) * 100 + pairs[0].first")}`, 6605n],
    "a field returned from a method": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; uint64* give() { return ptr; } };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; uint64* p = hold.give(); ${result("*p * 10 + list[0]")}`, 95n],
    "a field set from a pointer local": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; uint64* p = &list[2]; hold.ptr = p; ${result("*hold.ptr * 10 + list[0]")}`, 25n],
    "a field set from a pointer local and a number": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; uint64* p = &list[0]; hold.ptr = p + 2; ${result("*hold.ptr * 10 + list[0]")}`, 25n],
    "a field set in braces": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold = {&list[1], 0, &list[2]}; ${result("*hold.ptr * 10 + *hold.other")}`, 92n],
    "a holder assigned whole": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; Hold other; other = hold; other.ptr += 1; ${result("*other.ptr * 10 + *hold.ptr")}`, 29n],
    "a field of a holder in an array": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold holds[2]; holds[1].pad = 0; holds[1].ptr = &list[1]; holds[1].other = &list[2]; ${result("*holds[1].ptr * 10 + holds[1].other[0]")}`, 92n],
    "a field compared after it is read through": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("(*hold.ptr == 9 ? 70 : 30) + (hold.ptr == &list[1] ? 7 : 3)")}`, 77n],
    "a field to bytes read through": [["struct Thin { uint8* ptr; uint64 pad; };"], `uint8 bytes[3] = {5, 9, 2}; Thin thin; thin.pad = 0; thin.ptr = &bytes[0]; thin.ptr += 2; ${result("*thin.ptr * 10 + thin.ptr[-1]")}`, 29n],
    "a reference to a field set again": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; auto& seen = hold.ptr; seen = &list[2]; ${result("*hold.ptr * 10 + *seen")}`, 22n],
    "a reference to a field incremented": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; auto& seen = hold.ptr; seen++; ${result("*hold.ptr * 10 + list[0]")}`, 95n],
    "a reference to a field moved": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; auto& seen = hold.ptr; seen += 1; ${result("*hold.ptr * 10 + list[0]")}`, 95n],
    "a reference to a field indexed": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; auto& seen = hold.ptr; ${result("seen[1] * 10 + seen[2]")}`, 92n],
    "a reference to a field compared": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; auto& seen = hold.ptr; ${result("(seen == &list[1] ? 70 : 30) + (seen == hold.ptr ? 7 : 3)")}`, 77n],
    "a pointer local declared from a reference to a field": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; auto& seen = hold.ptr; uint64* q = seen; hold.ptr = &list[0]; ${result("*q * 10 + *seen")}`, 95n],
    "a reference to a field given for a pointer parameter": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static uint64 read(uint64* p) { return *p; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; auto& seen = hold.ptr; ${result("read(seen) * 10 + list[0]")}`, 95n],
    "a field and a reference to a field apart": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; auto& seen = hold.ptr; ${result("hold.other - seen")}`, 2n],
    "a reference to const to a field written through": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; const auto& seen = hold.ptr; *seen = 4; ${result("list[0] * 100 + list[1] * 10 + list[2]")}`, 542n],
    "an arrow on a reference to a field": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; auto& at = keep.at; ${result("at->first * 10 + at->second")}`, 56n],
    "a reference to a struct field written through and moved": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; auto& at = keep.at; at->second = 4; at++; ${result("pairs[0].second * 100 + keep.at->first")}`, 407n],
    "written through a reference to a field": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; auto& seen = hold.ptr; *seen = 4; ${result("list[0] * 100 + list[1] * 10 + list[2]")}`, 542n],
    "a reference to a field follows the field": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; auto& seen = hold.ptr; hold.ptr = &list[2]; ${result("*seen * 10 + list[0]")}`, 25n],
    "a field incremented before and read through": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; uint64 got = *++hold.ptr; ${result("got * 10 + *hold.ptr")}`, 99n],
    "written through a field that is incremented": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; *hold.ptr++ = 4; ${result("list[0] * 100 + list[1] * 10 + *hold.ptr")}`, 499n],
    "a struct read through a field that is incremented": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; uint64 got = (*keep.at++).second; ${result("got * 10 + keep.at->first")}`, 67n],
    "a reference to a field read through and incremented": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; auto& seen = hold.ptr; uint64 got = *seen++; ${result("got * 10 + *hold.ptr")}`, 59n],
    "a member read through and incremented in a method": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; uint64 take() { return *ptr++; } };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; uint64 got = hold.take(); ${result("got * 10 + *hold.ptr")}`, 59n],
    "a reference to a field read as a number": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; auto& seen = hold.ptr; ${result("seen != NULL ? *seen : 3")}`, 9n],
    "a reference to a field in a loop": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; auto& seen = hold.ptr; uint64 total = 0; while (seen != hold.other) { total += *seen; seen++; } ${result("total * 10 + *hold.ptr")}`, 142n],
    "a reference to a pointer element": [[], `uint64 list[3] = {5, 9, 2}; uint64* ptrs[2]; ptrs[0] = &list[0]; ptrs[1] = &list[0]; auto& seen = ptrs[1]; seen += 2; ${result("*ptrs[0] * 10 + *ptrs[1]")}`, 52n],
    "a field's address given, the field set through it": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static void aim(uint64** pp, uint64* to) { *pp = to; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; aim(&hold.ptr, &list[2]); ${result("*hold.ptr * 10 + list[0]")}`, 25n],
    "a field's address given, read through twice": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static uint64 twice(uint64** pp) { return **pp; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("twice(&hold.ptr) * 10 + list[0]")}`, 95n],
    "a field's address given, read through and indexed": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static uint64 at(uint64** pp, uint64 i) { return (*pp)[i]; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; ${result("at(&hold.ptr, 1) * 10 + at(&hold.other, 0)")}`, 92n],
    "a field's address given, the field incremented through it": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static void step(uint64** pp) { (*pp)++; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; step(&hold.ptr); ${result("*hold.ptr * 10 + list[0]")}`, 95n],
    "the address of a field in brackets read through twice": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("**(&hold.ptr) * 10 + list[0]")}`, 95n],
    "the address of a pointer local read through twice": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[1]; ${result("**&p * 10 + (*&p)[1]")}`, 92n],
    "an element's address given, read through twice": [["static uint64 twice(uint64** pp) { return **pp; }"], `uint64 list[3] = {5, 9, 2}; uint64* ptrs[2]; ptrs[0] = &list[1]; ptrs[1] = &list[2]; ${result("twice(&ptrs[1]) * 10 + twice(&ptrs[0])")}`, 29n],
    "a field's address given, the field moved through it": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static void move(uint64** pp) { *pp += 1; }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[0]; hold.other = &list[2]; move(&hold.ptr); ${result("*hold.ptr * 10 + list[0]")}`, 95n],
    "a field's address given on": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "static uint64 twice(uint64** pp) { return **pp; }", "static uint64 outer(uint64** pp) { return twice(pp); }"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("outer(&hold.ptr) * 10 + list[0]")}`, 95n],
    "a struct field's address given, an arrow through it": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };", "static uint64 first(Pair** pp) { return (*pp)->first * 10 + (*pp)->second; }"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; ${result("first(&keep.at)")}`, 56n],
    "a member's address given in a method": [["static uint64 twice(uint64** pp) { return **pp; }", "struct Hold { uint64* ptr; uint64 pad; uint64* other; uint64 read() { return twice(&ptr); } };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; ${result("hold.read() * 10 + list[0]")}`, 95n],
    "the address of a pointer local in brackets read through twice": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[1]; ${result("**(&p) * 10 + list[0]")}`, 95n],
};

const TABLES: Record<string, Rows> = {
    "a reference local to a number": NUMBER_REFERENCES,
    "a pointer variable": POINTER_VARIABLES,
    "a pointer kept in memory": POINTERS_IN_MEMORY,
    "an object that is const": CONST_ROWS,
    "an operator a class declares": OPERATORS,
    "a struct inside a nested struct": NESTED,
    "two structs of one bare name": SHARED_NAMES,
    "an object built from one of its own class": COPIES,
    "a class taken by value": BY_VALUE,
    "a body written for one instance of a class template": INSTANCE_BODIES,
    "a helper of the contract": HELPERS,
    "a method of a struct": METHODS,
    "a method by every argument": EVERY_ARGUMENT,
    "a method called by a sibling": SIBLINGS,
    "a value given for a class parameter": CLASS_ARGUMENTS,
    "a bool, a bit or an enum given": SCALAR_KINDS,
    "a static method of a struct": STATIC_METHODS,
    "a value stored in an object of a class": CLASS_STORES,
    "an assignment that reads the object it writes": SELF_READS,
    "an overload that calls another": BETWEEN,
    "a function and a template of one name": TEMPLATES,
    "definitions that share a line": ONE_LINE,
    "a call result as an object": REFERENCE_RESULTS,
};

const RECURSION = (cycle: string) => new RegExp(`recursion is not allowed in a contract: ${cycle}$`, "m");
const DEFINED = (name: string, owner: string) => new RegExp(`'${name}' is already defined in struct '${owner}' with the same signature`);
const CHOICE = (name: string) => new RegExp(`unsupported choice between the overloads of '${name}' — the TypeScript compiler does not implement this yet; build this contract with clang`);
const NO_FIT = /no overload of 'pick' takes these arguments/;
const NO_TAKE = /no overload of 'take' takes these arguments/;
const NO_CONVERSION = (from: string, to: string) => new RegExp(`no conversion from '${from}' to '${to}'`);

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

// a value that reaches the parameter in none of the four ways: clang refuses each of these too.
const REFUSED_BY_BOTH: typeof REFUSED = {
    ...CONST_REFUSALS,
    "a field to const written through": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "struct Seen { const uint64* ptr; uint64 pad; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; Seen seen; seen.pad = 0; seen.ptr = &list[1]; *seen.ptr = 4; ${result("list[1]")}`, /cannot assign to read-only '[^']*': the pointer targets a const value/],
    "a field to const indexed and written": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };", "struct Seen { const uint64* ptr; uint64 pad; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; Seen seen; seen.pad = 0; seen.ptr = &list[1]; seen.ptr[1] = 4; ${result("list[2]")}`, /cannot assign to read-only '[^']*': the pointer targets a const value/],
    "a const holder's field set again": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; const Hold& seen = hold; seen.ptr = &list[0]; ${result("*hold.ptr")}`, /cannot assign to const 'seen'/],
    "a struct field to const written through an arrow": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };", "struct Look { const Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; Look look; look.pad = 0; look.at = &pairs[0]; look.at->first = 4; ${result("pairs[0].first")}`, /cannot assign to read-only '[^']*': the pointer targets a const value/],
    "a const holder's field incremented": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; const Hold& seen = hold; seen.ptr++; ${result("*hold.ptr")}`, /cannot assign to const 'seen'/],
    "a reference to const to a field set again": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; const auto& seen = hold.ptr; seen = &list[0]; ${result("*hold.ptr")}`, /cannot assign to const 'seen'/],
    "a reference to a const number stepped": [[], `locals.wide = 5; const uint64& seen = locals.wide; seen++; ${result("locals.wide")}`, WRITTEN],
    "a reference to a const number handed to a helper that writes it": [["static void bump(uint64& a) { a += 1; }"], `locals.wide = 5; const uint64& seen = locals.wide; bump(seen); ${result("locals.wide")}`, /argument 1 to 'bump' cannot bind to a non-const reference/],
    "two file-scope structs, given a number": [[], result("OverEdgeFree(5)"), /no overload of 'OverEdgeFree' takes these arguments/, ["struct OverEdgeA { uint64 kept; }; struct OverEdgeB { uint64 kept; };", "static uint64 OverEdgeFree(const OverEdgeA& a) { return 1; }", "static uint64 OverEdgeFree(const OverEdgeB& a) { return 2; }"]],
    "a number for a struct with no constructor": [[PAIR, TAKES_PAIR], result("take(5)"), NO_TAKE],
    "a local number for a struct with no constructor": [[PAIR, TAKES_PAIR], `uint64 big = 5; ${result("take(big)")}`, NO_TAKE],
    "a number for an id": [[TAKES_ID], result("take(5)"), NO_TAKE],
    "two structs, given a number": [[PAIR, OTHER, "static uint64 pick(const Pair& a) { return 1; }", "static uint64 pick(const Other& a) { return 2; }"], result("pick(5)"), NO_FIT],
    "a struct for another struct": [[PAIR, OTHER, "static uint64 take(const Other& o) { return o.first + 100; }"], `Pair pair; pair.first = 5; pair.second = 0; ${result("take(pair)")}`, /incompatible aggregate type 'Pair'; expected 'const Other&'/],
    "two overloads, a struct that is neither": [[PAIR, OTHER, "struct Third { uint64 first; };", "static uint64 pick(const Other& o) { return 1; }", "static uint64 pick(const Third& o) { return 2; }"], `Pair pair; pair.first = 5; pair.second = 0; ${result("pick(pair)")}`, NO_FIT],
    "a method, a number for a struct with no constructor": [[PAIR, BOX_OF_PAIR], `Box box; ${result("box.take(5)")}`, NO_CONVERSION("sint32", "Pair")],
    "a number through two constructors": [[WIDE, "struct Outer { uint64 kept; Outer(const Wide& w) { kept = w.kept + 1; } };", "static uint64 take(const Outer& o) { return o.kept; }"], result("take(5)"), NO_TAKE],
    "a struct with only a two-argument constructor, given a number": [["struct Two { uint64 kept; Two(uint64 a, uint64 b) { kept = a + b; } };", "static uint64 take(const Two& t) { return t.kept; }"], result("take(5)"), NO_TAKE],
    "a struct given to a helper by value": [[PAIR, OTHER, "static uint64 take(Other o) { return o.first + 100; }"], `Pair pair; pair.first = 5; pair.second = 0; ${result("take(pair)")}`, /incompatible aggregate type 'Pair'; expected 'Other'/],
    "a method, a struct for another struct": [[PAIR, OTHER, "struct Box { uint64 kept; uint64 take(const Other& o) const { return o.first + 100; } };"], `Box box; Pair pair; pair.first = 5; pair.second = 0; ${result("box.take(pair)")}`, NO_CONVERSION("Pair", "Other")],
    "a method, a base for its derived struct": [[PAIR, MORE, "struct Box { uint64 kept; uint64 take(const More& m) const { return m.first + 100; } };"], `Box box; Pair pair; pair.first = 5; pair.second = 0; ${result("box.take(pair)")}`, NO_CONVERSION("Pair", "More")],
    "a helper, another struct built in place": [[PAIR, OTHER, TAKES_PAIR], result("take(Other{ 5, 6 })"), /incompatible aggregate type 'Other'; expected 'const Pair&'/],
    "a method, another struct built in place": [[PAIR, OTHER, BOX_OF_PAIR], `Box box; ${result("box.take(Other{ 5, 6 })")}`, NO_CONVERSION("Other", "Pair")],
    "a method, overloads on two structs, a third given": [[PAIR, OTHER, "struct Third { uint64 first; };", "struct Box { uint64 kept; uint64 pick(const Other& o) const { return 1; } uint64 pick(const Third& t) const { return 2; } };"], `Box box; Pair pair; pair.first = 5; pair.second = 0; ${result("box.pick(pair)")}`, /no overload of 'Box::pick' takes these arguments/],
    "an operator, a number for a struct with no constructor": [["struct Pair { uint64 first; uint64 second; Pair operator+(const Pair& other) const { Pair out; out.first = first + other.first; out.second = 0; return out; } };"], `Pair pair; pair.first = 5; pair.second = 0; Pair sum = pair + 5; ${result("sum.first")}`, NO_CONVERSION("sint32", "Pair")],
    "an array of another length": [[BOX_OF_ARRAY], `Box box; Array<uint64, 8> list; list.setAll(0); list.set(0, 5); ${result("box.take(list)")}`, /no conversion from 'Array<uint64,#8>' to 'Array</],
    "a derived struct for an instance its base is not": [["template <typename T> struct Holder { T kept; };", "struct More : public Holder<uint8> { uint64 extra; };", "struct Box { uint64 kept; uint64 take(const Holder<uint64>& h) const { return 7; } };"], `Box box; More more; ${result("box.take(more)")}`, /no conversion from 'More' to 'Holder</],
    "a conversion function for another struct, a third wanted": [[PAIR, OTHER, TURN, "struct Box { uint64 kept; uint64 take(const Other& o) const { return o.first + 100; } };"], `Box box; Turn turn; turn.a = 5; turn.b = 7; ${result("box.take(turn)")}`, NO_CONVERSION("Turn", "Other")],
    "a struct built from one struct, another given": [[PAIR, OTHER, FROM_PAIR, TAKES_FROM], `Other other; other.first = 5; other.second = 0; ${result("take(other)")}`, NO_TAKE],
    "a struct built from a struct, a number given": [[PAIR, FROM_PAIR, TAKES_FROM], result("take(5)"), NO_TAKE],
    "a method, a struct built from one struct, another given": [[PAIR, OTHER, FROM_PAIR, BOX_OF_FROM], `Box box; Other other; other.first = 5; other.second = 0; ${result("box.take(other)")}`, NO_CONVERSION("Other", "From")],
    "a method, a struct built from a struct, a number given": [[PAIR, FROM_PAIR, BOX_OF_FROM], `Box box; ${result("box.take(5)")}`, NO_CONVERSION("sint32", "From")],
    "a struct for an array of its size": [[PAIR, "struct Box { uint64 kept; uint64 take(const Array<uint64, 2>& a) const { return a.get(0) + 100; } };"], `Box box; Pair pair; pair.first = 5; pair.second = 0; ${result("box.take(pair)")}`, /no conversion from 'Pair' to 'Array</],
    "an array for a struct of its size": [[PAIR, BOX_OF_PAIR], `Box box; Array<uint64, 2> list; list.setAll(5); ${result("box.take(list)")}`, /no conversion from 'Array<uint64,#2>' to 'Pair'/],
    "an array for a bit array": [["struct Box { uint64 kept; uint64 take(const BitArray<256>& b) const { return 7; } };"], `Box box; Array<uint64, 4> list; list.setAll(5); ${result("box.take(list)")}`, /no conversion from 'Array<uint64,#4>' to 'BitArray</],
    "an array of signed for an array of unsigned": [[BOX_OF_ARRAY], `Box box; Array<sint64, 4> list; list.setAll(5); ${result("box.take(list)")}`, /no conversion from 'Array<sint64,#4>' to 'Array</],
    "an array of narrow for an array of wide": [[BOX_OF_ARRAY], `Box box; Array<uint8, 4> list; list.setAll(5); ${result("box.take(list)")}`, /no conversion from 'Array<uint8,#4>' to 'Array</],
    "an array of a struct for an array of another": [[PAIR, OTHER, "struct Box { uint64 kept; uint64 take(const Array<Other, 2>& a) const { return 7; } };"], `Box box; Array<Pair, 2> list; ${result("box.take(list)")}`, /no conversion from 'Array<Pair,#2>' to 'Array<Other,#2>'/],
    "a class template derived through its parameter, for another instance": [[HELD, WRAP, "struct Box { uint64 kept; uint64 take(const Holder<uint64>& h) const { return 7; } };"], `Box box; Wrap<uint8> wrap; ${result("box.take(wrap)")}`, /no conversion from 'Wrap<uint8>' to 'Holder</],
    "a uint128 remainder, which the class does not declare": [[TAKES_WIDE], `uint128 a(6, 9); uint128 b(0, 3); ${result("take(a % b)")}`, /a value given for 'uint128' has no address to take/],
    "a scoped enum for a number": [[MODE, ...picks("uint64")], result("pick(Mode::B) + 100"), NO_FIT],
    "a number for an enum parameter": [[COLOR, ...picks("Color")], result("pick(1)"), NO_FIT],
    "one enum for another's parameter": [[COLOR, SHADE, ...picks("Color")], `Shade s = LIGHT; ${result("pick(s)")}`, NO_FIT],
    "a struct built from an enum, given a number": [[COLOR, "struct Wrap { uint64 kept; Wrap(Color c) { kept = 9; } };", "static uint64 pick(const Wrap& w) { return w.kept; }"], `uint8 small = 1; ${result("pick(small)")}`, NO_FIT],
    "a struct built from a bool, given a bit": [["struct Wrap { uint64 kept; Wrap(bool b) { kept = 9; } };", "static uint64 pick(const Wrap& w) { return w.kept; }"], `${FLAGS} ${result("pick(one)")}`, NO_FIT],
    "a struct built from a bit, given a bool": [["struct Wrap { uint64 kept; Wrap(bit b) { kept = 9; } };", "static uint64 pick(const Wrap& w) { return w.kept; }"], `${FLAGS} ${result("pick(flag)")}`, NO_FIT],
    "a wide number for bool or uint8": [picks("bool", "uint8"), `${FLAGS} ${result("pick(big)")}`, CHOICE("pick")],
    "bool for uint8 or uint64": [picks("uint8", "uint64"), `${FLAGS} ${result("pick(flag)")}`, CHOICE("pick")],
    "a bit for uint8 or uint64": [picks("uint8", "uint64"), `${FLAGS} ${result("pick(one)")}`, CHOICE("pick")],
    "a bool for a bit or a struct built from a bool": [["struct Wrap { uint64 kept; Wrap(bool b) { kept = 9; } };", "static uint64 pick(const Wrap& w) { return w.kept; }", "static uint64 pick(bit a) { return 2; }"], `${FLAGS} ${result("pick(flag)")}`, CHOICE("pick")],
    "an enum for bool or a wide number": [[COLOR, ...picks("bool", "uint64")], `Color c = GREEN; ${result("pick(c)")}`, CHOICE("pick")],
    "an enum of no fixed type for uint32 or uint64": [[PLAIN, ...picks("uint32", "uint64")], result("pick(P1)"), CHOICE("pick")],
    "an unnamed enum's constant for uint8 or uint64": [["enum { LIMIT = 5 };", ...picks("uint8", "uint64")], result("pick(LIMIT)"), CHOICE("pick")],
    "one of a bool and a bit, two methods": [[over("bool", "uint8")], `Over over; ${FLAGS} ${result("over.pick(flag ? flag : one)")}`, /ambiguous call to Over::pick/],
    "static methods, a wide number for two narrow ones": [["struct Kit { uint64 kept; static uint64 make(uint8 a) { return 1; } static uint64 make(uint16 a) { return 2; } };"], `${SMALL_AND_BIG} ${result("Kit::make(big)")}`, CHOICE("Kit::make")],
    "static methods, a struct for two numbers": [[PAIR, KIT], `Pair pair; pair.first = 5; pair.second = 0; ${result("Kit::make(pair)")}`, /no overload of 'Kit::make' takes these arguments/],
    "a struct declared from a struct that does not convert": [[PAIR, OTHER], `${ONE_PAIR} Other other = pair; ${result("other.first")}`, NO_CONVERSION("Pair", "Other")],
    "a struct assigned from a struct that does not convert": [[PAIR, OTHER], `${ONE_PAIR} Other other = Other{0, 0}; other = pair; ${result("other.first")}`, /incompatible aggregate assignment from 'Pair' to 'Other'/],
    "a struct returned as a struct it does not convert to": [[PAIR, OTHER, `static Other make() { ${ONE_PAIR} return pair; }`], result("make().first"), /return type mismatch: cannot convert 'Pair' to 'Other'/],
    "a field from a struct that does not convert": [[PAIR, OTHER, "struct Hold { Pair pair; uint64 spare; };"], `Other other = Other{5, 0}; Hold hold{other, 1}; ${result("hold.pair.first")}`, NO_CONVERSION("Other", "Pair")],
    "an element from a struct that does not convert": [[PAIR, OTHER], `Other other = Other{5, 0}; Pair list[1] = {other}; ${result("list[0].first")}`, NO_CONVERSION("Other", "Pair")],
    "a struct declared from a temporary that does not convert": [[PAIR, OTHER], `Other other = Pair{5, 0}; ${result("other.first")}`, NO_CONVERSION("Pair", "Other")],
    "a struct assigned from a temporary that does not convert": [[PAIR, OTHER], `Other other = Other{0, 0}; other = Pair{5, 0}; ${result("other.first")}`, /incompatible aggregate assignment from 'Pair' to 'Other'/],
    "a temporary returned as a struct it does not convert to": [[PAIR, OTHER, "static Other make() { return Pair{5, 0}; }"], result("make().first"), /return type mismatch: cannot convert 'Pair' to 'Other'/],
    "a struct with no constructor declared from a number": [[PAIR], `Pair pair = 5; ${result("pair.first")}`, NO_CONVERSION("sint32", "Pair")],
    "an id declared from a number": [[], `id who = 5; ${result("who.u64._0")}`, NO_CONVERSION("sint32", "id")],
    "a struct declared through two conversions of its own": [[MINE, "struct Far { uint64 kept; Far(const Asset& a) { kept = a.assetName; } };"], `${ONE_MINE} Far far = mine; ${result("far.kept")}`, NO_CONVERSION("Mine", "Far")],
    "more values than a plain struct has fields": [[PAIR], `Pair pair{1, 2, 3}; ${result("pair.first")}`, /too many initializers for aggregate 'Pair' \(2 fields\)/],
    "more values than a temporary of a plain struct has fields": [[PAIR], `Pair pair = Pair{1, 2, 3}; ${result("pair.first")}`, /too many initializers for aggregate 'Pair' \(2 fields\)/],
    "a subscript on a struct that declares none": [["struct Pair { uint64 first; uint64 second; };"], `Pair pair; pair.first = 5; pair.second = 6; ${result("pair[1]")}`, /unsupported subscript value/],
    "a uint128 local stepped": [[], `uint128 wide(0, 5); wide++; ++wide; ${result("wide.low")}`, /no viable operator\+\+ for 'uint128_t'/],
    "a class stepped, only the prefix form declared": [["struct Box { uint64 kept; Box& operator++() { kept += 2; return *this; } };"], `Box box; box.kept = 0; box++; ${result("box.kept")}`, /no viable operator\+\+ for 'Box'/],
    "a unary minus where only the binary one is declared": [["struct Box { uint64 kept; uint64 operator-(const Box& o) const { return kept - o.kept; } };"], `Box a; a.kept = 9; ${result("-a")}`, /unsupported conversion from class type to a scalar for 'a'/],
    "non-member operators no operand tells apart": [[], `OverEdgeN a; a.kept = 5; uint64 big = 1; ${result("a + big")}`, /unsupported choice between the overloads of 'operator\+'/, ["struct OverEdgeN { uint64 kept; };", "static uint64 operator+(const OverEdgeN& a, uint8 n) { return 1; }", "static uint64 operator+(const OverEdgeN& a, uint16 n) { return 2; }"]],
    "a struct nested in a class template, no overload takes it": [["template <typename T> struct Holder { struct Node { uint64 kept; Node& take(uint8 a) { kept = 1; return *this; } Node& take(uint64 a) { kept = 2; return *this; } }; Node node; };"], `Holder<uint64> h; id who = SELF; ${result("h.node.take(who).kept")}`, /no overload of 'Node::take' takes these arguments/],
    "a struct nested in a class template, a tie": [["template <typename T> struct Holder { struct Node { uint64 kept; Node& take(uint8 a) { kept = 1; return *this; } Node& take(uint16 a) { kept = 2; return *this; } }; Node node; };"], `Holder<uint64> h; uint32 mid = 1; ${result("h.node.take(mid).kept")}`, /unsupported choice between the overloads of 'Node::take'/],
};

const WHICH = "struct Box { uint64 kept; uint64 which() { return 1; } uint64 which() const { return 2; } };";

// valid C++ this compiler does not rank: it says so and names clang, and the clang build has to go through with the value pinned here.
const CLANG_ONLY: Record<string, [members: string[], body: string, message: RegExp, expected: bigint, fileScope?: string[]]> = {
    "a reference to a const number bound to a number local": [[], `uint64 five = 5; const uint64& seen = five; ${result("seen + 1")}`, /cannot bind 'seen' to a scalar local: 'five' has no address/, 6n],
    "a reference to const bound to a literal": [[], `const uint64& seen = 5; ${result("seen + 1")}`, /expected i64, got i32: \(local\.get \$seen\)/, 6n],
    "a method called through a field": [["struct Pair { uint64 first; uint64 second; uint64 total() const { return first * 10 + second; } };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; ${result("keep.at->total()")}`, /unsupported call as value \[keep\.at\.total\(0\)\]/, 56n],
    "a pointer by auto from a field": [["struct Hold { uint64* ptr; uint64 pad; uint64* other; };"], `uint64 list[3] = {5, 9, 2}; Hold hold; hold.pad = 0; hold.ptr = &list[1]; hold.other = &list[2]; auto p = hold.ptr; ${result("*p * 10 + list[0]")}`, /unsupported type deduction for auto local 'p'/, 95n],
    "a method called through a pointer local": [["struct Pair { uint64 first; uint64 second; uint64 total() const { return first * 10 + second; } };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Pair* p = &pairs[0]; ${result("p->total()")}`, /unsupported call as value \[p\.total\(0\)\]/, 56n],
    "a reference to a pointer local": [[], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[1]; auto& seen = p; ${result("*seen * 10 + list[0]")}`, /cannot bind 'seen' to a pointer that has no address/, 95n],
    "a pointer local's address given": [["static uint64 twice(uint64** pp) { return **pp; }"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[1]; ${result("twice(&p) * 10 + list[0]")}`, /cannot take the address of a pointer that has no address/, 95n],
    "an arrow on a field that is incremented": [["struct Pair { uint64 first; uint64 second; };", "struct Keep { Pair* at; uint64 pad; };"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; Keep keep; keep.pad = 0; keep.at = &pairs[0]; uint64 got = keep.at++->first; ${result("got * 10 + keep.at->first")}`, /unsupported member read \[postfix_op\.first\]/, 57n],
    "a pointer result read through": [["static uint64* pass(uint64* p) { return p; }"], `uint64 list[3] = {5, 9, 2}; uint64* p = &list[0]; ${result("*pass(p + 1)")}`, /cannot read what 'pass\(1\)' points at/, 9n],
    "an address given for a pointer to a struct": [["struct Pair { uint64 first; uint64 second; };", "static uint64 first(Pair* p) { return p->first * 10 + p->second; }"], `Pair pairs[2]; pairs[0].first = 5; pairs[0].second = 6; pairs[1].first = 7; pairs[1].second = 8; ${result("first(&pairs[1])")}`, /no overload of 'first' takes these arguments/, 78n],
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
    "a struct given for a number through its conversion function": [["struct Turn { uint64 a; uint64 b; operator uint64() const { return a + b; } };", "struct Box { uint64 kept; uint64 take(uint64 n) const { return n + 100; } };"], `Box box; Turn turn; turn.a = 5; turn.b = 7; ${result("box.take(turn)")}`, /unsupported conversion from class type to a scalar/, 112n],
    "a function and a template that also fixes a type": [["static uint64 probe(uint64 a, uint64 b) { return 1; }", "template <typename T> static uint64 probe(T a, uint8 b) { return 2; }"], `uint8 small = 5; ${result("probe(small, small)")}`, CHOICE("probe"), 2n],
    "an enum built in place from a number": [[COLOR, "static uint64 take(Color a) { return a == GREEN ? 7 : 3; }"], result("take(Color(1))"), /unsupported call as value \[Color\(1\)\]/, 7n],
    "an auto local from a method of a local object": [["struct Box { uint64 kept; bool yes() const { return true; } };"], `Box box; auto f = box.yes(); ${result("f ? 7 : 3")}`, /unsupported type deduction for auto local 'f'/, 7n],
    "an enumerator named through the struct that holds its enum": [["struct Kit { enum Part : uint8 { BOLT, NUT }; uint64 kept; uint64 pick(Part a) const { return 1; } uint64 pick(uint8 a) const { return 2; } };"], `Kit kit; ${result("kit.pick(Kit::NUT) * 10 + kit.pick((uint8)1)")}`, /unknown identifier 'Kit::NUT'/, 12n],
    "a class template's static method, named by its instance": [["template <typename T> struct Holder { T kept; static uint64 make(uint8 a) { return 1; } static uint64 make(uint64 a) { return 2; } };"], `${SMALL_AND_BIG} ${result("Holder<uint64>::make(small) * 10 + Holder<uint64>::make(big)")}`, /unsupported call as value \[Holder::make\(1\)\]/, 12n],
    "a static method that calls another static by its bare name": [["struct Kit { uint64 kept; static uint64 inner(uint64 a) { return a + 2; } static uint64 outer(uint8 a) { return inner(a) * 10; } };"], `${SMALL_AND_BIG} ${result("Kit::outer(small)")}`, /unsupported call as value \[inner\(1\)\]/, 30n],
    "a number where a plain struct field stands, its braces left out": [[PAIR, "struct Hold { Pair pair; uint64 spare; };"], `Hold hold{5, 1}; ${result("hold.pair.first * 10 + hold.pair.second")}`, NO_CONVERSION("sint32", "Pair"), 51n],
    "a struct given for a number through a conversion function": [["struct Wrap { uint64 kept; operator uint64() const { return kept + 10; } };"], `Wrap wrap; wrap.kept = 5; uint64 got = wrap; ${result("got")}`, /unsupported conversion from class type to a scalar for 'wrap'/, 15n],
    "an overload picked by a cast to a template's number": [[PAIR, "static uint64 take(const Pair& p) { return 1; }", "static uint64 take(uint64 a) { return 2; }", "template <typename T> static uint64 pass(T value) { return take((T)value); }"], `${ONE_PAIR} uint64 n = 1; ${result("pass(pair) * 10 + pass(n)")}`, CHOICE("take"), 12n],
    "a method assigns its own object a braced list": [["struct Sw { uint64 first; uint64 second; void flip() { *this = {second, first}; } };"], `Sw sw; sw.first = 5; sw.second = 6; sw.flip(); ${result("sw.first * 10 + sw.second")}`, /could not be built from this initializer/, 65n],
    "an id assigned empty braces": [[], `id who = SELF; who = {}; ${result("who == NULL_ID ? 7 : 3")}`, /m256i::m256i expects 4 argument\(s\), got 0/, 7n],
    "a written copy constructor, a choice between an object and a temporary": [[COUNTING], `Box one(5); bit flag = true; Box two = flag ? one : Box(6); ${result("two.kept")}`, /a choice between an object and a temporary of a class that writes its copy constructor is not supported/, 11n],
    "a bare sibling's reference result copied": [[PAIR, "struct Rack { Pair got; Pair& ref() { return got; } uint64 viaSibling() { Pair two = ref(); return two.first; } };"], `Rack rack; rack.got.first = 5; rack.got.second = 6; ${result("rack.viaSibling()")}`, /a value given for 'Pair' has no address to take/, 5n],
    "a bare sibling's reference result copied, a written copy constructor": [[COUNTING, "struct Shelf { Box got; uint64 spare; Box& ref() { return got; } uint64 viaSibling() { Box two = ref(); return two.kept; } };"], `Shelf shelf{Box(5), 1}; ${result("shelf.viaSibling()")}`, /a value given for 'Box' has no address to take/, 11n],
    "a bare sibling's reference to const read as a number": [["struct Good { uint64 kept; const uint64& seen() const { return kept; } void grow() { uint64 was = seen(); kept = was + 1; } };"], `Good good; good.kept = 7; good.grow(); ${result("good.kept")}`, /void or aggregate method Good::seen used as a scalar/, 8n],
    "a const method whose argument fits the non-static one of a pair better": [[], `OverEdgeMix mix; mix.kept = 0; ${result("mix.ask()")}`, NOT_CONST("OverEdgeMix::pick"), 1n, mixedStatics("uint64 big = 1; return pick(big);")],
    "a method called on a choice between two objects": [[CONST_BOX], `${MADE} const Box box = made; ${OTHER_BOX} uint64 flag = 1; ${result("(flag ? box : other).peek()")}`, /unsupported call as value \[paren\.peek\(0\)\]/, 7n],
    "a conversion function of a temporary": [[ONE, "struct Trio { uint64 a; uint64 b; uint64 c; operator One() const { return { a + b + c }; } };"], `One one = Trio{1, 2, 3}; ${result("one.first")}`, /a value given for 'One' has no address to take/, 6n],
    "a call operator": [["struct Box { uint64 kept; uint64 operator()(uint64 a) const { return a + kept; } };"], `Box box; box.kept = 10; ${result("box(5)")}`, /unsupported call as value \[box\(1\)\]/, 15n],
    "call operators by width": [["struct Box { uint64 kept; uint64 operator()(uint8 a) const { return 1; } uint64 operator()(uint64 a) const { return 2; } uint64 operator()(uint64 a, uint64 b) const { return 3; } };"], `uint8 small = 1; uint64 big = 1; Box box; ${result("box(small) * 100 + box(big) * 10 + box(big, big)")}`, /unsupported call as value \[box\(1\)\]/, 123n],
    "non-member compound operators used as statements": [[], `uint8 small = 1; uint64 big = 1; OverEdgeY y; y.kept = 0; y += small; y += big; ${result("y.kept")}`, /unsupported conversion from class type to a scalar for 'y'/, 11n, ["struct OverEdgeY { uint64 kept; };", "static void operator+=(OverEdgeY& a, uint8 n) { a.kept += 1; }", "static void operator+=(OverEdgeY& a, uint64 n) { a.kept += 10; }"]],
    "a compound operator's reference result read": [["struct Box { uint64 kept; Box& operator+=(uint64 n) { kept += n; return *this; } };"], `Box box; box.kept = 5; Box other = (box += 2); ${result("other.kept * 10 + box.kept")}`, /a value given for 'Box' has no address to take/, 77n],
    "a struct nested in a class template, value overloads": [["template <typename T> struct Holder { struct Node { uint64 kept; uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; } }; Node node; };"], `uint8 small = 1; uint64 big = 1; Holder<uint64> h; ${result("h.node.pick(small) * 10 + h.node.pick(big)")}`, /unsupported call as value \[h\.node\.pick\(1\)\]/, 12n],
    "a struct nested in a class template, the member of the chain read": [["template <typename T> struct Holder { struct Node { uint64 kept; Node& take(uint8 a) { kept = 1; return *this; } Node& take(uint64 a) { kept = 2; return *this; } }; Node node; };"], `uint8 small = 1; uint64 big = 1; Holder<uint64> h; h.node.take(small); uint64 first = h.node.kept; h.node.take(big); ${result("first * 10 + h.node.kept")}`, /unsupported call statement \[h\.node\.take\(1\)\]/, 12n],
    "a field whose nested struct belongs to another owner": [["struct Their { struct Inner { uint64 kept; uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; } }; Inner inner; };", "struct Mine { struct Inner { uint64 kept; uint64 pick(uint8 a) const { return 3; } uint64 pick(uint64 a) const { return 4; } }; Their::Inner other; Inner own; };"], `uint8 small = 1; uint64 big = 1; Mine mine; ${result("mine.other.pick(small) * 1000 + mine.other.pick(big) * 100 + mine.own.pick(small) * 10 + mine.own.pick(big)")}`, /functions in the scope of a second struct named 'Inner'/, 1234n],
    "a nested struct beside one of its name at contract scope": [["struct Inner { uint64 kept; uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; } };", "struct Mine { struct Inner { uint64 kept; uint64 pick(uint8 a) const { return 3; } uint64 pick(uint64 a) const { return 4; } }; Inner own; };"], `uint8 small = 1; uint64 big = 1; Mine mine; Inner out; ${result("mine.own.pick(small) * 1000 + mine.own.pick(big) * 100 + out.pick(small) * 10 + out.pick(big)")}`, /functions in the scope of a second struct named 'Inner'/, 3412n],
    "a nested struct beside one of its name, the nested one written first": [["struct Mine { struct Inner { uint64 kept; uint64 pick(uint8 a) const { return 3; } uint64 pick(uint64 a) const { return 4; } Inner& take(uint8 a) { kept = 3; return *this; } }; Inner own; };", "struct Inner { uint64 kept; uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; } Inner& take(uint8 a) { kept = 1; return *this; } };"], `uint8 small = 1; uint64 big = 1; Mine mine; Inner out; ${result("mine.own.pick(small) * 1000 + mine.own.pick(big) * 100 + out.pick(small) * 10 + out.pick(big)")}`, /functions in the scope of a second struct named 'Inner'/, 3412n],
    "a nested struct's reference method beside one of its name": [["struct Inner { uint64 kept; uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; } Inner& take(uint8 a) { kept = 1; return *this; } };", "struct Mine { struct Inner { uint64 kept; uint64 pick(uint8 a) const { return 3; } uint64 pick(uint64 a) const { return 4; } Inner& take(uint8 a) { kept = 3; return *this; } }; Inner own; };"], `uint8 small = 1; uint64 big = 1; Mine mine; Inner out; ${result("mine.own.take(small).kept * 10 + out.take(small).kept")}`, /functions in the scope of a second struct named 'Inner'/, 31n],
    "two structs of one name, helpers of one name that take each": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; };", "static uint64 see(const Inner& o) { return 1; }", "static uint64 see(const Mine::Inner& o) { return 3; }"], `Mine mine; mine.own.pad = 0; mine.own.kept = 0; mine.after = 5; Mine::Inner own; own.pad = 1; own.kept = 7; Inner out; out.kept = 3; ${result("see(own) * 10 + see(out)")}`, /choice between the overloads of 'see'/, 31n],
    "two structs of one name that declare functions, overloads": [["struct Pair { uint64 first; uint64 second; };", "struct Inner { uint64 kept; Inner() { kept = 1; } Inner(uint64 v) { kept = v; } uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; } uint64 one() const { return 5; } void poke() { kept += 10; } uint64 twice(uint8 a) const { return pick(a) * 2; } uint64 low(uint8 a) const { return 1; } Inner& take(uint8 a) { kept = 1; return *this; } uint64 operator+(uint64 n) const { return kept + n; } static uint64 make() { return 1; } Pair both() const { Pair p; p.first = 1; p.second = 2; return p; } };", "struct Mine { struct Inner { uint64 pad; uint64 kept; Inner() { kept = 3; pad = 0; } Inner(uint64 v) { kept = v + 100; pad = 0; } uint64 pick(uint8 a) const { return 3; } uint64 pick(uint64 a) const { return 4; } uint64 one() const { return 6; } void poke() { kept += 20; } uint64 twice(uint8 a) const { return pick(a) * 2; } uint32 low(uint8 a) const { return 1; } Inner& take(uint8 a) { kept = 3; return *this; } uint64 operator+(uint64 n) const { return kept + n + 50; } static uint64 make() { return 3; } Pair both() const { Pair p; p.first = 3; p.second = 4; return p; } }; Inner own; };"], `uint8 small = 1; uint64 big = 1; Mine mine; Mine::Inner own; Inner out; ${result("own.pick(small) * 1000 + own.pick(big) * 100 + out.pick(small) * 10 + out.pick(big)")}`, /functions in the scope of a second struct named 'Inner'/, 3412n],
    "two structs of one name that declare functions, a method called as a statement": [["struct Pair { uint64 first; uint64 second; };", "struct Inner { uint64 kept; Inner() { kept = 1; } Inner(uint64 v) { kept = v; } uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; } uint64 one() const { return 5; } void poke() { kept += 10; } uint64 twice(uint8 a) const { return pick(a) * 2; } uint64 low(uint8 a) const { return 1; } Inner& take(uint8 a) { kept = 1; return *this; } uint64 operator+(uint64 n) const { return kept + n; } static uint64 make() { return 1; } Pair both() const { Pair p; p.first = 1; p.second = 2; return p; } };", "struct Mine { struct Inner { uint64 pad; uint64 kept; Inner() { kept = 3; pad = 0; } Inner(uint64 v) { kept = v + 100; pad = 0; } uint64 pick(uint8 a) const { return 3; } uint64 pick(uint64 a) const { return 4; } uint64 one() const { return 6; } void poke() { kept += 20; } uint64 twice(uint8 a) const { return pick(a) * 2; } uint32 low(uint8 a) const { return 1; } Inner& take(uint8 a) { kept = 3; return *this; } uint64 operator+(uint64 n) const { return kept + n + 50; } static uint64 make() { return 3; } Pair both() const { Pair p; p.first = 3; p.second = 4; return p; } }; Inner own; };"], `uint8 small = 1; uint64 big = 1; Mine mine; Mine::Inner own; Inner out; own.poke(); mine.own.poke(); out.poke(); ${result("own.kept * 10000 + mine.own.kept * 100 + out.kept")}`, /functions in the scope of a second struct named 'Inner'/, 232311n],
    "two structs of one name that declare functions, an operator": [["struct Pair { uint64 first; uint64 second; };", "struct Inner { uint64 kept; Inner() { kept = 1; } Inner(uint64 v) { kept = v; } uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; } uint64 one() const { return 5; } void poke() { kept += 10; } uint64 twice(uint8 a) const { return pick(a) * 2; } uint64 low(uint8 a) const { return 1; } Inner& take(uint8 a) { kept = 1; return *this; } uint64 operator+(uint64 n) const { return kept + n; } static uint64 make() { return 1; } Pair both() const { Pair p; p.first = 1; p.second = 2; return p; } };", "struct Mine { struct Inner { uint64 pad; uint64 kept; Inner() { kept = 3; pad = 0; } Inner(uint64 v) { kept = v + 100; pad = 0; } uint64 pick(uint8 a) const { return 3; } uint64 pick(uint64 a) const { return 4; } uint64 one() const { return 6; } void poke() { kept += 20; } uint64 twice(uint8 a) const { return pick(a) * 2; } uint32 low(uint8 a) const { return 1; } Inner& take(uint8 a) { kept = 3; return *this; } uint64 operator+(uint64 n) const { return kept + n + 50; } static uint64 make() { return 3; } Pair both() const { Pair p; p.first = 3; p.second = 4; return p; } }; Inner own; };"], `uint8 small = 1; uint64 big = 1; Mine mine; Mine::Inner own; Inner out; ${result("(own + 1) * 10000 + (mine.own + 1) * 100 + (out + 1)")}`, /functions in the scope of a second struct named 'Inner'/, 545402n],
    "two structs of one name that declare functions, a constructor": [["struct Pair { uint64 first; uint64 second; };", "struct Inner { uint64 kept; Inner() { kept = 1; } Inner(uint64 v) { kept = v; } uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; } uint64 one() const { return 5; } void poke() { kept += 10; } uint64 twice(uint8 a) const { return pick(a) * 2; } uint64 low(uint8 a) const { return 1; } Inner& take(uint8 a) { kept = 1; return *this; } uint64 operator+(uint64 n) const { return kept + n; } static uint64 make() { return 1; } Pair both() const { Pair p; p.first = 1; p.second = 2; return p; } };", "struct Mine { struct Inner { uint64 pad; uint64 kept; Inner() { kept = 3; pad = 0; } Inner(uint64 v) { kept = v + 100; pad = 0; } uint64 pick(uint8 a) const { return 3; } uint64 pick(uint64 a) const { return 4; } uint64 one() const { return 6; } void poke() { kept += 20; } uint64 twice(uint8 a) const { return pick(a) * 2; } uint32 low(uint8 a) const { return 1; } Inner& take(uint8 a) { kept = 3; return *this; } uint64 operator+(uint64 n) const { return kept + n + 50; } static uint64 make() { return 3; } Pair both() const { Pair p; p.first = 3; p.second = 4; return p; } }; Inner own; };"], `Mine::Inner own(5); Inner out(5); ${result("own.kept * 100 + out.kept")}`, /functions in the scope of a second struct named 'Inner'/, 10505n],
    "two structs of one name that declare functions, a default constructor": [["struct Pair { uint64 first; uint64 second; };", "struct Inner { uint64 kept; Inner() { kept = 1; } Inner(uint64 v) { kept = v; } uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; } uint64 one() const { return 5; } void poke() { kept += 10; } uint64 twice(uint8 a) const { return pick(a) * 2; } uint64 low(uint8 a) const { return 1; } Inner& take(uint8 a) { kept = 1; return *this; } uint64 operator+(uint64 n) const { return kept + n; } static uint64 make() { return 1; } Pair both() const { Pair p; p.first = 1; p.second = 2; return p; } };", "struct Mine { struct Inner { uint64 pad; uint64 kept; Inner() { kept = 3; pad = 0; } Inner(uint64 v) { kept = v + 100; pad = 0; } uint64 pick(uint8 a) const { return 3; } uint64 pick(uint64 a) const { return 4; } uint64 one() const { return 6; } void poke() { kept += 20; } uint64 twice(uint8 a) const { return pick(a) * 2; } uint32 low(uint8 a) const { return 1; } Inner& take(uint8 a) { kept = 3; return *this; } uint64 operator+(uint64 n) const { return kept + n + 50; } static uint64 make() { return 3; } Pair both() const { Pair p; p.first = 3; p.second = 4; return p; } }; Inner own; };"], `uint8 small = 1; uint64 big = 1; Mine mine; Mine::Inner own; Inner out; ${result("own.kept * 100 + mine.own.kept * 10 + out.kept")}`, /functions in the scope of a second struct named 'Inner'/, 331n],
    "two structs of one name that declare functions, a static method": [["struct Pair { uint64 first; uint64 second; };", "struct Inner { uint64 kept; Inner() { kept = 1; } Inner(uint64 v) { kept = v; } uint64 pick(uint8 a) const { return 1; } uint64 pick(uint64 a) const { return 2; } uint64 one() const { return 5; } void poke() { kept += 10; } uint64 twice(uint8 a) const { return pick(a) * 2; } uint64 low(uint8 a) const { return 1; } Inner& take(uint8 a) { kept = 1; return *this; } uint64 operator+(uint64 n) const { return kept + n; } static uint64 make() { return 1; } Pair both() const { Pair p; p.first = 1; p.second = 2; return p; } };", "struct Mine { struct Inner { uint64 pad; uint64 kept; Inner() { kept = 3; pad = 0; } Inner(uint64 v) { kept = v + 100; pad = 0; } uint64 pick(uint8 a) const { return 3; } uint64 pick(uint64 a) const { return 4; } uint64 one() const { return 6; } void poke() { kept += 20; } uint64 twice(uint8 a) const { return pick(a) * 2; } uint32 low(uint8 a) const { return 1; } Inner& take(uint8 a) { kept = 3; return *this; } uint64 operator+(uint64 n) const { return kept + n + 50; } static uint64 make() { return 3; } Pair both() const { Pair p; p.first = 3; p.second = 4; return p; } }; Inner own; };"], `${result("Mine::Inner::make() * 10 + Inner::make()")}`, /functions in the scope of a second struct named 'Inner'/, 31n],
    "two structs of one name that declare functions, only the nested one has a method": [["struct Pair { uint64 first; uint64 second; };", "struct Inner { uint64 kept; uint64 pick(uint8 a) const { return 1; } };", "struct Mine { struct Inner { uint64 pad; uint64 kept; uint64 only() const { return 3; } }; Inner own; };"], `uint8 small = 1; uint64 big = 1; Mine mine; Mine::Inner own; Inner out; ${result("own.only() * 10 + mine.own.only()")}`, /functions in the scope of a second struct named 'Inner'/, 33n],
    "two structs of one name, the owner's method copies its nested one into a local": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; uint64 read() const { Inner copy = own; return copy.kept * 10 + copy.pad; } };"], `Mine mine; mine.own.pad = 5; mine.own.kept = 7; mine.after = 9; Inner out; out.kept = 3; ${result("mine.read() * 10 + out.kept")}`, /functions in the scope of a second struct named 'Inner'/, 753n],
    "two structs of one name, the owner's method asks the size of its nested one": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; uint64 wide() const { return sizeof(Inner); } };"], `Mine mine; mine.own.pad = 5; mine.own.kept = 7; mine.after = 9; Inner out; out.kept = 3; ${result("mine.wide() * 100 + sizeof(Inner)")}`, /functions in the scope of a second struct named 'Inner'/, 1608n],
    "two structs of one name, the owner's static method takes its nested one": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; static uint64 look(const Inner& o) { return o.kept * 10 + o.pad; } };"], `Mine mine; mine.own.pad = 5; mine.own.kept = 7; mine.after = 9; Inner out; out.kept = 3; ${result("Mine::look(mine.own) * 10 + out.kept")}`, /functions in the scope of a second struct named 'Inner'/, 753n],
    "two structs of one name, the owner's method template names its nested one": [["struct Inner { uint64 kept; };", "struct Mine { struct Inner { uint64 pad; uint64 kept; }; Inner own; uint64 after; template <typename T> uint64 read(T more) const { Inner copy = own; return copy.kept * 10 + copy.pad + more; } };"], `Mine mine; mine.own.pad = 5; mine.own.kept = 7; mine.after = 9; ${result("mine.read(1)")}`, /functions in the scope of a second struct named 'Inner'/, 76n],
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

    describe("what both compilers refuse", () => {
        for (const [name, [members, body, message, fileScope]] of Object.entries(REFUSED_BY_BOTH)) {
            test(name, async () => {
                expect(await errorsOf(contract(members, body, fileScope))).toMatch(message);
            });

            toolchainTest(`${name}, as clang refuses it`, wasiToolchain(), async () => {
                expect(await clangBuilds(NAME, contract(members, body, fileScope), "edge")).toBe(false);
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
