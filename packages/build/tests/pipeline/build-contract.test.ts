import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContractWithClang, buildContractWithTypeScript } from "../../src";
import { CORE_PATH, HAS_CORE } from "../../../../test-utils/paths";
import { wasiSdkPaths } from "@qinit/core/project";

const FORBIDDEN_PUBLIC_TYPES = [
    ["LinkedList", "LinkedList<uint64, 8>"],
    ["HashMap", "HashMap<id, uint64, 8>"],
    ["HashSet", "HashSet<id, 8>"],
    ["Collection", "Collection<uint64, 8>"],
] as const;

for (const [name, declaration] of FORBIDDEN_PUBLIC_TYPES) {
    test(`skipVerify still rejects public ${name} before Clang`, async () => {
        const directory = mkdtempSync(join(tmpdir(), "qinit-complex-type-gate-"));
        const contractPath = join(directory, "Unsafe.h");
        writeFileSync(
            contractPath,
            `
using namespace QPI;
struct Unsafe : public ContractBase {
  struct StateData {};
  typedef ${declaration} Read_input;
  typedef ${declaration} Read_output;
  PUBLIC_FUNCTION(Read) {}
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_FUNCTION(Read, 1);
  }
};`,
        );

        try {
            const result = await buildContractWithClang({
                contractPath,
                contractName: "Unsafe",
                slot: 28,
                corePath: join(directory, "missing-core"),
                outDir: directory,
                skipVerify: true,
                wasmClang: join(directory, "must-not-run-clang"),
                calleePrelude: "",
            });

            expect(result.ok).toBe(false);
            expect(result.wasmPath).toBeUndefined();
            expect(result.stderr).toContain(`${name} is forbidden`);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });
}

const LOG_HEADER_CONTRACT = `
using namespace QPI;
struct Unsafe : public ContractBase {
  struct LogMessage { uint64 counter; uint32 _type; sint8 _terminator; };
  struct StateData { uint32 calls; };
  struct Emit_input {}; struct Emit_output {};
  struct Emit_locals { LogMessage message; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Emit) {
    LOG_INFO(locals.message);
    state.mut().calls += 1;
  }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_PROCEDURE(Emit, 1);
  }
};`;

const LOG_HEADER_MESSAGE = "must open with a 4-byte word reserved for the contract index";

async function buildLogHeaderContract(fileName: string, source = LOG_HEADER_CONTRACT, contractKind: "user" | "system" = "user"): Promise<string> {
    const directory = mkdtempSync(join(tmpdir(), "qinit-log-header-gate-"));
    const contractPath = join(directory, fileName);
    writeFileSync(contractPath, source);

    try {
        const result = await buildContractWithClang({
            contractPath,
            contractName: "Unsafe",
            slot: 28,
            corePath: join(directory, "missing-core"),
            outDir: directory,
            skipVerify: true,
            wasmClang: join(directory, "must-not-run-clang"),
            calleePrelude: "",
            contractKind,
        });

        return result.stderr ?? "";
    } catch (error: any) {
        // Past the gate the stub Clang path is reached and throws, which is itself the answer here.
        return String(error?.message ?? error);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

test("a log payload that spans the reserved contract-index word fails the build", async () => {
    expect(await buildLogHeaderContract("Unsafe.h")).toContain(LOG_HEADER_MESSAGE);
});

// These two ship with the defect, so the gate has to stay off for them without anyone passing strict.
test.each(["VottunBridge.h", "qRWA.h"])("%s is exempt from the log header gate by default", async (fileName) => {
    expect(await buildLogHeaderContract(fileName)).not.toContain(LOG_HEADER_MESSAGE);
});

// a project copy of qRWA keeps its struct but rarely its file name; the exemption follows the struct.
test("a copy of an exempt core contract under another file name stays exempt", async () => {
    expect(await buildLogHeaderContract("MyQrwa.h", LOG_HEADER_CONTRACT.replace("struct Unsafe", "struct QRWA"))).not.toContain(LOG_HEADER_MESSAGE);
});

// VottunBridge's shape: two 24-byte logs, both INFO, no _type. a user contract is refused; core's own is only warned and reaches clang.
const AMBIGUOUS_LOGS_CONTRACT = `
using namespace QPI;
struct Unsafe : public ContractBase {
  struct OrderLog { uint32 _contractIndex; uint32 _errorCode; uint64 orderId; uint64 amount; sint8 _terminator; };
  struct TokensLog { uint32 _contractIndex; uint64 locked; uint64 received; sint8 _terminator; };
  struct StateData { uint32 calls; };
  struct Emit_input {}; struct Emit_output {};
  struct Emit_locals { OrderLog order; TokensLog tokens; };
  PUBLIC_PROCEDURE_WITH_LOCALS(Emit) {
    LOG_INFO(locals.order);
    LOG_INFO(locals.tokens);
  }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_PROCEDURE(Emit, 1);
  }
};`;

test("two logs a reader cannot tell apart fail a user contract before clang", async () => {
    const output = await buildLogHeaderContract("Unsafe.h", AMBIGUOUS_LOGS_CONTRACT);

    expect(output).toContain("Qubic protocol violations:");
    expect(output).toContain("log structs OrderLog and TokensLog both log 24 bytes at INFO and cannot be told apart from the bytes: neither has a _type field");
});

test("a system contract keeps its indistinguishable logs", async () => {
    expect(await buildLogHeaderContract("Unsafe.h", AMBIGUOUS_LOGS_CONTRACT, "system")).not.toContain("cannot be told apart");
});

// `div(a, b)` without its namespace binds to MSVC's C runtime on Core, so the gate rejects it here on both backends; core's own contracts are exempt.
const BARE_DIV_CONTRACT = `
using namespace QPI;
struct Ratio : public ContractBase {
  struct StateData { uint64 last; };
  struct Read_input { uint64 a; uint64 b; };
  struct Read_output { uint64 q; };
  PUBLIC_FUNCTION(Read) { output.q = div(input.a, input.b); }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_FUNCTION(Read, 1);
  }
};`;

test("a bare div is rejected before clang runs", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qinit-bare-div-gate-"));
    const contractPath = join(directory, "Ratio.h");
    writeFileSync(contractPath, BARE_DIV_CONTRACT);

    try {
        const result = await buildContractWithClang({
            contractPath,
            contractName: "Ratio",
            slot: 28,
            corePath: join(directory, "missing-core"),
            outDir: directory,
            skipVerify: true,
            wasmClang: join(directory, "must-not-run-clang"),
            calleePrelude: "",
        });

        expect(result.ok).toBe(false);
        expect(result.wasmPath).toBeUndefined();
        expect(result.stderr).toContain("Qubic protocol violations:");
        expect(result.stderr).toContain("write `QPI::div(…)`");
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("a system contract with a bare div passes the gate", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qinit-bare-div-system-"));
    const contractPath = join(directory, "Ratio.h");
    writeFileSync(contractPath, BARE_DIV_CONTRACT);

    try {
        // The gate lets it through, so the build reaches the stub compiler and fails there, not on the rule.
        const outcome = await buildContractWithClang({
            contractPath,
            contractName: "Ratio",
            slot: 28,
            corePath: join(directory, "missing-core"),
            outDir: directory,
            skipVerify: true,
            contractKind: "system",
            wasmClang: join(directory, "must-not-run-clang"),
            calleePrelude: "",
        }).then(
            (result) => result.stderr ?? "",
            (error: any) => String(error?.message ?? error),
        );

        expect(outcome).not.toContain("QPI::div");
        expect(outcome).toContain("must-not-run-clang");
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

// a project copy of one of core's contracts is core's code: its bare divs are not the developer's to fix on the way to the simulator.
test.skipIf(!HAS_CORE)("a project copy of a core contract passes the user-scope gate by default", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qinit-bare-div-core-copy-"));
    const contractPath = join(directory, "MyQx.h");
    writeFileSync(contractPath, BARE_DIV_CONTRACT.replace("struct Ratio", "struct QX"));

    try {
        const outcome = await buildContractWithClang({
            contractPath,
            contractName: "MyQx",
            slot: 28,
            corePath: CORE_PATH,
            outDir: directory,
            skipVerify: true,
            wasmClang: join(directory, "must-not-run-clang"),
            calleePrelude: "",
        }).then(
            (result) => result.stderr ?? "",
            (error: any) => String(error?.message ?? error),
        );

        expect(outcome).not.toContain("QPI::div");
        expect(outcome).toContain("must-not-run-clang");
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test.skipIf(!HAS_CORE)("the TypeScript backend rejects a bare div with the same message", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qinit-bare-div-ts-"));

    try {
        const result = await buildContractWithTypeScript({
            source: BARE_DIV_CONTRACT,
            contractName: "Ratio",
            slot: 28,
            corePath: CORE_PATH,
            outDir: directory,
            skipVerify: true,
        });

        expect(result.ok).toBe(false);
        expect(result.stderr).toContain("write `QPI::div(…)`");
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

// the node is built with the testnet profile, and clang's static_assert is the oracle: the wrong committee does not compile.
test.skipIf(!HAS_CORE || wasiSdkPaths() === null)(
    "clang compiles a contract under the node's build profile, and core's own under core's",
    async () => {
        const directory = mkdtempSync(join(tmpdir(), "qinit-build-profile-"));
        const contractPath = join(directory, "Committee.h");
        const source = (computors: number, quorum: number) => `
using namespace QPI;
struct Committee2 {};
struct Committee : public ContractBase {
  struct StateData { uint64 quorum; };
  struct Size_input {};
  struct Size_output { uint64 seats; };
  PUBLIC_FUNCTION(Size) { static_assert(NUMBER_OF_COMPUTORS == ${computors} && QUORUM == ${quorum}, "committee"); output.seats = NUMBER_OF_COMPUTORS; }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_FUNCTION(Size, 1);
  }
};`;
        const build = (profile: "node" | "core-gtest") =>
            buildContractWithClang({
                contractPath,
                contractName: "Committee",
                slot: 28,
                corePath: CORE_PATH,
                outDir: join(directory, profile),
                skipVerify: true,
                profile,
            });

        try {
            writeFileSync(contractPath, source(676, 451));
            const node = await build("node");
            expect(node.ok, node.stderr).toBe(true);

            writeFileSync(contractPath, source(676, 451));
            const coreGtest = await build("core-gtest");
            expect(coreGtest.ok, coreGtest.stderr).toBe(true);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    },
    120_000,
);

// a number times a uint128: the class declares no such operator, and this compiler multiplies all the same.
const ONLY_CLANG_REFUSES = "uint128 x(1, 2); uint128 y = 3 * x; state.mut().a = y.low;";

const SYNTAX_PROBE = (body: string) => `
using namespace QPI;
struct Probe2 {};
struct Probe : public ContractBase {
  struct StateData { uint64 a; id who; };
  struct Go_input {};
  struct Go_output {};
  PUBLIC_PROCEDURE(Go) { ${body} }
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_PROCEDURE(Go, 1);
  }
};`;

// clang is the judge of whether a contract is C++ at all: what the TypeScript backend lets through and clang does not fails the build, with clang's own diagnostic.
test.skipIf(!HAS_CORE || wasiSdkPaths() === null)(
    "a TypeScript build fails on a contract only clang refuses",
    async () => {
        const directory = mkdtempSync(join(tmpdir(), "qinit-clang-verdict-"));
        const build = (name: string, body: string) =>
            buildContractWithTypeScript({ source: SYNTAX_PROBE(body), contractName: "Probe", slot: 28, corePath: CORE_PATH, outDir: join(directory, name), skipVerify: true });

        try {
            const refused = await build("refused", ONLY_CLANG_REFUSES);
            expect(refused.ok).toBe(false);
            expect(refused.stderr).toContain("[oracle/clang-rejects]");
            expect(refused.stderr).toMatch(/Probe\.h:8:\d+: error: invalid operands to binary expression/);

            const accepted = await build("accepted", "state.mut().a = 1;");
            expect(accepted.ok, accepted.stderr).toBe(true);
            expect(accepted.warnings).toBeUndefined();

            // the differential tools ask for this backend's verdict alone
            const alone = await buildContractWithTypeScript({
                source: SYNTAX_PROBE(ONLY_CLANG_REFUSES),
                contractName: "Probe",
                slot: 28,
                corePath: CORE_PATH,
                outDir: join(directory, "alone"),
                skipVerify: true,
                skipClangCheck: true,
            });
            expect(alone.ok, alone.stderr).toBe(true);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    },
    120_000,
);

test.skipIf(!HAS_CORE)("a TypeScript build with no wasi-sdk still builds, and says the clang check was skipped", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qinit-clang-verdict-skipped-"));
    const saved = { QINIT_CACHE: process.env.QINIT_CACHE, WASM_CLANG: process.env.WASM_CLANG, WASI_SYSROOT: process.env.WASI_SYSROOT };
    process.env.QINIT_CACHE = join(directory, "cache");
    delete process.env.WASM_CLANG;
    delete process.env.WASI_SYSROOT;

    try {
        const result = await buildContractWithTypeScript({
            source: SYNTAX_PROBE("state.mut().a = 1;"),
            contractName: "Probe",
            slot: 28,
            corePath: CORE_PATH,
            outDir: join(directory, "out"),
            skipVerify: true,
        });

        expect(result.ok, result.stderr).toBe(true);
        expect(result.warnings).toEqual(["clang syntax check skipped: no WASI SDK: run `qinit setup` to fetch it, or set WASM_CLANG and WASI_SYSROOT"]);
    } finally {
        for (const [name, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        rmSync(directory, { recursive: true, force: true });
    }
});
