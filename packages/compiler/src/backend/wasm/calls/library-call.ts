import { AstKind, UnsupportedFeature, WatNodeType } from "../../../shared/enums";
import { narrowCast } from "../memory/memory-operations";
import { unsignedScalar } from "../expressions/conversions";
import { FunctionEmissionContext, CompiledHelperMetadata, EMPTY_TEMPLATE_BINDINGS } from "../types";
import { MATH_INTRINSIC_NAMES, isAuthoritativeSymbol, symbolBaseName } from "../abi/tables";
import type { TypeSpec, Expression, Declaration, Span, StructDecl, FunctionTemplateDecl } from "../../../ast";
import { describeShape } from "./call-shape";
import { compileLibraryFunction } from "./library-function-compiler";
import { CONVERSION_RANK, conversionRank } from "./overload-ranking";
import { unsupportedError } from "../../../semantics/unsupported";
import { aheadOfExpression, callThenWriteBacks, type ReferenceSpills } from "../memory/reference-arguments";
// Build the args for a helper call (scalar args by value, reference/aggregate args by address).
export function helperCallOps(
    context: FunctionEmissionContext,
    info: CompiledHelperMetadata,
    callArguments: Expression[],
): { operands: string; spills: ReferenceSpills } {
    const spills: ReferenceSpills = new Map();
    const operands = info.params
        .map((parameter, parameterIndex) => {
            const argument = callArguments[parameterIndex] ?? parameter.defaultValue;
            if (!argument) throw new Error(`${info.sourceNamespace ?? info.label} is missing required argument ${parameterIndex + 1}`);
            if (parameter.isAddr) {
                // a null pointer is the address 0, not the address of a slot that holds 0.
                if (argument.kind === AstKind.NULLPTR_LITERAL) return "(i32.const 0)";
                return context.lowering.argAddr(
                    context,
                    argument,
                    context.programAnalysis.sizeOfType(parameter.type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS),
                    parameter.type,
                    parameter.readOnlyRef === true,
                    true,
                    spills,
                );
            }
            const declared = context.programAnalysis.derefType(parameter.type);
            const value = narrowCast(context.lowering.emitValue(context, argument), declared.kind === AstKind.NAME ? declared.name : undefined);
            return parameter.wasmType === WatNodeType.I32 ? `(i32.wrap_i64 ${value})` : value;
        })
        .join(" ");
    return { operands, spills };
}
// Aggregate-returning helpers allocate destination first, then pass it as the leading $ret arg.
export function emitAggHelperCall(
    context: FunctionEmissionContext,
    expression: Expression & {
        kind: AstKind.CALL;
    },
    info: CompiledHelperMetadata,
): string {
    const scratchAddress = context.lowering.allocateScratchSlot(context, info.retAgg!);
    const { operands, spills } = helperCallOps(context, info, expression.callArguments);
    context.lines.push(`    ${callThenWriteBacks(context, `(call ${info.label} ${scratchAddress}${operands ? " " + operands : ""})`, WatNodeType.VOID, spills)}`);
    return scratchAddress;
}
function derivesFrom(programAnalysis: FunctionEmissionContext["programAnalysis"], derived: TypeSpec, base: TypeSpec): boolean {
    const derivedName = programAnalysis.baseTemplateName(programAnalysis.derefType(derived));
    const baseName = programAnalysis.baseTemplateName(programAnalysis.derefType(base));
    return !!derivedName && !!baseName && programAnalysis.methodOwnerNames(derivedName).includes(symbolBaseName(baseName));
}
// how one overload takes a call: the conversion rank of each argument, whether every argument binds exactly, and whether every argument's type could be named.
interface HelperFit {
    ranks: number[];
    exact: boolean;
    typed: boolean;
}
function helperFit(context: FunctionEmissionContext, candidate: CompiledHelperMetadata, callArguments: Expression[], argumentTypes: (TypeSpec | null)[]): HelperFit | null {
    const programAnalysis = context.programAnalysis;
    const templateBindings = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
    // an overload with P parameters of which D carry defaults takes P-D through P arguments, as C++ defines it.
    const firstDefault = candidate.params.findIndex((parameter) => parameter.defaultValue !== undefined);
    const required = firstDefault < 0 ? candidate.params.length : firstDefault;
    if (callArguments.length < required || callArguments.length > candidate.params.length) return null;
    const classKey = (type: TypeSpec) => programAnalysis.typeKey(programAnalysis.resolveType(programAnalysis.derefType(type), templateBindings));
    const fit: HelperFit = { ranks: [], exact: true, typed: true };
    for (let index = 0; index < callArguments.length; index++) {
        const parameterType = candidate.params[index].type;
        const argumentType = argumentTypes[index];
        if (argumentType === null) {
            // an argument with no type to name tells no overload from another.
            fit.exact = fit.typed = false;
            fit.ranks.push(CONVERSION_RANK.none);
            continue;
        }
        let rank: number = conversionRank(programAnalysis, argumentType, parameterType);
        if (programAnalysis.isAggregateType(argumentType)) {
            // a class binds best to a parameter of its own class, then to one of a base; another class is reached only if a conversion is declared, which is not looked up here.
            if (!programAnalysis.isAggregateType(parameterType)) return null;
            if (classKey(argumentType) === classKey(parameterType)) rank = CONVERSION_RANK.exact;
            else rank = derivesFrom(programAnalysis, argumentType, parameterType) ? CONVERSION_RANK.conversion : CONVERSION_RANK.userDefined;
        }
        if (rank === CONVERSION_RANK.none) fit.typed = false;
        if (rank !== CONVERSION_RANK.exact) fit.exact = false;
        fit.ranks.push(rank);
    }
    return fit;
}
// the overload of a set that best takes a call, mirroring C++ overload resolution over the types this compiler can name; null when none can take it.
export function rankHelperOverloads(context: FunctionEmissionContext, set: CompiledHelperMetadata[], callArguments: Expression[]): (HelperFit & { info: CompiledHelperMetadata; tied: boolean }) | null {
    const argumentTypes = callArguments.map((argument) => context.lowering.deduceMethodArgumentType(context, argument));
    const fits = set.flatMap((info) => {
        const fit = helperFit(context, info, callArguments, argumentTypes);
        return fit ? [{ info, ...fit }] : [];
    });
    if (!fits.length) return null;
    // C++ takes the overload that binds no argument worse than another does and at least one better; a call with no such overload is ambiguous.
    const beats = (left: number[], right: number[]) => left.every((rank, index) => rank <= right[index]) && left.some((rank, index) => rank < right[index]);
    const best = fits.find((candidate) => fits.every((other) => other === candidate || beats(candidate.ranks, other.ranks)));
    return { ...(best ?? fits[0]), tied: !best };
}
// two overloads that take a call equally well are not told apart by declaration order: the call is refused, as naming it is all a caller can add.
export function pickHelperOverload(context: FunctionEmissionContext, set: CompiledHelperMetadata[], callArguments: Expression[], call?: { name: string; span: Span }): CompiledHelperMetadata | null {
    const ranked = rankHelperOverloads(context, set, callArguments);
    if (ranked?.tied && call) throw unsupportedError(UnsupportedFeature.OVERLOAD_CHOICE, call.span, call.name);
    return ranked?.info ?? null;
}
function takesArgumentCount(definition: FunctionTemplateDecl, count: number): boolean {
    const parameters = definition.functionParameters ?? [];
    return count <= parameters.length && parameters.slice(count).every((parameter) => parameter.defaultValue !== undefined);
}
function isOwnTypeParameter(context: FunctionEmissionContext, definition: FunctionTemplateDecl, type: TypeSpec): boolean {
    const referent = context.programAnalysis.derefType(type);
    return referent.kind === AstKind.NAME && definition.params.some((parameter) => parameter.kind === AstKind.TYPE && parameter.name === referent.name);
}
// Resolve a helper / lib-fn name to its (possibly just-compiled) info, or null.
export function lookupHelper(
    context: FunctionEmissionContext,
    expression: Expression & {
        kind: AstKind.CALL;
    },
): CompiledHelperMetadata | null {
    if (expression.callee.kind !== AstKind.IDENTIFIER) return null;
    // Match intrinsic base names before attempting source instantiation.
    const name = expression.callee.name;
    const base = symbolBaseName(name);
    const sourceKeys = context.programAnalysis.namespaceCandidates(name, context.sourceNamespace, context.usingNamespaces);
    const set = context.programAnalysis.helperOverloads.get(expression.callee.name);
    const templateArguments = (expression as Expression & { templateArguments?: TypeSpec[] }).templateArguments ?? [];
    const templateKey = sourceKeys.find((key) => context.programAnalysis.libFnTemplates.has(key));
    const templates = (templateKey ? context.programAnalysis.libFnTemplates.get(templateKey) : undefined) ?? [];
    let info: CompiledHelperMetadata | null | undefined;
    if (set?.length) {
        // template arguments written at the call name a template, never the function beside it.
        const ranked = templateArguments.length ? null : rankHelperOverloads(context, set, expression.callArguments);
        if (ranked?.tied) throw unsupportedError(UnsupportedFeature.OVERLOAD_CHOICE, expression.span, name);
        const rivals = ranked && !ranked.exact ? templates.filter((definition) => takesArgumentCount(definition, expression.callArguments.length)) : [];
        if (ranked && rivals.length) {
            // a template whose parameters are all its own type parameters fits every argument exactly, which beats a function that has to convert one; any other pair is not ranked here.
            const deducedThroughout = rivals.every((definition) => (definition.functionParameters ?? []).slice(0, expression.callArguments.length).every((parameter) => isOwnTypeParameter(context, definition, parameter.type)));
            if (!ranked.typed || !deducedThroughout) throw unsupportedError(UnsupportedFeature.OVERLOAD_CHOICE, expression.span, name);
        } else info = ranked?.info;
        if (!info && !templates.some((definition) => takesArgumentCount(definition, expression.callArguments.length))) throw new Error(`no overload of '${name}' takes these arguments`);
    } else info = sourceKeys.map((key) => context.programAnalysis.helpers.get(key)).find((candidate) => candidate !== undefined);
    // a member of the contract hides every function of its name outside it, so only a name with no member overloads looks further.
    if (!info && !set?.length) {
        for (const sourceKey of sourceKeys) {
            const defs = context.programAnalysis.libFnOverloads.get(sourceKey);
            if (!defs?.length) continue;
            const compiled = defs
                .map((definition) => compileLibraryFunction(context.programAnalysis, sourceKey, definition, `${sourceKey}@${context.programAnalysis.declarationId(definition.body!)}`))
                .filter((candidate): candidate is CompiledHelperMetadata => candidate !== null);
            if (compiled.length) info = pickHelperOverload(context, compiled, expression.callArguments, { name, span: expression.span });
            if (info) break;
        }
    }
    if (!info && !set?.length && !MATH_INTRINSIC_NAMES.has(base)) {
        for (const sourceKey of sourceKeys) {
            info = compileLibraryFunction(context.programAnalysis, sourceKey);
            if (info) break;
        }
    }
    if (!info) {
        // Instantiate the namespace template whose parameters best match this call.
        if (templates.length)
            info = context.lowering.compileLibraryFunctionInstance(
                context,
                context.lowering.selectLibraryFunctionOverload(context, templates, expression.callArguments),
                expression.callArguments,
                templateArguments,
                isAuthoritativeSymbol(templateKey!),
                templateKey!,
            );
    }
    if (!info && name.includes("::")) {
        // Qualified static member calls resolve by flattened namespace members; structByName strips qualifiers.
        const segs = name.split("::");
        const method = segs[segs.length - 1];
        const ownerName = segs.slice(0, -1).join("::");
        const boundOwner = context.thisBind?.types.get(ownerName) ?? context.thisBind?.types.get(ownerName.split("::").pop()!);
        const sd = boundOwner
            ? (context.programAnalysis.structOf(boundOwner, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS) ?? undefined)
            : context.programAnalysis.structByName(ownerName, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);
        const fn = sd?.members.find(
            (
                member,
            ): member is Declaration & {
                kind: AstKind.FUNCTION;
            } => member.kind === AstKind.FUNCTION && member.name === method && member.isStatic && !!member.body,
        );
        if (sd && fn) {
            // Resolve parameter and return types against nested owner declarations.
            const nestedOf = new Map(
                sd.members
                    .filter((member): member is StructDecl => member.kind === AstKind.STRUCT && !!member.name)
                    .map((structDeclaration) => [structDeclaration.name, structDeclaration]),
            );
            const qual = (tp: TypeSpec): TypeSpec => {
                if (tp.kind === AstKind.CONST) return { ...tp, valueType: qual(tp.valueType) };
                if (tp.kind === AstKind.REFERENCE) return { ...tp, referentType: qual(tp.referentType) };
                if (tp.kind === AstKind.NAME && nestedOf.has(tp.name))
                    return {
                        kind: AstKind.INLINE_STRUCT,
                        struct: nestedOf.get(tp.name)!,
                        span: tp.span,
                    };
                return tp;
            };
            const def: FunctionTemplateDecl = {
                kind: AstKind.FUNCTION_TEMPLATE,
                name: `${sd.name}::${method}`,
                params: [],
                functionParameters: fn.params.map((parameter) => ({
                    ...parameter,
                    type: qual(parameter.type),
                })),
                returnType: qual(fn.returnType),
                body: fn.body,
                isConstexpr: fn.isConstexpr,
                span: fn.span,
            };
            info = context.lowering.compileLibraryFunctionInstance(context, def, expression.callArguments);
        }
    }
    return info ?? null;
}
export function emitHelperCall(
    context: FunctionEmissionContext,
    expression: Expression & {
        kind: AstKind.CALL;
    },
    valueWanted: boolean,
): string | null {
    const info = lookupHelper(context, expression);
    if (!info) return null;
    // an aggregate return is materialized for its effects; it has no scalar value to hand back.
    if (info.retAgg) {
        if (valueWanted) throw new Error(`aggregate helper ${describeShape(expression.callee)} used as a scalar`);
        emitAggHelperCall(context, expression, info);
        return "";
    }
    const { operands, spills } = helperCallOps(context, info, expression.callArguments);
    const call = `(call ${info.label}${operands ? " " + operands : ""})`;
    if (valueWanted) {
        if (!info.retIsValue) {
            throw new Error(`void helper ${describeShape(expression.callee)} used as a scalar`);
        }
        const unsigned = info.retType ? unsignedScalar(context.programAnalysis.derefType(info.retType)) : true;
        const widened = info.retWasmType === WatNodeType.I32 ? `(${unsigned ? "i64.extend_i32_u" : "i64.extend_i32_s"} ${call})` : call;

        return spills.size ? aheadOfExpression(context, callThenWriteBacks(context, widened, WatNodeType.I64, spills)) : widened;
    }
    context.lines.push(`    ${callThenWriteBacks(context, info.retIsValue ? `(drop ${call})` : call, WatNodeType.VOID, spills)}`);
    return "";
}
