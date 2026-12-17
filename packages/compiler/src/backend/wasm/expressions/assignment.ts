import { AssignOp, AstKind, WatNodeKind, WatNodeType } from "../../../shared/enums";
import type { Expression } from "../../../ast";
import type { CallExpression } from "../calls/call-expression";
import { describeShape } from "../calls/call-shape";
import { addrIr } from "../memory/memory-operations";
import { aheadOfExpression, keptAddress, pointerValue, pointerVariable } from "../memory/reference-arguments";
import type { FunctionEmissionContext, ResolvedAddress } from "../types";
import * as watIr from "../wat-ir";
import { assignedObject, tryEmitAggregateAssignment } from "./aggregate-assignment";
import type { AssignmentExpression } from "./assignment-types";
import { EFFECT_KINDS, evaluatedOperands } from "./discarded-expression";
import { tryEmitScalarAssignment } from "./scalar-assignment";
import { chosenOperator } from "./operator-overload";
import { declaredAssignment, tryEmitFreeCompoundAssignment, tryEmitOverloadedAssignment } from "./overloaded-assignment";
import { tryEmitUint128Assignment } from "./uint128-assignment";

import { compoundToBinary } from "./assignment-helpers";

export { compoundToBinary, narrowLocalValue, newValueTmp } from "./assignment-helpers";
export type { AssignmentExpression, AssignmentTarget } from "./assignment-types";

// describeShape marks a call with its argument count, `state.mut(0)`; a message shows the target as it was written.
function targetSpelling(expression: AssignmentExpression): string {
    return describeShape(expression.left).replace(/\(\d+\)/g, "()");
}

// a pointer variable holds an address in a wasm local: setting it again or moving it changes the local, never what it names.
function tryEmitPointerAssignment(context: FunctionEmissionContext, expression: AssignmentExpression): boolean {
    const pointer = pointerVariable(context, expression.left);

    if (!pointer) {
        return false;
    }

    const next = pointerValue(context, expression.operator === AssignOp.ASSIGN ? expression.right : compoundToBinary(expression));
    context.lines.push(`    ${context.lowering.setLocal(context, pointer.name, addrIr(next))}`);
    return true;
}

// whether evaluating the right side can change what the target reads. A function that takes numbers alone reaches nothing of the caller's.
function canChangeTarget(context: FunctionEmissionContext, expression: Expression): boolean {
    const call = (expression.kind === AstKind.CALL || expression.kind === AstKind.TEMPLATE_CALL) && expression.callee.kind === AstKind.IDENTIFIER ? (expression as CallExpression) : null;
    const reaches = call ? (context.lowering.lookupHelper(context, call)?.params.some((parameter) => parameter.isAddr) ?? true) : EFFECT_KINDS.has(expression.kind);

    return reaches || evaluatedOperands(expression).some((operand) => canChangeTarget(context, operand));
}

const callsSomething = (text: string): boolean => text.includes("(call");

// evaluates the right side of a built-in assignment now: an object stays where it is, a number is read. Whatever lowers it later is given that.
function holdRightSide(context: FunctionEmissionContext, expression: AssignmentExpression, target: ResolvedAddress, targetRuns: boolean): void {
    const { lowering } = context;
    const { right } = expression;

    if (expression.operator === AssignOp.ASSIGN && lowering.isAggregate(context, target.type, target.size)) {
        const addr = assignedObject(context, right, target);
        if (addr) (context.heldLvalues ??= new Map()).set(right, { ...target, addr: targetRuns || callsSomething(addr) ? keptAddress(context, addr) : addr });
        return;
    }

    const value = lowering.lowerValueExpression(context, right);
    const text = watIr.serializeWatNode(value);
    const settled = value.k === WatNodeKind.CONST || !(targetRuns || callsSomething(text));
    (context.heldValues ??= new Map()).set(right, settled ? value : watIr.rawWatNode(aheadOfExpression(context, text), WatNodeType.I64, "the right side of an assignment"));
}

/** Runs an assignment with its target evaluated once, and with the right side evaluated before the target wherever the order can be told apart, as C++ orders them. */
export function rightSideFirst<Result>(context: FunctionEmissionContext, expression: AssignmentExpression, use: (target: ResolvedAddress | null) => Result): Result {
    const { left, right } = expression;
    const start = context.lines.length;

    return context.lowering.withHeldLvalue(context, left, (target) => {
        const naming = context.lines.splice(start);
        const targetRuns = naming.length > 0;
        // a target that runs nothing can still read what the right side changes: the old value of `a op= b`, an index kept in memory.
        const targetReads = !!target && (expression.operator !== AssignOp.ASSIGN || target.addr.includes("load"));
        const arranged = context.heldValues?.has(right) || context.heldLvalues?.has(right) || context.waitingTarget?.right === right;

        if (!target || arranged || !(targetRuns || (targetReads && canChangeTarget(context, right)))) {
            context.lines.push(...naming);
            return use(target);
        }

        // an operator's parameter decides what is read before the target, so the call places the target once its argument stands ready.
        const operator = declaredAssignment(context, expression, target) || (expression.operator !== AssignOp.ASSIGN && chosenOperator(context, `operator${expression.operator}`, [left, right]).free);
        const outer = context.waitingTarget;

        try {
            if (operator) {
                context.waitingTarget = { right, naming };
            } else {
                holdRightSide(context, expression, target, targetRuns);
                context.lines.push(...naming);
            }
            const result = use(target);
            if (operator && context.waitingTarget && !context.asking) throw new Error("the target of an assignment through a declared operator was never evaluated");
            return result;
        } finally {
            context.waitingTarget = outer;
            context.heldLvalues?.delete(right);
            context.heldValues?.delete(right);
        }
    });
}

export function emitAssignment(context: FunctionEmissionContext, expression: AssignmentExpression): void {
    rightSideFirst(context, expression, (target) => {
        if (!tryEmitFreeCompoundAssignment(context, expression)) emitAssignmentTo(context, expression, target);
    });
}

function emitAssignmentTo(context: FunctionEmissionContext, expression: AssignmentExpression, target: ResolvedAddress | null): void {
    if (target?.readOnly) {
        context.programAnalysis.error(`cannot assign to read-only '${targetSpelling(expression)}': ${target.readOnly}`, expression.span);
        return;
    }

    if (tryEmitPointerAssignment(context, expression)) {
        return;
    }

    if (tryEmitUint128Assignment(context, expression, target)) {
        return;
    }

    if (tryEmitOverloadedAssignment(context, expression, target)) {
        return;
    }

    if (tryEmitAggregateAssignment(context, expression, target)) {
        return;
    }

    if (tryEmitScalarAssignment(context, expression, target)) {
        return;
    }

    context.programAnalysis.warn(`unsupported assignment target [${targetSpelling(expression)}]`, expression.left.span ?? expression.span);
}
