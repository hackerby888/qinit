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

const TABLES: Record<string, Rows> = {
    "a helper of the contract": HELPERS,
    "a method of a struct": METHODS,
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
    "struct methods that part after the first parameter": [["struct Box { uint64 kept; uint64 pick(uint64 a, uint8 b) const { return 1; } uint64 pick(uint64 a, uint64 b) const { return 2; } };"], `Box box; ${SMALL_AND_BIG} ${result("box.pick(5, small) + box.pick(5, big) * 10")}`, CHOICE("Box::pick"), 21n],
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
