// The IDL must describe exactly the bytes each printed argument ships; the reader decodes by that type and shows a mismatch raw, so a wrong type is unreadable.
import { expect, test } from "bun:test";
import { AbiTypeKind, type ContractCheat } from "@qinit/proto/contract-idl";
import { compileContractWithTypeScript } from "@qinit/compiler/browser";
import { loadWasmFixtureIdl } from "../../../../test-utils/wasm-fixtures";

function valueParts(cheats: readonly ContractCheat[]): [string, string, number][] {
    return cheats.flatMap((cheat) =>
        cheat.parts.filter((part) => part.type).map((part): [string, string, number] => [part.expr ?? "", part.type!.format, part.type!.size]),
    );
}

test("every printed argument carries its declared type", async () => {
    const idl = await loadWasmFixtureIdl("CheatShapes");

    expect(valueParts(idl.cheats)).toEqual([
        ["output.value", "uint64", 8],
        ["output.value + 2", "uint64", 8],
        ["input", "", 1],
        ["output", "{ uint64 }", 8],
        [
            "state.get()",
            "{ uint64, [4;uint64], [2;{ uint64, uint16 }], id, { [4;{ id, uint64 }], [1;uint64], uint64, uint64 }, { uint64, { [4;{ uint64, uint64 }], [1;uint64], uint64, uint64 } } }",
            384,
        ],
        ["input.abc", "{ uint64, uint16 }", 16],
        ["input.abc.b", "uint16", 2],
        ["input.neg", "sint32", 4],
        ["input.flag", "bit", 1],
        ["state.get().nums", "[4;uint64]", 32],
        ["state.get().nums.get(1)", "uint64", 8],
        ["state.get().items.get(0)", "{ uint64, uint16 }", 16],
        ["state.get().owner", "id", 32],
        ["qpi.invocator()", "id", 32],
        ["state.get().balances", "{ [4;{ id, uint64 }], [1;uint64], uint64, uint64 }", 184],
        ["input.neg + 1", "sint32", 4],
    ]);
});

test("a bare root keeps its struct's name", async () => {
    const idl = await loadWasmFixtureIdl("CheatShapes");
    const named = idl.cheats.flatMap((cheat) => cheat.parts).filter((part) => part.expr === "input" || part.expr === "output");

    expect(named.map((part) => (part.type?.kind === AbiTypeKind.STRUCT ? part.type.name : undefined))).toEqual(["Get_input", "Get_output"]);
});

test("a literal occupies an ordinal but carries no type, and an all-literal print has no value part", async () => {
    const idl = await loadWasmFixtureIdl("CheatShapes");
    const mixed = idl.cheats.find((cheat) => cheat.parts.some((part) => part.lit === "after adding 2"))!;
    const marker = idl.cheats.find((cheat) => cheat.parts.some((part) => part.lit === "flag set"))!;

    expect(mixed.parts.map((part) => (part.lit !== undefined ? "lit" : "value"))).toEqual(["lit", "value", "lit"]);
    expect(marker.parts).toEqual([{ lit: "flag set" }]);
});

// Every container accessor, printed: an element ships its bytes and must be typed as that element, while a scalar rides the register with its declared width.
test("a container accessor prints as what it hands back", async () => {
    const source = `using namespace QPI;
struct Acc2 {};
struct Acc : public ContractBase {
    struct Order { id entity; sint64 amount; };
    struct StateData {
        Array<uint64, 4> nums; BitArray<64> bits; HashMap<uint64, Order, 4> map; HashSet<uint16, 4> set;
        Collection<Order, 4> orders; LinkedList<Order, 4> list;
    };
    struct Get_input { sint64 i; };
    struct Get_output { uint64 v; Order held; };
    PUBLIC_FUNCTION(Get) {
        CC_PRINT(state.get().nums.get(input.i), state.get().bits.get(input.i), state.get().map.key(input.i), state.get().map.value(input.i));
        CC_PRINT(state.get().set.key(input.i), state.get().orders.element(input.i), state.get().orders.priority(input.i), state.get().orders.pov(input.i));
        CC_PRINT(state.get().list.element(input.i), state.get().orders.population(), state.get().map.get(input.i, output.held));
    }
    REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_FUNCTION(Get, 1); }
};`;
    const compiled = await compileContractWithTypeScript({ source, contractName: "Acc", slot: 28, arenaSizeBytes: 1024 * 1024 });

    expect(compiled.diagnostics.filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
    expect(valueParts(compiled.idl!.cheats)).toEqual([
        ["state.get().nums.get(input.i)", "uint64", 8],
        ["state.get().bits.get(input.i)", "bit", 1],
        ["state.get().map.key(input.i)", "uint64", 8],
        ["state.get().map.value(input.i)", "{ id, sint64 }", 40],
        ["state.get().set.key(input.i)", "uint16", 2],
        ["state.get().orders.element(input.i)", "{ id, sint64 }", 40],
        ["state.get().orders.priority(input.i)", "sint64", 8],
        ["state.get().orders.pov(input.i)", "id", 32],
        ["state.get().list.element(input.i)", "{ id, sint64 }", 40],
        ["state.get().orders.population()", "uint64", 8],
        ["state.get().map.get(input.i, output.held)", "uint8", 1],
    ]);
});

// a struct's own method is a call like any accessor: what it declares it returns is what the print ships.
test("a struct method prints as what it returns", async () => {
    const source = `using namespace QPI;
struct Meth2 {};
struct Meth : public ContractBase {
    struct Wrapped { uint32 value; uint32 get() const { return value; } sint16 small() const { return -2; } };
    struct StateData { uint64 total; };
    struct Get_input { sint64 i; };
    struct Get_output { uint64 v; };
    struct Get_locals { Wrapped wrapped; };
    PUBLIC_FUNCTION_WITH_LOCALS(Get) {
        CC_PRINT(locals.wrapped.get(), locals.wrapped.small(), qpi.tick(), locals.wrapped.get() + 1);
    }
    REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_FUNCTION(Get, 1); }
};`;
    const compiled = await compileContractWithTypeScript({ source, contractName: "Meth", slot: 28, arenaSizeBytes: 1024 * 1024 });

    expect(compiled.diagnostics.filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
    expect(valueParts(compiled.idl!.cheats)).toEqual([
        ["locals.wrapped.get()", "uint32", 4],
        ["locals.wrapped.small()", "sint16", 2],
        ["qpi.tick()", "uint32", 4],
        ["locals.wrapped.get() + 1", "uint32", 4],
    ]);
});

// a print has no arguments ranked for it: overloads that return one type print as that type, overloads that return two ship the whole register, and neither refuses the contract.
test("an overloaded method prints as the type its bodies agree on", async () => {
    const source = `using namespace QPI;
struct Over2 {};
struct Over : public ContractBase {
    struct Kit { uint64 kept; sint8 pick(uint8 a) const { return -1; } uint64 pick(uint64 a) const { return 2; } uint16 same(uint8 a) const { return 1; } uint16 same(uint64 a) const { return 2; } };
    struct StateData { uint64 total; };
    struct Get_input { uint8 small; uint64 big; };
    struct Get_output { uint64 v; };
    struct Get_locals { Kit kit; };
    PUBLIC_FUNCTION_WITH_LOCALS(Get) {
        CC_PRINT(locals.kit.same(input.small), locals.kit.pick(input.small), locals.kit.pick(input.big));
    }
    REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_FUNCTION(Get, 1); }
};`;
    const compiled = await compileContractWithTypeScript({ source, contractName: "Over", slot: 28, arenaSizeBytes: 1024 * 1024 });

    expect(compiled.diagnostics.filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
    expect(valueParts(compiled.idl!.cheats)).toEqual([
        ["locals.kit.same(input.small)", "uint16", 2],
        ["locals.kit.pick(input.small)", "uint64", 8],
        ["locals.kit.pick(input.big)", "uint64", 8],
    ]);
});

// an rvalue rides the register sign-extended, so its C++ type decides how many of those bytes are the value and whether they are signed.
test("an arithmetic temporary prints as its C++ type", async () => {
    const source = `using namespace QPI;
constexpr sint32 ARITH_LIMIT = 9;
struct Arith2 {};
struct Arith : public ContractBase {
    struct StateData { uint64 total; };
    struct Get_input { sint8 a8; sint8 b8; sint32 a32; uint32 u32; sint64 a64; };
    struct Get_output { uint64 v; };
    static sint32 twice(sint32 value) { return value * 2; }
    PUBLIC_FUNCTION(Get) {
        uint8 ARITH_LIMIT = 3;
        CC_PRINT(-input.a32, input.a32 + input.u32, input.a32 + input.a64, input.a8 + input.b8, input.a8 << 2);
        CC_PRINT(input.a32 > 0 ? input.a32 + 1 : input.a64, input.a32 > 0 ? input.a8 : input.b8, (sint16)input.a64, (bool)input.a32);
        CC_PRINT(input.a32 + 1u, input.a32 + 1ll, input.a32 < input.a64, !input.a32, ARITH_LIMIT + 1, twice(input.a32) + 1);
    }
    struct Peek_input {};
    struct Peek_output {};
    PUBLIC_FUNCTION(Peek) { CC_PRINT(ARITH_LIMIT + 1); }
    REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_FUNCTION(Get, 1); REGISTER_USER_FUNCTION(Peek, 2); }
};`;
    const compiled = await compileContractWithTypeScript({ source, contractName: "Arith", slot: 28, arenaSizeBytes: 1024 * 1024 });

    expect(compiled.diagnostics.filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
    expect(valueParts(compiled.idl!.cheats).map(([, format, size]) => [format, size])).toEqual([
        ["sint32", 4],
        ["uint32", 4],
        ["sint64", 8],
        ["sint32", 4],
        ["sint32", 4],
        ["sint64", 8],
        ["sint8", 1],
        ["sint16", 2],
        ["uint8", 1],
        ["uint32", 4],
        ["sint64", 8],
        ["uint8", 1],
        ["uint8", 1],
        // a local named like a namespace-scope constant hides it, and a call this table cannot type leaves the register untyped.
        ["uint64", 8],
        ["uint64", 8],
        ["sint32", 4],
    ]);
});
