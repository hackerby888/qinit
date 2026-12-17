import { AssignOp, AstKind, Binding, UnaryOp, UnsupportedFeature, WatNodeType } from "../../../shared/enums";
import type { Expression, Declaration, FunctionDecl, FunctionTemplateDecl, StructDecl, TypeSpec } from "../../../ast";
import * as watIr from "../wat-ir";
import { EMPTY_TEMPLATE_BINDINGS, type CompiledHelperMetadata, type FunctionEmissionContext } from "../types";
import type { ProgramAnalysis } from "../../../semantics/program-analysis";
import type { ResolvedSourceMethod, TemplateBindings } from "../../../semantics/types";
import { addrIr, isSignedScalarType, lowerScalarLoad, narrowCastIr } from "../memory/memory-operations";
import { aheadOfExpression, beforeTarget, bindingOf, callThenWriteBacks, type ReferenceSpills } from "../memory/reference-arguments";
import { compileLibraryFunction } from "../calls/library-function-compiler";
import { helperCallOps, helperReference, referencedScalar, templateOverloads } from "../calls/library-call";
import { CONVERSION_RANK, conversionRank, rankOverloads, type OverloadCandidate } from "../calls/overload-ranking";
import { declaredMethodReturn, methodReturnType, scalarStorageInfo, type CallArguments } from "./conversions";
import { unsupportedError } from "../../../semantics/unsupported";

// C++ resolves every operator through overload resolution, so the lowering asks the type what it declared: members first, then non-members at namespace scope.
// m256i is the exception — its operators are declared at namespace scope too, but their bodies are x86 intrinsics the caller substitutes for instead.

// Walk typedefs and template bindings to the type a member lookup can use — `id` to `m256i`, and a container's `KeyT` to whatever the instantiation bound.
export function concreteType(context: FunctionEmissionContext, type: TypeSpec | null | undefined): TypeSpec | null {
    let resolved: TypeSpec | null = type ?? null;

    for (let depth = 0; depth < 8 && resolved?.kind === AstKind.NAME; depth++) {
        const next: TypeSpec | undefined = context.thisBind?.types.get(resolved.name) ?? context.programAnalysis.typedefs.get(resolved.name);

        if (!next) {
            break;
        }

        resolved = next;
    }

    return resolved;
}

// A helper call's declared return type, read from the index — never through lookupHelper, which compiles the helper: typing an operand must not emit code.
function helperResultType(context: FunctionEmissionContext, expression: Expression): TypeSpec | null {
    if (expression.kind !== AstKind.CALL && expression.kind !== AstKind.TEMPLATE_CALL) {
        return null;
    }

    const callee = expression.callee;

    if (callee.kind !== AstKind.IDENTIFIER && callee.kind !== AstKind.QUALIFIED_NAME) {
        return null;
    }

    const programAnalysis = context.programAnalysis;
    // A contract's own helpers register their metadata, return type included, before any body is lowered, so this reads a value already there.
    const compiledOverloads = programAnalysis.helperOverloads.get(callee.name) ?? [];
    const compiled = compiledOverloads.length ? compiledOverloads : [programAnalysis.helpers.get(callee.name)].filter((entry) => entry !== undefined);

    if (compiled.length) {
        const returnTypes = compiled.map((entry) => entry!.retType).filter((type) => type !== undefined);

        return returnTypes.length === compiled.length && new Set(returnTypes.map((type) => programAnalysis.typeKey(type!))).size === 1 ? returnTypes[0]! : null;
    }

    for (const key of programAnalysis.namespaceCandidates(callee.name, context.sourceNamespace, context.usingNamespaces)) {
        const overloads = programAnalysis.libFnOverloads.get(key) ?? (programAnalysis.libFns.has(key) ? [programAnalysis.libFns.get(key)!] : []);

        if (overloads.length) {
            const declared = overloads.map((overload) => programAnalysis.derefType(overload.returnType));
            const distinct = new Set(declared.map((type) => programAnalysis.typeKey(type)));

            // Overloads that disagree on their return type say nothing about this call.
            return distinct.size === 1 ? declared[0] : null;
        }

        const templates = programAnalysis.libFnTemplates.get(key);

        if (templates?.length) {
            return templateResultType(context, templates[0], expression);
        }
    }

    return null;
}

// Substitute a call's explicit template arguments into the template's declared return type, so div<uint128>(a, b) reads as uint128_t.
function templateResultType(context: FunctionEmissionContext, template: FunctionTemplateDecl, expression: Expression): TypeSpec | null {
    const explicit = (expression as { templateArguments?: TypeSpec[] }).templateArguments ?? [];
    const types = new Map<string, TypeSpec>();

    template.params.forEach((parameter, index) => {
        if (parameter.kind === AstKind.TYPE && explicit[index]) {
            types.set(parameter.name, explicit[index]);
        }
    });

    if (!types.size) {
        return null;
    }

    return context.programAnalysis.substInBindings(context.programAnalysis.derefType(template.returnType), { ...EMPTY_TEMPLATE_BINDINGS, types });
}

// The class an operand belongs to, or null for a scalar or unresolved type. Rvalue shapes are read from syntax, since the address resolver would emit a call.
export function classOperandName(context: FunctionEmissionContext, expression: Expression): string | null {
    const operand = classOperandType(context, expression);
    return operand ? operand.name : null;
}

// $memeq/$m256_lt stand in for m256.h's operators, so they key on the type rather than a 32-byte size — a user struct of that width keeps its own operator.
export function isM256Operand(context: FunctionEmissionContext, expression: Expression): boolean {
    return isM256Class(classOperandName(context, expression));
}

function isM256Class(name: string | null): boolean {
    if (!name) {
        return false;
    }

    const separator = name.lastIndexOf("::");
    const unqualified = separator >= 0 ? name.slice(separator + 2) : name;

    return unqualified === "m256i" || unqualified === "id";
}

type ClassType = TypeSpec & { kind: AstKind.NAME | AstKind.TEMPLATE_INSTANCE };

/** The operator an expression spells, and its operands: `a + b`, `a += b`, `-a`, `++a`, and `a++`, which names the form that takes an int. */
export function operatorUse(expression: Expression): { name: string; operands: Expression[] } | null {
    if (expression.kind === AstKind.BINARY_OP || (expression.kind === AstKind.ASSIGN && expression.operator !== AssignOp.ASSIGN)) return { name: `operator${expression.operator}`, operands: [expression.left, expression.right] };
    // `this` is a pointer, so `*this` is never the class's own `operator*`.
    if (expression.kind === AstKind.UNARY_OP && expression.operator !== UnaryOp.ADDRESS_OF && expression.argument.kind !== AstKind.THIS) return { name: `operator${expression.operator}`, operands: [expression.argument] };
    if (expression.kind === AstKind.PREFIX_OP) return { name: `operator${expression.operator}`, operands: [expression.argument] };
    if (expression.kind === AstKind.POSTFIX_OP) return { name: `operator${expression.operator}`, operands: [expression.argument, { kind: AstKind.INT_LITERAL, value: "0", span: expression.span }] };
    return null;
}

/** The class an operand belongs to, template arguments intact: `K<uint16>` and `K<uint64>` share a name, and a body without them reads wrong widths. */
export function classOperandType(context: FunctionEmissionContext, expression: Expression): ClassType | null {
    if (expression.kind === AstKind.PAREN) {
        return classOperandType(context, expression.expression);
    }

    if (expression.kind === AstKind.C_CAST || expression.kind === AstKind.STATIC_CAST) {
        const cast = concreteType(context, expression.type);
        if (cast?.kind === AstKind.NAME && context.programAnalysis.isAggregateType(cast)) return cast;
        return classOperandType(context, expression.expression);
    }

    const use = operatorUse(expression);

    if (use) {
        const declared = concreteType(context, chosenResultType(context, use.name, use.operands));

        // the operator a class declares says what comes back: a class, or a number, which is none.
        if (declared) return (declared.kind === AstKind.NAME && context.programAnalysis.isAggregateType(declared)) || declared.kind === AstKind.TEMPLATE_INSTANCE ? (declared as ClassType) : null;
    }

    if (expression.kind === AstKind.TERNARY) {
        return classOperandType(context, expression.then) ?? classOperandType(context, expression.else_);
    }

    // A helper's declared return type, then `Type(args)` naming its class in the callee — helper first, matching emitAddress, so typing follows emission.
    const returned = concreteType(context, helperResultType(context, expression));

    if (returned?.kind === AstKind.NAME && context.programAnalysis.isAggregateType(returned)) {
        return returned;
    }

    if (returned?.kind === AstKind.TEMPLATE_INSTANCE) {
        return returned;
    }

    if (expression.kind === AstKind.CALL && expression.callee.kind === AstKind.IDENTIFIER) {
        const constructed = concreteType(context, { kind: AstKind.NAME, name: expression.callee.name });

        if (constructed?.kind === AstKind.NAME && context.programAnalysis.isAggregateType(constructed)) {
            return constructed;
        }
    }

    const node = context.lowering.inspectExpressionAddress(context, expression);
    const resolved = concreteType(context, node?.type);

    if (resolved?.kind === AstKind.NAME && context.programAnalysis.isAggregateType(resolved)) {
        return resolved;
    }

    return resolved?.kind === AstKind.TEMPLATE_INSTANCE ? resolved : null;
}

// Methods are indexed under both the qualified and unqualified name depending on where the type was declared, so a lookup tries both — QPI::DateAndTime does.
export function operatorOwner(
    programAnalysis: ProgramAnalysis,
    className: string,
    operatorName: string,
    arity: number,
    templateBindings: TemplateBindings = EMPTY_TEMPLATE_BINDINGS,
): TypeSpec | null {
    // Ask the class the name resolves to, and its bases, as member lookup does; the name-keyed table would report whatever other class shares the spelling.
    const declaration = programAnalysis.structByName(className, templateBindings);

    // The walk covers the bases, so a class inheriting every method still finds one — it runs even when the class owns none, which is when it has no entry.
    const declarer = declaration ? operatorDeclarer(programAnalysis, declaration, operatorName, arity, 0) : null;

    if (declarer) {
        return declarer;
    }

    // A class that does own methods has been asked and answered; consulting the name-keyed table now would report whatever other class shares the spelling.
    if (declaration && programAnalysis.methodsByDeclaration.has(declaration)) {
        return null;
    }

    const separator = className.lastIndexOf("::");
    const candidates = separator >= 0 ? [className, className.slice(separator + 2)] : [className];

    for (const candidate of candidates) {
        const methods = programAnalysis.templateMethods.get(candidate);

        if (methods && (methods.has(`${operatorName}/${arity}`) || methods.has(operatorName))) {
            return { kind: AstKind.NAME, name: candidate };
        }
    }

    return null;
}

/** Which class declares the operator: the one asked, or the base it inherits from — returned as the type the derived class names, so the body compiles. */
function operatorDeclarer(programAnalysis: ProgramAnalysis, declaration: StructDecl, operatorName: string, arity: number, depth: number): TypeSpec | null {
    const methods = programAnalysis.methodsByDeclaration.get(declaration);

    if (methods && (methods.has(`${operatorName}/${arity}`) || methods.has(operatorName))) {
        return { kind: AstKind.NAME, name: declaration.name };
    }

    if (depth >= 8) {
        return null;
    }

    for (const base of declaration.bases ?? []) {
        const resolvedBase = programAnalysis.resolveType(base, EMPTY_TEMPLATE_BINDINGS);
        const baseName = programAnalysis.baseTemplateName(resolvedBase);
        if (!baseName) continue;

        const baseDeclaration = programAnalysis.structByName(baseName, EMPTY_TEMPLATE_BINDINGS);

        if (baseDeclaration) {
            // A plain base's methods reach the derived class through the owner-name walk, so the class asked stays the target; only a template base names one.
            if (operatorDeclarer(programAnalysis, baseDeclaration, operatorName, arity, depth + 1)) {
                return { kind: AstKind.NAME, name: declaration.name };
            }
            continue;
        }

        // A base that is a class template has no struct declaration behind its name: members index under the template's name, arguments live in the base type.
        const templateMethods = programAnalysis.templateMethods.get(baseName);
        if (templateMethods && (templateMethods.has(`${operatorName}/${arity}`) || templateMethods.has(operatorName))) {
            return resolvedBase;
        }
    }

    return null;
}

// Emit a call to the operator body the class declared. Mirrors sourceU128Result, which is the same call for one hardcoded type.
function callOperator(
    context: FunctionEmissionContext,
    ownerType: TypeSpec & { kind: AstKind.NAME | AstKind.TEMPLATE_INSTANCE },
    operatorName: string,
    self: Expression,
    operands: Expression[],
): {
    node: watIr.WatNode | null;
    aggregate: boolean;
    referent?: TypeSpec;
} | null {
    const selfAddress = context.lowering.emitAddress(context, self);

    if (!selfAddress) {
        return null;
    }

    const owner: TypeSpec & {
        kind: AstKind.TEMPLATE_INSTANCE;
    } = ownerType.kind === AstKind.TEMPLATE_INSTANCE ? ownerType : { kind: AstKind.TEMPLATE_INSTANCE, name: ownerType.name, callArguments: [] };
    const compiled = context.lowering.callCompiled(context, owner, operatorName, selfAddress, operands, [], undefined, bindingOf(context, self) === Binding.CONST);

    if (!compiled) {
        return null;
    }

    return { node: compiledCallResult(context, compiled, `${owner.name}::${operatorName}`), aggregate: !!compiled.retDest, referent: compiled.cm.retKind === WatNodeType.I32 ? compiled.cm.retType : undefined };
}

// The class an operator is resolved on, or null when the operand has none.
function operatorTarget(context: FunctionEmissionContext, operatorName: string, leftClass: ClassType | null, arity: number): ClassType | null {
    if (!leftClass) return null;

    // The operator may be declared on a base, or under the unqualified spelling of a namespaced class; the operand keeps its own arguments either way.
    const owner = operatorOwner(context.programAnalysis, leftClass.name, operatorName, arity, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);
    if (!owner) return null;

    // A template base answers with its own instantiation; a plain answer naming the operand's own class gives the operand back, so its arguments survive.
    if (owner.kind === AstKind.TEMPLATE_INSTANCE) return owner;
    if (owner.kind !== AstKind.NAME) return null;

    return owner.name === leftClass.name ? leftClass : owner;
}

/** The address of an overloaded operator's result, for a body that hands back a class or a reference; null when no candidate applies or the result is a number. */
export function overloadedOperatorAddress(context: FunctionEmissionContext, operatorName: string, operands: Expression[]): string | null {
    const { owner, free, operands: taken } = chosenOperator(context, operatorName, operands);

    if (owner) {
        const called = callOperator(context, owner, operatorName, operands[0], operands.slice(1));

        return (called?.aggregate || called?.referent) && called.node ? watIr.serializeWatNode(called.node) : null;
    }

    const info = free ? compiledFreeOperator(context, free, taken) : null;

    return info?.retRef ? helperReference(context, info, taken) : info?.retAgg ? emitFreeOperatorCall(context, info, taken) : null;
}

/** Turn a callCompiled result into the value node its return kind implies. */
export function compiledCallResult(
    context: FunctionEmissionContext,
    compiled: {
        call: string;
        cm: {
            retKind: WatNodeType;
        };
        retDest?: string;
        readsBack?: boolean;
    },
    label: string,
): watIr.WatNode | null {
    if (compiled.retDest) {
        context.lines.push(`    ${compiled.call}`);
        return watIr.rawWatNode(compiled.retDest, WatNodeType.I32, `${label} aggregate result`);
    }

    if (compiled.cm.retKind === WatNodeType.I64) {
        return watIr.rawWatNode(compiled.readsBack ? aheadOfExpression(context, compiled.call) : compiled.call, WatNodeType.I64, `${label} scalar result`);
    }

    if (compiled.cm.retKind === WatNodeType.I32) {
        return watIr.rawWatNode(compiled.call, WatNodeType.I32, `${label} reference result`);
    }

    context.lines.push(`    ${compiled.call}`);
    return null;
}

// The rewritten candidate is formed only for a bool-returning operator==; Clang rejects the rewrite otherwise, so accepting it would compile what won't build.
function equalityReturnsBool(context: FunctionEmissionContext, className: string | null): boolean {
    if (!className) {
        return false;
    }

    const declaration = context.programAnalysis.structByName(className, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);
    const owned = declaration ? context.programAnalysis.methodsByDeclaration.get(declaration) : undefined;
    const definition = (owned ?? context.programAnalysis.templateMethods.get(className))?.get("operator==/1");
    const returned = definition ? context.programAnalysis.derefType(definition.returnType) : null;

    return returned?.kind === AstKind.NAME && returned.name === "bool";
}

/** Lower `left <op> right` through the operator the operand's class declares; null when no candidate applies, leaving the caller to fall back or report.
 *  Operands must already be lvalues: asking a call's type materializes it, which left HashFunc::hash unresolvable in QUtil. */
/** Whether a declared parameter accepts an operand of this class, comparing resolved types so a typedef (`id` for `m256i`) matches. Scalars carry no class. */
function parameterAccepts(context: FunctionEmissionContext, parameterType: TypeSpec, operandClass: string | null): boolean {
    const declared = concreteType(context, context.programAnalysis.derefType(parameterType));

    if (declared?.kind !== AstKind.NAME) {
        return false;
    }

    if (!operandClass) {
        return !context.programAnalysis.isAggregateType(declared);
    }

    const operand = concreteType(context, { kind: AstKind.NAME, name: operandClass });

    return operand !== null && context.programAnalysis.sameType(declared, operand);
}

// a non-member operator as a candidate: the operand types it takes and what it hands back, a template's own names bound by the operands.
interface FreeOperator extends OverloadCandidate {
    key: string;
    returnType: TypeSpec;
    declaration?: FunctionDecl;
    owner?: StructDecl;
}

export interface ChosenOperator {
    name: string;
    owner: ClassType | null;
    free: FreeOperator | null;
    operands: Expression[]; // in the order the function takes them
}

// the operators C++ also gives two values of one enum, whatever is declared.
const COMPARISONS = new Set(["==", "!=", "<", ">", "<=", ">="].map((operator) => `operator${operator}`));

const enumOperatorsCache = new WeakMap<ProgramAnalysis, Set<string>>();

// the names of the non-member operators that may take an enum: for any other name an operand is not even typed.
function enumOperators(programAnalysis: ProgramAnalysis): Set<string> {
    let names = enumOperatorsCache.get(programAnalysis);

    if (!names) {
        const friends = [...programAnalysis.globalStructs.values(), ...programAnalysis.nested.values()].flatMap((struct) => struct.members.flatMap((member) => (member.kind === AstKind.FRIEND ? [member.declaration] : [])));
        const takesEnum = (declaration: Declaration) => {
            const parameters = declaration.kind === AstKind.FUNCTION ? declaration.params : declaration.kind === AstKind.FUNCTION_TEMPLATE ? (declaration.functionParameters ?? []) : [];
            const ownTypes = declaration.kind === AstKind.FUNCTION_TEMPLATE ? declaration.params.map((parameter) => parameter.name) : [];

            return parameters.some((parameter) => {
                const type = programAnalysis.derefType(parameter.type);

                return programAnalysis.enumOf(type) !== null || (type.kind === AstKind.NAME && ownTypes.includes(type.name));
            });
        };

        names = new Set([...friends, ...[...programAnalysis.libFnOverloads.values()].flat(), ...[...programAnalysis.libFnTemplates.values()].flat()].filter(takesEnum).map((declaration) => (declaration as FunctionDecl).name));
        enumOperatorsCache.set(programAnalysis, names);
    }

    return names;
}

// the enum an operand is a value of, or null. Emits nothing.
function enumOperandName(context: FunctionEmissionContext, expression: Expression): string | null {
    const type = context.lowering.deduceMethodArgumentType(context, expression);

    return type ? (context.programAnalysis.enumOf(type)?.name ?? null) : null;
}

// the structs whose friends an operand brings into the lookup: its class and the struct right around it, or the struct that declares its enum.
function friendOwners(context: FunctionEmissionContext, typeName: string, isEnum: boolean): StructDecl[] {
    if (isEnum) return context.programAnalysis.enumDeclarers(typeName);

    const declared = context.programAnalysis.structByName(typeName, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);

    return [declared, declared && context.programAnalysis.structParent.get(declared)].filter((owner) => owner !== undefined);
}

// the names a non-member operator may be kept under: what the call sees, then the namespace each operand's type is written in.
function operatorKeys(context: FunctionEmissionContext, operatorName: string, typeNames: Array<string | null>): string[] {
    const keys = context.programAnalysis.namespaceCandidates(operatorName, context.sourceNamespace, context.usingNamespaces);

    for (const typeName of typeNames) {
        let scope = typeName?.slice(0, Math.max(typeName.lastIndexOf("::"), 0));

        while (scope && context.programAnalysis.structByName(scope, EMPTY_TEMPLATE_BINDINGS)) scope = scope.slice(0, Math.max(scope.lastIndexOf("::"), 0));
        if (scope) keys.push(`${scope}::${operatorName}`);
    }

    return [...new Set(keys)];
}

/** A non-member operator at namespace scope — the only way to give a comparison to a type you do not own; keys and lowering reuse the free-call path.
 *  Candidates are first filtered by the class of each operand: `operator==` is declared many times, and ranking them all answers a two-word struct with a 32-byte compare.
 *  Several that take operands of these classes are then ranked on every operand, as a function call is. A template of the operator is one more of them. */
function freeOperatorDeclaration(context: FunctionEmissionContext, operatorName: string, operands: Expression[], classes: Array<ClassType | null>, negated: boolean): FreeOperator | null {
    const programAnalysis = context.programAnalysis;
    const operandClasses = classes.map((operand) => operand?.name ?? null);
    const forEnums = enumOperators(programAnalysis).has(operatorName);
    const enums = operands.map((operand, index) => (classes[index] || !forEnums ? null : enumOperandName(context, operand)));
    const typeNames = operandClasses.map((name, index) => name ?? enums[index]);
    const accepted: FreeOperator[] = [];
    const templates = new Map<FunctionTemplateDecl, { key: string; owner?: StructDecl }>();
    const offer = (template: FunctionTemplateDecl, key: string, owner?: StructDecl) => {
        if (template.body) templates.set(template, { key, owner });
    };

    // Only an operand of a class or an enum can name a user-declared operator; any other expression is the built-in.
    if (!typeNames.some((name) => name !== null)) {
        return null;
    }

    // m256.h declares its operators at namespace scope too, but their bodies are x86 intrinsics this backend substitutes for, so claiming one answers nothing.
    if (operandClasses.some(isM256Class)) {
        return null;
    }

    for (const key of operatorKeys(context, operatorName, typeNames)) {
        const declarations = programAnalysis.libFnOverloads.get(key) ?? (programAnalysis.libFns.has(key) ? [programAnalysis.libFns.get(key)!] : []);

        for (const declaration of declarations) {
            if (declaration.params.length !== operands.length) {
                continue;
            }

            if (declaration.params.every((parameter, index) => parameterAccepts(context, parameter.type, operandClasses[index]))) {
                accepted.push({ key, declaration, params: declaration.params, returnType: declaration.returnType });
            }
        }

        for (const template of programAnalysis.libFnTemplates.get(key) ?? []) offer(template, key);
    }

    // A `friend` operator is written inside the class but is still a non-member: it takes both operands as arguments and has no `this`.
    for (const owner of new Set(typeNames.flatMap((name, index) => (name ? friendOwners(context, name, !operandClasses[index]) : [])))) {
        for (const member of owner.members) {
            if (member.kind === AstKind.FRIEND && member.declaration.kind === AstKind.FUNCTION_TEMPLATE && member.declaration.name === operatorName) offer(member.declaration, `${owner.name}::${operatorName}`, owner);

            if (member.kind !== AstKind.FRIEND || member.declaration.kind !== AstKind.FUNCTION) {
                continue;
            }

            const declaration = member.declaration;

            if (declaration.name !== operatorName || declaration.params.length !== operands.length || !declaration.body) {
                continue;
            }

            if (declaration.params.every((parameter, index) => parameterAccepts(context, parameter.type, operandClasses[index]))) {
                accepted.push({ key: `${owner.name}::${operatorName}`, declaration, owner, params: declaration.params, returnType: declaration.returnType });
            }
        }
    }

    // a lone function is taken as it is, but for an enum: a number does not reach an enum, nor one enum another.
    if (!templates.size && (!accepted.length || (accepted.length === 1 && enums.every((name) => name === null)))) return accepted[0] ?? null;

    const argumentTypes = operands.map((operand) => context.lowering.deduceMethodArgumentType(context, operand));
    // each template the operands can be, as stage 10 offers one to a call by name.
    const made = templateOverloads(context, [...templates.keys()], argumentTypes, []).map((overload): FreeOperator => ({ ...templates.get(overload.template)!, template: overload.template, params: overload.params, returnType: programAnalysis.substInBindings(overload.template.returnType, overload.bind) }));

    // two values of one enum have a built-in comparison beside the declared ones, which a function that takes the two by value hides.
    const takesValues = (candidate: FreeOperator) => candidate.params.every((parameter) => parameter.type.kind !== AstKind.REFERENCE && programAnalysis.enumOf(parameter.type) !== null);
    const compared = COMPARISONS.has(operatorName) && enums.every((name, index) => name !== null && argumentTypes[index] !== null && conversionRank(programAnalysis, argumentTypes[0]!, argumentTypes[index]!) === CONVERSION_RANK.exact) && !accepted.some(takesValues);
    const builtIn: OverloadCandidate[] = compared ? [{ params: argumentTypes.map((type) => ({ type: type! })) }] : [];
    const ranked = rankOverloads<OverloadCandidate>(programAnalysis, [...accepted, ...made, ...builtIn], argumentTypes, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS, operands.map((operand) => bindingOf(context, operand)));

    // `!=` is the built-in one before it is an equality turned round.
    if (!ranked || ranked.candidate === builtIn[0] || (ranked.tied && negated)) return null;
    if (ranked.tied) throw unsupportedError(UnsupportedFeature.OVERLOAD_CHOICE, operands[0].span, operatorName);

    return ranked.candidate as FreeOperator;
}

// whether an `operator!=` with the parameters of this `operator==` stands at namespace scope, which keeps C++20 from turning the operands of the equality round.
function hasUnequalTwin(context: FunctionEmissionContext, equality: FreeOperator): boolean {
    const programAnalysis = context.programAnalysis;
    const written = (parameters: { type: TypeSpec }[]) => parameters.map((parameter) => `${parameter.type.kind} ${programAnalysis.typeKey(programAnalysis.derefType(parameter.type))}`).join();
    const own = equality.template?.functionParameters ?? equality.declaration!.params;
    const types = own.map((parameter) => programAnalysis.derefType(parameter.type));
    const beside = operatorKeys(context, "operator!=", types.map((type) => (type.kind === AstKind.NAME ? type.name : null))).flatMap((key) => [...(programAnalysis.libFnOverloads.get(key) ?? []).map((declaration) => declaration.params), ...(programAnalysis.libFnTemplates.get(key) ?? []).map((template) => template.functionParameters ?? [])]);

    return beside.some((parameters) => written(parameters) === written(own));
}

// the non-member operator for these operands, and the order it takes them in: C++20 offers `a == b` to a function that takes the two the other way round as well.
function freeOperator(context: FunctionEmissionContext, operatorName: string, operands: Expression[], classes: Array<ClassType | null>, negated = false): { free: FreeOperator | null; operands: Expression[] } {
    const free = freeOperatorDeclaration(context, operatorName, operands, classes, negated);
    if (free || operatorName !== "operator==") return { free, operands };

    const turned = [...operands].reverse();
    const found = freeOperatorDeclaration(context, operatorName, turned, [...classes].reverse(), negated);

    return found && !hasUnequalTwin(context, found) ? { free: found, operands: turned } : { free: null, operands };
}

/** The function a use of an operator names: a member of the left operand's class, or a non-member. C++ ranks the two kinds as one overload set. Neither leaves the built-in operator. Emits nothing. */
export function chosenOperator(context: FunctionEmissionContext, operatorName: string, operands: Expression[]): ChosenOperator {
    // a chain asks for its inner operators again at every level, so what was chosen is kept until the outermost question is answered.
    const outer = context.chosenOperators;
    const known = outer?.get(operands[0]);
    if (known?.name === operatorName) return known;

    const chosen = outer ?? (context.chosenOperators = new Map());

    try {
        const choice = { name: operatorName, ...chooseOperator(context, operatorName, operands) };
        chosen.set(operands[0], choice);
        return choice;
    } finally {
        context.chosenOperators = outer;
    }
}

function chooseOperator(context: FunctionEmissionContext, operatorName: string, operands: Expression[]): Omit<ChosenOperator, "name"> {
    const programAnalysis = context.programAnalysis;
    const classes = operands.map((operand) => classOperandType(context, operand));
    const named = operatorTarget(context, operatorName, classes[0], operands.length - 1);
    let offered: ResolvedSourceMethod[] = [];
    const only = named ? programAnalysis.resolveSourceMethodDefinition(named.name, named.kind === AstKind.TEMPLATE_INSTANCE ? named.callArguments : [], operatorName, operands.length - 1, (viable) => (offered = viable)[0]) : null;
    // one name spells two operators (`-a` and `a - b`, `++a` and `a++`): a member is one only when a body takes this many operands.
    const bodies = (offered.length ? offered : only ? [only] : []).filter((method) => {
        const parameters = method.definition.functionParameters ?? [];
        const firstDefault = parameters.findIndex((parameter) => parameter.defaultValue !== undefined);

        return operands.length - 1 <= parameters.length && operands.length - 1 >= (firstDefault < 0 ? parameters.length : firstDefault);
    });
    const owner = bodies.length ? named : null;

    if (!owner) return { owner, ...freeOperator(context, operatorName, operands, classes) };

    const free = freeOperatorDeclaration(context, operatorName, operands, classes, false);

    if (!free) return { owner, free, operands };

    // a member takes its object as one more operand, of its own class: by a reference that can write, a const member by one to const.
    const selfReference = (of: TypeSpec, isConst: boolean): TypeSpec => ({ kind: AstKind.REFERENCE, referentType: isConst ? { kind: AstKind.CONST, valueType: of } : of });
    const members = bodies.map((method) => ({
        free: false,
        params: [{ type: owner as TypeSpec, declared: selfReference(owner, !!method.definition.isConst) }, ...(method.definition.functionParameters ?? []).map((parameter) => ({ type: programAnalysis.substInBindings(programAnalysis.derefType(parameter.type), method.ownerBindings), declared: parameter.type, defaultValue: parameter.defaultValue }))],
    }));
    const ranked = rankOverloads(programAnalysis, [{ free: true, params: free.params }, ...members], operands.map((operand) => context.lowering.deduceMethodArgumentType(context, operand)), context.thisBind ?? EMPTY_TEMPLATE_BINDINGS, operands.map((operand) => bindingOf(context, operand)));

    // a tie stays with the member, as before; clang refuses that contract.
    return ranked && !ranked.tied && ranked.candidate.free ? { owner: null, free, operands } : { owner, free: null, operands };
}

/** How the object an operator's result names may be used, when the chosen operator returns a reference; null for a value and for a built-in operator. Emits nothing. */
export function operatorBinding(context: FunctionEmissionContext, expression: Expression): Binding | null {
    const use = operatorUse(expression);
    if (!use) return null;

    const { owner, free } = chosenOperator(context, use.name, use.operands);
    const declared = free ? free.returnType : owner ? declaredMethodReturn(context.programAnalysis, owner, use.name, use.operands.length - 1, operatorArguments(context, use.operands)) : null;

    return declared?.kind !== AstKind.REFERENCE ? null : declared.referentType.kind === AstKind.CONST ? Binding.CONST : Binding.OBJECT;
}

// a member operator's arguments: every operand but the object itself.
function operatorArguments(context: FunctionEmissionContext, operands: Expression[]): CallArguments {
    const given = operands.slice(1);

    return { types: () => given.map((operand) => context.lowering.deduceMethodArgumentType(context, operand)), explicit: [], bindings: () => given.map((operand) => bindingOf(context, operand)), constObject: () => bindingOf(context, operands[0]) === Binding.CONST };
}

// what the chosen operator declares it hands back, a reference read through; null when the built-in applies.
function chosenResultType(context: FunctionEmissionContext, operatorName: string, operands: Expression[]): TypeSpec | null {
    const { owner, free } = chosenOperator(context, operatorName, operands);

    if (free) return context.programAnalysis.derefType(free.returnType);
    if (!owner) return null;

    return methodReturnType(context.programAnalysis, owner, operatorName, operands.length - 1, operatorArguments(context, operands));
}

/** The type an expression has when an operator a class declares takes it; null when the built-in operator applies. Emits nothing. */
export function operatorResultType(context: FunctionEmissionContext, expression: Expression): TypeSpec | null {
    if (expression.kind === AstKind.PAREN) return operatorResultType(context, expression.expression);
    const use = operatorUse(expression);

    return use ? chosenResultType(context, use.name, use.operands) : null;
}

// Whether the non-member equality chosen for these operands yields a bool or, as clang extends the rule, another number: only then is `!=` that equality turned round.
function freeEqualityReturnsBool(context: FunctionEmissionContext, operands: Expression[]): boolean {
    const found = freeOperator(context, "operator==", operands, operands.map((operand) => classOperandType(context, operand)), true).free;
    const returned = found ? context.programAnalysis.derefType(found.returnType) : null;
    const number = returned ? scalarStorageInfo(context.programAnalysis, returned) : null;

    return number !== null && number.own !== "bit";
}

// The library compiler takes a free function; a friend already is one, so this only restates it in the shape that path expects.
function friendDefinition(name: string, declaration: FunctionDecl): FunctionTemplateDecl {
    return {
        kind: AstKind.FUNCTION_TEMPLATE,
        name,
        params: [],
        functionParameters: declaration.params,
        returnType: declaration.returnType,
        body: declaration.body,
        isConstexpr: declaration.isConstexpr,
        span: declaration.span,
    } as FunctionTemplateDecl;
}

// The operands as the call's arguments: an aggregate parameter takes an address, a scalar one the value narrowed to its declared width, as an ordinary call.
function operatorArgumentNodes(context: FunctionEmissionContext, info: CompiledHelperMetadata, operands: Expression[], spills: ReferenceSpills): watIr.WatNode[] {
    return info.params.map((parameter, index) => {
        const argument = operands[index];

        if (parameter.isAddr) {
            const size = context.programAnalysis.sizeOfType(parameter.type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);
            const address = parameter.byValAgg ? context.lowering.initialValueAddress(context, argument, size, parameter.type) : context.lowering.argAddr(context, argument, size, parameter.type, parameter.readOnlyRef === true, spills);

            return addrIr(beforeTarget(context, argument, address, WatNodeType.I32, parameter.byValAgg ? size : 0));
        }

        const declared = context.programAnalysis.derefType(parameter.type);
        const value = narrowCastIr(context.lowering.lowerValueExpression(context, argument), declared.kind === AstKind.NAME ? declared.name : undefined);

        const node = parameter.wasmType === WatNodeType.I32 ? watIr.operation("i32.wrap_i64", value) : value;

        return watIr.rawWatNode(beforeTarget(context, argument, watIr.serializeWatNode(node), parameter.wasmType), parameter.wasmType, "operator argument");
    });
}

// a non-member operator compiled; nothing of the call is emitted.
function compiledFreeOperator(context: FunctionEmissionContext, found: FreeOperator, operands: Expression[]): CompiledHelperMetadata | null {
    // a template is made for these operands.
    if (found.template) return context.lowering.compileLibraryFunctionInstance(context, found.template, operands, [], false, found.key);

    const declaration = found.declaration!;

    return found.owner ? context.lowering.compileLibraryFunctionInstance(context, friendDefinition(found.key, declaration), operands) : compileLibraryFunction(context.programAnalysis, found.key, declaration, `${found.key}@${context.programAnalysis.declarationId(declaration.body!)}`);
}

// run a non-member operator as a statement. A class it returns lands in a block of its own, whose address is handed back.
function emitFreeOperatorCall(context: FunctionEmissionContext, info: CompiledHelperMetadata, operands: Expression[]): string | null {
    const { operands: lowered, spills } = helperCallOps(context, info, operands);
    const destination = info.retAgg && !info.retRef ? context.lowering.allocateScratchSlot(context, info.retAgg) : null;
    const call = `(call ${info.label} ${destination ? `${destination} ` : ""}${lowered})`;

    context.lines.push(`    ${callThenWriteBacks(context, info.retIsValue || info.retRef ? `(drop ${call})` : call, WatNodeType.VOID, spills)}`);
    return destination;
}

function lowerFreeOperator(context: FunctionEmissionContext, found: FreeOperator, operands: Expression[]): watIr.WatNode | null {
    const info = compiledFreeOperator(context, found, operands);

    // An operator in an expression has to produce a value; an aggregate return is an address and belongs on the address path, which asks separately.
    if (!info || info.retAgg || !info.retIsValue) return null;

    // A library function returns on the i64 value channel, so the operator's result is one too.
    const signature = { params: info.params.map((parameter) => parameter.wasmType), res: info.retRef ? WatNodeType.I32 : WatNodeType.I64 };
    const spills: ReferenceSpills = new Map();
    const call = watIr.functionCallWithSignature(signature, info.label, ...operatorArgumentNodes(context, info, operands, spills));
    const value = info.retRef ? referencedScalar(context, info, watIr.serializeWatNode(call)) : call;

    if (!spills.size) return value;

    return watIr.rawWatNode(aheadOfExpression(context, callThenWriteBacks(context, watIr.serializeWatNode(value), WatNodeType.I64, spills)), WatNodeType.I64, "operator call that reads back");
}

export function tryLowerOverloadedOperator(context: FunctionEmissionContext, operatorName: string, left: Expression, right?: Expression): watIr.WatNode | null {
    const operands = right ? [left, right] : [left];
    const { owner, free, operands: taken } = chosenOperator(context, operatorName, operands);

    if (owner) {
        const called = callOperator(context, owner, operatorName, left, operands.slice(1));
        const result = called?.node ?? null;

        // a reference to a number is read through: the value is what stands at the address the body handed back.
        if (result && called?.referent && !context.programAnalysis.isAggregateType(called.referent)) {
            return lowerScalarLoad(watIr.serializeWatNode(result), context.programAnalysis.sizeOfType(called.referent, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS), isSignedScalarType(called.referent, context.programAnalysis));
        }

        // A comparison body returns `bit`, modelled as a scalar, so an i32 result widens to the i64 value channel; an aggregate result stays an address.
        return result && !called?.aggregate && result.ty === WatNodeType.I32 ? watIr.operation("i64.extend_i32_u", result) : result;
    }

    // A non-member operator is an ordinary namespace function, so it is called as one.
    const lowered = free ? lowerFreeOperator(context, free, taken) : null;

    if (lowered) {
        return lowered;
    }

    if (!right) {
        return null;
    }

    // C++20 rewrites `a != b` to `!(a == b)`, so declaring equality alone compares both ways — but only when that operator== returns bool, not convertible.
    if (operatorName === "operator!=" && (equalityReturnsBool(context, classOperandName(context, left)) || freeEqualityReturnsBool(context, [left, right]))) {
        const equality = tryLowerOverloadedOperator(context, "operator==", left, right);

        if (equality) {
            return watIr.operation("i64.extend_i32_u", watIr.operation("i64.eqz", equality));
        }
    }

    return null;
}

// an operator a class declares is a call, so a statement runs it although nothing reads the result; false when nothing declares one for these operands.
export function emitOverloadedOperatorStatement(context: FunctionEmissionContext, operatorName: string, operands: Expression[]): boolean {
    const { owner, free, operands: taken } = chosenOperator(context, operatorName, operands);

    if (owner) {
        const called = callOperator(context, owner, operatorName, operands[0], operands.slice(1));

        if (!called) return false;

        // a void or struct result was emitted with its call; a scalar or reference result is a value still to place.
        if (called.node && !called.aggregate) context.lines.push(`    ${watIr.serializeWatNode(watIr.operation("drop", called.node))}`);
        return true;
    }

    const info = free ? compiledFreeOperator(context, free, taken) : null;

    if (!info) return false;

    emitFreeOperatorCall(context, info, taken);
    return true;
}
