import { test, expect } from "bun:test";
import { analyzeContract, SourceAnalysisOrigin, type SourceEdit, type SourceFix } from "@qinit/compiler/analyzer";

function fixFor(source: string, code: string): SourceFix | null {
    const diagnostic = analyzeContract({ source }).diagnostics.find(
        (item) => item.origin === SourceAnalysisOrigin.QPI && item.code === code && item.fixes?.length,
    );
    return diagnostic?.fixes?.[0] ?? null;
}

function applyEdits(source: string, edits: SourceEdit[]): string {
    let output = source;
    for (const edit of [...edits].sort((left, right) => right.span.start - left.span.start)) {
        output = output.slice(0, edit.span.start) + edit.newText + output.slice(edit.span.end);
    }
    return output;
}

function applyFix(source: string, code: string): string | null {
    const fix = fixFor(source, code);
    return fix ? applyEdits(source, fix.edits) : null;
}

function qpiCodes(source: string): string[] {
    return analyzeContract({ source })
        .diagnostics.filter((item) => item.origin === SourceAnalysisOrigin.QPI)
        .map((item) => item.code);
}

const wrap = (body: string, macro = "PUBLIC_PROCEDURE(Inc)", extra = "") => `using namespace QPI;
struct CONTRACT_STATE_TYPE : public ContractBase {
    struct Inc_input {}; struct Inc_output {};
${extra}    ${macro}
    {
${body}
    }
};`;

test("rewrites a member array declaration to Array<T, N>", () => {
    expect(applyFix("  uint64 cells[8];", "qpi/no-brackets")).toBe("  Array<uint64, 8> cells;");
    expect(applyFix("id owners[CAP];", "qpi/no-brackets")).toBe("Array<id, CAP> owners;");
});

test("preserves a trailing comment", () => {
    expect(applyFix("uint64 a[4]; // count", "qpi/no-brackets")).toBe("Array<uint64, 4> a; // count");
});

test("declines unsafe array shapes", () => {
    expect(fixFor("uint64 a, b[4];", "qpi/no-brackets")).toBeNull();
    expect(fixFor("doSomething(arr[i]);", "qpi/no-brackets")).toBeNull();
    expect(fixFor("Array<uint64, 8> ok;", "qpi/no-brackets")).toBeNull();
});

// Array<T, N> static_asserts that N is a power of two, so this rewrite used to hand back a file that
// failed on the assertion. A size that is not a literal may well be legal and is still offered.
test("declines an array size that Array<T, N> cannot hold", () => {
    for (const size of [3, 6, 10, 100]) {
        expect(fixFor(`uint64 slots[${size}];`, "qpi/no-brackets")).toBeNull();
    }
    for (const size of [1, 2, 4, 8, 1024]) {
        expect(applyFix(`uint64 slots[${size}];`, "qpi/no-brackets")).toBe(`Array<uint64, ${size}> slots;`);
    }
    expect(applyFix("id owners[CAP];", "qpi/no-brackets")).toBe("Array<id, CAP> owners;");
});

test("rewrites simple division and modulo", () => {
    expect(applyFix("locals.r = a / b;", "qpi/no-division")).toBe("locals.r = QPI::div(a, b);");
    expect(applyFix("locals.v = locals.x / locals.y;", "qpi/no-division")).toBe("locals.v = QPI::div(locals.x, locals.y);");
});

// `div` is a template, so `QPI::div(total, 10)` gives two candidate deductions for T. No literal spelling
// fixes it for every dividend type, and a token-level rule cannot know which it has, so it declines.
test("declines to rewrite a division whose operand is a bare literal", () => {
    expect(fixFor("output.x = total % 10;", "qpi/no-modulo")).toBeNull();
    expect(fixFor("locals.v = input.amt / 100;", "qpi/no-division")).toBeNull();
    expect(fixFor("locals.v = 100 / input.amt;", "qpi/no-division")).toBeNull();
});

test("division fix rewrites only the immediate operands", () => {
    expect(applyFix("locals.r = a + b / c;", "qpi/no-division")).toBe("locals.r = a + QPI::div(b, c);");
    expect(applyFix("locals.r = a / b + c;", "qpi/no-division")).toBe("locals.r = QPI::div(a, b) + c;");
});

test("division fix declines unsafe shapes", () => {
    expect(fixFor("a /= b;", "qpi/no-division")).toBeNull();
    expect(fixFor("x = f(y) / 2;", "qpi/no-division")).toBeNull();
    expect(fixFor("x = a / g(z);", "qpi/no-division")).toBeNull();
    expect(fixFor("x = state.get().n / 2;", "qpi/no-division")).toBeNull();
});

// VS Code on Windows hands the analyzer CRLF text. A line fix must then be the LF answer with its line endings
// swapped, and a fix that is declined on LF must stay declined.
test("a CRLF file gets the same array and safe-math fixes as an LF file", () => {
    const crlf = (text: string) => text.replace(/\n/g, "\r\n");
    const cases: Array<[line: string, code: string, offered: boolean]> = [
        ["uint64 cells[8];", "qpi/no-brackets", true],
        ["uint64 a[4]; // count", "qpi/no-brackets", true],
        ["id owners[CAP];", "qpi/no-brackets", true],
        ["uint64 slots[6];", "qpi/no-brackets", false],
        ["uint64 a, b[4];", "qpi/no-brackets", false],
        ["locals.r = a / b;", "qpi/no-division", true],
        ["locals.r = a % b;", "qpi/no-modulo", true],
        ["locals.v = input.amt / 100;", "qpi/no-division", false],
    ];

    for (const [line, code, offered] of cases) {
        const source = `struct Probe\n{\n    ${line}\n    uint64 after;\n};\n`;
        const expected = applyFix(source, code);

        expect(expected !== null).toBe(offered);
        expect(applyFix(crlf(source), code)).toBe(expected === null ? null : crlf(expected));
    }

    expect(applyFix("uint64 cells[8];\r\n", "qpi/no-brackets")).toBe("Array<uint64, 8> cells;\r\n");
});

test("moves a local into a new _WITH_LOCALS struct", () => {
    const source = wrap("        uint64 x;\n        x = input.amount;\n        state.mut().total += x;");
    const output = applyFix(source, "qpi/stack-local")!;

    expect(output).toContain("PUBLIC_PROCEDURE_WITH_LOCALS(Inc)");
    expect(output).not.toContain("PUBLIC_PROCEDURE(Inc)");
    expect(output).toContain("struct Inc_locals { uint64 x; };");
    expect(output).toContain("locals.x = input.amount;");
    expect(output).toContain("state.mut().total += locals.x;");
    expect(qpiCodes(output)).not.toContain("qpi/stack-local");
    expect(qpiCodes(output)).not.toContain("qpi/needs-with-locals");
});

test("keeps a local initializer", () => {
    const source = wrap("        uint64 sum = input.amount;\n        state.mut().total = sum;");
    const output = applyFix(source, "qpi/stack-local")!;

    expect(output).toContain("struct Inc_locals { uint64 sum; };");
    expect(output).toContain("locals.sum = input.amount;");
    expect(output).toContain("state.mut().total = locals.sum;");
    expect(qpiCodes(output)).not.toContain("qpi/stack-local");
});

test("extends an existing locals struct", () => {
    const source = wrap(
        "        uint64 x;\n        x = 1;\n        locals.y = x;",
        "PUBLIC_PROCEDURE_WITH_LOCALS(Inc)",
        "    struct Inc_locals { uint64 y; };\n",
    );
    const output = applyFix(source, "qpi/stack-local")!;

    expect(output).toContain("uint64 x;");
    expect(output).toContain("uint64 y;");
    expect(output).not.toContain("_WITH_LOCALS_WITH_LOCALS");
    expect(output).toContain("locals.x = 1;");
    expect(output).toContain("locals.y = locals.x;");
    expect(qpiCodes(output)).not.toContain("qpi/stack-local");
});

test("declines multi-declarators and for-loop initializers", () => {
    const multi = wrap("        uint64 a, b;\n        a = 1;");
    expect(fixFor(multi, "qpi/stack-local")).toBeNull();

    const loop = wrap("        for (uint64 i = 0; i < 4; i = i + 1) { state.mut().total += i; }");
    expect(qpiCodes(loop)).toContain("qpi/stack-local");
    expect(fixFor(loop, "qpi/stack-local")).toBeNull();
});

test("declines locals whose type cannot become a writable field", () => {
    const source = wrap("        const uint64 value = 1;");
    expect(qpiCodes(source)).toContain("qpi/stack-local");
    expect(fixFor(source, "qpi/stack-local")).toBeNull();
});

// The rewrite prefixes every occurrence of the name in the entry body. A name declared twice — shadowed
// in a nested block — has the second declaration's identifier prefixed too, leaving `uint64 locals.x = 1;`.
test("declines to move a local whose name is declared again in a nested block", () => {
    const shadowed = wrap(`        uint64 tier = 1;
        output.v = tier;
        {
            uint64 tier = 2;
            output.v = tier;
        }`);

    expect(qpiCodes(shadowed)).toContain("qpi/stack-local");
    expect(fixFor(shadowed, "qpi/stack-local")).toBeNull();

    // A name declared once is still moved, so the rule only withholds the fix it cannot make correctly.
    const single = wrap(`        uint64 tier = 1;
        output.v = tier;`);
    expect(applyFix(single, "qpi/stack-local")).toContain("locals.tier = 1;");
});
