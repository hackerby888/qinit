import { AstKind, BinaryOp, CAST_TEMPLATE_NAMES, UnaryOp, UpdateOp, WatNodeType } from "../../../shared/enums";
import { addrIr, emitScalarLoad, isSignedScalarType, emitScalarStore, localSlotName } from "../memory/memory-operations";
import { isScalarValueSlot, pointerValue, pointerVariable } from "../memory/reference-arguments";
import { describeShape } from "../calls/call-shape";
import { classOperandName, emitOverloadedOperatorStatement, isM256Operand, operatorUse } from "./operator-overload";
import { subExpressions } from "../module/entry-context-validation";
import { FunctionEmissionContext, ResolvedAddress } from "../types";
import type { Expression, Statement } from "../../../ast";
import type { CallExpression } from "../calls/call-expression";
import * as watIr from "../wat-ir";

type TemplateCallExpression = Expression & { kind: AstKind.TEMPLATE_CALL };

const EFFECT_KINDS = new Set<AstKind>([AstKind.ASSIGN, AstKind.CALL, AstKind.TEMPLATE_CALL, AstKind.PREFIX_OP, AstKind.POSTFIX_OP]);

// sizeof never evaluates its operand, so nothing under it runs.
function evaluatedOperands(expression: Expression): Expression[] {
    if (expression.kind === AstKind.SIZEOF_EXPR) return [];

    return subExpressions(expression).filter((operand): operand is Expression => !!operand);
}

function hasEffect(expression: Expression): boolean {
    return EFFECT_KINDS.has(expression.kind) || evaluatedOperands(expression).some(hasEffect);
}

function pushDiscarded(context: FunctionEmissionContext, expression: Expression): void {
    const discardedText = emitDiscardedExpression(context, expression);
    if (discardedText) context.lines.push(`    ${discardedText}`);
}

// `c ? a : b;`, `a && b;` and `a || b;` run one side only, so each becomes the if it stands for.
function branchStatement(expression: Expression): Statement | null {
    const discarded = (inner: Expression): Statement => ({ kind: AstKind.EXPRESSION, expression: inner, span: inner.span });

    if (expression.kind === AstKind.TERNARY) {
        return { kind: AstKind.IF, condition: expression.condition, then: discarded(expression.then), else_: discarded(expression.else_), span: expression.span };
    }

    if (expression.kind === AstKind.BINARY_OP && expression.operator === BinaryOp.LOGICAL_AND) {
        return { kind: AstKind.IF, condition: expression.left, then: discarded(expression.right), span: expression.span };
    }

    if (expression.kind === AstKind.BINARY_OP && expression.operator === BinaryOp.LOGICAL_OR) {
        const leftIsFalse: Expression = { kind: AstKind.UNARY_OP, operator: UnaryOp.LOGICAL_NOT, argument: expression.left, span: expression.left.span };

        return { kind: AstKind.IF, condition: leftIsFalse, then: discarded(expression.right), span: expression.span };
    }

    return null;
}

// `f<T>(x);` and `object.method<T>(x);` take the handlers their value forms take, with the result dropped.
function emitTemplateCallStatement(context: FunctionEmissionContext, expression: TemplateCallExpression): void {
    if (expression.callee.kind === AstKind.IDENTIFIER && context.lowering.emitHelperCall(context, expression as unknown as CallExpression, false) !== null) {
        return;
    }

    if (context.lowering.emitTemplateContainerCall(context, expression, false) !== null) {
        return;
    }

    context.programAnalysis.warn(`unsupported template call statement [${describeShape(expression.callee)}]`, expression.span.line);
}

// Emit a statement expression; calls and assignments record their own effects.
export function emitDiscardedExpression(context: FunctionEmissionContext, expression: Expression): string {
    if (expression.kind === AstKind.ASSIGN) {
        context.lowering.emitAssignment(context, expression);
        return "";
    }
    if (expression.kind === AstKind.CALL) {
        context.lowering.emitCallStatement(context, expression);
        return "";
    }
    if (expression.kind === AstKind.POSTFIX_OP || expression.kind === AstKind.PREFIX_OP) return emitIncrementOrDecrement(context, expression);
    // comma sequence (for-update `i++, flags >>= 2`): emit each side effect in order.
    if (expression.kind === AstKind.SEQUENCE) {
        for (const sequenceExpression of expression.expressions) {
            pushDiscarded(context, sequenceExpression);
        }
        return "";
    }
    // `&&` and `||` are left to the branch below: asking their right side for a class could lower it where it must not run.
    const shortCircuits = expression.kind === AstKind.BINARY_OP && (expression.operator === BinaryOp.LOGICAL_AND || expression.operator === BinaryOp.LOGICAL_OR);
    const use = (expression.kind === AstKind.BINARY_OP && !shortCircuits) || expression.kind === AstKind.UNARY_OP ? operatorUse(expression) : null;
    if (use && emitOverloadedOperatorStatement(context, use.name, use.operands)) return "";
    // a class has no operator but the ones declared for it: a use none of them takes is an error, not a statement that does nothing.
    const stranded = use?.operands.find((operand) => classOperandName(context, operand) !== null && !isM256Operand(context, operand));
    if (stranded) {
        context.programAnalysis.error(`no viable ${use!.name} for '${classOperandName(context, stranded)}'`, stranded.span);
        return "";
    }
    // a statement that changes nothing emits nothing, as in C++.
    if (!hasEffect(expression)) return "";

    const castSpelledAsTemplate = expression.kind === AstKind.TEMPLATE_CALL && expression.callee.kind === AstKind.IDENTIFIER && CAST_TEMPLATE_NAMES.has(expression.callee.name);

    if (expression.kind === AstKind.TEMPLATE_CALL && !castSpelledAsTemplate) {
        emitTemplateCallStatement(context, expression);
        return "";
    }

    const branch = branchStatement(expression);

    if (branch) {
        context.lowering.emitStatement(context, branch);
        return "";
    }

    // parens, casts and the other operators add no effect of their own: only their operands' effects are emitted.
    for (const operand of evaluatedOperands(expression)) {
        pushDiscarded(context, operand);
    }
    return "";
}
export function emitIncrementOrDecrement(context: FunctionEmissionContext, expression: Expression): string {
    const argument = expression.kind === AstKind.POSTFIX_OP || expression.kind === AstKind.PREFIX_OP ? expression.argument : expression;
    const operator = (expression as any).operator === UpdateOp.INCREMENT ? "i64.add" : "i64.sub";
    const use = operatorUse(expression);
    // a class steps through the operator it declares, and has no other way to step.
    if (use && emitOverloadedOperatorStatement(context, use.name, use.operands)) return "";
    const stepped = use ? classOperandName(context, argument) : null;
    if (stepped) {
        context.programAnalysis.error(`no viable ${use!.name} for '${stepped}'`, argument.span);
        return "";
    }
    // a pointer variable moves by the size of what it names: `p++` is `p = p + 1`.
    const pointer = pointerVariable(context, argument);
    if (pointer) {
        const moved = { kind: AstKind.BINARY_OP, operator: operator === "i64.add" ? BinaryOp.ADD : BinaryOp.SUBTRACT, left: argument, right: { kind: AstKind.INT_LITERAL, value: "1", span: expression.span }, span: expression.span } as Expression;
        return context.lowering.setLocal(context, pointer.name, addrIr(pointerValue(context, moved)));
    }
    // Narrow incremented scalar locals so overflow matches C++.
    if (argument.kind === AstKind.IDENTIFIER && isScalarValueSlot(context, argument.name)) {
        const next = watIr.operation(operator, watIr.localGet(localSlotName(context, argument.name), WatNodeType.I64), watIr.i64Constant(1));
        return context.lowering.setLocal(context, argument.name, context.lowering.narrowLocalValue(context, argument.name, next));
    }
    // Otherwise a member/element lvalue: load, adjust, store back, through an address evaluated once.
    return context.lowering.withHeldLvalue(context, argument, (addr) => stepThroughAddress(context, expression, argument, operator, addr));
}
function stepThroughAddress(context: FunctionEmissionContext, expression: Expression, argument: Expression, operator: string, addr: ResolvedAddress | null): string {
    if (addr?.readOnly) {
        context.programAnalysis.error(`cannot modify read-only '${describeShape(argument)}': ${addr.readOnly}`, expression.span);
        return "";
    }
    if (addr) {
        // a pointer kept in memory moves by the size of what it names.
        const unit = addr.type?.kind === AstKind.POINTER ? context.programAnalysis.sizeOfType(addr.type.pointee, context.thisBind) : 1;
        const load = emitScalarLoad(addr.addr, addr.size, isSignedScalarType(addr.type, context.programAnalysis));
        const stored = `(${operator} ${load} (i64.const ${unit}))`;
        return emitScalarStore(addr.addr, addr.size, stored);
    }
    throw new Error(`cannot increment or decrement '${describeShape(argument)}': not addressable`);
}
