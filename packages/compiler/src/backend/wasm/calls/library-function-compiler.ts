import { AstKind, WatNodeType, type WatValueType } from "../../../shared/enums";
import { declaredConst, returnedBinding, takenAs, writesThroughAParameter } from "../memory/reference-arguments";
import { ProgramAnalysis } from "../../../semantics/program-analysis";
import { firstInfidelitySince } from "../../../semantics/analysis-diagnostics";
import { emitHelperFunction } from "../functions/function-emitter";
import { FunctionEmissionContext, CompiledHelperMetadata, TemplateBindings, EMPTY_TEMPLATE_BINDINGS } from "../types";
import { isAuthoritativeSymbol } from "../abi/tables";
import { deducedArgumentType } from "../expressions/conversions";
import { templateBindingsFor } from "./overload-ranking";
import type { TypeSpec, Expression, FunctionDecl, FunctionTemplateDecl } from "../../../ast";
// Compile helpers with scalar-by-value and aggregate-by-address parameters.
export function compileLibraryFunction(
    programAnalysis: ProgramAnalysis,
    name: string,
    definition?: FunctionDecl,
    cacheKey = name,
): CompiledHelperMetadata | null {
    const cached = programAnalysis.helpers.get(cacheKey);
    if (cached) return cached;
    // Resolve via namespace candidates (using-directives + lexical source). libFns are keyed by full namespace path.
    let resolvedKey = name;
    let fn = definition;
    if (!fn) {
        for (const key of programAnalysis.namespaceCandidates(name)) {
            const hit = programAnalysis.libFns.get(key);
            if (hit) {
                fn = hit;
                resolvedKey = key;
                break;
            }
        }
    }
    if (!fn || !fn.body) return null;
    const keepsConstAddresses = writesThroughAParameter(fn.params);
    const params = fn.params.map((parameter) => {
        // Pass mutable scalar references by address for write-back.
        const taken = takenAs(programAnalysis, parameter.type);
        const isConstRef = taken.kind !== AstKind.REFERENCE && parameter.type.kind === AstKind.REFERENCE && parameter.type.referentType?.kind === AstKind.CONST;
        const isPtrRef = (parameter.type.kind === AstKind.REFERENCE && !isConstRef) || parameter.type.kind === AstKind.POINTER;
        const aggregate = programAnalysis.isAggregateType(parameter.type);
        const readOnlyRef = isConstRef && !aggregate && keepsConstAddresses;
        const isAddr = isPtrRef || aggregate || readOnlyRef;
        const byValAgg = isAddr && parameter.type.kind !== AstKind.REFERENCE && parameter.type.kind !== AstKind.POINTER;
        const wasmType: WatValueType = isAddr ? WatNodeType.I32 : WatNodeType.I64;
        return {
            name: parameter.name,
            wasmType,
            isAddr,
            type: taken,
            declared: parameter.type,
            byValAgg,
            readOnlyRef,
            readOnly: declaredConst(parameter.name, parameter.type),
            defaultValue: parameter.defaultValue,
        };
    });
    const retAgg =
        !programAnalysis.isVoidType(fn.returnType) && programAnalysis.isAggregateType(fn.returnType) ? programAnalysis.sizeOfType(fn.returnType) : undefined;
    const retIsValue = !programAnalysis.isVoidType(fn.returnType) && !retAgg;
    const nameSep = resolvedKey.lastIndexOf("::");
    const authoritative = isAuthoritativeSymbol(resolvedKey);
    const lookup = programAnalysis.namespaceContextOf(fn);
    const info: CompiledHelperMetadata = {
        label: `$lib${programAnalysis.helpers.size}_${resolvedKey.replace(/[^a-zA-Z0-9]/g, "_")}`,
        params,
        retIsValue,
        retAgg,
        retRef: returnedBinding(programAnalysis, fn.returnType, programAnalysis.derefType(fn.returnType)),
        retType: programAnalysis.derefType(fn.returnType),
        sourceNamespace: nameSep >= 0 ? resolvedKey.slice(0, nameSep) : undefined,
        usingNamespaces: lookup.usingNamespaces,
    };
    programAnalysis.helpers.set(cacheKey, info); // register before emit so recursion/sibling calls resolve
    try {
        const warningBase = programAnalysis.warnings.length;
        const errorBase = programAnalysis.errors.length;
        const wat = emitHelperFunction(programAnalysis, info, fn, {
            size: 0,
            align: 1,
            fields: new Map(),
        });
        const diagnostic = authoritative ? firstInfidelitySince(programAnalysis, warningBase, errorBase) : null;
        if (diagnostic) {
            throw new Error(`authoritative body emitted a diagnostic: ${diagnostic}`);
        }
        programAnalysis.emittedMethodOrder.push(wat);
    } catch (entry: any) {
        programAnalysis.warn(`failed to compile lib fn ${resolvedKey}: ${entry.message}`, fn.span?.line ?? 0);
        programAnalysis.helpers.delete(cacheKey);
        if (authoritative) throw entry;
        return null;
    }
    return info;
}
// Deduce template bindings (T→sint64, L→4) for a free function template from the concrete types of its call-site arguments:
export function deduceLibraryFunctionBindings(
    context: FunctionEmissionContext,
    def: FunctionTemplateDecl,
    callArguments: Expression[],
    explicit: TypeSpec[] = [],
): TemplateBindings {
    const argType = (expression: Expression): TypeSpec | null => {
        let type = context.lowering.inspectExpressionAddress(context, expression)?.type ?? null;
        if (!type) {
            // A computed uint128 rvalue has no lvalue address until call lowering materializes it, but template deduction still sees its class type.
            if (context.lowering.isU128Expr(context, expression)) return { kind: AstKind.NAME, name: "uint128_t" };
            // a `uint8` argument deduces `uint8`, as in c++; widening it to 32 bits changed sizeof(T) and where the body wraps.
            type = deducedArgumentType(context, expression);
            if (!type) return null;
        }
        type = context.programAnalysis.derefType(type);
        // Resolve through the caller's template bindings so the deduced type is concrete (ProposalDataType → ProposalDataV1<false>).
        if (context.thisBind) type = context.programAnalysis.derefType(context.programAnalysis.substInBindings(type, context.thisBind));
        for (let index = 0; index < 8 && type.kind === AstKind.NAME; index++) {
            const td = context.programAnalysis.typedefs.get(type.name);
            if (!td) break;
            type = context.programAnalysis.derefType(td);
        }
        return type;
    };
    return templateBindingsFor(context.programAnalysis, def, (index) => (callArguments[index] ? argType(callArguments[index]) : null), explicit, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);
}
// Instantiate a free function template for the concrete types at a call site, emitting its wasm function.
export function compileLibraryFunctionInstance(
    context: FunctionEmissionContext,
    def: FunctionTemplateDecl,
    callArguments: Expression[],
    explicit: TypeSpec[] = [],
    authoritative = false,
    sourceKey = def.name,
): CompiledHelperMetadata | null {
    const programAnalysis = context.programAnalysis;
    const bind = deduceLibraryFunctionBindings(context, def, callArguments, explicit);
    const keyArgs = def.params
        .map((parameter) =>
            parameter.kind === AstKind.TYPE
                ? programAnalysis.typeKeyOf(
                      bind.types.get(parameter.name) ?? {
                          kind: AstKind.NAME,
                          name: parameter.name,
                      },
                  )
                : (bind.values.get(parameter.name)?.toString() ?? parameter.name),
        )
        .join(",");
    // the body's id tells same-name definitions apart when their deduced arguments coincide; a source line cannot, as two can share one.
    const key = `${def.name}@${programAnalysis.declarationId(def.body!)}<${keyArgs}>`;
    const cached = programAnalysis.helpers.get(key);
    if (cached) return cached;
    const keepsConstAddresses = writesThroughAParameter(def.functionParameters ?? []);
    const params = (def.functionParameters ?? []).map((parameter) => {
        const concrete = programAnalysis.substInBindings(takenAs(programAnalysis, parameter.type), bind);
        const aggregate = programAnalysis.isAggregateType(concrete);
        const constScalarRef = concrete.kind !== AstKind.REFERENCE && parameter.type.kind === AstKind.REFERENCE && parameter.type.referentType.kind === AstKind.CONST && !aggregate;
        const readOnlyRef = constScalarRef && keepsConstAddresses;
        const isPtrRef = parameter.type.kind === AstKind.POINTER || (parameter.type.kind === AstKind.REFERENCE && !constScalarRef);
        const isAddr = isPtrRef || aggregate || readOnlyRef;
        const byValAgg = isAddr && !isPtrRef && aggregate;
        const wasmType: WatValueType = isAddr ? WatNodeType.I32 : WatNodeType.I64;
        return {
            name: parameter.name,
            wasmType,
            isAddr,
            type: concrete,
            byValAgg,
            readOnlyRef,
            readOnly: declaredConst(parameter.name, parameter.type),
            defaultValue: parameter.defaultValue,
        };
    });
    const retT = programAnalysis.substInBindings(programAnalysis.derefType(def.returnType), bind);
    const retAgg = !programAnalysis.isVoidType(def.returnType) && programAnalysis.isAggregateType(retT) ? programAnalysis.sizeOfType(retT, bind) : undefined;
    const retIsValue = !programAnalysis.isVoidType(def.returnType) && !retAgg;
    const sourceSep = sourceKey.lastIndexOf("::");
    const lookup = programAnalysis.namespaceContextOf(def);
    const info: CompiledHelperMetadata = {
        label: `$lib${programAnalysis.helpers.size}_${key.replace(/[^a-zA-Z0-9]/g, "_")}`,
        params,
        retIsValue,
        retAgg,
        retRef: returnedBinding(programAnalysis, def.returnType, retT),
        retType: retT,
        sourceNamespace: sourceSep >= 0 ? sourceKey.slice(0, sourceSep) : undefined,
        usingNamespaces: lookup.usingNamespaces,
    };
    programAnalysis.helpers.set(key, info); // register before emit so recursive/sibling calls resolve
    try {
        const warningBase = programAnalysis.warnings.length;
        const errorBase = programAnalysis.errors.length;
        const wat = context.lowering.emitHelperFunction(programAnalysis, info, def, { size: 0, align: 1, fields: new Map() }, bind);
        const diagnostic = authoritative ? firstInfidelitySince(programAnalysis, warningBase, errorBase) : null;
        if (diagnostic) {
            throw new Error(`authoritative body emitted a diagnostic: ${diagnostic}`);
        }
        programAnalysis.emittedMethodOrder.push(wat);
    } catch (entry: any) {
        programAnalysis.warn(`failed to instantiate lib fn ${key}: ${entry.message}`, def.span?.line ?? 0);
        programAnalysis.helpers.delete(key);
        if (authoritative) throw entry;
        return null;
    }
    return info;
}
