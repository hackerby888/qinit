import { DiagnosticSeverity, QpiContextKind, SourceAnalysisOrigin } from "../../src/shared/enums";
import { describe, expect, test } from "bun:test";
import { analyzeContract, detectContractName, type SourceEdit } from "../../src/analyzer";
import { analyzeQpiPolicy } from "../../src/analyzer/source-policy";

function qpiDiagnostics(source: string) {
    return analyzeContract({ source }).diagnostics.filter((item) => item.origin === SourceAnalysisOrigin.QPI);
}

function rules(source: string): Set<string> {
    return new Set(qpiDiagnostics(source).map((item) => item.code));
}

function applyEdits(source: string, edits: SourceEdit[]): string {
    let output = source;
    for (const edit of [...edits].sort((left, right) => right.span.start - left.span.start)) {
        output = output.slice(0, edit.span.start) + edit.newText + output.slice(edit.span.end);
    }
    return output;
}

function procedure(body: string, macro = "PUBLIC_PROCEDURE(Do)"): string {
    return `
using namespace QPI;
struct Contract : public ContractBase {
  struct Do_input {};
  struct Do_output {};
  ${macro} {
    ${body}
  }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_PROCEDURE(Do, 1);
  }
};`;
}

test("reports the native QPI source restrictions", () => {
    const cases: Array<[string, string]> = [
        ['auto value = "text";', "qpi/no-string"],
        ["char value = 'x';", "qpi/no-char"],
        ["#define VALUE 1", "qpi/no-preprocessor"],
        ["uint64 value = left / right;", "qpi/no-division"],
        ["uint64 value = left % right;", "qpi/no-modulo"],
        ["uint64 values[4];", "qpi/no-brackets"],
        ["void call(Args... args);", "qpi/no-varargs"],
        ["uint64 __value;", "qpi/no-dunder"],
        ["float value;", "qpi/no-float"],
        ["union Value { uint64 item; };", "qpi/no-union"],
        ["auto value = const_cast<T>(input);", "qpi/no-const-cast"],
        ["QpiContext context;", "qpi/no-qpicontext"],
        ["typedef uint64 Value;", "qpi/no-global-typedef"],
        ["using Value = uint64;", "qpi/no-global-using"],
    ];

    for (const [source, code] of cases) {
        expect(rules(source)).toContain(code);
    }
});

// A literal inside a cheat argument is interned into the IDL, never lowered, so the string ban does not apply.
test("a string literal inside a CC_PRINT is not a QPI violation", () => {
    expect(rules('CC_PRINT("text", input.n);')).not.toContain("qpi/no-string");
    expect(rules('auto value = "text"; CC_PRINT("text");')).toContain("qpi/no-string");
});

test("ignores comments, static assertions, digit separators, and the qpi.h include", () => {
    const source = `
#include "qpi.h"
// uint64 value = left / right;
/* uint64 values[4]; */
STATIC_ASSERT(A == B, "A / B");
static_assert(sizeof(Value) <= 1024, "small");
uint64 amount = 1'000'000;
using namespace QPI;
`;
    expect(qpiDiagnostics(source)).toEqual([]);
});

test("finds stack locals with nested templates and reports unsafe declarations without fixes", () => {
    const source = procedure(`
HashMap<id, Array<uint64, 2>, 8> values;
uint64 first, second;
for (uint64 index = 0; index < 4; index = index + 1) {}
`);
    const locals = qpiDiagnostics(source).filter((item) => item.code === "qpi/stack-local");

    expect(locals.map((item) => item.message.match(/`(\w+)`/)?.[1])).toEqual(["values", "first", "second", "index"]);
    expect(locals.find((item) => item.message.includes("values"))?.fixes).toHaveLength(1);
    expect(locals.find((item) => item.message.includes("first"))?.fixes).toBeUndefined();
    expect(locals.find((item) => item.message.includes("index"))?.fixes).toBeUndefined();
});

test("moves an unambiguous local into the function locals struct", () => {
    const source = procedure(`
uint64 amount = input.amount;
state.mut().total = amount;
`);
    const finding = qpiDiagnostics(source).find((item) => item.code === "qpi/stack-local");
    expect(finding?.fixes).toHaveLength(1);

    const output = applyEdits(source, finding!.fixes![0].edits);
    expect(output).toContain("struct Do_locals { uint64 amount; };");
    expect(output).toContain("PUBLIC_PROCEDURE_WITH_LOCALS(Do)");
    expect(output).toContain("locals.amount = input.amount;");
    expect(output).toContain("state.mut().total = locals.amount;");
    expect(qpiDiagnostics(output).filter((item) => item.code === "qpi/stack-local" || item.code === "qpi/needs-with-locals")).toEqual([]);
});

test("recognizes shareholder system procedures when checking locals forms", () => {
    for (const name of ["SET_SHAREHOLDER_PROPOSAL", "SET_SHAREHOLDER_VOTES"]) {
        const diagnostics = analyzeQpiPolicy(`
struct ${name}_locals { uint64 value; };
${name}() { locals.value = 1; }
`);

        expect(diagnostics.map((item) => item.code)).toContain("qpi/needs-with-locals");
    }
});

test("returns neutral array and safe-math source edits", () => {
    const source = `
struct Contract : public ContractBase {
  struct StateData {
    uint64 values[4];
  };
  PUBLIC_FUNCTION(Read) { output.value = input.left / input.right; }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_FUNCTION(Read, 1);
  }
};`;
    const diagnostics = qpiDiagnostics(source);
    const array = diagnostics.find((item) => item.code === "qpi/no-brackets");
    const division = diagnostics.find((item) => item.code === "qpi/no-division");

    expect(array?.fixes?.[0].title).toBe("Convert to Array<T, N>");
    expect(division?.fixes?.[0].title).toBe("Convert to QPI::div(a, b)");
    expect(applyEdits(source, division!.fixes![0].edits)).toContain("QPI::div(input.left, input.right)");
});

// An editor on Windows hands the analyzer CRLF text, and the `\r` ending a line used to keep the rewrite from matching.
test("offers the array rewrite on a CRLF line and keeps the line endings", () => {
    const lines = ["struct Contract : public ContractBase {", "  struct StateData {", "    uint64 values[4]; // slots", "  };", "};", ""];
    const source = lines.join("\r\n");
    const array = qpiDiagnostics(source).find((item) => item.code === "qpi/no-brackets");

    expect(array?.fixes?.[0].title).toBe("Convert to Array<T, N>");
    expect(applyEdits(source, array!.fixes![0].edits)).toBe(source.replace("uint64 values[4];", "Array<uint64, 4> values;"));
});

test("reports registration and public interface mistakes", () => {
    const source = `
struct Contract : public ContractBase {
  struct Read_input {};
  struct Read_output { Collection<id, 8> values; };
  struct Other_input {};
  struct Other_output {};
  PUBLIC_FUNCTION(Read) {}
  PUBLIC_FUNCTION(Other) {}
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_FUNCTION(Read, 1);
    REGISTER_USER_FUNCTION(Other, 1);
  }
};`;
    const codes = rules(source);
    expect(codes).toContain("qpi/dup-fn-index");
    expect(codes).toContain("qpi/public-complex-type");
});

test("reports forbidden public interface aliases", () => {
    const source = `
using namespace QPI;
struct Contract : public ContractBase {
  typedef NoData Read_input;
  typedef HashMap<uint64, uint64, 4> Read_output;
  PUBLIC_FUNCTION(Read) {}
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_FUNCTION(Read, 1);
  }
};`;

    const diagnostics = analyzeContract({ source }).diagnostics;
    expect(diagnostics.some((item) => item.message.includes("HashMap is forbidden") && item.message.includes("Read_output"))).toBe(true);
});

test("rejects direct and nested LinkedList inputs and outputs", () => {
    const source = `
using namespace QPI;
struct Contract : public ContractBase {
  struct Wrapped { LinkedList<uint16, 8> values; };
  typedef LinkedList<uint64, 8> Read_input;
  typedef Array<Wrapped, 2> Read_output;
  typedef Wrapped Write_input;
  using Write_output = LinkedList<uint16, 8>;
  PUBLIC_FUNCTION(Read) {}
  PUBLIC_PROCEDURE(Write) {}
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_FUNCTION(Read, 1);
    REGISTER_USER_PROCEDURE(Write, 2);
  }
};`;

    const messages = analyzeContract({ source })
        .diagnostics.map((item) => item.message)
        .filter((message) => message.includes("LinkedList"));

    for (const interfaceName of ["Read_input", "Read_output", "Write_input", "Write_output"]) {
        expect(messages.some((message) => message.includes("LinkedList") && message.includes(interfaceName))).toBe(true);
    }
});

test("reports a callee's type inside a public input/output, but not in locals or state", () => {
    const callee = `
using namespace QPI;
struct FzS0 { uint64 a; uint16 b; };
struct Fz : public ContractBase {
  struct StateData { uint64 n; };
  struct Get_input {}; struct Get_output { FzS0 v; };
  PUBLIC_FUNCTION(Get) { output.v.a = state.get().n; }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_FUNCTION(Get, 1); }
  INITIALIZE() {}
};`;
    const source = `
using namespace QPI;
struct FzB : public ContractBase {
  struct StateData { FzS0 mirror; };
  struct Peek_input { FzS0 v; }; struct Peek_output { Fz::Get_output g; uint64 tail; };
  struct Peek_locals { Fz::Get_input in; Fz::Get_output out; };
  PUBLIC_FUNCTION_WITH_LOCALS(Peek) { CALL_OTHER_CONTRACT_FUNCTION(Fz, Get, locals.in, locals.out); output.tail = 1; }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_FUNCTION(Peek, 1); }
  INITIALIZE() {}
};`;
    const spelled = (diagnostics: { code: string; message: string }[]) =>
        diagnostics.filter((item) => item.code === "qpi/public-callee-type").map((item) => item.message.match(/^`([^`]+)`/)?.[1]);

    const withCallee = analyzeContract({ source, contractName: "FzB", slot: 30, calleeSources: [{ name: "Fz", source: callee, slot: 29 }] }).diagnostics;
    expect(spelled(withCallee)).toEqual(["FzS0", "Fz::Get_output"]);
    expect(withCallee.find((item) => item.code === "qpi/public-callee-type")?.message).toContain("declared by contract Fz");

    // Without the callee's source the scoped form is still known through the call it makes.
    expect(spelled(analyzeContract({ source, contractName: "FzB", slot: 30 }).diagnostics)).toEqual(["Fz::Get_output"]);
});

test("reports a log inside a function, not one inside a procedure", () => {
    const source = `
using namespace QPI;
struct Contract : public ContractBase {
  struct StateData { uint64 n; };
  struct Note { uint32 _contractIndex; uint32 _type; uint64 value; sint8 _terminator; };
  struct Read_input {}; struct Read_output { uint64 v; };
  struct Read_locals { Note note; };
  PUBLIC_FUNCTION_WITH_LOCALS(Read) { LOG_INFO(locals.note); output.v = 1; }
  struct Do_input {}; struct Do_output {};
  struct Do_locals { Note note; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Do) { LOG_WARNING(locals.note); state.mut().n += 1; }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_FUNCTION(Read, 1); REGISTER_USER_PROCEDURE(Do, 1); }
};`;
    const found = qpiDiagnostics(source).filter((item) => item.code === "qpi/log-in-function");

    expect(found).toHaveLength(1);
    expect(found[0].message).toContain("`LOG_INFO` inside function `Read`");
});

test("reports long, unsigned long and size_t, but not long long", () => {
    const source = `
using namespace QPI;
struct Contract : public ContractBase {
  struct StateData { long a; unsigned long b; size_t c; long long d; unsigned long long e; long int f; };
  INITIALIZE() {}
};`;
    const spellings = qpiDiagnostics(source)
        .filter((item) => item.code === "qpi/lp64-width-type")
        .map((item) => item.message.match(/^`([^`]+)`/)?.[1]);

    expect(spellings).toEqual(["long", "unsigned long", "size_t", "long int"]);
});

test("allows direct and nested BitArray public types", () => {
    const source = `
using namespace QPI;
struct Contract : public ContractBase {
  typedef BitArray<128> Read_input;
  typedef Array<BitArray<64>, 2> Read_output;
  PUBLIC_FUNCTION(Read) {}
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_FUNCTION(Read, 1);
  }
};`;

    expect(analyzeContract({ source }).diagnostics.some((item) => item.code === "qpi/public-complex-type")).toBe(false);
});

test("includes compiler semantic diagnostics without changing the QPI policy", () => {
    const source = procedure("const uint64 value = 1; value = 2;");
    const diagnostics = analyzeContract({ source }).diagnostics;

    expect(
        diagnostics.some(
            (item) => item.origin === SourceAnalysisOrigin.COMPILER && item.code === "compiler/semantic" && item.message.includes("cannot assign to const"),
        ),
    ).toBe(true);
    expect(diagnostics.some((item) => item.code === "qpi/stack-local")).toBe(true);
});

test("keeps diagnostics in bounds for incomplete source", () => {
    const source = "struct Contract : public ContractBase { PUBLIC_PROCEDURE(";
    const result = analyzeContract({ source });

    for (const item of result.diagnostics) {
        expect(item.span.start).toBeGreaterThanOrEqual(0);
        expect(item.span.end).toBeGreaterThanOrEqual(item.span.start);
        expect(item.span.end).toBeLessThanOrEqual(source.length);
    }
});

test("detects standalone contract names without comments or strings", () => {
    expect(detectContractName("struct Counter : public ContractBase {}")).toBe("Counter");
    expect(detectContractName("// struct Fake : ContractBase {}\nstruct Plain {};")).toBeUndefined();
    expect(detectContractName('const char* text = "struct Fake : ContractBase";')).toBeUndefined();
});

test("reports active inter-contract calls in source order", () => {
    const source = `
struct Caller : public ContractBase {
  struct StateData {};
  PUBLIC_PROCEDURE(run) {
    // CALL_OTHER_CONTRACT_FUNCTION(Commented, Get, input, output);
    const char* text = "INVOKE_OTHER_CONTRACT_PROCEDURE(String, Set, i, o, 0)";
#if 0
    CALL_OTHER_CONTRACT_FUNCTION(Disabled, Get, input, output);
#endif
    CALL_OTHER_CONTRACT_FUNCTION(Target, Get, input, output);
    INVOKE_OTHER_CONTRACT_PROCEDURE_E(Target, Set, input, output, 0, error);
  }
};
`;

    const result = analyzeContract({ source, contractName: "Caller", slot: 1 });

    expect(
        result.calls.map(({ kind, callee, entry }) => ({
            kind,
            callee,
            entry,
        })),
    ).toEqual([
        {
            kind: QpiContextKind.FUNCTION,
            callee: "Target",
            entry: "Get",
        },
        {
            kind: QpiContextKind.PROCEDURE,
            callee: "Target",
            entry: "Set",
        },
    ]);
    expect(result.calls.map((call) => source.slice(call.span.start, call.span.end))).toEqual([
        "CALL_OTHER_CONTRACT_FUNCTION(Target, Get, input, output)",
        "INVOKE_OTHER_CONTRACT_PROCEDURE_E(Target, Set, input, output, 0, error)",
    ]);
});

describe("LOG_* payload validation", () => {
    const LOGGING_SOURCE = `using namespace QPI;
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct LogMessage { uint32 _contractIndex; uint32 _type; uint64 value; sint8 _terminator; };
  struct StateData { uint32 calls; };
  struct Emit_input { uint64 value; }; struct Emit_output {};
  struct Emit_locals { LogMessage message; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Emit) {
    LOG_INFO(locals.message);
    state.mut().calls += 1;
  }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Emit, 1); }
};`;

    // The LOG_INFO call sits on line 9 of the raw source, so asserting it proves the span was remapped back from preprocessed coordinates.
    const LOG_CALL_LINE = 9;

    function compilerDiagnostics(source: string) {
        return analyzeContract({ source }).diagnostics.filter((item) => item.origin === SourceAnalysisOrigin.COMPILER);
    }

    test("a well-formed payload produces no compiler diagnostics", () => {
        expect(compilerDiagnostics(LOGGING_SOURCE)).toEqual([]);
    });

    test("a payload struct without _terminator is reported at the call", () => {
        const source = LOGGING_SOURCE.replace("sint8 _terminator;", "sint8 end;");
        const findings = compilerDiagnostics(source);

        expect(findings.map((item) => item.message)).toEqual(["LOG_INFO payload struct must contain _terminator"]);
        expect(findings[0].severity).toBe(DiagnosticSeverity.ERROR);
        expect(findings[0].span.line).toBe(LOG_CALL_LINE);
    });

    test("a _terminator below the minimum offset is reported", () => {
        const source = LOGGING_SOURCE.replace("uint32 _contractIndex; uint32 _type; uint64 value; sint8 _terminator;", "uint32 value; sint8 _terminator;");
        const findings = compilerDiagnostics(source);

        expect(findings.map((item) => item.message)).toEqual(["LOG_INFO payload _terminator offset must be at least 8 bytes"]);
        expect(findings[0].span.line).toBe(LOG_CALL_LINE);
    });

    test("a field declared after _terminator is reported at the call", () => {
        const source = LOGGING_SOURCE.replace("sint8 _terminator;", "sint8 _terminator; uint64 checksum;");
        const findings = compilerDiagnostics(source);

        expect(findings.map((item) => item.message)).toEqual(["LOG_INFO payload _terminator must be the last field; a field after it is never logged"]);
        expect(findings[0].severity).toBe(DiagnosticSeverity.ERROR);
        expect(findings[0].span.line).toBe(LOG_CALL_LINE);
    });

    // A payload reached through a nested field is the shape core's own contracts use; the backend refuses it
    // either way, so the editor staying quiet meant a log silently losing every field after the terminator.
    test("a defect is reported through a nested payload, at any depth", () => {
        const nested = `using namespace QPI;
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct LogMessage { uint32 _contractIndex; uint32 _type; uint64 value; sint8 _terminator; uint64 checksum; };
  struct Inner { LogMessage emitMessage; };
  struct Scratch { Inner inner; };
  struct StateData { uint32 calls; Scratch scratch; };
  struct Emit_input { uint64 value; }; struct Emit_output {};
  struct Emit_locals { Inner inner; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Emit) {
    PAYLOAD_CALL
    state.mut().calls += 1;
  }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Emit, 1); }
};`;
        const after = "LOG_INFO payload _terminator must be the last field; a field after it is never logged";

        for (const call of ["LOG_INFO(locals.inner.emitMessage);", "LOG_INFO(state.mut().scratch.inner.emitMessage);"]) {
            const findings = compilerDiagnostics(nested.replace("PAYLOAD_CALL", call));
            expect(findings.map((item) => item.message)).toEqual([after]);
        }
    });

    // The same depths with a well-formed payload must stay silent, or the walk has invented a defect.
    test("a well-formed nested payload is not reported at any depth", () => {
        const clean = `using namespace QPI;
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct LogMessage { uint32 _contractIndex; uint32 _type; uint64 value; sint8 _terminator; };
  struct Inner { LogMessage emitMessage; };
  struct Scratch { Inner inner; };
  struct StateData { uint32 calls; Scratch scratch; };
  struct Emit_input { uint64 value; }; struct Emit_output {};
  struct Emit_locals { Inner inner; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Emit) {
    PAYLOAD_CALL
    state.mut().calls += 1;
  }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Emit, 1); }
};`;

        for (const call of ["LOG_INFO(locals.inner.emitMessage);", "LOG_INFO(state.mut().scratch.inner.emitMessage);"]) {
            expect(compilerDiagnostics(clean.replace("PAYLOAD_CALL", call))).toEqual([]);
        }
    });

    // Class scope is searched first, so a member function hides a file-scope constant of the same name.
    // Lowering catches the read and the editor stops before that, so the plain assignment shape is checked early.
    test("an assignment from a name a member function hides is reported", () => {
        const hidden = `using namespace QPI;
enum Kind { Helper = 3, Other = 4 };
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct StateData { uint64 kind; };
  struct Helper_input { uint64 value; }; struct Helper_output { uint64 doubled; };
  PRIVATE_FUNCTION(Helper) { output.doubled = input.value * 2; }
  struct Assign_input { uint64 seed; }; struct Assign_output {};
  PUBLIC_PROCEDURE(Assign) { state.mut().kind = Helper; }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Assign, 1); }
};`;
        const findings = compilerDiagnostics(hidden);

        expect(findings.map((item) => item.message)).toEqual([
            "'Helper' names a member function of this contract, which hides the file-scope declaration of the same name — a function is not a value",
        ]);
        expect(findings[0].severity).toBe(DiagnosticSeverity.ERROR);
    });

    const MIGRATION_SOURCE = `using namespace QPI;
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct OldStateData { OLD_FIELDS };
  struct StateData { NEW_FIELDS };
  struct Go_input {}; struct Go_output {};
  MIGRATE() { state.mut().epoch = oldState.epoch; }
  PUBLIC_PROCEDURE(Go) { state.mut().epoch = 1; }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Go, 1); }
};`;

    function migrationFindings(oldFields: string, newFields: string) {
        const source = MIGRATION_SOURCE.replace("OLD_FIELDS", oldFields).replace("NEW_FIELDS", newFields);
        return compilerDiagnostics(source).filter((item) => item.message.includes("migration narrows"));
    }

    test("a migration that cannot carry a persisted value over is warned about, not refused", () => {
        const truncating = migrationFindings("uint64 balance; uint32 epoch;", "uint32 balance; uint32 epoch;");
        expect(truncating.map((item) => item.message)).toEqual([
            "migration narrows persisted field 'balance': uint64 to uint32 truncates. Every stored value outside the new range is rewritten once, irreversibly",
        ]);
        // A warning, deliberately: narrowing after proving the range is a legitimate thing to do.
        expect(truncating[0].severity).toBe(DiagnosticSeverity.WARNING);

        expect(migrationFindings("sint64 balance; uint32 epoch;", "uint64 balance; uint32 epoch;")).toHaveLength(1);
        expect(migrationFindings("uint64 balance; uint32 epoch;", "sint64 balance; uint32 epoch;")).toHaveLength(1);
    });

    test("a migration that keeps every persisted value is not warned about", () => {
        // Widening, no change, a field only the new state has, and a field only the old state had.
        expect(migrationFindings("uint32 balance; uint32 epoch;", "uint64 balance; uint32 epoch;")).toEqual([]);
        expect(migrationFindings("uint64 balance; uint32 epoch;", "uint64 balance; uint32 epoch;")).toEqual([]);
        expect(migrationFindings("uint32 epoch;", "uint64 balance; uint32 epoch;")).toEqual([]);
        expect(migrationFindings("uint64 balance; uint32 epoch;", "uint32 epoch;")).toEqual([]);
    });

    test("a narrowing nested inside a state struct is found, and a contract without a migration is silent", () => {
        const nested = migrationFindings("struct Inner { uint64 amount; } inner; uint32 epoch;", "struct Inner { uint32 amount; } inner; uint32 epoch;");
        expect(nested.map((item) => item.message)).toEqual([
            "migration narrows persisted field 'inner.amount': uint64 to uint32 truncates. Every stored value outside the new range is rewritten once, irreversibly",
        ]);

        const withoutMigration = `using namespace QPI;
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct OldStateData { uint64 balance; };
  struct StateData { uint32 balance; };
  struct Go_input {}; struct Go_output {};
  PUBLIC_PROCEDURE(Go) { state.mut().balance = 1; }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Go, 1); }
};`;
        expect(compilerDiagnostics(withoutMigration).filter((item) => item.message.includes("migration narrows"))).toEqual([]);
    });

    const HASH_KEY_SOURCE = `using namespace QPI;
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct Pair { uint64 left; uint64 right; PAIR_EQUALS };
  struct StateData { CONTAINER };
  struct Put_input { uint64 left; uint64 amount; }; struct Put_output { bit stored; };
  struct Put_locals { Pair key; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Put) { locals.key.left = input.left; CALL_UNDER_TEST }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Put, 1); }
};`;

    function hashKeyDiagnostics(container: string, callUnderTest: string, pairEquals = "") {
        const source = HASH_KEY_SOURCE.replace("CONTAINER", container).replace("CALL_UNDER_TEST", callUnderTest).replace("PAIR_EQUALS", pairEquals);
        return compilerDiagnostics(source).map((item) => item.message);
    }

    test("a container body that rejects the contract's types is reported at the call", () => {
        expect(hashKeyDiagnostics("HashMap<Pair, uint64, 8> byPair;", "state.mut().byPair.set(locals.key, input.amount);")).toEqual([
            "HashMap::set rejects this contract's types: no viable operator== for 'Pair'",
        ]);
        expect(hashKeyDiagnostics("HashSet<Pair, 8> seen;", "state.mut().seen.add(locals.key);")).toEqual([
            "HashSet::add rejects this contract's types: no viable operator== for 'Pair'",
        ]);
    });

    // Three shapes both compilers accept: the operator declared, a scalar key, and a method that never compares.
    test("a container body that compiles for the contract's types is not reported", () => {
        const withEquals = "bit operator==(const Pair& other) const { return left == other.left && right == other.right; }";
        expect(hashKeyDiagnostics("HashMap<Pair, uint64, 8> byPair;", "state.mut().byPair.set(locals.key, input.amount);", withEquals)).toEqual([]);
        expect(hashKeyDiagnostics("HashMap<uint64, uint64, 8> byPair;", "state.mut().byPair.set(input.left, input.amount);")).toEqual([]);
        expect(hashKeyDiagnostics("HashMap<id, uint64, 8> byId;", "state.mut().byId.set(qpi.invocator(), input.amount);")).toEqual([]);
        expect(hashKeyDiagnostics("HashMap<Pair, uint64, 8> byPair;", "output.stored = state.get().byPair.population() > 0;")).toEqual([]);
    });

    // The same contract without the collision must stay silent, or the check is reading the wrong thing.
    test("an assignment from an enum constant nothing hides is not reported", () => {
        const clean = `using namespace QPI;
enum Kind { Marker = 3, Other = 4 };
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct StateData { uint64 kind; };
  struct Helper_input { uint64 value; }; struct Helper_output { uint64 doubled; };
  PRIVATE_FUNCTION(Helper) { output.doubled = input.value * 2; }
  struct Assign_input { uint64 seed; }; struct Assign_output {};
  PUBLIC_PROCEDURE(Assign) { state.mut().kind = Marker; }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Assign, 1); }
};`;

        expect(compilerDiagnostics(clean)).toEqual([]);
    });

    test("a scalar payload is reported as a non-struct", () => {
        const source = LOGGING_SOURCE.replace("LOG_INFO(locals.message);", "LOG_INFO(input.value);");

        expect(compilerDiagnostics(source).map((item) => item.message)).toEqual(["LOG_INFO payload must be a struct"]);
    });

    test("an unresolvable payload stays silent rather than guessing", () => {
        const source = "struct X : public ContractBase { PUBLIC_PROCEDURE(Do) { LOG_INFO(locals.msg); } };";

        expect(compilerDiagnostics(source)).toEqual([]);
    });

    // The host overwrites the first four bytes with the contract index, so a wider field loses them — a fidelity finding the driver promotes to an error.
    test("a payload whose leading field spans the reserved word is reported", () => {
        const source = LOGGING_SOURCE.replace("uint32 _contractIndex; uint32 _type;", "uint64 counter;");
        const findings = compilerDiagnostics(source);

        expect(findings.map((item) => item.message)).toEqual(["LOG_INFO payload must open with a 4-byte word reserved for the contract index"]);
        expect(findings[0].severity).toBe(DiagnosticSeverity.WARNING);
        expect(findings[0].code).toBe("compiler/fidelity");
        expect(findings[0].span.line).toBe(LOG_CALL_LINE);
    });

    test("the reserved word may be named anything four bytes wide", () => {
        const source = LOGGING_SOURCE.replace("uint32 _contractIndex;", "uint32 contractId;");

        expect(compilerDiagnostics(source)).toEqual([]);
    });
});

// a log carries no struct name: two structs of one logged size must differ in severity or in a constant _type, or a reader decodes neither
describe("same-size log structs", () => {
    const PAIR_SOURCE = `using namespace QPI;
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct OrderLog { uint32 _contractIndex; uint32 _type; uint64 orderId; uint64 amount; sint8 _terminator; };
  struct TokensLog { uint32 _contractIndex; uint32 _type; uint64 locked; uint64 received; sint8 _terminator; };
  struct StateData { uint32 calls; };
  struct Emit_input {}; struct Emit_output {};
  struct Emit_locals { OrderLog order; TokensLog tokens; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Emit) {
    locals.order._type = 1;
    locals.tokens._type = 2;
    LOG_INFO(locals.order);
    LOG_INFO(locals.tokens);
  }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Emit, 1); }
};`;
    const ORDER_LOG_LINE = 4;

    function ambiguities(source: string) {
        return analyzeContract({ source }).diagnostics.filter((item) => item.message.includes("cannot be told apart from the bytes"));
    }

    function reasonOf(source: string): string | undefined {
        const found = ambiguities(source);
        expect(found.length).toBeLessThan(2);
        return found[0]?.message.split(": ")[1]?.split(";")[0];
    }

    test("distinct constant tags tell the pair apart", () => {
        expect(ambiguities(PAIR_SOURCE)).toEqual([]);
    });

    test("no tag on either side is reported once, as a warning at the first struct", () => {
        const source = PAIR_SOURCE.replace("locals.order._type = 1;\n    locals.tokens._type = 2;", "").replace("uint32 _type; uint64 orderId", "uint32 _errorCode; uint64 orderId").replace("uint32 _type; uint64 locked", "uint32 _kind; uint64 locked");
        const found = ambiguities(source);

        expect(found).toHaveLength(1);
        expect(found[0].message).toBe("log structs OrderLog and TokensLog both log 24 bytes at INFO and cannot be told apart from the bytes: neither has a _type field; give each a distinct constant _type");
        expect(found[0].severity).toBe(DiagnosticSeverity.WARNING);
        expect(found[0].code).toBe("compiler/semantic");
        expect(found[0].span.line).toBe(ORDER_LOG_LINE);
    });

    test("a tag on one side only names the side without it", () => {
        expect(reasonOf(PAIR_SOURCE.replace("uint32 _type; uint64 locked", "uint32 _kind; uint64 locked"))).toBe("TokensLog has no _type field");
    });

    test("different severities tell an untagged pair apart", () => {
        const source = PAIR_SOURCE.replace("locals.order._type = 1;\n    locals.tokens._type = 2;", "").replace("LOG_INFO(locals.tokens)", "LOG_ERROR(locals.tokens)");
        expect(ambiguities(source)).toEqual([]);
    });

    test("a shared constant is reported with its value", () => {
        expect(reasonOf(PAIR_SOURCE.replace("locals.tokens._type = 2;", "locals.tokens._type = 1;"))).toBe("both write _type = 1");
    });

    test("a side never given a constant is reported", () => {
        expect(reasonOf(PAIR_SOURCE.replace("locals.tokens._type = 2;", ""))).toBe("no constant is written into TokensLog._type");
        expect(reasonOf(PAIR_SOURCE.replace("locals.tokens._type = 2;", "locals.tokens._type = state.get().calls;"))).toBe("no constant is written into TokensLog._type");
    });

    test("a tag write the build cannot trace is reported at that write", () => {
        const found = ambiguities(PAIR_SOURCE.replace("locals.tokens._type = 2;", "locals.tokens._type = 2; TokensLog other; other._type = 3;"));

        expect(found).toHaveLength(1);
        expect(found[0].message).toContain("the _type write on this line could not be traced");
        expect(found[0].span.line).toBe(11);
    });

    test("tags at different offsets are reported", () => {
        expect(reasonOf(PAIR_SOURCE.replace("uint32 _type; uint64 locked; uint64 received;", "uint32 pad; uint32 _type; uint32 x; uint64 received;"))).toBe("_type sits at different offsets");
    });

    test("different logged sizes never collide", () => {
        const source = PAIR_SOURCE.replace("locals.order._type = 1;\n    locals.tokens._type = 2;", "").replace("uint64 orderId; uint64 amount;", "uint64 orderId;");
        expect(ambiguities(source)).toEqual([]);
    });
});

describe("LOG_* call context", () => {
    const UNREACHABLE = "LOG_INFO is not available in a function; " + "logs are paired with a transaction";

    // Each case swaps one entry body into the same contract so only the log's context differs.
    function contractLogging(entries: string): string {
        return `using namespace QPI;
struct CONTRACT_STATE2_TYPE {};
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct LogMsg { uint32 _contractIndex; uint32 _type; uint64 value; sint8 _terminator; };
  struct StateData { uint32 calls; };
  struct Peek_input {}; struct Peek_output { uint64 n; };
  struct Peek_locals { LogMsg message; };
  struct Emit_input {}; struct Emit_output {};
  struct Emit_locals { LogMsg message; };
  struct helper_input {}; struct helper_output {};
  struct helper_locals { LogMsg message; };
  struct OldStateData { uint64 previous; };
  struct MIGRATE_locals { LogMsg message; };
  struct END_TICK_locals { LogMsg message; };
  ${entries}
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_FUNCTION(Peek, 1);
    REGISTER_USER_PROCEDURE(Emit, 1);
  }
};`;
    }

    const QUIET_ENTRIES = `PUBLIC_FUNCTION_WITH_LOCALS(Peek) { output.n = 1; }
  PUBLIC_PROCEDURE_WITH_LOCALS(Emit) {}`;

    function compilerMessages(entries: string): string[] {
        return analyzeContract({ source: contractLogging(entries) })
            .diagnostics.filter((item) => item.origin === SourceAnalysisOrigin.COMPILER)
            .map((item) => item.message);
    }

    test("a log in a public function is rejected", () => {
        expect(
            compilerMessages(
                `PUBLIC_FUNCTION_WITH_LOCALS(Peek) { LOG_INFO(locals.message); output.n = 1; }
  PUBLIC_PROCEDURE_WITH_LOCALS(Emit) {}`,
            ),
        ).toEqual([UNREACHABLE]);
    });

    test("a log in a private function is rejected", () => {
        expect(
            compilerMessages(
                `${QUIET_ENTRIES}
  PRIVATE_FUNCTION_WITH_LOCALS(helper) { LOG_INFO(locals.message); }`,
            ),
        ).toEqual([UNREACHABLE]);
    });

    test("a log in a procedure is allowed", () => {
        expect(
            compilerMessages(
                `PUBLIC_FUNCTION_WITH_LOCALS(Peek) { output.n = 1; }
  PUBLIC_PROCEDURE_WITH_LOCALS(Emit) { LOG_INFO(locals.message); }`,
            ),
        ).toEqual([]);
    });

    // Lifecycle hooks run inside tick processing, so their logs are recorded despite MIGRATE sharing the function context type.
    test("logs in lifecycle hooks are allowed", () => {
        expect(
            compilerMessages(
                `${QUIET_ENTRIES}
  END_TICK_WITH_LOCALS() { LOG_INFO(locals.message); }`,
            ),
        ).toEqual([]);
        expect(
            compilerMessages(
                `${QUIET_ENTRIES}
  MIGRATE_WITH_LOCALS() { LOG_INFO(locals.message); }`,
            ),
        ).toEqual([]);
    });
});

describe("inter-contract error variables", () => {
    const CALL_ERROR_RULE = "qpi/duplicate-call-error-var";

    function callErrors(source: string) {
        return qpiDiagnostics(source).filter((item) => item.code === CALL_ERROR_RULE);
    }

    test("two default-form calls in one scope collide on interContractCallError", () => {
        const source = procedure(`
    INVOKE_OTHER_CONTRACT_PROCEDURE(Callee, Inc, locals.incInput, locals.incOutput, 1);
    CALL_OTHER_CONTRACT_FUNCTION(Callee, Get, locals.getInput, locals.getOutput);`);
        const diagnostics = callErrors(source);

        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0].severity).toBe(DiagnosticSeverity.ERROR);
        expect(diagnostics[0].message).toContain("interContractCallError");
        expect(diagnostics[0].message).toContain("incError");
        expect(diagnostics[0].message).toContain("getError");
        // The first call is fine on its own; the redefinition starts at the second.
        expect(source.slice(diagnostics[0].span.start, diagnostics[0].span.end)).toStartWith("CALL_OTHER_CONTRACT_FUNCTION(");
    });

    test("the fix rewrites every colliding call to its _E form and clears the rule", () => {
        const source = procedure(`
    INVOKE_OTHER_CONTRACT_PROCEDURE(Callee, Inc, locals.incInput, locals.incOutput, 1);
    CALL_OTHER_CONTRACT_FUNCTION(Callee, Get, locals.getInput, locals.getOutput);`);
        const fixed = applyEdits(source, callErrors(source)[0].fixes![0].edits);

        expect(fixed).toContain("INVOKE_OTHER_CONTRACT_PROCEDURE_E(Callee, Inc, locals.incInput, locals.incOutput, 1, incError)");
        expect(fixed).toContain("CALL_OTHER_CONTRACT_FUNCTION_E(Callee, Get, locals.getInput, locals.getOutput, getError)");
        expect(callErrors(fixed)).toHaveLength(0);
    });

    test("accepts the forms that already give each call its own error variable", () => {
        const braced = procedure(`
    { INVOKE_OTHER_CONTRACT_PROCEDURE(Callee, Inc, locals.incInput, locals.incOutput, 1); }
    { CALL_OTHER_CONTRACT_FUNCTION(Callee, Get, locals.getInput, locals.getOutput); }`);
        const mixed = procedure(`
    INVOKE_OTHER_CONTRACT_PROCEDURE(Callee, Inc, locals.incInput, locals.incOutput, 1);
    CALL_OTHER_CONTRACT_FUNCTION_E(Callee, Get, locals.getInput, locals.getOutput, getError);`);
        const explicit = procedure(`
    INVOKE_OTHER_CONTRACT_PROCEDURE_E(Callee, Inc, locals.incInput, locals.incOutput, 1, incError);
    CALL_OTHER_CONTRACT_FUNCTION_E(Callee, Get, locals.getInput, locals.getOutput, getError);`);

        expect(callErrors(braced)).toHaveLength(0);
        expect(callErrors(mixed)).toHaveLength(0);
        expect(callErrors(explicit)).toHaveLength(0);
    });

    test("two _E calls that spell the same error variable collide as well", () => {
        const source = procedure(`
    INVOKE_OTHER_CONTRACT_PROCEDURE_E(Callee, Inc, locals.incInput, locals.incOutput, 1, callError);
    CALL_OTHER_CONTRACT_FUNCTION_E(Callee, Get, locals.getInput, locals.getOutput, callError);`);
        const diagnostics = callErrors(source);

        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0].message).toContain("callError");

        const fixed = applyEdits(source, diagnostics[0].fixes![0].edits);
        expect(fixed).toContain("1, incError)");
        expect(fixed).toContain("locals.getOutput, getError)");
        expect(callErrors(fixed)).toHaveLength(0);
    });

    test("calls in separate entries never collide", () => {
        const source = `
using namespace QPI;
struct Contract : public ContractBase {
  struct A_input {}; struct A_output {};
  struct B_input {}; struct B_output {};
  PUBLIC_PROCEDURE(A) {
    INVOKE_OTHER_CONTRACT_PROCEDURE(Callee, Inc, locals.incInput, locals.incOutput, 1);
  }
  PUBLIC_PROCEDURE(B) {
    CALL_OTHER_CONTRACT_FUNCTION(Callee, Get, locals.getInput, locals.getOutput);
  }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_PROCEDURE(A, 1);
    REGISTER_USER_PROCEDURE(B, 2);
  }
};`;

        expect(callErrors(source)).toHaveLength(0);
    });

    test("suggested names avoid each other and names the source already spells", () => {
        const sameEntry = procedure(`
    CALL_OTHER_CONTRACT_FUNCTION(Callee, Get, locals.firstInput, locals.firstOutput);
    CALL_OTHER_CONTRACT_FUNCTION(Other, Get, locals.secondInput, locals.secondOutput);`);
        const taken = procedure(`
    uint64 incError = 0;
    INVOKE_OTHER_CONTRACT_PROCEDURE(Callee, Inc, locals.incInput, locals.incOutput, 1);
    CALL_OTHER_CONTRACT_FUNCTION(Callee, Get, locals.getInput, locals.getOutput);`);

        expect(applyEdits(sameEntry, callErrors(sameEntry)[0].fixes![0].edits)).toContain("locals.secondOutput, getError2)");
        expect(applyEdits(taken, callErrors(taken)[0].fixes![0].edits)).toContain("1, incError2)");
    });
});

test("flags an unqualified div/mod call and offers the QPI:: fix, but not declarations or qualified calls", () => {
    const flagged = [
        "uint64 a = div(x, y);",
        "uint64 b = mod(x, y);",
        "return div(a, b);",
        "output.q = (uint64)div(input.v, 2ull);",
        "foo(div(a, b));",
    ];
    const clean = [
        "QPI::div(a, b);",
        "QPI::mod(a, b);",
        "x.div(a);",
        "p->div(a);",
        "div<sint64>(a, b);",
        "// div(a, b)",
        "uint64 div(uint64 a, uint64 b);",
        "template <typename T> T div(T a, T b) { return a; }",
        "T& div(T a);",
        "inline static constexpr T div(T a, T b) { return a; }",
    ];
    const codes = (source: string) => qpiDiagnostics(source).filter((item) => item.code.startsWith("qpi/unqualified-"));

    for (const source of clean) {
        expect(codes(source), source).toEqual([]);
    }
    for (const source of flagged) {
        const [finding] = codes(source);
        expect(finding?.severity, source).toBe(DiagnosticSeverity.WARNING);
        expect(finding?.code, source).toBe(source.includes("mod(") ? "qpi/unqualified-mod" : "qpi/unqualified-div");
        expect(applyEdits(source, finding!.fixes![0].edits), source).toContain(source.includes("mod(") ? "QPI::mod(" : "QPI::div(");
    }
});

// The catch-all that reports a failed analysis used to hardcode line 1, so a mistyped type deep in a file
// squiggled the top of the file instead of itself. The span now travels with the error.
test("a failed analysis points at the type that failed, not at line 1", () => {
    const filler = Array.from({ length: 40 }, (_, i) => `// filler line ${i}`).join("\n");
    const source = `using namespace QPI;
${filler}
struct P2 {};
struct P : public ContractBase {
  struct StateData { uint46 v; };
  struct Go_input {}; struct Go_output {};
  PUBLIC_PROCEDURE(Go) { state.mut().v = 1; }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Go, 1); }
};`;
    const typoLine = source.split("\n").findIndex((line) => line.includes("uint46")) + 1;
    const failure = analyzeContract({ source, contractName: "P", slot: 31 }).diagnostics.find((d) => d.code === "compiler/internal");

    expect(failure).toBeDefined();
    expect(failure!.message).toContain("uint46");
    expect(failure!.span.line).toBe(typoLine);
    expect(failure!.span.line).toBeLessThanOrEqual(source.split("\n").length);
});
