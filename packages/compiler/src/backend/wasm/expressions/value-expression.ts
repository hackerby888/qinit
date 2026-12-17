import { AstKind, UnaryOp, UnsupportedFeature, WatNodeType, CAST_TEMPLATE_NAMES, VALUE_CONVERTING_CAST } from "../../../shared/enums";
import { SCALAR_SIZE } from "../abi/tables";
import { describeShape } from "../calls/call-shape";
import { narrowCastIr, lowerScalarLoad, isSignedScalarType, addrIr } from "../memory/memory-operations";
import { scalarLocalBehindPointer, scalarLocalNamedBy } from "../memory/reference-arguments";
import { reportUnsupported } from "../../../semantics/unsupported";
import { FunctionEmissionContext, EMPTY_TEMPLATE_BINDINGS } from "../types";
import type { TypeSpec, Expression, VariableDecl } from "../../../ast";
import * as watIr from "../wat-ir";
import { operatorResultType, operatorUse, tryLowerOverloadedOperator } from "./operator-overload";
// value (rvalue) codegen — produces an i64

// A cast names its target type, which inside an instantiated method can be a template parameter.
function castTypeName(context: FunctionEmissionContext, type: TypeSpec | undefined): string | undefined {
    if (!type) return undefined;
    const bound = context.programAnalysis.substInBindings(type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);
    // a value is cut to the integer under the enum.
    const resolved = context.programAnalysis.enumOf(bound) ? context.programAnalysis.scalarStorageType(bound) : bound;
    return resolved.kind === AstKind.NAME ? resolved.name : undefined;
}
// a scalar local has no bytes to point at, so `*(T*)&x` is the local's value cut to T; a wider T would read past the variable.
function readLocalAs(context: FunctionEmissionContext, local: Expression & { kind: AstKind.IDENTIFIER }, pointee: TypeSpec | null): watIr.WatNode {
    const whole = lowerValueExpression(context, local);
    if (!pointee) return whole;

    const sizeOf = (type: TypeSpec | undefined): number | undefined => {
        const storage = type ? context.programAnalysis.scalarStorageType(context.programAnalysis.substInBindings(type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS)) : undefined;

        return storage?.kind === AstKind.NAME && storage.name !== "bool" ? SCALAR_SIZE[storage.name] : undefined;
    };
    const seenSize = sizeOf(pointee);
    const ownSize = sizeOf(context.localVars.get(local.name)?.type ?? context.params?.get(local.name)?.type);
    if (seenSize === undefined || ownSize === undefined || seenSize > ownSize) {
        throw new Error(`cannot read scalar local '${local.name}' through a pointer to a type that is not an integer of its width or narrower`);
    }

    return narrowCastIr(whole, castTypeName(context, context.programAnalysis.scalarStorageType(pointee)));
}
export function lowerValueExpression(context: FunctionEmissionContext, expression: Expression): watIr.WatNode {
    const heldValue = context.heldValues?.get(expression);
    if (heldValue) return heldValue;
    if (
        expression.kind === AstKind.MEMBER_ACCESS &&
        expression.member === "ptr" &&
        expression.object.kind === AstKind.IDENTIFIER &&
        context.scratchpadLocals?.has(expression.object.name)
    ) {
        return watIr.operation("i64.extend_i32_u", watIr.localGet(expression.object.name, WatNodeType.I32));
    }
    // Collapse materialized uint128 truthiness to a scalar boolean.
    if (
        (expression.kind === AstKind.CALL ||
            expression.kind === AstKind.BINARY_OP ||
            expression.kind === AstKind.IDENTIFIER ||
            expression.kind === AstKind.MEMBER_ACCESS) &&
        context.lowering.isU128Expr(context, expression)
    ) {
        const result = context.lowering.sourceU128Result(context, "operator bool", context.lowering.lowerUint128Expression(context, expression), []);
        return result.ty === WatNodeType.I64 ? result : watIr.operation("i64.extend_i32_u", result);
    }
    // `.low` / `.high` of a uint128-valued expression that is not itself an lvalue (e.g. `div(a, b).low`):
    if (
        expression.kind === AstKind.MEMBER_ACCESS &&
        (expression.member === "low" || expression.member === "high") &&
        context.lowering.isU128Expr(context, expression.object)
    ) {
        const argument = context.lowering.lowerUint128Expression(context, expression.object);
        return watIr.rawLoad("i64.load", expression.member === "high" ? 8 : 0, argument);
    }
    switch (expression.kind) {
        case AstKind.INT_LITERAL: {
            const numericValue = context.programAnalysis["sema"].evaluateConstexpr(expression) ?? 0n;
            return watIr.i64Constant(numericValue);
        }
        case AstKind.BOOL_LITERAL:
            return watIr.i64Constant(expression.value ? 1 : 0);
        case AstKind.NULLPTR_LITERAL:
            return watIr.i64Constant(0);
        case AstKind.CHAR_LITERAL:
            return watIr.i64Constant(expression.value);
        case AstKind.PAREN:
            return lowerValueExpression(context, expression.expression);
        case AstKind.IDENTIFIER: {
            // Load reference locals through their stored address.
            if (context.localVars.has(expression.name) && !context.refLocals?.has(expression.name)) {
                return watIr.localGet(expression.name, context.localVars.get(expression.name)!.wasmType);
            }
            // a pointer local read as a value (p == NULL): the held address, zero-extended.
            if (context.refLocals?.get(expression.name)?.kind === AstKind.POINTER) {
                return watIr.operation("i64.extend_i32_u", watIr.localGet(expression.name, WatNodeType.I32));
            }
            // a reference local to a number holds its address: the value is read through it, at the number's own width.
            const referent = context.refLocals?.get(expression.name);
            if (referent && !context.programAnalysis.isAggregateType(referent)) {
                const held = context.lowering.resolveExpressionAddress(context, expression)!;
                return lowerScalarLoad(held.addr, held.size, isSignedScalarType(held.type, context.programAnalysis));
            }
            const type = context.params?.get(expression.name);
            if (type && !type.isAddr) return watIr.localGet(type.local ?? expression.name, type.wasmType);
            // Read pointer parameters as addresses and scalar parameters as values.
            if (type && type.isAddr && type.type.kind === AstKind.POINTER)
                return watIr.operation("i64.extend_i32_u", watIr.localGet(type.local ?? expression.name, WatNodeType.I32));
            if (type && type.isAddr && !context.programAnalysis.isAggregateType(type.type))
                return watIr.loadScalar(
                    watIr.localGet(type.local ?? expression.name, WatNodeType.I32),
                    context.programAnalysis.sizeOfType(type.type),
                    isSignedScalarType(type.type, context.programAnalysis),
                );
            if (expression.name === "SELF_INDEX") return watIr.operation("i64.extend_i32_u", watIr.functionCall("$qpi_contractIndex"));
            if (expression.name === "NULL") return watIr.i64Constant(0);
            if (expression.name.startsWith("__id_")) {
                const line = context.programAnalysis.memberFnLine.get(expression.name.slice(5));
                if (line !== undefined) return watIr.i64Constant((context.programAnalysis.slot << 22) | (line & 0x3fffff));
            }
            // Resolve template constants and bare members in compiled instance methods.
            if (context.thisBind?.values.has(expression.name)) return watIr.i64Constant(context.thisBind.values.get(expression.name)!);
            if (context.staticConsts?.has(expression.name)) return watIr.i64Constant(context.staticConsts.get(expression.name)!);
            if (context.thisLayout) {
                const tn = context.lowering.resolveExpressionAddress(context, expression);
                if (tn && tn.size <= 8) return lowerScalarLoad(tn.addr, tn.size, isSignedScalarType(tn.type, context.programAnalysis));
            }
            // Load scalar-typedef entry I/O through its region address.
            if ((expression.name === "input" || expression.name === "output") && !context.localVars.has(expression.name)) {
                const io = context.lowering.resolveExpressionAddress(context, expression);
                if (io && io.size > 0 && io.size <= 8 && (!io.layout || io.layout.fields.size === 0)) {
                    return lowerScalarLoad(io.addr, io.size, isSignedScalarType(io.type, context.programAnalysis));
                }
            }
            // An aggregate local holds an address, not a scalar, and must not reach the named-constant lookup — qpi.h's `Ch` made a local `u` compile to 117.
            if (referent) {
                reportUnsupported(context.programAnalysis, UnsupportedFeature.CLASS_TO_SCALAR_CONVERSION, expression.span, expression.name);
                return watIr.i64Constant(0);
            }
            // Class scope is searched before namespace scope in a member function, so a member function
            // hides a file-scope constant of the same name — and a function is not a value.
            if (context.hasStateParam && context.programAnalysis.memberFnLine.has(expression.name)) {
                context.programAnalysis.error(
                    `'${expression.name}' names a member function of this contract, which hides the file-scope declaration of the same name — a function is not a value`,
                    expression.span,
                );
                return watIr.i64Constant(0);
            }
            // A named constant: enum constant or constexpr, incl. qualified Type::NAME. The reference's scope decides, so qpi.h's NULL_INDEX is not rebound.
            const resolvedConstant = expression.namesParameter ? null : context.programAnalysis.resolveConstInScope(expression.name, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS, {
                sourceNamespace: context.sourceNamespace,
                usingNamespaces: context.usingNamespaces ?? [],
            });
            if (resolvedConstant !== null) return watIr.i64Constant(resolvedConstant);
            context.programAnalysis.warn(`unknown identifier '${expression.name}'`, expression.span);
            return watIr.i64Constant(0);
        }
        case AstKind.MEMBER_ACCESS: {
            const resolvedAddress = context.lowering.resolveExpressionAddress(context, expression);
            if (resolvedAddress && resolvedAddress.size <= 8)
                return lowerScalarLoad(resolvedAddress.addr, resolvedAddress.size, isSignedScalarType(resolvedAddress.type, context.programAnalysis));
            if (resolvedAddress) {
                context.programAnalysis.warn(`aggregate value read unsupported [${describeShape(expression)}]`, expression.span.line);
                return watIr.i64Constant(0);
            }
            // Fold static constexpr members instead of treating them as runtime fields.
            const obj = context.lowering.resolveExpressionAddress(context, expression.object);
            let ot: TypeSpec | null = obj?.type ?? null;
            for (let index = 0; index < 8 && ot?.kind === AstKind.NAME; index++) ot = context.programAnalysis.typedefs.get(ot.name) ?? null;
            if (ot?.kind === AstKind.TEMPLATE_INSTANCE) {
                const sc = context.programAnalysis.staticConstsOf(ot.name, context.programAnalysis.bindContainer(ot.name, ot.callArguments));
                if (sc.has(expression.member)) return watIr.i64Constant(sc.get(expression.member)!);
            }
            // Fold static constexpr members reached through inline-typed objects.
            if (ot?.kind === AstKind.INLINE_STRUCT) {
                const sm = ot.struct.members.find(
                    (member) =>
                        member.kind === AstKind.VARIABLE &&
                        (member as VariableDecl).name === expression.member &&
                        ((member as VariableDecl).isStatic || (member as VariableDecl).isConstexpr) &&
                        (member as VariableDecl).initializer,
                ) as VariableDecl | undefined;
                if (sm?.initializer) {
                    try {
                        return watIr.i64Constant(context.programAnalysis.evalConstBig(sm.initializer, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS));
                    } catch {
                        /* not foldable under these bindings — fall through to the warning */
                    }
                }
            }
            // qpi.invocationReward() etc. handled in call; bare member returns 0
            context.programAnalysis.warn(`unsupported member read [${describeShape(expression)}]`, expression.span.line);
            return watIr.i64Constant(0);
        }
        case AstKind.SUBSCRIPT: {
            // the held target of `op=` or `++` was run when it was held; its value is what sits at that address.
            const subscripted = !context.heldLvalues?.has(expression) ? tryLowerOverloadedOperator(context, "operator[]", expression.object, expression.index) : null;
            if (subscripted) return subscripted;
            const resolvedAddress = context.lowering.resolveExpressionAddress(context, expression);
            if (resolvedAddress && resolvedAddress.size <= 8)
                return lowerScalarLoad(resolvedAddress.addr, resolvedAddress.size, isSignedScalarType(resolvedAddress.type, context.programAnalysis));
            context.programAnalysis.warn(`unsupported subscript value`, (expression as any).span?.line ?? 0);
            return watIr.i64Constant(0);
        }
        case AstKind.CALL: {
            // a call that is the held target of `op=` or `++` was run when it was held; its value is what sits at that address.
            const held = context.heldLvalues?.get(expression);
            if (held && held.size <= 8) return lowerScalarLoad(held.addr, held.size, isSignedScalarType(held.type, context.programAnalysis));
            return context.lowering.emitCallValueIr(context, expression);
        }
        case AstKind.TEMPLATE_CALL: {
            if (expression.callee.kind === AstKind.IDENTIFIER) {
                const name = expression.callee.name;
                // Narrow static casts; keep pointer reinterpret casts on the address path.
                if (CAST_TEMPLATE_NAMES.has(name) && expression.callArguments[0]) {
                    const inner = lowerValueExpression(context, expression.callArguments[0]);
                    const tgt = expression.templateArguments?.[0];
                    return name === VALUE_CONVERTING_CAST ? narrowCastIr(inner, castTypeName(context, tgt)) : inner;
                }
                const helper = context.lowering.emitHelperCall(
                    context,
                    expression as unknown as Expression & {
                        kind: AstKind.CALL;
                    },
                    true,
                );
                if (helper !== null) return watIr.rawWatNode(helper, WatNodeType.I64, "source-compiled template helper");
            }
            // `object.method<T>(...)` names an instance method with template arguments written out; the handler resolves the object, so any object reaches it.
            if (expression.callee.kind === AstKind.MEMBER_ACCESS) {
                const source = context.lowering.emitTemplateContainerCall(context, expression, true);
                if (source !== null) return watIr.rawWatNode(source, WatNodeType.I64, "source-compiled template instance method");
                // QUERY_ORACLE / INVOKE_OC in a function: entry-context-validation.ts already named it at its line
                const callee = expression.callee;
                const contextType = context.params?.get("qpi")?.type;
                if (
                    callee.object.kind === AstKind.IDENTIFIER &&
                    callee.object.name === "qpi" &&
                    contextType?.kind === AstKind.NAME &&
                    !context.programAnalysis.hasInstanceMethod(contextType.name, callee.member) &&
                    context.programAnalysis.hasInstanceMethod("QpiContextProcedureCall", callee.member)
                ) {
                    return watIr.i64Constant(0);
                }
            }
            context.programAnalysis.warn(
                `unsupported template_call '${expression.callee.kind === AstKind.IDENTIFIER ? expression.callee.name : "?"}' as value`,
                expression.span.line,
            );
            return watIr.i64Constant(0);
        }
        case AstKind.BINARY_OP:
            return context.lowering.lowerBinaryExpression(context, expression);
        case AstKind.UNARY_OP: {
            // *ptr as a value: load the pointee through the pointer's held address.
            if (expression.operator === UnaryOp.DEREFERENCE) {
                const resolvedAddress = context.lowering.resolveExpressionAddress(context, expression);
                if (resolvedAddress && resolvedAddress.size <= 8) {
                    return lowerScalarLoad(resolvedAddress.addr, resolvedAddress.size, isSignedScalarType(resolvedAddress.type, context.programAnalysis));
                }
                const behind = scalarLocalBehindPointer(context, expression.argument);
                if (behind) return readLocalAs(context, behind.local, behind.pointee);
            }
            // an address is a number of its own, not the operand's value; a scalar local has none to give.
            if (expression.operator === UnaryOp.ADDRESS_OF) {
                const local = scalarLocalNamedBy(context, expression);
                if (local) throw new Error(`cannot use the address of scalar local '${local}' as a value`);
                const resolvedAddress = context.lowering.resolveExpressionAddress(context, expression.argument);
                if (!resolvedAddress) throw new Error(`cannot take the address of this expression as a value`);
                if (resolvedAddress.byValue) throw new Error("cannot take the address of a pointer that has no address; keep the pointer in a struct");
                return watIr.operation("i64.extend_i32_u", addrIr(resolvedAddress.addr));
            }
            // whatever the class declared wins, for an operand of any shape: `-box`, `-(box)`, `-(*this)`, `-make()`.
            if (operatorUse(expression)) {
                const overloaded = tryLowerOverloadedOperator(context, `operator${expression.operator}`, expression.argument);
                if (overloaded) return overloaded;
            }
            // a dereference that names nothing is not its operand's value.
            if (expression.operator === UnaryOp.DEREFERENCE) context.programAnalysis.error(`cannot read what '${describeShape(expression.argument)}' points at`, expression.span);
            const valueNode = lowerValueExpression(context, expression.argument);
            // Re-canonicalize 32-bit unary results after wrapping.
            const info = context.lowering.scalarTypeInfo(context, expression);
            const mask32 = info !== null && info.width === 4 && info.unsigned;
            const sext32 = info !== null && info.width === 4 && !info.unsigned;
            const canon32 = (count: watIr.WatNode) =>
                mask32 ? watIr.operation("i64.and", count, watIr.i64Constant("0xffffffff")) : sext32 ? watIr.operation("i64.extend32_s", count) : count;
            switch (expression.operator) {
                case UnaryOp.MINUS: {
                    return canon32(watIr.operation("i64.sub", watIr.i64Constant(0), valueNode));
                }
                case UnaryOp.BITWISE_NOT: {
                    return canon32(watIr.operation("i64.xor", valueNode, watIr.i64Constant(-1)));
                }
                case UnaryOp.LOGICAL_NOT:
                    return watIr.operation("i64.extend_i32_u", watIr.operation("i64.eqz", valueNode));
                default:
                    return valueNode;
            }
        }
        case AstKind.PREFIX_OP:
        case AstKind.POSTFIX_OP: {
            // a class steps through the operator it declares, and the value is what that operator hands back.
            const overloaded = tryLowerOverloadedOperator(context, `operator${expression.operator}`, expression.argument, operatorUse(expression)!.operands[1]);
            if (overloaded) return overloaded;
            if (expression.kind === AstKind.POSTFIX_OP) {
                // x++ / x-- as a value: capture the old value, then apply — the expression evaluates to the old.
                return context.lowering.withHeldLvalue(context, expression.argument, () => {
                    const oldValueLocal = context.lowering.newValueTmp(context);
                    context.lines.push(`    ${watIr.serializeWatNode(watIr.localSet(oldValueLocal, lowerValueExpression(context, expression.argument)))}`);
                    const stepExpression = context.lowering.emitIncrementOrDecrement(context, expression);
                    if (stepExpression) context.lines.push(`    ${stepExpression}`);
                    return watIr.localGet(oldValueLocal, WatNodeType.I64);
                });
            }
            // ++x / --x as a value: apply in place (as a side-effect line), then yield the new value. The operand is held, so the step and the read evaluate it once.
            return context.lowering.withHeldLvalue(context, expression.argument, () => {
                const emittedText = context.lowering.emitIncrementOrDecrement(context, expression);
                if (emittedText) context.lines.push(`    ${emittedText}`);
                return lowerValueExpression(context, expression.argument);
            });
        }
        case AstKind.TERNARY: {
            // Use select only when both ternary arms are pure and non-trapping.
            const cv = context.lowering.usualConversion(context, expression.then, expression.else_);
            const cvName = cv.width < 8 ? (cv.unsigned ? "uint32" : "sint32") : undefined;
            const condition = lowerValueExpression(context, expression.condition);
            const saved = context.lines;
            context.lines = [];
            const thenV = lowerValueExpression(context, expression.then);
            const thenLines = context.lines;
            context.lines = [];
            const elseV = lowerValueExpression(context, expression.else_);
            const elseLines = context.lines;
            context.lines = saved;
            if (thenLines.length === 0 && elseLines.length === 0 && watIr.isPureWatNode(thenV) && watIr.isPureWatNode(elseV)) {
                return narrowCastIr(watIr.selectValue(thenV, elseV, watIr.operation("i64.ne", watIr.i64Constant(0), condition)), cvName);
            }
            const branchResultLocal = context.lowering.newValueTmp(context);
            const thenB = [...thenLines, `      ${context.lowering.setLocal(context, branchResultLocal, thenV)}`].join("\n");
            const elseB = [...elseLines, `      ${context.lowering.setLocal(context, branchResultLocal, elseV)}`].join("\n");
            context.lines.push(`    (if (i64.ne (i64.const 0) ${watIr.serializeWatNode(condition)}) (then\n${thenB}\n    ) (else\n${elseB}\n    ))`);
            return narrowCastIr(watIr.localGet(branchResultLocal, WatNodeType.I64), cvName);
        }
        case AstKind.C_CAST:
        case AstKind.STATIC_CAST:
            return narrowCastIr(lowerValueExpression(context, expression.expression), castTypeName(context, expression.type));
        case AstKind.CONSTRUCT: {
            const storageType = context.programAnalysis.scalarStorageType(expression.type);
            if (storageType.kind === AstKind.NAME && SCALAR_SIZE[storageType.name] !== undefined && SCALAR_SIZE[storageType.name] <= 8) {
                return narrowCastIr(
                    expression.callArguments[0] ? lowerValueExpression(context, expression.callArguments[0]) : watIr.i64Constant(0),
                    storageType.name,
                );
            }
            context.programAnalysis.warn(`aggregate construction used as a scalar value`, expression.span);
            return watIr.i64Constant(0);
        }
        case AstKind.INITIALIZER_LIST:
            return expression.expressions.length === 1 ? lowerValueExpression(context, expression.expressions[0]) : watIr.i64Constant(0);
        case AstKind.SIZEOF_TYPE:
            return watIr.i64Constant(context.programAnalysis.sizeOfType(expression.type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS));
        case AstKind.SIZEOF_EXPR: {
            // sizeof someLvalue — e.g. sizeof(*this) (the container).
            const resolvedAddress = context.lowering.resolveExpressionAddress(context, expression.expression);
            if (resolvedAddress) return watIr.i64Constant(resolvedAddress.size);
            // A bare type name parses as an identifier here, so it is resolved as a type first: the scalar shape of an unplaced name is a default width.
            const sizeOfNamedType = () =>
                expression.expression.kind === AstKind.IDENTIFIER
                    ? context.programAnalysis.sizeOfType({ kind: AstKind.NAME, name: expression.expression.name }, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS)
                    : 0;

            // A name that really is a type answers ahead of the scalar shape, whose default width used to shadow every qualified type name.
            if (expression.expression.kind === AstKind.IDENTIFIER && context.programAnalysis.namesAType(expression.expression.name)) {
                const byteSize = sizeOfNamedType();
                if (byteSize > 0) return watIr.i64Constant(byteSize);
            }
            const scalar = context.lowering.scalarTypeInfo(context, expression.expression);
            if (scalar) return watIr.i64Constant(scalar.width);
            // Kept as the original fallback: names this reaches are types no table above enumerates.
            const namedTypeSize = sizeOfNamedType();
            if (namedTypeSize > 0) return watIr.i64Constant(namedTypeSize);
            context.programAnalysis.warn(`unsupported sizeof expr`, expression.span.line);
            return watIr.i64Constant(0);
        }
        case AstKind.ASSIGN: {
            return context.lowering.rightSideFirst(context, expression, () => {
                const use = operatorUse(expression);
                const overloaded = use && tryLowerOverloadedOperator(context, use.name, expression.left, expression.right);
                if (overloaded) return overloaded;
                // the assignment runs, then what it wrote is read; the target is evaluated once for both.
                context.lowering.emitAssignment(context, expression);
                return lowerValueExpression(context, expression.left);
            });
        }
        default:
            context.programAnalysis.warn(`unsupported expression '${expression.kind}' as value`, (expression as any).span?.line ?? 0);
            return watIr.i64Constant(0);
    }
}
export function emitValue(context: FunctionEmissionContext, expression: Expression): string {
    return watIr.serializeWatNode(lowerValueExpression(context, expression));
}
// Resolve aggregate operands to an address and size.
export function aggOperand(
    context: FunctionEmissionContext,
    expression: Expression,
): {
    addr: string;
    size: number;
} | null {
    const operand = () => {
        const resolvedAddress = context.lowering.resolveExpressionAddress(context, expression);
        if (resolvedAddress) return resolvedAddress.size > 8 ? { addr: resolvedAddress.addr, size: resolvedAddress.size } : null;
        // an operator that returns a reference to a number has an address too, and is compared as a number.
        const handedBack = operatorResultType(context, expression);
        if (handedBack && !context.programAnalysis.isAggregateType(handedBack)) return null;
        const emittedAddress = context.lowering.emitAddress(context, expression);
        return emittedAddress ? { addr: emittedAddress, size: 32 } : null;
    };

    // asked first, and resolved only when it is an aggregate: the value path lowers a scalar operand next, and what resolving it here emitted would run a second time.
    return context.lowering.askOnly(context, operand) ? operand() : null;
}
