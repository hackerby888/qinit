// a name written after a leading `::` is the file's own: no local, no field and no nearer scope answers for it.
import { beforeAll, describe, expect, test } from "bun:test";
import { initK12 } from "@qinit/core";
import { analyzeContract } from "../../src/analyzer";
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
type Refusals = Record<string, [members: string[], body: string, message: RegExp, fileScope?: string[]]>;

const result = (expression: string) => `state.mut().result = ${expression};`;
const FILE_TONE = "enum class OverEdgeTone : uint8 { NONE = 0, MID = 2 };";
const OWN_TONE = "enum class OverEdgeTone : uint16 { NONE = 0, MID = 5 };";
const FILE_SHADE = "enum OverEdgeShade { OVER_MID = 2 };";
const OWN_SHADE = "enum OverEdgeShade { OVER_MID = 5 };";
const FILE_LIMIT = "static constexpr uint64 OverEdgeLimit = 2;";
const OWN_LIMIT = "static constexpr uint64 OverEdgeLimit = 5;";
const FILE_KIT = "struct OverEdgeKit { uint64 kept; uint8 more; };";
const OWN_KIT = "struct OverEdgeKit { uint8 kept; };";
const FILE_TWO = "static uint64 overEdgeTwo() { return 2; }";
const OWN_TWO = "static uint64 overEdgeTwo() { return 5; }";
const FILE_COUNT = "typedef uint8 OverEdgeCount;";
const OWN_COUNT = "typedef uint32 OverEdgeCount;";
const FILE_HOLD = "template <typename T> struct OverEdgeHold { T kept; };";
const OWN_HOLD = "template <typename T> struct OverEdgeHold { T kept; T more; };";
const SPACE = "namespace OverEdgeSpace { static constexpr uint64 LIMIT = 2; enum class Tone : uint8 { NONE = 0, MID = 3 }; struct Kit { uint64 kept; }; static uint64 two() { return 2; } }";

const TABLES: Record<string, Rows> = {
    "an enum of the file beside the contract's": {
        "an enum's value": [[OWN_TONE], result("static_cast<uint64>(::OverEdgeTone::MID) * 10 + static_cast<uint64>(OverEdgeTone::MID)"), 25n, [FILE_TONE]],
        "an enum's width": [[OWN_TONE], result("sizeof(::OverEdgeTone) * 10 + sizeof(OverEdgeTone)"), 12n, [FILE_TONE]],
        "an enum's local": [[OWN_TONE], `::OverEdgeTone one = ::OverEdgeTone::MID; OverEdgeTone two = OverEdgeTone::MID; ${result("sizeof(one) * 1000 + sizeof(two) * 100 + static_cast<uint64>(one) * 10 + static_cast<uint64>(two)")}`, 1225n, [FILE_TONE]],
        "a cast to it": [[OWN_TONE], result("static_cast<uint64>(static_cast<::OverEdgeTone>(300)) * 1000 + static_cast<uint64>(static_cast<OverEdgeTone>(300))"), 44300n, [FILE_TONE]],
        "a cast written the old way": [[OWN_TONE], result("static_cast<uint64>((::OverEdgeTone)300) * 1000 + static_cast<uint64>((OverEdgeTone)300)"), 44300n, [FILE_TONE]],
        "a field of it": [[OWN_TONE, "struct Use { ::OverEdgeTone tone; uint8 more; };", "struct Own { OverEdgeTone tone; uint8 more; };"], result("sizeof(Use) * 10 + sizeof(Own)"), 24n, [FILE_TONE]],
        "a parameter of it": [[OWN_TONE, "static uint64 wide(::OverEdgeTone a) { return sizeof(a) * 10 + static_cast<uint64>(a); }", "static uint64 own(OverEdgeTone a) { return sizeof(a) * 10 + static_cast<uint64>(a); }"], result("wide(::OverEdgeTone::MID) * 100 + own(OverEdgeTone::MID)"), 1225n, [FILE_TONE]],
        "an overload for each": [[OWN_TONE, "static uint64 which(OverEdgeTone a) { return 1; }", "static uint64 which(::OverEdgeTone a) { return 2; }"], result("which(::OverEdgeTone::MID) * 10 + which(OverEdgeTone::MID)"), 21n, [FILE_TONE]],
        "a case label": [[OWN_TONE], `::OverEdgeTone held = ::OverEdgeTone::MID; uint64 got = 0; switch (held) { case ::OverEdgeTone::NONE: got = 1; break; case ::OverEdgeTone::MID: got = 2; break; default: got = 3; } ${result("got")}`, 2n, [FILE_TONE]],
        "a constant made of it": [[OWN_TONE, "static constexpr uint64 LIM = static_cast<uint64>(::OverEdgeTone::MID);", "static constexpr uint64 OLIM = static_cast<uint64>(OverEdgeTone::MID);"], result("LIM * 10 + OLIM"), 25n, [FILE_TONE]],
        "a template's argument": [[OWN_TONE], `Array<::OverEdgeTone, 4> tones; tones.set(1, ::OverEdgeTone::MID); Array<OverEdgeTone, 4> own; ${result("sizeof(tones) * 100 + sizeof(own) * 10 + static_cast<uint64>(tones.get(1))")}`, 482n, [FILE_TONE]],
        "read in a method of a struct": [[OWN_TONE, "struct Kit { uint64 kept; uint64 read() const { return static_cast<uint64>(::OverEdgeTone::MID) * 10 + static_cast<uint64>(OverEdgeTone::MID); } };"], `Kit kit; kit.kept = 1; ${result("kit.read()")}`, 25n, [FILE_TONE]],
        "a function's result": [[OWN_TONE, "static ::OverEdgeTone mid() { return ::OverEdgeTone::MID; }"], result("sizeof(mid()) * 10 + static_cast<uint64>(mid())"), 12n, [FILE_TONE]],
        "a default argument": [[OWN_TONE, "static uint64 of(::OverEdgeTone a = ::OverEdgeTone::MID) { return static_cast<uint64>(a); }", "static uint64 own(OverEdgeTone a = OverEdgeTone::MID) { return static_cast<uint64>(a); }"], result("of() * 10 + own()"), 25n, [FILE_TONE]],
        "compared": [[OWN_TONE], `::OverEdgeTone one = ::OverEdgeTone::MID; ${result("(one == ::OverEdgeTone::MID) * 10 + (one != ::OverEdgeTone::NONE)")}`, 11n, [FILE_TONE]],
        "a choice": [[OWN_TONE], `uint64 n = 1; ${result("static_cast<uint64>(n ? ::OverEdgeTone::MID : ::OverEdgeTone::NONE)")}`, 2n, [FILE_TONE]],
        "a constant of its type": [[OWN_TONE, "static constexpr ::OverEdgeTone HELD = ::OverEdgeTone::MID;"], result("static_cast<uint64>(HELD) * 10 + sizeof(HELD)"), 21n, [FILE_TONE]],
    },
    "an enumerator of the file beside the contract's": {
        "an enumerator": [[OWN_SHADE], result("::OVER_MID * 10 + OVER_MID"), 25n, [FILE_SHADE]],
        "an enumerator through its enum": [[OWN_SHADE], result("::OverEdgeShade::OVER_MID * 10 + OverEdgeShade::OVER_MID"), 25n, [FILE_SHADE]],
        "an enumerator of enums of other names": [["enum Shade { OVER_MID = 5 };"], result("::OVER_MID * 10 + OVER_MID"), 25n, ["enum OverEdgeFile { OVER_MID = 2 };"]],
        "a plain enum's width": [["enum OverEdgeShade : uint16 { OVER_MID = 5 };"], result("sizeof(::OverEdgeShade) * 10 + sizeof(OverEdgeShade)"), 12n, ["enum OverEdgeShade : uint8 { OVER_MID = 2 };"]],
        "an unnamed enum's": [["enum { OVER_LIM = 5 };"], result("::OVER_LIM * 10 + OVER_LIM"), 25n, ["enum { OVER_LIM = 2 };"]],
        "an enumerator beside a constant": [["static constexpr uint64 OVER_LIM = 5;"], result("::OVER_LIM * 10 + OVER_LIM"), 25n, ["enum { OVER_LIM = 2 };"]],
    },
    "a constant of the file beside the contract's": {
        "a constant": [[OWN_LIMIT], result("::OverEdgeLimit * 10 + OverEdgeLimit"), 25n, [FILE_LIMIT]],
        "an array's length": [[OWN_LIMIT], `uint8 list[::OverEdgeLimit]; uint8 own[OverEdgeLimit]; ${result("sizeof(list) * 10 + sizeof(own)")}`, 25n, [FILE_LIMIT]],
        "a template's number": [["static constexpr uint64 OverEdgeLimit = 4;", "struct Use { Array<uint8, ::OverEdgeLimit> list; };", "struct Own { Array<uint8, OverEdgeLimit> list; };"], result("sizeof(Use) * 10 + sizeof(Own)"), 24n, [FILE_LIMIT]],
        "a constant made of it": [[OWN_LIMIT, "static constexpr uint64 TWICE = ::OverEdgeLimit * 2;", "static constexpr uint64 OWN = OverEdgeLimit + 1;"], result("TWICE * 10 + OWN"), 46n, [FILE_LIMIT]],
        "read in a method of a struct": [[OWN_LIMIT, "struct Kit { uint64 kept; uint64 read() const { return ::OverEdgeLimit * 10 + OverEdgeLimit; } };"], `Kit kit; kit.kept = 1; ${result("kit.read()")}`, 25n, [FILE_LIMIT]],
        "a field's length": [[OWN_LIMIT, "struct Use { uint8 list[::OverEdgeLimit]; };", "struct Own { uint8 list[OverEdgeLimit]; };"], result("sizeof(Use) * 10 + sizeof(Own)"), 25n, [FILE_LIMIT]],
        "asserted": [[OWN_LIMIT, "static_assert(::OverEdgeLimit == 2, \"file\");", "static_assert(OverEdgeLimit == 5, \"own\");"], result("::OverEdgeLimit"), 2n, [FILE_LIMIT]],
        "a default argument": [[OWN_LIMIT, "static uint64 of(uint64 a = ::OverEdgeLimit) { return a; }", "static uint64 own(uint64 a = OverEdgeLimit) { return a; }"], result("of() * 10 + own()"), 25n, [FILE_LIMIT]],
        "an enumerator made of it": [[OWN_LIMIT, "enum { E_FILE = ::OverEdgeLimit, E_OWN = OverEdgeLimit };"], result("E_FILE * 10 + E_OWN"), 25n, [FILE_LIMIT]],
        "a constant that is const": [["static const uint64 OverEdgeLimit = 5;"], result("::OverEdgeLimit * 10 + OverEdgeLimit"), 25n, ["static const uint64 OverEdgeLimit = 2;"]],
        "in every place of an expression": [[OWN_LIMIT, "static uint64 pick(uint64 a, uint64 b) { return a + b; }"], `uint64 list[4]; list[::OverEdgeLimit] = 3; uint64 n = 1; uint64 got = n ? ::OverEdgeLimit : ::OverEdgeLimit + 1; got += (::OverEdgeLimit); got = got * 10 + list[::OverEdgeLimit]; got = got * 10 + -(-::OverEdgeLimit); got = got * 10 + (n < ::OverEdgeLimit); ${result("got * 10 + pick(::OverEdgeLimit, ::OverEdgeLimit)")}`, 43214n, [FILE_LIMIT]],
        "a function of the contract of its name": [["static uint64 OverEdgeLimit() { return 5; }"], result("::OverEdgeLimit * 10 + OverEdgeLimit()"), 25n, [FILE_LIMIT]],
        "a constant's width": [["static constexpr uint32 OverEdgeLimit = 5;"], result("sizeof(::OverEdgeLimit) * 10 + sizeof(OverEdgeLimit)"), 14n, ["static constexpr uint8 OverEdgeLimit = 2;"]],
    },
    "an enum or a constant of a struct of the file beside the contract's": {
        "a constant of each": [["struct OverEdgeKit { static constexpr uint64 LIMIT = 5; uint64 kept; };"], result("::OverEdgeKit::LIMIT * 10 + OverEdgeKit::LIMIT"), 25n, ["struct OverEdgeKit { static constexpr uint64 LIMIT = 2; uint64 kept; };"]],
        "an enum of each": [["struct OverEdgeKit { enum class Tone : uint16 { MID = 5 }; uint64 kept; };"], result("static_cast<uint64>(::OverEdgeKit::Tone::MID) * 10 + static_cast<uint64>(OverEdgeKit::Tone::MID)"), 25n, ["struct OverEdgeKit { enum class Tone : uint8 { MID = 2 }; uint64 kept; };"]],
        "an enum of each, its width": [["struct OverEdgeKit { enum class Tone : uint16 { MID = 5 }; uint64 kept; };"], result("sizeof(::OverEdgeKit::Tone) * 10 + sizeof(OverEdgeKit::Tone)"), 12n, ["struct OverEdgeKit { enum class Tone : uint8 { MID = 2 }; uint64 kept; };"]],
        "the width of a constant of each": [["struct OverEdgeKit { static constexpr uint32 LIMIT = 5; uint64 kept; };"], result("sizeof(::OverEdgeKit::LIMIT) * 10 + sizeof(OverEdgeKit::LIMIT)"), 14n, ["struct OverEdgeKit { static constexpr uint8 LIMIT = 2; uint64 kept; };"]],
        "a constant of a struct inside each": [["struct OverEdgeKit { struct Part { static constexpr uint64 LIMIT = 5; uint8 a; }; uint64 kept; };"], result("::OverEdgeKit::Part::LIMIT * 10 + OverEdgeKit::Part::LIMIT"), 25n, ["struct OverEdgeKit { struct Part { static constexpr uint64 LIMIT = 2; uint8 a; }; uint64 kept; };"]],
    },
    "a name only the file has": {
        "an enum with none in the contract": [[], result("static_cast<uint64>(::OverEdgeTone::MID) * 10 + sizeof(::OverEdgeTone)"), 21n, [FILE_TONE]],
        "an enumerator with none in the contract": [[], result("::OVER_MID * 10 + sizeof(::OverEdgeShade)"), 24n, [FILE_SHADE]],
        "a constant with none in the contract": [[], result("::OverEdgeLimit * 10 + OverEdgeLimit"), 22n, [FILE_LIMIT]],
        "a struct with none in the contract": [[], `::OverEdgeKit kit; kit.kept = 300; ${result("sizeof(::OverEdgeKit) * 1000 + kit.kept")}`, 16300n, [FILE_KIT]],
        "a function with none in the contract": [[], result("::overEdgeTwo() * 10 + overEdgeTwo()"), 22n, [FILE_TWO]],
        "a typedef with none in the contract": [[], `::OverEdgeCount n = 300; ${result("sizeof(::OverEdgeCount) * 100 + n")}`, 144n, [FILE_COUNT]],
        "a class template with none in the contract": [[], result("sizeof(::OverEdgeHold<uint16>)"), 2n, [FILE_HOLD]],
        "a namespace's with none in the contract": [[], `::OverEdgeSpace::Kit kit; kit.kept = 1; ${result("::OverEdgeSpace::LIMIT * 1000 + static_cast<uint64>(::OverEdgeSpace::Tone::MID) * 100 + ::OverEdgeSpace::two() * 10 + sizeof(::OverEdgeSpace::Tone)")}`, 2321n, [SPACE]],
        "a class template's instance spelled both ways is one type": [["static uint64 take(const OverEdgeOnly<uint8>& h) { return h.kept + 100; }", "static uint64 take(uint64 a) { return 0; }"], `::OverEdgeOnly<uint8> one; one.kept = 5; OverEdgeOnly<uint8> two; two.kept = 6; two = one; two.kept += 1; ${result("take(one) * 1000 + take(two)")}`, 105106n, ["template <typename T> struct OverEdgeOnly { T kept; };"]],
        "a struct spelled both ways is one type": [["static uint64 take(const ::OverEdgePlain& p) { return p.kept + 1; }", "static uint64 take(uint64 a) { return 0; }"], `OverEdgePlain one; one.kept = 5; ::OverEdgePlain two = one; two.kept += 1; ${result("take(one) * 10 + take(two)")}`, 67n, ["struct OverEdgePlain { uint64 kept; };"]],
        "an enum spelled both ways is one type": [["static uint64 which(::OverEdgeTone a) { return 1; }", "static uint64 which(uint8 a) { return 2; }"], `OverEdgeTone held = OverEdgeTone::MID; ::OverEdgeTone other = held; ${result("which(held) * 10 + which(other)")}`, 11n, [FILE_TONE]],
    },
    "a name of the library": {
        "the library's by its namespace": [[], `::QPI::Array<uint64, 4> list; list.setAll(3); ::QPI::id who = SELF; ${result("sizeof(list) * 10 + list.get(1) + (who == SELF)")}`, 324n],
        "the library's through the namespace in use": [[], `::Array<uint64, 4> list; list.setAll(3); ::uint64 n = 2; ::id who = ::NULL_ID; ${result("sizeof(list) * 100 + list.get(1) * 10 + n + (who == NULL_ID)")}`, 3233n],
        "a library function": [[], result("::QPI::div<uint64>(7, 2) * 10 + ::mod<uint64>(9, 2)"), 31n],
        "a library function with no type written": [[], `uint64 a = 7; uint64 b = 2; ${result("::QPI::div(a, b) * 10 + ::QPI::mod(a, b)")}`, 31n],
    },
    "a local, a parameter or a field of the name": {
        "a local hides the bare name alone": [[], `uint64 OverEdgeLimit = 8; ${result("::OverEdgeLimit * 10 + OverEdgeLimit")}`, 28n, [FILE_LIMIT]],
        "a local beside the contract's": [[OWN_LIMIT], `uint64 OverEdgeLimit = 8; ${result("::OverEdgeLimit * 10 + OverEdgeLimit")}`, 28n, [FILE_LIMIT]],
        "a parameter hides the bare name alone": [["static uint64 pick(uint64 OverEdgeLimit) { return ::OverEdgeLimit * 10 + OverEdgeLimit; }"], result("pick(8)"), 28n, [FILE_LIMIT]],
        "a field hides the bare name alone": [["struct Kit { uint64 OverEdgeLimit; uint64 read() const { return ::OverEdgeLimit * 10 + OverEdgeLimit; } };"], `Kit kit; kit.OverEdgeLimit = 8; ${result("kit.read()")}`, 28n, [FILE_LIMIT]],
        "a local in an inner block": [[OWN_LIMIT], `uint64 got = ::OverEdgeLimit; { uint64 OverEdgeLimit = 8; got = got * 100 + ::OverEdgeLimit * 10 + OverEdgeLimit; } ${result("got * 10 + OverEdgeLimit")}`, 2285n, [FILE_LIMIT]],
        "a local of an enum's name": [[], `uint64 OverEdgeTone = 8; ${result("static_cast<uint64>(::OverEdgeTone::MID) * 10 + OverEdgeTone")}`, 28n, [FILE_TONE]],
        "a local of a file struct's name declared after the read": [[], `::OverEdgeKit kit; kit.kept = 5; uint64 OverEdgeKit = 8; ${result("sizeof(OverEdgeKit) * 10 + kit.kept")}`, 85n, [FILE_KIT]],
        "a local declared after the read": [[], `uint64 got = ::OverEdgeLimit; uint64 OverEdgeLimit = 8; ${result("got * 10 + OverEdgeLimit")}`, 28n, [FILE_LIMIT]],
    },
    "read in the file's own code": {
        "read in a struct of the file": [[OWN_LIMIT], result("OverEdgeRead::read() * 10 + OverEdgeLimit"), 25n, [FILE_LIMIT, "struct OverEdgeRead { uint64 kept; static uint64 read() { return ::OverEdgeLimit; } };"]],
        "an enum read in a struct of the file": [[OWN_TONE], result("OverEdgeRead::read() * 10 + static_cast<uint64>(OverEdgeTone::MID)"), 125n, [FILE_TONE, "struct OverEdgeRead { uint64 kept; static uint64 read() { return static_cast<uint64>(::OverEdgeTone::MID) + sizeof(::OverEdgeTone) * 10; } };"]],
        "a struct's constant read in a struct of the file": [["struct OverEdgeKit { static constexpr uint64 LIMIT = 5; uint64 kept; };"], result("OverEdgeRead::read() * 10 + OverEdgeKit::LIMIT"), 25n, ["struct OverEdgeKit { static constexpr uint64 LIMIT = 2; uint64 kept; };", "struct OverEdgeRead { uint64 kept; static uint64 read() { return ::OverEdgeKit::LIMIT; } };"]],
        "a function with none in the contract called in a struct of the file": [[], result("OverEdgeRead::read() * 10"), 20n, [FILE_TWO, "struct OverEdgeRead { uint64 kept; static uint64 read() { return ::overEdgeTwo(); } };"]],
    },
    "where it stands in an expression": {
        "in a choice, a call, a bracket and a return": [[OWN_LIMIT, "static uint64 pass(uint64 a) { return a + 1; }"], `uint64 list[4]; list[::OverEdgeLimit] = 7; ${result("(true ? ::OverEdgeLimit : 0) * 1000 + pass(::OverEdgeLimit) * 100 + list[::OverEdgeLimit] * 10 + (::OverEdgeLimit)")}`, 2372n, [FILE_LIMIT]],
        "a negative, a not and a product": [[OWN_LIMIT], result("(-::OverEdgeLimit + 10) * 100 + (!::OverEdgeLimit) * 10 + 3 * ::OverEdgeLimit"), 806n, [FILE_LIMIT]],
        "after a comparison and a shift": [[OWN_LIMIT], `uint64 n = 9; ${result("(n > ::OverEdgeLimit) * 10 + (n >> ::OverEdgeLimit)")}`, 12n, [FILE_LIMIT]],
        "a fixed constant of a template inside a template": [[], result("OverEdgeWrap<OverEdgeWrap<uint8>>::SIZE * 10 + OverEdgeWrap<uint8>::SIZE"), 77n, ["template <typename T> struct OverEdgeWrap { static constexpr uint64 SIZE = 7; T kept; };"]],
        "an enum of a template inside a template": [[], result("(uint64)OverEdgeWrap<OverEdgeWrap<uint8>>::Mode::ON * 10 + 1"), 11n, ["template <typename T> struct OverEdgeWrap { enum class Mode : uint8 { OFF, ON }; T kept; };"]],
    },
    "the file's beside another kind of the contract's": {
        "the file's enum beside a struct of the contract": [["struct OverEdgeTone { uint64 a; uint64 b; };"], result("sizeof(::OverEdgeTone) * 1000 + sizeof(OverEdgeTone) * 10 + static_cast<uint64>(::OverEdgeTone::MID)"), 1162n, [FILE_TONE]],
        "the file's enum beside a typedef of the contract": [["typedef uint32 OverEdgeTone;"], result("sizeof(::OverEdgeTone) * 100 + sizeof(OverEdgeTone) * 10 + static_cast<uint64>(::OverEdgeTone::MID)"), 142n, [FILE_TONE]],
        "the file's constant beside a struct of the contract": [["struct OverEdgeLimit { uint64 a; uint64 b; };"], result("::OverEdgeLimit * 100 + sizeof(OverEdgeLimit)"), 216n, [FILE_LIMIT]],
        "the file's constant beside an enum of the contract": [["enum class OverEdgeLimit : uint16 { NONE = 0 };"], result("::OverEdgeLimit * 100 + sizeof(OverEdgeLimit)"), 202n, [FILE_LIMIT]],
        "the file's enum beside a function of the contract": [["static uint64 OverEdgeTone() { return 5; }"], result("static_cast<uint64>(::OverEdgeTone::MID) * 10 + OverEdgeTone()"), 25n, [FILE_TONE]],
        "the file's enum beside a constant of the contract": [["static constexpr uint64 OverEdgeTone = 5;"], result("static_cast<uint64>(::OverEdgeTone::MID) * 10 + OverEdgeTone"), 25n, [FILE_TONE]],
        "the file's enum beside a field of a struct": [["struct Kit { uint64 OverEdgeTone; uint64 read() const { return static_cast<uint64>(::OverEdgeTone::MID) * 100 + sizeof(::OverEdgeTone) * 10 + OverEdgeTone; } };"], `Kit kit; kit.OverEdgeTone = 5; ${result("kit.read()")}`, 215n, [FILE_TONE]],
        "the file's enum beside a template's parameter": [["template <typename OverEdgeTone> static uint64 wide(OverEdgeTone a) { return sizeof(::OverEdgeTone) * 10 + sizeof(OverEdgeTone); }"], result("wide(static_cast<uint32>(1))"), 14n, [FILE_TONE]],
    },
    "past a namespace's or a struct's": {
        "past a namespace's": [[], result("OverEdgeSpace::both()"), 27n, [FILE_LIMIT, "namespace OverEdgeSpace { static constexpr uint64 OverEdgeLimit = 7; static uint64 both() { return ::OverEdgeLimit * 10 + OverEdgeLimit; } }"]],
        "past a namespace's enum": [[], result("OverEdgeSpace::both()"), 271n, [FILE_TONE, "namespace OverEdgeSpace { enum class OverEdgeTone : uint16 { NONE = 0, MID = 7 }; static uint64 both() { return static_cast<uint64>(::OverEdgeTone::MID) * 100 + static_cast<uint64>(OverEdgeTone::MID) * 10 + sizeof(::OverEdgeTone); } }"]],
        "past a struct's": [["struct Kit { static constexpr uint64 OverEdgeLimit = 7; uint64 kept; uint64 read() const { return ::OverEdgeLimit * 10 + OverEdgeLimit; } };"], `Kit kit; kit.kept = 1; ${result("kit.read()")}`, 27n, [FILE_LIMIT]],
        "past a struct's and the contract's": [[OWN_LIMIT, "struct Kit { static constexpr uint64 OverEdgeLimit = 7; uint64 kept; uint64 read() const { return ::OverEdgeLimit * 10 + OverEdgeLimit; } };"], `Kit kit; kit.kept = 1; ${result("kit.read() * 10 + OverEdgeLimit")}`, 275n, [FILE_LIMIT]],
        "past a file struct's": [[], result("OverEdgeRead::read()"), 27n, [FILE_LIMIT, "struct OverEdgeRead { static constexpr uint64 OverEdgeLimit = 7; uint64 kept; static uint64 read() { return ::OverEdgeLimit * 10 + OverEdgeLimit; } };"]],
        "the contract's by its whole name": [[OWN_LIMIT], result("::OverEdge::OverEdgeLimit * 10 + ::OverEdgeLimit"), 52n, [FILE_LIMIT]],
    },
};

// the name stands where the IDL reads it, and the clang build takes its IDL from this compiler.
const REFUSED: Refusals = {
    "a struct: a field of it": [[OWN_KIT, "struct Use { ::OverEdgeKit kit; uint8 last; };", "struct Own { OverEdgeKit kit; uint8 last; };"], result("sizeof(Use) * 100 + sizeof(Own)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeKit' — give one of the two another name/, [FILE_KIT]],
    "a typedef: a field of it": [[OWN_COUNT, "struct Use { ::OverEdgeCount n; };", "struct Own { OverEdgeCount n; };"], result("sizeof(Use) * 10 + sizeof(Own)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeCount' — give one of the two another name/, [FILE_COUNT]],
    "the size of a struct with typedef fields of the file": [[OWN_COUNT], result("sizeof(OverEdgeRead)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeCount' — give one of the two another name/, [FILE_COUNT, "struct OverEdgeRead { ::OverEdgeCount a; ::OverEdgeCount b; };"]],
    "a class template named in a struct of the file": [["template <typename T> struct OverEdgeHold { T a; T b; T c; T d; };"], result("sizeof(OverEdgeRead) * 10 + sizeof(OverEdgeHold<uint8>)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeHold' — give one of the two another name/, ["template <typename T> struct OverEdgeHold { T a; };", "struct OverEdgeRead { ::OverEdgeHold<uint8> a; ::OverEdgeHold<uint8> b; };"]],
    "a struct named in a struct of the file": [[OWN_KIT], result("sizeof(OverEdgeRead) * 10 + sizeof(OverEdgeKit)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeKit' — give one of the two another name/, [FILE_KIT, "struct OverEdgeRead { ::OverEdgeKit kit; uint8 last; };"]],
};

const REFUSED_BY_BOTH: Refusals = {
    "asserted to be the contract's": [[OWN_LIMIT, "static_assert(::OverEdgeLimit == 5, \"file\");"], result("::OverEdgeLimit"), /static assertion failed: file/, [FILE_LIMIT]],
    "only the contract has it": [[OWN_LIMIT], result("::OverEdgeLimit"), /unsupported file-scope name hidden by a nearer one '::OverEdgeLimit'/],
    "only the contract has the function": [[OWN_TWO], result("::overEdgeTwo()"), /unsupported file-scope name hidden by a nearer one '::overEdgeTwo'/],
    "only the contract has the struct": [[OWN_KIT], result("sizeof(::OverEdgeKit)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeKit'/],
    "only the contract has the enum": [[OWN_TONE], result("static_cast<uint64>(::OverEdgeTone::MID)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeTone::MID'/],
    "only a struct has it": [["struct Kit { static constexpr uint64 LIMIT = 2; uint64 kept; };"], result("::LIMIT"), /unknown identifier 'LIMIT'/],
    "no one has it": [[], result("::OverEdgeNone"), /unknown identifier 'OverEdgeNone'/],
    "the file's written after the contract's use": [[OWN_LIMIT, "static constexpr uint64 TWICE = ::OverEdgeLimit * 2;"], result("OverEdgeLimit"), /unsupported file-scope name hidden by a nearer one '::OverEdgeLimit'/],
};

// a struct, a function, an alias, a template or a namespace has no spelling that tells the file's from the nearer one.
const CLANG_ONLY: Record<string, [members: string[], body: string, message: RegExp, expected: bigint, fileScope?: string[]]> = {
    "a struct's size": [[OWN_KIT], result("sizeof(::OverEdgeKit) * 100 + sizeof(OverEdgeKit)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeKit' — the TypeScript compiler does not implement this yet; build this contract with clang/, 1601n, [FILE_KIT]],
    "a struct's local": [[OWN_KIT], `::OverEdgeKit kit; kit.kept = 300; kit.more = 1; OverEdgeKit own; own.kept = 300; ${result("kit.kept * 1000 + own.kept")}`, /unsupported file-scope name hidden by a nearer one '::OverEdgeKit' — the TypeScript compiler does not implement this yet; build this contract with clang/, 300044n, [FILE_KIT]],
    "a struct: a parameter of it": [[OWN_KIT, "static uint64 wide(const ::OverEdgeKit& a) { return sizeof(a) * 1000 + a.kept; }"], `::OverEdgeKit kit; kit.kept = 300; kit.more = 1; ${result("wide(kit)")}`, /unsupported file-scope name hidden by a nearer one '::OverEdgeKit' — the TypeScript compiler does not implement this yet; build this contract with clang/, 16300n, [FILE_KIT]],
    "a struct: a template's argument": [[OWN_KIT], `Array<::OverEdgeKit, 2> kits; Array<OverEdgeKit, 2> own; ${result("sizeof(kits) * 100 + sizeof(own)")}`, /unsupported file-scope name hidden by a nearer one '::OverEdgeKit' — the TypeScript compiler does not implement this yet; build this contract with clang/, 3202n, [FILE_KIT]],
    "a method of each": [["struct OverEdgeKit { uint64 kept; uint64 read() const { return 5; } };"], `::OverEdgeKit kit; kit.kept = 1; OverEdgeKit own; own.kept = 1; ${result("kit.read() * 10 + own.read()")}`, /unsupported file-scope name hidden by a nearer one '::OverEdgeKit' — the TypeScript compiler does not implement this yet; build this contract with clang/, 25n, ["struct OverEdgeKit { uint64 kept; uint64 read() const { return 2; } };"]],
    "a static method of each": [["struct OverEdgeKit { uint64 kept; static uint64 two() { return 5; } };"], result("::OverEdgeKit::two() * 10 + OverEdgeKit::two()"), /unsupported file-scope name hidden by a nearer one '::OverEdgeKit::two' — the TypeScript compiler does not implement this yet; build this contract with clang/, 25n, ["struct OverEdgeKit { uint64 kept; static uint64 two() { return 2; } };"]],
    "a struct inside each": [["struct OverEdgeKit { struct Part { uint32 a; }; uint64 kept; };"], result("sizeof(::OverEdgeKit::Part) * 10 + sizeof(OverEdgeKit::Part)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeKit::Part' — the TypeScript compiler does not implement this yet; build this contract with clang/, 14n, ["struct OverEdgeKit { struct Part { uint8 a; }; uint64 kept; };"]],
    "a function": [[OWN_TWO], result("::overEdgeTwo() * 10 + overEdgeTwo()"), /unsupported file-scope name hidden by a nearer one '::overEdgeTwo' — the TypeScript compiler does not implement this yet; build this contract with clang/, 25n, [FILE_TWO]],
    "a function picked among the file's alone": [["static uint64 overEdgeOf(uint8 a) { return a + 5; }"], result("::overEdgeOf(static_cast<uint8>(1)) * 10 + overEdgeOf(static_cast<uint8>(1))"), /unsupported file-scope name hidden by a nearer one '::overEdgeOf' — the TypeScript compiler does not implement this yet; build this contract with clang/, 36n, ["static uint64 overEdgeOf(uint64 a) { return a + 2; }"]],
    "a function template": [["template <typename T> static uint64 overEdgeWide(T a) { return sizeof(T) + 10; }"], result("::overEdgeWide(static_cast<uint8>(1)) * 100 + overEdgeWide(static_cast<uint8>(1))"), /unsupported file-scope name hidden by a nearer one '::overEdgeWide' — the TypeScript compiler does not implement this yet; build this contract with clang/, 111n, ["template <typename T> static uint64 overEdgeWide(T a) { return sizeof(T); }"]],
    "a function template with its type written": [["template <typename T> static uint64 overEdgeWide(T a) { return sizeof(T) + 10; }"], result("::overEdgeWide<uint16>(1) * 100 + overEdgeWide<uint16>(1)"), /unsupported file-scope name hidden by a nearer one '::overEdgeWide' — the TypeScript compiler does not implement this yet; build this contract with clang/, 212n, ["template <typename T> static uint64 overEdgeWide(T a) { return sizeof(T); }"]],
    "called in a method of a struct": [[OWN_TWO, "struct Kit { uint64 kept; uint64 read() const { return ::overEdgeTwo(); } };"], `Kit kit; kit.kept = 1; ${result("kit.read()")}`, /unsupported file-scope name hidden by a nearer one '::overEdgeTwo' — the TypeScript compiler does not implement this yet; build this contract with clang/, 2n, [FILE_TWO]],
    "a function's result width": [["static uint32 overEdgeSmall() { return 5; }"], result("sizeof(::overEdgeSmall()) * 10 + sizeof(overEdgeSmall())"), /unsupported file-scope name hidden by a nearer one '::overEdgeSmall' — the TypeScript compiler does not implement this yet; build this contract with clang/, 14n, ["static uint8 overEdgeSmall() { return 2; }"]],
    "a class result": [["struct Pair { uint64 kept; uint64 next; };", "static Pair overEdgeMake() { Pair p; p.kept = 5; p.next = 0; return p; }"], result("::overEdgeMake().kept * 10 + overEdgeMake().kept"), /unsupported file-scope name hidden by a nearer one '::overEdgeMake' — the TypeScript compiler does not implement this yet; build this contract with clang/, 25n, ["struct OverEdgePair { uint64 kept; uint64 next; };", "static OverEdgePair overEdgeMake() { OverEdgePair p; p.kept = 2; p.next = 0; return p; }"]],
    "as a statement": [["static void overEdgeBump(uint64& a) { a += 50; }"], `uint64 n = 1; ::overEdgeBump(n); overEdgeBump(n); ${result("n")}`, /unsupported file-scope name hidden by a nearer one '::overEdgeBump' — the TypeScript compiler does not implement this yet; build this contract with clang/, 53n, ["static void overEdgeBump(uint64& a) { a += 2; }"]],
    "a typedef's width": [[OWN_COUNT], result("sizeof(::OverEdgeCount) * 10 + sizeof(OverEdgeCount)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeCount' — the TypeScript compiler does not implement this yet; build this contract with clang/, 14n, [FILE_COUNT]],
    "a typedef's local": [[OWN_COUNT], `::OverEdgeCount n = 300; OverEdgeCount own = 300; ${result("n * 1000 + own")}`, /unsupported file-scope name hidden by a nearer one '::OverEdgeCount' — the TypeScript compiler does not implement this yet; build this contract with clang/, 44300n, [FILE_COUNT]],
    "an alias written with using": [["using OverEdgeCount = uint32;"], result("sizeof(::OverEdgeCount) * 10 + sizeof(OverEdgeCount)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeCount' — the TypeScript compiler does not implement this yet; build this contract with clang/, 14n, ["using OverEdgeCount = uint8;"]],
    "a typedef: a cast to it": [[OWN_COUNT], result("static_cast<::OverEdgeCount>(300) * 1000 + static_cast<OverEdgeCount>(300)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeCount' — the TypeScript compiler does not implement this yet; build this contract with clang/, 44300n, [FILE_COUNT]],
    "an alias of a struct": [["struct Small { uint8 a; };", "using OverEdgeAlias = Small;"], result("sizeof(::OverEdgeAlias) * 100 + sizeof(OverEdgeAlias)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeAlias' — the TypeScript compiler does not implement this yet; build this contract with clang/, 1601n, ["struct OverEdgeBig { uint64 a; uint64 b; };", "using OverEdgeAlias = OverEdgeBig;"]],
    "a class template": [[OWN_HOLD], result("sizeof(::OverEdgeHold<uint8>) * 10 + sizeof(OverEdgeHold<uint8>)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeHold' — the TypeScript compiler does not implement this yet; build this contract with clang/, 12n, [FILE_HOLD]],
    "a class template's local": [[OWN_HOLD], `::OverEdgeHold<uint8> held; held.kept = 3; OverEdgeHold<uint8> own; own.kept = 4; own.more = 1; ${result("sizeof(held) * 1000 + sizeof(own) * 100 + held.kept * 10 + own.kept")}`, /unsupported file-scope name hidden by a nearer one '::OverEdgeHold' — the TypeScript compiler does not implement this yet; build this contract with clang/, 1234n, [FILE_HOLD]],
    "a namespace beside a struct of its name": [["struct OverEdgeSpace { static constexpr uint64 LIMIT = 5; uint64 kept; };"], result("::OverEdgeSpace::LIMIT * 10 + OverEdgeSpace::LIMIT"), /unsupported file-scope name hidden by a nearer one '::OverEdgeSpace::LIMIT' — the TypeScript compiler does not implement this yet; build this contract with clang/, 25n, [SPACE]],
    "a function of a namespace beside a struct of its name": [["struct OverEdgeSpace { uint64 kept; static uint64 two() { return 5; } };"], result("::OverEdgeSpace::two() * 10 + OverEdgeSpace::two()"), /unsupported file-scope name hidden by a nearer one '::OverEdgeSpace::two' — the TypeScript compiler does not implement this yet; build this contract with clang/, 25n, [SPACE]],
    "a type of a namespace beside a struct of its name": [["struct OverEdgeSpace { struct Kit { uint8 kept; }; uint64 kept; };"], result("sizeof(::OverEdgeSpace::Kit) * 10 + sizeof(OverEdgeSpace::Kit)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeSpace::Kit' — the TypeScript compiler does not implement this yet; build this contract with clang/, 81n, [SPACE]],
    "a function called in a struct of the file": [[OWN_TWO], result("OverEdgeRead::read() * 10 + overEdgeTwo()"), /unsupported file-scope name hidden by a nearer one '::overEdgeTwo' — the TypeScript compiler does not implement this yet; build this contract with clang/, 25n, [FILE_TWO, "struct OverEdgeRead { uint64 kept; static uint64 read() { return ::overEdgeTwo(); } };"]],
    "a static method of the file's struct called in a struct of the file": [["struct OverEdgeKit { uint64 kept; static uint64 two() { return 5; } };"], result("OverEdgeRead::read() * 10 + OverEdgeKit::two()"), /unsupported file-scope name hidden by a nearer one '::OverEdgeKit::two' — the TypeScript compiler does not implement this yet; build this contract with clang/, 25n, ["struct OverEdgeKit { uint64 kept; static uint64 two() { return 2; } };", "struct OverEdgeRead { uint64 kept; static uint64 read() { return ::OverEdgeKit::two(); } };"]],
    "a local of the file's struct in a struct of the file": [["struct OverEdgeKit { uint64 kept; uint64 more; uint64 get() const { return 5; } };"], result("OverEdgeRead::read()"), /unsupported file-scope name hidden by a nearer one '::OverEdgeKit' — the TypeScript compiler does not implement this yet; build this contract with clang/, 82n, ["struct OverEdgeKit { uint64 kept; uint64 get() const { return 2; } };", "struct OverEdgeRead { uint64 kept; static uint64 read() { ::OverEdgeKit kit; kit.kept = 1; return sizeof(kit) * 10 + kit.get(); } };"]],
    "a namespace's constant read in a struct of the file": [["struct OverEdgeSpace { static constexpr uint64 LIMIT = 5; uint64 kept; };"], result("OverEdgeRead::read() * 10 + OverEdgeSpace::LIMIT"), /unsupported file-scope name hidden by a nearer one '::OverEdgeSpace::LIMIT' — the TypeScript compiler does not implement this yet; build this contract with clang/, 25n, ["namespace OverEdgeSpace { static constexpr uint64 LIMIT = 2; }", "struct OverEdgeRead { uint64 kept; static uint64 read() { return ::OverEdgeSpace::LIMIT; } };"]],
    "the file's function called in a function of the file": [[OWN_TWO], result("overEdgeAsk() * 10 + overEdgeTwo()"), /unsupported file-scope name hidden by a nearer one '::overEdgeTwo' — the TypeScript compiler does not implement this yet; build this contract with clang/, 25n, [FILE_TWO, "static uint64 overEdgeAsk() { return ::overEdgeTwo(); }"]],
    "a local of a library constant's name": [[], `sint64 NULL_INDEX = 8; ${result("(::NULL_INDEX + 3) * 10 + NULL_INDEX")}`, /unsupported file-scope name hidden by a nearer one '::NULL_INDEX' — the TypeScript compiler does not implement this yet; build this contract with clang/, 28n],
    "a struct of one field built with braces": [["struct OverEdgeOne { uint8 kept; };"], result("sizeof(::OverEdgeOne{5}) * 100 + sizeof(OverEdgeOne{5})"), /unsupported file-scope name hidden by a nearer one '::OverEdgeOne' — the TypeScript compiler does not implement this yet; build this contract with clang/, 801n, ["struct OverEdgeOne { uint64 kept; };"]],
    "the result type of a function of the contract": [[OWN_KIT, "static ::OverEdgeKit pass() { return overEdgeMake(); }"], result("sizeof(pass()) * 10 + pass().kept"), /unsupported file-scope name hidden by a nearer one '::OverEdgeKit' — the TypeScript compiler does not implement this yet; build this contract with clang/, 165n, [FILE_KIT, "static OverEdgeKit overEdgeMake() { OverEdgeKit k; k.kept = 5; k.more = 1; return k; }"]],
    "a local of a file function's name": [[], `uint64 overEdgeTwo = 8; ${result("::overEdgeTwo() * 10 + overEdgeTwo")}`, /unsupported file-scope name hidden by a nearer one '::overEdgeTwo' — the TypeScript compiler does not implement this yet; build this contract with clang/, 28n, [FILE_TWO]],
    "a constant read in a method of the file's": [["struct OverEdgeKit { static constexpr uint64 LIMIT = 5; uint64 kept; };"], `::OverEdgeKit::Part part; part.a = 1; ${result("part.read() * 10 + OverEdgeKit::LIMIT")}`, /unsupported file-scope name hidden by a nearer one '::OverEdgeKit::Part' — the TypeScript compiler does not implement this yet; build this contract with clang/, 25n, ["struct OverEdgeKit { static constexpr uint64 LIMIT = 2; struct Part { uint8 a; uint64 read() const { return LIMIT; } }; uint64 kept; };"]],
    "past a namespace's struct": [[], result("OverEdgeSpace::both()"), /unsupported file-scope name hidden by a nearer one '::OverEdgeKit' — the TypeScript compiler does not implement this yet; build this contract with clang/, 161n, [FILE_KIT, "namespace OverEdgeSpace { struct OverEdgeKit { uint8 kept; }; static uint64 both() { return sizeof(::OverEdgeKit) * 10 + sizeof(OverEdgeKit); } }"]],
    "past a namespace's function": [[], result("OverEdgeSpace::both()"), /unsupported file-scope name hidden by a nearer one '::overEdgeTwo' — the TypeScript compiler does not implement this yet; build this contract with clang/, 27n, [FILE_TWO, "namespace OverEdgeSpace { static uint64 overEdgeTwo() { return 7; } static uint64 both() { return ::overEdgeTwo() * 10 + overEdgeTwo(); } }"]],
    "a struct of the contract by its whole name": [[OWN_KIT], result("sizeof(::OverEdge::OverEdgeKit) * 100 + sizeof(::OverEdgeKit)"), /unsupported file-scope name hidden by a nearer one '::OverEdgeKit' — the TypeScript compiler does not implement this yet; build this contract with clang/, 116n, [FILE_KIT]],
};

// a called contract reads its own file's name past its own contract's.
const CALLEE: Record<string, [callee: string[], calleeFile: string[], body: string, expected: bigint]> = {
    "a constant": [[OWN_LIMIT, "static uint64 read() { return ::OverEdgeLimit * 10 + OverEdgeLimit; }"], [FILE_LIMIT], result("Counter::read()"), 25n],
    "an enum": [[OWN_TONE, "static uint64 read() { return static_cast<uint64>(::OverEdgeTone::MID) * 100 + sizeof(::OverEdgeTone) * 10 + sizeof(OverEdgeTone); }"], [FILE_TONE], result("Counter::read()"), 212n],
};

const errorsOf = (built: { diagnostics: Array<{ severity: DiagnosticSeverity; message: string }> }) => built.diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.ERROR).map((diagnostic) => diagnostic.message).join("\n");

describe.skipIf(!HAS_CORE)("edge audit — names written after a leading `::`", () => {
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
                expect(errorsOf(await compile(contract(members, body, fileScope)))).toMatch(message);
            });
        }
    });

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

            // the clang build takes its IDL from this compiler, so a build that goes through shows the refusal stays in the wasm backend.
            toolchainTest(`${name}, as clang builds it`, wasiToolchain(), async () => {
                expect((await clangState(NAME, contract(members, body, fileScope), "edge")).resultWord).toBe(expected);
            });
        }
    });

    describe("what a called contract reads", () => {
        for (const [name, [calleeMembers, calleeFile, body, expected]] of Object.entries(CALLEE)) {
            test(name, async () => {
                const options = { qpiHeader: loadQpiHeader(CORE_PATH), arenaSizeBytes: PARITY_ARENA_BYTES };
                const called = { name: "Counter", source: contract(calleeMembers, result("0"), calleeFile), slot: PARITY_SLOT - 1 };
                const callee = await compileContractWithTypeScript({ ...options, source: called.source, contractName: called.name, slot: called.slot });
                expect(errorsOf(callee)).toBe("");

                const caller = await compileContractWithTypeScript({ ...options, callees: [callee.idl!], calleeSources: [called], source: contract([], body), contractName: NAME, slot: PARITY_SLOT });
                expect(errorsOf(caller)).toBe("");
                expect(runState(caller.wasm).resultWord).toBe(expected);
            });
        }

        // a called contract is built by clang here; its bodies are lowered into the caller all the same.
        test("a function the called contract hides is refused in the caller", async () => {
            const qpiHeader = loadQpiHeader(CORE_PATH);
            const called = { name: "Counter", source: contract([OWN_TWO, "static uint64 read() { return ::overEdgeTwo(); }"], result("0"), [FILE_TWO]), slot: PARITY_SLOT - 1 };
            const idl = analyzeContract({ source: called.source, contractName: called.name, slot: called.slot, qpiHeader }).idl!;
            const caller = await compileContractWithTypeScript({ qpiHeader, arenaSizeBytes: PARITY_ARENA_BYTES, callees: [idl], calleeSources: [called], source: contract([], result("Counter::read()")), contractName: NAME, slot: PARITY_SLOT });

            expect(errorsOf(caller)).toMatch(/Callee 'Counter': unsupported file-scope name hidden by a nearer one '::overEdgeTwo'/);
        });
    });
});
