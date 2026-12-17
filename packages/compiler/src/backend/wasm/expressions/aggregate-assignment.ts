import { AssignOp, AstKind, ContainerEmissionMode, WatNodeType } from "../../../shared/enums";
import { describeShape } from "../calls/call-shape";
import { addrIr } from "../memory/memory-operations";
import type { FunctionEmissionContext } from "../types";
import type { Expression, TypeSpec } from "../../../ast";
import * as watIr from "../wat-ir";
import type { AssignmentExpression, AssignmentTarget } from "./assignment-types";

export function tryEmitAggregateAssignment(context: FunctionEmissionContext, expression: AssignmentExpression, target: AssignmentTarget | null): boolean {
    if (!target || expression.operator !== AssignOp.ASSIGN || !context.lowering.isAggregate(context, target.type, target.size)) {
        return false;
    }

    const held = context.heldLvalues?.get(expression.right);
    const iteratorArguments = held ? null : assetIteratorArguments(expression.right, target);
    if (iteratorArguments) {
        startAssetIterator(context, expression.left, target.addr, iteratorArguments);
        return true;
    }

    const sourceAddress = held?.addr ?? assignedObject(context, expression.right, target);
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

/** The address of the object an assignment copies into a class that declares no `operator=` for it. */
export function assignedObject(context: FunctionEmissionContext, right: Expression, target: AssignmentTarget): string | null {
    const iteratorArguments = assetIteratorArguments(right, target);
    if (iteratorArguments) {
        const slot = context.lowering.allocateScratchSlot(context, target.size);
        const iterator: Expression = { kind: AstKind.IDENTIFIER, name: "iterator", span: right.span };
        const holding = (context.heldLvalues ??= new Map());
        holding.set(iterator, { ...target, addr: slot });
        startAssetIterator(context, iterator, slot, iteratorArguments);
        holding.delete(iterator);
        return slot;
    }

    // a braced list or a temporary of the class may read the object it replaces (`pair = {pair.second, pair.first}`), so it is built apart and copied in.
    const built = target.type ? context.lowering.inPlaceArguments(context, right, target.type) : null;
    if (built) {
        // one block for this place in the code, taken the first time it runs: a loop does not grow the arena.
        const slot = context.lowering.allocateTemporaryLocalName(context);
        const held = watIr.serializeWatNode(watIr.localGet(slot, WatNodeType.I32));
        context.lines.push(`    (if (i32.eqz ${held}) (then ${context.lowering.setLocal(context, slot, watIr.functionCall("$qpiAllocLocals", watIr.i32Constant(target.size)))}))`);
        if (context.lowering.emitConstruct(context, held, target.type!, built)) return held;
    }

    // any other value reaches the object as it would reach a parameter of its class: as that class, a base, or through a constructor or a conversion function.
    return target.type ? context.lowering.argAddr(context, right, target.size, target.type) : context.lowering.emitAddress(context, right);
}

// `AssetOwnershipIterator(asset, select)` given for an iterator, as the arguments that start one.
function assetIteratorArguments(right: Expression, target: AssignmentTarget): Expression[] | null {
    const isIterator = (type: TypeSpec | null): boolean => type?.kind === AstKind.NAME && /Asset(Ownership|Possession)Iterator$/.test(type.name);

    if (!isIterator(target.type) || (right.kind !== AstKind.CALL && right.kind !== AstKind.CONSTRUCT)) return null;
    if (right.kind === AstKind.CALL && (right.callee.kind !== AstKind.IDENTIFIER || !isIterator({ kind: AstKind.NAME, name: right.callee.name }))) return null;

    return right.callArguments;
}

function startAssetIterator(context: FunctionEmissionContext, iterator: Expression, address: string, callArguments: Expression[]): void {
    const { span } = iterator;

    if (callArguments.length) {
        context.lowering.emitAssetIter(context, { kind: AstKind.CALL, span, callArguments, callee: { kind: AstKind.MEMBER_ACCESS, span, object: iterator, member: "begin", arrow: false } }, ContainerEmissionMode.STATEMENT);
    } else {
        context.lines.push(`    ${watIr.serializeWatNode(watIr.rawStore("i64.store", null, addrIr(address), watIr.i64Constant(0)))}`);
    }
}
