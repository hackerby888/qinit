import { AssignOp, AstKind, WatNodeType } from "../../../shared/enums";
import type { TypeSpec } from "../../../ast";
import { EMPTY_TEMPLATE_BINDINGS, type FunctionEmissionContext } from "../types";
import type { AssignmentExpression, AssignmentTarget } from "./assignment-types";
import { chosenOperator, concreteType, emitOverloadedOperatorStatement, operatorOwner } from "./operator-overload";
import { INTRINSIC_CLASSES } from "../abi/tables";

function unqualifiedName(name: string): string {
    const separator = name.lastIndexOf("::");

    return separator >= 0 ? name.slice(separator + 2) : name;
}

/** `a |= b` through a function written outside the class of `a`, or for an enum, which has no members. */
export function tryEmitFreeCompoundAssignment(context: FunctionEmissionContext, expression: AssignmentExpression): boolean {
    const operatorName = `operator${expression.operator}`;
    const operands = [expression.left, expression.right];

    return expression.operator !== AssignOp.ASSIGN && chosenOperator(context, operatorName, operands).free !== null && emitOverloadedOperatorStatement(context, operatorName, operands);
}

/** The class of an assignment's target and the one, itself or a base, that declares the operator; null when none does. */
export function declaredAssignment(context: FunctionEmissionContext, expression: AssignmentExpression, target: AssignmentTarget | null) {
    if (!target?.type) {
        return null;
    }

    // Read the target's own type: resolving the left-hand side again would materialize a call emitAssignment has already emitted.
    const bind = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
    const declared = concreteType(context, target.type);
    const targetType = declared ? context.programAnalysis.substInBindings(declared, bind) : null;

    if (targetType?.kind !== AstKind.NAME && targetType?.kind !== AstKind.TEMPLATE_INSTANCE) {
        return null;
    }

    if (INTRINSIC_CLASSES.has(unqualifiedName(targetType.name))) {
        return null;
    }

    const operatorName = `operator${expression.operator}`;
    const declarer = operatorOwner(context.programAnalysis, targetType.name, operatorName, 1, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);

    return declarer ? { targetType, operatorName, declarer } : null;
}

/** Assign through the operator the class declared, for `=` and compound forms; a class declaring none keeps the memberwise copy the aggregate arm emits. */
export function tryEmitOverloadedAssignment(context: FunctionEmissionContext, expression: AssignmentExpression, target: AssignmentTarget | null): boolean {
    const declared = declaredAssignment(context, expression, target);

    if (!declared || !target) {
        return false;
    }

    const { targetType, operatorName, declarer } = declared;

    // A template base answers with its own instantiation; the assignment runs on that subobject.
    if (declarer.kind === AstKind.TEMPLATE_INSTANCE) {
        const compiledBase = context.lowering.callCompiled(context, declarer, operatorName, target.addr, [expression.right]);

        if (!compiledBase) {
            return false;
        }

        const discardsBase = !compiledBase.retDest && compiledBase.cm.retKind !== WatNodeType.VOID;
        context.lines.push(`    ${discardsBase ? `(drop ${compiledBase.call})` : compiledBase.call}`);
        return true;
    }

    const ownerName = declarer.kind === AstKind.NAME ? declarer.name : targetType.name;

    // A template's arguments come from the target's type; instantiating Array without them leaves T and L unbound.
    const owner: TypeSpec & {
        kind: AstKind.TEMPLATE_INSTANCE;
    } =
        targetType.kind === AstKind.TEMPLATE_INSTANCE
            ? targetType
            : {
                  kind: AstKind.TEMPLATE_INSTANCE,
                  name: ownerName,
                  callArguments: [],
              };
    const compiled = context.lowering.callCompiled(context, owner, operatorName, target.addr, [expression.right]);

    if (!compiled) {
        return false;
    }

    // The body returns `T&`, a value the statement has no use for.
    const discardsResult = !compiled.retDest && compiled.cm.retKind !== WatNodeType.VOID;
    context.lines.push(`    ${discardsResult ? `(drop ${compiled.call})` : compiled.call}`);

    return true;
}
