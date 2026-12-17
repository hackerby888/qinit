import { AstKind } from "../shared/enums";
import type { FunctionDecl, FunctionTemplateDecl, TypeSpec } from "../ast";
import { keepMethodBody } from "../semantics/declaration-index";
import { ProgramAnalysis } from "../semantics/program-analysis";
import { SemanticAnalyzer } from "../semantics/semantic-analysis";
import { Lexer } from "../frontend/lexer";
import { Parser } from "../frontend/parser";
import { Preprocessor, type MacroDef } from "../frontend/preprocessor";
import { resolveBlockScopes } from "../frontend/validation/block-scope-resolver";
import { indexLibraryDeclarations, type LibrarySymbolIndex } from "../backend/wasm/module/library-index";
import { embeddedWasmAbi, IMPL_BOUNDARY } from "./qpi/snapshot-format";
import { getQpiPrelude } from "./qpi-macros";

export interface QpiContext {
    macros: Map<string, MacroDef>;
    lib: LibrarySymbolIndex;
}

const qpiCache = new Map<string, QpiContext>();

/** Joins an impl file's method bodies to the header's. A body of a context class takes the defaults its declaration gives, and stands in for a header body of the same parameters. */
export function mergeImplMethods(coreLibrary: LibrarySymbolIndex, implLibrary: LibrarySymbolIndex): void {
    const hostBacked = implLibrary.importedFunctions.size > 0;
    const joined = new Map<unknown, FunctionTemplateDecl>();
    // the header's own names tell whether two spellings are one type (`sint8` and `signed char`, `Array` and `QPI::Array`).
    const header = new ProgramAnalysis(new SemanticAnalyzer());

    header.typedefs = coreLibrary.typedefs;
    header.templates = coreLibrary.templates;

    for (const [cls, bodies] of implLibrary.methodBodies) {
        const context = hostBacked && cls.startsWith("QpiContext");
        const declarations = context ? (coreLibrary.globalStructs.get(cls)?.members.filter((member): member is FunctionDecl => member.kind === AstKind.FUNCTION) ?? []) : [];

        for (const [name, kept] of bodies) {
            for (const definition of kept) {
                const parameters = definition.functionParameters ?? [];
                const alike = (other: { isConst?: boolean }, given: { type: TypeSpec }[]) => !other.isConst === !definition.isConst && given.length === parameters.length && given.every((parameter, index) => header.sameType(parameter.type, parameters[index].type));
                const counted = declarations.filter((member) => member.name === name && member.params.length === parameters.length);
                // the one declaration of a count is the body's (`sint64` for its `long long` is not proven here); of several, the one spelling the same parameter types.
                const declared = counted.length > 1 ? counted.find((member) => alike(member, member.params)) : counted[0];

                if (counted.length > 1 && !declared) throw new Error(`no declaration of '${cls}::${name}' spells the parameters of its body`);

                const merged = declared ? { ...definition, functionParameters: parameters.map((parameter, index) => ({ ...parameter, defaultValue: parameter.defaultValue ?? declared.params[index]?.defaultValue })) } : definition;
                const held = context ? coreLibrary.methodBodies.get(cls)?.get(name) : undefined;

                if (held) coreLibrary.methodBodies.get(cls)!.set(name, held.filter((other) => !alike(other, other.functionParameters ?? [])));

                joined.set(definition.body, merged);
                keepMethodBody(coreLibrary.methodBodies, cls, name, merged);
            }
        }
    }

    for (const [cls, methods] of implLibrary.templateMethods) {
        if (!coreLibrary.templateMethods.has(cls)) coreLibrary.templateMethods.set(cls, new Map());

        const into = coreLibrary.templateMethods.get(cls)!;
        const context = hostBacked && cls.startsWith("QpiContext");

        for (const [key, definition] of methods) if (context || !into.has(key)) into.set(key, joined.get(definition.body) ?? definition);
    }
}

export function getQpiContext(headers: string): QpiContext {
    const cached = qpiCache.get(headers);
    if (cached) return cached;

    const [mainHeaders, ...implChunks] = headers.split(IMPL_BOUNDARY);
    const { preprocessedSource: libSource, macros } = getQpiPrelude(mainHeaders);
    const coreHeaderTu = new Parser(new Lexer(libSource).tokenize()).parseTranslationUnit();
    // library bodies are lowered like contract code, so their block scopes are resolved like a contract's.
    resolveBlockScopes(coreHeaderTu.declarations);
    const coreLibrary = indexLibraryDeclarations(coreHeaderTu.declarations);
    const wasmAbi = embeddedWasmAbi(headers);
    coreLibrary.wasmAbi = wasmAbi;

    for (const implChunk of implChunks) {
        const implText = new Preprocessor().preprocess({
            source: implChunk,
            qpiHeader: "",
            contractName: "__impl__",
            contractIndex: 0,
            seedMacros: macros,
        });
        const implHeaderTu = new Parser(new Lexer(implText).tokenize()).parseTranslationUnit();
        // an impl file holds bodies only; the names they can hide are declared in the header.
        resolveBlockScopes(implHeaderTu.declarations, coreHeaderTu.declarations);
        const implLibrary = indexLibraryDeclarations(implHeaderTu.declarations, coreLibrary.namespaceUsings);
        for (const [name, definition] of implLibrary.globalStructs) if (!coreLibrary.globalStructs.has(name)) coreLibrary.globalStructs.set(name, definition);
        for (const [name, definition] of implLibrary.typedefs) if (!coreLibrary.typedefs.has(name)) coreLibrary.typedefs.set(name, definition);
        for (const [name, expression] of implLibrary.constexprInit) if (!coreLibrary.constexprInit.has(name)) coreLibrary.constexprInit.set(name, expression);
        for (const [name, type] of implLibrary.constexprType) if (!coreLibrary.constexprType.has(name)) coreLibrary.constexprType.set(name, type);
        for (const [name, value] of implLibrary.enumConst) if (!coreLibrary.enumConst.has(name)) coreLibrary.enumConst.set(name, value);
        for (const [name, size] of implLibrary.enumSize) if (!coreLibrary.enumSize.has(name)) coreLibrary.enumSize.set(name, size);
        for (const [name, type] of implLibrary.enumUnderlying) if (!coreLibrary.enumUnderlying.has(name)) coreLibrary.enumUnderlying.set(name, type);
        for (const [name, type] of implLibrary.enumConstType) if (!coreLibrary.enumConstType.has(name)) coreLibrary.enumConstType.set(name, type);
        for (const [name, declared] of implLibrary.enumNames) coreLibrary.enumNames.set(name, declared);
        for (const [name, type] of implLibrary.enumOwner) if (!coreLibrary.enumOwner.has(name)) coreLibrary.enumOwner.set(name, type);
        for (const name of implLibrary.scopedEnums) coreLibrary.scopedEnums.add(name);
        mergeImplMethods(coreLibrary, implLibrary);
        for (const [cls, bodies] of implLibrary.methodBodiesForInstance) {
            for (const [name, kept] of bodies) {
                for (const definition of kept) keepMethodBody(coreLibrary.methodBodiesForInstance, cls, name, definition);
            }
        }
        for (const [name, definition] of implLibrary.libFns) if (!coreLibrary.libFns.has(name)) coreLibrary.libFns.set(name, definition);
        for (const [name, definitions] of implLibrary.libFnOverloads) {
            const current = coreLibrary.libFnOverloads.get(name);
            if (current) current.push(...definitions);
            else coreLibrary.libFnOverloads.set(name, [...definitions]);
        }
        for (const [name, definitions] of implLibrary.libFnTemplates) {
            const current = coreLibrary.libFnTemplates.get(name);
            if (current) current.push(...definitions);
            else coreLibrary.libFnTemplates.set(name, definitions);
        }
        for (const [scope, namespaces] of implLibrary.namespaceUsings) {
            const current = coreLibrary.namespaceUsings.get(scope) ?? [];
            for (const namespace of namespaces) if (!current.includes(namespace)) current.push(namespace);
            coreLibrary.namespaceUsings.set(scope, current);
        }
        for (const [declaration, context] of implLibrary.namespaceContexts) coreLibrary.namespaceContexts.set(declaration, context);
        for (const [name, definition] of implLibrary.importedFunctions) {
            const previous = coreLibrary.importedFunctions.get(name);
            if (previous) throw new Error(`duplicate imported function '${name}' in core QPI sources`);
            coreLibrary.importedFunctions.set(name, definition);
        }
    }

    const orderedImports = new Map<string, typeof coreLibrary.importedFunctions extends Map<string, infer V> ? V : never>();
    for (const row of wasmAbi.lhost) {
        const symbol = `__lhost_${row.name}`;
        const declaration = coreLibrary.importedFunctions.get(symbol);
        if (!declaration) throw new Error(`canonical LHOST import '${row.name}' has no LH_IMPORT declaration`);
        orderedImports.set(symbol, declaration);
    }
    const extraImports = [...coreLibrary.importedFunctions.keys()].filter((name) => !orderedImports.has(name));
    if (extraImports.length) throw new Error(`LH_IMPORT declarations missing from canonical metadata: ${extraImports.join(", ")}`);
    coreLibrary.importedFunctions.clear();
    for (const [name, declaration] of orderedImports) coreLibrary.importedFunctions.set(name, declaration);

    const context = { macros, lib: coreLibrary };
    qpiCache.set(headers, context);
    return context;
}
