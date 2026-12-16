import { AstKind, Binding, UnsupportedFeature, WatNodeType } from "../../../shared/enums";
import * as watIr from "../wat-ir";
import { isSignedScalarType, lowerScalarLoad, narrowCast } from "../memory/memory-operations";
import { unsignedScalar } from "../expressions/conversions";
import { FunctionEmissionContext, CompiledHelperMetadata, EMPTY_TEMPLATE_BINDINGS, ResolvedAddress } from "../types";
import { MATH_INTRINSIC_NAMES, isAuthoritativeSymbol, symbolBaseName } from "../abi/tables";
import type { TypeSpec, Expression, FunctionDecl, Span, StructDecl, FunctionTemplateDecl } from "../../../ast";
import type { TemplateBindings } from "../../../semantics/types";
import { describeShape } from "./call-shape";
import { compileLibraryFunction } from "./library-function-compiler";
import { alikeOverloads, rankOverloads, templateBindingsFor, templateTakes, type OverloadCandidate } from "./overload-ranking";
import { unsupportedError } from "../../../semantics/unsupported";
import { aheadOfExpression, bindingOf, callThenWriteBacks, takenAs, type ReferenceSpills } from "../memory/reference-arguments";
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
                if (parameter.byValAgg) return context.lowering.initialValueAddress(context, argument, context.programAnalysis.sizeOfType(parameter.type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS), parameter.type);
                return context.lowering.argAddr(
                    context,
                    argument,
                    context.programAnalysis.sizeOfType(parameter.type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS),
                    parameter.type,
                    parameter.readOnlyRef === true,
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
/** The address a call hands back when its function returns a reference: the object it names. */
export function helperReference(context: FunctionEmissionContext, info: CompiledHelperMetadata, callArguments: Expression[]): string {
    const { operands, spills } = helperCallOps(context, info, callArguments);
    // a returned reference to a number could name the slot that stands for a local during the call; one to a struct cannot.
    if (spills.size && !info.retAgg) throw new Error("a returned reference is used while a scalar local is passed by reference to the same call; keep that variable in locals or a struct");

    return callThenWriteBacks(context, `(call ${info.label}${operands ? " " + operands : ""})`, WatNodeType.I32, spills);
}
// whether some function of this name hands back a reference or a pointer. Asked before the call is looked up, since looking it up compiles the function.
function mayHandBackAddress(context: FunctionEmissionContext, name: string): boolean {
    const programAnalysis = context.programAnalysis;
    const scope = name.lastIndexOf("::");
    const owner = scope < 0 ? undefined : programAnalysis.structByName(name.slice(0, scope), context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);
    const statics = (owner?.members ?? []).filter((member): member is FunctionDecl | FunctionTemplateDecl => (member.kind === AstKind.FUNCTION || member.kind === AstKind.FUNCTION_TEMPLATE) && member.name === name.slice(scope + 2));
    // the library's own min and max are no calls here.
    const outside = MATH_INTRINSIC_NAMES.has(symbolBaseName(name)) ? [] : programAnalysis.namespaceCandidates(name, context.sourceNamespace, context.usingNamespaces).flatMap((key) => [...(programAnalysis.libFnOverloads.get(key) ?? []), ...(programAnalysis.libFnTemplates.get(key) ?? [])]);

    return [...statics, ...outside].some((declaration) => declaration.returnType.kind === AstKind.REFERENCE || declaration.returnType.kind === AstKind.POINTER) || (programAnalysis.helperOverloads.get(name) ?? []).some((helper) => helper.retRef || helper.retType?.kind === AstKind.POINTER);
}
/** A call to a function that returns a reference, as the object it names, or a pointer, as the address it holds; null for any other call. */
export function resolveReferenceCall(context: FunctionEmissionContext, expression: Expression): ResolvedAddress | null {
    if ((expression.kind !== AstKind.CALL && expression.kind !== AstKind.TEMPLATE_CALL) || expression.callee.kind !== AstKind.IDENTIFIER || !mayHandBackAddress(context, expression.callee.name)) return null;
    const call = expression as Expression & { kind: AstKind.CALL };
    const info = lookupHelper(context, call);
    // a pointer is a value, and what it holds is the address it points at.
    const pointer = !info?.retRef && info?.retType?.kind === AstKind.POINTER;
    if (!info?.retType || (!info.retRef && !pointer)) return null;
    const remembered = context.materializedCalls?.get(expression);
    if (remembered) return remembered;

    const bindings = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
    const found: ResolvedAddress = {
        // a question about the call needs no address, so its arguments are not lowered for one.
        addr: context.asking ? "" : pointer ? `(i32.wrap_i64 ${emitHelperCall(context, call, true)})` : helperReference(context, info, call.callArguments),
        type: info.retType,
        size: context.programAnalysis.sizeOfType(info.retType, bindings),
        layout: context.programAnalysis.layoutOfType(info.retType, bindings),
        readOnly: info.retRef === Binding.CONST ? `${expression.callee.name} returns a const reference` : undefined,
        byValue: pointer,
    };
    (context.materializedCalls ??= new WeakMap()).set(expression, found);
    return found;
}
// Aggregate-returning helpers allocate destination first, then pass it as the leading $ret arg.
export function emitAggHelperCall(
    context: FunctionEmissionContext,
    expression: Expression & {
        kind: AstKind.CALL;
    },
    info: CompiledHelperMetadata,
): string {
    if (info.retRef) return helperReference(context, info, expression.callArguments);
    const scratchAddress = context.lowering.allocateScratchSlot(context, info.retAgg!);
    const { operands, spills } = helperCallOps(context, info, expression.callArguments);
    context.lines.push(`    ${callThenWriteBacks(context, `(call ${info.label} ${scratchAddress}${operands ? " " + operands : ""})`, WatNodeType.VOID, spills)}`);
    return scratchAddress;
}
type TemplateOverload = OverloadCandidate & { template: FunctionTemplateDecl; bind: TemplateBindings };

function takesArgumentCount(definition: FunctionTemplateDecl, count: number): boolean {
    const parameters = definition.functionParameters ?? [];
    return count <= parameters.length && parameters.slice(count).every((parameter) => parameter.defaultValue !== undefined);
}
/** The function templates a call by name can mean, and the name they are kept under: those of the contract hide those written outside it, as its functions do. */
export function visibleTemplates(context: FunctionEmissionContext, sourceKeys: string[], memberFunctions: boolean): { key?: string; templates: FunctionTemplateDecl[]; members: boolean } {
    const key = sourceKeys.find((candidate) => context.programAnalysis.libFnTemplates.has(candidate));
    const all = (key ? context.programAnalysis.libFnTemplates.get(key) : undefined) ?? [];
    const own = all.filter((template) => context.programAnalysis.contractStruct?.members.includes(template));
    const members = memberFunctions || own.length > 0;
    return { key, templates: members ? own : all, members };
}
// each template as an overload of a call: its parameters with what the call makes of its own ones. A template the call cannot be is left out.
export function templateOverloads(context: FunctionEmissionContext, templates: FunctionTemplateDecl[], argumentTypes: (TypeSpec | null)[], explicit: TypeSpec[]): TemplateOverload[] {
    const programAnalysis = context.programAnalysis;
    const outer = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
    return templates.flatMap((template) => {
        if (explicit.length > template.params.length) return [];
        const bind = templateBindingsFor(programAnalysis, template, (index) => argumentTypes[index] ?? null, explicit, outer);
        if (!templateTakes(programAnalysis, template, bind, argumentTypes, explicit.length, outer)) return [];
        return [{ template, bind, params: (template.functionParameters ?? []).map((parameter) => ({ type: programAnalysis.substInBindings(takenAs(programAnalysis, parameter.type), bind), declared: parameter.type, defaultValue: parameter.defaultValue })) }];
    });
}
/** The overload a call means among the functions and the function templates of its name, by the rule C++ uses; null when none takes it. A call no one of them takes best is refused, unless the caller only asks. */
export function chooseOverload<Function extends OverloadCandidate>(context: FunctionEmissionContext, call: { name: string; span: Span; callArguments: Expression[] }, functions: Function[], templates: FunctionTemplateDecl[], explicit: TypeSpec[], refuse = true): Function | TemplateOverload | null {
    const argumentTypes = call.callArguments.map((argument) => context.lowering.deduceMethodArgumentType(context, argument));
    const made = templateOverloads(context, templates, argumentTypes, explicit);
    // template arguments written at the call name a template, never the function beside it.
    const offered: (Function | TemplateOverload)[] = [...(explicit.length ? [] : functions), ...made];
    const ranked = rankOverloads(context.programAnalysis, offered, argumentTypes, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS, call.callArguments.map((argument) => bindingOf(context, argument)));
    if (!ranked) return null;
    // a tie left by an argument with no type to name, or between overloads alike in every parameter type, is not ranked here; any other tie is one C++ has too.
    if (refuse && ranked.tied) {
        throw !ranked.typed || alikeOverloads(context.programAnalysis, offered, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS) ? unsupportedError(UnsupportedFeature.OVERLOAD_CHOICE, call.span, call.name) : new Error(`ambiguous call to ${call.name}`);
    }
    return ranked.candidate;
}
// Resolve a helper / lib-fn name to its (possibly just-compiled) info, or null.
export function lookupHelper(
    context: FunctionEmissionContext,
    expression: Expression & {
        kind: AstKind.CALL;
    },
): CompiledHelperMetadata | null {
    if (expression.callee.kind !== AstKind.IDENTIFIER) return null;
    // a method of the class whose body this is hides every function of its name outside the class.
    if (context.thisType?.kind === AstKind.TEMPLATE_INSTANCE && context.programAnalysis.hasInstanceMethod(context.thisType.name, expression.callee.name)) return null;
    // Match intrinsic base names before attempting source instantiation.
    const name = expression.callee.name;
    const base = symbolBaseName(name);
    const sourceKeys = context.programAnalysis.namespaceCandidates(name, context.sourceNamespace, context.usingNamespaces);
    const set = context.programAnalysis.helperOverloads.get(name) ?? [];
    const templateArguments = (expression as Expression & { templateArguments?: TypeSpec[] }).templateArguments ?? [];
    const visible = visibleTemplates(context, sourceKeys, set.length > 0);
    const call = { name, span: expression.span, callArguments: expression.callArguments };
    const made = (template: FunctionTemplateDecl) => context.lowering.compileLibraryFunctionInstance(context, template, expression.callArguments, templateArguments, isAuthoritativeSymbol(visible.key!), visible.key!);
    // a member of the contract hides every function of its name outside it. One template alone is taken as it is.
    if (visible.members) {
        const chosen = set.length || visible.templates.length > 1 ? chooseOverload(context, call, set, visible.templates, templateArguments) : { template: visible.templates[0] };
        if (!chosen) throw new Error(`no overload of '${name}' takes these arguments`);
        return "template" in chosen ? made(chosen.template) : chosen;
    }
    let info = sourceKeys.map((key) => context.programAnalysis.helpers.get(key)).find((candidate) => candidate !== undefined) ?? null;
    let template: FunctionTemplateDecl | undefined;
    let templates = visible.templates;
    if (!info) {
        let unfit = false;
        for (const sourceKey of sourceKeys) {
            const defs = context.programAnalysis.libFnOverloads.get(sourceKey);
            if (!defs?.length) continue;
            const compiled = defs
                .map((definition) => compileLibraryFunction(context.programAnalysis, sourceKey, definition, `${sourceKey}@${context.programAnalysis.declarationId(definition.body!)}`))
                .filter((candidate): candidate is CompiledHelperMetadata => candidate !== null);
            if (!compiled.length) continue;
            // the templates written beside these functions are overloads of the same call.
            const rivals = sourceKey === visible.key ? templates : [];
            if (rivals.length) templates = [];
            const chosen = chooseOverload(context, call, compiled, rivals, templateArguments);
            if (chosen && "template" in chosen) template = chosen.template;
            else info = chosen;
            if (info || template) break;
            // template arguments written at the call name no function.
            unfit ||= compiled.length + rivals.length > 1 || templateArguments.length > 0;
        }
        // several overloads of the name and none takes the call: the first one written is not the answer.
        if (unfit && !info && !template && !templates.some((definition) => takesArgumentCount(definition, expression.callArguments.length))) throw new Error(`no overload of '${name}' takes these arguments`);
    }
    if (!info && !template && !MATH_INTRINSIC_NAMES.has(base)) {
        for (const sourceKey of sourceKeys) {
            info = compileLibraryFunction(context.programAnalysis, sourceKey);
            if (info) break;
        }
    }
    if (!info && !template && templates.length) {
        // several templates of the name are overloads of the call; one alone is taken as it is.
        const chosen = templates.length > 1 ? chooseOverload(context, call, [], templates, templateArguments) : { template: templates[0] };
        if (!chosen) throw new Error(`no overload of '${name}' takes these arguments`);
        template = chosen.template;
    }
    if (template) info = made(template);
    if (!info && name.includes("::")) {
        // Qualified static member calls resolve by flattened namespace members; structByName strips qualifiers.
        const segs = name.split("::");
        const method = segs[segs.length - 1];
        const ownerName = segs.slice(0, -1).join("::");
        const boundOwner = context.thisBind?.types.get(ownerName) ?? context.thisBind?.types.get(ownerName.split("::").pop()!);
        const sd = boundOwner
            ? (context.programAnalysis.structOf(boundOwner, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS) ?? undefined)
            : context.programAnalysis.structByName(ownerName, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);
        const named = (sd?.members ?? []).filter((member): member is FunctionDecl | FunctionTemplateDecl => (member.kind === AstKind.FUNCTION || member.kind === AstKind.FUNCTION_TEMPLATE) && member.name === method && !!member.isStatic && !!member.body);
        let fn: FunctionDecl | FunctionTemplateDecl | undefined = named[0];
        if (named.length > 1) {
            // several static methods of one name, templates among them, are told apart as helpers are: by every argument.
            const chosen = chooseOverload(context, call, named.flatMap((member) => (member.kind === AstKind.FUNCTION ? [{ member, params: member.params }] : [])), named.filter((member) => member.kind === AstKind.FUNCTION_TEMPLATE), templateArguments);
            if (!chosen) throw new Error(`no overload of '${name}' takes these arguments`);
            fn = "template" in chosen ? chosen.template : chosen.member;
        }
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
                params: fn.kind === AstKind.FUNCTION_TEMPLATE ? fn.params : [],
                functionParameters: (fn.kind === AstKind.FUNCTION_TEMPLATE ? (fn.functionParameters ?? []) : fn.params).map((parameter) => ({
                    ...parameter,
                    type: qual(parameter.type),
                })),
                returnType: qual(fn.returnType),
                body: fn.body,
                isConstexpr: fn.isConstexpr,
                span: fn.span,
            };
            info = context.lowering.compileLibraryFunctionInstance(context, def, expression.callArguments, fn.kind === AstKind.FUNCTION_TEMPLATE ? templateArguments : []);
        }
    }
    return info ?? null;
}
/** The number a returned reference names, read where it stands. */
export function referencedScalar(context: FunctionEmissionContext, info: CompiledHelperMetadata, address: string): watIr.WatNode {
    return lowerScalarLoad(address, context.programAnalysis.sizeOfType(info.retType!, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS), isSignedScalarType(info.retType, context.programAnalysis));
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
    if (info.retAgg && valueWanted) throw new Error(`aggregate helper ${describeShape(expression.callee)} used as a scalar`);
    if (info.retAgg && !info.retRef) {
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
        const widened = info.retRef ? watIr.serializeWatNode(referencedScalar(context, info, call)) : info.retWasmType === WatNodeType.I32 ? `(${unsigned ? "i64.extend_i32_u" : "i64.extend_i32_s"} ${call})` : call;

        return spills.size ? aheadOfExpression(context, callThenWriteBacks(context, widened, WatNodeType.I64, spills)) : widened;
    }
    context.lines.push(`    ${callThenWriteBacks(context, info.retIsValue || info.retRef ? `(drop ${call})` : call, WatNodeType.VOID, spills)}`);
    return "";
}
