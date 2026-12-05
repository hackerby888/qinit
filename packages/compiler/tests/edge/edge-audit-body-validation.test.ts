// Every function body is checked, whatever declares it: a template, a later overload, a friend, a method of a class template.
import { beforeAll, describe, expect, test } from "bun:test";
import { initK12 } from "@qinit/core";
import { DiagnosticSeverity } from "../../src/shared/enums";
import { toolchainTest, wasiToolchain } from "../support/container-toolchains";
import { edgeCompiler, edgeProbe } from "../support/edge-compile";
import { clangState } from "../support/parity-runner";
import { HAS_CORE } from "../../../../test-utils/paths";

const NAME = "BodyEdge";
const compile = edgeCompiler(NAME);
const probe = edgeProbe(NAME);

const TYPES = `
  static constexpr uint64 SIZE = 2;
  struct Pair { uint64 first; uint64 second; };
  struct Triple { uint64 first; uint64 second; uint64 third; };
  struct Other { uint64 only; };`;

const contract = (fileScope: string, members: string, locals: string, body: string) => `using namespace QPI;
${fileScope}
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
${TYPES}
  ${members}
  struct StateData { uint64 result; };
  struct Go_input {}; struct Go_output {};
  struct Go_locals { uint64 wide; Pair pair; Other other; Array<uint64, 4> list; ${locals} };
  PUBLIC_PROCEDURE_WITH_LOCALS(Go) { ${body} }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Go, 1); }
};`;

async function errorsOf(source: string): Promise<string> {
    const errors = (await compile(source)).diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.ERROR);

    return errors.map((diagnostic) => diagnostic.message).join("\n");
}

// where a body can stand: the text at file scope, the text in the contract, the locals it needs, and the call that reaches it.
type Kind = (body: string) => [fileScope: string, members: string, locals: string, call: string];

const KINDS: Record<string, Kind> = {
    "a member function": (body) => ["", `static uint64 probe(uint64 value) { ${body} }`, "", "probe(1)"],
    "a member function template": (body) => ["", `template <typename T> static uint64 probe(T seed, uint64 value) { ${body} }`, "", "probe((uint8)0, 1)"],
    "a second overload": (body) => ["", `static uint64 probe(uint64 value) { return value; } static uint64 probe(uint64 value, uint64 more) { ${body} }`, "", "probe(1, 2)"],
    "a third overload": (body) => ["", `static uint64 probe(uint64 value) { return value; } static uint64 probe(uint64 value, uint64 more) { return value; } static uint64 probe(uint64 value, uint64 more, uint64 last) { ${body} }`, "", "probe(1, 2, 3)"],
    "a function at file scope": (body) => [`static uint64 probe(uint64 value) { ${body} }`, "", "", "probe(1)"],
    "a function template at file scope": (body) => [`template <typename T> static uint64 probe(T seed, uint64 value) { ${body} }`, "", "", "probe((uint8)0, 1)"],
    "a function in a namespace": (body) => [`namespace Tools { static uint64 probe(uint64 value) { ${body} } }`, "", "", "Tools::probe(1)"],
    "a function template in a namespace": (body) => [`namespace Tools { template <typename T> static uint64 probe(T seed, uint64 value) { ${body} } }`, "", "", "Tools::probe((uint8)0, 1)"],
    "a method of a struct": (body) => ["", `struct Box { uint64 kept; uint64 probe(uint64 value) { ${body} } };`, "Box box;", "locals.box.probe(1)"],
    "a method template of a struct": (body) => ["", `struct Box { uint64 kept; template <typename T> uint64 probe(T seed, uint64 value) { ${body} } };`, "Box box;", "locals.box.probe((uint8)0, 1)"],
    "a second overload of a method": (body) => ["", `struct Box { uint64 kept; uint64 probe(uint64 value) { return value; } uint64 probe(uint64 value, uint64 more) { ${body} } };`, "Box box;", "locals.box.probe(1, 2)"],
    "a method of a class template": (body) => ["", `template <typename T> struct Holder { T kept; uint64 probe(uint64 value) { ${body} } };`, "Holder<uint64> holder;", "locals.holder.probe(1)"],
    "a method template of a class template": (body) => ["", `template <typename T> struct Holder { T kept; template <typename U> uint64 probe(U seed, uint64 value) { ${body} } };`, "Holder<uint64> holder;", "locals.holder.probe((uint8)0, 1)"],
    "a method of a class template at file scope": (body) => [`template <typename T> struct Holder { T kept; uint64 probe(uint64 value) { ${body} } };`, "", "Holder<uint64> holder;", "locals.holder.probe(1)"],
    "a method of a struct at file scope": (body) => [`struct Box { uint64 kept; uint64 probe(uint64 value) { ${body} } };`, "", "Box box;", "locals.box.probe(1)"],
    "a method of a struct in a struct": (body) => ["", `struct Outer { struct Box { uint64 kept; uint64 probe(uint64 value) { ${body} } }; Box box; };`, "Outer outer;", "locals.outer.box.probe(1)"],
    "a member operator": (body) => ["", `struct Box { uint64 kept; uint64 operator+(uint64 value) const { ${body} } };`, "Box box;", "(locals.box + 1)"],
    "a friend operator": (body) => ["", `struct Box { uint64 kept; friend uint64 operator+(const Box& box, uint64 value) { ${body} } };`, "Box box;", "(locals.box + 1)"],
    "an operator at file scope": (body) => [`struct Box { uint64 kept; }; static uint64 operator+(const Box& box, uint64 value) { ${body} }`, "", "Box box;", "(locals.box + 1)"],
    "a function in an extern block": (body) => [`extern "C" { static uint64 probe(uint64 value) { ${body} } }`, "", "", "probe(1)"],
    "a constructor": (body) => ["", `struct Made { uint64 kept; Made(uint64 value) { ${body.replace(/return ([^;]*);/, "kept = $1;")} } };`, "", "Made(1).kept"],
};

// a body that returns nothing has no return to miss.
const VOID_KINDS = new Set(["a constructor"]);

// one body the checks pass and three they refuse; each refused one is valid to the lowering, so only the checks stand in its way.
const CLEAN = "return value + 1;";
const BAD_BODIES: Record<string, [body: string, message: RegExp]> = {
    "an assignment to a const local": ["const uint64 held = 1; held = 2; return held + value;", /cannot assign to const 'held'/],
    "a use after the block closed": ["{ uint64 held = 1; } return held + value;", /'held' is used before its declaration/],
    "no return": ["value++;", /must return a value/],
};

const HELPERS = `
  static uint64 take(uint64 value) { return value; }
  static void five(uint64& target) { target = 5; }
  static uint64 sumPair(const Pair& pair) { return pair.first + pair.second; }
  uint64 instanceOnly() { return 3; }`;

// the two templates a rule is tried in; the helpers a body calls by a bare name live beside it, where the checks know their signatures.
const TEMPLATES: Record<string, (rule: Rule) => [members: string, locals: string]> = {
    "in a function template": (rule) => [`${HELPERS} template <typename T> static ${rule.returns ?? "uint64"} probe(T seed, ${rule.parameters ?? "uint64 value"}) { ${rule.body} }`, ""],
    "in a method of a class template": (rule) => [`template <typename T> struct Holder { T kept; ${HELPERS} ${rule.static ? "static " : ""}${rule.returns ?? "uint64"} probe(${rule.parameters ?? "uint64 value"}) { ${rule.body.replace(/probe\(\(uint8\)0, /g, "probe(")} } };`, "Holder<uint64> holder;"],
};

interface Rule {
    body: string;
    message: RegExp;
    returns?: string;
    parameters?: string;
    // the rule is about a static body, so the method that carries it is static too.
    static?: boolean;
}

const RULES: Record<string, Rule> = {
    "a use before the declaration": { body: "uint64 got = held; uint64 held = 1; return got + held;", message: /'held' is used before its declaration/ },
    "a use after the block closed": { body: "{ uint64 held = 1; } return held;", message: /'held' is used before its declaration/ },
    "the same name twice": { body: "uint64 held = 1; uint64 held = 2; return held;", message: /'held' is already declared in this scope/ },
    "a local that redeclares a parameter": { body: "uint64 value = 2; return value;", message: /'value' is already declared in this scope/ },
    "an assignment to a const local": { body: "const uint64 held = 1; held = 2; return held;", message: /cannot assign to const 'held'/ },
    "an assignment to a const local of the template's type": { body: "const T held = 1; held = 2; return held;", message: /cannot assign to const 'held'/ },
    "an increment of a const local": { body: "const uint64 held = 1; held++; return held;", message: /cannot assign to const 'held'/ },
    "an assignment to a const parameter": { parameters: "const uint64& value", body: "value = 2; return value;", message: /cannot assign to const 'value'/ },
    "the address of a literal": { body: "const uint64* at = &5; return *at;", message: /cannot take the address of a literal/ },
    "a division by a constant zero": { body: "return value / 0;", message: /constant division by zero/ },
    "a static local": { body: "static uint64 held = 0; held++; return held;", message: /static local variable 'held' is not allowed/ },
    "a void variable": { body: "void held; return 1;", message: /variable 'held' cannot have type void/ },
    "continue outside a loop": { body: "if (value == 99) { continue; } return 1;", message: /continue statement is outside a loop/ },
    "break outside a loop": { body: "if (value == 99) { break; } return 1;", message: /break is only valid inside a loop or switch/ },
    "a case label twice": { body: "switch (value) { case 1: return 10; case 1: return 20; default: return 30; }", message: /duplicate case label/ },
    "a case label that is a local": { body: "uint64 other = 1; switch (value) { case other: return 10; default: return 30; }", message: /case label must be an? (integral )?constant expression/ },
    "a case label that is a parameter": { body: "switch (1) { case value: return 10; default: return 30; }", message: /case label must be a constant expression/ },
    "a default label twice": { body: "switch (value) { default: return 10; default: return 30; }", message: /duplicate default label/ },
    "a value returned from a void function": { returns: "void", body: "return 1;", message: /void function 'probe' cannot return a value/ },
    "no return at all": { body: "value++;", message: /function 'probe' must return a value/ },
    "a path that falls off the end": { body: "if (value == 99) { return 1; }", message: /has a reachable fallthrough path without a return value/ },
    "a scalar returned as a struct": { returns: "Pair", body: "return 5;", message: /cannot convert scalar expression to aggregate 'Pair'/ },
    "another struct returned": { returns: "Pair", body: "Other other; other.only = 1; return other;", message: /return type mismatch: cannot convert 'Other' to 'Pair'/ },
    "another struct assigned": { body: "Pair pair; Other other; other.only = 1; pair = other; return pair.first;", message: /incompatible aggregate assignment from 'Other' to 'Pair'/ },
    "too many arguments to a helper": { body: "return take(1, 2);", message: /'take' expects 1 argument\(s\) but got 2/ },
    "too few arguments to a helper": { body: "return take();", message: /'take' expects 1 argument\(s\) but got 0/ },
    "a literal to a mutable reference": { body: "five(7); return 1;", message: /argument 1 to 'five' cannot bind to a non-const reference/ },
    "a sum to a mutable reference": { body: "uint64 held = 1; five(held + 1); return held;", message: /argument 1 to 'five' cannot bind to a non-const reference/ },
    "a const local to a mutable reference": { body: "const uint64 held = 1; five(held); return held;", message: /argument 1 to 'five' cannot bind to a non-const reference/ },
    "another struct as an argument": { body: "Other other; other.only = 1; return sumPair(other);", message: /argument 1 to 'sumPair' has incompatible aggregate type 'Other'/ },
    "too many array initializers": { body: "uint64 list[2] = {1, 2, 3}; return list[0];", message: /too many initializers for array bound 2/ },
    "too many struct initializers": { body: "Pair pair = {1, 2, 3}; return pair.first;", message: /too many initializers for aggregate 'Pair'/ },
    "an instance member from a static body": { static: true, body: "return instanceOnly();", message: /cannot call non-static member function 'instanceOnly' from a static context/ },
    "an array set with one argument": { body: "Array<uint64, 4> list; list.set(1); return 1;", message: /container set expects 2 argument\(s\) but got 1/ },
    "an array get with two arguments": { body: "Array<uint64, 4> list; return list.get(1, 2);", message: /container get expects 1 argument but got 2/ },
    "a false static_assert": { body: 'static_assert(1 == 2, "never"); return 1;', message: /static assertion failed: never/ },
    "a call to itself": { body: "if (value == 0) { return 0; } return probe((uint8)0, value - 1) + 1;", message: /recursion is not allowed in a contract: probe -> probe/ },
};

const PAIR = "locals.pair.first = 3; locals.pair.second = 4;";
const result = (expression: string) => `state.mut().result = ${expression};`;

// what a template parameter names is unknown until the template is used: a check that compares types must pass each of these.
const ACCEPTED: Record<string, [members: string, body: string, expected: bigint, locals?: string]> = {
    "a value of the template's type returned as a struct": ["template <typename T> static Pair conv(T value) { return value; }", `${PAIR} locals.pair = conv(locals.pair); ${result("locals.pair.first + locals.pair.second")}`, 7n],
    "a const reference of the template's type returned as a struct": ["template <typename T> static Pair conv(const T& value) { return value; }", `${PAIR} locals.pair = conv(locals.pair); ${result("locals.pair.first + locals.pair.second")}`, 7n],
    "a reference of the template's type returned as a struct": ["template <typename T> static Pair conv(T& value) { return value; }", `${PAIR} locals.pair = conv(locals.pair); ${result("locals.pair.first + locals.pair.second")}`, 7n],
    "a const value of the template's type returned as a struct": ["template <typename T> static Pair conv(const T value) { return value; }", `${PAIR} locals.pair = conv(locals.pair); ${result("locals.pair.first + locals.pair.second")}`, 7n],
    "a member type of the template's type returned as a struct": ["struct Wrap { typedef Pair Inner; uint64 pad; }; template <typename T> struct Holder { uint64 kept; Pair conv(typename T::Inner value) { return value; } };", `${PAIR} locals.pair = locals.holder.conv(locals.pair); ${result("locals.pair.first + locals.pair.second")}`, 7n, "Holder<Wrap> holder;"],
    "a cast to the template's type returned as a struct": ["template <typename T> static Pair conv(T value) { return (T)value; }", `${PAIR} locals.pair = conv(locals.pair); ${result("locals.pair.first + locals.pair.second")}`, 7n],
    "a value of the template's type assigned to a struct": ["template <typename T> static uint64 sum(T value) { Pair pair; pair = value; return pair.first + pair.second; }", `${PAIR} ${result("sum(locals.pair)")}`, 7n],
    "a struct returned as the template's type": ["template <typename T> static T make(uint64 seed) { Pair pair; pair.first = seed; pair.second = 4; return pair; }", `locals.pair = make<Pair>(3); ${result("locals.pair.first + locals.pair.second")}`, 7n],
    "an array of the template's type returned": ["template <typename T> static Array<T, 4> make(T seed) { Array<uint64, 4> list; list.setAll(seed); return list; }", `locals.list = make((uint64)7); ${result("locals.list.get(3)")}`, 7n],
    "a value of the template's type to a struct parameter": ["static uint64 sumPair(const Pair& pair) { return pair.first + pair.second; } template <typename T> static uint64 pass(T value) { return sumPair(value); }", `${PAIR} ${result("pass(locals.pair)")}`, 7n],
    "a value parameter named like a constant, as an array bound": ["template <uint64 SIZE> static uint64 count() { uint64 list[SIZE] = {1, 2, 3}; return list[2] + SIZE; }", result("count<3>()"), 6n],
    "a value parameter named like a constant, as a case label": ["template <uint64 SIZE> static uint64 pick(uint64 value) { switch (value) { case SIZE: return 1; case 2: return 2; default: return 3; } }", result("pick<5>(5) * 10 + pick<5>(2)"), 12n],
    "a type parameter named like a struct": ["template <typename Pair> static uint64 fill() { Pair made = {1, 2, 3}; return made.third; }", result("fill<Triple>()"), 3n],
    "a method of a class template returns its parameter": ["template <typename T> struct Holder { T kept; Pair conv(T value) { return value; } };", `${PAIR} locals.pair = locals.holder.conv(locals.pair); ${result("locals.pair.first + locals.pair.second")}`, 7n, "Holder<Pair> holder;"],
    "a method of a class template sized by its parameter": ["template <uint64 SIZE> struct Sized { uint64 kept; uint64 last() { uint64 list[SIZE] = {1, 2, 3}; return list[2]; } };", result("locals.sized.last()"), 3n, "Sized<3> sized;"],
    "a template calls a helper with a default argument": ["static uint64 withDefault(uint64 a, uint64 b = 5) { return a + b; } template <typename T> static uint64 through(T value) { return withDefault(value); }", result("through((uint8)1)"), 6n],
    "a template with a default argument of its own": ["template <typename T> static uint64 plus(T value, uint64 more = 5) { return value + more; }", result("plus((uint8)1)"), 6n],
    "a template writes through its reference": ["template <typename T> static void setTo(T& target, uint64 value) { target = value; }", `locals.wide = 1; setTo(locals.wide, 9); ${result("locals.wide")}`, 9n],
    "a const local of the template's type": ["template <typename T> static uint64 keep(T value) { const T held = value; T copy = held; copy += 1; return copy; }", result("keep((uint64)8)"), 9n],
    "a void template that returns early": ["template <typename T> static void bump(T& target) { if (target > 100) { return; } target += 1; }", `locals.wide = 1; bump(locals.wide); ${result("locals.wide")}`, 2n],
    "a template that returns its type": ["template <typename T> static T largest(T a, T b) { if (a > b) { return a; } return b; }", result("largest((uint64)3, (uint64)9)"), 9n],
    "two templates of one name": ["template <typename T> static uint64 size(T a) { return sizeof(T); } template <typename T> static uint64 size(T a, T b) { return 2 * sizeof(T); }", result("size((uint8)1) * 100 + size((uint32)1, (uint32)2)"), 108n],
    "a friend operator with a const local": ["struct Stamp { uint64 a; friend bool operator==(const Stamp& left, const Stamp& right) { const uint64 same = left.a == right.a ? 1 : 0; return same == 1; } };", `locals.stampA.a = 1; locals.stampB.a = 1; ${result("locals.stampA == locals.stampB ? 5 : 6")}`, 5n, "Stamp stampA; Stamp stampB;"],
};

describe.skipIf(!HAS_CORE)("edge audit — every function body is checked", () => {
    beforeAll(async () => {
        await initK12();
    });

    for (const [kindName, kind] of Object.entries(KINDS)) {
        describe(kindName, () => {
            // the clean body first: a kind that cannot compile at all would make every refusal below say nothing.
            test("compiles a clean body", async () => {
                const [fileScope, members, locals, call] = kind(CLEAN);
                expect((await probe(contract(fileScope, members, locals, result(call)))).resultWord).toBe(2n);
            });

            for (const [name, [body, message]] of Object.entries(BAD_BODIES)) {
                test.skipIf(name === "no return" && VOID_KINDS.has(kindName))(`refuses ${name}`, async () => {
                    const [fileScope, members, locals, call] = kind(body);
                    expect(await errorsOf(contract(fileScope, members, locals, result(call)))).toMatch(message);
                });
            }
        });
    }

    for (const [templateName, template] of Object.entries(TEMPLATES)) {
        describe(`a rule ${templateName}`, () => {
            for (const [name, rule] of Object.entries(RULES)) {
                test(name, async () => {
                    const [members, locals] = template(rule);
                    expect(await errorsOf(contract("", members, locals, result("1")))).toMatch(rule.message);
                });
            }
        });
    }

    // the lowering takes the function for a call meant for the template and drops the extra argument, so the pair stays refused until it can choose.
    test("a template beside a function of its name stays refused", async () => {
        const members = "static uint64 probe(uint64 value) { return value; } template <typename T> static uint64 probe(T seed, uint64 value) { return value + 1; }";
        expect(await errorsOf(contract("", members, "", result("probe((uint8)0, 1)")))).toMatch(/'probe' expects 1 argument\(s\) but got 2/);
    });

    // a value the template has not been given yet cannot be compared: the lowering says what it cannot do, where a type check would name a mismatch that is not one.
    test("an array sized by a product of the template's value is not called a mismatch", async () => {
        const members = "template <uint64 HALF> static Array<uint64, HALF * 2> make(uint64 seed) { Array<uint64, 4> list; list.setAll(seed); return list; }";
        expect(await errorsOf(contract("", members, "", `locals.list = make<2>(7); ${result("locals.list.get(3)")}`))).toMatch(/cannot evaluate 'HALF' as a constant/);
    });

    // the member type of a template instance is a type the checks cannot name, in a template or out of one.
    test("a member type of a template instance is not called a scalar", async () => {
        const members = "template <typename T> struct Sel { typedef T type; uint64 pad; }; struct Plain { uint64 kept; Pair conv(Sel<Pair>::type value) { return value; } };";
        const text = await errorsOf(contract("", members, "Plain plain;", `${PAIR} locals.pair = locals.plain.conv(locals.pair); ${result("locals.pair.first")}`));
        expect(text).toMatch(/aggregate return expression is not addressable/);
        expect(text).not.toMatch(/cannot convert scalar expression/);
    });

    describe("after a template, a name means what it meant before", () => {
        test("a constant named like a value parameter", async () => {
            const members = "template <uint64 SIZE> static uint64 count() { uint64 list[SIZE] = {1, 2, 3}; return list[2]; } static uint64 after() { uint64 list[SIZE] = {1, 2, 3}; return list[0]; }";
            expect(await errorsOf(contract("", members, "", result("after()")))).toMatch(/too many initializers for array bound 2/);
        });

        test("a struct named like a type parameter", async () => {
            const members = "template <typename Pair> static uint64 fill() { Pair made = {1, 2, 3}; return made.third; } static Pair after() { return 5; }";
            expect(await errorsOf(contract("", members, "", result("1")))).toMatch(/cannot convert scalar expression to aggregate 'Pair'/);
        });
    });

    describe("what a template may still do", () => {
        for (const [name, [members, body, expected, locals]] of Object.entries(ACCEPTED)) {
            test(name, async () => {
                expect((await probe(contract("", members, locals ?? "", body))).resultWord).toBe(expected);
            });

            toolchainTest(`${name}, as clang builds it`, wasiToolchain(), async () => {
                const clang = await clangState(NAME, contract("", members, locals ?? "", body), "edge");
                expect(clang.resultWord).toBe(expected);
                expect((await probe(contract("", members, locals ?? "", body))).digest).toBe(clang.digest);
            });
        }
    });
});
