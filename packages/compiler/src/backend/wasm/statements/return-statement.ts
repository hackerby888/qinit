import { AstKind, WatNodeType } from "../../../shared/enums";
import { addrIr, narrowCast } from "../memory/memory-operations";
import { pointerValue } from "../memory/reference-arguments";
import type { FunctionEmissionContext } from "../types";
import type { Statement } from "../../../ast";
import * as watIr from "../wat-ir";

type ReturnStatement = Extract<Statement, { kind: AstKind.RETURN }>;

// A return either writes the output struct and falls through, or yields a scalar; inlined methods keep their value on the stack instead of emitting a return.
export function emitReturnStatement(context: FunctionEmissionContext, statement: ReturnStatement): void {
    if (context.inlineReturnLabel) {
        context.lines.push(`    (br ${context.inlineReturnLabel})`);
        return;
    }
    // Ignore value emission for inline `return *this`; the object flows by address.
    if (context.inlineMethod) return;
    if (statement.value && context.retAddr) {
        const built = context.retType ? context.lowering.inPlaceArguments(context, statement.value, context.retType) : null;
        if (built) {
            if (!context.lowering.emitConstruct(context, context.retAddr, context.retType!, built)) {
                throw new Error("aggregate return initializer could not be constructed");
            }
        } else {
            // the value reaches the caller's destination as it would reach a parameter of the return type: as that class, a base, or through a constructor or a conversion function.
            // a local returned by its name is the returned object itself, as clang builds it; any other object is copied out.
            const named = statement.value.kind === AstKind.IDENTIFIER ? context.localVars.get(statement.value.name)?.type : undefined;
            const elided = !!named && named.kind !== AstKind.REFERENCE && named.kind !== AstKind.POINTER;
            if (context.retType && !elided) {
                context.lowering.storeInitialValue(context, context.retAddr, statement.value, context.retAggSize!, context.retType);
            } else {
                const src = context.retType ? context.lowering.argAddr(context, statement.value, context.retAggSize!, context.retType) : context.lowering.emitAddress(context, statement.value);
                if (!src) throw new Error("aggregate return expression is not addressable");
                context.lines.push(`    ${watIr.serializeWatNode(watIr.functionCall("$copyMem", addrIr(context.retAddr!), addrIr(src), watIr.i32Constant(context.retAggSize!)))}`);
            }
        }
        context.lowering.emitScratchpadReleases(context, 0, false);
        context.lines.push(`    (return)`);
    } else if (statement.value && context.retIsAddr) {
        // Apply reference-returning compound assignments before returning.
        let addr: string | null;
        if (context.retPointer) {
            addr = pointerValue(context, statement.value);
        } else if (statement.value.kind === AstKind.ASSIGN) {
            const assignment = statement.value;
            addr = context.lowering.rightSideFirst(context, assignment, () => {
                context.lowering.emitAssignment(context, assignment);
                return context.lowering.emitAddress(context, assignment.left);
            });
        } else {
            addr = context.lowering.emitAddress(context, statement.value);
            // a number stepped in place: the step runs, and the number is what is returned.
            if (!addr && statement.value.kind === AstKind.PREFIX_OP) {
                context.lines.push(`    ${context.lowering.emitDiscardedExpression(context, statement.value)}`);
                addr = context.lowering.emitAddress(context, statement.value.argument);
            }
        }
        if (!addr) {
            context.programAnalysis.warn("reference return expression is not addressable", statement.span.line);
            context.lines.push("    (return (i32.const 0))");
            return;
        }
        const result = context.lowering.allocateTemporaryLocalName(context);
        context.lines.push(`    (local.set $${result} ${addr})`);
        context.lowering.emitScratchpadReleases(context, 0, false);
        context.lines.push(`    (return (local.get $${result}))`);
    } else if (statement.value && context.retIsValue) {
        // `return e` converts e to the declared return type (sub-64-bit returns truncate / sign-extend).
        const value = narrowCast(context.lowering.emitValue(context, statement.value), context.retTypeName);
        if (context.scratchpadScope?.length) {
            const result = context.lowering.allocateTemporaryLocalName(context);
            context.localVars.set(result, { wasmType: WatNodeType.I64 });
            context.lines.push(`    (local.set $${result} ${value})`);
            context.lowering.emitScratchpadReleases(context, 0, false);
            context.lines.push(`    (return (local.get $${result}))`);
        } else {
            context.lines.push(`    (return ${value})`);
        }
    } else {
        context.lowering.emitScratchpadReleases(context, 0, false);
        context.lines.push(`    (return)`);
    }
}
