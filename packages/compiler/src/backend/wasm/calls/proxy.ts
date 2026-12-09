import { AstKind, WatNodeType } from "../../../shared/enums";
import { getFunctionLoweringServices } from "../functions/function-lowering-registry";
import { classifyMethodParam, takenByValue } from "./containers";
import { ProgramAnalysis } from "../../../semantics/program-analysis";
import { qpiWrapperMethod } from "./call-shape";
import { FunctionEmissionContext, EMPTY_TEMPLATE_BINDINGS, CompiledMethod, TemplateBindings, FieldLayout } from "../types";
import type { TypeSpec, Expression, FunctionTemplateDecl } from "../../../ast";
import * as watIr from "../wat-ir";
export const PROXY_PROCEDURE_METHODS = new Set(["setProposal", "clearProposal", "vote"]);
// Resolve `qpi(X)`'s wrapped object X to a concrete ProposalVoting<P,D> instance + its address.
export function resolveProxyTarget(
    context: FunctionEmissionContext,
    xExpr: Expression,
): {
    addr: string;
    pvType: TypeSpec & {
        kind: AstKind.TEMPLATE_INSTANCE;
    };
} | null {
    const node = context.lowering.resolveExpressionAddress(context, xExpr);
    if (!node || !node.type) return null;
    let pvt: TypeSpec | null = node.type;
    for (let index = 0; index < 8 && pvt?.kind === AstKind.NAME; index++) pvt = context.programAnalysis.typedefs.get(pvt.name) ?? null;
    if (!pvt || pvt.kind !== AstKind.TEMPLATE_INSTANCE || pvt.name !== "ProposalVoting") return null;
    // resolve the ProposalVoting args (ProposersAndVotersT/ProposalDataT contract typedefs) to concrete types
    const callArguments = pvt.callArguments.map((argument) => context.programAnalysis.resolveType(argument, EMPTY_TEMPLATE_BINDINGS));
    return {
        addr: node.addr,
        pvType: {
            kind: AstKind.TEMPLATE_INSTANCE,
            name: "ProposalVoting",
            callArguments,
            span: pvt.span,
        },
    };
}
// Lower `qpi(X).method(args)` to a call of the real qpi.h proxy method compiled against ProposalVoting<P,D>.
export function emitProposalProxyCall(
    context: FunctionEmissionContext,
    expression: Expression & {
        kind: AstKind.CALL;
    },
    valueWanted: boolean,
): string | null {
    const method = qpiWrapperMethod(expression);
    if (!method) return null;
    const xExpr = (
        (expression.callee as any).object as Expression & {
            kind: AstKind.CALL;
        }
    ).callArguments[0];
    if (!xExpr) return null;
    const target = resolveProxyTarget(context, xExpr);
    if (!target) return null;
    const proxyClass = PROXY_PROCEDURE_METHODS.has(method) ? "QpiContextProposalProcedureCall" : "QpiContextProposalFunctionCall";
    const cm = compileProxyMethod(context.programAnalysis, target.pvType, proxyClass, method, proxyOverload(context, target.pvType, proxyClass, method, expression.callArguments));
    if (!cm) return null;
    return callProxy(context, cm, target.addr, target.pvType, expression.callArguments, valueWanted);
}
// `qpi(X).method(args)` whose method returns an aggregate: emit the call writing into a fresh slot and return the slot
export function emitProposalProxyAddr(
    context: FunctionEmissionContext,
    expression: Expression & {
        kind: AstKind.CALL;
    },
): string | null {
    const method = qpiWrapperMethod(expression);
    if (!method) return null;
    const xExpr = (
        (
            expression.callee as Expression & {
                kind: AstKind.MEMBER_ACCESS;
            }
        ).object as Expression & {
            kind: AstKind.CALL;
        }
    ).callArguments[0];
    if (!xExpr) return null;
    const target = resolveProxyTarget(context, xExpr);
    if (!target) return null;
    const proxyClass = PROXY_PROCEDURE_METHODS.has(method) ? "QpiContextProposalProcedureCall" : "QpiContextProposalFunctionCall";
    const cm = compileProxyMethod(context.programAnalysis, target.pvType, proxyClass, method, proxyOverload(context, target.pvType, proxyClass, method, expression.callArguments));
    if (!cm || !cm.retAgg) return null;
    const bind = context.programAnalysis.bindContainer(target.pvType.name, target.pvType.callArguments);
    const methodArgumentOperands = cm.functionParameters.map((methodParameter, methodParameterIndex) => {
        const callArgument = expression.callArguments[methodParameterIndex];
        if (!callArgument) return methodParameter.isAddr ? "(i32.const 0)" : "(i64.const 0)";
        const paramType = context.programAnalysis.substInBindings(context.programAnalysis.derefType(methodParameter.type), bind);
        if (takenByValue(methodParameter)) return context.lowering.initialValueAddress(context, callArgument, context.programAnalysis.sizeOfType(paramType, bind), paramType);
        return methodParameter.isAddr ? context.lowering.argAddr(context, callArgument, context.programAnalysis.sizeOfType(paramType, bind), paramType, methodParameter.readOnlyRef === true) : context.lowering.emitValue(context, callArgument);
    });
    const scratchAddress = context.lowering.allocateScratchSlot(context, cm.retAgg!);
    context.lines.push(
        `    (call ${cm.label} ${scratchAddress} ${target.addr} (i32.const 0)${methodArgumentOperands.length ? " " + methodArgumentOperands.join(" ") : ""})`,
    );
    return scratchAddress;
}
// Compile bare sibling calls against the current proxy class.
export function emitProxySiblingCall(
    context: FunctionEmissionContext,
    expression: Expression & {
        kind: AstKind.CALL;
    },
    valueWanted: boolean,
): string | null {
    if (!context.proxyClass || expression.callee.kind !== AstKind.IDENTIFIER) return null;
    const method = expression.callee.name;
    const known =
        context.programAnalysis.templateMethods.get(context.proxyClass)?.has(method) ||
        context.programAnalysis.templateMethods.get("QpiContextProposalFunctionCall")?.has(method);
    if (!known) return null;
    const pvType = context.refLocals?.get("pv");
    if (!pvType || pvType.kind !== AstKind.TEMPLATE_INSTANCE) return null;
    const cm = compileProxyMethod(context.programAnalysis, pvType, context.proxyClass, method, proxyOverload(context, pvType, context.proxyClass, method, expression.callArguments));
    if (!cm) return null;
    return callProxy(context, cm, "(local.get $pv)", pvType, expression.callArguments, valueWanted);
}
// Pass the proposal address, dummy QPI context, and method arguments.
export function callProxy(
    context: FunctionEmissionContext,
    cm: CompiledMethod,
    self: string,
    pvType: TypeSpec & {
        kind: AstKind.TEMPLATE_INSTANCE;
    },
    callArguments: Expression[],
    valueWanted: boolean,
): string {
    const bind = context.programAnalysis.bindContainer(pvType.name, pvType.callArguments);
    const methodArgumentOperands = cm.functionParameters.map((methodParameter, methodParameterIndex) => {
        const callArgument = callArguments[methodParameterIndex];
        if (!callArgument) return methodParameter.isAddr ? "(i32.const 0)" : "(i64.const 0)";
        const paramType = context.programAnalysis.substInBindings(context.programAnalysis.derefType(methodParameter.type), bind);
        if (takenByValue(methodParameter)) return context.lowering.initialValueAddress(context, callArgument, context.programAnalysis.sizeOfType(paramType, bind), paramType);
        return methodParameter.isAddr ? context.lowering.argAddr(context, callArgument, context.programAnalysis.sizeOfType(paramType, bind), paramType, methodParameter.readOnlyRef === true) : context.lowering.emitValue(context, callArgument);
    });
    // Write aggregate proxy returns through a leading destination slot.
    if (cm.retAgg) {
        const scratchAddress = context.lowering.allocateScratchSlot(context, cm.retAgg);
        context.lines.push(
            `    (call ${cm.label} ${scratchAddress} ${self} (i32.const 0)${methodArgumentOperands.length ? " " + methodArgumentOperands.join(" ") : ""})`,
        );
        if (!valueWanted) return "";
        throw new Error("aggregate proposal method return used as a scalar");
    }
    const call = `(call ${cm.label} ${self} (i32.const 0)${methodArgumentOperands.length ? " " + methodArgumentOperands.join(" ") : ""})`;
    if (valueWanted) {
        if (cm.retKind !== WatNodeType.I64) throw new Error("void proposal method used as a value");
        return call;
    }
    context.lines.push(
        cm.retKind === WatNodeType.I64
            ? `    ${watIr.serializeWatNode(watIr.operation("drop", watIr.rawWatNode(call, WatNodeType.I64, "unconverted: proxy method call")))}`
            : `    ${call}`,
    );
    return "";
}
// the two type parameters every proposal proxy class is declared with.
function proxyBindings(pvType: TypeSpec & { kind: AstKind.TEMPLATE_INSTANCE }): TemplateBindings {
    const [proposalHandlingType, proposalDataType] = pvType.callArguments;

    return {
        types: new Map([
            ["ProposerAndVoterHandlingType", proposalHandlingType],
            ["ProposalDataType", proposalDataType],
        ]),
        values: new Map(),
        structs: new Map(),
    };
}

// `vote(voter, one vote)` and `vote(voter, several votes)` share a name and an arity, so the struct arguments say which one a call names.
// undefined when the method has one definition; a call that fits none, or more than one, is refused.
function proxyOverload(
    context: FunctionEmissionContext,
    pvType: TypeSpec & { kind: AstKind.TEMPLATE_INSTANCE },
    proxyClass: string,
    method: string,
    callArguments: Expression[],
): FunctionTemplateDecl | undefined {
    const takesTheCount = (definition: FunctionTemplateDecl) => (definition.functionParameters ?? []).length === callArguments.length;
    const candidates = [proxyClass, "QpiContextProposalFunctionCall"].map((owner) => (context.programAnalysis.methodBodies.get(owner)?.get(method) ?? []).filter(takesTheCount)).find((bodies) => bodies.length) ?? [];
    if (candidates.length < 2) return undefined;

    const bind = proxyBindings(pvType);
    const structKey = (type: TypeSpec | null | undefined, bindings: TemplateBindings): string | null => {
        const resolved = type ? context.programAnalysis.resolveType(context.programAnalysis.substInBindings(context.programAnalysis.derefType(type), bindings), bindings) : null;

        return resolved && context.programAnalysis.isAggregateType(resolved) ? context.programAnalysis.typeKey(resolved) : null;
    };
    // an entry's `input`, `output` and `locals` resolve to a layout with no type name, so those are matched by size.
    const argumentShapes = callArguments.map((argument) => {
        const resolved = context.lowering.resolveExpressionAddress(context, argument);

        return { key: structKey(resolved?.type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS), size: resolved && !resolved.type ? resolved.size : null };
    });
    const fitting = candidates.filter((candidate) =>
        (candidate.functionParameters ?? []).every((parameter, index) => {
            const wanted = structKey(parameter.type, bind);
            const given = argumentShapes[index];
            if (wanted === null || !given) return true;
            if (given.key !== null) return wanted === given.key;

            return given.size === null || given.size === context.programAnalysis.sizeOfType(context.programAnalysis.substInBindings(context.programAnalysis.derefType(parameter.type), bind), bind);
        }),
    );
    if (fitting.length !== 1) throw new Error(`cannot tell which ${proxyClass}::${method} overload this call names: ${fitting.length} of ${candidates.length} fit its arguments`);

    return fitting[0];
}

// Compile or reuse a ProposalVoting proxy method from its qpi.h body.
export function compileProxyMethod(
    programAnalysis: ProgramAnalysis,
    pvType: TypeSpec & {
        kind: AstKind.TEMPLATE_INSTANCE;
    },
    proxyClass: string,
    method: string,
    overload?: FunctionTemplateDecl,
): CompiledMethod | null {
    let def = overload ?? programAnalysis.templateMethods.get(proxyClass)?.get(method);
    if (!def) def = programAnalysis.templateMethods.get("QpiContextProposalFunctionCall")?.get(method); // FunctionCall base
    if (!def || !def.body) return null;
    const [proposalHandlingType, proposalDataType] = pvType.callArguments;
    const overloadSuffix = overload ? `@${programAnalysis.declarationId(overload.body!)}` : "";
    const cacheKey = `proxy:${proxyClass}<${programAnalysis.typeKeyOf(proposalHandlingType)},${programAnalysis.typeKeyOf(proposalDataType)}>::${method}${overloadSuffix}`;
    const cached = programAnalysis.compiledMethods.get(cacheKey);
    if (cached) return cached;
    const bind = proxyBindings(pvType);
    const functionParameters = (def.functionParameters ?? []).map((parameter) => classifyMethodParam(programAnalysis, parameter, bind));
    const retT = programAnalysis.substInBindings(programAnalysis.derefType(def.returnType), bind);
    const isAggRet = !programAnalysis.isVoidType(def.returnType) && programAnalysis.isAggregateType(retT);
    const retKind = programAnalysis.isVoidType(def.returnType) || isAggRet ? WatNodeType.VOID : WatNodeType.I64;
    const retAgg = isAggRet ? programAnalysis.sizeOfType(retT, bind) : undefined;
    const cm: CompiledMethod = {
        label: `$PV${programAnalysis.compiledMethods.size}_${proxyClass}_${method}`,
        functionParameters,
        retKind,
        retAgg,
        retType: retT,
    };
    programAnalysis.compiledMethods.set(cacheKey, cm); // register before emitting so recursive/sibling calls resolve
    try {
        programAnalysis.emittedMethodOrder.push(emitProxyMethodFn(programAnalysis, cm, def, pvType, bind, proxyClass));
    } catch (entry: any) {
        programAnalysis.warn(`failed to compile proxy ${cacheKey}: ${entry.message}`, def.span?.line ?? 0);
        programAnalysis.compiledMethods.delete(cacheKey);
        throw entry;
    }
    return cm;
}
export function emitProxyMethodFn(
    programAnalysis: ProgramAnalysis,
    cm: CompiledMethod,
    def: FunctionTemplateDecl,
    pvType: TypeSpec & {
        kind: AstKind.TEMPLATE_INSTANCE;
    },
    bind: TemplateBindings,
    proxyClass: string,
): string {
    const empty = { size: 0, align: 1, fields: new Map<string, FieldLayout>() };
    const lookup = programAnalysis.namespaceContextOf(def);
    const context: FunctionEmissionContext = {
        programAnalysis,
        state: empty,
        in: empty,
        out: empty,
        locals: empty,
        localVars: new Map(),
        lines: [],
        tmpCount: 0,
        loops: [],
        loopCount: 0,
        params: new Map(),
        retIsValue: cm.retKind === WatNodeType.I64,
        thisBind: bind,
        proxyClass,
        sourceNamespace: lookup.sourceNamespace,
        usingNamespaces: lookup.usingNamespaces,
        refLocals: new Map([["pv", pvType as TypeSpec]]),
        lowering: getFunctionLoweringServices(),
    };
    if (cm.retAgg) {
        context.retAddr = "(local.get $__qinit_ret)";
        context.retAggSize = cm.retAgg;
        context.retType = cm.retType;
    }
    // `qpi` (member) is a dummy address param; qpi.method() routes to the ambient host context.
    context.params!.set("qpi", {
        wasmType: WatNodeType.I32,
        isAddr: true,
        type: { kind: AstKind.NAME, name: "QpiContextFunctionCall" },
    });
    for (const fnParam of cm.functionParameters)
        context.params!.set(fnParam.name, {
            wasmType: fnParam.wasmType,
            isAddr: fnParam.isAddr,
            type: programAnalysis.substInBindings(programAnalysis.derefType(fnParam.type), bind),
        });
    if (def.body) context.lowering.collectFunctionLocals(def.body, context);
    context.lowering.bindPrivateCopies(context, cm.functionParameters.filter(takenByValue).map((fnParam) => fnParam.name), bind);
    if (def.body) context.lowering.emitStatement(context, def.body);
    const retParam = cm.retAgg ? "(param $__qinit_ret i32) " : "";
    const paramDecls = cm.functionParameters.map((fnParam) => `(param $${fnParam.name} ${fnParam.wasmType})`).join(" ");
    const result = cm.retKind === WatNodeType.I64 ? " (result i64)" : "";
    const header = `  (func ${cm.label} ${retParam}(param $pv i32) (param $qpi i32) ${paramDecls}${result}`.replace(/\s+\)/, ")");
    const localDecls = [...context.localVars.entries()].map(([localName, localMetadata]) => `    (local $${localName} ${localMetadata.wasmType})`);
    const tail = cm.retKind === WatNodeType.I64 ? ["    (i64.const 0)"] : [];
    return [header, ...localDecls, ...context.lines, ...tail, "  )"].join("\n");
}
