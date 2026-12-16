import { AstKind, WatNodeType } from "../../../shared/enums";
import { FunctionEmissionContext, ResolvedAddress, EMPTY_TEMPLATE_BINDINGS } from "../types";
import type { TypeSpec, Expression } from "../../../ast";
import * as watIr from "../wat-ir";
import { addrIr } from "./memory-operations";
import { INTRINSIC_CLASSES, symbolBaseName } from "../abi/tables";
import { rejectMutatingCallOnReadOnly } from "./address-resolution";
// Resolve a container element getter to an addressable node: Array.get(i) → T, HashMap value(i) → V / key(i)
export function resolveContainerElem(
    context: FunctionEmissionContext,
    expression: Expression & {
        kind: AstKind.CALL;
    },
): ResolvedAddress | null {
    if (expression.callee.kind !== AstKind.MEMBER_ACCESS) return null;
    const cached = context.materializedCalls?.get(expression);
    if (cached) return cached;
    const node = context.lowering.resolveExpressionAddress(context, expression.callee.object);
    if (!node || !node.type) return null;
    // Resolve typedefs and template bindings to the concrete container type.
    let ct: TypeSpec | null = node.type;
    for (let index = 0; index < 8 && ct?.kind === AstKind.NAME; index++) {
        const next: TypeSpec | undefined = context.thisBind?.types.get(ct.name) ?? context.programAnalysis.typedefs.get(ct.name);
        if (!next) break;
        ct = next;
    }
    if (ct?.kind === AstKind.NAME && (context.programAnalysis.globalStructs.has(ct.name) || context.programAnalysis.templateMethods.has(ct.name))) {
        ct = { kind: AstKind.TEMPLATE_INSTANCE, name: ct.name, callArguments: [] };
    }
    if (!ct || ct.kind !== AstKind.TEMPLATE_INSTANCE) return null;
    const ctype = ct;
    const member = expression.callee.member;
    const mk = (addr: string, elemType: TypeSpec, readOnly?: string): ResolvedAddress => ({
        addr,
        type: elemType,
        size: context.programAnalysis.sizeOfType(elemType),
        layout: context.programAnalysis.layoutOfType(elemType),
        readOnly,
    });
    // only a method that yields an address answers here; asking any other must not lower its arguments, which would run their effects a second time.
    const yieldsAddress = (method: { retKind: WatNodeType; retAgg?: number }) => method.retKind === WatNodeType.I32 || !!method.retAgg;
    const compiled = context.lowering.callCompiled(context, ctype, member, node.addr, expression.callArguments, [], yieldsAddress, !!node.readOnly);
    if (!compiled) return null;
    rejectMutatingCallOnReadOnly(context, node, compiled.cm, `${ctype.name}::${member}`, expression.span);
    if (!compiled?.cm.retType) {
        throw new Error(`authoritative aggregate/reference method ${ctype.name}::${member} could not be lowered`);
    }
    if (compiled.retDest) context.lines.push(`    ${compiled.call}`);
    // a by-value return lands in a temporary, which stays mutable as in c++
    const readOnly = compiled.cm.retReadOnly ? `${ctype.name}::${member} returns a const reference` : undefined;
    const result = { ...mk(compiled.retDest ?? compiled.call, compiled.cm.retType, readOnly), byValue: compiled.cm.retPointer };
    // remembered, so a second question about this call hands back the same answer and lowers nothing again.
    (context.materializedCalls ??= new WeakMap()).set(expression, result);
    return result;
}
// Zero an aggregate destination, then initialize each supplied field.
/** Run each direct base's constructor on its own subobject: a derived class constructs its bases first, or a base that initialises fields leaves them zero. */
function emitBaseConstructors(context: FunctionEmissionContext, dstAddr: string, type: TypeSpec): void {
    const bind = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
    const layout = context.programAnalysis.layoutOfType(type, bind);

    for (const base of layout?.baseSubobjects ?? []) {
        const resolvedBase = context.programAnalysis.resolveType(base.type, bind);
        const baseName = context.programAnalysis.baseTemplateName(resolvedBase);
        // Only a base that constructs something needs the call; the rest are already zeroed.
        if (!baseName || !context.programAnalysis.hasInstanceMethod(baseName, baseName)) continue;

        const destination = watIr.serializeWatNode(watIr.addressWithOffset(addrIr(dstAddr), base.offset));
        emitConstruct(context, destination, base.type, []);
    }
}
// a default member value (`uint64 b = 7;`) is applied nowhere, so an object that would lose one is refused where it is made.
export function refuseLostDefaults(context: FunctionEmissionContext, type: TypeSpec): void {
    const templateBindings = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
    let made = context.programAnalysis.resolveType(type, templateBindings);
    while (made.kind === AstKind.ARRAY) made = made.element;
    const lost = context.programAnalysis.layoutOfType(made, templateBindings)?.lostDefaults;
    if (lost?.length) {
        throw new Error(`member '${lost[0]}' of '${context.programAnalysis.typeKey(made)}' has a default value, which is not applied; set it in a constructor or after the object is made`);
    }
}
export function emitConstruct(context: FunctionEmissionContext, dstAddr: string, declared: TypeSpec, callArguments: Expression[]): boolean {
    // a const object is built as its class is.
    const type = context.programAnalysis.derefType(declared);
    refuseLostDefaults(context, type);
    const resolved = context.programAnalysis.resolveType(type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);
    const owner =
        resolved.kind === AstKind.NAME
            ? resolved.name
            : resolved.kind === AstKind.TEMPLATE_INSTANCE
              ? resolved.name
              : type.kind === AstKind.NAME
                ? type.name
                : null;
    // one argument of the class's own type copies it, and these classes copy as bytes: their copy constructors are not lowered, as their operator= is not.
    if (owner && INTRINSIC_CLASSES.has(symbolBaseName(owner)) && callArguments.length === 1) {
        const given = context.lowering.deduceMethodArgumentType(context, callArguments[0]);
        const source = given?.kind === AstKind.NAME && INTRINSIC_CLASSES.has(symbolBaseName(given.name)) ? context.lowering.emitAddress(context, callArguments[0]) : null;

        if (source) {
            context.lines.push(`    ${watIr.serializeWatNode(watIr.functionCall("$copyMem", addrIr(dstAddr), addrIr(source), watIr.i32Constant(context.programAnalysis.sizeOfType(resolved, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS))))}`);
            return true;
        }
    }
    // one argument of the class itself, or of a class derived from it, and no copy constructor written: the implicit one copies the bytes.
    if (callArguments.length === 1) {
        const bindings = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
        const given = context.lowering.deduceMethodArgumentType(context, callArguments[0]);
        if (given && context.programAnalysis.isAggregateType(given) && context.programAnalysis.bindsAsClass(given, type, bindings) && !context.lowering.writesCopyConstructor(context.programAnalysis, type, bindings)) {
            const source = context.lowering.emitAddress(context, callArguments[0]);
            if (!source) throw new Error(`a value given for '${context.programAnalysis.typeKey(type)}' has no address to take`);
            context.lines.push(`    ${watIr.serializeWatNode(watIr.functionCall("$copyMem", addrIr(dstAddr), addrIr(source), watIr.i32Constant(context.programAnalysis.sizeOfType(resolved, bindings))))}`);
            return true;
        }
    }
    if (owner && context.programAnalysis.templateMethods.get(owner)?.has(owner)) {
        const instance: TypeSpec & {
            kind: AstKind.TEMPLATE_INSTANCE;
        } = {
            kind: AstKind.TEMPLATE_INSTANCE,
            name: owner,
            callArguments: resolved.kind === AstKind.TEMPLATE_INSTANCE ? resolved.callArguments : [],
        };
        const compiled = context.lowering.callCompiled(context, instance, owner, dstAddr, callArguments);
        if (!compiled || compiled.cm.retKind !== WatNodeType.VOID) {
            throw new Error(`authoritative ${owner} constructor could not be lowered`);
        }
        emitBaseConstructors(context, dstAddr, type);
        context.lines.push(`    ${compiled.call}`);
        return true;
    }
    const layout = context.programAnalysis.layoutOfType(type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);
    if (!layout) return false;
    const fields = [...layout.fields.values()];
    const destinationBase = context.lowering.allocateTemporaryLocalName(context);
    context.lines.push(`    ${context.lowering.setLocal(context, destinationBase, addrIr(dstAddr))}`);
    context.lines.push(
        `    ${watIr.serializeWatNode(watIr.functionCall("$setMem", watIr.localGet(destinationBase, WatNodeType.I32), watIr.i32Constant(layout.size), watIr.i32Constant(0)))}`,
    );
    // With no arguments this is default construction, so the bases construct themselves; a braced initialiser instead assigns the fields below.
    if (callArguments.length === 0) emitBaseConstructors(context, `(local.get $${destinationBase})`, type);
    for (let index = 0; index < callArguments.length && index < fields.length; index++) {
        const field = fields[index];
        const fieldDestination = watIr.addressWithOffset(watIr.localGet(destinationBase, WatNodeType.I32), field.offset);
        if (context.lowering.isAggregate(context, field.type, field.size)) {
            const argument = callArguments[index];
            const fieldType = context.programAnalysis.resolveType(field.type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);
            if (fieldType.kind === AstKind.ARRAY && argument.kind === AstKind.INITIALIZER_LIST) {
                context.lowering.emitArrayInitializer(context, fieldDestination, fieldType, argument);
                continue;
            }
            const nestedArgs = context.lowering.inPlaceArguments(context, argument, field.type);
            if (nestedArgs && emitConstruct(context, watIr.serializeWatNode(fieldDestination), field.type, nestedArgs)) continue;
            // a field of a class takes its value as a parameter of that class would: as the class, a base, or through a constructor or a conversion function.
            if (context.programAnalysis.isAggregateType(field.type)) {
                context.lowering.storeInitialValue(context, watIr.serializeWatNode(fieldDestination), argument, field.size, field.type);
                continue;
            }
            const src = context.lowering.emitAddress(context, argument);
            // an argument with no address is a shape this lowering does not know, and the field must not stay zero behind its back.
            if (!src) throw new Error(`field '${field.name}' of '${context.programAnalysis.typeKey(resolved)}' cannot be initialised from this expression`);
            context.lines.push(`    ${watIr.serializeWatNode(watIr.functionCall("$copyMem", fieldDestination, addrIr(src), watIr.i32Constant(field.size)))}`);
        } else {
            context.lines.push(
                `    ${watIr.serializeWatNode(watIr.storeScalar(fieldDestination, field.size, context.lowering.lowerValueExpression(context, callArguments[index])))}`,
            );
        }
    }
    return true;
}
