// `qinit deploy` holds the IDL the compiler produced and `qinit gen` the one read from source; one digest must describe both, or every deploy calls a fresh client stale.
import { expect, test } from "bun:test";
import { extractIdl } from "../../src/compile/idl";
import { clientIdlDigest, generateClient } from "../../src/generate/client";
import { loadWasmFixtureIdl, wasmFixtureManifest } from "../../../../test-utils/wasm-fixtures";

for (const name of ["Counter", "Token", "OracleInline"] as const) {
    test(`${name}: the compiled IDL and the IDL read from source share a digest`, async () => {
        const compiled = await loadWasmFixtureIdl(name);
        const fromSource = extractIdl(wasmFixtureManifest[name].source, compiled.name, { slot: compiled.slot });

        expect(clientIdlDigest(fromSource)).toBe(clientIdlDigest(compiled));
        expect(generateClient(fromSource, compiled.slot)).toContain(`QINIT_IDL_DIGEST = "${clientIdlDigest(compiled)}"`);
    });
}

const contract = (input: string, state: string) => `
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct StateData { ${state} };
  struct Set_input { ${input} }; struct Set_output {};
  PUBLIC_PROCEDURE(Set) {}
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Set, 1); }
};`;

// the client holds entry layouts only, so a state change alone must not call it stale.
test("an entry change moves the digest, a state change does not", () => {
    const digest = (input: string, state: string) => clientIdlDigest(extractIdl(contract(input, state), "Demo"));
    const base = digest("uint64 value;", "uint64 total;");

    expect(digest("uint64 value;", "uint64 total; uint64 added;")).toBe(base);
    expect(digest("uint32 value;", "uint64 total;")).not.toBe(base);
    expect(digest("uint64 value; uint64 more;", "uint64 total;")).not.toBe(base);
});
