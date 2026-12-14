import { AstKind, UnaryOp, WatNodeType } from "../../../shared/enums";
import { SCALAR_SIZE } from "../abi/tables";
import { SIGNED_SCALARS } from "../../../shared/scalar-sizes";
import { ProgramAnalysis } from "../../../semantics/program-analysis";
import { FunctionEmissionContext, EMPTY_TEMPLATE_BINDINGS } from "../types";
import type { TypeSpec, Expression } from "../../../ast";
import * as watIr from "../wat-ir";
import { addressPointedAt, spillForMutableReference, type ReferenceSpills, constReferenceTarget, pointerKeptAt } from "./reference-arguments";
// True if a type is an aggregate (id/m256i/struct/array) that lives in memory rather than an i64.
export function isAggregate(context: FunctionEmissionContext, type: TypeSpec | null, size: number): boolean {
    if (!type) return size > 8;
    if (type.kind === AstKind.NAME && (type.name === "id" || type.name === "m256i")) return true;
    if (type.kind === AstKind.ARRAY || type.kind === AstKind.INLINE_STRUCT || type.kind === AstKind.TEMPLATE_INSTANCE) return true;
    if (type.kind === AstKind.NAME && context.programAnalysis.layoutOfType(type)) return true;
    return size > 8;
}
// Verify local assignments against their declared Wasm types.
export function setLocal(context: FunctionEmissionContext, name: string, value: watIr.WatNode): string {
    const lv = context.localVars.get(name) ?? context.params?.get(name);
    if (lv) {
        watIr.assertWatType(value, lv.wasmType, `local.set $${name}`);
    }
    return watIr.serializeWatNode(watIr.localSet(localSlotName(context, name), value));
}
// an inlined method keeps each parameter in a slot of its own, so the written name is not always the wasm local.
export function localSlotName(context: FunctionEmissionContext, name: string): string {
    return context.localVars.has(name) ? name : (context.params?.get(name)?.local ?? name);
}
// Allocate a fresh scratch block, stash its address in a temporary local, and return its local.get node.
export function allocateScratchSlotNode(context: FunctionEmissionContext, size: number): watIr.WatNode {
    const temporaryAddress = context.lowering.allocateTemporaryLocalName(context);
    context.lines.push(`    ${watIr.serializeWatNode(watIr.localSet(temporaryAddress, watIr.functionCall("$qpiAllocLocals", watIr.i32Constant(size))))}`);
    return watIr.localGet(temporaryAddress, WatNodeType.I32);
}
export function allocateScratchSlot(context: FunctionEmissionContext, size: number): string {
    return watIr.serializeWatNode(allocateScratchSlotNode(context, size));
}
// an expression that names an object there already, where a temporary or a call by value makes the value for this use.
function namesObject(context: FunctionEmissionContext, expression: Expression): boolean {
    if (expression.kind === AstKind.PAREN) return namesObject(context, expression.expression);
    if (expression.kind === AstKind.TERNARY) {
        const named = namesObject(context, expression.then);
        // one arm an object and one a temporary: the copy constructor runs for the first alone, which one address for both cannot say.
        if (named !== namesObject(context, expression.else_)) throw new Error("a choice between an object and a temporary of a class that writes its copy constructor is not supported");
        return named;
    }
    return expression.kind === AstKind.IDENTIFIER || expression.kind === AstKind.MEMBER_ACCESS || expression.kind === AstKind.SUBSCRIPT || (expression.kind === AstKind.UNARY_OP && expression.operator === UnaryOp.DEREFERENCE) || context.lowering.callNamesObject(context, expression);
}
/** The address of the value a new object of a class starts as: the value argAddr finds, copied by the class's own copy constructor when it writes one and the value is another object. */
export function initialValueAddress(context: FunctionEmissionContext, expression: Expression, size: number, type: TypeSpec): string {
    return classArgumentAddress(context, expression, size, type, true);
}
/** Starts the new object of a class at an address as this value: a constructor that makes the value builds it there, any other value is copied in. */
export function storeInitialValue(context: FunctionEmissionContext, destination: string, expression: Expression, size: number, type: TypeSpec): void {
    const source = classArgumentAddress(context, expression, size, type, true, destination);
    if (source !== destination) context.lines.push(`    ${watIr.serializeWatNode(watIr.functionCall("$copyMem", addrIr(destination), addrIr(source), watIr.i32Constant(size)))}`);
}
// The address of an argument for a class parameter. A value of that class, or of one derived from it, is passed where it stands;
// any other value reaches the parameter as C++ converts an argument: through one constructor of the class, or a conversion function of its own.
function classArgumentAddress(context: FunctionEmissionContext, expression: Expression, size: number, type: TypeSpec, copied = false, into?: string): string {
    const { programAnalysis, lowering } = context;
    const bindings = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
    const built = (callArguments: Expression[]): string => {
        const slot = into ?? allocateScratchSlot(context, size);
        if (!lowering.emitConstruct(context, slot, type, callArguments)) throw new Error(`'${programAnalysis.typeKey(type)}' could not be built from this initializer`);
        return slot;
    };

    if (expression.kind === AstKind.INITIALIZER_LIST) return built(expression.expressions);

    const typed = lowering.deduceMethodArgumentType(context, expression);
    // a member type of a template instance (`Sel<Pair>::type`) is a type nothing here can name.
    const given = typed?.kind === AstKind.DEPENDENT_MEMBER ? null : typed;
    const isClass = !!given && programAnalysis.isAggregateType(given);

    // a value nothing can type is passed where it stands, as it was.
    if (!given || (isClass && programAnalysis.bindsAsClass(given, type, bindings))) {
        if (copied && given && lowering.writesCopyConstructor(programAnalysis, type, bindings) && namesObject(context, expression)) return built([expression]);
        const address = lowering.emitAddress(context, expression);
        if (!address) throw new Error(`a value given for '${programAnalysis.typeKey(type)}' has no address to take`);
        return address;
    }

    const conversion = isClass ? lowering.conversionFunction(programAnalysis, given, type, bindings) : null;
    const constructed = lowering.constructorTakes(programAnalysis, type, given, bindings);

    if (conversion && constructed) throw new Error(`ambiguous conversion from '${programAnalysis.typeKey(given)}' to '${programAnalysis.typeKey(type)}'`);
    if (conversion) return classArgumentAddress(context, { kind: AstKind.CALL, span: expression.span, callArguments: [], callee: { kind: AstKind.MEMBER_ACCESS, span: expression.span, object: expression, member: conversion, arrow: false } }, size, type);
    if (constructed) return built([expression]);
    throw new Error(`no conversion from '${programAnalysis.typeKey(given)}' to '${programAnalysis.typeKey(type)}'`);
}
/** The arguments that build an object of a class where it stands: a braced list, or a temporary of that very class. A temporary of another class is a value to convert. */
export function inPlaceArguments(context: FunctionEmissionContext, expression: Expression, type: TypeSpec): Expression[] | null {
    if (expression.kind === AstKind.INITIALIZER_LIST) return expression.expressions;
    if (expression.kind === AstKind.CONSTRUCT && !context.programAnalysis.differentTypes(expression.type, type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS)) return expression.callArguments;
    return null;
}
// Address of an argument: use an existing lvalue directly, or materialize a temporary matching the declaration's concrete parameter type.
export function argAddr(context: FunctionEmissionContext, expression: Expression, size: number, type?: TypeSpec, copyConstScalar = false, spills?: ReferenceSpills): string {
    if (type && context.programAnalysis.isAggregateType(type)) return classArgumentAddress(context, expression, size, type);
    if (type?.kind === AstKind.REFERENCE) return pointerKeptAt(context, expression, spills);
    // a mutable reference to a scalar local is asked first: emitAddress would answer with a member of the same name, and a plain copy would lose the callee's write.
    if (type && !copyConstScalar) {
        const spilled = spillForMutableReference(context, expression, spills ?? new Map());
        if (spilled && !spills) throw new Error("a scalar local is passed by mutable reference on a call path that cannot read it back");
        if (spilled) return spilled;
    }
    if (type && copyConstScalar) {
        const named = constReferenceTarget(context, expression, type, spills);
        if (named) return named;
    }
    // a pointer parameter takes the address its argument points at, which a pointer kept in memory holds where it is kept.
    const pointer = type?.kind === AstKind.POINTER ? context.lowering.resolveExpressionAddress(context, expression) : null;
    if (pointer) return addressPointedAt(pointer);
    if (!copyConstScalar || !type) {
        const emittedAddress = context.lowering.emitAddress(context, expression);
        if (emittedAddress) return emittedAddress;
    }
    // a pointer given by value (`p++`, NULL, a choice between two) is the address itself, and no slot holds it.
    if (type?.kind === AstKind.POINTER) return `(i32.wrap_i64 ${context.lowering.emitValue(context, expression)})`;
    const scratchAddress = allocateScratchSlot(context, size);
    if (type && (expression.kind === AstKind.INITIALIZER_LIST || expression.kind === AstKind.CONSTRUCT)) {
        if (!context.lowering.emitConstruct(context, scratchAddress, type, expression.kind === AstKind.INITIALIZER_LIST ? expression.expressions : expression.callArguments)) {
            throw new Error("aggregate argument initializer could not be constructed");
        }
        return scratchAddress;
    }
    context.lines.push(`    ${emitScalarStore(scratchAddress, size, context.lowering.emitValue(context, expression))}`);
    return scratchAddress;
}
export function addressAtOffset(ptr: string, offset: number): string {
    return watIr.serializeWatNode(watIr.addressWithOffset(watIr.rawWatNode(ptr, WatNodeType.I32), offset));
}
// Sign-extend narrow signed loads into the i64 value model.
export function emitScalarLoad(addr: string, size: number, signed = false): string {
    return watIr.serializeWatNode(lowerScalarLoad(addr, size, signed));
}
// Return a typed scalar load for callers holding string-form addresses.
export function lowerScalarLoad(addr: string, size: number, signed = false): watIr.WatNode {
    return watIr.loadScalar(addrIr(addr), size, signed);
}
// Wrap a string-typed address (the resolveAddr/emitAddr channel) as a typed i32 node.
export function addrIr(addressText: string): watIr.WatNode {
    return watIr.rawWatNode(addressText, WatNodeType.I32, "lvalue address channel");
}
export { SIGNED_SCALARS };
export function isSignedScalarType(type: TypeSpec | null | undefined, programAnalysis?: ProgramAnalysis): boolean {
    if (!type) return false;
    if (type.kind === AstKind.CONST) return isSignedScalarType(type.valueType, programAnalysis);
    if (programAnalysis) type = programAnalysis.scalarStorageType(type);
    if (type.kind === AstKind.NAME) return SIGNED_SCALARS.has(type.name);
    return false;
}
export function emitScalarStore(addr: string, size: number, value: string): string {
    return watIr.serializeWatNode(watIr.storeScalar(watIr.rawWatNode(addr, WatNodeType.I32), size, watIr.rawWatNode(value, WatNodeType.I64)));
}
// Narrow i64 values with C++ signed extension or unsigned masking.
export function narrowCastIr(inner: watIr.WatNode, typeName: string | undefined): watIr.WatNode {
    if (!typeName) return inner;
    const byteWidth = SCALAR_SIZE[typeName];
    if (byteWidth === undefined || byteWidth >= 8) return inner;
    if (typeName === "bit" || typeName === "bool") {
        return watIr.operation("i64.extend_i32_u", watIr.operation("i64.ne", watIr.i64Constant(0), inner));
    }
    if (SIGNED_SCALARS.has(typeName)) {
        let operator = "i64.extend8_s";
        if (byteWidth === 4) operator = "i64.extend32_s";
        else if (byteWidth === 2) operator = "i64.extend16_s";
        return watIr.operation(operator, inner);
    }
    let mask = "0xff";
    if (byteWidth === 4) mask = "0xffffffff";
    else if (byteWidth === 2) mask = "0xffff";
    return watIr.operation("i64.and", inner, watIr.i64Constant(mask));
}
export function narrowCast(inner: string, typeName: string | undefined): string {
    return watIr.serializeWatNode(narrowCastIr(watIr.rawWatNode(inner, WatNodeType.I64), typeName));
}
