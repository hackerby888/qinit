import { AssignOp, AstKind, ContainerEmissionMode, WatNodeType } from "../../../shared/enums";
import { describeShape } from "../calls/call-shape";
import { addrIr } from "../memory/memory-operations";
import type { FunctionEmissionContext } from "../types";
import type { Expression } from "../../../ast";
import * as watIr from "../wat-ir";
import type { AssignmentExpression, AssignmentTarget } from "./assignment-types";

export function tryEmitAggregateAssignment(context: FunctionEmissionContext, expression: AssignmentExpression, target: AssignmentTarget | null): boolean {
    if (!target || expression.operator !== AssignOp.ASSIGN || !context.lowering.isAggregate(context, target.type, target.size)) {
        return false;
    }

    if (tryEmitAssetIteratorAssignment(context, expression, target)) {
        return true;
    }

    // a braced list or a temporary of the class may read the object it replaces (`pair = {pair.second, pair.first}`), so it is built apart and copied in.
    const built = target.type ? context.lowering.inPlaceArguments(context, expression.right, target.type) : null;
    if (built) {
        // one block for this place in the code, taken the first time it runs: a loop does not grow the arena.
        const slot = context.lowering.allocateTemporaryLocalName(context);
        const held = watIr.localGet(slot, WatNodeType.I32);
        context.lines.push(`    (if (i32.eqz ${watIr.serializeWatNode(held)}) (then ${context.lowering.setLocal(context, slot, watIr.functionCall("$qpiAllocLocals", watIr.i32Constant(target.size)))}))`);
        if (context.lowering.emitConstruct(context, watIr.serializeWatNode(held), target.type!, built)) {
            context.lines.push(`    ${watIr.serializeWatNode(watIr.functionCall("$copyMem", addrIr(target.addr), held, watIr.i32Constant(target.size)))}`);
            return true;
        }
    }

    // any other value reaches the object as it would reach a parameter of its class: as that class, a base, or through a constructor or a conversion function.
    const sourceAddress = target.type ? context.lowering.argAddr(context, expression.right, target.size, target.type) : context.lowering.emitAddress(context, expression.right);
    if (sourceAddress) {
        const copyCall = watIr.functionCall("$copyMem", addrIr(target.addr), addrIr(sourceAddress), watIr.i32Constant(target.size));
        context.lines.push(`    ${watIr.serializeWatNode(copyCall)}`);
        return true;
    }

    context.programAnalysis.warn(
        `unsupported aggregate assignment [${describeShape(expression.left)} = ${describeShape(expression.right)}]`,
        expression.span.line,
    );
    return true;
}

function tryEmitAssetIteratorAssignment(context: FunctionEmissionContext, expression: AssignmentExpression, target: AssignmentTarget): boolean {
    if (
        target.type?.kind !== AstKind.NAME ||
        !/Asset(Ownership|Possession)Iterator$/.test(target.type.name) ||
        (expression.right.kind !== AstKind.CALL && expression.right.kind !== AstKind.CONSTRUCT) ||
        (expression.right.kind === AstKind.CALL &&
            (expression.right.callee.kind !== AstKind.IDENTIFIER || !/Asset(Ownership|Possession)Iterator$/.test(expression.right.callee.name)))
    ) {
        return false;
    }

    const constructorArguments = expression.right.callArguments;
    if (constructorArguments.length) {
        context.lowering.emitAssetIter(
            context,
            {
                kind: AstKind.CALL,
                span: expression.span,
                callArguments: constructorArguments,
                callee: {
                    kind: AstKind.MEMBER_ACCESS,
                    span: expression.span,
                    object: expression.left,
                    member: "begin",
                },
            } as Expression & { kind: AstKind.CALL },
            ContainerEmissionMode.STATEMENT,
        );
    } else {
        const clearIterator = watIr.rawStore("i64.store", null, addrIr(target.addr), watIr.i64Constant(0));
        context.lines.push(`    ${watIr.serializeWatNode(clearIterator)}`);
    }

    return true;
}
