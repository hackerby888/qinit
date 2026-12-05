// A scalar held in a wasm local has no address: a `T&` or `T*` parameter gets a slot that is copied in at the call and read back after it, at the local's own width.
import { beforeAll, describe, expect, test } from "bun:test";
import { initK12 } from "@qinit/core";
import { DiagnosticSeverity } from "../../src/shared/enums";
import { toolchainTest, wasiToolchain } from "../support/container-toolchains";
import { edgeCompiler, edgeProbe } from "../support/edge-compile";
import { clangState } from "../support/parity-runner";
import { HAS_CORE } from "../../../../test-utils/paths";

const NAME = "SpillEdge";
const compile = edgeCompiler(NAME);
const probe = edgeProbe(NAME);

const SCALARS = { sint8: 8, sint16: 16, sint32: 32, sint64: 64, uint8: 8, uint16: 16, uint32: 32, uint64: 64 } as const;
type Scalar = keyof typeof SCALARS;
const SCALAR_NAMES = Object.keys(SCALARS) as Scalar[];

// what `state.mut().result = <local of this type>` leaves: the value cut to the type, then widened to 64 bits by its sign.
function stored(type: Scalar, value: bigint): bigint {
    const cut = type.startsWith("s") ? BigInt.asIntN(SCALARS[type], value) : BigInt.asUintN(SCALARS[type], value);

    return BigInt.asUintN(64, cut);
}

const BIG = 0x1234567890abcdefn;

const TYPE_HELPERS = SCALAR_NAMES.map(
    (type) => `
  static void five_${type}(${type}& target) { target = 5; }
  static void negate_${type}(${type}& target) { target = (${type})(0 - target); }
  static void big_${type}(${type}& target) { target = (${type})0x1234567890ABCDEFULL; }
  static void twice_${type}(${type}& target, const ${type}& amount) { target += amount; target += amount; }`,
).join("");

const BEFORE = `
namespace SpillTools {
  inline void five32(sint32& target) { target = 5; }
  inline void five64(sint64& target) { target = 5; }
  inline void addTwice64(uint64& target, const uint64& amount) { target += amount; target += amount; }
}
struct Probe { uint64 a; };
inline bool operator>>(const Probe& probe, sint32& out) { out = 5; return true; }`;

const MEMBERS = `${TYPE_HELPERS}
  enum class Small : uint8 { A = 1, B = 200 };
  enum Plain { PN = -1, PA = 1, PB = 70000 };
  typedef sint16 Small16;
  struct Pair { uint64 first; uint64 second; };
  struct Holder { sint32 narrow; uint64 wide; };
  static void setSmall(Small& target) { target = Small::B; }
  static uint64 readSmall(Small& target) { return (uint64)target; }
  static void setPlain(Plain& target) { target = PB; }
  static void setBool(bool& target, uint64 value) { target = value != 0; }
  static void setInt(int& target) { target = 5; }
  static void setFivePointer(sint32* target) { *target = 5; }
  static void setByte(uint8* target) { *target = 5; }
  static void setVoid(void* target) { *(sint32*)target = 5; }
  static void setPair(Pair& target) { target.first = 5; target.second = 6; }
  static Pair makePair(sint32& target) { Pair made; made.first = 9; made.second = 0; target = 5; return made; }
  static uint64 fiveAnd(sint32& target) { target = 5; return 1; }
  static uint64 addOne(uint64 value) { return value + 1; }
  static sint64 passBack(sint32& target) { target = 5; return target; }
  static sint64 viaReturn() { sint32 held = -1; return passBack(held) + 100; }
  static uint64 below(sint8& target) { target += 50; return target > 0 ? 1 : 0; }
  static void addHundred(uint8& target) { target += 100; }
  static uint64 throughParameter(sint32 held) { five_sint32(held); return held; }
  static sint64 negatedParameter(sint32 held) { negate_sint32(held); return held; }
  static uint64 viaTypedef(Small16 held) { five_sint16(held); return held; }
  static sint64 wrapTypedef(Small16 held) { held = 40000; return held; }
  static sint64 bumpTypedef(Small16 held) { held++; return held; }
  static void outer(sint32& target) { five_sint32(target); }
  static uint64 readOnly(sint32& target) { return target < 0 ? 1 : 2; }
  static uint64 readConst(const sint32& target) { return target < 0 ? 1 : 2; }
  static void setBoth(sint8& small, sint32& wide) { small = 5; wide = 6; }
  static void both(sint32& first, sint32& second) { first = 5; second = second + 1; }
  static void mixed(sint32& target, sint32 value) { target = value + 10; }
  static uint64 isNull(sint32* target) { return target == nullptr ? 1 : 2; }
  static uint64 referenceIsNull(uint64& target) { return &target == nullptr ? 1 : 2; }
  static uint64 lowHalf(uint64 held) { return *(uint32*)&held; }
  static void addTwice(uint64& target, const uint64& amount) { target += amount; target += amount; }
  static void addTwiceReversed(const uint64& amount, uint64& target) { target += amount; target += amount; }
  static void addBoth(const uint64& first, uint64& target, const uint64& second) { target += first; target += second; }
  static uint64 readAfter(uint64& target, const uint64& seen) { target = 9; return seen; }
  static uint64 relayRead(uint64& target, const uint64& seen) { target = 9; return addOne(seen); }
  static void relayTwo(uint64& target, const uint64& amount) { addTwice(target, amount); }
  static uint64 viaParameterTwice(uint64 held) { addTwice(held, held); return held; }
  static void viaReference(uint64& held) { addTwice(held, held); }
  static void addWide(sint32& target, const sint64& amount) { target += (sint32)amount; target += (sint32)amount; }
  static void addDefault(uint64& target, const uint64& amount = 5) { target += amount; }
  static uint64 sumConst(const uint64& first, const uint64& second) { return first + second; }
  template <typename T> static void addTwiceT(T& target, const T& amount) { target += amount; target += amount; }
  struct Acc {
    uint64 total;
    void addTwiceSelf(const uint64& amount) { total += amount; total += amount; }
    void addTwice(uint64& target, const uint64& amount) { target += amount; target += amount; }
    void relay(uint64& out) { uint64 held = 1; addTwice(held, held); out = held; }
    Acc& chain(uint64& target, const uint64& amount) { target += amount; target += amount; return *this; }
  };
  static sint32 bumpH(sint32& target) { target += 1; return target; }
  static uint64 nextH(uint64& target) { target += 1; return 7; }
  static void addH(sint32& target, sint32 amount) { target += amount; }
  static void addReversedH(sint32 amount, sint32& target) { target += amount; }
  static void pick(sint32& target) { target = 5; }
  static void pick(uint64& target) { target = 6; }
  template <typename T> static void fiveT(T& target) { target = 5; }
  template <typename T> static void addCap(T& target) { target += 100; if (target > 255) { target = 1; } }
  template <typename T> static uint64 widthOf(T& target) { return sizeof(T); }
  template <typename T> static T twice(T value) { return value + value; }
  struct Owner { static void five32(sint32& target) { target = 5; } static void five64(sint64& target) { target = 5; } static void addTwice(uint64& target, const uint64& amount) { target += amount; target += amount; } };
  struct Taker { uint64 seen; Taker(sint32& target) { target = 5; seen = 1; } };
  struct Maker { uint64 seen; Maker() { sint32 held = -1; five_sint32(held); seen = held; } };
  struct Reader { uint64 reads; bool operator>>(sint32& out) { out = 5; reads++; return true; } };
  struct Two { uint64 last; void put(sint32& target) { target = 5; last = 1; } void put(uint64& target) { target = 6; last = 2; } };
  struct Setter {
    uint64 calls;
    void put32(sint32& target) { target = 5; calls++; }
    void put64(sint64& target) { target = 5; calls++; }
    void negate32(sint32& target) { target = -target; calls++; }
    uint64 putOne(sint32& target) { target = 5; calls++; return 1; }
    bool putOk(sint32& target) { target = 5; calls++; return true; }
    Pair putPair(sint32& target) { Pair made; made.first = 9; made.second = 0; target = 5; return made; }
    void putPointer(sint32* target) { *target = 5; calls++; }
    void putVoid(void* target) { *(sint32*)target = 5; calls++; }
    void putBoth(sint8& small, sint32& wide) { small = 5; wide = 6; }
    void both(sint32& first, sint32& second) { first = 5; second = second + 1; }
    void addHundred(uint8& target) { target += 100; }
    uint64 below(sint8& target) { target += 50; calls++; return target > 0 ? 1 : 0; }
    uint64 isNull(sint32* target) { return target == nullptr ? 1 : 2; }
    void relay32(uint64& out) { sint32 held = -1; put32(held); out = held; }
    void relayNegated(sint64& out) { sint32 held = 7; negate32(held); out = held; }
    uint64 viaParameter(sint32 held) { put32(held); return held; }
    uint64 relayValue() { sint32 held = -1; uint64 got = putOne(held); return got * 100 + held; }
    Setter& chain32(sint32& target) { target = 5; calls++; return *this; }
    Setter& chain64(sint64& target) { target = 5; calls++; return *this; }
    Setter& chainParameter(sint32 held) { five_sint32(held); calls += held; return *this; }
    sint32& same(sint32& target) { return target; }
    uint64& sameWide(uint64& target) { return target; }
  };
  struct Counter {
    uint64 calls;
    uint64 bump(sint32& target) { target += 1; calls++; return target; }
    uint64 next(uint64& target) { target += 1; return 7; }
    void add(sint32& target, sint32 amount) { target += amount; }
    void addReversed(sint32 amount, sint32& target) { target += amount; }
    uint64 take(sint32 held) { return held; }
    Counter& keep(sint32 held) { calls += held; return *this; }
  };`;

const contract = (body: string) => `using namespace QPI;
${BEFORE}
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
${MEMBERS}
  struct StateData { uint64 result; sint32 narrow; Setter setter; };
  struct Go_input {}; struct Go_output { sint32 narrow; };
  struct Go_locals { sint32 narrow; uint64 wide; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Go) { ${body} }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Go, 1); }
};`;

type Rows = Record<string, [string, bigint]>;

const result = (expression: string) => `state.mut().result = ${expression};`;
const SETTER = "Setter setter; setter.calls = 0; ";
const COUNTER = "Counter counter; counter.calls = 0; sint32 value = 0; ";

// the three things a callee does through the reference: a small positive over a negative, a negation, and a pattern wider than the type.
const TYPES: Rows = Object.fromEntries(
    SCALAR_NAMES.flatMap((type) => [
        [`${type}: a small positive over all ones`, [`${type} value = (${type})-1; five_${type}(value); ${result("value")}`, 5n]],
        [`${type}: negated by the callee`, [`${type} value = 7; negate_${type}(value); ${result("value")}`, stored(type, -7n)]],
        [`${type}: a pattern wider than the type`, [`${type} value = (${type})-1; big_${type}(value); ${result("value")}`, stored(type, BIG)]],
    ]),
);

const OTHER_TYPES: Rows = {
    "bool set by the callee": [`bool flag = false; setBool(flag, 7); ${result("flag ? 11 : 22")}`, 11n],
    "bool cleared by the callee": [`bool flag = true; setBool(flag, 0); ${result("flag ? 11 : 22")}`, 22n],
    "an enum over uint8": [`Small value = Small::A; setSmall(value); ${result("(uint64)value")}`, 200n],
    "an enum over uint8, read by the callee": [`Small value = Small::B; ${result("readSmall(value)")}`, 200n],
    "a plain enum that held a negative": [`Plain value = PN; setPlain(value); ${result("(uint64)value")}`, 70000n],
    "a typedef of sint16": [`Small16 value = -1; five_sint16(value); ${result("value")}`, 5n],
    "an auto local deduced as sint8": [`auto value = (sint8)-1; five_sint8(value); ${result("value")}`, 5n],
    "a native int": [`int value = -1; setInt(value); ${result("value")}`, 5n],
};

const VARIABLES: Rows = {
    "a local declared in a for header": [`uint64 seen = 0; uint64 rounds = 0; for (sint32 held = -1; rounds < 1; rounds++) { five_sint32(held); seen = held; } ${result("seen")}`, 5n],
    "a block local that shadows": [`sint32 value = 9; { sint32 value = -1; five_sint32(value); ${result("value")} }`, 5n],
    "a by-value parameter of a helper": [result("throughParameter(-1)"), 5n],
    "a by-value parameter the callee negates": [result("negatedParameter(7) + 10"), 3n],
    "a by-value parameter of a compiled method": [`${SETTER}${result("setter.viaParameter(-1)")}`, 5n],
    "a by-value parameter of a method that returns its object": [`${SETTER}uint64 seen = setter.chainParameter(-1).calls; ${result("seen")}`, 5n],
    "a local of a default constructor": [`Maker maker; ${result("maker.seen")}`, 5n],
    "a by-value parameter of a typedef type": [result("viaTypedef(-1)"), 5n],
    "a typedef parameter assigned past its width": [result("wrapTypedef(1)"), stored("sint16", 40000n)],
    "a typedef parameter incremented past its width": [result("bumpTypedef(32767)"), stored("sint16", 32768n)],
};

const SPELLINGS: Rows = Object.fromEntries(
    Object.entries({
        "the bare name": "five_sint32(value)",
        "in parentheses": "five_sint32((value))",
        "in two pairs of parentheses": "five_sint32(((value)))",
        "its address": "setFivePointer(&value)",
        "its address in parentheses": "setFivePointer((&value))",
        "the address of a parenthesized name": "setFivePointer(&(value))",
        "its address as void*": "setVoid(&value)",
        "its address through a C cast": "setFivePointer((sint32*)&value)",
        "its address through reinterpret_cast": "setFivePointer(reinterpret_cast<sint32*>(&value))",
        "a method given the name in parentheses": `${SETTER}setter.put32((value))`,
        "a method given its address": `${SETTER}setter.putPointer(&value)`,
        "a method given its address as void*": `${SETTER}setter.putVoid(&value)`,
    }).map(([name, call]) => [name, [`sint32 value = -1; ${call}; ${result("value")}`, 5n]]),
);

// one byte of a wider local: the other three keep what they held.
const NARROWER_POINTERS: Rows = {
    "a byte pointer into a sint32": [`sint32 value = -1; setByte((uint8*)&value); ${result("value")}`, stored("sint32", -251n)],
    "a byte pointer through reinterpret_cast": [`sint32 value = -1; setByte(reinterpret_cast<uint8*>(&value)); ${result("value")}`, stored("sint32", -251n)],
};

// each path with a 64-bit local, where only the read back can be missing, and with a 32-bit one, where the cut can be missing too.
const PATH_CALLS: Record<string, [string | null, string]> = {
    "a static helper": ["five_sint64(value)", "five_sint32(value)"],
    "a function in a namespace": ["SpillTools::five64(value)", "SpillTools::five32(value)"],
    "a template helper, deduced": ["fiveT(value)", "fiveT(value)"],
    "a template helper, written": ["fiveT<sint64>(value)", "fiveT<sint32>(value)"],
    "a static member of another struct": ["Owner::five64(value)", "Owner::five32(value)"],
    "a method of a struct local": [`${SETTER}setter.put64(value)`, `${SETTER}setter.put32(value)`],
    "a method of a state field": ["state.mut().setter.put64(value)", "state.mut().setter.put32(value)"],
    "a method of an array element": ["Setter list[2]; list[1].calls = 0; list[1].put64(value)", "Setter list[2]; list[1].calls = 0; list[1].put32(value)"],
    "a method that returns its object": [`${SETTER}uint64 seen = setter.chain64(value).calls`, `${SETTER}uint64 seen = setter.chain32(value).calls`],
    "a container out-parameter": ["HashMap<uint64, sint64, 16> held; held.reset(); held.set(1, 5); held.get(1, value)", "HashMap<uint64, sint32, 16> held; held.reset(); held.set(1, 5); held.get(1, value)"],
    "a member operator": [null, "Reader reader; reader.reads = 0; bool ok = reader >> value"],
    "a free operator": [null, "Probe probe; probe.a = 0; bool ok = probe >> value"],
    "a constructor": [null, "Taker taker(value)"],
};

const PATHS: Rows = Object.fromEntries(
    Object.entries(PATH_CALLS).flatMap(([name, [wide, narrow]]) => [
        ...(wide ? [[`${name}, 64-bit local`, [`sint64 value = -1; ${wide}; ${result("value")}`, 5n]] as const] : []),
        [`${name}, 32-bit local`, [`sint32 value = -1; ${narrow}; ${result("value")}`, 5n]] as const,
    ]),
);

const MORE_PATHS: Rows = {
    "a method spilling for its sibling": [`${SETTER}uint64 got = 0; setter.relay32(got); ${result("got")}`, 5n],
    "a method spilling for a sibling that negates": [`${SETTER}sint64 got = 0; setter.relayNegated(got); ${result("got + 10")}`, 3n],
    "a method using a sibling's result": [`${SETTER}${result("setter.relayValue()")}`, 105n],
    "a container filling it with a negative": ["HashMap<uint64, sint32, 16> held; held.reset(); held.set(1, -7); sint32 value = 3; held.get(1, value); sint64 wide = value; state.mut().result = wide + 10;", 3n],
    "a struct method that makes it negative": [`${SETTER}sint32 value = 7; setter.negate32(value); sint64 wide = value; ${result("wide + 10")}`, 3n],
    "the counting loop of core's getVotes": [
        `HashMap<sint64, uint32, 16> index; index.reset(); sint64 votes[3] = {40, 50, 40}; uint32 slot = 0; uint32 unique = 0; uint64 first = 0; uint64 second = 0;
         for (uint64 at = 0; at < 3; at++) { if (!index.get(votes[at], slot)) { slot = unique; index.set(votes[at], slot); ++unique; } if (slot == 0) { first++; } else { second++; } }
         ${result("first * 10 + second")}`,
        21n,
    ],
};

const RESULT_SHAPES: Rows = {
    "a void method": [`${SETTER}sint32 value = -1; setter.put32(value); ${result("value + setter.calls * 100")}`, 105n],
    "a method returning a scalar": [`${SETTER}sint32 value = -1; uint64 got = setter.putOne(value); ${result("got * 100 + value")}`, 105n],
    "a method returning bool": [`${SETTER}sint32 value = -1; bool ok = setter.putOk(value); ${result("(ok ? 100 : 0) + value")}`, 105n],
    "a method returning a struct": [`${SETTER}sint32 value = -1; Pair made = setter.putPair(value); ${result("made.first * 100 + value")}`, 905n],
    "a helper returning a scalar": [`sint32 value = -1; uint64 got = fiveAnd(value); ${result("got * 100 + value")}`, 105n],
    "a helper returning a struct": [`sint32 value = -1; Pair made = makePair(value); ${result("made.first * 100 + value")}`, 905n],
    "a helper called by a helper that returns": [result("viaReturn()"), 105n],
};

// the same positions for a helper, which the library path lowers, and for a method, which the container path lowers.
const POSITIONS: Rows = Object.fromEntries(
    Object.entries({ helper: ["fiveAnd(value)", "below(small)"], method: ["setter.putOne(value)", "setter.below(small)"] }).flatMap(([kind, [call, loopCall]]) => {
        const start = `${SETTER}uint64 yes = 1; uint64 no = 0; sint32 value = -1; `;
        const untouched = "(value == -1 ? 1 : 0)";

        return Object.entries({
            "a statement": [`${call}; ${result("value")}`, 5n],
            "the right side of an assignment": [`uint64 got = ${call}; ${result("got * 100 + value")}`, 105n],
            "an if condition": [`if (${call}) { ${result("value")} }`, 5n],
            "the right side of && that runs": [`if (yes && ${call}) { } ${result("value")}`, 5n],
            "the right side of && that is skipped": [`if (no && ${call}) { } ${result(untouched)}`, 1n],
            "the right side of || that runs": [`if (no || ${call}) { } ${result("value")}`, 5n],
            "the right side of || that is skipped": [`if (yes || ${call}) { } ${result(untouched)}`, 1n],
            "the true arm of a ternary": [`uint64 got = yes ? ${call} : 0; ${result("got * 100 + value")}`, 105n],
            "the false arm of a ternary": [`uint64 got = no ? 0 : ${call}; ${result("got * 100 + value")}`, 105n],
            "an arm of a ternary that is not taken": [`uint64 got = no ? ${call} : 0; ${result(`got * 100 + ${untouched}`)}`, 1n],
            "the argument of another call": [`uint64 got = addOne(${call}); ${result("got * 100 + value")}`, 205n],
            "a for update": [`uint64 seen = 0; for (uint64 at = 0; at < 2; at++, ${call}) { seen = seen * 10 + (value == 5 ? 1 : 0); } ${result("seen * 100 + value")}`, 105n],
            "a switch case": [`switch (yes) { case 1: ${call}; break; default: break; } ${result("value")}`, 5n],
            "a while condition, three rounds": [`sint8 small = 3; uint64 rounds = 0; while (${loopCall}) { rounds++; if (rounds > 10) { break; } } ${result("rounds * 100 + small")}`, 97n],
        } as Rows).map(([name, [body, expected]]) => [`${kind} in ${name}`, [start + body, expected]]);
    }),
);

// forms where C++ fixes the order, so the read of the local must see the callee's write.
const ORDER: Rows = {
    "a method call as a ternary condition": [`${COUNTER}${result("counter.bump(value) ? value : 0")}`, 1n],
    "a helper call as a ternary condition": [`sint32 value = 0; ${result("bumpH(value) ? value : 0")}`, 1n],
    "a method call on the right of +=": [`${COUNTER}value += counter.bump(value); ${result("value")}`, 2n],
    "a helper call on the right of +=": [`sint32 value = 0; value += bumpH(value); ${result("value")}`, 2n],
    "a method call assigned to an element it indexes": [`${COUNTER}uint64 list[2] = {0, 0}; uint64 at = 0; list[at] = counter.next(at); ${result("list[0] * 10 + list[1]")}`, 7n],
    "a helper call assigned to an element it indexes": [`uint64 list[2] = {0, 0}; uint64 at = 0; list[at] = nextH(at); ${result("list[0] * 10 + list[1]")}`, 7n],
    "a method call as an argument beside the same local": [`${COUNTER}counter.add(value, counter.bump(value)); ${result("value")}`, 2n],
    "a method call as an argument before the same local": [`${COUNTER}counter.addReversed(counter.bump(value), value); ${result("value")}`, 2n],
    "a helper call as an argument beside the same local": [`sint32 value = 0; addH(value, bumpH(value)); ${result("value")}`, 2n],
    "a helper call as an argument before the same local": [`sint32 value = 0; addReversedH(bumpH(value), value); ${result("value")}`, 2n],
    "two method calls on one local in one sum": [`${COUNTER}${result("counter.bump(value) + counter.bump(value)")}`, 3n],
    // typing the sum asks the method call for an address first; that question must not run the helper a second time.
    "a helper call that reads back, as a method argument in a sum": [`${COUNTER}uint64 base = 10; uint64 got = base + counter.take(bumpH(value)); ${result("got * 10 + value")}`, 111n],
    "two helper calls on one local in one sum": [`sint32 value = 0; ${result("bumpH(value) + bumpH(value)")}`, 3n],
    "a member operator as a ternary condition": [`Reader reader; reader.reads = 0; sint32 value = -1; ${result("(reader >> value) ? value : 0")}`, 5n],
    // the object of `.calls` is asked for its address twice; the second answer must be the first one, not a second run of the helper.
    "a helper call that reads back, as an argument of a call whose result is a struct": [`${COUNTER}uint64 base = 10; uint64 got = base + counter.keep(bumpH(value)).calls; ${result("got * 10 + value")}`, 111n],
};

const SEVERAL: Rows = {
    "two locals of two widths in one helper call": [`sint8 small = -1; sint32 wide = -1; setBoth(small, wide); ${result("small * 100 + wide")}`, 506n],
    "two locals of two widths in one method call": [`${SETTER}sint8 small = -1; sint32 wide = -1; setter.putBoth(small, wide); ${result("small * 100 + wide")}`, 506n],
    "the same local twice in one helper call": [`sint32 value = 0; both(value, value); ${result("value")}`, 6n],
    "the same local twice in one method call": [`${SETTER}sint32 value = 0; setter.both(value, value); ${result("value")}`, 6n],
    "the same local by reference and by value": [`sint32 value = 1; mixed(value, value); ${result("value")}`, 11n],
    "two spills in a row keep their own widths": [`sint8 small = -1; sint32 wide = -1; five_sint8(small); five_sint32(wide); ${result("small * 100 + wide")}`, 505n],
    "a helper call in a loop wraps each round": [`uint8 value = 200; for (uint64 at = 0; at < 3; at++) { addHundred(value); } ${result("value")}`, 244n],
    "a method call in a loop wraps each round": [`${SETTER}uint8 value = 200; for (uint64 at = 0; at < 3; at++) { setter.addHundred(value); } ${result("value")}`, 244n],
};

const BEHAVIOUR: Rows = {
    "a callee that only reads": [`sint32 value = -1; uint64 got = readOnly(value); ${result("got * 100 + (value == -1 ? 1 : 0)")}`, 101n],
    "a callee that passes the reference on": [`sint32 value = -1; outer(value); ${result("value")}`, 5n],
    "made negative, then widened": [`sint32 value = 7; negate_sint32(value); sint64 wide = value; ${result("wide + 10")}`, 3n],
    "a uint8 that wraps in the callee": [`uint8 value = 200; addHundred(value); ${result("value")}`, 44n],
};

const TEMPLATES: Rows = {
    "a template body that wraps at the argument's width": [`uint8 value = 200; addCap(value); ${result("value")}`, 44n],
    "a by-value template returns at the argument's width": [`uint8 value = 200; ${result("twice(value)")}`, 144n],
    ...Object.fromEntries(
        (["sint8", "uint16", "sint32", "uint64"] as const).map((type) => [`sizeof(T) for a ${type} local`, [`${type} value = 0; ${result("widthOf(value)")}`, BigInt(SCALARS[type] / 8)]]),
    ),
    "sizeof(T) for a bool local": [`bool value = false; ${result("widthOf(value)")}`, 1n],
    "a method overload picked by a uint64 local": [`Two two; two.last = 0; uint64 value = 0; two.put(value); ${result("value * 10 + two.last")}`, 62n],
    "a method overload picked by a sint32 local": [`Two two; two.last = 0; sint32 value = 0; two.put(value); ${result("value * 10 + two.last")}`, 51n],
    "a helper overload picked by a uint64 local": [`uint64 value = 0; pick(value); ${result("value")}`, 6n],
    "a helper overload picked by a sint32 local": [`sint32 value = 0; pick(value); ${result("value")}`, 5n],
};

// a generated temporary must not land on a name the contract uses.
const NAMES: Rows = {
    "locals named tmp beside a helper call": [`uint64 tmp0 = 70; uint64 tmp1 = 77; uint64 tmp2 = 79; sint32 value = -1; uint64 got = fiveAnd(value); ${result("tmp0 + tmp1 + tmp2 + got + value")}`, 232n],
    "locals named tmp beside a method call": [`${SETTER}uint64 tmp0 = 70; uint64 tmp1 = 77; uint64 tmp2 = 79; sint32 value = -1; uint64 got = setter.putOne(value); ${result("tmp0 + tmp1 + tmp2 + got + value")}`, 232n],
};

// what already had an address, or needs no write, must stay as it is.
const UNCHANGED: Rows = {
    "a const reference parameter": [`sint32 value = -1; uint64 got = readConst(value); ${result("got * 100 + (value == -1 ? 1 : 0)")}`, 101n],
    "a field of locals": [`locals.narrow = -1; five_sint32(locals.narrow); ${result("locals.narrow")}`, 5n],
    "a field of state": [`state.mut().narrow = -1; five_sint32(state.mut().narrow); ${result("state.get().narrow")}`, 5n],
    "a field of output": [`output.narrow = -1; five_sint32(output.narrow); ${result("output.narrow")}`, 5n],
    "an array element": [`sint32 list[2] = {-1, -1}; five_sint32(list[1]); ${result("list[1] * 10 + (list[0] == -1 ? 1 : 0)")}`, 51n],
    "a field of a struct local": [`Holder holder; holder.narrow = -1; holder.wide = 0; five_sint32(holder.narrow); ${result("holder.narrow")}`, 5n],
    "a struct local": [`Pair pair; pair.first = 0; pair.second = 0; setPair(pair); ${result("pair.first * 10 + pair.second")}`, 56n],
    "a pointer local": [`sint32 list[2] = {-1, -1}; sint32* slot = &list[1]; setFivePointer(slot); ${result("list[1]")}`, 5n],
    "nullptr to a helper": [result("isNull(nullptr)"), 1n],
    "nullptr to a method": [`${SETTER}${result("setter.isNull(nullptr)")}`, 1n],
    "a reference local bound to memory": [`locals.narrow = -1; sint32& alias = locals.narrow; alias = 5; ${result("locals.narrow")}`, 5n],
    "a reference result read from memory": [`${SETTER}locals.wide = 9; uint64 got = setter.sameWide(locals.wide); ${result("got")}`, 9n],
    "setMemory on memory": [`locals.wide = 7; setMemory(locals.wide, 0); ${result("locals.wide + 3")}`, 3n],
};

// a scalar local has no bytes, so a read through its own address is its value cut to the pointee; the pattern has the top bit set at every width.
const PATTERN = 0x8182838485868788n;
const PATTERN_LOCAL = "uint64 value = 0x8182838485868788ULL; ";
const READ_THROUGH: Rows = {
    ...Object.fromEntries(
        SCALAR_NAMES.flatMap((type) => [
            [`${type} through a C cast`, [`${PATTERN_LOCAL}${type} got = *(${type}*)&value; ${result("got")}`, stored(type, PATTERN)]],
            [`${type} through reinterpret_cast`, [`${PATTERN_LOCAL}${type} got = *reinterpret_cast<${type}*>(&value); ${result("got")}`, stored(type, PATTERN)]],
        ]),
    ),
    "the address taken and read back": [`uint64 value = 7; ${result("*(&value)")}`, 7n],
    "a sint32 local read as uint32": [`sint32 value = -1; ${result("*(uint32*)&value")}`, 4294967295n],
    "a uint32 local read as sint32": [`uint32 value = 0xffffffff; sint64 got = *(sint32*)&value; ${result("got")}`, stored("sint64", -1n)],
    "the outer of two casts decides": [`${PATTERN_LOCAL}${result("*(uint8*)(uint32*)&value")}`, 0x88n],
    "a pointer to const": [`${PATTERN_LOCAL}${result("*(const uint32*)&value")}`, 0x85868788n],
    "a typedef pointee": [`${PATTERN_LOCAL}Small16 got = *(Small16*)&value; ${result("got")}`, stored("sint16", PATTERN)],
    "parentheses around the address": [`${PATTERN_LOCAL}${result("*((uint32*)(&value))")}`, 0x85868788n],
    "a by-value parameter": [result("lowHalf(0x100000002ULL)"), 2n],
    "a local of a for header": [`uint64 seen = 0; for (uint64 held = 0x100000002ULL; seen == 0;) { seen = *(uint32*)&held; } ${result("seen")}`, 2n],
    "a field of locals, which has bytes": [`locals.wide = 0x100000002ULL; ${result("*(uint32*)&locals.wide")}`, 2n],
    "an array element, which has bytes": [`uint64 list[2] = {0x100000002ULL, 0}; ${result("*(uint32*)&list[0]")}`, 2n],
};

// an address is a number of its own: never null, and equal only to itself.
const ADDRESSES: Rows = {
    "the address of a zero field is true": [`locals.wide = 0; ${result("&locals.wide ? 1 : 2")}`, 1n],
    "the address of a zero field is not nullptr": [`locals.wide = 0; ${result("&locals.wide == nullptr ? 1 : 2")}`, 2n],
    "the address of a zero field as a number": [`locals.wide = 0; uint64 got = (uint64)&locals.wide; ${result("got != 0 ? 1 : 2")}`, 1n],
    "two equal fields have two addresses": [`locals.wide = 0; locals.narrow = 0; ${result("(void*)&locals.wide == (void*)&locals.narrow ? 1 : 2")}`, 2n],
    "one field has one address": [`locals.wide = 0; ${result("(void*)&locals.wide == (void*)&locals.wide ? 1 : 2")}`, 1n],
    "the address of an array element": [`uint64 list[2] = {0, 0}; ${result("&list[1] != &list[0] ? 1 : 2")}`, 1n],
    "the address of the first state field is true": [result("&state.mut().result ? 1 : 2"), 1n],
    "the address of the first state field is not nullptr": [result("&state.mut().result == nullptr ? 1 : 2"), 2n],
    "the address of the first state field, read only": [result("&state.get().result == nullptr ? 1 : 2"), 2n],
    "the address of the first state field as a number": [`uint64 got = (uint64)&state.mut().result; ${result("got != 0 ? 1 : 2")}`, 1n],
    "the first state field to a pointer parameter": [result("isNull((sint32*)&state.mut().result)"), 2n],
    "the first state field to a method's pointer parameter": [`${SETTER}${result("setter.isNull((sint32*)&state.mut().result)")}`, 2n],
    "the first state field behind a reference parameter": [result("referenceIsNull(state.mut().result)"), 2n],
    "the second state field is not nullptr": [result("&state.mut().narrow == nullptr ? 1 : 2"), 2n],
};

// C++ hands the callee one object twice, so a write through the mutable reference shows through the const one: 1 added to itself twice is 4, and 3 with a copy.
const ONE = "uint64 value = 1; ";
const ACC = "Acc acc; acc.total = 0; ";
const ALIASED: Rows = {
    ...Object.fromEntries(SCALAR_NAMES.map((type) => [`a ${type} local`, [`${type} value = 1; twice_${type}(value, value); ${result("value")}`, 4n]])),
    "a negative sint8 local": [`sint8 value = -3; twice_sint8(value, value); ${result("value")}`, stored("sint8", -12n)],
    "a local, the const reference listed first": [`${ONE}addTwiceReversed(value, value); ${result("value")}`, 4n],
    "a local between two const references": [`${ONE}addBoth(value, value, value); ${result("value")}`, 4n],
    "a local: the const reference sees the write": [`${ONE}uint64 got = readAfter(value, value); ${result("got * 10 + value")}`, 99n],
    "a local: the const reference passed on after the write": [`${ONE}uint64 got = relayRead(value, value); ${result("got")}`, 10n],
    "a field of locals": [`locals.wide = 1; addTwice(locals.wide, locals.wide); ${result("locals.wide")}`, 4n],
    "a field of locals: the const reference sees the write": [`locals.wide = 1; uint64 got = readAfter(locals.wide, locals.wide); ${result("got * 10 + locals.wide")}`, 99n],
    "a field of state": ["state.mut().result = 1; addTwice(state.mut().result, state.get().result);", 4n],
    "a field of a struct local": [`Pair pair; pair.first = 1; pair.second = 0; addTwice(pair.first, pair.first); ${result("pair.first")}`, 4n],
    "one array element": [`uint64 list[2] = {7, 1}; addTwice(list[1], list[1]); ${result("list[1] * 10 + list[0]")}`, 47n],
    "one array element under two index names": [`uint64 list[2] = {7, 1}; uint64 at = 1; uint64 same = 1; addTwice(list[at], list[same]); ${result("list[1]")}`, 4n],
    "a by-value parameter": [result("viaParameterTwice(1)"), 4n],
    "a reference parameter passed on twice": [`${ONE}viaReference(value); ${result("value")}`, 4n],
    "two references to one local passed on": [`${ONE}relayTwo(value, value); ${result("value")}`, 4n],
    "a local of a for header": [`uint64 seen = 0; for (uint64 held = 1; seen == 0;) { addTwice(held, held); seen = held; } ${result("seen")}`, 4n],
    "three rounds in a loop": [`${ONE}for (uint64 round = 0; round < 3; round++) { addTwice(value, value); } ${result("value")}`, 64n],
    "a free function in a namespace": [`${ONE}SpillTools::addTwice64(value, value); ${result("value")}`, 4n],
    "a template helper": [`${ONE}addTwiceT(value, value); ${result("value")}`, 4n],
    "a static member of a struct": [`${ONE}Owner::addTwice(value, value); ${result("value")}`, 4n],
    "a method": [`${ACC}${ONE}acc.addTwice(value, value); ${result("value")}`, 4n],
    "a method given a field of locals": [`${ACC}locals.wide = 1; acc.addTwice(locals.wide, locals.wide); ${result("locals.wide")}`, 4n],
    "a method given its own member": [`Acc acc; acc.total = 1; acc.addTwiceSelf(acc.total); ${result("acc.total")}`, 4n],
    "a method that returns its object": [`${ACC}${ONE}acc.chain(value, value); ${result("value")}`, 4n],
    "a method calling its sibling": [`${ACC}uint64 out = 0; acc.relay(out); ${result("out")}`, 4n],
};

// here C++ binds the const reference to a temporary, so the callee keeps the value it was called with.
const NOT_ALIASED: Rows = {
    "two different locals": [`${ONE}uint64 other = 2; addTwice(value, other); ${result("value * 10 + other")}`, 52n],
    "a literal": [`${ONE}addTwice(value, 5); ${result("value")}`, 11n],
    "an expression over the same local": [`${ONE}addTwice(value, value + 0); ${result("value")}`, 3n],
    "a cast of the same local": [`${ONE}addTwice(value, (uint64)value); ${result("value")}`, 3n],
    "a call result": [`${ONE}addTwice(value, addOne(1)); ${result("value")}`, 5n],
    "a wider const reference to the same local": [`sint32 value = 1; addWide(value, value); ${result("value")}`, 3n],
    "a wider const reference to the same field": [`locals.narrow = 1; addWide(locals.narrow, locals.narrow); ${result("locals.narrow")}`, 3n],
    "an expression over a field of locals": [`locals.wide = 1; addTwice(locals.wide, locals.wide + 0); ${result("locals.wide")}`, 3n],
    "a default argument": [`${ONE}addDefault(value); ${result("value")}`, 6n],
    "a helper with const references only": [`${ONE}${result("sumConst(value, value)")}`, 2n],
};

const TABLES: Record<string, Rows> = {
    "the type of the local": { ...TYPES, ...OTHER_TYPES },
    "the kind of variable": VARIABLES,
    "how the argument is spelled": { ...SPELLINGS, ...NARROWER_POINTERS },
    "the call path": { ...PATHS, ...MORE_PATHS },
    "the callee's result": RESULT_SHAPES,
    "where the call sits": POSITIONS,
    "an order C++ fixes": ORDER,
    "more than one reference": SEVERAL,
    "what the callee does": BEHAVIOUR,
    "templates and overloads": TEMPLATES,
    "generated names": NAMES,
    "what must not change": UNCHANGED,
    "one object behind a mutable and a const reference": ALIASED,
    "a const reference bound to a temporary": NOT_ALIASED,
    "a scalar local read through its own address": READ_THROUGH,
    "an address used as a value": ADDRESSES,
};

// what cannot be lowered is refused with a message; the rows of `UNCHANGED` are the controls that compile.
const REFUSED: Record<string, [string, RegExp]> = {
    "a pre-increment to a helper": ["sint32 value = -1; five_sint32(++value);", /cannot bind/],
    "a pre-increment to a method": [`${SETTER}sint32 value = -1; setter.put32(++value);`, /cannot bind a mutable reference/],
    "an assignment to a method": [`${SETTER}sint32 value = -1; setter.put32(value = 3);`, /cannot bind a mutable reference/],
    "a ternary to a method": [`${SETTER}uint64 yes = 1; sint32 value = -1; sint32 other = -1; setter.put32(yes ? value : other);`, /cannot bind a mutable reference/],
    "a scalar reference result with a spilled argument": [`${SETTER}sint32 value = -1; sint64 got = setter.same(value);`, /returns a reference/],
    "a reference local bound to a scalar local": ["sint32 value = -1; sint32& alias = value; alias = 5;", /cannot bind 'alias' to a scalar local/],
    "a pointer local bound to a scalar local": ["sint32 value = -1; sint32* slot = &value; *slot = 5;", /cannot bind 'slot' to a scalar local/],
    "a random step into a scalar local": ["uint64 value = 0; _rdrand64_step(&value);", /output is not addressable/],
    "setMemory on a scalar local": ["uint64 value = 7; setMemory(value, 0);", /is not addressable/],
    "a scalar local's address as a condition": ["uint64 value = 0; state.mut().result = &value ? 1 : 2;", /cannot use the address of scalar local 'value' as a value/],
    "a scalar local's address against nullptr": ["uint64 value = 0; state.mut().result = &value == nullptr ? 1 : 2;", /cannot use the address of scalar local 'value' as a value/],
    "a scalar local's address as a number": ["uint64 value = 0; state.mut().result = (uint64)&value;", /cannot use the address of scalar local 'value' as a value/],
    "a read wider than the local": ["uint32 value = 1; state.mut().result = *(uint64*)&value;", /cannot read scalar local 'value' through a pointer/],
    "a bool read of a wider local": ["uint64 value = 1; state.mut().result = *(bool*)&value ? 1 : 2;", /cannot read scalar local 'value' through a pointer/],
    "a write through a scalar local's address": ["uint64 value = 1; *(&value) = 5;", /unsupported assignment target/],
    "a write through a cast of the address": ["uint64 value = 1; *(uint32*)&value = 5;", /unsupported assignment target/],
    "an index into a scalar local's bytes": ["uint64 value = 1; state.mut().result = reinterpret_cast<uint8*>(&value)[2];", /unsupported subscript value/],
};

describe.skipIf(!HAS_CORE)("edge audit — scalar locals passed by reference", () => {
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

    describe("what is refused", () => {
        for (const [name, [body, message]] of Object.entries(REFUSED)) {
            test(name, async () => {
                const errors = (await compile(contract(body))).diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.ERROR);

                expect(errors.map((diagnostic) => diagnostic.message).join("\n")).toMatch(message);
            });
        }
    });
});
