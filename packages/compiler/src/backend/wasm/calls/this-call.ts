import { AstKind, WatNodeType } from "../../../shared/enums";
import { argumentAddress } from "./call-shape";
import { compileContainerMethod, takenByValue } from "./containers";
import { addrIr } from "../memory/memory-operations";
import { rejectMutatingCallOnReadOnly } from "../memory/address-resolution";
import { FunctionEmissionContext, EMPTY_TEMPLATE_BINDINGS } from "../types";
import type { TypeSpec, Expression } from "../../../ast";
import * as watIr from "../wat-ir";
import { aheadOfExpression, bindingOf, callThenWriteBacks, constReferenceTarget, spillForMutableReference, type ReferenceSpills } from "../memory/reference-arguments";
export function emitThisCall(
    context: FunctionEmissionContext,
    expression: Expression & {
        kind: AstKind.CALL;
    },
    valueWanted: boolean,
): string | null {
    if (!context.thisType || context.thisType.kind !== AstKind.TEMPLATE_INSTANCE || expression.callee.kind !== AstKind.IDENTIFIER) return null;
    const methodName = expression.callee.name;
    // memory builtins used by container bodies: reset → setMem(this, ...); removeByIndex → setMem(&elem, ...).
    if ((methodName === "setMem" || methodName === "copyMem") && !valueWanted) {
        const destination = argumentAddress(context, expression, 0);
        if (methodName === "copyMem") {
            const src = argumentAddress(context, expression, 1);
            context.lines.push(
                `    ${watIr.serializeWatNode(watIr.functionCall("$copyMem", addrIr(destination), addrIr(src), watIr.operation("i32.wrap_i64", context.lowering.lowerValueExpression(context, expression.callArguments[2]))))}`,
            );
        } else {
            context.lines.push(
                `    ${watIr.serializeWatNode(watIr.functionCall("$setMem", addrIr(destination), watIr.operation("i32.wrap_i64", context.lowering.lowerValueExpression(context, expression.callArguments[1])), watIr.operation("i32.wrap_i64", context.lowering.lowerValueExpression(context, expression.callArguments[2]))))}`,
            );
        }
        return "";
    }
    // Resolve the dependent static call through the actual HashFunc binding — for the default HashFunction<KeyT> body and for contract-provided hashers.
    if (methodName.endsWith("::hash")) {
        const targetName = methodName.slice(0, methodName.lastIndexOf("::"));
        const bound = context.thisBind?.types.get(targetName);
        const target:
            | (TypeSpec & {
                  kind: AstKind.TEMPLATE_INSTANCE;
              })
            | null =
            bound?.kind === AstKind.TEMPLATE_INSTANCE
                ? bound
                : bound?.kind === AstKind.NAME
                  ? { kind: AstKind.TEMPLATE_INSTANCE, name: bound.name, callArguments: [] }
                  : null;
        if (!target) throw new Error(`dependent hash target '${methodName}' is not bound`);
        const cm = compileContainerMethod(context.programAnalysis, target, "hash", expression.callArguments.length);
        if (!cm || cm.retKind !== WatNodeType.I64) {
            throw new Error(`authoritative QPI method ${target.name}::hash could not be lowered`);
        }
        const methodArgumentOperands = cm.functionParameters.map((fp, index) => {
            const methodArgument = expression.callArguments[index] ?? fp.defaultValue;
            if (!methodArgument) throw new Error(`${target.name}::hash is missing required argument ${index + 1}`);
            if (!fp.isAddr) return context.lowering.emitValue(context, methodArgument);
            const direct = context.lowering.emitAddress(context, methodArgument);
            if (direct) return direct;
            const spill = context.lowering.allocateScratchSlotNode(
                context,
                Math.max(8, context.programAnalysis.sizeOfType(context.programAnalysis.derefType(fp.type), context.thisBind ?? EMPTY_TEMPLATE_BINDINGS)),
            );
            context.lines.push(
                `    ${watIr.serializeWatNode(watIr.rawStore("i64.store", null, spill, context.lowering.lowerValueExpression(context, methodArgument)))}`,
            );
            return watIr.serializeWatNode(spill);
        });
        return `(call ${cm.label} (local.get $this)${methodArgumentOperands.length ? " " + methodArgumentOperands.join(" ") : ""})`;
    }
    // Compile sibling calls against this container instance.
    const methodNameOnly = methodName.startsWith(`${context.thisType.name}::`) ? methodName.slice(context.thisType.name.length + 2) : methodName;
    const ownerName = context.thisType.name;
    const cm = compileContainerMethod(context.programAnalysis, context.thisType, methodNameOnly, expression.callArguments.length, { types: () => expression.callArguments.map((argument) => context.lowering.deduceMethodArgumentType(context, argument)), bindings: () => expression.callArguments.map((argument) => bindingOf(context, argument)), constObject: !!context.thisReadOnly });
    if (!cm) return null;
    rejectMutatingCallOnReadOnly(context, { readOnly: context.thisReadOnly }, cm, `${ownerName}::${methodNameOnly}`, expression.span);
    const spills: ReferenceSpills = new Map();
    const methodArgumentOperands = cm.functionParameters.map((fp, fnParamIndex) => {
        const methodArgument = expression.callArguments[fnParamIndex] ?? fp.defaultValue;
        if (!methodArgument) throw new Error(`${ownerName}::${methodNameOnly} is missing required argument ${fnParamIndex + 1}`);
        if (methodArgument.kind === AstKind.NULLPTR_LITERAL) return fp.isAddr ? "(i32.const 0)" : "(i64.const 0)";
        if (!fp.isAddr) return context.lowering.emitValue(context, methodArgument);
        // a scalar local given to a mutable reference is asked first: emitAddress would answer with a member of the same name.
        const referent = fp.concreteType ?? context.programAnalysis.derefType(fp.type);
        if (takenByValue(fp)) return context.lowering.initialValueAddress(context, methodArgument, context.programAnalysis.sizeOfType(referent, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS), referent);
        if (referent.kind === AstKind.REFERENCE || context.programAnalysis.isAggregateType(referent)) return context.lowering.argAddr(context, methodArgument, context.programAnalysis.sizeOfType(referent, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS), referent, fp.readOnlyRef === true, spills);
        const spilled = fp.readOnlyRef === true ? constReferenceTarget(context, methodArgument, referent, spills) : spillForMutableReference(context, methodArgument, spills);
        if (spilled) return spilled;
        const emittedAddress = context.lowering.emitAddress(context, methodArgument);
        if (emittedAddress) return emittedAddress;
        // what is left is a value bound to a const reference: the callee reads a copy.
        const copy = context.lowering.allocateScratchSlotNode(context, 8);
        context.lines.push(`    ${watIr.serializeWatNode(watIr.rawStore("i64.store", null, copy, context.lowering.lowerValueExpression(context, methodArgument)))}`);
        return watIr.serializeWatNode(copy);
    });
    const call = `(call ${cm.label} (local.get $this) ${methodArgumentOperands.join(" ")})`;
    if (valueWanted) {
        if (cm.retKind !== WatNodeType.I64) {
            throw new Error(`void or aggregate method ${context.thisType.name}::${methodNameOnly} used as a scalar`);
        }
        return spills.size ? aheadOfExpression(context, callThenWriteBacks(context, call, WatNodeType.I64, spills)) : call;
    }
    context.lines.push(`    ${callThenWriteBacks(context, cm.retKind === WatNodeType.I64 ? `(drop ${call})` : call, WatNodeType.VOID, spills)}`);
    return "";
}
