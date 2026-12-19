# Qinit Compiler: Source to WAT/Wasm

> **Scope** — `packages/compiler`, the `typescript` compiler backend, stage by stage: preprocess, lex,
> parse, analyze, lay out memory, emit WAT, assemble Wasm.
> **Read when** — changing code generation, the QPI snapshot, memory layout, or the runtime dispatch
> the emitted module depends on. Not the place for the `clang` backend (`packages/build`).
> **Related** — [CLI guide §7.3](./cli-guide.md) for how `qinit build` picks a backend;
> [browser packaging](./browser-packaging.md) for shipping this compiler to a browser.

The compiler's real job is:

```text
QPI-flavored C++ source
+ core-lite ABI/types
+ contract name and slot
        |
        v
preprocessed restricted C++
        |
        v
AST
        |
        v
type/layout/registration analysis
        |
        v
user WAT functions
        |
        v
core-lite runtime framework
        |
        v
complete WAT module
        |
        v
Wasm binary
```

This compiler does not use Clang to produce code. It compiles a C++/QPI subset straight to WAT.

Clang is asked one question only, and outside this package. After a `typescript` build, the build wrapper
([`build/src/compile/typescript.ts`](../packages/build/src/compile/typescript.ts)) runs Clang's syntax check on the same
source. A contract this compiler accepted and Clang refuses fails the build with `[oracle/clang-rejects]`. The check is
skipped when no Clang toolchain can run.

The rule behind every lowering decision is the same: valid C++ must compile to what Clang gives. What this compiler
cannot lower is refused with an error. It never falls back to a guess.

## Where the code lives

Paths in this document are under `packages/compiler/src/` unless they say otherwise.

| Folder                                                                        | What it holds                                                                                         |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `driver/`                                                                     | The pipeline (`compile-contract.ts`), options, the QPI snapshot, Wasm inspection                      |
| `frontend/preprocessor/`, `lexer/`, `parser/`                                 | Text to tokens to AST                                                                                 |
| `frontend/validation/`                                                        | The C++ rule checks, and the pass that gives every name one spelling                                  |
| `ast/`                                                                        | The node shapes                                                                                       |
| `semantics/`                                                                  | `ProgramAnalysis`: the tables of structs, functions, enums and constants; types, layouts, templates   |
| `backend/wasm/module/`                                                        | One module: declarations registered, layouts, registrations, entries                                  |
| `backend/wasm/functions/`, `statements/`, `expressions/`, `memory/`, `calls/` | One function body to WAT                                                                              |
| `backend/wasm/framework/`                                                     | The runtime frame around the user functions: imports, memory, metadata, dispatch                      |
| `backend/wasm/idl/`                                                           | The contract IDL                                                                                      |
| `analyzer/`                                                                   | Source policy rules and editor queries; the build gate and the editors call it, the pipeline does not |

`compileContract` runs seven named phases. Each is reported through `options.onPhase` and timed in `CompileResult.timings`:

```text
loading qpi.h -> preprocessing -> parsing -> validating -> analyzing -> generating wasm -> assembling wasm
```

To see what a contract became, set `QINIT_DUMP_WAT=/some/file.wat` in the environment of a compile. The generated WAT is
written to that file.

## Example input

This example comes from [`edge-audit-idl.test.ts`](../packages/compiler/tests/edge/edge-audit-idl.test.ts):

```cpp
using namespace QPI;

struct CONTRACT_STATE2_TYPE {};

struct CONTRACT_STATE_TYPE : public ContractBase {
  struct StateData {
    uint64 balance;
    uint32 flags;
  };

  struct Put_input {
    uint32 tag;
    uint64 amount;
  };

  struct Put_output {
    uint8 ok;
    uint32 code;
  };

  struct Get_input {
    uint16 selector;
  };

  struct Get_output {
    uint64 amount;
  };

  PUBLIC_PROCEDURE(Put) {
    state.mut().balance = input.amount;
    output.ok = 1;
  }

  PUBLIC_FUNCTION(Get) {
    output.amount = state.get().balance;
  }

  INITIALIZE() {
    state.mut().flags = 1;
  }

  END_EPOCH() {
    state.mut().flags += 1;
  }

  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() {
    REGISTER_USER_PROCEDURE(Put, 7);
    REGISTER_USER_FUNCTION(Get, 9);
  }
};
```

With:

```ts
compileContractWithTypeScript({
    source,
    contractName: "IdlEdge",
    slot: 27,
});
```

the resulting contract metadata is:

```ts
{
  version: 5,
  name: "IdlEdge",
  slot: 27,
  state: {
    kind: "struct",
    size: 16,
    align: 8,
    format: "uint64, uint32",
    fields: [/* typed fields */]
  },
  procedures: [
    {
      name: "Put",
      inputType: 7,
      inSize: 16,
      outSize: 8,
      input: { kind: "struct", size: 16, align: 8, format: "uint32, uint64", fields: [/* typed fields */] },
      output: { kind: "struct", size: 8, align: 4, format: "uint8, uint32", fields: [/* typed fields */] }
    }
  ],
  functions: [
    {
      name: "Get",
      inputType: 9,
      inSize: 2,
      outSize: 8,
      input: { kind: "struct", size: 2, align: 2, format: "uint16", fields: [/* typed fields */] },
      output: { kind: "struct", size: 8, align: 8, format: "uint64", fields: [/* typed fields */] }
    }
  ],
  sysprocMask: 5,
  enums: [],
  logs: [],
  cheats: [],
  dependencies: []
}
```

IDL v4 identifies `BitArray` and `LinkedList` as first-class ABI types, and v5
adds `cheats`, the contract's `CC_PRINT` sites. An artifact of another version is
rejected deliberately; regenerate `qinit.idl.json` and typed clients with the
current Qinit before using them.

## 1. Public compiler entrypoint

The public function in [`index.ts`](../packages/compiler/src/index.ts) is:

```ts
export async function compileContractWithTypeScript(options: TypeScriptCompileOptions): Promise<CompileResult> {
    return compileContract(resolveOptions(options));
}
```

It is the TypeScript half of the backend pair; `buildContractWithClang()` in `@qinit/build` is the other.
`resolveOptions` reads `contractPath` when no `source` is given and derives `qpiHeader` from `corePath`, or from the
`QINIT_CORE` environment variable when neither is given, so one options object drives either backend. `compileContract` in
[`driver/compile-contract.ts`](../packages/compiler/src/driver/compile-contract.ts) is the strict form beneath
it, requiring source text and a QPI header outright.

The caller supplies source, contract name, contract slot, optional callees, and compiler options.

The returned value is:

```ts
interface CompileResult {
    wasm: Uint8Array;
    diagnostics: ParserDiagnostic[];
    idl?: ContractIdl;
    timings?: Record<string, number>;
}
```

`compileContractWithTypeScript()` does not return WAT. WAT exists temporarily inside the pipeline. `generateWasmModule()` returns WAT, then the pipeline assembles it into Wasm.

## 2. Loading core-lite's QPI definitions

Qinit must know core-lite's:

- QPI structs and typedefs.
- Templates and container implementations.
- System procedure IDs.
- LHOST import names and signatures.
- `QpiContext` layout.
- Contract index definitions.

`loadQpiHeader()` therefore calls:

```ts
assembleQpiHeader(corePath);
```

See [`driver/header.ts`](../packages/compiler/src/driver/header.ts) and [`driver/qpi/snapshot.ts`](../packages/compiler/src/driver/qpi/snapshot.ts).

### 2.1 Why core-lite contains no JSON

Core declares the ABI with C preprocessor rows, in `src/extensions/wasm/shared/abi_metadata.h`:

```cpp
#define WASM_ABI_VERSION 8u

#define WASM_SYSTEM_PROCEDURE_ROWS(X) \
    X(INITIALIZE, 0, initialize, __initializeEmpty) \
    X(BEGIN_EPOCH, 1, beginEpoch, __beginEpochEmpty) \
    /* ... */

#define WASM_LHOST_ABI_ROWS(GQ, GI, HQ, HI) \
    GQ("tick", tick, "()i") \
    HQ("transfer", transfer, w_transfer, "(iI)I") \
    /* ... */
```

Core's C++ build expands those rows directly. Core does not need JSON.

Qinit reads those rows and converts them into a TypeScript object:

```ts
{
  abiVersion: 8,
  lhost: [
    { name: "tick", params: [], results: ["i32"] },
    {
      name: "transfer",
      params: ["i32", "i64"],
      results: ["i64"]
    }
  ],
  systemProcedures: [
    { name: "INITIALIZE", id: 0, method: "initialize" }
  ],
  records: {
    AssetEntry: { /* size and field offsets, read from shared/abi_types.h */ }
  }
}
```

The version is the one at the time of writing. Core raises it whenever a host import changes.

Then `assembleQpiHeader()` inserts a generated comment into its returned string:

```text
//__QINIT_WASM_ABI__{"abiVersion":8,...}
```

That JSON exists only in Qinit's assembled in-memory header snapshot. It is not expected to exist in core's physical header files.

`embeddedWasmAbi()` in [`driver/qpi/snapshot-format.ts`](../packages/compiler/src/driver/qpi/snapshot-format.ts) reads it back:

```ts
export function embeddedWasmAbi(headers: string): WasmAbiSource {
    const line = headers.split(/\r?\n/).find((value) => value.startsWith(WASM_ABI_MARKER));
    if (!line) throw new Error("QPI headers are missing embedded core ABI metadata");
    return JSON.parse(line.slice(WASM_ABI_MARKER.length)) as WasmAbiSource;
}
```

The marker is a comment, so the C++ parser ignores it. Qinit can still extract it from the original header string before preprocessing.

### 2.2 WAMR signature conversion

In the ABI signatures:

```text
i = i32
I = i64
```

Therefore:

```cpp
GQ("tick", tick, "()i")
```

means:

```wat
(import "lhost" "tick"
  (func $lh_tick (result i32)))
```

And:

```cpp
HQ("transfer", transfer, w_transfer, "(iI)I")
```

means:

```wat
(import "lhost" "transfer"
  (func $lh_transfer
    (param i32 i64)
    (result i64)))
```

The first `i32` is a linear-memory address to an aggregate such as `QPI::id`. The second parameter and result are 64-bit amounts.

### 2.3 What `assembleQpiHeader()` returns

Conceptually, it returns one large string:

```text
QPI compiler prelude
build profile defines (the shipped node's)
protocol prelude built from network_messages/common_def.h

generated ABI JSON comment

contract index macros (from contract_core/contract_def.h)
FREEZE_FROM_TICK (from frozen_addresses.h)

pre_qpi_def.h
qpi_types.h
qpi.h
qpi_assets.h
qpi_containers.h
qpi_date_time.h
qpi_proposals.h
qpi_context.h
qpi_macros.h
qpi_proposals_impl.h
oracle interface definitions
OC interface definitions

QpiContext buffer-size constant

implementation boundary
platform/m256.h

implementation boundary
platform/random.h

implementation boundary
platform/uint128.h

implementation boundary
qpi_hash_map_impl.h

implementation boundary
qpi_collection_impl.h

implementation boundary
qpi_linked_list_impl.h

implementation boundary
contracts/math_lib.h

implementation boundary
qpi_trivial_impl.h

implementation boundary
normalized __lhost_* declarations
QpiContext wrapper implementations
```

`#pragma once` is not related to the ABI. Qinit explicitly reads each selected file once, so include guarding is not what makes this work.

## 3. Creating the reusable QPI context

`getQpiContext()` creates:

```ts
interface QpiContext {
    macros: Map<string, MacroDef>;
    lib: LibrarySymbolIndex;
}
```

It preprocesses and parses the main core headers:

```ts
const coreHeaderTu = new Parser(new Lexer(libSource).tokenize()).parseTranslationUnit();

resolveBlockScopes(coreHeaderTu.declarations);
const coreLibrary = indexLibraryDeclarations(coreHeaderTu.declarations);
```

Library bodies are lowered like contract code, so their block scopes are resolved like a contract's (section 8).

`indexLibraryDeclarations()` produces lookup tables containing:

```text
global structs
typedefs
templates
template specializations
enum values
constexpr values
QPI method bodies (every body of a name is kept, so overloads stay a list)
namespace functions and function templates (the same, a list per name)
host import declarations
namespace lookup contexts
```

It does not generate WAT. It creates the compiler's reusable representation of core's type library.

Implementation chunks are parsed separately and merged into that library. `mergeImplMethods` joins a method body from an implementation file with its declaration in the header, so the body gets the declaration's default arguments. The result is cached by the header text, so every contract does not need to reparse all core headers.

Separating declarations from implementation chunks also allows Qinit to attach real method bodies from headers such as container implementations without treating the entire assembled snapshot as one enormous translation unit.

## 4. Preprocessing user source

The pipeline constructs:

```ts
const boundary = `struct ${USER_BOUNDARY} {};`;
const source = [SCAFFOLD_MACROS, cheatMacros(mode, prefixLines), boundary, sourceWithoutLeadingBom(options.source)].join("\n");
```

`SCAFFOLD_MACROS` ([`driver/qpi/scaffold.ts`](../packages/compiler/src/driver/qpi/scaffold.ts)) replaces core's entry,
registration, log and inter-contract macros with forms this parser can read. `cheatMacros` adds the `CC_*` test macros
([cheatcodes](./cheatcodes.md)). The boundary struct must be the last line before the user's source (section 5).

It runs the preprocessor with core's macro table
([`driver/contract-frontend.ts`](../packages/compiler/src/driver/contract-frontend.ts)):

```ts
const preprocessedSource = new Preprocessor().preprocess({
    source,
    qpiHeader: "",
    contractName: options.contractName,
    contractIndex: options.slot,
    seedMacros,
});
```

`qpiHeader` is empty here because core's declarations have already been parsed into `qpiContext.lib`. The user source only needs the macro definitions from core, supplied through `seedMacros`.

The preprocessor defines contract-specific macros:

```cpp
#define CONTRACT_INDEX 27
#define IdlEdge_CONTRACT_INDEX 27
#define CONTRACT_STATE_TYPE IdlEdge
#define CONTRACT_STATE2_TYPE IdlEdge2
```

So:

```cpp
struct CONTRACT_STATE_TYPE : public ContractBase
```

becomes:

```cpp
struct IdlEdge : public ContractBase
```

### 4.1 Expanding `PUBLIC_PROCEDURE`

This:

```cpp
PUBLIC_PROCEDURE(Put) {
  state.mut().balance = input.amount;
}
```

becomes approximately:

```cpp
typedef NoData Put_locals;

static void Put(
  const QpiContextProcedureCall& qpi,
  void* state,
  Put_input& input,
  Put_output& output,
  Put_locals& locals
) {
  state.mut().balance = input.amount;
}
```

The macro is necessary because the parser needs to see a real function declaration with explicit parameter types.

### 4.2 Expanding registration macros

This:

```cpp
REGISTER_USER_PROCEDURE(Put, 7);
```

becomes approximately:

```cpp
qpi.__registerUserProcedure(
  (void*)Put,
  7,
  sizeof(Put_input),
  sizeof(Put_output),
  sizeof(Put_locals)
);
```

The compiler does not execute this call. It parses the call later to recover the ABI registration.

### 4.3 Expanding lifecycle methods

This:

```cpp
INITIALIZE() {
  state.mut().flags = 1;
}
```

becomes approximately:

```cpp
typedef NoData INITIALIZE_locals;

static void __impl_initialize(
  const QpiContextProcedureCall& qpi,
  void* state,
  NoData& input,
  NoData& output,
  void* locals
) {
  state.mut().flags = 1;
}
```

The synthetic name `__impl_initialize` is later matched with system procedure ID `0`.

## 5. Why the user-boundary struct exists

Qinit inserts:

```cpp
struct __QINIT_USER_BOUNDARY__ {};
```

The parser processes generated scaffold code before user code. Without a boundary, parser errors would refer to generated line numbers. The struct is the last generated line, so everything after it is the user's.

The boundary allows Qinit to:

- Ignore diagnostics from generated scaffolding.
- Remap line numbers back to the original source.
- Report errors against the user contract.

It has no runtime meaning and does not emit WAT.

## 6. Lexing

The lexer turns preprocessed source into tokens:

```text
kw_struct
identifier("IdlEdge")
colon
kw_public
identifier("ContractBase")
l_brace
...
```

Each token contains a source span:

```ts
{
  kind,
  text,
  span: {
    start,
    end,
    line,
    column,
  },
}
```

The lexer is needed so the parser reasons about language elements rather than individual characters. It also recognizes multiword built-in types and appends an explicit EOF token.

## 7. Parsing into an AST

The parser returns:

```ts
interface TranslationUnit {
    declarations: Declaration[];
    span: Span;
}
```

The example becomes conceptually:

```text
TranslationUnit
|- struct __QINIT_USER_BOUNDARY__
|- using namespace QPI
|- struct IdlEdge2
`- struct IdlEdge : ContractBase
   |- struct StateData
   |- struct Put_input
   |- struct Put_output
   |- struct Get_input
   |- struct Get_output
   |- typedef Put_locals
   |- function Put
   |- typedef Get_locals
   |- function Get
   |- typedef INITIALIZE_locals
   |- function __impl_initialize
   |- typedef END_EPOCH_locals
   |- function __impl_endEpoch
   `- function __registerUserFunctionsAndProcedures
```

The expression:

```cpp
output.amount = state.get().balance;
```

becomes approximately:

```ts
{
  kind: "assign",
  operator: "=",
  left: {
    kind: "member_access",
    object: {
      kind: "identifier",
      name: "output"
    },
    member: "amount"
  },
  right: {
    kind: "member_access",
    object: {
      kind: "call",
      callee: {
        kind: "member_access",
        object: {
          kind: "identifier",
          name: "state"
        },
        member: "get"
      },
      callArguments: []
    },
    member: "balance"
  }
}
```

At this point the backend can operate on structured nodes instead of source text.

## 8. Validation

`validateAndDesugar(unit)` ([`frontend/validation/`](../packages/compiler/src/frontend/validation)) runs two steps.

**Step 1: every name gets one spelling.** `resolveBlockScopes`
([`block-scope-resolver.ts`](../packages/compiler/src/frontend/validation/block-scope-resolver.ts)) walks every function
body and rewrites names:

- A local declared in an inner block is renamed apart from an outer local of the same name. One Wasm function has one
  flat set of locals, so this renaming is what makes C++ block scopes and shadowing work.
- An enum, an enumerator or a constant is written with the scope that declares it. Inside `struct Kit`, `Tone::MID`
  becomes `Kit::Tone::MID`. The lookup follows C++: the struct, its bases, the structs around it, the namespace, the
  file. `DeclaredScope` ([`declared-names.ts`](../packages/compiler/src/frontend/validation/declared-names.ts))
  collects what each scope declares.

After this step no later stage has to know about scopes. Two enums of one name in two scopes are two different names.
A diagnostic shows the name as the user wrote it (`withWrittenNames`).

**Step 2: the `Validator` checks the supported contract language.** It detects problems such as:

- Duplicate definitions: a type, a member, an enumerator, a label, a `case` label, or a name declared twice in one scope.
- Direct and mutual recursion.
- Invalid calls.
- Incorrect argument counts.
- Invalid control flow.
- Failed `static_assert` declarations.
- Invalid constant expressions.
- A write to something that cannot be written: a const object, a call that returns a value.

Recursion is rejected because contract stack and locals usage need to remain statically bounded.

This is not a complete ISO C++ semantic analyzer. It validates the C++/QPI subset that Qinit can faithfully lower. It
checks every function body: templates, later overloads, friends and methods of nested class templates included.

### 8.1 Source policy rules and the build gate

Separately from the compiler's own diagnostics, the token-based rules in
[`analyzer/source-policy.ts`](../packages/compiler/src/analyzer/source-policy.ts) describe what a QPI contract may not
write (`/`, `%`, brackets, string literals, an unqualified `div(…)`/`mod(…)`, ...). Each rule emits a `qpi/<name>`
diagnostic, usually a warning with a quick fix, so the editor and the CLI share one list.

Which of those findings fail a build is decided by one table, `BUILD_GATE_RULES` in
[`build/src/compile/build-rules.ts`](../packages/build/src/compile/build-rules.ts). Both backends, `verify` and
`integrate` call it. A row has a scope: `all` rows are protocol rules and always run; `user` rows are skipped for core's
own system contracts (`contractKind: "system"`) and can be switched off with `--no-build-rules` or
`QINIT_BUILD_RULES=off`. To add a rule: emit the diagnostic in `source-policy.ts`, add a row here, and add its code to
`USER_CONTRACT_RULES` when it should not apply to core's contracts.

## 9. The analyzing phase and `SemanticAnalyzer`

The pipeline creates:

```ts
const semanticAnalyzer = new SemanticAnalyzer();
const calleeContext = collectCalleeContext(options, qpiContext);
```

`SemanticAnalyzer` currently owns:

- Errors.
- Warnings.
- Fidelity diagnostics.
- Constant-expression evaluation.

A lot of semantic work happens later, in the backend. It works on one shared object, `ProgramAnalysis`
([`semantics/program-analysis.ts`](../packages/compiler/src/semantics/program-analysis.ts)). That object holds every
table the backend reads: structs, typedefs, templates, enums, constants, the functions of each name, the layouts
already computed. It is passed to every lowering function.

The work done there:

- Name resolution.
- Namespace lookup.
- Struct layout.
- Typedef resolution.
- Template binding.
- Overload selection (section 22).
- Address-versus-value decisions (section 17).
- What is const, and what a reference or a pointer names (section 23).

So the current architecture is:

```text
syntax AST
    |
    v
validation
    |
    v
late semantic resolution in the backend
    |
    v
typed Wasm instruction IR
```

It does not first build a completely typed C++ AST. Scalar types are worked out on demand,
when lowering needs an operand's width or signedness. `scalarInfoOf`
([`conversions.ts`](../packages/compiler/src/backend/wasm/expressions/conversions.ts)) holds the
C++ rules (literal typing, integral promotion, the usual arithmetic conversions), and resolves
every name and call through the declaration it comes from: a local, a field, a static or template
constant, a helper, a method of the object's class or of the enclosing one, an intrinsic, a cast
written as a call.

An operand those rules cannot place is not given a default width. A pointer or an aggregate has a
type that is simply not a scalar, and passes; anything else is the error
`cannot type expression [...]`, at the operand's own line and column. A line that already failed
for its own reason (an unknown identifier, an unsupported call) does not get this second message.

### 9.1 Callee context

If the contract calls another contract, Qinit needs that contract's input and output types:

```cpp
CALL_OTHER_CONTRACT_FUNCTION(QX, GetFee, input, output)
```

`calleeSources` are separately preprocessed and parsed. Their declarations can be registered under qualified names such as:

```text
QX::GetFee_input
QX::GetFee_output
```

`registerCalleeContractDeclarations` also registers the callee's own enums, constants and static functions under the
contract's name. So `QX::SomeEnum::VALUE` reads the callee's value, and a call `QX::helper(x)` picks among the callee's
static functions of that name as it would among functions at file scope (section 22). A callee's non-static functions
are reached only through the `CALL_OTHER_CONTRACT_FUNCTION` and `INVOKE_OTHER_CONTRACT_PROCEDURE` macros.

The callee's compiler-produced `ContractIdl` supplies:

- Contract slot.
- Function/procedure kind.
- Numeric input type.
- Input size.
- Output size.

Without this information Qinit could not safely allocate cross-contract buffers or call `liteCallFunction` and `liteInvokeProcedure` with the correct ABI.

## 10. Starting WAT generation

The pipeline calls:

```ts
generateWasmModule({
    translationUnit: unit,
    semanticAnalysis: semanticAnalyzer,
    contractName,
    contractSlot: slot,
    arenaSize: arenaSizeBytes,
    libraryIndex: qpi.lib,
    procedureDeclLines,
    callees,
    calleeStructs,
    calleeTranslationUnits,
    sharedMemoryBase: sharedMemoryBaseOffsetBytes,
    metadataOutput: metadata,
});
```

`generateWasmModule` ([`backend/wasm/module/module-generator.ts`](../packages/compiler/src/backend/wasm/module/module-generator.ts))
first calls `prepareContractModule` ([`module-analysis.ts`](../packages/compiler/src/backend/wasm/module/module-analysis.ts)).
That creates the shared object:

```ts
const programAnalysis = createModuleProgramAnalysis(semanticAnalysis, callees, calleeStructs);
```

Then it does sections 11 to 15 in order: it registers core library information, user declarations and callee
declarations, finds the contract struct, lays out the state, and reads and checks the registrations. Only after that
does `generateWasmModule` emit function bodies.

## 11. Registering core's library metadata

`registerLibraryMetadata(programAnalysis, libraryIndex)` copies into `ProgramAnalysis`:

```text
QPI structs
typedefs
templates
specializations
constants
enum values
QPI methods
namespace helper functions
host import declarations
```

It derives Wasm host signatures from parsed C++ declarations.

For example:

```cpp
unsigned int __lhost_tick();
```

becomes:

```wat
(import "lhost" "tick"
  (func $lh_tick (result i32)))
```

A pointer, reference, or aggregate parameter becomes `i32`, because it is represented by a linear-memory address. An eight-byte scalar becomes `i64`.

The derived signature is compared with the canonical ABI metadata extracted from core's macro rows. That prevents Qinit from compiling against one signature while WAMR registers another.

## 12. What `registerTopLevelDeclarations()` does

`registerModuleDeclarations` runs:

```ts
programAnalysis.registerTopLevelDeclarations(declarations);

for (const callee of calleeTranslationUnits ?? []) {
    programAnalysis.registerCalleeContractDeclarations(callee.contractName, callee.declarations);
}

programAnalysis.qualifyDeclarationsInScope(declarations);
```

None of this emits WAT.

`registerTopLevelDeclarations` builds the lookup tables for:

- Namespaces.
- `using namespace` directives.
- `extern "C"` blocks.
- Global structs.
- Typedefs.
- Enums.
- Constants.
- Templates.
- Template specializations.
- Inline struct methods.
- Namespace helper functions.

For this contract it registers names such as:

```text
IdlEdge
IdlEdge2
StateData
Put_input
Put_output
Get_input
Get_output
Put
Get
__impl_initialize
__impl_endEpoch
__registerUserFunctionsAndProcedures
```

This is required before emission because functions can reference declarations appearing later:

```cpp
PUBLIC_PROCEDURE(Put) {
  Helper(input.amount);
}

static void Helper(uint64 amount) {
  // ...
}
```

The backend must know about `Helper` before it starts emitting `Put`.

`registerTopLevelDeclarations()` is therefore the backend's symbol-indexing pass. Functions of one name are not collapsed here: every one is kept, and a call chooses among them later (section 22).

## 13. Finding the contract struct

`findContractStruct` searches for a struct inheriting from `ContractBase`. A struct named `CONTRACT_STATE_TYPE` also counts, and as a last resort a struct that has a nested `StateData`.

For the example:

```cpp
struct IdlEdge : public ContractBase
```

is identified as the contract.

It then collects nested declarations such as:

```text
StateData
Put_input
Put_output
Put_locals
Get_input
Get_output
Get_locals
```

## 14. Computing memory layouts

Qinit implements C/C++-style struct alignment:

```text
align field offset
place field
advance by field size
round final struct size to maximum alignment
```

The layouts are:

| Struct       | Field            | Offset | Size |
| ------------ | ---------------- | -----: | ---: |
| `StateData`  | `balance`        |      0 |    8 |
| `StateData`  | `flags`          |      8 |    4 |
| `StateData`  | trailing padding |     12 |    4 |
| `Put_input`  | `tag`            |      0 |    4 |
| `Put_input`  | padding          |      4 |    4 |
| `Put_input`  | `amount`         |      8 |    8 |
| `Put_output` | `ok`             |      0 |    1 |
| `Put_output` | padding          |      1 |    3 |
| `Put_output` | `code`           |      4 |    4 |

Therefore:

```text
sizeof(StateData) = 16
sizeof(Put_input) = 16
sizeof(Put_output) = 8
sizeof(Get_input) = 2
sizeof(Get_output) = 8
```

This is necessary because core and Wasm exchange raw bytes. If Qinit used the wrong offset, the Wasm contract would interpret the wrong memory.

## 15. Extracting registrations

After preprocessing, the registration function contains ordinary calls:

```cpp
qpi.__registerUserProcedure((void*)Put, 7, ...);
qpi.__registerUserFunction((void*)Get, 9, ...);
```

`extractRegistrations()` reads those calls and produces:

```ts
[
    {
        fnName: "Put",
        kind: 1,
        inputType: 7,
        constant: true,
        line, // the source line of the registration
        notification: false,
    },
    {
        fnName: "Get",
        kind: 0,
        inputType: 9,
        constant: true,
        line,
        notification: false,
    },
];
```

Runtime kinds are:

```text
0 = user function
1 = user procedure
2 = system procedure
3 = migration
```

The compiler verifies:

- Input type is a constant.
- Input type is in `1..65535`.
- No duplicate `(kind, inputType)` exists.
- The registered method has a body.
- Function/procedure context matches its registration.
- Input and output types exist.
- Input, output, and locals sizes fit ABI limits.

`line` is where the registration is written, for error messages. `notification` marks an oracle-reply callback, which the node dispatches and a user cannot invoke.

Registration order assigns labels:

```text
Put -> $user_0
Get -> $user_1
```

All registered labels are added before bodies are emitted so forward calls and recursive lookup can resolve consistently, even though recursive contract call cycles are rejected by validation.

## 16. Common five-pointer Wasm ABI

Every contract entry becomes:

```wat
(func $user_0
  (param $__qinit_ctx i32)
  (param $__qinit_state i32)
  (param $__qinit_in i32)
  (param $__qinit_out i32)
  (param $__qinit_locals i32)
  ;; body
)
```

The parameters are memory addresses:

```text
__qinit_ctx    -> QpiContext
__qinit_state  -> persistent StateData
__qinit_in     -> input bytes
__qinit_out    -> output bytes
__qinit_locals -> locals bytes
```

This common ABI lets core dispatch every entry uniformly. Type-specific information is represented by memory layouts and metadata instead of different Wasm signatures.

## 17. How a function body is lowered

Sections 18 to 21 follow the example. This section gives the model they share.

`emitFunction` ([`functions/function-emitter.ts`](../packages/compiler/src/backend/wasm/functions/function-emitter.ts))
turns one contract function into one Wasm function. It creates a `FunctionEmissionContext`
([`types.ts`](../packages/compiler/src/backend/wasm/types.ts)): the Wasm locals declared so far, the lines emitted so
far, the layouts of `input`, `output`, `locals` and the state, and what `this` is inside a method.

The body is walked from the top:

| What is lowered                    | Function                   | File                              |
| ---------------------------------- | -------------------------- | --------------------------------- |
| a statement                        | `emitStatement`            | `statements/statement-emitter.ts` |
| an expression read as a number     | `lowerValueExpression`     | `expressions/value-expression.ts` |
| an expression that names an object | `resolveExpressionAddress` | `memory/address-resolution.ts`    |
| a call                             | `emitCallValueIr`          | `calls/value-call.ts`             |
| the type of an expression          | `scalarInfoOf`             | `expressions/conversions.ts`      |

### 17.1 Two kinds of values

- **A number** (an integer, a `bool`, an enum) is a Wasm value. It is computed as `i64` and lives in a
  Wasm local or on the Wasm stack. A store narrows it to the width of the field.
- **An object** (a struct, an `id`, a `uint128`, an array, a container) lives in linear memory and is handled by its
  address, an `i32`. `resolveExpressionAddress` answers with the address, the type, the size and the layout, and with
  `readOnly` when the object is const.

So most lowering code asks first: does this expression have an address? If yes, it reads or writes memory there. If no,
the expression is lowered as a number.

Where a variable lives:

| Variable                             | Storage                                                  |
| ------------------------------------ | -------------------------------------------------------- |
| `state`, `input`, `output`, `locals` | memory, at one of the five entry pointers (section 16)   |
| a number declared in a body          | a Wasm local                                             |
| an object declared in a body         | a block taken from the scratch arena (`$qpiAllocLocals`) |
| a reference or a pointer variable    | a Wasm `i32` local that holds an address                 |

### 17.2 Asking must not emit

The backend often needs the type of an expression before it lowers it: to pick an overload, to choose a width. Such a
question must leave nothing behind. `askOnly` and `inspectExpressionAddress` run the question and then drop every line
and every Wasm local it produced. Without this, `list[next()] + 0` would call `next()` once for each question asked
about it.

### 17.3 Functions are compiled when first called

Registered entries, system procedures and the contract's own functions are emitted in a fixed order by
`generateWasmModule`. A library function, a method of a class and a function template are compiled the first time a
call needs them (`compileLibraryFunctionInstance`, `compileContainerMethod`). There is one Wasm function per body and
per set of template arguments, so `HashMap<id, uint64, 1024>::get` and `HashMap<id, Order, 64>::get` are two functions.
Their WAT is collected in `programAnalysis.emittedMethodOrder` and appended to the module.

## 18. Lowering `Put`

Source:

```cpp
state.mut().balance = input.amount;
```

### 18.1 Resolve the destination

`state.mut()` resolves to:

```wat
(local.get $__qinit_state)
```

`balance` is at offset `0`, so its address remains the state base. Its size is eight bytes.

### 18.2 Resolve the source

`input.amount` is at input offset `8`:

```wat
(i64.load
  (i32.add
    (local.get $__qinit_in)
    (i32.const 8)))
```

### 18.3 Emit the assignment

Because `balance` is eight bytes, assignment uses `i64.store`:

```wat
(i64.store
  (local.get $__qinit_state)
  (i64.load
    (i32.add
      (local.get $__qinit_in)
      (i32.const 8))))
```

The second statement:

```cpp
output.ok = 1;
```

stores one byte:

```wat
(i32.store8
  (local.get $__qinit_out)
  (i32.wrap_i64
    (i64.const 1)))
```

The abridged generated function is:

```wat
(func $user_0
  (param $__qinit_ctx i32)
  (param $__qinit_state i32)
  (param $__qinit_in i32)
  (param $__qinit_out i32)
  (param $__qinit_locals i32)

  (i64.store
    (local.get $__qinit_state)
    (i64.load
      (i32.add
        (local.get $__qinit_in)
        (i32.const 8))))

  (i32.store8
    (local.get $__qinit_out)
    (i32.wrap_i64
      (i64.const 1)))
)
```

Qinit uses an internal `i64` scalar value model. Storage narrows according to field size:

```text
8 bytes -> i64.store
4 bytes -> i32.store
2 bytes -> i32.store16
1 byte  -> i32.store8
```

## 19. Lowering `Get`

Source:

```cpp
output.amount = state.get().balance;
```

Both fields are eight bytes at offset zero:

```wat
(func $user_1
  (param $__qinit_ctx i32)
  (param $__qinit_state i32)
  (param $__qinit_in i32)
  (param $__qinit_out i32)
  (param $__qinit_locals i32)

  (i64.store
    (local.get $__qinit_out)
    (i64.load
      (local.get $__qinit_state)))
)
```

C++ objects and references have disappeared. They have become memory addresses, offsets, loads, and stores.

## 20. Lowering system procedures

Core metadata maps:

```text
INITIALIZE -> ID 0
END_EPOCH  -> ID 2
```

The scaffold produced:

```text
__impl_initialize
__impl_endEpoch
```

The backend maps those names to IDs and emits labels such as:

```text
$sys_0 -> INITIALIZE, ID 0
$sys_1 -> END_EPOCH, ID 2
```

Because IDs `0` and `2` are implemented:

```text
sysprocMask = (1 << 0) | (1 << 2)
            = 1 | 4
            = 5
```

`INITIALIZE` stores `flags` at state offset `8`:

```wat
(i32.store
  (i32.add
    (local.get $__qinit_state)
    (i32.const 8))
  (i32.wrap_i64
    (i64.const 1)))
```

`END_EPOCH` becomes:

```wat
(i32.store
  (i32.add
    (local.get $__qinit_state)
    (i32.const 8))
  (i32.wrap_i64
    (i64.and
      (i64.add
        (i64.extend_i32_u
          (i32.load
            (i32.add
              (local.get $__qinit_state)
              (i32.const 8))))
        (i64.const 1))
      (i64.const 0xffffffff))))
```

`flags` is a `uint32`, so the sum is cut to 32 bits, as C++ does for `+=` on that type.

## 21. QPI calls become LHOST calls

If the source contains:

```cpp
output.amount = qpi.tick();
```

core's QPI wrapper (`sdk/qpi_forwarders.h`, with the import renamed in the snapshot) is:

```cpp
unsigned int QPI::QpiContextFunctionCall::tick() const {
  return __lhost_tick();
}
```

The Wasm import is:

```wat
(import "lhost" "tick"
  (func $lh_tick (result i32)))
```

The wrapper is a method like any other. Its body is compiled once, the first time a call needs it (section 17.3):

```wat
(func $T0_QpiContextFunctionCall_tick (param $this i32) (result i64)
  (return
    (i64.and
      (i64.extend_i32_u (call $lh_tick))
      (i64.const 0xffffffff)))
  (i64.const 0))
```

and the entry calls it with the context as `this`:

```wat
(i64.store
  (local.get $__qinit_out)
  (call $T0_QpiContextFunctionCall_tick
    (local.get $__qinit_ctx)))
```

`T0` is the number of the compiled method; it depends on what the contract calls first.

For aggregate parameters such as `QPI::id`, the backend passes an `i32` address into linear memory.

This same mechanism handles calls such as:

```cpp
qpi.transfer(...);
qpi.K12(...);
qpi.getEntity(...);
qpi.issueAsset(...);
```

Scalar values travel directly as `i32` or `i64`. Aggregate inputs and outputs are materialized in linear memory and passed by address.

## 22. Which function a call means

Several functions may share one name. C++ picks one by overload resolution, and this compiler follows the same rule
for every kind of call.

### 22.1 The candidates

Every function of a name is kept. Nothing is collapsed when declarations are registered:

| Kind of function                         | Where its list lives                            |
| ---------------------------------------- | ----------------------------------------------- |
| the contract's own helper functions      | `helperOverloads`                               |
| functions at file scope                  | `libFnOverloads`, templates in `libFnTemplates` |
| static functions of a called contract    | `libFnOverloads`, under `Other::name`           |
| static methods of a struct               | the struct's own members                        |
| methods of a class or a class template   | `methodBodies`                                  |
| a body written for one template instance | `methodBodiesForInstance`                       |

Name lookup follows C++. A contract's own function hides a file-scope function or template of that name. A class that
declares a method name hides its bases' methods of that name. An operator looks in the class of each operand, the
struct around it and its namespace.

### 22.2 The ranking

Candidates are first cut by argument count, with default arguments counted. If one is left, it is taken and no
argument is typed. This keeps the WAT of a contract with no overloads unchanged.

If more are left, `rankOverloads` ([`calls/overload-ranking.ts`](../packages/compiler/src/backend/wasm/calls/overload-ranking.ts))
decides. For each argument, `conversionRank` says how well it reaches the parameter:

```text
exact  >  promotion  >  conversion  >  user-defined  >  no conversion (the candidate is dropped)
```

The winner binds no argument worse than any other candidate, and at least one better. When two bind every argument
alike, a function beats a template, and of two templates the more specialized one wins (`moreSpecialized`). Anything
still tied is the C++ error:

```text
ambiguous call to <name>
```

and a call no candidate takes is:

```text
no overload of '<name>' takes these arguments
```

What the ranking knows:

- `bool`, `bit` and each enum are types of their own. An `enum class` value reaches no other type. A plain enum
  promotes to its integer.
- A value reaches a class parameter only as that class, as a base of its class, through one constructor of the class,
  or through a conversion function of its own (`operator Asset()`). `classArgumentAddress`
  ([`memory/memory-operations.ts`](../packages/compiler/src/backend/wasm/memory/memory-operations.ts)) is the one gate
  for every argument and every store. A number never becomes the first field of a class.
- What is const takes part. Each argument is a writable object, a const object or a value (`Binding`). A `T&` takes only
  a writable object. Between `f(T&)` and `f(const T&)` the one that can write wins for a writable object. The object a
  method is called on counts as one more argument, so `at()` and `at() const` are told apart by the object.
- A template is one more candidate. `templateBindingsFor` deduces its parameters from the call, and `templateTakes`
  drops a template the call cannot be.
- An operator is a function its class or its enum declares. `chosenOperator`
  ([`expressions/operator-overload.ts`](../packages/compiler/src/backend/wasm/expressions/operator-overload.ts)) ranks
  members, non-members and operator templates as one set.

### 22.3 The type of a call

The typer (`scalarInfoOf`, section 9) asks the same chooser as the call itself (`chooseOverload`, `chooseMethod`). So
when two overloads return different types, the type of the call is the type of the one that will be called.

### 22.4 Where to read the rules as tests

Each rule above has rows in [`tests/edge/edge-audit-overloads.test.ts`](../packages/compiler/tests/edge/edge-audit-overloads.test.ts)
and [`tests/edge/edge-audit-callee-overloads.test.ts`](../packages/compiler/tests/edge/edge-audit-callee-overloads.test.ts).
A row is a small contract and the value it must give. The same source is also built with Clang, and both must agree.

## 23. Order of evaluation, references and pointers

These rules are easy to get wrong silently, so each is stated here with the function that owns it.

- **The right side of an assignment runs first.** In `list[f()] = g()`, C++ calls `g()` before `f()`. `rightSideFirst`
  ([`expressions/assignment.ts`](../packages/compiler/src/backend/wasm/expressions/assignment.ts)) evaluates the right
  side, holds the result, and only then resolves the target. This holds for `=`, for `+=` and its like, and for a
  declared `operator=`.
- **A target is evaluated once.** `list[next()] += 10` calls `next()` once (`withHeldLvalue`).
- **Only the taken arm of `c ? a : b` runs**, also when both arms are objects.
- **A class is copied as C++ copies it.** A class with a copy constructor is copied through it; any other class is
  copied byte by byte. A class taken by value is the callee's own copy (`storeInitialValue`, `bindPrivateCopies`).
- **A reference is the object.** A function that returns a reference returns an address, so `bump(box).kept = 50`
  writes `box`. A reference to const to a number stays a value.
- **A pointer has two places.** A pointer variable is a Wasm local that holds an address. A pointer kept in memory (a
  field, an element) is first loaded from where it is kept (`addressPointedAt`
  in [`memory/reference-arguments.ts`](../packages/compiler/src/backend/wasm/memory/reference-arguments.ts)).
  `ResolvedAddress.byValue` says which of the two an address is. A pointer taken by reference (`T*&`) holds where the
  caller's pointer is kept, so the callee moves the caller's pointer.
- **Const is read where an address is resolved.** A const local, an element of a const array, the target of a pointer
  to const and `this` in a const method are read-only from there on. A write through any of them is an error.

## 24. Building the runtime framework

User functions alone are not a usable core-lite contract.

Core-lite also needs:

- LHOST imports.
- Memory.
- State and context addresses.
- Registration metadata.
- System procedure metadata.
- Allocation helpers.
- QPI forwarders.
- Dispatch.
- Migration support.
- Required exports.

`emitModule()` combines these:

```ts
return [
  "(module",
  "  ;; qinit-compiler generated module",
  emitImports(spec.lhostAbi),
  /* the memory: defined and exported, or imported for a shared-memory build */,
  emitGlobals(capacity),
  emitExportList(),
  emitMemOps(),
  emitAllocators(),
  emitForwarders(...),
  emitIntrinsics(...),
  emitMetadata(...),
  spec.userFunctionsWat,
  emitDispatch(...),
  emitInitialize(),
  ")",
].join("\n");
```

The module's linear memory is conceptually:

```text
linear memory
|- 8 unused bytes (address 0 is the null pointer, so nothing a contract can point at sits there)
|- persistent StateData            $stateBase
|- QpiContext buffer (256 bytes)   $ctxBase
|- input area (64 KiB)             $ioBase
|- output area (64 KiB)
|- locals area (32 KiB)
|- temporary arena (arenaSizeBytes, 1 GiB by default)
|- state-write journal (section 28; not counted in io_size(), absent in a shared-memory build)
`- asset record scratch (one AssetEntry the host fills for the iterator accessor that asked)
```

`computeLayout` ([`framework/framework-types.ts`](../packages/compiler/src/backend/wasm/framework/framework-types.ts))
computes these addresses. For the example: `$stateBase` is 8, `$ctxBase` is 32, `$ioBase` is 288.

The framework is necessary because Wasm itself does not know anything about QPI contracts, persistent state, numeric input types, system procedures, or core-lite dispatch.

## 25. Registration metadata in WAT

For this example:

```wat
(func $reg_count (result i32)
  (i32.const 2))
```

`reg_info(0, out)` writes:

```text
inputType = 7
kind      = 1
inSize    = 16
outSize   = 8
```

`reg_info(1, out)` writes:

```text
inputType = 9
kind      = 0
inSize    = 2
outSize   = 8
```

And:

```wat
(func $reg_sysproc_mask (result i32)
  (i32.const 5))
```

The runtime can inspect the Wasm artifact without parsing C++.

The IDL is built from the same prepared module that the emitter reads (`buildContractIdl(prepared, ...)`): the same registrations and the same layouts. So the returned IDL and the emitted Wasm cannot be calculated apart.

## 26. Runtime dispatch

The dispatch signature is:

```wat
(func $dispatch
  (param $kind i32)
  (param $it i32)
  (param $inOff i32)
  (param $outOff i32)
  (param $localsOff i32))
```

`$dispatch` is the export. It forwards to `$dispatch_body`, which has the same five parameters and holds the branches.

Its arguments mean:

```text
kind      = function/procedure/system/migrate
it        = input type or system procedure ID
inOff     = input address
outOff    = output address
localsOff = locals address
```

For this contract, dispatch behaves conceptually like:

```text
if kind == 2 and it == 0:
    call INITIALIZE

if kind == 2 and it == 2:
    call END_EPOCH

if kind == 3:
    return            (this contract has no MIGRATE)

if kind == 1 and (it & 0xffff) == 7:
    call Put

if kind == 0 and (it & 0xffff) == 9:
    call Get
```

The generated `Put` branch is structurally:

```wat
(if
  (i32.and
    (i32.eq
      (i32.and
        (local.get $it)
        (i32.const 0xffff))
      (i32.const 7))
    (i32.eq
      (local.get $kind)
      (i32.const 1)))
  (then
    (call $user_0
      (global.get $ctxBase)
      (global.get $stateBase)
      (local.get $inOff)
      (local.get $outOff)
      (local.get $localsOff))
    (return)))
```

Core does not need to know the generated name `$user_0`. It calls:

```text
dispatch(kind=procedure, inputType=7, ...)
```

The numeric ABI selects the implementation.

## 27. Complete WAT shape

The complete generated WAT is approximately:

```wat
(module
  ;; Host functionality
  (import "lhost" "tick" ...)
  (import "lhost" "transfer" ...)
  (import "lhost" "k12" ...)
  ;; ...

  ;; Linear memory
  (memory (export "memory") ...)

  ;; Runtime addresses
  (global $stateBase i32 ...)
  (global $ctxBase i32 ...)
  (global $ioBase i32 ...)

  ;; Runtime exports
  (export "contract_index" (func $contract_index))
  (export "state_addr" (func $state_addr))
  (export "state_size" (func $state_size))
  (export "io_base" (func $io_base))
  (export "io_size" (func $io_size))
  (export "ctx_addr" (func $ctx_addr))
  (export "reg_count" (func $reg_count))
  (export "reg_info" (func $reg_info))
  (export "reg_sysproc_mask" (func $reg_sysproc_mask))
  (export "sysproc_locals_size" (func $sysproc_locals_size))
  (export "sysproc_in_size" (func $sysproc_in_size))
  (export "sysproc_out_size" (func $sysproc_out_size))
  (export "has_migrate" (func $has_migrate))
  (export "migrate_old_state_size" (func $migrate_old_state_size))
  (export "migrate_locals_size" (func $migrate_locals_size))
  (export "dispatch" (func $dispatch))
  (export "_initialize" (func $_initialize))

  ;; Memory/runtime helpers
  (func $setMem ...)
  (func $copyMem ...)
  (func $memeq ...)
  (func $qpiAllocLocals ... (call $lh_acquireScratch ...))

  ;; QPI forwarders
  (func $qpi_transferTyped ...)
  (func $liteCallFunction ...)

  ;; Metadata
  (func $state_size (result i32)
    (i32.const 16))

  (func $reg_count (result i32)
    (i32.const 2))

  (func $reg_sysproc_mask (result i32)
    (i32.const 5))

  ;; User entries
  (func $user_0 ...) ;; Put
  (func $user_1 ...) ;; Get

  ;; System procedures
  (func $sys_0 ...)  ;; INITIALIZE
  (func $sys_1 ...)  ;; END_EPOCH

  ;; Functions compiled on first call (helpers, methods, library functions) follow here

  ;; Numeric ABI dispatcher
  (func $dispatch ...)
  (func $dispatch_body ...)
)
```

`generateWasmModule()` returns this complete WAT string.

## 28. WAT to Wasm

Finally, the pipeline uses WABT:

```ts
const wabt = await import("wabt");
const wabtModule = await wabt.default();
const parsedModule = wabtModule.parseWat("contract.wat", wat);

parsedModule.validate();

const encoded = new Uint8Array(parsedModule.toBinary({}).buffer);
```

The binary is then rewritten to carry a state-write journal (`packages/core/src/wasm/instrument.ts`),
so a host can report what a call changed without holding a copy of the state. Every store that could
land in the contract state first saves the original bytes of the 256-byte block it overwrites. The
journal sits right past what `io_size()` reports, in a region the memory layout reserves (section 24). So
the contract keeps all of its arena, and a host that does not know the format simply runs the contract.
The clang path (`packages/build/src/compile/clang.ts`) does the same once it links.
`QINIT_NO_STATE_JOURNAL=1` builds without one;
gtest shared-memory builds skip it, since several modules share one arena there.

The walker is fail-closed: an opcode outside the portable profile — SIMD, atomics, `memory.init` —
aborts the build rather than passing through uninstrumented, so a write path can never be missed
silently. Host-side, `QINIT_STATE_DIFF=verify` runs the journal and a real snapshot diff on every
dispatch and throws when they disagree, which turns any suite into a journal validator:

```bash
QINIT_STATE_DIFF=verify bun test          # every dispatch checked against the snapshot oracle
QINIT_STATE_DIFF=snapshot bun test        # ignore the journal, diff by copying
```

Then Qinit runs:

```ts
WebAssembly.validate(wasm);
inspectWasmModule(wasm, ...);
```

These checks detect:

- Invalid Wasm instruction types.
- Missing required exports.
- Incorrect LHOST imports.
- Wrong import signatures.
- Wrong memory mode.
- Invalid lite runtime ABI shape.

The final result is:

```ts
{
  wasm,
  diagnostics,
  idl,
  timings,
}
```

## Why every layer is needed

| Layer                            | Why it exists                                                                    |
| -------------------------------- | -------------------------------------------------------------------------------- |
| `assembleQpiHeader()`            | Turns the live core checkout into one compiler-consumable snapshot.              |
| Embedded ABI JSON                | Carries core's canonical numeric/Wasm ABI without another handwritten table.     |
| QPI library parsing              | Gives the backend real QPI types, templates, constants, and method bodies.       |
| Preprocessor                     | Converts QPI macros and contract-specific names into parseable declarations.     |
| Lexer                            | Converts text into structured tokens with source positions.                      |
| Parser                           | Converts tokens into declarations, statements, and expressions.                  |
| `resolveBlockScopes()`           | Gives every local, enum and constant one spelling before any check.              |
| Validator                        | Rejects invalid or unsupported constructs before emission.                       |
| `registerTopLevelDeclarations()` | Builds symbol/type/namespace lookup tables and enables forward references.       |
| Layout computation               | Makes Wasm memory byte-compatible with native core structs.                      |
| Registration extraction          | Connects C++ method names to the numeric runtime protocol.                       |
| Overload ranking                 | Picks the function a call means, by the rules C++ uses.                          |
| Function lowering                | Converts AST expressions into typed Wasm loads, stores, calls, and control flow. |
| Framework emitter                | Adds memory, imports, metadata, helpers, and dispatch required by core-lite.     |
| WABT                             | Encodes textual WAT into binary Wasm.                                            |
| Wasm inspection                  | Confirms that the final artifact obeys the lite runtime ABI.                     |

## Shortest accurate summary

```text
1. Qinit reads core-lite and constructs a compiler snapshot.
2. It converts core's ABI macro rows into internal JSON metadata.
3. It preprocesses QPI macros into ordinary restricted C++.
4. It lexes and parses that C++ into an AST.
5. It gives every name one spelling and validates the supported contract subset.
6. It indexes declarations and computes native-compatible layouts.
7. It extracts numeric function/procedure registrations.
8. It picks each call's function by C++ overload rules and lowers C++ references and fields into Wasm memory operations.
9. It wraps user functions with imports, metadata, memory, and dispatch.
10. It returns WAT internally, then assembles it into Wasm.
```

The central idea is:

```text
Qinit first learns core's ABI and QPI type system.

Then it rewrites QPI macro-C++ into a restricted ordinary C++ AST.

Then it converts C++ objects and references into byte offsets in Wasm memory.

Finally it surrounds those lowered functions with the dispatch and metadata
protocol that core-lite expects.
```
