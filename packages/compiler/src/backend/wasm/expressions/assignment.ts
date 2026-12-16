import { AssignOp } from "../../../shared/enums";
import { describeShape } from "../calls/call-shape";
import { addrIr } from "../memory/memory-operations";
import { pointerValue, pointerVariable } from "../memory/reference-arguments";
import type { FunctionEmissionContext, ResolvedAddress } from "../types";
import { tryEmitAggregateAssignment } from "./aggregate-assignment";
import type { AssignmentExpression } from "./assignment-types";
import { tryEmitScalarAssignment } from "./scalar-assignment";
import { tryEmitFreeCompoundAssignment, tryEmitOverloadedAssignment } from "./overloaded-assignment";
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

export function emitAssignment(context: FunctionEmissionContext, expression: AssignmentExpression): void {
    if (tryEmitFreeCompoundAssignment(context, expression)) {
        return;
    }

    // `a op= b` reads `a` and writes it, and C++ evaluates it once for both.
    if (expression.operator !== AssignOp.ASSIGN) {
        context.lowering.withHeldLvalue(context, expression.left, (target) => emitAssignmentTo(context, expression, target));
        return;
    }

    emitAssignmentTo(context, expression, context.lowering.resolveExpressionAddress(context, expression.left));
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
