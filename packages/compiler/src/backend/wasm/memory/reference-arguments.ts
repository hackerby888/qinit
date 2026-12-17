// a scalar in a wasm local has no address, so a `T&` or `T*` parameter gets a scratch slot: copied in at the call and read back after it at the local's own width.
// shared here so every call path applies the same rule.
import { AstKind, Binding, CAST_TEMPLATE_NAMES, UnaryOp, WatNodeType } from "../../../shared/enums";
import type { Expression, TypeSpec } from "../../../ast";
import type { ProgramAnalysis } from "../../../semantics/program-analysis";
import { SCALAR_SIZE } from "../abi/tables";
import { FunctionEmissionContext, EMPTY_TEMPLATE_BINDINGS, ResolvedAddress } from "../types";
import * as watIr from "../wat-ir";

// the slots one call hands out, by local: the address passed, the copy-in run at the call and the read-back run after it.
export type ReferenceSpills = Map<string, { addr: string; storeIn: string; writeBack: string }>;

type Identifier = Expression & { kind: AstKind.IDENTIFIER };

/** Whether `name` is a scalar in a wasm local — a body local or by-value parameter. Those have no
 *  address; an address-passed parameter already has one to hand out. */
export function isScalarValueSlot(context: FunctionEmissionContext, name: string): boolean {
    if (context.localVars.get(name)?.wasmType === WatNodeType.I64) return true;
    const parameter = context.params?.get(name);
    return !!parameter && !parameter.isAddr && parameter.wasmType === WatNodeType.I64;
}

/** A pointer local or a pointer parameter. Its wasm local holds the address it points at, so the pointer has no address of its own. */
export function pointerVariable(context: FunctionEmissionContext, expression: Expression): { name: string; pointee: TypeSpec } | null {
    if (expression.kind === AstKind.PAREN) return pointerVariable(context, expression.expression);
    if (expression.kind !== AstKind.IDENTIFIER) return null;
    const type = context.refLocals?.get(expression.name) ?? context.params?.get(expression.name)?.type;

    return type?.kind === AstKind.POINTER ? { name: expression.name, pointee: type.pointee } : null;
}

/** What a pointer-valued expression points at, or null when it is no pointer. */
export function pointeeOf(context: FunctionEmissionContext, expression: Expression): TypeSpec | null {
    if (expression.kind === AstKind.PAREN) return pointeeOf(context, expression.expression);
    if (expression.kind === AstKind.UNARY_OP && expression.operator === UnaryOp.ADDRESS_OF) return context.lowering.inspectExpressionAddress(context, expression.argument)?.type ?? null;
    if (expression.kind === AstKind.PREFIX_OP || expression.kind === AstKind.POSTFIX_OP) return pointeeOf(context, expression.argument);
    if (expression.kind === AstKind.TERNARY) return pointeeOf(context, expression.then) ?? pointeeOf(context, expression.else_);
    const type = context.lowering.inspectExpressionAddress(context, expression)?.type;

    return type?.kind === AstKind.POINTER ? type.pointee : null;
}

/** How the expression given as an argument stands to be bound. Emits nothing. */
export function bindingOf(context: FunctionEmissionContext, expression: Expression): Binding {
    if (expression.kind === AstKind.PAREN) return bindingOf(context, expression.expression);

    if (expression.kind === AstKind.TERNARY) {
        const [first, second] = [bindingOf(context, expression.then), bindingOf(context, expression.else_)];

        // of two unlike arms a const one makes the choice const; an object beside a value is a value.
        return first === second ? first : first === Binding.CONST || second === Binding.CONST ? Binding.CONST : Binding.VALUE;
    }

    if (expression.kind === AstKind.IDENTIFIER && isScalarValueSlot(context, expression.name)) {
        return context.localVars.get(expression.name)?.type?.kind === AstKind.CONST || context.params?.get(expression.name)?.readOnly ? Binding.CONST : Binding.OBJECT;
    }

    const operator = context.lowering.operatorBinding(context, expression);
    if (operator) return operator;

    // a call by name answers for itself: an object when the function returns a reference, nothing or a pointer when it returns a value.
    const byName = (expression.kind === AstKind.CALL || expression.kind === AstKind.TEMPLATE_CALL) && expression.callee.kind === AstKind.IDENTIFIER;
    const named = byName || expression.kind === AstKind.IDENTIFIER || expression.kind === AstKind.MEMBER_ACCESS || expression.kind === AstKind.SUBSCRIPT || (expression.kind === AstKind.UNARY_OP && expression.operator === UnaryOp.DEREFERENCE) || context.lowering.callNamesObject(context, expression);
    const found = named ? context.lowering.inspectExpressionAddress(context, expression) : null;

    return !found || (byName && found.byValue) ? Binding.VALUE : found.readOnly ? Binding.CONST : Binding.OBJECT;
}

/** The address a resolved pointer-valued expression points at. A pointer kept in memory is read from where it is kept; a pointer by value, an array or the address of an object is that address already. */
export function addressPointedAt(found: ResolvedAddress): string {
    return found.type?.kind === AstKind.POINTER && !found.byValue ? `(i32.load ${found.addr})` : found.addr;
}

/** The address a pointer-valued expression holds, as a wasm i32. */
export function pointerValue(context: FunctionEmissionContext, expression: Expression): string {
    // the address of an object, a pointer variable or one kept in memory, a pointer moved by a number, a cast, an array: the address it resolves to.
    const found = context.lowering.resolveExpressionAddress(context, expression);

    // anything else is a number that is an address: NULL, a choice between two pointers, a pointer stepped as a value.
    return found ? addressPointedAt(found) : `(i32.wrap_i64 ${context.lowering.emitValue(context, expression)})`;
}

// a cast to a pointer type, as its operand and the type it points at.
function pointerCast(expression: Expression): { operand: Expression; pointee: TypeSpec } | null {
    if (expression.kind === AstKind.C_CAST && expression.type.kind === AstKind.POINTER) return { operand: expression.expression, pointee: expression.type.pointee };

    const spelledAsTemplate = expression.kind === AstKind.TEMPLATE_CALL && expression.callee.kind === AstKind.IDENTIFIER && CAST_TEMPLATE_NAMES.has(expression.callee.name);
    const target = spelledAsTemplate ? expression.templateArguments[0] : undefined;
    const operand = spelledAsTemplate ? expression.callArguments[0] : undefined;

    return target?.kind === AstKind.POINTER && operand ? { operand, pointee: target.pointee } : null;
}

// `x` and `(x)` name the variable.
function namedVariable(expression: Expression): Identifier | null {
    if (expression.kind === AstKind.PAREN) return namedVariable(expression.expression);

    return expression.kind === AstKind.IDENTIFIER ? expression : null;
}

// `&x` names it too, also through a pointer cast; `(T*)x` without the `&` is a number used as an address and names nothing.
function addressedVariable(expression: Expression): Identifier | null {
    if (expression.kind === AstKind.PAREN) return addressedVariable(expression.expression);
    if (expression.kind === AstKind.UNARY_OP && expression.operator === UnaryOp.ADDRESS_OF) return namedVariable(expression.argument);

    const cast = pointerCast(expression);

    return cast ? addressedVariable(cast.operand) : null;
}

// the outermost pointer cast decides what a read through the pointer sees.
function outermostPointee(expression: Expression): TypeSpec | null {
    if (expression.kind === AstKind.PAREN) return outermostPointee(expression.expression);

    return pointerCast(expression)?.pointee ?? null;
}

// `*p` where p is `&x`, or a pointer cast of it, and x is a scalar local: the local, and the type the cast reads it at.
export function scalarLocalBehindPointer(context: FunctionEmissionContext, pointer: Expression): { local: Identifier; pointee: TypeSpec | null } | null {
    const local = addressedVariable(pointer);

    return local && isScalarValueSlot(context, local.name) ? { local, pointee: outermostPointee(pointer) } : null;
}

// the variables an lvalue expression can end up naming: `++x`, `x = v`, `c ? a : b`.
function lvalueRoots(expression: Expression): Identifier[] {
    switch (expression.kind) {
        case AstKind.PAREN:
            return lvalueRoots(expression.expression);
        case AstKind.IDENTIFIER:
            return [expression];
        case AstKind.PREFIX_OP:
            return lvalueRoots(expression.argument);
        case AstKind.ASSIGN:
            return lvalueRoots(expression.left);
        case AstKind.TERNARY:
            return [...lvalueRoots(expression.then), ...lvalueRoots(expression.else_)];
        case AstKind.UNARY_OP:
            return expression.operator === UnaryOp.ADDRESS_OF ? lvalueRoots(expression.argument) : [];
        default:
            return [];
    }
}

// the scalar local an argument hands to a mutable reference or pointer, or null when it names none.
function spilledVariable(context: FunctionEmissionContext, argument: Expression): Identifier | null {
    const source = namedVariable(argument) ?? addressedVariable(argument);

    return source && isScalarValueSlot(context, source.name) ? source : null;
}

export function scalarLocalNamedBy(context: FunctionEmissionContext, expression: Expression): string | null {
    return spilledVariable(context, expression)?.name ?? null;
}

// a helper reads a `const T&` scalar as a value, which is a snapshot; one that can also write through a reference or pointer may be handed the same object twice, so there it keeps the address.
export function writesThroughAParameter(parameters: readonly { type: TypeSpec }[]): boolean {
    return parameters.some((parameter) => parameter.type.kind === AstKind.POINTER || (parameter.type.kind === AstKind.REFERENCE && (parameter.type.referentType.kind !== AstKind.CONST || parameter.type.referentType.valueType.kind === AstKind.POINTER)));
}

/** Why an object declared with this type is const, when it is: const itself, or a reference to const. */
export function declaredConst(name: string, declared: TypeSpec): string | undefined {
    return declared.kind === AstKind.CONST || (declared.kind === AstKind.REFERENCE && declared.referentType.kind === AstKind.CONST) ? `'${name}' is const` : undefined;
}

// the slot a call gave a local bound only to const references so far, so a mutable reference listed later takes the same one.
const constSlots = new WeakMap<ReferenceSpills, Map<string, watIr.WatNode>>();

function sameScalarType(context: FunctionEmissionContext, left: TypeSpec | null | undefined, right: TypeSpec): boolean {
    if (!left) return false;

    const storage = (type: TypeSpec) => context.programAnalysis.scalarStorageType(context.programAnalysis.substInBindings(type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS));
    const [first, second] = [storage(left), storage(right)];

    return first.kind === AstKind.NAME && second.kind === AstKind.NAME && first.name === second.name && first.name !== "bit" && SCALAR_SIZE[first.name] !== undefined;
}

// an lvalue whose address can be asked for without running anything: a name, a field, an element at a plain index, the contract state.
function isSettledLvalue(expression: Expression): boolean {
    switch (expression.kind) {
        case AstKind.PAREN:
            return isSettledLvalue(expression.expression);
        case AstKind.IDENTIFIER:
            return true;
        case AstKind.MEMBER_ACCESS:
            return isSettledLvalue(expression.object);
        case AstKind.SUBSCRIPT:
            return isSettledLvalue(expression.object) && (expression.index.kind === AstKind.INT_LITERAL || isSettledLvalue(expression.index));
        case AstKind.CALL:
            return expression.callArguments.length === 0 && expression.callee.kind === AstKind.MEMBER_ACCESS && expression.callee.object.kind === AstKind.IDENTIFIER && expression.callee.object.name === "state";
        default:
            return false;
    }
}

// a const reference names its argument when the two have one type: a scalar local through the slot a mutable reference to it shares, memory through its own address.
// null for any other argument: C++ converts that into a temporary, and the caller copies it.
export function constReferenceTarget(context: FunctionEmissionContext, argument: Expression, type: TypeSpec, spills: ReferenceSpills | undefined): string | null {
    const local = namedVariable(argument);

    if (local && isScalarValueSlot(context, local.name)) {
        const declared = context.localVars.get(local.name)?.type ?? context.params?.get(local.name)?.type;
        if (!spills || !sameScalarType(context, declared, type)) return null;

        const spilled = spills.get(local.name);
        if (spilled) return spilled.addr;

        const slots = constSlots.get(spills) ?? new Map<string, watIr.WatNode>();
        constSlots.set(spills, slots);

        if (!slots.has(local.name)) {
            const slot = context.lowering.allocateScratchSlotNode(context, 8);
            // the reference names the variable, so the target of an assignment still changes what it reads.
            const lines = context.waitingTarget?.right === argument ? context.waitingTarget.naming : context.lines;
            lines.push(`    ${watIr.serializeWatNode(watIr.rawStore("i64.store", null, slot, context.lowering.lowerValueExpression(context, local)))}`);
            slots.set(local.name, slot);
        }

        return watIr.serializeWatNode(slots.get(local.name)!);
    }

    if (!isSettledLvalue(argument)) return null;

    const source = context.lowering.resolveExpressionAddress(context, argument);

    return source && sameScalarType(context, source.type, type) ? source.addr : null;
}

// one slot per local per call, since two references to it name one object; null when the argument is no scalar local.
export function spillForMutableReference(context: FunctionEmissionContext, argument: Expression, spills: ReferenceSpills): string | null {
    const source = spilledVariable(context, argument);

    if (!source) {
        // `f(++x)` binds the reference to x after the increment; the slot model has no place to run that between copy-in and call.
        const changed = lvalueRoots(argument).find((root) => isScalarValueSlot(context, root.name));
        if (changed) throw new Error(`cannot bind a mutable reference to an expression that changes or selects '${changed.name}'; pass the variable itself`);

        return null;
    }

    const known = spills.get(source.name);
    if (known) return known.addr;

    const slot = constSlots.get(spills)?.get(source.name) ?? context.lowering.allocateScratchSlotNode(context, 8);
    const readBack = context.lowering.narrowLocalValue(context, source.name, watIr.rawLoad("i64.load", null, slot));
    const spill = {
        addr: watIr.serializeWatNode(slot),
        storeIn: watIr.serializeWatNode(watIr.rawStore("i64.store", null, slot, context.lowering.lowerValueExpression(context, source))),
        writeBack: context.lowering.setLocal(context, source.name, readBack),
    };

    spills.set(source.name, spill);
    return spill.addr;
}

/** The type a parameter is taken as: what a reference names. A reference to a pointer stays a reference, since such a parameter holds where the pointer is kept. */
export function takenAs(programAnalysis: ProgramAnalysis, declared: TypeSpec): TypeSpec {
    const referent = programAnalysis.derefType(declared);

    return declared.kind === AstKind.REFERENCE && referent.kind === AstKind.POINTER ? { kind: AstKind.REFERENCE, referentType: referent } : referent;
}

/** What a function's result names when it returns a reference: the object itself, const or not. Undefined for a value, and for a reference to a const number, which is read as one, as such a parameter is. */
export function returnedBinding(programAnalysis: ProgramAnalysis, declared: TypeSpec, result: TypeSpec): Binding | undefined {
    if (declared.kind !== AstKind.REFERENCE) return undefined;
    if (declared.referentType.kind !== AstKind.CONST) return Binding.OBJECT;

    return programAnalysis.isAggregateType(result) ? Binding.CONST : undefined;
}

/** Where the pointer an argument names is kept, for a parameter that takes the pointer by reference. */
export function pointerKeptAt(context: FunctionEmissionContext, argument: Expression, spills: ReferenceSpills | undefined): string {
    const variable = pointerVariable(context, argument);

    // a pointer variable is kept nowhere: a slot holds it for the call and it is read back after. One slot per variable, since two references to it name one pointer.
    if (variable) {
        if (!spills) throw new Error(`the pointer '${variable.name}' is passed by reference on a call path that cannot read it back`);

        const known = spills.get(variable.name);
        if (known) return known.addr;

        const slot = context.lowering.allocateScratchSlotNode(context, 4);
        const spill = {
            addr: watIr.serializeWatNode(slot),
            storeIn: watIr.serializeWatNode(watIr.rawStore("i32.store", null, slot, watIr.rawWatNode(pointerValue(context, argument), WatNodeType.I32))),
            writeBack: context.lowering.setLocal(context, variable.name, watIr.rawLoad("i32.load", null, slot)),
        };

        spills.set(variable.name, spill);
        return spill.addr;
    }

    const found = context.lowering.resolveExpressionAddress(context, argument);
    if (found?.type?.kind === AstKind.POINTER && !found.byValue) return found.addr;

    // a pointer that is a value (`&x`, `p + 1`, NULL) binds to a reference to a const pointer: a slot holds it for the call.
    const slot = context.lowering.allocateScratchSlotNode(context, 4);
    context.lines.push(`    ${watIr.serializeWatNode(watIr.rawStore("i32.store", null, slot, watIr.rawWatNode(pointerValue(context, argument), WatNodeType.I32)))}`);
    return watIr.serializeWatNode(slot);
}

// one expression, so it runs where the caller places it and nowhere when the caller only asked for a type. An address runs ahead instead: it can be an operand of a call that passes the same local.
export function callThenWriteBacks(context: FunctionEmissionContext, call: string, result: WatNodeType, spills: ReferenceSpills): string {
    if (spills.size === 0) return call;

    const before = [...spills.values()].map((spill) => spill.storeIn).join(" ");
    const after = [...spills.values()].map((spill) => spill.writeBack).join(" ");

    if (result === WatNodeType.VOID) return `(block ${before} ${call} ${after})`;

    if (result === WatNodeType.I32) {
        const address = context.lowering.allocateTemporaryLocalName(context);
        context.lines.push(`    (block ${before} (local.set $${address} ${call}) ${after})`);
        return `(local.get $${address})`;
    }

    const held = context.lowering.newValueTmp(context);

    return `(block (result ${result}) ${before} (local.set $${held} ${call}) ${after} (local.get $${held}))`;
}

// a line of its own, so the rest of the expression reads the local after the callee wrote it.
export function aheadOfExpression(context: FunctionEmissionContext, value: string): string {
    const held = context.lowering.newValueTmp(context);

    context.lines.push(`    (local.set $${held} ${value})`);
    return `(local.get $${held})`;
}

/** An address computed here and kept, for the lines that follow. */
export function keptAddress(context: FunctionEmissionContext, address: string): string {
    const held = context.lowering.allocateTemporaryLocalName(context);

    context.lines.push(`    (local.set $${held} ${address})`);
    return `(local.get $${held})`;
}

/** An argument as its call takes it. The right side of an assignment through a declared operator is complete before the target is evaluated: it is kept here, a class taken by value as a copy of `copiedSize` bytes, and the target follows. */
export function beforeTarget(context: FunctionEmissionContext, argument: Expression, lowered: string, wasmType: WatNodeType, copiedSize = 0): string {
    const waiting = context.waitingTarget;

    if (waiting?.right !== argument || context.asking) return lowered;

    let kept = wasmType === WatNodeType.I32 ? keptAddress(context, lowered) : aheadOfExpression(context, lowered);

    if (copiedSize) {
        const copy = context.lowering.allocateScratchSlot(context, copiedSize);
        context.lines.push(`    (call $copyMem ${copy} ${kept} (i32.const ${copiedSize}))`);
        kept = copy;
    }

    context.lines.push(...waiting.naming);
    context.waitingTarget = undefined;
    return kept;
}
