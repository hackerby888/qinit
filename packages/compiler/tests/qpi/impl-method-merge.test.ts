import { describe, expect, test } from "bun:test";
import type { FunctionTemplateDecl } from "../../src/ast";
import { indexLibraryDeclarations } from "../../src/backend/wasm/module/library-index";
import { mergeImplMethods } from "../../src/driver/qpi-context";
import { Lexer } from "../../src/frontend/lexer";
import { Parser } from "../../src/frontend/parser";

const TYPES = "typedef unsigned long long uint64; typedef unsigned char uint8; typedef signed char sint8; typedef signed long long sint64; template <typename T, uint64 L> struct Array { T values[L]; };";
// an impl file that imports a host function is one whose context bodies stand in for the header's. It names a class through its namespace, as core's impl files do.
const HOST = "void __lhost_probe();";
const library = (source: string) => indexLibraryDeclarations(new Parser(new Lexer(source).tokenize()).parseTranslationUnit().declarations);

function merged(header: string, impl: string) {
    const core = library(`namespace QPI { ${TYPES} ${header} }`);

    mergeImplMethods(core, library(impl));

    return core;
}

// a body by the number it returns, and the default each parameter ends with.
const shape = (definition: FunctionTemplateDecl) => [/"value":"(\d+)"/.exec(JSON.stringify(definition.body))?.[1], ...(definition.functionParameters ?? []).map((parameter) => (parameter.defaultValue as { value?: string } | undefined)?.value ?? null)];
const bodies = (core: ReturnType<typeof library>, owner: string, name: string) => (core.methodBodies.get(owner)?.get(name) ?? []).map(shape);

describe("an impl file's method bodies joined to the header's", () => {
    test("each body takes the defaults of the declaration that spells its parameters", () => {
        const core = merged("struct QpiContextProbe { uint64 f(uint8 a, uint64 b = 5) const; uint64 f(uint64 a, uint64 b = 7) const; };", `${HOST} uint64 QPI::QpiContextProbe::f(uint64 a, uint64 b) const { return 2; } uint64 QPI::QpiContextProbe::f(uint8 a, uint64 b) const { return 1; }`);

        expect(bodies(core, "QpiContextProbe", "f")).toEqual([["2", null, "7"], ["1", null, "5"]]);
        expect(shape(core.templateMethods.get("QpiContextProbe")!.get("f/2")!)).toEqual(["2", null, "7"]);
    });

    test("a const body and one that is not take their own declarations", () => {
        const core = merged("struct QpiContextProbe { uint64 g(uint64 a = 1) const; uint64 g(uint64 a = 2); };", `${HOST} uint64 QPI::QpiContextProbe::g(uint64 a) { return 2; } uint64 QPI::QpiContextProbe::g(uint64 a) const { return 1; }`);

        expect(bodies(core, "QpiContextProbe", "g")).toEqual([["2", "2"], ["1", "1"]]);
    });

    test("a body stands in for the header body of the same parameters, however they are spelled", () => {
        const core = merged("struct QpiContextProbe { uint64 h(sint8 a) const { return 1; } uint64 h(uint64 a) const { return 3; } uint64 h(sint8 a) { return 4; } };", `${HOST} uint64 QPI::QpiContextProbe::h(signed char a) const { return 2; }`);

        expect(bodies(core, "QpiContextProbe", "h")).toEqual([["3", null], ["4", null], ["2", null]]);
        expect(shape(core.templateMethods.get("QpiContextProbe")!.get("h")!)).toEqual(["2", null]);
    });

    test("a body stands in for the header body whose parameter names a template another way", () => {
        const core = merged("struct QpiContextProbe { uint64 m(const Array<sint8, 4>& a) const { return 1; } uint64 m(const Array<uint8, 4>& a) const { return 3; } };", `${HOST} uint64 QPI::QpiContextProbe::m(const QPI::Array<QPI::sint8, 4>& a) const { return 2; }`);

        expect(bodies(core, "QpiContextProbe", "m")).toEqual([["3", null], ["2", null]]);
    });

    test("the one declaration of a count is its body's, however the two spell a number", () => {
        const core = merged("struct QpiContextProbe { uint64 n(sint64 a, uint64 b = 5) const; };", `${HOST} uint64 QPI::QpiContextProbe::n(long long a, uint64 b) const { return 2; }`);

        expect(bodies(core, "QpiContextProbe", "n")).toEqual([["2", null, "5"]]);
    });

    test("a header body of fewer parameters stays beside the impl body", () => {
        const core = merged("struct QpiContextProbe { uint64 w(sint8 a) const { return 1; } };", `${HOST} uint64 QPI::QpiContextProbe::w(signed char a, uint64 b) const { return 2; }`);

        expect(bodies(core, "QpiContextProbe", "w")).toEqual([["1", null], ["2", null, null]]);
    });

    test("a body no declaration spells is refused", () => {
        expect(() => merged("struct QpiContextProbe { uint64 f(uint8 a, uint64 b = 5) const; uint64 f(uint64 a, uint64 b = 7) const; };", `${HOST} uint64 QPI::QpiContextProbe::f(sint8 a, uint64 b) const { return 9; }`)).toThrow("no declaration of 'QpiContextProbe::f' spells the parameters of its body");
    });

    test("a class that is no context keeps its header body and gains the impl one", () => {
        const core = merged("struct Plain { uint64 k(uint64 a = 5) const { return 1; } };", `${HOST} uint64 QPI::Plain::k(uint64 a) const { return 2; }`);

        expect(bodies(core, "Plain", "k")).toEqual([["1", "5"], ["2", null]]);
        expect(shape(core.templateMethods.get("Plain")!.get("k")!)).toEqual(["1", "5"]);
    });

    test("an impl file that imports no host function leaves a context class as any other", () => {
        const core = merged("struct QpiContextProbe { uint64 f(uint64 a, uint64 b = 7) const; };", "uint64 QPI::QpiContextProbe::f(uint64 a, uint64 b) const { return 2; }");

        expect(bodies(core, "QpiContextProbe", "f")).toEqual([["2", null, null]]);
    });
});
