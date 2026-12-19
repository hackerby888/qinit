import { AstKind, BinaryOp, Binding, PlatformPrimitiveKind, PrimitiveResultChannel, UnaryOp } from "../../../shared/enums";
import { ProgramAnalysis } from "../../../semantics/program-analysis";
import { resolvedScalarName, unqualifiedLookupKeys } from "../../../semantics/declaration-index";
import type { ResolvedSourceMethod, TemplateBindings } from "../../../semantics/types";
import { SCALAR_SIZE, MATH_INTRINSIC_NAMES } from "../abi/tables";
import { describeShape } from "../calls/call-shape";
import { chooseMethod } from "../calls/overload-ranking";
import { bindingOf, takenAs } from "../memory/reference-arguments";
import { platformPrimitive } from "../calls/platform-primitives";
import { subscriptCall } from "../memory/address-resolution";
import { EMPTY_TEMPLATE_BINDINGS } from "../types";
import type { FunctionEmissionContext } from "../types";
import type { TypeSpec, Expression, FunctionDecl, FunctionTemplateDecl, VariableDecl } from "../../../ast";
// True for `auto` (or `auto*`) type specs, which take their real type from the initializer.
export function isAutoType(type: TypeSpec): boolean {
    if (type.kind === AstKind.POINTER) {
        return isAutoType(type.pointee);
    }
    return type.kind === AstKind.NAME && type.name === "auto";
}
// Resolve named aliases to their underlying types with a bounded walk.
export function resolveAliasType(programAnalysis: ProgramAnalysis, type: TypeSpec): TypeSpec {
    let resolvedType = type;
    for (let index = 0; index < 8 && resolvedType.kind === AstKind.NAME && SCALAR_SIZE[resolvedType.name] === undefined; index++) {
        const typedefType = programAnalysis.typedefs.get(resolvedType.name);
        if (!typedefType || typedefType.kind === AstKind.VOID) {
            break;
        }
        resolvedType = typedefType;
    }
    return resolvedType;
}
// True if a scalar type is unsigned (uint*/unsigned/size_t-like). Drives signed-vs-unsigned op selection.
export function unsignedScalar(type: TypeSpec | null | undefined): boolean {
    if (!type) return false;
    if (type.kind === AstKind.CONST) return unsignedScalar(type.valueType);
    if (type.kind === AstKind.REFERENCE) return unsignedScalar(type.referentType);
    if (type.kind === AstKind.POINTER) return false;
    if (type.kind !== AstKind.NAME) return false;
    return /^(uint|unsigned\b|size_t$|bool$|bit$)/.test(type.name) || type.name === "uint128" || type.name === "uint128_t";
}
// the declared return type of `object.method(...)`, resolved through the owner's bases and template bindings.
export function memberCallReturnType(context: FunctionEmissionContext, expression: Expression): TypeSpec | null {
    if ((expression.kind !== AstKind.CALL && expression.kind !== AstKind.TEMPLATE_CALL) || expression.callee.kind !== AstKind.MEMBER_ACCESS) return null;
    const calleeObjectType = context.lowering.inspectExpressionAddress(context, expression.callee.object)?.type;
    return methodReturnType(context.programAnalysis, calleeObjectType, expression.callee.member, expression.callArguments.length, argumentsOf(context, expression));
}
// what picks one of several bodies for a call: its argument types, and the template arguments it spelled out.
export interface CallArguments {
    types: () => Array<TypeSpec | null>;
    explicit: TypeSpec[];
    // how each argument stands to be bound, and whether the object the method is called on is const.
    bindings: () => Binding[];
    constObject: () => boolean;
}
function argumentsOf(context: FunctionEmissionContext, expression: Expression & { kind: AstKind.CALL | AstKind.TEMPLATE_CALL }): CallArguments {
    const callee = expression.callee;

    return {
        types: () => expression.callArguments.map((argument) => context.lowering.deduceMethodArgumentType(context, argument)),
        explicit: expression.kind === AstKind.TEMPLATE_CALL ? expression.templateArguments : [],
        bindings: () => expression.callArguments.map((argument) => bindingOf(context, argument)),
        // a call by a bare name in a method is a call on `this`.
        constObject: () => (callee.kind === AstKind.MEMBER_ACCESS ? bindingOf(context, callee.object) === Binding.CONST : !!context.thisReadOnly),
    };
}
// the class a method call lands on, and that method's definition when the source has one.
function methodDefinition(
    programAnalysis: ProgramAnalysis,
    declaredOwner: TypeSpec | null | undefined,
    method: string,
    argumentCount?: number,
    given?: CallArguments,
): { owner: string; resolved: ResolvedSourceMethod | null; split?: boolean } | null {
    // an owner spelled through a typedef (bit_4096 for a BitArray) is the class the alias names
    const ownerType = declaredOwner ? resolveAliasType(programAnalysis, programAnalysis.derefType(declaredOwner)) : null;
    const separator = ownerType?.kind === AstKind.NAME ? ownerType.name.lastIndexOf("::") : -1;
    const owner =
        ownerType?.kind === AstKind.NAME
            ? separator >= 0
                ? ownerType.name.slice(separator + 2)
                : ownerType.name
            : ownerType?.kind === AstKind.TEMPLATE_INSTANCE
              ? ownerType.name
              : null;
    if (!owner) return null;
    const ownerArguments = ownerType?.kind === AstKind.TEMPLATE_INSTANCE ? ownerType.callArguments : [];
    // an inherited method is defined under its own class's bindings: the `T` of a base `B<uint8>` is uint8 only when that base is the one asked
    const declaration = programAnalysis.structByName(owner, EMPTY_TEMPLATE_BINDINGS) ?? programAnalysis.templateByName(owner);
    const declaresIt = declaration?.members.some(
        (member) => (member.kind === AstKind.FUNCTION || member.kind === AstKind.FUNCTION_TEMPLATE) && (member as FunctionDecl).name === method,
    );
    if (declaration && !declaresIt) {
        const bindings = programAnalysis.bindContainer(owner, ownerArguments);
        for (const base of declaration.bases ?? []) {
            const inherited = methodDefinition(programAnalysis, programAnalysis.resolveType(base, bindings), method, argumentCount, given);
            if (inherited?.resolved) return inherited;
        }
    }
    // asked about a call whose arguments are in hand, the body is the one the call itself runs.
    // asked with no arguments to rank by, bodies that return different types give no one answer.
    let split = false;
    const choose = (candidates: ResolvedSourceMethod[]) => {
        if (given) return chooseMethod(programAnalysis, `${owner}::${method}`, candidates, given.types(), given.explicit, given.bindings(), given.constObject());
        split = new Set(candidates.map((candidate) => programAnalysis.typeKey(programAnalysis.derefType(candidate.definition.returnType)))).size > 1;
        return candidates[0];
    };
    return { owner, resolved: programAnalysis.resolveSourceMethodDefinition(owner, ownerArguments, method, argumentCount, choose), split };
}
/** The return type of `ownerType::method` as it is written, so a reference is told from a value. */
export function declaredMethodReturn(programAnalysis: ProgramAnalysis, owner: TypeSpec | null | undefined, method: string, argumentCount: number, given: CallArguments): TypeSpec | null {
    return methodDefinition(programAnalysis, owner, method, argumentCount, given)?.resolved?.definition.returnType ?? null;
}
/** Whether a call or an operator hands back a reference: the value it gives is an object that is there already. */
export function callNamesObject(context: FunctionEmissionContext, expression: Expression): boolean {
    if (expression.kind !== AstKind.CALL && expression.kind !== AstKind.TEMPLATE_CALL) return context.lowering.operatorBinding(context, expression) !== null;
    if (expression.callee.kind === AstKind.IDENTIFIER) return context.lowering.askOnly(context, () => context.lowering.resolveReferenceCall(context, expression))?.byValue === false;
    // a sibling called by its bare name gives no class object yet, so only `object.method()` is asked.
    if (expression.callee.kind !== AstKind.MEMBER_ACCESS) return false;
    const owner = context.lowering.inspectExpressionAddress(context, expression.callee.object)?.type;
    return declaredMethodReturn(context.programAnalysis, owner, expression.callee.member, expression.callArguments.length, argumentsOf(context, expression))?.kind === AstKind.REFERENCE;
}
// the declared return type of `ownerType::method`, wherever the owner came from: an object, the enclosing class, or a bound template parameter.
export function methodReturnType(programAnalysis: ProgramAnalysis, declaredOwner: TypeSpec | null | undefined, method: string, argumentCount?: number, given?: CallArguments): TypeSpec | null {
    const found = methodDefinition(programAnalysis, declaredOwner, method, argumentCount, given);
    if (!found || found.split) return null;
    if (found.resolved) return programAnalysis.substInBindings(programAnalysis.derefType(found.resolved.definition.returnType), found.resolved.ownerBindings);
    // a method defined out of line, or bound by the host, still declares its return type in the class or one of its bases
    for (const name of programAnalysis.methodOwnerNames(found.owner)) {
        const members = programAnalysis.structOf({ kind: AstKind.NAME, name })?.members;
        const declaration = members?.find((candidate) => candidate.kind === AstKind.FUNCTION && (candidate as FunctionDecl).name === method) as FunctionDecl | undefined;
        if (declaration) return programAnalysis.derefType(declaration.returnType);
    }
    return null;
}
// Best-effort signedness is unsigned when unsigned lvalue/params, casts, or suffixed literals are present.
export function isUnsignedExpr(context: FunctionEmissionContext, expression: Expression): boolean {
    switch (expression.kind) {
        case AstKind.C_CAST:
        case AstKind.STATIC_CAST:
            return unsignedScalar(expression.type);
        case AstKind.PAREN:
            return isUnsignedExpr(context, expression.expression);
        case AstKind.INT_LITERAL:
            return /[uU]/.test(expression.suffix ?? "");
        case AstKind.IDENTIFIER: {
            const type = context.params?.get(expression.name);
            if (type) return unsignedScalar(context.programAnalysis.scalarStorageType(type.type));
            const rl = context.refLocals?.get(expression.name);
            if (rl) return unsignedScalar(context.programAnalysis.scalarStorageType(rl));
            const lv = context.localVars.get(expression.name)?.type;
            if (lv) return unsignedScalar(context.programAnalysis.scalarStorageType(lv));
            const constant = context.programAnalysis.typeOfConstant(expression.name);
            if (constant) return unsignedScalar(context.programAnalysis.scalarStorageType(constant));
            const addrType = context.lowering.inspectExpressionAddress(context, expression)?.type;
            return addrType ? unsignedScalar(context.programAnalysis.scalarStorageType(addrType)) : false;
        }
        case AstKind.MEMBER_ACCESS:
        case AstKind.SUBSCRIPT: {
            const type = context.lowering.inspectExpressionAddress(context, expression)?.type ?? null;
            if (type?.kind === AstKind.NAME && type.name === "DateAndTime") return true; // compares via its packed uint64 value
            return type ? unsignedScalar(context.programAnalysis.scalarStorageType(type)) : false;
        }
        case AstKind.CALL: {
            if (
                expression.callee.kind !== AstKind.MEMBER_ACCESS ||
                expression.callee.object.kind !== AstKind.IDENTIFIER ||
                expression.callee.object.name !== "qpi"
            ) {
                return false;
            }
            const result = memberCallReturnType(context, expression);
            if (!result) return false;
            return context.programAnalysis.isAggregateType(result) || unsignedScalar(context.programAnalysis.scalarStorageType(result));
        }
        case AstKind.BINARY_OP:
            if (
                [
                    BinaryOp.ADD,
                    BinaryOp.SUBTRACT,
                    BinaryOp.MULTIPLY,
                    BinaryOp.DIVIDE,
                    BinaryOp.MODULO,
                    BinaryOp.BITWISE_AND,
                    BinaryOp.BITWISE_OR,
                    BinaryOp.BITWISE_XOR,
                    BinaryOp.SHIFT_LEFT,
                    BinaryOp.SHIFT_RIGHT,
                ].includes(expression.operator)
            )
                return isUnsignedExpr(context, expression.left) || isUnsignedExpr(context, expression.right);
            return false;
        case AstKind.UNARY_OP:
            if (expression.operator === UnaryOp.MINUS || expression.operator === UnaryOp.BITWISE_NOT || expression.operator === UnaryOp.PLUS)
                return isUnsignedExpr(context, expression.argument);
            return false;
        case AstKind.PREFIX_OP:
        case AstKind.POSTFIX_OP:
            return isUnsignedExpr(context, expression.argument);
        case AstKind.TERNARY:
            return isUnsignedExpr(context, expression.then) || isUnsignedExpr(context, expression.else_);
        default:
            return false;
    }
}
export interface ScalarInfo {
    width: number;
    unsigned: boolean;
    // what the value is beyond its width: `bool`, or the enum it is a value of. Arithmetic gives an integer and drops it.
    own?: string;
}
// what the C++ typing rules cannot decide from the expression alone. A null from `untypedOperand` makes the enclosing expression untyped.
export interface ScalarLeaves {
    programAnalysis: ProgramAnalysis;
    leafInfo(expression: Expression): ScalarInfo | null;
    callInfo(expression: Expression): ScalarInfo | null;
    /** what a declared operator hands back for this expression; asked only when an operand is of a class or an enum. */
    operatorInfo?(expression: Expression): ScalarInfo | null;
    untypedOperand(expression: Expression): ScalarInfo | null;
}
const ARITHMETIC_OPERATORS: readonly BinaryOp[] = [
    BinaryOp.ADD,
    BinaryOp.SUBTRACT,
    BinaryOp.MULTIPLY,
    BinaryOp.DIVIDE,
    BinaryOp.MODULO,
    BinaryOp.BITWISE_AND,
    BinaryOp.BITWISE_OR,
    BinaryOp.BITWISE_XOR,
];
const BOOLEAN_OPERATORS: readonly BinaryOp[] = [
    BinaryOp.LESS_THAN,
    BinaryOp.GREATER_THAN,
    BinaryOp.LESS_THAN_OR_EQUAL,
    BinaryOp.GREATER_THAN_OR_EQUAL,
    BinaryOp.EQUAL,
    BinaryOp.NOT_EQUAL,
    BinaryOp.LOGICAL_AND,
    BinaryOp.LOGICAL_OR,
];
// (byte width, signedness) of a scalar expression under the C++ rules, with every name and call resolved through `leaves`.
export function scalarInfoOf(expression: Expression, leaves: ScalarLeaves): ScalarInfo | null {
    switch (expression.kind) {
        case AstKind.PAREN:
            return scalarInfoOf(expression.expression, leaves);
        case AstKind.C_CAST:
        case AstKind.STATIC_CAST: {
            const castTypeName = expression.type?.kind === AstKind.NAME ? expression.type.name : null;
            const byteWidth = castTypeName ? SCALAR_SIZE[castTypeName] : undefined;
            return byteWidth ? { width: byteWidth, unsigned: unsignedScalar(expression.type) } : null;
        }
        case AstKind.INT_LITERAL: {
            // C++ literal typing: int → (uint for hex/octal) → long long by fit; a u/U suffix forces unsigned
            const numericValue = leaves.programAnalysis["sema"].evaluateConstexpr(expression) ?? 0n;
            const suffixU = /[uU]/.test(expression.suffix ?? "");
            const suffixL = /[lL]/.test(expression.suffix ?? "");
            const hex = /^0[xX0-7]/.test(expression.value ?? "");
            if (suffixL) return { width: 8, unsigned: suffixU };
            if (numericValue >= -(2n ** 31n) && numericValue < 2n ** 31n) return { width: 4, unsigned: suffixU };
            if (suffixU && numericValue < 2n ** 32n) return { width: 4, unsigned: true };
            if (hex && numericValue < 2n ** 32n) return { width: 4, unsigned: true };
            if (!suffixU && numericValue < 2n ** 63n) return { width: 8, unsigned: false };
            return { width: 8, unsigned: true };
        }
        case AstKind.IDENTIFIER:
        case AstKind.MEMBER_ACCESS:
        case AstKind.SUBSCRIPT:
            return leaves.leafInfo(expression);
        case AstKind.BOOL_LITERAL:
            return { width: 1, unsigned: true };
        // plain char is signed on every target a contract builds for
        case AstKind.CHAR_LITERAL:
            return { width: 1, unsigned: false };
        // size_t as core's 64-bit target has it; the 32-bit size_t of a wasm build is the width rule's concern, not this one's.
        case AstKind.SIZEOF_TYPE:
        case AstKind.SIZEOF_EXPR:
            return { width: 8, unsigned: true };
        case AstKind.BINARY_OP: {
            const left = scalarInfoOf(expression.left, leaves);
            const right = scalarInfoOf(expression.right, leaves);
            // an operand of a class or an enum makes the operator a function declared for it, and the type is that function's.
            const declared = left && right && !left.own && !right.own ? null : leaves.operatorInfo?.(expression);
            if (declared) return declared;
            if (ARITHMETIC_OPERATORS.includes(expression.operator)) return commonInfo(promoted(left, expression.left, leaves), promoted(right, expression.right, leaves));
            if (expression.operator === BinaryOp.SHIFT_LEFT || expression.operator === BinaryOp.SHIFT_RIGHT) return promoted(left, expression.left, leaves);
            // Comparisons and logical ops yield bool, which promotes to int.
            if (BOOLEAN_OPERATORS.includes(expression.operator)) return { width: 4, unsigned: false };
            return null;
        }
        // The C++ common type of the two arms (condition contributes nothing).
        case AstKind.TERNARY:
            return usualConversionOf(expression.then, expression.else_, leaves);
        case AstKind.UNARY_OP: {
            const operand = scalarInfoOf(expression.argument, leaves);
            const declared = operand && !operand.own ? null : leaves.operatorInfo?.(expression);
            if (declared) return declared;
            if (expression.operator === UnaryOp.MINUS || expression.operator === UnaryOp.BITWISE_NOT || expression.operator === UnaryOp.PLUS)
                return promoted(operand, expression.argument, leaves);
            if (expression.operator === UnaryOp.LOGICAL_NOT) return { width: 4, unsigned: false };
            // `*p` is an lvalue like any other name: its declared type is the pointee's.
            if (expression.operator === UnaryOp.DEREFERENCE) return leaves.leafInfo(expression);
            return null;
        }
        // ++x / x++ yield the operand's own type (no promotion).
        case AstKind.PREFIX_OP:
        case AstKind.POSTFIX_OP: {
            const operand = scalarInfoOf(expression.argument, leaves);
            return (operand && !operand.own ? null : leaves.operatorInfo?.(expression)) ?? operand;
        }
        // an assignment used as a value is its left operand, as in `while ((i = next(i)) >= 0)`.
        case AstKind.ASSIGN: {
            const target = scalarInfoOf(expression.left, leaves);
            return (target && !target.own ? null : leaves.operatorInfo?.(expression)) ?? target;
        }
        case AstKind.CALL:
        case AstKind.TEMPLATE_CALL: {
            // Preserve the deduced scalar type of QPI safe-math calls.
            const nm = expression.callee?.kind === AstKind.IDENTIFIER ? expression.callee.name : null;
            const base = nm ? (nm.includes("::") ? nm.slice(nm.lastIndexOf("::") + 2) : nm) : null;
            if (!base || !MATH_INTRINSIC_NAMES.has(base)) return leaves.callInfo(expression);
            if (expression.kind === AstKind.TEMPLATE_CALL && expression.templateArguments?.[0]?.kind === AstKind.NAME) {
                const byteWidth = SCALAR_SIZE[expression.templateArguments[0].name];
                if (byteWidth)
                    return {
                        width: byteWidth,
                        unsigned: unsignedScalar(expression.templateArguments[0]),
                    };
            }
            const a0 = expression.callArguments?.[0],
                a1 = expression.callArguments?.[1];
            if (base === "abs") return a0 ? promoteInfoOf(a0, leaves) : null;
            if (!a0 || !a1) return null;
            const cv = usualConversionOf(a0, a1, leaves);
            return cv && base === "sdiv" ? { width: cv.width, unsigned: false } : cv;
        }
        default:
            return null;
    }
}
function promoteInfoOf(expression: Expression, leaves: ScalarLeaves): ScalarInfo | null {
    return promoted(scalarInfoOf(expression, leaves), expression, leaves);
}
// the operand's own type, when it is already in hand, after the integer promotions.
function promoted(own: ScalarInfo | null, expression: Expression, leaves: ScalarLeaves): ScalarInfo | null {
    const info = own ?? leaves.untypedOperand(expression);
    if (!info) return null;
    if (info.width < 4) return { width: 4, unsigned: false };
    return info.own ? { width: info.width, unsigned: info.unsigned } : info;
}
function usualConversionOf(left: Expression, right: Expression, leaves: ScalarLeaves): ScalarInfo | null {
    return commonInfo(promoteInfoOf(left, leaves), promoteInfoOf(right, leaves));
}
function commonInfo(leftInfo: ScalarInfo | null, rightInfo: ScalarInfo | null): ScalarInfo | null {
    if (!leftInfo || !rightInfo) return null;
    const width = Math.max(leftInfo.width, rightInfo.width);
    if (leftInfo.unsigned === rightInfo.unsigned) return { width, unsigned: leftInfo.unsigned };
    const unsignedInfo = leftInfo.unsigned ? leftInfo : rightInfo;
    const signedInfo = leftInfo.unsigned ? rightInfo : leftInfo;
    return unsignedInfo.width >= signedInfo.width ? { width, unsigned: true } : { width, unsigned: false };
}
const SCALAR_NAME_BY_WIDTH: Record<number, [signed: string, unsigned: string]> = {
    1: ["sint8", "uint8"],
    2: ["sint16", "uint16"],
    4: ["sint32", "uint32"],
    8: ["sint64", "uint64"],
};
const BOOL_VALUE: ScalarInfo = { width: 1, unsigned: true, own: "bool" };
// the outermost expression is not promoted: a comparison stays bool and a ternary over two arms of one type keeps that type.
function valueInfoOf(expression: Expression, leaves: ScalarLeaves): ScalarInfo | null {
    switch (expression.kind) {
        case AstKind.PAREN:
            return valueInfoOf(expression.expression, leaves);
        case AstKind.C_CAST:
        case AstKind.STATIC_CAST:
            // a cast gives the type it names, so bool and an enum stay what they are.
            return (expression.type ? scalarStorageInfo(leaves.programAnalysis, expression.type) : null) ?? scalarInfoOf(expression, leaves);
        case AstKind.BINARY_OP:
            return BOOLEAN_OPERATORS.includes(expression.operator) ? BOOL_VALUE : scalarInfoOf(expression, leaves);
        case AstKind.UNARY_OP:
            return expression.operator === UnaryOp.LOGICAL_NOT ? BOOL_VALUE : scalarInfoOf(expression, leaves);
        case AstKind.BOOL_LITERAL:
            return BOOL_VALUE;
        case AstKind.TERNARY: {
            const thenInfo = valueInfoOf(expression.then, leaves);
            const elseInfo = valueInfoOf(expression.else_, leaves);
            const sameType =
                thenInfo && elseInfo && thenInfo.width === elseInfo.width && thenInfo.unsigned === elseInfo.unsigned && thenInfo.own === elseInfo.own;
            return sameType ? thenInfo : scalarInfoOf(expression, leaves);
        }
        default:
            return scalarInfoOf(expression, leaves);
    }
}
// the scalar type name a declaration or a by-value print gives the expression, or null when any part of it is untyped.
export function valueTypeName(expression: Expression, leaves: ScalarLeaves): string | null {
    const info = valueInfoOf(expression, leaves);
    if (!info) return null;
    return info.own ?? SCALAR_NAME_BY_WIDTH[info.width]?.[info.unsigned ? 1 : 0] ?? null;
}
// what a template parameter or an overload sees for one argument: a variable gives its declared type, any other expression its own unpromoted type.
export function deducedArgumentType(context: FunctionEmissionContext, argument: Expression): TypeSpec | null {
    if (argument.kind === AstKind.PAREN) return deducedArgumentType(context, argument.expression);

    const declared = argument.kind === AstKind.IDENTIFIER ? contextLeafType(context, argument) : null;
    if (declared) return declared;

    const scalarName = valueTypeName(argument, contextLeaves(context));

    return scalarName ? ({ kind: AstKind.NAME, name: scalarName } as TypeSpec) : null;
}
const contextLeavesCache = new WeakMap<FunctionEmissionContext, ScalarLeaves>();
// emission types every operand, and refuses the one it cannot.
export function contextLeaves(context: FunctionEmissionContext): ScalarLeaves {
    let leaves = contextLeavesCache.get(context);
    if (!leaves) {
        leaves = {
            programAnalysis: context.programAnalysis,
            leafInfo: (expression) => contextLeafInfo(context, expression),
            callInfo: (expression) => contextCallInfo(context, expression),
            operatorInfo: (expression) => {
                const type = context.lowering.operatorResultType(context, expression);
                return type ? scalarStorageInfo(context.programAnalysis, type) : null;
            },
            untypedOperand: (expression) => {
                // a pointer or an aggregate has a type that is simply not a scalar; an operand with no type at all is refused, never computed at an assumed width.
                if (!hasDeclaredType(context, expression) && !refusedOnLine(context.programAnalysis, expression.span.line)) {
                    context.programAnalysis.error(`cannot type expression [${describeShape(expression)}]`, expression.span);
                }
                return { width: 8, unsigned: isUnsignedExpr(context, expression) };
            },
        };
        contextLeavesCache.set(context, leaves);
    }
    return leaves;
}
// an unknown name or an unsupported call has already said why its line fails; a second message about its type would only repeat it.
function refusedOnLine(programAnalysis: ProgramAnalysis, line: number): boolean {
    return programAnalysis.errors.some((error) => error.line === line) || programAnalysis.warnings.some((warning) => !warning.advisory && warning.line === line);
}
// whether an operand the scalar rules passed over still has a C++ type: it names one, constructs one, or resolves to a declaration.
function hasDeclaredType(context: FunctionEmissionContext, expression: Expression): boolean {
    switch (expression.kind) {
        case AstKind.PAREN:
            return hasDeclaredType(context, expression.expression);
        case AstKind.C_CAST:
        case AstKind.STATIC_CAST:
        case AstKind.CONSTRUCT:
        case AstKind.NULLPTR_LITERAL:
        case AstKind.STRING_LITERAL:
            return true;
        case AstKind.IDENTIFIER:
        case AstKind.MEMBER_ACCESS:
        case AstKind.SUBSCRIPT:
            return contextLeafType(context, expression) !== null;
        case AstKind.UNARY_OP:
            return expression.operator === UnaryOp.ADDRESS_OF || (expression.operator === UnaryOp.DEREFERENCE && contextLeafType(context, expression) !== null);
        case AstKind.CALL: {
            if (expression.callee.kind === AstKind.MEMBER_ACCESS) return memberCallReturnType(context, expression) !== null;
            if (expression.callee.kind !== AstKind.IDENTIFIER) return false;
            // a helper returning an aggregate, or a constructor spelled as a call (`id(...)`, a struct's name)
            const name = expression.callee.name;
            const programAnalysis = context.programAnalysis;
            return (
                programAnalysis.helpers.has(name) ||
                Boolean(programAnalysis.helperOverloads.get(name)?.length) ||
                SCALAR_SIZE[resolvedScalarName(programAnalysis, name)] !== undefined ||
                programAnalysis.structOf({ kind: AstKind.NAME, name }, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS) !== null
            );
        }
        default:
            return false;
    }
}
function contextLeafInfo(context: FunctionEmissionContext, expression: Expression): ScalarInfo | null {
    const type = contextLeafType(context, expression);
    if (!type) return null;
    // an element declared through a template parameter (`DataT::Vote votes[N]`) is concrete only under this instance's bindings
    return scalarStorageInfo(context.programAnalysis, context.thisBind ? context.programAnalysis.resolveType(type, context.thisBind) : type);
}
// the declared type a name, member or element resolves to, scalar or not.
function contextLeafType(context: FunctionEmissionContext, expression: Expression): TypeSpec | null {
    return (
        expression.kind === AstKind.IDENTIFIER
            ? // A class member hides a namespace-scope name of the same spelling, so the
              // addressable lookup runs before named constants — the order the value path uses.
              (context.params?.get(expression.name)?.type ??
              context.refLocals?.get(expression.name) ??
              context.localVars.get(expression.name)?.type ??
              context.lowering.inspectExpressionAddress(context, expression)?.type ??
              context.entryTypes?.get(expression.name) ??
              context.thisBind?.valueTypes?.get(expression.name) ??
              staticMemberType(context, context.thisType, expression.name) ??
              // A template parameter is nearer than a namespace-scope constant of the same spelling, so `T` must not resolve to qpi.h's `Ch` constant.
              (context.thisBind?.types.has(expression.name) ? null : scopedConstantType(context, expression.name)) ??
              // the null pointer constant reads as the literal 0 it expands to
              (expression.name === "NULL" ? INT_TYPE : null))
            : (context.lowering.inspectExpressionAddress(context, expression)?.type ??
              (expression.kind === AstKind.MEMBER_ACCESS
                  ? memberOfValueType(context, expression.object, expression.member)
                  : expression.kind === AstKind.SUBSCRIPT
                    ? // an `operator[]` that hands back a value has no address; its type is the one its body declares.
                      memberCallReturnType(context, subscriptCall(expression))
                  : expression.kind === AstKind.UNARY_OP
                    ? pointeeType(context, expression.argument)
                    : null))
    );
}
// what `*operand` names when it has no address of its own: `*&x` is `x`, and any other pointer gives its pointee.
function pointeeType(context: FunctionEmissionContext, operand: Expression): TypeSpec | null {
    if (operand.kind === AstKind.PAREN) return pointeeType(context, operand.expression);
    if (operand.kind === AstKind.UNARY_OP && operand.operator === UnaryOp.ADDRESS_OF) return contextLeafType(context, operand.argument);
    const pointer = contextLeafType(context, operand);
    return pointer?.kind === AstKind.POINTER ? pointer.pointee : null;
}
// a member that has no address of its own: a static constant reached through an object, or a limb read straight off a 128-bit result.
function memberOfValueType(context: FunctionEmissionContext, object: Expression, member: string): TypeSpec | null {
    const objectType = context.lowering.inspectExpressionAddress(context, object)?.type;
    if (objectType) return staticMemberType(context, objectType, member);
    return context.lowering.isU128Expr(context, object) ? (context.programAnalysis.fieldOf(UINT128_TYPE, member)?.type ?? null) : null;
}
const UINT128_TYPE: TypeSpec = { kind: AstKind.NAME, name: "uint128_t" };
const INT_TYPE: TypeSpec = { kind: AstKind.NAME, name: "int" };
// the declared type of a named constant, searched the way its value is: every scope the reference can see, and for `Type::member` the struct's own declaration.
function scopedConstantType(context: FunctionEmissionContext, name: string): TypeSpec | null {
    const programAnalysis = context.programAnalysis;
    for (const key of unqualifiedLookupKeys(name, { sourceNamespace: context.sourceNamespace, usingNamespaces: context.usingNamespaces ?? [] })) {
        // an enumerator is a value of its enum; one of an unnamed enum is the integer under it.
        const direct = programAnalysis.constexprType.get(key) ?? programAnalysis.enumOwner.get(key) ?? programAnalysis.enumConstType.get(key);
        if (direct) return direct;
        const separator = key.lastIndexOf("::");
        const member = name.includes("::") && separator > 0 ? staticMemberType(context, { kind: AstKind.NAME, name: key.slice(0, separator) }, key.slice(separator + 2)) : null;
        if (member) return member;
    }
    return programAnalysis.typeOfConstant(name);
}
// a static constexpr member is folded to its value where it is read; its declaration still says how wide that value is.
function staticMemberType(context: FunctionEmissionContext, ownerType: TypeSpec | null | undefined, member: string): TypeSpec | null {
    if (!ownerType) return null;
    const programAnalysis = context.programAnalysis;
    const owner = resolveAliasType(programAnalysis, programAnalysis.derefType(ownerType));
    const ownBindings = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
    const members =
        owner.kind === AstKind.TEMPLATE_INSTANCE ? programAnalysis.templateByName(owner.name)?.members : programAnalysis.structOf(owner, ownBindings)?.members;
    const declaration = members?.find((candidate) => candidate.kind === AstKind.VARIABLE && (candidate as VariableDecl).name === member) as VariableDecl | undefined;
    if (!declaration || !(declaration.isStatic || declaration.isConstexpr)) return null;
    const bindings = owner.kind === AstKind.TEMPLATE_INSTANCE ? programAnalysis.bindContainer(owner.name, owner.callArguments, ownBindings) : ownBindings;
    return programAnalysis.substInBindings(declaration.type, bindings);
}
// (byte width, signedness) of a declared type once const, reference and aliases are stripped; null for a non-scalar.
export function scalarStorageInfo(programAnalysis: ProgramAnalysis, type: TypeSpec): ScalarInfo | null {
    // a typedef such as uint64_t names its scalar only once the alias is followed
    const resolvedType = programAnalysis.scalarStorageType(resolveAliasType(programAnalysis, programAnalysis.derefType(type)));
    const byteWidth = resolvedType.kind === AstKind.NAME ? SCALAR_SIZE[resolvedType.name] : undefined;
    if (!byteWidth) return null;
    const own = programAnalysis.enumOf(type)?.name ?? (resolvedType.kind === AstKind.NAME && (resolvedType.name === "bool" || resolvedType.name === "bit") ? resolvedType.name : undefined);
    return own ? { width: byteWidth, unsigned: unsignedScalar(resolvedType), own } : { width: byteWidth, unsigned: unsignedScalar(resolvedType) };
}
const declaredScalar = (programAnalysis: ProgramAnalysis, type: TypeSpec | null | undefined): ScalarInfo | null => {
    const info = type ? scalarStorageInfo(programAnalysis, type) : null;
    return info && info.width <= 8 ? info : null;
};
// a template returning its own parameter (`T twice(T value)`) returns what the call spells for it, or what the matching argument deduces;
// undefined says the return type is not such a parameter, and the declaration alone decides.
function ownParameterReturn(
    context: FunctionEmissionContext,
    definition: FunctionTemplateDecl,
    ownerBindings: TemplateBindings | null,
    expression: Expression,
): ScalarInfo | null | undefined {
    if (expression.kind !== AstKind.CALL && expression.kind !== AstKind.TEMPLATE_CALL) return undefined;
    const programAnalysis = context.programAnalysis;
    const returned = programAnalysis.derefType(definition.returnType);
    // a parameter the enclosing class already bound (`T` of Array<T, L>) is the declaration's to substitute, not this call's to deduce
    if (returned.kind !== AstKind.NAME || ownerBindings?.types.has(returned.name)) return undefined;
    const index = definition.params.findIndex((parameter) => parameter.kind === AstKind.TYPE && parameter.name === returned.name);
    if (index < 0) return undefined;
    const spelled = expression.kind === AstKind.TEMPLATE_CALL ? expression.templateArguments?.[index] : undefined;
    if (spelled) return declaredScalar(programAnalysis, programAnalysis.substInBindings(spelled, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS));
    const position = (definition.functionParameters ?? []).findIndex((parameter) => {
        const type = programAnalysis.derefType(parameter.type);
        return type.kind === AstKind.NAME && type.name === returned.name;
    });
    const argument = position >= 0 ? expression.callArguments?.[position] : undefined;
    const deduced = argument ? valueInfoOf(argument, contextLeaves(context)) : null;
    return deduced && deduced.width <= 8 ? deduced : null;
}
// what `ownerType::method(...)` gives this call.
function methodCallInfo(context: FunctionEmissionContext, ownerType: TypeSpec | null | undefined, method: string, expression: Expression): ScalarInfo | null {
    if (expression.kind !== AstKind.CALL && expression.kind !== AstKind.TEMPLATE_CALL) return null;
    const programAnalysis = context.programAnalysis;
    const argumentCount = expression.callArguments?.length;
    // the call is ranked by its arguments, as its call path ranks it.
    const given = argumentsOf(context, expression);
    const resolved = methodDefinition(programAnalysis, ownerType, method, argumentCount, given)?.resolved;
    const own = resolved ? ownParameterReturn(context, resolved.definition, resolved.ownerBindings, expression) : undefined;
    return own !== undefined ? own : declaredScalar(programAnalysis, methodReturnType(programAnalysis, ownerType, method, argumentCount, given));
}
// a call's declared return type gives it its width and signedness, whether it names a helper or goes through an object.
function contextCallInfo(context: FunctionEmissionContext, expression: Expression): ScalarInfo | null {
    if (expression.kind !== AstKind.CALL && expression.kind !== AstKind.TEMPLATE_CALL) return null;
    if (expression.callee.kind === AstKind.MEMBER_ACCESS) {
        const objectType = context.lowering.inspectExpressionAddress(context, expression.callee.object)?.type;
        return methodCallInfo(context, objectType, expression.callee.member, expression);
    }
    if (expression.callee.kind !== AstKind.IDENTIFIER) return null;
    const nm = expression.callee.name;
    const programAnalysis = context.programAnalysis;
    const declared = (type: TypeSpec | null | undefined) => declaredScalar(programAnalysis, type);
    // `static_cast<T>(x)` with a dependent `T` arrives as a call; the cast names its own type.
    if (expression.kind === AstKind.TEMPLATE_CALL && nm === "static_cast") {
        return declared(programAnalysis.substInBindings(expression.templateArguments[0], context.thisBind ?? EMPTY_TEMPLATE_BINDINGS));
    }
    const primitive = platformPrimitive(nm);
    if (primitive?.result === PrimitiveResultChannel.VALUE) {
        // the bit counts and the 128-bit multiply return a 64-bit integer, every other value-returning intrinsic an int
        if (primitive.kind === PlatformPrimitiveKind.WASM_UNARY) return { width: 8, unsigned: true };
        if (primitive.kind === PlatformPrimitiveKind.MULTIPLY_HIGH) return { width: 8, unsigned: !primitive.signed };
        return { width: 4, unsigned: false };
    }
    const scope = nm.lastIndexOf("::");
    const qualifier = scope > 0 ? nm.slice(0, scope) : null;
    const method = scope > 0 ? nm.slice(scope + 2) : nm;
    // inside a class body an unqualified call is a sibling method, and `Param::method` a static of the type bound to that parameter.
    if (context.thisType) {
        const ownName = context.thisType.kind === AstKind.NAME || context.thisType.kind === AstKind.TEMPLATE_INSTANCE ? context.thisType.name : null;
        const owner = qualifier === null || qualifier === ownName ? context.thisType : context.thisBind?.types.get(qualifier);
        const sibling = methodCallInfo(context, owner, method, expression);
        if (sibling) return sibling;
    }
    // the call's type is that of the overload it means: the one the call itself is lowered to.
    const set = programAnalysis.helperOverloads.get(nm) ?? [];
    const sourceKeys = programAnalysis.namespaceCandidates(nm, context.sourceNamespace, context.usingNamespaces);
    const visible = context.lowering.visibleTemplates(context, sourceKeys, set.length > 0);
    const call = { name: nm, span: expression.span, callArguments: expression.callArguments ?? [] };
    const explicit = (expression as Expression & { templateArguments?: TypeSpec[] }).templateArguments ?? [];
    const made = (definition: FunctionTemplateDecl) => {
        const own = ownParameterReturn(context, definition, null, expression);
        return own !== undefined ? own : declared(definition.returnType);
    };
    if (visible.members) {
        const chosen = set.length || visible.templates.length > 1 ? context.lowering.chooseOverload(context, call, set, visible.templates, explicit, false) : { template: visible.templates[0] };
        if (chosen) return "template" in chosen ? made(chosen.template) : declared(chosen.retType);
    } else {
        const helper = programAnalysis.helpers.get(nm);
        if (helper) return declared(helper.retType);
        for (const key of sourceKeys) {
            const definitions = programAnalysis.libFnOverloads.get(key) ?? [];
            const rivals = key === visible.key ? visible.templates : [];
            // functions that return different types are told apart as the call itself tells them apart.
            const first = definitions.length ? declared(definitions[0].returnType) : null;
            if (definitions.length && (rivals.length || !(first && definitions.every((definition) => sameScalar(declared(definition.returnType), first))))) {
                const chosen = context.lowering.chooseOverload(context, call, definitions.map((declaration) => ({ declaration, params: declaration.params.map((parameter) => ({ type: takenAs(programAnalysis, parameter.type), declared: parameter.type, defaultValue: parameter.defaultValue })) })), rivals, explicit, false);
                return !chosen ? null : "template" in chosen ? made(chosen.template) : declared(chosen.declaration.returnType);
            }
            // a free function not yet compiled still declares what it returns.
            if (definitions.length) return first;
            if (rivals.length) {
                const chosen = rivals.length > 1 ? context.lowering.chooseOverload(context, call, [], rivals, explicit, false) : { template: rivals[0] };
                return chosen ? made(chosen.template) : null;
            }
        }
    }
    // `Owner::method(...)` outside any class body is a static of the struct it names
    if (qualifier !== null) {
        const owner = context.thisBind?.types.get(qualifier) ?? ({ kind: AstKind.NAME, name: qualifier } as TypeSpec);
        const result = methodCallInfo(context, owner, method, expression);
        if (result) return result;
    }
    // a functional cast names a scalar directly, through an alias, or through a bound template parameter
    if (expression.callArguments?.length === 1) {
        const bound = context.thisBind?.types.get(nm);
        const scalarName = resolvedScalarName(programAnalysis, bound?.kind === AstKind.NAME ? bound.name : nm);
        if (SCALAR_SIZE[scalarName] !== undefined) return declared({ kind: AstKind.NAME, name: scalarName });
    }
    return null;
}
const sameScalar = (left: ScalarInfo | null, right: ScalarInfo): boolean => left?.width === right.width && left.unsigned === right.unsigned;
// Best-effort (byte width, signedness) of a scalar expression, mirroring isUnsignedExpr's coverage.
export function scalarTypeInfo(context: FunctionEmissionContext, expression: Expression): ScalarInfo | null {
    return scalarInfoOf(expression, contextLeaves(context));
}
// Apply integral promotion; unknown scalars retain the legacy 64-bit model.
export function promoteInfo(context: FunctionEmissionContext, expression: Expression): ScalarInfo {
    return promoteInfoOf(expression, contextLeaves(context)) ?? { width: 8, unsigned: isUnsignedExpr(context, expression) };
}
// Apply C++ arithmetic conversions after integral promotion.
export function usualConversion(context: FunctionEmissionContext, left: Expression, right: Expression): ScalarInfo {
    return usualConversionOf(left, right, contextLeaves(context)) ?? { width: 8, unsigned: isUnsignedExpr(context, left) || isUnsignedExpr(context, right) };
}
