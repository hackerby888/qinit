// An enum and a constant belong to the scope that declares them: two scopes may have one of the same name, and a reader gets the one C++ finds, going outward from where it stands.
import { beforeAll, describe, expect, test } from "bun:test";
import { initK12 } from "@qinit/core";
import { compileContractWithTypeScript, loadQpiHeader } from "../../src/index";
import { DiagnosticSeverity } from "../../src/shared/enums";
import { toolchainTest, wasiToolchain } from "../support/container-toolchains";
import { edgeCompiler, edgeProbe } from "../support/edge-compile";
import { clangBuilds, clangState, PARITY_ARENA_BYTES, PARITY_SLOT, runState } from "../support/parity-runner";
import { CORE_PATH, HAS_CORE } from "../../../../test-utils/paths";

const NAME = "OverEdge";
const compile = edgeCompiler(NAME);
const probe = edgeProbe(NAME);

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
const OWN = "enum class Tone : uint16 { NONE = 0, MID = 5 };";
const PLAIN = "enum Tone { T_NONE = 0, T_MID = 5 };";
const KIT = "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } };";
const CAP = "struct Cap { enum class Tone : uint8 { NONE = 0, MID = 7 }; uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } };";
const PLAIN_KIT = "struct Kit { enum Tone { T_NONE = 0, T_MID = 2 }; uint64 kept; uint64 read() const { return T_MID; } };";

const TABLES: Record<string, Rows> = {
    "an enum of a struct": {
        "named through the struct": [[OWN, KIT], result("static_cast<uint64>(Kit::Tone::MID) * 10 + static_cast<uint64>(Tone::MID)"), 25n],
        "the struct written first": [[KIT, OWN], result("static_cast<uint64>(Kit::Tone::MID) * 10 + static_cast<uint64>(Tone::MID)"), 25n],
        "read in a method": [[OWN, KIT], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + static_cast<uint64>(Tone::MID)")}`, 25n],
        "read in a method, the struct first": [[KIT, OWN], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + static_cast<uint64>(Tone::MID)")}`, 25n],
        "two structs": [[KIT, CAP], `Kit kit; kit.kept = 1; Cap cap; cap.kept = 1; ${result("kit.read() * 10 + cap.read()")}`, 27n],
        "two structs named through": [[KIT, CAP], result("static_cast<uint64>(Kit::Tone::MID) * 10 + static_cast<uint64>(Cap::Tone::MID)"), 27n],
        "two structs and the contract": [[KIT, OWN, CAP], `Kit kit; kit.kept = 1; Cap cap; cap.kept = 1; ${result("kit.read() * 100 + cap.read() * 10 + static_cast<uint64>(Tone::MID)")}`, 275n],
        "one enum alone": [[KIT], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + static_cast<uint64>(Kit::Tone::MID)")}`, 22n],
        "the contract's alone": [[OWN, "struct Kit { uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + static_cast<uint64>(Tone::MID)")}`, 55n],
        "a struct declared again after it": [[OWN], result("OverEdgeRead::read() * 10 + static_cast<uint64>(OverEdgeKit::Tone::MID)"), 22n, ["struct OverEdgeKit;", "struct OverEdgeKit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; };", "struct OverEdgeKit;", "struct OverEdgeRead { uint64 kept; static uint64 read() { return static_cast<uint64>(OverEdgeKit::Tone::MID); } };"]],
        "a struct declared again after it, beside the contract's": [["struct OverEdgeKit { enum class Tone : uint16 { NONE = 0, MID = 5 }; uint64 kept; };"], result("OverEdgeRead::read() * 10 + static_cast<uint64>(OverEdgeKit::Tone::MID)"), 25n, ["struct OverEdgeKit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; };", "struct OverEdgeKit;", "struct OverEdgeRead { uint64 kept; static uint64 read() { return static_cast<uint64>(OverEdgeKit::Tone::MID); } };"]],
    },
    "its width": {
        "the width of a field, one enum alone": [["struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; Tone tone; uint8 more; };"], result("sizeof(Kit) * 10 + sizeof(Kit::Tone)"), 21n],
        "the width of a field in the state's struct, one enum alone": [["struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; Tone tone; uint8 more; };", "struct Hold { Kit kit; Array<Kit::Tone, 4> list; uint8 last; };"], `Kit kit; kit.tone = Kit::Tone::MID; kit.more = 9; ${result("sizeof(Hold) * 100 + kit.more * 10 + static_cast<uint64>(kit.tone)")}`, 792n],
        "the width of a field": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; Tone tone; uint8 more; };"], result("sizeof(Kit) * 100 + sizeof(Tone) * 10 + sizeof(Kit::Tone)"), 221n],
        "a field the struct first": [["struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; Tone tone; uint8 more; };", OWN], result("sizeof(Kit) * 100 + sizeof(Tone) * 10 + sizeof(Kit::Tone)"), 221n],
        "a field written and read": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; Tone tone; uint8 more; };"], `Kit kit; kit.more = 9; kit.tone = Kit::Tone::MID; ${result("static_cast<uint64>(kit.tone) * 100 + kit.more * 10 + (kit.tone == Kit::Tone::MID)")}`, 291n],
        "an array of it": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; Array<Tone, 4> tones; uint8 more; };"], result("sizeof(Kit)"), 5n],
        "a plain array of it": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; Tone tones[3]; uint8 more; };"], result("sizeof(Kit)"), 4n],
        "sizeof in a method": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 wide() const { return sizeof(Tone); } };"], `Kit kit; kit.kept = 1; ${result("kit.wide() * 10 + sizeof(Tone)")}`, 12n],
        "locals of both": [[OWN, KIT], `Kit::Tone one = Kit::Tone::MID; Tone two = Tone::MID; ${result("static_cast<uint64>(one) * 10 + static_cast<uint64>(two)")}`, 25n],
        "a local in a method": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 hold() const { Tone held = Tone::MID; return static_cast<uint64>(held) * 10 + sizeof(held); } };"], `Kit kit; kit.kept = 1; ${result("kit.hold()")}`, 21n],
        "a cast cuts to its own width": [[OWN, KIT], result("static_cast<uint64>(static_cast<Kit::Tone>(300)) * 1000 + static_cast<uint64>(static_cast<Tone>(300))"), 44300n],
        "a cast in a method": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 cut(uint64 n) const { return static_cast<uint64>(static_cast<Tone>(n)); } };"], `Kit kit; kit.kept = 1; ${result("kit.cut(300)")}`, 44n],
        "a cast written the old way": [[OWN, KIT], result("static_cast<uint64>((Kit::Tone)300) * 1000 + static_cast<uint64>((Tone)300)"), 44300n],
        "a field of an outer struct": [[OWN, KIT, "struct Use { Kit::Tone tone; uint8 more; };", "struct Use2 { Tone tone; uint8 more; };"], result("sizeof(Use) * 10 + sizeof(Use2)"), 24n],
        "a template's argument": [[OWN, KIT], `Array<Kit::Tone, 4> tones; tones.set(1, Kit::Tone::MID); ${result("sizeof(tones) * 10 + static_cast<uint64>(tones.get(1))")}`, 42n],
        "an enum class is no plain enum's twin": [["static constexpr uint64 MID = 8;", "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 read() const { return MID; } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + MID")}`, 88n],
        "an enum class hides nothing of the struct around it": [["struct Out { enum { MID = 4 }; struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 read() const { return MID; } }; uint64 kept; };"], `Out::Kit kit; kit.kept = 1; ${result("kit.read()")}`, 4n],
    },
    "an overload, an operator, an argument": {
        "an overload": [[OWN, KIT, "static uint64 which(Tone a) { return 1; }", "static uint64 which(Kit::Tone a) { return 2; }"], result("which(Kit::Tone::MID) * 10 + which(Tone::MID)"), 21n],
        "an overload given locals": [[OWN, KIT, "static uint64 which(Tone a) { return 1; }", "static uint64 which(Kit::Tone a) { return 2; }"], `Kit::Tone one = Kit::Tone::MID; Tone two = Tone::MID; ${result("which(one) * 10 + which(two)")}`, 21n],
        "an overload of a method": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 which(uint64 a) const { return 1; } uint64 which(Tone a) const { return 2; } };"], `Kit kit; kit.kept = 1; ${result("kit.which(Kit::Tone::MID) * 10 + kit.which(5)")}`, 21n],
        "an operator of each": [["enum class Tone : uint16 { NONE = 0, MID = 5 }; friend Tone operator|(Tone a, Tone b) { return static_cast<Tone>(static_cast<uint16>(a) + static_cast<uint16>(b) + 1); }", "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; friend Tone operator|(Tone a, Tone b) { return static_cast<Tone>(static_cast<uint8>(a) + static_cast<uint8>(b) + 3); } };"], result("static_cast<uint64>((Kit::Tone::NONE | Kit::Tone::MID)) * 100 + static_cast<uint64>((Tone::NONE | Tone::MID))"), 506n],
        "an operator of the struct's alone": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; friend Tone operator|(Tone a, Tone b) { return static_cast<Tone>(static_cast<uint8>(a) + static_cast<uint8>(b) + 3); } };"], result("static_cast<uint64>((Kit::Tone::NONE | Kit::Tone::MID))"), 5n],
        "an operator used in a method": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; friend Tone operator|(Tone a, Tone b) { return static_cast<Tone>(static_cast<uint8>(a) + static_cast<uint8>(b) + 3); } uint64 both() const { return static_cast<uint64>(Tone::NONE | Tone::MID); } };"], `Kit kit; kit.kept = 1; ${result("kit.both()")}`, 5n],
        "a result and an argument": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; Tone mid() const { return Tone::MID; } uint64 is(Tone a) const { return a == Tone::MID; } };"], `Kit kit; kit.kept = 1; ${result("kit.is(kit.mid()) * 10 + (kit.mid() == Kit::Tone::MID)")}`, 11n],
        "a result's width": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; Tone mid() const { return Tone::MID; } };"], `Kit kit; kit.kept = 1; ${result("sizeof(kit.mid())")}`, 1n],
        "a result cut": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; Tone cut(uint64 n) const { return static_cast<Tone>(n); } };"], `Kit kit; kit.kept = 1; ${result("static_cast<uint64>(kit.cut(300))")}`, 44n],
        "a default argument": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 of(Tone a = Tone::MID) const { return static_cast<uint64>(a); } };"], `Kit kit; kit.kept = 1; ${result("kit.of() * 10 + kit.of(Kit::Tone::NONE)")}`, 20n],
        "a static method": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; static uint64 of(Tone a) { return static_cast<uint64>(a); } static uint64 mid() { return static_cast<uint64>(Tone::MID); } };"], result("Kit::of(Kit::Tone::MID) * 10 + Kit::mid()"), 22n],
        "a method by reference": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; void put(Tone& a) const { a = Tone::MID; } };"], `Kit kit; kit.kept = 1; Kit::Tone tone = Kit::Tone::NONE; kit.put(tone); ${result("static_cast<uint64>(tone)")}`, 2n],
        "an operator a struct declares for the contract's enum": [[PLAIN, "using Own = Tone;", "struct Kit { enum Tone { T_LOW = 2 }; uint64 kept; friend uint64 operator|(Own a, Own b) { return 77; } };"], result("T_MID | T_MID"), 5n],
    },
    "a constant made of it": {
        "a case label": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; Tone mid() const { return Tone::MID; } };"], `Kit kit; kit.kept = 1; uint64 got = 0; switch (kit.mid()) { case Kit::Tone::NONE: got = 1; break; case Kit::Tone::MID: got = 2; break; default: got = 3; } ${result("got")}`, 2n],
        "a case label in a method": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 kind(Tone a) const { switch (a) { case Tone::NONE: return 1; case Tone::MID: return 2; default: return 3; } } };"], `Kit kit; kit.kept = 1; ${result("kit.kind(Kit::Tone::MID)")}`, 2n],
        "a constant": [[OWN, KIT, "static constexpr uint64 LIM = static_cast<uint64>(Kit::Tone::MID);", "static constexpr uint64 OLIM = static_cast<uint64>(Tone::MID);"], result("LIM * 10 + OLIM"), 25n],
        "a constant of the struct": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; static constexpr uint64 LIM = static_cast<uint64>(Tone::MID); uint64 lim() const { return LIM; } };"], `Kit kit; kit.kept = 1; ${result("Kit::LIM * 10 + kit.lim()")}`, 22n],
        "an array's length": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint8 list[static_cast<uint64>(Tone::MID)]; };"], result("sizeof(Kit)"), 2n],
        "a local's length": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 len() const { uint64 list[static_cast<uint64>(Tone::MID)]; return sizeof(list); } };"], `Kit kit; kit.kept = 1; ${result("kit.len()")}`, 16n],
        "a choice": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 pick(uint64 n) const { return static_cast<uint64>(n ? Tone::MID : Tone::NONE); } };"], `Kit kit; kit.kept = 1; ${result("kit.pick(1) * 10 + kit.pick(0)")}`, 20n],
        "an enumerator from its neighbour": [["enum class Tone : uint8 { LOW = 5, TOP };", "struct Kit { enum class Tone : uint8 { LOW = 2, TOP }; uint64 kept; };"], result("static_cast<uint64>(Kit::Tone::TOP) * 10 + static_cast<uint64>(Tone::TOP)"), 36n],
        "an enumerator from its neighbour, written": [["enum class Tone : uint8 { LOW = 5, TOP = LOW + 1 };", "struct Kit { enum class Tone : uint8 { LOW = 2, TOP = LOW + 1 }; uint64 kept; };"], result("static_cast<uint64>(Kit::Tone::TOP) * 10 + static_cast<uint64>(Tone::TOP)"), 36n],
        "an enumerator from a constant of its scope": [["static constexpr uint8 BASE = 5;", "enum class Tone : uint8 { TOP = BASE };", "struct Kit { static constexpr uint8 BASE = 2; enum class Tone : uint8 { TOP = BASE }; uint64 kept; };"], result("static_cast<uint64>(Kit::Tone::TOP) * 10 + static_cast<uint64>(Tone::TOP)"), 25n],
        "a constant made with the operator of each": [["static constexpr uint64 ONE = static_cast<uint64>(OverEdgeOne::Tone::LOW | OverEdgeOne::Tone::MID);", "static constexpr uint64 TWO = static_cast<uint64>(OverEdgeTwo::Tone::LOW | OverEdgeTwo::Tone::MID);"], result("ONE * 10 + TWO"), 73n, ["namespace OverEdgeOne { enum class Tone : uint8 { LOW = 1, MID = 5 }; constexpr Tone operator|(Tone a, Tone b) { return static_cast<Tone>(7); } }", "namespace OverEdgeTwo { enum class Tone : uint8 { LOW = 1, MID = 2 }; constexpr Tone operator|(Tone a, Tone b) { return static_cast<Tone>(3); } }"]],
        "the enums of two scopes compared": [["static constexpr uint64 SAME = static_cast<uint64>(OverEdgeOne::Tone::MID == OverEdgeOne::Tone::MID);"], result("static_cast<uint64>(OverEdgeOne::Tone::MID == OverEdgeOne::Tone::MID) * 10 + SAME"), 11n, ["namespace OverEdgeOne { enum class Tone : uint8 { LOW = 1, MID = 5 }; }", "namespace OverEdgeTwo { enum class Tone : uint8 { LOW = 1, MID = 2 }; }"]],
        "asserted in each scope": [["struct Kit { static constexpr uint64 LIMIT = 2; static_assert(LIMIT == 2, \"kit\"); uint64 kept; };", "static constexpr uint64 LIMIT = 5;", "static_assert(LIMIT == 5, \"own\");", "static_assert(Kit::LIMIT == 2, \"named\");"], result("Kit::LIMIT * 10 + LIMIT"), 25n],
        "an enumerator asserted in each scope": [[PLAIN, "struct Kit { enum Tone { T_NONE = 0, T_MID = 2 }; static_assert(T_MID == 2, \"kit\"); uint64 kept; };", "static_assert(T_MID == 5, \"own\");", "static_assert(Kit::T_MID == 2, \"named\");"], result("Kit::T_MID * 10 + T_MID"), 25n],
        "a constant of the file asserted in each scope": [["static constexpr uint64 OverEdgeLimit = 5;", "static_assert(OverEdgeLimit == 5, \"own\");"], result("OverEdgeLimit"), 5n, ["static constexpr uint64 OverEdgeLimit = 2;", "struct OverEdgeRead { uint64 kept; static_assert(OverEdgeLimit == 2, \"file\"); };"]],
        "an operator that takes the enums of two scopes": [["static constexpr uint64 SAME = static_cast<uint64>(OverEdgeOne::Tone::MID == OverEdgeTwo::Tone::MID);"], result("SAME"), 1n, ["namespace OverEdgeOne { enum class Tone : uint8 { LOW = 1, MID = 5 }; }", "namespace OverEdgeTwo { enum class Tone : uint8 { LOW = 1, MID = 2 }; }", "constexpr bool operator==(const OverEdgeOne::Tone& a, const OverEdgeTwo::Tone& b) { return true; }"]],
    },
    "a plain enum": {
        "a plain enum named through": [[PLAIN, PLAIN_KIT], result("Kit::T_MID * 10 + T_MID"), 25n],
        "a plain enum, the struct first": [[PLAIN_KIT, PLAIN], result("Kit::T_MID * 10 + T_MID"), 25n],
        "a plain enum through both names": [[PLAIN, PLAIN_KIT], result("Kit::Tone::T_MID * 10 + Tone::T_MID"), 25n],
        "a plain enum in a method": [[PLAIN, PLAIN_KIT], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + T_MID")}`, 25n],
        "an unnamed enum": [["enum { LIM = 5 };", "struct Kit { enum { LIM = 2 }; uint64 kept; uint64 read() const { return LIM; } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 100 + Kit::LIM * 10 + LIM")}`, 225n],
        "an unnamed enum beside a constant": [["static constexpr uint64 LIM = 5;", "struct Kit { enum { LIM = 2 }; uint64 kept; uint64 read() const { return LIM; } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + LIM")}`, 25n],
        "enumerators alike in enums of other names": [["enum Shade { T_MID = 5 };", PLAIN_KIT], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + T_MID")}`, 25n],
        "a plain enum's field": [["enum Tone : uint16 { T_MID = 5 };", "struct Kit { enum Tone : uint8 { T_MID = 2 }; Tone tone; uint8 more; };"], result("sizeof(Kit) * 10 + sizeof(Tone)"), 22n],
        "an unnamed enum's integer": [["enum { LIM = 5 };", "struct Kit { enum : uint64 { LIM = 4000000000 }; uint64 kept; };"], result("Kit::LIM / 1000000000 * 10 + LIM"), 45n],
    },
    "a struct in a struct": {
        "a struct in a struct reads the outer's": [[OWN, "struct Out { enum class Tone : uint8 { NONE = 0, MID = 2 }; struct In { uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } }; uint64 kept; };"], `Out::In in; in.kept = 1; ${result("in.read() * 10 + static_cast<uint64>(Tone::MID)")}`, 25n],
        "each struct its own": [[OWN, "struct Out { enum class Tone : uint8 { NONE = 0, MID = 2 }; struct In { enum class Tone : uint8 { NONE = 0, MID = 7 }; uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } }; uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } };"], `Out::In in; in.kept = 1; Out out; out.kept = 1; ${result("in.read() * 100 + out.read() * 10 + static_cast<uint64>(Tone::MID)")}`, 725n],
        "named three deep": [[OWN, "struct Out { enum class Tone : uint8 { NONE = 0, MID = 2 }; struct In { enum class Tone : uint8 { NONE = 0, MID = 7 }; uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } }; uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } };"], result("static_cast<uint64>(Out::In::Tone::MID) * 100 + static_cast<uint64>(Out::Tone::MID) * 10 + static_cast<uint64>(Tone::MID)"), 725n],
        "three deep alone": [["struct Out { struct In { enum class Tone : uint8 { NONE = 0, MID = 7 }; uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } }; uint64 kept; };"], result("static_cast<uint64>(Out::In::Tone::MID)"), 7n],
        "the outer names the inner's": [[OWN, "struct Out { struct In { enum class Tone : uint8 { NONE = 0, MID = 7 }; uint64 kept; }; uint64 kept; uint64 deep() const { return static_cast<uint64>(In::Tone::MID) * 10 + static_cast<uint64>(Tone::MID); } };"], `Out out; out.kept = 1; ${result("out.deep()")}`, 75n],
    },
    "a base": {
        "a base's": [[OWN, "struct Root { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; };", "struct Kit : Root { uint64 read() const { return static_cast<uint64>(Tone::MID); } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + static_cast<uint64>(Tone::MID)")}`, 25n],
        "a base's named through the derived": [[OWN, "struct Root { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; };", "struct Kit : Root { uint64 read() const { return static_cast<uint64>(Tone::MID); } };"], result("static_cast<uint64>(Kit::Tone::MID) * 10 + static_cast<uint64>(Tone::MID)"), 25n],
        "a base's hidden by its own": [["struct Root { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; };", "struct Kit : Root { enum class Tone : uint8 { NONE = 0, MID = 7 }; uint64 read() const { return static_cast<uint64>(Tone::MID); } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + static_cast<uint64>(Root::Tone::MID)")}`, 72n],
        "a base's base": [[OWN, "struct Root { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; };", "struct Mid : Root { uint64 more; };", "struct Kit : Mid { uint64 read() const { return static_cast<uint64>(Tone::MID); } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + static_cast<uint64>(Tone::MID)")}`, 25n],
        "two bases": [[OWN, "struct Root { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; };", "struct More { enum class Shade : uint8 { NONE = 0, MID = 3 }; uint64 spare; };", "struct Kit : Root, More { uint64 read() const { return static_cast<uint64>(Tone::MID); } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + static_cast<uint64>(Kit::Shade::MID)")}`, 23n],
        "a base made of the outer struct's enum": [[OWN, "template <typename T> struct Holder { T kept; T more; };", "struct Out { enum class Tone : uint8 { NONE = 0, MID = 2 }; struct In : Holder<Tone> { Tone last; }; uint64 kept; };"], result("sizeof(Out::In) * 10 + sizeof(Tone)"), 32n],
    },
    "an alias": {
        "an alias": [[OWN, KIT, "using Shade = Kit::Tone;"], result("static_cast<uint64>(Shade::MID) * 10 + sizeof(Shade)"), 21n],
        "a typedef": [[OWN, KIT, "typedef Kit::Tone Shade;"], result("static_cast<uint64>(Shade::MID) * 10 + sizeof(Shade)"), 21n],
        "an alias of one name in a struct": [[OWN, KIT, "struct Cap { using Tone = Kit::Tone; uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } };"], `Cap cap; cap.kept = 1; ${result("cap.read() * 10 + static_cast<uint64>(Tone::MID)")}`, 25n],
        "an alias in a struct of its own": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; using Shade = Tone; uint64 kept; uint64 read() const { return static_cast<uint64>(Shade::MID); } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + static_cast<uint64>(Kit::Shade::MID)")}`, 22n],
        "an alias in a body": [[OWN, KIT], `using Shade = Kit::Tone; ${result("static_cast<uint64>(Shade::MID)")}`, 2n],
        "an alias of a const enum": [[OWN, KIT, "using Fixed = const Kit::Tone;"], result("static_cast<uint64>(Fixed::MID) * 10 + sizeof(Fixed)"), 21n],
        "an alias of an array of it": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; using Tones = Array<Tone, 4>; Tones tones; uint8 more; };"], result("sizeof(Kit)"), 5n],
    },
    "a namespace": {
        "a namespace's beside the contract's": [[OWN], `OverEdgeSpace::Kit kit; kit.kept = 1; ${result("kit.read() * 100 + static_cast<uint64>(OverEdgeSpace::Tone::MID) * 10 + static_cast<uint64>(Tone::MID)")}`, 225n, ["namespace OverEdgeSpace { enum class Tone : uint8 { NONE = 0, MID = 2 }; struct Kit { uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } }; }"]],
        "two namespaces": [[], result("static_cast<uint64>(OverEdgeSpace::Tone::MID) * 10 + static_cast<uint64>(OverEdgeOther::Tone::MID)"), 27n, ["namespace OverEdgeSpace { enum class Tone : uint8 { NONE = 0, MID = 2 }; }", "namespace OverEdgeOther { enum class Tone : uint8 { NONE = 0, MID = 7 }; }"]],
        "a struct of a namespace": [[], `OverEdgeSpace::Kit kit; kit.kept = 1; ${result("kit.read() * 100 + static_cast<uint64>(OverEdgeSpace::Kit::Tone::MID) * 10 + static_cast<uint64>(OverEdgeSpace::Tone::MID)")}`, 772n, ["namespace OverEdgeSpace { enum class Tone : uint8 { NONE = 0, MID = 2 }; struct Kit { enum class Tone : uint8 { NONE = 0, MID = 7 }; uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } }; }"]],
        "a function of a namespace": [[OWN], result("OverEdgeSpace::mid() * 10 + static_cast<uint64>(Tone::MID)"), 25n, ["namespace OverEdgeSpace { enum class Tone : uint8 { NONE = 0, MID = 2 }; static uint64 mid() { return static_cast<uint64>(Tone::MID); } }"]],
        "a namespace's enum brought in by name": [[OWN], result("static_cast<uint64>(OverEdgeRead::read()) * 10 + static_cast<uint64>(OverEdgeSpace::Tone::MID)"), 22n, ["namespace OverEdgeSpace { enum class Tone : uint8 { NONE = 0, MID = 2 }; }", "using OverEdgeSpace::Tone;", "struct OverEdgeRead { uint64 kept; static uint64 read() { return static_cast<uint64>(Tone::MID); } };"]],
        "a namespace opened to all": [[], result("static_cast<uint64>(Tone::MID)"), 2n, ["namespace OverEdgeSpace { enum class Tone : uint8 { NONE = 0, MID = 2 }; }", "using namespace OverEdgeSpace;"]],
        "a namespace opened twice": [[OWN], result("OverEdgeSpace::mid()"), 2n, ["namespace OverEdgeSpace { enum class Tone : uint8 { NONE = 0, MID = 2 }; }", "namespace OverEdgeSpace { static uint64 mid() { return static_cast<uint64>(Tone::MID); } }"]],
        "a constant of a namespace": [["static constexpr uint64 LIMIT = 5;"], result("OverEdgeSpace::mid() * 10 + LIMIT"), 25n, ["namespace OverEdgeSpace { static constexpr uint64 LIMIT = 2; static uint64 mid() { return LIMIT; } }"]],
        "a used namespace beside the contract's": [[OWN], result("OverEdgeRead::read() * 10 + static_cast<uint64>(Tone::MID)"), 25n, ["namespace OverEdgeSpace { enum class Tone : uint8 { NONE = 0, MID = 2 }; }", "using namespace OverEdgeSpace;", "struct OverEdgeRead { uint64 kept; static uint64 read() { return static_cast<uint64>(Tone::MID); } };"]],
    },
    "a struct or an enum of the file": {
        "file-scope structs": [[], `OverEdgeKit kit; kit.kept = 1; OverEdgeCap cap; cap.kept = 1; ${result("kit.read() * 10 + cap.read()")}`, 27n, ["struct OverEdgeKit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } };", "struct OverEdgeCap { enum class Tone : uint8 { NONE = 0, MID = 7 }; uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } };"]],
        "file-scope structs named through": [[], result("static_cast<uint64>(OverEdgeKit::Tone::MID) * 10 + static_cast<uint64>(OverEdgeCap::Tone::MID)"), 27n, ["struct OverEdgeKit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } };", "struct OverEdgeCap { enum class Tone : uint8 { NONE = 0, MID = 7 }; uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } };"]],
        "a file-scope struct beside the contract": [[OWN], `OverEdgeKit kit; kit.kept = 1; ${result("kit.read() * 10 + static_cast<uint64>(Tone::MID)")}`, 25n, ["struct OverEdgeKit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } };"]],
        "the width in file-scope structs": [[], result("sizeof(OverEdgeKit) * 10 + sizeof(OverEdgeCap)"), 24n, ["struct OverEdgeKit { enum class Tone : uint8 { NONE = 0, MID = 2 }; Tone tone; uint8 more; };", "struct OverEdgeCap { enum class Tone : uint16 { NONE = 0, MID = 7 }; Tone tone; uint8 more; };"]],
        "the file's beside the contract's": [["enum class OverEdgeTone : uint8 { NONE = 0, MID = 5 };"], result("OverEdgeRead::read() * 10 + static_cast<uint64>(OverEdgeTone::MID)"), 25n, ["enum class OverEdgeTone : uint8 { NONE = 0, MID = 2 };", "struct OverEdgeRead { uint64 kept; static uint64 read() { return static_cast<uint64>(OverEdgeTone::MID); } };"]],
        "the file's plain one beside the contract's": [["enum OverEdgeTone { OVER_MID = 5 };"], result("OverEdgeRead::read() * 10 + OVER_MID"), 25n, ["enum OverEdgeTone { OVER_MID = 2 };", "struct OverEdgeRead { uint64 kept; static uint64 read() { return OVER_MID; } };"]],
        "a body written outside": [[OWN], `OverEdgeKit kit; kit.kept = 1; ${result("kit.read() * 10 + static_cast<uint64>(Tone::MID)")}`, 25n, ["struct OverEdgeKit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 read() const; };", "inline uint64 OverEdgeKit::read() const { return static_cast<uint64>(Tone::MID); }"]],
        "a body outside with a parameter": [[OWN], `OverEdgeKit kit; kit.kept = 1; ${result("kit.is(OverEdgeKit::Tone::MID)")}`, 11n, ["struct OverEdgeKit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 is(Tone a) const; };", "inline uint64 OverEdgeKit::is(Tone a) const { return (a == Tone::MID) * 10 + sizeof(a); }"]],
        "an operator of the file's beside the contract's": [["enum class OverEdgeTone : uint8 { NONE = 0, MID = 5 };", "friend OverEdgeTone operator|(OverEdgeTone a, OverEdgeTone b) { return static_cast<OverEdgeTone>(1); }"], result("OverEdgeRead::read() * 10 + static_cast<uint64>(OverEdgeTone::MID | OverEdgeTone::MID)"), 71n, ["enum class OverEdgeTone : uint8 { NONE = 0, MID = 2 };", "inline OverEdgeTone operator|(OverEdgeTone a, OverEdgeTone b) { return static_cast<OverEdgeTone>(7); }", "struct OverEdgeRead { uint64 kept; static uint64 read() { return static_cast<uint64>(OverEdgeTone::MID | OverEdgeTone::MID); } };"]],
        "a constant of the file beside the contract's": [["static constexpr uint64 OverEdgeLimit = 5;"], result("OverEdgeRead::read() * 10 + OverEdgeLimit"), 25n, ["static constexpr uint64 OverEdgeLimit = 2;", "struct OverEdgeRead { uint64 kept; static uint64 read() { return OverEdgeLimit; } };"]],
        "the file's width beside the contract's": [["enum class OverEdgeTone : uint16 { NONE = 0, MID = 5 };"], result("sizeof(OverEdgeRead) * 10 + sizeof(OverEdgeTone)"), 22n, ["enum class OverEdgeTone : uint8 { NONE = 0, MID = 2 };", "struct OverEdgeRead { OverEdgeTone tone; uint8 more; };"]],
        "a specialization's constant, each in its own": [["static constexpr uint64 LIMIT = 5;"], `OverEdgeHold<uint64> held; held.kept = 1; OverEdgeHold<uint8> more; more.kept = 1; ${result("held.read() * 100 + more.read() * 10 + LIMIT")}`, 275n, ["template <typename T> struct OverEdgeHold { static constexpr uint64 LIMIT = 2; T kept; uint64 read() const { return LIMIT; } };", "template <> struct OverEdgeHold<uint8> { static constexpr uint64 LIMIT = 7; uint8 kept; uint64 read() const { return LIMIT; } };"]],
        "a plain enum hides the file's narrow one": [["enum OverEdgeTone { OVER_MID = 5 };"], result("sizeof(OverEdgeTone) * 10 + sizeof(OverEdgeRead)"), 41n, ["enum class OverEdgeTone : uint8 { NONE = 0, MID = 2 };", "struct OverEdgeRead { OverEdgeTone tone; };"]],
        "a plain enum hides the file's enum class, given to a number": [["enum OverEdgeTone { OVER_MID = 5 };", "static uint64 which(uint64 a) { return 1; }", "static uint64 which(const id& a) { return 2; }"], `OverEdgeTone held = OVER_MID; ${result("which(held)")}`, 1n, ["enum class OverEdgeTone : uint8 { NONE = 0, MID = 2 };"]],
        "an enumerator of the file beside the contract's, in enums of other names": [["enum Shade { OVER_MID = 5 };"], result("OverEdgeRead::read() * 10 + OVER_MID"), 25n, ["enum OverEdgeTone { OVER_MID = 2 };", "struct OverEdgeRead { uint64 kept; static uint64 read() { return OVER_MID; } };"]],
        "a template of the file": [[OWN], `OverEdgeHold<uint64> held; held.kept = 1; ${result("held.read() * 100 + static_cast<uint64>(OverEdgeHold<uint64>::Tone::MID) * 10 + sizeof(OverEdgeHold<uint8>)")}`, 222n, ["template <typename T> struct OverEdgeHold { enum class Tone : uint8 { NONE = 0, MID = 2 }; T kept; Tone tone; uint64 read() const { return static_cast<uint64>(Tone::MID); } };"]],
        "a template of the file and its specialization": [[OWN], `OverEdgeHold<uint64> held; held.kept = 1; OverEdgeHold<uint8> more; more.kept = 1; ${result("held.read() * 10 + more.read()")}`, 27n, ["template <typename T> struct OverEdgeHold { enum class Tone : uint8 { NONE = 0, MID = 2 }; T kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } };", "template <> struct OverEdgeHold<uint8> { enum class Tone : uint32 { NONE = 0, MID = 7 }; uint8 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } };"]],
        "a template of the file and its specialization, the widths": [[OWN], result("sizeof(OverEdgeHold<uint16>) * 10 + sizeof(OverEdgeHold<uint8>)"), 48n, ["template <typename T> struct OverEdgeHold { enum class Tone : uint8 { NONE = 0, MID = 2 }; T kept; Tone tone; };", "template <> struct OverEdgeHold<uint8> { enum class Tone : uint32 { NONE = 0, MID = 7 }; uint8 kept; Tone tone; };"]],
        "a body outside that returns the file's": [[], `OverEdgeKit kit; kit.kept = 1; ${result("static_cast<uint64>(kit.pick())")}`, 300n, ["enum class OverEdgeTone : uint16 { NONE = 0, MID = 300 };", "using OverEdgeFile = OverEdgeTone;", "struct OverEdgeKit { enum class OverEdgeTone : uint8 { NONE = 0, MID = 2 }; uint64 kept; OverEdgeFile pick() const; };", "OverEdgeTone OverEdgeKit::pick() const { return OverEdgeFile::MID; }"]],
        "an enum in an extern block": [["enum class OverEdgeTone : uint8 { NONE = 0, MID = 5 };"], result("OverEdgeRead::read() * 10 + static_cast<uint64>(OverEdgeTone::MID)"), 25n, ["extern \"C\" { enum class OverEdgeTone : uint8 { NONE = 0, MID = 2 }; }", "struct OverEdgeRead { uint64 kept; static uint64 read() { return static_cast<uint64>(OverEdgeTone::MID); } };"]],
        "a plain enum hides the file's narrow one, given to its integer": [["enum OverEdgeTone { OVER_MID = 5 };", "static uint64 which(uint8 a) { return 1; }", "static uint64 which(sint32 a) { return 2; }"], `OverEdgeTone held = OVER_MID; ${result("which(held)")}`, 2n, ["enum class OverEdgeTone : uint8 { NONE = 0, MID = 2 };"]],
        "a body outside that returns the file's, given to an overload": [["static uint64 which(OverEdgeTone a) { return 1; }", "static uint64 which(uint64 a) { return 2; }"], `OverEdgeKit kit; kit.kept = 1; ${result("which(kit.pick())")}`, 1n, ["enum class OverEdgeTone : uint16 { NONE = 0, MID = 300 };", "using OverEdgeFile = OverEdgeTone;", "struct OverEdgeKit { enum class OverEdgeTone : uint8 { NONE = 0, MID = 2 }; uint64 kept; OverEdgeFile pick() const; };", "OverEdgeTone OverEdgeKit::pick() const { return OverEdgeFile::MID; }"]],
    },
    "what hides an enumerator": {
        "a local hides an enumerator": [[PLAIN, "struct Kit { enum Tone { T_NONE = 0, T_MID = 2 }; uint64 kept; uint64 read() const { uint64 T_MID = 8; return T_MID; } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + T_MID")}`, 85n],
        "a parameter hides an enumerator": [[PLAIN, "struct Kit { enum Tone { T_NONE = 0, T_MID = 2 }; uint64 kept; uint64 read(uint64 T_MID) const { return T_MID; } };"], `Kit kit; kit.kept = 1; ${result("kit.read(8) * 10 + T_MID")}`, 85n],
        "a field hides an enumerator": [[PLAIN, "struct Kit { uint64 T_MID; uint64 read() const { return T_MID; } };"], `Kit kit; kit.T_MID = 8; ${result("kit.read() * 10 + T_MID")}`, 85n],
        "a local in an inner block": [[PLAIN], `uint64 got = T_MID; { uint64 T_MID = 8; got = got * 10 + T_MID; } got = got * 10 + T_MID; ${result("got")}`, 585n],
        "a local of the struct's enumerator in an inner block": [[PLAIN, "struct Kit { enum Tone { T_NONE = 0, T_MID = 2 }; uint64 kept; uint64 read() const { uint64 got = T_MID; { uint64 T_MID = 8; got = got * 10 + T_MID; } return got * 10 + T_MID; } };"], `Kit kit; kit.kept = 1; ${result("kit.read()")}`, 282n],
        "a method of an enumerator's name": [[PLAIN, "struct Kit { uint64 kept; uint64 T_LOW() const { return 3; } uint64 read() const { return T_LOW() + T_MID; } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + T_MID")}`, 85n],
        "a field hides the outer struct's enumerator": [["struct Out { enum { LIM = 2 }; struct In { uint64 LIM; uint64 read() const { return LIM; } }; uint64 kept; };"], `Out::In in; in.LIM = 8; ${result("in.read()")}`, 8n],
        "a method hides the outer struct's enumerator": [["struct Out { enum { LIM = 2 }; struct In { uint64 kept; uint64 LIM() const { return kept + 1; } uint64 read() const { return LIM(); } }; uint64 kept; };"], `Out::In in; in.kept = 8; ${result("in.read()")}`, 9n],
    },
    "a constant of a struct": {
        "a constant of the struct": [["static constexpr uint64 LIMIT = 5;", "struct Kit { static constexpr uint64 LIMIT = 2; uint64 kept; uint64 read() const { return LIMIT; } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 100 + Kit::LIMIT * 10 + LIMIT")}`, 225n],
        "a constant of the struct, the struct first": [["struct Kit { static constexpr uint64 LIMIT = 2; uint64 kept; uint64 read() const { return LIMIT; } };", "static constexpr uint64 LIMIT = 5;"], `Kit kit; kit.kept = 1; ${result("kit.read() * 100 + Kit::LIMIT * 10 + LIMIT")}`, 225n],
        "constants of two structs": [["struct Kit { static constexpr uint64 LIMIT = 2; uint64 kept; uint64 read() const { return LIMIT; } };", "struct Cap { static constexpr uint64 LIMIT = 7; uint64 kept; uint64 read() const { return LIMIT; } };"], `Kit kit; kit.kept = 1; Cap cap; cap.kept = 1; ${result("kit.read() * 10 + cap.read()")}`, 27n],
        "a constant as a length": [["static constexpr uint64 LIMIT = 5;", "struct Kit { static constexpr uint64 LIMIT = 2; uint8 list[LIMIT]; };"], result("sizeof(Kit) * 10 + LIMIT"), 25n],
        "a constant of a class template": [["static constexpr uint64 LIMIT = 5;", "template <typename T> struct Holder { static constexpr uint64 LIMIT = 2; T kept; uint64 read() const { return LIMIT; } };"], `Holder<uint64> held; held.kept = 1; ${result("held.read() * 10 + LIMIT")}`, 25n],
        "a constant made of a template's number": [["static constexpr uint64 LIMIT = 5;", "template <uint64 N> struct Holder { static constexpr uint64 LIMIT = N * 2; uint64 kept; uint64 read() const { return LIMIT; } };"], `Holder<3> held; held.kept = 1; Holder<4> more; more.kept = 1; ${result("held.read() * 100 + more.read() * 10 + LIMIT")}`, 685n],
        "a constant of a class template alone": [["template <uint64 N> struct Holder { static constexpr uint64 LIMIT = N * 2; uint64 kept; uint64 read() const { return LIMIT; } };"], `Holder<3> held; held.kept = 1; Holder<4> more; more.kept = 1; ${result("held.read() * 10 + more.read()")}`, 68n],
        "a constant in a base": [["static constexpr uint64 LIMIT = 5;", "struct Root { static constexpr uint64 LIMIT = 2; uint64 kept; };", "struct Kit : Root { uint64 read() const { return LIMIT; } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + LIMIT")}`, 25n],
        "a constant in a default argument": [["static constexpr uint64 LIMIT = 5;", "struct Kit { static constexpr uint64 LIMIT = 2; uint64 kept; uint64 of(uint64 a = LIMIT) const { return a; } };"], `Kit kit; kit.kept = 1; ${result("kit.of() * 10 + kit.of(1)")}`, 21n],
        "a constant as a template's number": [["static constexpr uint64 LIMIT = 4;", "struct Kit { static constexpr uint64 LIMIT = 2; Array<uint64, LIMIT> list; };"], result("sizeof(Kit)"), 16n],
        "a constant made of its neighbour": [["static constexpr uint64 LIMIT = 3;", "static constexpr uint64 TWICE = LIMIT * 2;", "struct Kit { static constexpr uint64 LIMIT = 2; static constexpr uint64 TWICE = LIMIT * 2; uint64 kept; uint64 read() const { return TWICE; } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + TWICE")}`, 46n],
        "a constant that is const, not constexpr": [["static const uint64 LIMIT = 5;", "struct Kit { static const uint64 LIMIT = 2; uint64 kept; uint64 read() const { return LIMIT; } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + LIMIT")}`, 25n],
    },
    "a template": {
        "an enum in a class template": [[OWN, "template <typename T> struct Holder { enum class Tone : uint8 { NONE = 0, MID = 2 }; T kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } };"], `Holder<uint64> held; held.kept = 1; ${result("held.read() * 10 + static_cast<uint64>(Tone::MID)")}`, 25n],
        "a method template": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; template <typename T> uint64 read(T a) const { return static_cast<uint64>(Tone::MID) * 10 + sizeof(T); } };"], `Kit kit; kit.kept = 1; ${result("kit.read(static_cast<uint8>(1))")}`, 21n],
        "a constructor": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; Kit(uint64 n) { kept = static_cast<uint64>(Tone::MID) + n; } };"], `Kit kit(3); ${result("kit.kept")}`, 5n],
        "an operator's body": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; Kit& operator+=(uint64 n) { kept = static_cast<uint64>(Tone::MID) + n; return *this; } };"], `Kit kit; kit.kept = 1; kit += 3; ${result("kit.kept")}`, 5n],
        "an enum in a class template, named through it": [[OWN, "template <typename T> struct Holder { enum class Tone : uint8 { NONE = 0, MID = 2 }; T kept; };"], result("static_cast<uint64>(Holder<uint64>::Tone::MID)"), 2n],
        "an enum in a class template, its width": [[OWN, "template <typename T> struct Holder { enum class Tone : uint8 { NONE = 0, MID = 2 }; T kept; Tone tone; };"], result("sizeof(Holder<uint8>) * 10 + sizeof(Tone)"), 22n],
        "an enum made of a template's number": [[OWN, "template <uint64 N> struct Holder { enum class Tone : uint8 { NONE = 0, MID = N }; uint64 kept; uint64 read() const { return static_cast<uint64>(Tone::MID); } };"], `Holder<3> held; held.kept = 1; Holder<4> more; more.kept = 1; ${result("held.read() * 10 + more.read()")}`, 34n],
        "a plain enum in a class template": [[PLAIN, "template <typename T> struct Holder { enum Tone { T_NONE = 0, T_MID = 2 }; T kept; uint64 read() const { return T_MID; } };"], `Holder<uint64> held; held.kept = 1; ${result("held.read() * 10 + T_MID")}`, 25n],
        "a template parameter of the enum's name": [[OWN, "template <typename Tone> struct Holder { Tone kept; uint64 wide() const { return sizeof(Tone); } };"], `Holder<uint64> held; held.kept = 1; ${result("held.wide() * 10 + sizeof(Tone)")}`, 82n],
        "a function template's parameter of the enum's name": [[OWN, "template <typename Tone> static uint64 wide(Tone a) { return sizeof(Tone); }"], result("wide(static_cast<uint32>(1)) * 10 + sizeof(Tone)"), 42n],
        "an enum given to a class template": [[OWN, KIT, "template <typename T> struct Holder { T kept; };"], `Holder<Kit::Tone> held; held.kept = Kit::Tone::MID; ${result("sizeof(held) * 10 + static_cast<uint64>(held.kept)")}`, 12n],
        "a plain enum made of a template's number": [["template <uint64 N> struct Holder { enum { LOW = N, MID }; uint64 kept; uint64 read() const { return MID; } };"], `Holder<3> held; held.kept = 1; Holder<4> more; more.kept = 1; ${result("held.read() * 10 + more.read()")}`, 45n],
        "an overload given a template's enumerator": [[OWN, "static uint64 which(uint64 a) { return 1; }", "static uint64 which(Tone a) { return 2; }", "template <uint64 N> struct Holder { enum class Tone : uint8 { NONE = 0, MID = N }; uint64 kept; uint64 which(uint64 a) const { return 4; } uint64 which(Tone a) const { return 5; } uint64 read() const { return which(Tone::MID) * 10 + which(static_cast<uint64>(Tone::MID)); } };"], `Holder<3> held; held.kept = 1; ${result("held.read()")}`, 54n],
        "a case label of a template's enumerator": [["template <uint64 N> struct Holder { enum Tone { T_MID = N, T_TOP }; uint64 kept; uint64 kind(uint64 a) const { switch (a) { case T_MID: return 7; case T_TOP: return 8; default: return 9; } } };"], `Holder<3> held; held.kept = 1; ${result("held.kind(3) * 10 + held.kind(4)")}`, 78n],
        "an array as long as a template's enumerator": [["template <uint64 N> struct Holder { enum { LIM = N }; uint64 list[LIM]; };"], result("sizeof(Holder<3>) * 100 + sizeof(Holder<4>)"), 2432n],
        "a method template's parameter hides the struct's enum": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; template <typename Tone> uint64 wide(Tone a) const { return sizeof(Tone); } };"], `Kit kit; kit.kept = 1; ${result("kit.wide(static_cast<uint32>(1)) * 10 + sizeof(Kit::Tone)")}`, 41n],
        "a type a template gives for it": [[OWN, "template <typename T> struct Sel { using type = T; };", "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; typename Sel<Tone>::type tone; uint8 more; };"], result("sizeof(Kit)"), 2n],
        "an instance's enumerator given to an overload": [[OWN, "template <typename T> struct Holder { enum class Tone : uint8 { NONE = 0, MID = sizeof(T) }; T kept; static uint64 of(Tone a) { return static_cast<uint64>(a) * 10 + 1; } static uint64 of(uint64 a) { return 2; } uint64 read() const { return of(Tone::MID); } };"], `Holder<uint32> held; held.kept = 1; ${result("held.read()")}`, 41n],
    },
    "other places": {
        "a struct of one name with the enum": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; struct Part { Tone tone; uint8 more; }; uint64 kept; };"], `Kit::Part part; part.tone = Kit::Tone::MID; ${result("sizeof(part) * 10 + static_cast<uint64>(part.tone)")}`, 22n],
        "a function of the contract": [[OWN, KIT, "static uint64 mid() { return static_cast<uint64>(Tone::MID); }"], result("mid() * 10 + static_cast<uint64>(Kit::Tone::MID)"), 52n],
        "an enum in a body": [[OWN], `enum class Shade : uint8 { NONE = 0, MID = 3 }; ${result("static_cast<uint64>(Shade::MID)")}`, 3n],
        "a struct in a body": [[OWN, KIT], `Kit kit; kit.kept = 1; struct Tmp { uint64 tone; }; Tmp tmp; tmp.tone = 4; ${result("tmp.tone * 10 + static_cast<uint64>(Tone::MID)")}`, 45n],
        "two enums of one name compared": [[OWN, KIT], `Kit::Tone one = Kit::Tone::MID; Tone two = Tone::MID; ${result("(static_cast<uint64>(one) == static_cast<uint64>(two)) * 10 + (one == Kit::Tone::MID)")}`, 1n],
        "a number given where only one enum fits": [[OWN, KIT, "static uint64 which(uint64 a) { return 1; }", "static uint64 which(Tone a) { return 2; }", "static uint64 which(Kit::Tone a) { return 3; }"], result("which(static_cast<Kit::Tone>(2))"), 3n],
        "a plain enum in a body": [[], `enum Shade { S_LOW = 2, S_MID }; ${result("S_MID * 10 + sizeof(Shade)")}`, 34n],
        "an enum in a body of the contract's name": [[OWN], `enum class Tone : uint8 { NONE = 0, MID = 3 }; ${result("static_cast<uint64>(Tone::MID) * 10 + sizeof(Tone)")}`, 31n],
        "two methods with an enum of one name": [["struct Kit { uint64 kept; uint64 one() const { enum class Tone : uint8 { MID = 3 }; return static_cast<uint64>(Tone::MID); } uint64 two() const { enum class Tone : uint8 { MID = 4 }; return static_cast<uint64>(Tone::MID); } };"], `Kit kit; kit.kept = 1; ${result("kit.one() * 10 + kit.two()")}`, 34n],
        "a local of an enum in a body": [[OWN], `enum class Shade : uint8 { NONE = 0, MID = 3 }; Shade held = Shade::MID; ${result("sizeof(held) * 10 + static_cast<uint64>(held)")}`, 13n],
        "an enum in a struct in a body": [[OWN], `struct Tmp { enum class Tone : uint8 { NONE = 0, MID = 3 }; Tone tone; uint8 more; }; Tmp tmp; tmp.tone = Tmp::Tone::MID; ${result("sizeof(Tmp) * 10 + static_cast<uint64>(tmp.tone)")}`, 23n],
        "an alias in a body, used before another of its name": [[OWN, KIT], `using Shade = Tone; { using Deep = Kit::Tone; state.mut().spare = static_cast<uint64>(Deep::MID); } ${result("state.get().spare * 10 + static_cast<uint64>(Shade::MID)")}`, 25n],
        "two overloads with an enum of one name": [["struct Kit { uint64 kept; uint64 one(uint8 a) const { enum class Tone : uint8 { MID = 3 }; return static_cast<uint64>(Tone::MID); } uint64 one(uint64 a) const { enum class Tone : uint8 { MID = 4 }; return static_cast<uint64>(Tone::MID); } };"], `Kit kit; kit.kept = 1; ${result("kit.one(static_cast<uint8>(1)) * 10 + kit.one(static_cast<uint64>(1))")}`, 34n],
        "an overload called between an enum in a body and its use": [["struct Kit { uint64 kept; uint64 one(uint8 a) const { enum class Tone : uint8 { MID = 3 }; uint64 got = one(static_cast<uint64>(1)); return got * 10 + static_cast<uint64>(Tone::MID); } uint64 one(uint64 a) const { enum class Tone : uint8 { MID = 4 }; return static_cast<uint64>(Tone::MID); } };"], `Kit kit; kit.kept = 1; ${result("kit.one(static_cast<uint8>(1))")}`, 43n],
        "a struct declared with its field": [[OWN, "struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; struct Part { Tone tone; uint8 more; } part; };"], result("sizeof(Kit)"), 2n],
        "an enum by its whole name": [[OWN, KIT], result("static_cast<uint64>(OverEdge::Kit::Tone::MID)"), 2n],
    },
    "an alias, a base and a struct of one name": {
        "a constant through an alias of an instance": [["static constexpr uint64 LIMIT = 5;", "template <uint64 N> struct Holder { static constexpr uint64 LIMIT = N * 2; enum class Tone : uint8 { NONE = 0, MID = 2 }; enum { LOW = N, TOP }; uint64 kept; uint64 read() const { return LIMIT; } static uint64 twice() { return N * 2; } };", "using Three = Holder<3>;", "typedef Holder<4> Four;"], result("Three::LIMIT * 100 + Four::LIMIT * 10 + LIMIT"), 685n],
        "a constant through an alias of an instance, alone": [["template <uint64 N> struct Holder { static constexpr uint64 LIMIT = N * 2; enum class Tone : uint8 { NONE = 0, MID = 2 }; enum { LOW = N, TOP }; uint64 kept; uint64 read() const { return LIMIT; } static uint64 twice() { return N * 2; } };", "using Three = Holder<3>;"], result("Three::LIMIT"), 6n],
        "an enum through an alias of an instance": [[OWN, "template <uint64 N> struct Holder { static constexpr uint64 LIMIT = N * 2; enum class Tone : uint8 { NONE = 0, MID = 2 }; enum { LOW = N, TOP }; uint64 kept; uint64 read() const { return LIMIT; } static uint64 twice() { return N * 2; } };", "using Three = Holder<3>;"], result("static_cast<uint64>(Three::Tone::MID) * 10 + static_cast<uint64>(Tone::MID)"), 25n],
        "an enumerator through an alias of an instance": [["enum { TOP = 1 };", "template <uint64 N> struct Holder { static constexpr uint64 LIMIT = N * 2; enum class Tone : uint8 { NONE = 0, MID = 2 }; enum { LOW = N, TOP }; uint64 kept; uint64 read() const { return LIMIT; } static uint64 twice() { return N * 2; } };", "using Three = Holder<3>;", "using Four = Holder<4>;"], result("Three::TOP * 100 + Four::TOP * 10 + TOP"), 451n],
        "an enum of a base that is an instance": [[OWN, "template <uint64 N> struct Holder { static constexpr uint64 LIMIT = N * 2; enum class Tone : uint8 { NONE = 0, MID = 2 }; enum { LOW = N, TOP }; uint64 kept; uint64 read() const { return LIMIT; } static uint64 twice() { return N * 2; } };", "struct Kit : Holder<3> { uint64 more() const { return static_cast<uint64>(Tone::MID); } };"], `Kit kit; kit.kept = 1; ${result("kit.more() * 10 + static_cast<uint64>(Tone::MID)")}`, 25n],
        "a struct of the file and one of the contract of one name": [["struct OverEdgeKit { enum class Tone : uint16 { MID = 5 }; Tone tone; };"], result("sizeof(OverEdgeKit) * 10 + sizeof(OverEdgeRead)"), 22n, ["struct OverEdgeKit { enum class Tone : uint8 { MID = 2 }; Tone tone; };", "struct OverEdgeRead { OverEdgeKit kit; OverEdgeKit::Tone more; };"]],
        "a struct of the file and one of the contract of one name, its value": [["struct OverEdgeKit { enum class Tone : uint16 { MID = 5 }; uint64 kept; };"], result("OverEdgeRead::read() * 10 + static_cast<uint64>(OverEdgeKit::Tone::MID)"), 25n, ["struct OverEdgeKit { enum class Tone : uint8 { MID = 2 }; uint64 kept; };", "struct OverEdgeRead { uint64 kept; static uint64 read() { return static_cast<uint64>(OverEdgeKit::Tone::MID); } };"]],
        "a template's enum beside its instance's alias in a body": [[OWN, "template <uint64 N> struct Holder { static constexpr uint64 LIMIT = N * 2; enum class Tone : uint8 { NONE = 0, MID = 2 }; enum { LOW = N, TOP }; uint64 kept; uint64 read() const { return LIMIT; } static uint64 twice() { return N * 2; } };"], `using Three = Holder<3>; Three held; held.kept = 1; ${result("held.read() * 100 + Three::LIMIT * 10 + static_cast<uint64>(Three::Tone::MID)")}`, 662n],
        "a constant of a library type": [["static constexpr uint64 LIMIT = 5;", "struct Kit { static constexpr uint64 LIMIT = 2; uint64 kept; };", "using Counts = Kit;"], result("Counts::LIMIT * 10 + LIMIT"), 25n],
    },
    "overloads": {
        "two structs with an enum of one name, each with its friend": [["struct Kit { enum class Tone : uint8 { NONE = 0, LOW = 1, MID = 2, HIGH = 4 }; uint64 kept; friend uint64 operator+(Tone a, Tone b) { return 5; }  };", "struct Cap { enum class Tone : uint8 { NONE = 0, LOW = 1, MID = 2, HIGH = 4 }; uint64 kept; friend uint64 operator+(Tone a, Tone b) { return 7; }  };"], `Kit::Tone one = Kit::Tone::LOW; Cap::Tone two = Cap::Tone::MID; ${result("(one + one) * 100 + (two + two)")}`, 507n],
        "two structs with an enum of one name, one friend": [["struct Kit { enum Tone : uint8 { LOW = 1, MID = 2 }; uint64 kept; friend uint64 operator+(Tone a, Tone b) { return 5; } };", "struct Cap { enum Tone : uint8 { LOW = 1, MID = 2 }; uint64 kept; };"], `Kit::Tone one = Kit::LOW; Cap::Tone two = Cap::MID; ${result("(one + one) * 100 + (two + two)")}`, 504n],
        "two structs with an enum of one name, read in their methods": [["struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; uint64 kept; uint64 read() const { return static_cast<uint8>(Tone::MID) + 0; } uint64 type(Tone a) const { return a == Tone::MID; } };", "struct Cap { enum class Tone : uint8 { NONE = 0, MID = 5 }; uint64 kept; uint64 read() const { return static_cast<uint8>(Tone::MID) + 0; } uint64 type(Tone a) const { return a == Tone::MID; } };"], `Kit kit; Cap cap; ${result("kit.read() * 100 + cap.read()")}`, 205n],
        "a friend two structs out, file scope": [[], `OverEdgeOut::Kit::Tone one = OverEdgeOut::Kit::LOW; ${result("one | one")}`, 1n, ["struct OverEdgeOut { struct Kit { enum Tone { LOW = 1, MID = 2 }; }; friend uint64 operator|(Kit::Tone a, Kit::Tone b) { return 99; } };"]],
        "a friend template reads a constant of its class": [["struct Box { static constexpr uint64 SCALE = 100; uint64 kept; template <typename T> friend uint64 operator+(const Box& a, T b) { return a.kept * SCALE + sizeof(T); } };"], `Box box; box.kept = 5; uint8 small = 1; uint64 big = 1; ${result("box + small")}`, 501n],
    },
};

const REFUSED_BY_BOTH: Record<string, [members: string[], body: string, message: RegExp, fileScope?: string[]]> = {
    "the other enum given for a parameter": [[OWN, KIT, "static uint64 which(Kit::Tone a) { return 3; }", "static uint64 which(uint64 a) { return 1; }"], result("which(Tone::MID)"), /no overload of 'which' takes these arguments/],
    "a name of neither": [[OWN, KIT], result("static_cast<uint64>(Kit::Tone::TOP)"), /unknown identifier 'Kit::Tone::TOP'/],
    "the file's constant asserted to be the contract's": [["static constexpr uint64 OverEdgeLimit = 5;"], result("OverEdgeLimit"), /static assertion failed: file/, ["static constexpr uint64 OverEdgeLimit = 2;", "struct OverEdgeRead { uint64 kept; static_assert(OverEdgeLimit == 5, \"file\"); };"]],
    "a struct's constant asserted to be the contract's": [["static constexpr uint64 LIMIT = 5;", "struct Kit { static constexpr uint64 LIMIT = 2; static_assert(LIMIT == 5, \"kit\"); uint64 kept; };"], result("LIMIT"), /static assertion failed: kit/],
    "a struct's enumerator asserted to be the contract's": [[PLAIN, "struct Kit { enum Tone { T_NONE = 0, T_MID = 2 }; static_assert(T_MID == 5, \"kit\"); uint64 kept; };"], result("T_MID"), /static assertion failed: kit/],
    "an enum class's value without its enum": [[KIT], result("static_cast<uint64>(Kit::MID)"), /unknown identifier 'Kit::MID'/],
    "a struct's constant without the struct": [["struct Kit { static constexpr uint64 LIMIT = 2; uint64 kept; };"], result("LIMIT"), /unknown identifier 'LIMIT'/],
    "a struct's enumerator without the struct": [[PLAIN_KIT], result("T_MID"), /unknown identifier 'T_MID'/],
};

const CLANG_ONLY: Record<string, [members: string[], body: string, message: RegExp, expected: bigint, fileScope?: string[]]> = {
    "an enum built in place": [[OWN, KIT], result("static_cast<uint64>(Kit::Tone(2)) * 10 + static_cast<uint64>(Tone(5))"), /unsupported call as value \[Kit::Tone\(1\)\]/, 25n],
    "a constant of an instance": [["template <uint64 N> struct Holder { static constexpr uint64 LIMIT = N * 2; uint64 kept; };"], result("Holder<3>::LIMIT * 10 + Holder<4>::LIMIT"), /cannot evaluate 'N' as a constant/, 68n],
    "an enum of an instance made of its number": [[OWN, "template <uint64 N> struct Holder { enum class Tone : uint8 { NONE = 0, MID = N }; uint64 kept; };"], result("static_cast<uint64>(Holder<3>::Tone::MID) * 10 + static_cast<uint64>(Holder<4>::Tone::MID)"), /cannot evaluate 'N' as a constant/, 34n],
    "a static method through an alias of an instance": [["template <uint64 N> struct Holder { static constexpr uint64 LIMIT = N * 2; enum class Tone : uint8 { NONE = 0, MID = 2 }; enum { LOW = N, TOP }; uint64 kept; uint64 read() const { return LIMIT; } static uint64 twice() { return N * 2; } };", "using Three = Holder<3>;"], result("Three::twice()"), /unsupported call as value \[Three::twice\(0\)\]/, 6n],
    "a constant of a base that is an instance": [["static constexpr uint64 LIMIT = 5;", "template <uint64 N> struct Holder { static constexpr uint64 LIMIT = N * 2; enum class Tone : uint8 { NONE = 0, MID = 2 }; enum { LOW = N, TOP }; uint64 kept; uint64 read() const { return LIMIT; } static uint64 twice() { return N * 2; } };", "struct Kit : Holder<3> { uint64 more() const { return LIMIT; } };"], `Kit kit; kit.kept = 1; ${result("kit.more() * 10 + LIMIT")}`, /cannot evaluate 'N' as a constant/, 65n],
    "a constant of a base that is an instance, alone": [["template <uint64 N> struct Holder { static constexpr uint64 LIMIT = N * 2; enum class Tone : uint8 { NONE = 0, MID = 2 }; enum { LOW = N, TOP }; uint64 kept; uint64 read() const { return LIMIT; } static uint64 twice() { return N * 2; } };", "struct Kit : Holder<3> { uint64 more() const { return LIMIT; } };"], `Kit kit; kit.kept = 1; ${result("kit.more()")}`, /cannot evaluate 'N' as a constant/, 6n],
    "an enumerator of a base that is an instance": [["template <uint64 N> struct Holder { static constexpr uint64 LIMIT = N * 2; enum class Tone : uint8 { NONE = 0, MID = 2 }; enum { LOW = N, TOP }; uint64 kept; uint64 read() const { return LIMIT; } static uint64 twice() { return N * 2; } };", "struct Kit : Holder<3> { uint64 more() const { return TOP; } };"], `Kit kit; kit.kept = 1; ${result("kit.more()")}`, /cannot evaluate 'N' as a constant/, 4n],
    "a library type's number through an alias": [["using Four = Array<uint64, 4>;"], result("sizeof(Four) + Four::capacity()"), /unsupported call as value \[Four::capacity\(0\)\]/, 36n],
    "a specialization's enumerator named from outside": [[OWN], result("static_cast<uint64>(OverEdgeHold<uint8>::Tone::MID)"), /unknown identifier 'OverEdgeHold::Tone::MID'/, 7n, ["template <typename T> struct OverEdgeHold { enum class Tone : uint8 { NONE = 0, MID = 2 }; T kept; };", "template <> struct OverEdgeHold<uint8> { enum class Tone : uint32 { NONE = 0, MID = 7 }; uint8 kept; };"]],
    "a specialization's constant named from outside": [["static constexpr uint64 LIMIT = 5;"], result("OverEdgeHold<uint8>::LIMIT"), /unknown identifier 'OverEdgeHold::LIMIT'/, 7n, ["template <typename T> struct OverEdgeHold { static constexpr uint64 LIMIT = 2; T kept; };", "template <> struct OverEdgeHold<uint8> { static constexpr uint64 LIMIT = 7; uint8 kept; };"]],
    "an enumerator of a specialized base": [[], `OverEdgeMore more; more.kept = 1; ${result("more.read()")}`, /authoritative body emitted a diagnostic: unknown identifier 'OVER_MID'/, 7n, ["template <typename T> struct OverEdgeHold { enum { OVER_MID = 2 }; T kept; };", "template <> struct OverEdgeHold<uint8> { enum { OVER_MID = 7 }; uint8 kept; };", "struct OverEdgeMore : OverEdgeHold<uint8> { uint64 read() const { return OVER_MID; } };"]],
};

const CODE = "enum class Code : uint8 { OK = 0, BAD = 1, LATE = 2 };";
const OWN_CODE = "enum class Code : uint16 { OK = 0, BAD = 3 };";

// a contract names what another contract declares.
const CALLEE: Record<string, [callee: string[], caller: string[], body: string, expected: bigint, calleeFile?: string[], callerFile?: string[]]> = {
    "the callee's beside its own": [[CODE], [OWN_CODE], result("static_cast<uint64>(Counter::Code::BAD) * 10 + static_cast<uint64>(Code::BAD)"), 13n],
    "the callee's alone": [[CODE], [], result("static_cast<uint64>(Counter::Code::BAD)"), 1n],
    "its width": [[CODE], [OWN_CODE], result("sizeof(Counter::Code) * 10 + sizeof(Code)"), 12n],
    "a field of the callee's struct": [[CODE, "struct Part { Code code; uint8 more; };"], [OWN_CODE], result("sizeof(Counter::Part)"), 2n],
    "a field written and read": [[CODE, "struct Part { Code code; uint8 more; };"], [OWN_CODE], `Counter::Part part; part.more = 9; part.code = Counter::Code::LATE; ${result("static_cast<uint64>(part.code) * 10 + part.more")}`, 29n],
    "a helper of the callee": [[CODE, "static uint64 bad() { return static_cast<uint64>(Code::BAD); }"], [OWN_CODE], result("Counter::bad() * 10 + static_cast<uint64>(Code::BAD)"), 13n],
    "a helper of the callee given its enum": [[CODE, "static uint64 of(Code a) { return static_cast<uint64>(a) + sizeof(a); }"], [OWN_CODE], result("Counter::of(Counter::Code::LATE)"), 3n],
    "named twice through the callee": [[CODE], [OWN_CODE], result("static_cast<uint64>(Counter::Counter::Code::BAD)"), 1n],
    "a plain enum": [["enum Code { C_OK = 0, C_BAD = 1 };"], ["enum Code { C_OK = 0, C_BAD = 3 };"], result("Counter::C_BAD * 100 + Counter::Code::C_BAD * 10 + C_BAD"), 113n],
    "an unnamed enum": [["enum { LIM = 1 };"], ["enum { LIM = 3 };"], result("Counter::LIM * 10 + LIM"), 13n],
    "a constant": [["static constexpr uint64 LIMIT = 1;"], ["static constexpr uint64 LIMIT = 3;"], result("Counter::LIMIT * 10 + LIMIT"), 13n],
    "a constant alone": [["static constexpr uint64 LIMIT = 1;"], [], result("Counter::LIMIT"), 1n],
    "a constant made of its neighbour": [["static constexpr uint64 LIMIT = 1;", "static constexpr uint64 TWICE = LIMIT * 2;"], ["static constexpr uint64 LIMIT = 3;", "static constexpr uint64 TWICE = LIMIT * 3;"], result("Counter::TWICE * 10 + TWICE"), 29n],
    "a constant as an array's length": [["static constexpr uint64 LIMIT = 2;", "struct Part { uint8 list[LIMIT]; };"], ["static constexpr uint64 LIMIT = 3;"], result("sizeof(Counter::Part)"), 2n],
    "a constant in a helper": [["static constexpr uint64 LIMIT = 1;", "static uint64 limit() { return LIMIT; }"], ["static constexpr uint64 LIMIT = 3;"], result("Counter::limit() * 10 + LIMIT"), 13n],
    "an enum in a struct of the callee": [["struct Kit { enum class Code : uint8 { OK = 0, BAD = 1 }; Code code; uint8 more; };"], [OWN_CODE], result("static_cast<uint64>(Counter::Kit::Code::BAD) * 10 + sizeof(Counter::Kit)"), 12n],
    "an alias of the caller": [[CODE], [OWN_CODE, "using Other = Counter::Code;"], result("static_cast<uint64>(Other::BAD) * 10 + sizeof(Other)"), 11n],
    "an alias of the callee": [[CODE, "using Other = Code;"], [OWN_CODE], result("static_cast<uint64>(Counter::Other::BAD) * 10 + sizeof(Counter::Other)"), 11n],
    "overloads of both": [[CODE], [OWN_CODE, "static uint64 which(Code a) { return 1; }", "static uint64 which(Counter::Code a) { return 2; }"], result("which(Counter::Code::BAD) * 10 + which(Code::BAD)"), 21n],
    "a case label": [[CODE], [OWN_CODE], `switch (Counter::Code::BAD) { case Counter::Code::BAD: ${result("1")} break; default: ${result("2")} }`, 1n],
    "a local": [[CODE], [OWN_CODE], `Counter::Code held = Counter::Code::LATE; ${result("sizeof(held) * 10 + static_cast<uint64>(held)")}`, 12n],
    "the file's enum of the callee": [[], [], result("static_cast<uint64>(CounterCode::BAD)"), 1n, ["enum class CounterCode : uint8 { OK = 0, BAD = 1 };"]],
    "the file's enum of the callee beside the caller's own": [["static uint64 bad() { return static_cast<uint64>(CounterCode::BAD); }"], ["enum class CounterCode : uint8 { OK = 0, BAD = 3 };"], result("Counter::bad() * 10 + static_cast<uint64>(CounterCode::BAD)"), 13n, ["enum class CounterCode : uint8 { OK = 0, BAD = 1 };"]],
    "the file's struct of the callee": [[], [OWN_CODE], result("static_cast<uint64>(CounterKit::Code::BAD) * 10 + sizeof(CounterKit)"), 12n, ["struct CounterKit { enum class Code : uint8 { OK = 0, BAD = 1 }; Code code; uint8 more; };"]],
    "the caller's file enum beside the callee's": [["enum class CallCode : uint8 { OK = 0, BAD = 1 };", "static uint64 bad() { return static_cast<uint64>(CallCode::BAD); }"], [], result("Counter::bad() * 10 + static_cast<uint64>(CallCode::BAD)"), 14n, [], ["enum class CallCode : uint8 { OK = 0, BAD = 4 };"]],
    "an enum in a body of each": [["static uint64 pick() { enum class Shade : uint8 { MID = 4 }; return static_cast<uint64>(Shade::MID); }"], ["static uint64 pick() { enum class Shade : uint8 { MID = 7 }; return static_cast<uint64>(Shade::MID); }"], result("Counter::pick() * 10 + pick()"), 47n],
    "an enum of a namespace of the callee": [["static uint64 mid() { return static_cast<uint64>(CounterSpace::Tone::MID); }"], ["enum class Tone : uint16 { NONE = 0, MID = 5 };"], result("Counter::mid() * 100 + static_cast<uint64>(CounterSpace::Tone::MID) * 10 + static_cast<uint64>(Tone::MID)"), 225n, ["namespace CounterSpace { enum class Tone : uint8 { NONE = 0, MID = 2 }; }"]],
    "the file's enum of the callee given to its function": [["static uint64 of(CounterCode a) { return static_cast<uint64>(a) + sizeof(a); }"], [], result("Counter::of(CounterCode::BAD)"), 2n, ["enum class CounterCode : uint8 { OK = 0, BAD = 1 };"]],
    "the file's enum of the callee returned to the caller's overloads": [["static CounterCode code() { return CounterCode::BAD; }"], ["static uint64 which(CounterCode a) { return 1; }", "static uint64 which(uint64 a) { return 2; }"], result("which(Counter::code())"), 1n, ["enum class CounterCode : uint8 { OK = 0, BAD = 1 };"]],
};

const errorsOf = (built: { diagnostics: Array<{ severity: DiagnosticSeverity; message: string }> }) => built.diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.ERROR).map((diagnostic) => diagnostic.message).join("\n");

describe.skipIf(!HAS_CORE)("edge audit — enums and constants of one name", () => {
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

    describe("what both compilers refuse", () => {
        for (const [name, [members, body, message, fileScope]] of Object.entries(REFUSED_BY_BOTH)) {
            test(name, async () => {
                expect(errorsOf(await compile(contract(members, body, fileScope)))).toMatch(message);
            });

            toolchainTest(`${name}, as clang refuses it`, wasiToolchain(), async () => {
                expect(await clangBuilds(NAME, contract(members, body, fileScope), "edge")).toBe(false);
            });
        }
    });

    describe("what only clang builds", () => {
        for (const [name, [members, body, message, expected, fileScope]] of Object.entries(CLANG_ONLY)) {
            test(`${name}, refused here`, async () => {
                expect(errorsOf(await compile(contract(members, body, fileScope)))).toMatch(message);
            });

            toolchainTest(`${name}, as clang builds it`, wasiToolchain(), async () => {
                expect((await clangState(NAME, contract(members, body, fileScope), "edge")).resultWord).toBe(expected);
            });
        }
    });

    describe("what a called contract declares", () => {
        for (const [name, [calleeMembers, members, body, expected, calleeFile, callerFile]] of Object.entries(CALLEE)) {
            test(name, async () => {
                const options = { qpiHeader: loadQpiHeader(CORE_PATH), arenaSizeBytes: PARITY_ARENA_BYTES };
                const called = { name: "Counter", source: contract(calleeMembers, result("0"), calleeFile), slot: PARITY_SLOT - 1 };
                const callee = await compileContractWithTypeScript({ ...options, source: called.source, contractName: called.name, slot: called.slot });
                expect(errorsOf(callee)).toBe("");

                const caller = await compileContractWithTypeScript({ ...options, callees: [callee.idl!], calleeSources: [called], source: contract(members, body, callerFile), contractName: NAME, slot: PARITY_SLOT });
                expect(errorsOf(caller)).toBe("");
                expect(runState(caller.wasm).resultWord).toBe(expected);
            });
        }
    });

    test("a registration number is read from the struct that declares it", async () => {
        const members = ["static constexpr uint16 NUMBER = 5;", "struct Kit { static constexpr uint16 NUMBER = 2; enum { NEXT = NUMBER + 1 }; uint64 kept; };"];
        const numberOf = async (written: string) => (await compile(contract(members, result("0")).replace("(Go, 1)", `(Go, ${written})`))).idl!.procedures[0].inputType;

        expect(await numberOf("NUMBER")).toBe(5);
        expect(await numberOf("Kit::NUMBER")).toBe(2);
        expect(await numberOf("Kit::NEXT")).toBe(3);
    });

    describe("what the IDL says", () => {
        const enumsOf = async (members: string[]) => (await compile(contract(members, result("0")))).idl!.enums;

        test("each enum has the values and the width of its own scope", async () => {
            expect(await enumsOf([OWN, KIT, "struct Out { struct In { enum class Tone : uint32 { NONE = 0, MID = 7 }; uint64 kept; }; uint64 kept; };"])).toMatchObject([
                { name: "Tone", underlying: "uint16", members: { 0: "NONE", 5: "MID" } },
                { name: "Tone", underlying: "uint8", members: { 0: "NONE", 2: "MID" } },
                { name: "Tone", underlying: "uint32", members: { 0: "NONE", 7: "MID" } },
            ]);
        });

        test("a field has the width of the enum its struct declares", async () => {
            const source = contract(["struct Kit { enum class Tone : uint8 { NONE = 0, MID = 2 }; Tone tone; uint8 more; };"], result("0")).replace("struct Go_input {}", "struct Go_input { Kit kit; Kit::Tone tone; }");

            expect((await compile(source)).idl!.procedures[0]).toMatchObject({ inSize: 3, input: { size: 3, format: "{ uint8, uint8 }, uint8" } });
        });

        test("an enum whose values only an instance gives is left out", async () => {
            const holder = (value: string) => `template <uint64 N> struct Holder { enum class Shade : uint8 { NONE = 0, MID = ${value} }; uint64 kept; };`;

            expect(await enumsOf([OWN, holder("N")])).toMatchObject([{ name: "Tone" }]);
            expect(await enumsOf([OWN, holder("4")])).toMatchObject([{ name: "Tone" }, { name: "Shade", members: { 4: "MID" } }]);
        });
    });
});
