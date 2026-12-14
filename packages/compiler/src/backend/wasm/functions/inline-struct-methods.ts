import { AstKind, UnsupportedFeature, WatNodeType } from "../../../shared/enums";
import { classifyMethodParam, takenByValue } from "../calls/containers";
import { rankOverloads } from "../calls/overload-ranking";
import { unsupportedError } from "../../../semantics/unsupported";
import { FunctionEmissionContext, ResolvedAddress, EMPTY_TEMPLATE_BINDINGS } from "../types";
import type { TypeSpec, Expression, Statement, FunctionDecl, StructDecl } from "../../../ast";
import { addrIr } from "../memory/memory-operations";
import * as watIr from "../wat-ir";
import { constQualifiedTarget, rejectMutatingCallOnReadOnly } from "../memory/address-resolution";
import { bindingOf, declaredConst, type ReferenceSpills } from "../memory/reference-arguments";
function returnsAddress(type: TypeSpec): boolean {
    return type.kind === AstKind.REFERENCE || type.kind === AstKind.POINTER || (type.kind === AstKind.CONST && returnsAddress(type.valueType));
}
// the body of a struct's method a call runs: of several of one name, the one every argument picks, as helpers are told apart.
function calledBody(context: FunctionEmissionContext, struct: StructDecl | null | undefined, method: string, expression: Expression & { kind: AstKind.CALL }, constObject: boolean): FunctionDecl | undefined {
    const bodies = (struct?.members ?? []).filter((member): member is FunctionDecl => member.kind === AstKind.FUNCTION && member.name === method && !!member.body);
    // bodies that all hand back a value are not this path's: the value call ranks them, and this one only names a body the object can call.
    if (bodies.length < 2 || !bodies.some((member) => returnsAddress(member.returnType))) return bodies.find((member) => !constObject || member.isConst || member.isStatic) ?? bodies[0];
    const argumentTypes = expression.callArguments.map((argument) => context.lowering.deduceMethodArgumentType(context, argument));
    const ranked = rankOverloads(context.programAnalysis, bodies.map((member) => ({ member, params: member.params, constMethod: member.isStatic ? undefined : !!member.isConst })), argumentTypes, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS, expression.callArguments.map((argument) => bindingOf(context, argument)), constObject);
    if (!ranked) throw new Error(`no overload of '${struct!.name}::${method}' takes these arguments`);
    if (ranked.tied) throw unsupportedError(UnsupportedFeature.OVERLOAD_CHOICE, expression.span, `${struct!.name}::${method}`);
    return ranked.candidate.member;
}
// Resolve reference-returning inline member calls as addresses.
export function tryInlineStructMethod(
    context: FunctionEmissionContext,
    expression: Expression & {
        kind: AstKind.CALL;
    },
): ResolvedAddress | null {
    if (expression.callee.kind !== AstKind.MEMBER_ACCESS) return null;
    const method = expression.callee.member;
    const objNode = context.lowering.resolveExpressionAddress(context, expression.callee.object);
    if (!objNode || !objNode.layout || !objNode.type) return null;
    const struct = context.programAnalysis.structOf(objNode.type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);
    if (!struct) return null;
    const fn = calledBody(context, struct, method, expression, !!objNode.readOnly);
    if (!fn) return null;
    rejectMutatingCallOnReadOnly(context, objNode, fn, `${struct.name}::${method}`, expression.span);
    // Keep scalar-returning methods on the normal value-call path.
    if (!returnsAddress(fn.returnType)) return null;
    const addr = emitInlineStructMethod(context, objNode, fn, expression.callArguments);
    const readOnly = constQualifiedTarget(fn.returnType) ? `${struct.name}::${method} returns a const reference` : undefined;
    return { addr, type: objNode.type, size: objNode.size, layout: objNode.layout, readOnly };
}
export function inlineMethodInfo(
    context: FunctionEmissionContext,
    expression: Expression & {
        kind: AstKind.CALL;
    },
): {
    object: ResolvedAddress;
    fn: FunctionDecl;
} | null {
    if (expression.callee.kind !== AstKind.MEMBER_ACCESS) return null;
    const object = context.lowering.resolveExpressionAddress(context, expression.callee.object);
    if (!object?.type || !object.layout) return null;
    if (object.type.kind === AstKind.TEMPLATE_INSTANCE) return null;
    const struct = context.programAnalysis.structOf(object.type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);
    const method = expression.callee.member;
    const fn = calledBody(context, struct, method, expression, !!object.readOnly);
    return fn ? { object, fn } : null;
}
export function renameInlineLocals(body: Statement, suffix: string): Statement {
    const names = new Map<string, string>();
    const collect = (value: unknown): void => {
        if (!value || typeof value !== "object") return;
        if (Array.isArray(value)) {
            for (const item of value) collect(item);
            return;
        }
        const node = value as Record<string, unknown>;
        if (node.kind === AstKind.VARIABLE && node.isMember === false && typeof node.name === "string") {
            names.set(node.name, `${node.name}${suffix}`);
        }
        for (const child of Object.values(node)) collect(child);
    };
    collect(body);
    const clone = (value: unknown): unknown => {
        if (!value || typeof value !== "object") return value;
        if (Array.isArray(value)) return value.map(clone);
        const node = value as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const [key, child] of Object.entries(node)) out[key] = clone(child);
        if ((node.kind === AstKind.IDENTIFIER || (node.kind === AstKind.VARIABLE && node.isMember === false)) && typeof node.name === "string") {
            out.name = names.get(node.name) ?? node.name;
        }
        return out;
    };
    return clone(body) as Statement;
}
// Inline a struct method while retaining its object address in a temporary.
export function emitInlineStructMethod(
    context: FunctionEmissionContext,
    objNode: ResolvedAddress,
    fn: FunctionDecl,
    callArguments: Expression[],
): string {
    const self = context.lowering.allocateTemporaryLocalName(context);
    context.lines.push(`    ${context.lowering.setLocal(context, self, addrIr(objNode.addr))}`);
    const bind = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
    const params: NonNullable<FunctionEmissionContext["params"]> = new Map();
    const spills: ReferenceSpills = new Map();
    for (let parameterIndex = 0; parameterIndex < fn.params.length; parameterIndex++) {
        const parameter = fn.params[parameterIndex];
        const cls = classifyMethodParam(context.programAnalysis, parameter, bind);
        let slot: string;
        do slot = `marg${context.tmpCount++}`;
        while (context.localVars.has(slot) || context.params?.has(slot));
        context.localVars.set(slot, { wasmType: cls.wasmType });
        const argument = callArguments[parameterIndex] ?? parameter.defaultValue;
        const paramType = context.programAnalysis.substInBindings(context.programAnalysis.derefType(parameter.type), bind);
        if (argument) {
            const size = context.programAnalysis.sizeOfType(paramType, bind);
            const value = takenByValue(cls)
                ? addrIr(context.lowering.initialValueAddress(context, argument, size, paramType))
                : cls.isAddr
                  ? addrIr(context.lowering.argAddr(context, argument, size, paramType, cls.readOnlyRef === true, spills))
                  : context.lowering.lowerValueExpression(context, argument);
            context.lines.push(`    ${context.lowering.setLocal(context, slot, value)}`);
        }
        // a class taken by value is the body's own object: what the body writes stays out of the caller's.
        if (argument && takenByValue(cls)) {
            const size = context.programAnalysis.sizeOfType(paramType, bind);
            const own = context.lowering.allocateScratchSlot(context, size);
            context.lines.push(`    ${watIr.serializeWatNode(watIr.functionCall("$copyMem", addrIr(own), watIr.localGet(slot, WatNodeType.I32), watIr.i32Constant(size)))}`);
            context.lines.push(`    ${context.lowering.setLocal(context, slot, addrIr(own))}`);
        }
        // Keep dependent fields concrete inside the inlined body: leaving `T` made a `const T&` parameter fall back to a signed 32-bit load.
        params.set(parameter.name, {
            wasmType: cls.wasmType,
            isAddr: cls.isAddr,
            type: paramType,
            local: slot,
            readOnly: declaredConst(parameter.name, parameter.type),
        });
    }
    const save = {
        thisLayout: context.thisLayout,
        thisReadOnly: context.thisReadOnly,
        thisType: context.thisType,
        thisAddr: context.thisAddr,
        params: context.params,
        inlineMethod: context.inlineMethod,
        retIsValue: context.retIsValue,
        retAddr: context.retAddr,
        retAggSize: context.retAggSize,
        retType: context.retType,
        inlineReturnLabel: context.inlineReturnLabel,
        retTypeName: context.retTypeName,
    };
    context.thisLayout = objNode.layout ?? undefined;
    context.thisReadOnly = fn.isConst ? `'${fn.name}' is a const method` : undefined;
    context.thisType = objNode.type ?? undefined;
    context.thisAddr = `(local.get $${self})`;
    context.params = params;
    context.inlineMethod = true;
    context.retIsValue = false;
    context.retAddr = undefined;
    context.retAggSize = undefined;
    context.retType = context.programAnalysis.derefType(fn.returnType);
    context.retTypeName = fn.returnType.kind === AstKind.NAME ? fn.returnType.name : undefined;
    const returnLabel = `$inline_return_${context.loopCount++}`;
    context.inlineReturnLabel = returnLabel;
    // a method body cannot see its caller's locals: while it is lowered they are out of reach, so a member or parameter of the same name is not mistaken for one.
    const callerNames = { localVars: context.localVars, refLocals: context.refLocals, scratchpadLocals: context.scratchpadLocals };
    context.localVars = new Map();
    context.refLocals = undefined;
    context.scratchpadLocals = undefined;
    // Hoist inlined locals because the outer pre-scan cannot see them.
    const body = fn.body ? renameInlineLocals(fn.body, `__inline${context.tmpCount++}`) : undefined;
    if (body) context.lowering.collectFunctionLocals(body, context);
    // the body runs in place, so the slots are filled just before it and read back just after, in the caller's own names.
    const copyIns = [...spills.values()].map((spill) => `    ${spill.storeIn}`);
    const readBacks = [...spills.values()].map((spill) => `    ${spill.writeBack}`);
    context.lines.push(...copyIns, `    (block ${returnLabel}`);
    if (body) context.lowering.emitStatement(context, body);
    context.lines.push("    )");
    // the body's locals are wasm locals of the caller's function all the same, so they join its list.
    for (const [name, local] of context.localVars) {
        if (callerNames.localVars.has(name)) throw new Error(`a local of an inlined method collides with '${name}' in its caller`);
        callerNames.localVars.set(name, local);
    }
    Object.assign(context, save, callerNames);
    context.lines.push(...readBacks);
    return `(local.get $${self})`;
}
