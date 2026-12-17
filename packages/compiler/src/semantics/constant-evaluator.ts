import { AstKind, BinaryOp, UnaryOp, CAST_TEMPLATE_NAMES, VALUE_CONVERTING_CAST } from "../shared/enums";
import { SCALAR_SIZE } from "../shared/scalar-sizes";
import { EMPTY_TEMPLATE_BINDINGS, NamespaceLookupContext, TemplateBindings } from "./types";
import type { Declaration, TypeSpec, Expression, FunctionDecl, ParamDecl, Span, StructDecl } from "../ast";
import { parseIntLiteral } from "../frontend/lexer";
import type { ProgramAnalysis } from "./program-analysis";
import { scopedLookupKeys, unqualifiedLookupKeys } from "./declaration-index";

export function typeOfConstant(programAnalysis: ProgramAnalysis, name: string): TypeSpec | null {
    return (
        programAnalysis.constexprType.get(name) ??
        programAnalysis.enumConstType.get(name) ??
        (name.includes("::") ? programAnalysis.typeOfConstant(name.slice(name.lastIndexOf("::") + 2)) : null)
    );
}

export function scalarStorageType(programAnalysis: ProgramAnalysis, type: TypeSpec): TypeSpec {
    let dereferencedType = programAnalysis.derefType(type);
    // a typedef's own name says nothing about width or sign; what it names does.
    for (let depth = 0; depth < 8 && dereferencedType.kind === AstKind.NAME && SCALAR_SIZE[dereferencedType.name] === undefined; depth++) {
        const aliased = programAnalysis.typedefs.get(dereferencedType.name);
        if (!aliased || aliased.kind === AstKind.VOID) break;
        dereferencedType = programAnalysis.derefType(aliased);
    }
    if (dereferencedType.kind !== AstKind.NAME) return dereferencedType;
    const base = dereferencedType.name.includes("::") ? dereferencedType.name.slice(dereferencedType.name.lastIndexOf("::") + 2) : dereferencedType.name;
    const normalized = SCALAR_SIZE[base] !== undefined ? { ...dereferencedType, name: base } : dereferencedType;
    const underlying = programAnalysis.enumUnderlying.get(normalized.name);
    if (underlying) return underlying;
    // an enum that names no underlying type is an int, the type its enumerators are given.
    return programAnalysis.enumNames.has(normalized.name) ? { ...normalized, name: "sint32" } : normalized;
}

/** The enum a type names, through its aliases, by the name its declaration has, and whether it is an `enum class`; null for any other type. */
export function enumOf(programAnalysis: ProgramAnalysis, type: TypeSpec): { name: string; scoped: boolean } | null {
    let named = programAnalysis.derefType(type);
    for (let depth = 0; depth < 8 && named.kind === AstKind.NAME && !programAnalysis.enumNames.has(named.name); depth++) {
        const aliased = programAnalysis.typedefs.get(named.name);
        if (!aliased) break;
        named = programAnalysis.derefType(aliased);
    }
    if (named.kind !== AstKind.NAME) return null;
    const key = scopedLookupKeys(named.name).find((candidate) => programAnalysis.enumNames.has(candidate));
    return key === undefined ? null : { name: programAnalysis.enumNames.get(key)!, scoped: programAnalysis.scopedEnums.has(key) };
}

/** The structs that declare an enum, whose friends an operand of it brings into the lookup of an operator. None for an enum of a namespace. */
export function enumDeclarers(programAnalysis: ProgramAnalysis, enumName: string): StructDecl[] {
    const scope = enumName.lastIndexOf("::");
    const path = enumName.slice(0, scope < 0 ? 0 : scope + 2);
    const named = scope < 0 ? undefined : programAnalysis.structByName(enumName.slice(0, scope), EMPTY_TEMPLATE_BINDINGS);
    const structs = named ? [named] : [...programAnalysis.globalStructs.values(), ...programAnalysis.nested.values()];

    return [...new Set(structs)].filter((struct) => struct.members.some((member) => member.kind === AstKind.ENUM && member.name === enumName.slice(path.length) && (member.scopePath ?? path) === path));
}

// what an operand of a constant is declared to be, as far as an operator written for an enum needs it.
function constantType(programAnalysis: ProgramAnalysis, expression: Expression, templateBindings: TemplateBindings): TypeSpec | undefined {
    if (expression.kind === AstKind.PAREN) return constantType(programAnalysis, expression.expression, templateBindings);
    if (expression.kind === AstKind.C_CAST || expression.kind === AstKind.STATIC_CAST) return expression.type;
    if (expression.kind === AstKind.BINARY_OP) return constantOperator(programAnalysis, expression.operator, [expression.left, expression.right], templateBindings)?.returnType;
    if (expression.kind === AstKind.UNARY_OP) return constantOperator(programAnalysis, expression.operator, [expression.argument], templateBindings)?.returnType;
    if (expression.kind === AstKind.TEMPLATE_CALL && expression.callee.kind === AstKind.IDENTIFIER && CAST_TEMPLATE_NAMES.has(expression.callee.name)) return expression.templateArguments[0];
    if (expression.kind !== AstKind.IDENTIFIER) return undefined;
    if (templateBindings.values.has(expression.name)) return templateBindings.valueTypes?.get(expression.name);

    return programAnalysis.scopedConstantKeys(expression.name).map((key) => programAnalysis.constexprType.get(key) ?? programAnalysis.enumOwner.get(key)).find((type) => type !== undefined);
}

const COMPARISON_OPERATORS: ReadonlySet<string> = new Set([BinaryOp.EQUAL, BinaryOp.NOT_EQUAL, BinaryOp.LESS_THAN, BinaryOp.GREATER_THAN, BinaryOp.LESS_THAN_OR_EQUAL, BinaryOp.GREATER_THAN_OR_EQUAL]);

// the function an operator of a constant calls: the one written for the enum of an operand. Null leaves the built-in operator.
function constantOperator(programAnalysis: ProgramAnalysis, operator: string, operands: Expression[], templateBindings: TemplateBindings): FunctionDecl | null {
    const enums = operands.map((operand) => {
        const type = constantType(programAnalysis, operand, templateBindings);

        return type ? (programAnalysis.enumOf(type)?.name ?? null) : null;
    });
    const names = enums.filter((name) => name !== null);

    if (!names.length) return null;

    const name = `operator${operator}`;
    const unscoped = (spelled: string | null | undefined) => spelled?.split("::").pop();
    const friends = names.flatMap((enumName) => programAnalysis.enumDeclarers(enumName)).flatMap((struct) => struct.members.flatMap((member) => (member.kind === AstKind.FRIEND ? [member.declaration] : [])));
    const outside = [...programAnalysis.libFnOverloads, ...programAnalysis.libFnTemplates].flatMap(([key, declarations]): Declaration[] => (unscoped(key) === name ? declarations : []));
    const written = [...new Set([...friends, ...outside])];
    // two values of one enum have a built-in comparison, which only a function that takes the two by value hides.
    const compared = COMPARISON_OPERATORS.has(operator) && enums[0] === enums[1];
    // a parameter of a template's own type takes either operand.
    const takes = (parameters: ParamDecl[], ownTypes: boolean) => parameters.length === operands.length && parameters.every((parameter, index) => {
        const taken = programAnalysis.enumOf(parameter.type)?.name ?? null;

        return (ownTypes && !taken) || (taken === enums[index] && !(compared && parameter.type.kind === AstKind.REFERENCE));
    });
    const taking = written.filter((declaration): declaration is FunctionDecl => declaration.kind === AstKind.FUNCTION && unscoped(declaration.name) === name && takes(declaration.params, false));
    const template = written.some((declaration) => declaration.kind === AstKind.FUNCTION_TEMPLATE && unscoped(declaration.name) === name && takes(declaration.functionParameters ?? [], true));

    if (taking.length > 1 || (!taking.length && template && !compared)) return unevaluable(operands[0], `a call to '${name}'`);

    return taking[0] ?? null;
}

// the value an operator of a constant has: what the function written for an enum returns, or null for the built-in operator.
function constantOperatorValue(programAnalysis: ProgramAnalysis, operator: string, operands: Expression[], templateBindings: TemplateBindings): bigint | null {
    const called = constantOperator(programAnalysis, operator, operands, templateBindings);

    if (!called) {
        // C++20 also offers the operands of an equality the other way round.
        if (operator === BinaryOp.EQUAL && constantOperator(programAnalysis, operator, [...operands].reverse(), templateBindings)) return unevaluable(operands[0], `a call to 'operator${operator}'`);

        const equal = operator === BinaryOp.NOT_EQUAL ? constantOperatorValue(programAnalysis, BinaryOp.EQUAL, operands, templateBindings) : null;

        return equal === null ? null : equal === 0n ? 1n : 0n;
    }

    const body = called.body?.kind === AstKind.COMPOUND ? called.body.body[0] : undefined;
    if (body?.kind !== AstKind.RETURN || !body.value) return unevaluable(operands[0], `a call to 'operator${operator}'`);

    const values = new Map(called.params.map((parameter, index) => [parameter.name, programAnalysis.normalizeConst(programAnalysis.evalConstBig(operands[index], templateBindings), programAnalysis.derefType(parameter.type))]));
    const valueTypes = new Map(called.params.map((parameter) => [parameter.name, parameter.type]));

    return programAnalysis.normalizeConst(programAnalysis.evalConstBig(body.value, { types: new Map(), structs: new Map(), values, valueTypes }), called.returnType);
}

export function normalizeConst(programAnalysis: ProgramAnalysis, value: bigint, type: TypeSpec): bigint {
    const storageType = programAnalysis.scalarStorageType(type);
    if (storageType.kind !== AstKind.NAME) return value;
    const size = SCALAR_SIZE[storageType.name];
    if (size === undefined || size >= 8) return value;
    if (storageType.name === "bool" || storageType.name === "bit") return value === 0n ? 0n : 1n;
    const bits = BigInt(size * 8);
    const mask = (1n << bits) - 1n;
    const narrowed = value & mask;
    if (/^(sint|signed\b)/.test(storageType.name)) {
        const sign = 1n << (bits - 1n);
        return (narrowed & sign) !== 0n ? narrowed - (1n << bits) : narrowed;
    }
    return narrowed;
}

export function resolveConst(programAnalysis: ProgramAnalysis, name: string, templateBindings: TemplateBindings = EMPTY_TEMPLATE_BINDINGS): bigint | null {
    const separator = name.lastIndexOf("::");
    if (separator > 0) {
        const qualified = programAnalysis.evalQualifiedConst(name.slice(0, separator), name.slice(separator + 2), templateBindings);
        if (qualified !== null) return qualified;
    }
    const cached = programAnalysis.constCache.get(name);
    if (cached !== undefined) return cached;
    const en = programAnalysis.enumConst.get(name);
    if (en !== undefined) {
        programAnalysis.constCache.set(name, en);
        return en;
    }
    const initializer = programAnalysis.constexprInit.get(name);
    if (initializer === undefined) {
        // Resolve a callee's contract-index constant from its supplied metadata.
        const ci = name.match(/^(\w+)_CONTRACT_INDEX$/);
        if (ci) {
            const candidate = programAnalysis.callees.get(ci[1]);
            if (candidate !== undefined) {
                programAnalysis.constCache.set(name, BigInt(candidate.index));
                return BigInt(candidate.index);
            }
        }
        // A partly-qualified name reaches its declaration only once using-directives apply, so try those before the bare tail; only real declarations recurse.
        for (const candidate of programAnalysis.scopedConstantKeys(name)) {
            if (candidate === name) continue;

            const enumValue = programAnalysis.enumConst.get(candidate);
            if (enumValue !== undefined) return enumValue;

            if (programAnalysis.constexprInit.has(candidate)) {
                return programAnalysis.resolveConst(candidate, templateBindings);
            }
        }
        return null;
    }
    if (programAnalysis.constInProgress.has(name)) return null; // cyclic constexpr — give up
    programAnalysis.constInProgress.add(name);
    // The initializer's own identifiers resolve from where the constant was written, not from here.
    programAnalysis.constantScopes.push(programAnalysis.constexprScope.get(name) ?? "");
    try {
        const numericValue = programAnalysis.normalizeConst(
            programAnalysis.evalConstBig(initializer, EMPTY_TEMPLATE_BINDINGS),
            programAnalysis.constexprType.get(name) ?? { kind: AstKind.NAME, name: "sint64" },
        );
        programAnalysis.constCache.set(name, numericValue);
        return numericValue;
    } finally {
        programAnalysis.constantScopes.pop();
        programAnalysis.constInProgress.delete(name);
    }
}

export function evalConst(programAnalysis: ProgramAnalysis, expression: Expression, templateBindings: TemplateBindings = EMPTY_TEMPLATE_BINDINGS): number {
    return Number(programAnalysis.evalConstBig(expression, templateBindings));
}

// a constant that cannot be evaluated has no value: answering 0 turns it into a zero-length array or a wrong index.
export function unevaluable(node: { span?: Span }, what: string): never {
    const failure = new Error(`cannot evaluate ${what} as a constant`);
    if (node.span) (failure as Error & { span?: Span }).span = node.span;
    throw failure;
}

export function evalConstBig(programAnalysis: ProgramAnalysis, expression: Expression, templateBindings: TemplateBindings): bigint {
    switch (expression.kind) {
        case AstKind.INT_LITERAL:
            return parseIntLiteral(expression.value);
        case AstKind.BOOL_LITERAL:
            return expression.value ? 1n : 0n;
        case AstKind.CHAR_LITERAL:
            return BigInt(expression.value);
        case AstKind.PAREN:
            return programAnalysis.evalConstBig(expression.expression, templateBindings);
        case AstKind.IDENTIFIER: {
            const numericValue = templateBindings.values.get(expression.name);
            if (numericValue !== undefined) return numericValue;
            if (expression.namesParameter) return unevaluable(expression, `'${expression.name}'`);
            const enclosingScope = programAnalysis.constantScopes[programAnalysis.constantScopes.length - 1];
            const resolvedConstant = enclosingScope
                ? programAnalysis.resolveConstInScope(expression.name, templateBindings, {
                      sourceNamespace: enclosingScope.replace(/::$/, ""),
                      usingNamespaces: [],
                  })
                : programAnalysis.resolveConst(expression.name, templateBindings);
            if (resolvedConstant !== null) return resolvedConstant;
            return unevaluable(expression, `'${expression.name}'`);
        }
        case AstKind.UNARY_OP: {
            const called = constantOperatorValue(programAnalysis, expression.operator, [expression.argument], templateBindings);
            if (called !== null) return called;
            const constantValue = programAnalysis.evalConstBig(expression.argument, templateBindings);
            if (expression.operator === UnaryOp.MINUS) return -constantValue;
            if (expression.operator === UnaryOp.BITWISE_NOT) return ~constantValue;
            if (expression.operator === UnaryOp.LOGICAL_NOT) return constantValue === 0n ? 1n : 0n;
            return constantValue;
        }
        case AstKind.BINARY_OP: {
            const called = constantOperatorValue(programAnalysis, expression.operator, [expression.left, expression.right], templateBindings);
            if (called !== null) return called;
            const constantValue = programAnalysis.evalConstBig(expression.left, templateBindings);
            const constantValueCandidate = programAnalysis.evalConstBig(expression.right, templateBindings);
            switch (expression.operator) {
                case BinaryOp.ADD:
                    return constantValue + constantValueCandidate;
                case BinaryOp.SUBTRACT:
                    return constantValue - constantValueCandidate;
                case BinaryOp.MULTIPLY:
                    return constantValue * constantValueCandidate;
                case BinaryOp.DIVIDE:
                    return constantValueCandidate === 0n ? 0n : constantValue / constantValueCandidate;
                case BinaryOp.MODULO:
                    return constantValueCandidate === 0n ? 0n : constantValue % constantValueCandidate;
                case BinaryOp.SHIFT_LEFT:
                    return constantValue << constantValueCandidate;
                case BinaryOp.SHIFT_RIGHT:
                    return constantValue >> constantValueCandidate;
                case BinaryOp.BITWISE_AND:
                    return constantValue & constantValueCandidate;
                case BinaryOp.BITWISE_OR:
                    return constantValue | constantValueCandidate;
                case BinaryOp.BITWISE_XOR:
                    return constantValue ^ constantValueCandidate;
                case BinaryOp.LESS_THAN:
                    return constantValue < constantValueCandidate ? 1n : 0n;
                case BinaryOp.GREATER_THAN:
                    return constantValue > constantValueCandidate ? 1n : 0n;
                case BinaryOp.LESS_THAN_OR_EQUAL:
                    return constantValue <= constantValueCandidate ? 1n : 0n;
                case BinaryOp.GREATER_THAN_OR_EQUAL:
                    return constantValue >= constantValueCandidate ? 1n : 0n;
                case BinaryOp.EQUAL:
                    return constantValue === constantValueCandidate ? 1n : 0n;
                case BinaryOp.NOT_EQUAL:
                    return constantValue !== constantValueCandidate ? 1n : 0n;
                case BinaryOp.LOGICAL_AND:
                    return constantValue !== 0n && constantValueCandidate !== 0n ? 1n : 0n;
                case BinaryOp.LOGICAL_OR:
                    return constantValue !== 0n || constantValueCandidate !== 0n ? 1n : 0n;
                default:
                    return unevaluable(expression, `operator '${expression.operator}'`);
            }
        }
        case AstKind.TERNARY:
            return programAnalysis.evalConstBig(expression.condition, templateBindings) !== 0n
                ? programAnalysis.evalConstBig(expression.then, templateBindings)
                : programAnalysis.evalConstBig(expression.else_, templateBindings);
        case AstKind.SIZEOF_TYPE:
            return BigInt(programAnalysis.sizeOfType(expression.type, templateBindings));
        case AstKind.SIZEOF_EXPR: {
            // A struct or typedef name parses as an expression, so size it the way the backend does.
            if (expression.expression.kind !== AstKind.IDENTIFIER) return unevaluable(expression, "sizeof of an expression");
            const byteSize = programAnalysis.sizeOfType({ kind: AstKind.NAME, name: expression.expression.name }, templateBindings);
            return BigInt(byteSize);
        }
        case AstKind.C_CAST:
        case AstKind.STATIC_CAST:
            return programAnalysis.normalizeConst(programAnalysis.evalConstBig(expression.expression, templateBindings), expression.type);
        case AstKind.CALL:
        case AstKind.TEMPLATE_CALL: {
            // QPI safe-math helpers appear in constexpr contexts (e.g. QUTIL_MAX_NEW_POLL = div(MAX_POLL, 4)).
            const callee = expression.callee;
            const fn = callee.kind === AstKind.IDENTIFIER ? callee.name : callee.kind === AstKind.QUALIFIED_NAME ? callee.name : null;
            if (fn && CAST_TEMPLATE_NAMES.has(fn)) {
                const operand = expression.callArguments[0];
                const inner = operand ? programAnalysis.evalConstBig(operand, templateBindings) : 0n;
                const target = expression.kind === AstKind.TEMPLATE_CALL ? expression.templateArguments?.[0] : undefined;
                return fn === VALUE_CONVERTING_CAST && target ? programAnalysis.normalizeConst(inner, target) : inner;
            }
            if (fn) {
                const numericValue = expression.callArguments.map((argument) => programAnalysis.evalConstBig(argument, templateBindings));
                switch (fn) {
                    case "div":
                        return numericValue[1] === 0n ? 0n : numericValue[0] / numericValue[1];
                    case "mod":
                        return numericValue[1] === 0n ? 0n : numericValue[0] % numericValue[1];
                    case "min":
                        return numericValue[0] <= numericValue[1] ? numericValue[0] : numericValue[1];
                    case "max":
                        return numericValue[0] >= numericValue[1] ? numericValue[0] : numericValue[1];
                    case "abs":
                        return numericValue[0] < 0n ? -numericValue[0] : numericValue[0];
                }
            }
            return unevaluable(expression, fn ? `a call to '${fn}'` : "this call");
        }
        default:
            return unevaluable(expression, "this expression");
    }
}

export function evalConstNum(programAnalysis: ProgramAnalysis, expression: Expression, templateBindings: TemplateBindings): number {
    return Number(programAnalysis.evalConstBig(expression, templateBindings));
}

// Every key a constant reference may be indexed under, using-directives of the translation unit included.
export function scopedConstantKeys(programAnalysis: ProgramAnalysis, name: string): string[] {
    return scopedLookupKeys(name, {
        usingNamespaces: programAnalysis.namespaceUsings.get("") ?? [],
    });
}

/** Resolve a constant as C++ would from the reference's scope: the innermost namespace wins over the global, so a contract cannot rebind qpi.h's. */
export function resolveConstInScope(
    programAnalysis: ProgramAnalysis,
    name: string,
    templateBindings: TemplateBindings,
    context: NamespaceLookupContext,
): bigint | null {
    for (const key of unqualifiedLookupKeys(name, context)) {
        if (key === name) {
            const resolved = programAnalysis.resolveConst(name, templateBindings);
            if (resolved !== null) return resolved;
            continue;
        }
        if (programAnalysis.enumConst.has(key) || programAnalysis.constexprInit.has(key)) {
            return programAnalysis.resolveConst(key, templateBindings);
        }
        // a nested struct's static member named relative to the enclosing scope (`ChainId::ethereum` inside OI::EvmLogRead) is found through
        // its struct, as the fully qualified spelling is; never through the bare tail, which may name something else
        const separator = key.lastIndexOf("::");
        if (name.includes("::") && separator > 0) {
            const member = programAnalysis.evalQualifiedConst(key.slice(0, separator), key.slice(separator + 2), templateBindings);
            if (member !== null) return member;
        }
    }
    return null;
}
