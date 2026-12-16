import { AstKind, BinaryOp, UnaryOp } from "../../../shared/enums";
import { ProgramAnalysis } from "../../../semantics/program-analysis";
import { StructLayout, FieldLayout, FunctionEmissionContext, ResolvedAddress, EMPTY_TEMPLATE_BINDINGS, ResolvedLvalue } from "../types";
import type { TypeSpec, Expression, StructDecl, Span } from "../../../ast";
import { addressAtOffset } from "./memory-operations";
import { addressPointedAt, isScalarValueSlot, pointeeOf } from "./reference-arguments";
// lvalue addressing
export function isStateAccessor(
    expression: Expression,
): expression is Expression & {
    kind: AstKind.CALL;
    callee: Expression & {
        kind: AstKind.MEMBER_ACCESS;
    };
} {
    return (
        expression.kind === AstKind.CALL &&
        expression.callee.kind === AstKind.MEMBER_ACCESS &&
        expression.callee.object.kind === AstKind.IDENTIFIER &&
        expression.callee.object.name === "state" &&
        (expression.callee.member === "mut" || expression.callee.member === "get")
    );
}
// `const T&` / `const T*`: the target is read-only even when the handle itself is not.
export function constQualifiedTarget(type: TypeSpec): boolean {
    if (type.kind === AstKind.CONST) return constQualifiedTarget(type.valueType);
    if (type.kind === AstKind.REFERENCE) return type.referentType.kind === AstKind.CONST;
    if (type.kind === AstKind.POINTER) return type.pointee.kind === AstKind.CONST;
    return false;
}
// a non-const, non-static member function needs a non-const object
export function rejectMutatingCallOnReadOnly(
    context: FunctionEmissionContext,
    receiver: { readOnly?: string },
    method: {
        isConst?: boolean;
        isStatic?: boolean;
    },
    qualifiedName: string,
    span: Span,
): void {
    if (!receiver.readOnly || method.isConst || method.isStatic) return;
    context.programAnalysis.error(`cannot call non-const method '${qualifiedName}' on a read-only value: ${receiver.readOnly}`, span);
}
// Build fixed-width limb views for id and m256i storage.
export function limbLayout(elemSize: number, count: number): StructLayout {
    let typeName = "uint8";
    if (elemSize === 8) typeName = "uint64";
    else if (elemSize === 4) typeName = "uint32";
    else if (elemSize === 2) typeName = "uint16";
    const type: TypeSpec = {
        kind: AstKind.NAME,
        name: typeName,
    };
    const fields = new Map<string, FieldLayout>();
    for (let index = 0; index < count; index++)
        fields.set(`_${index}`, {
            name: `_${index}`,
            offset: index * elemSize,
            size: elemSize,
            type: type,
        });
    return { size: elemSize * count, align: elemSize, fields };
}
export const ID_VIEWS: Record<string, StructLayout> = {
    u64: limbLayout(8, 4),
    u32: limbLayout(4, 8),
    u16: limbLayout(2, 16),
    u8: limbLayout(1, 32),
};
export function isIdLike(programAnalysis: ProgramAnalysis, type: TypeSpec | null): boolean {
    if (!type) return false;
    const dereferencedType = programAnalysis.derefType(type);
    if (dereferencedType.kind !== AstKind.NAME) return false;
    const separator = dereferencedType.name.lastIndexOf("::");
    const name = separator >= 0 ? dereferencedType.name.slice(separator + 2) : dereferencedType.name;
    return name === "id" || name === "m256i";
}
export function isUint128(programAnalysis: ProgramAnalysis, type: TypeSpec | null): boolean {
    if (!type) return false;
    const dereferencedType = programAnalysis.derefType(type);
    if (dereferencedType.kind !== AstKind.NAME && dereferencedType.kind !== AstKind.TEMPLATE_INSTANCE) return false;
    const separator = dereferencedType.name.lastIndexOf("::");
    const name = separator >= 0 ? dereferencedType.name.slice(separator + 2) : dereferencedType.name;
    return name === "uint128" || name === "uint128_t";
}
export function castInfo(expression: Expression): {
    type: TypeSpec;
    operand: Expression;
} | null {
    if (expression.kind === AstKind.STATIC_CAST || expression.kind === AstKind.C_CAST || expression.kind === AstKind.REINTERPRET_CAST)
        return { type: expression.type, operand: expression.expression };
    if (
        expression.kind === AstKind.TEMPLATE_CALL &&
        expression.callee.kind === AstKind.IDENTIFIER &&
        /^(static|reinterpret|const)_cast$/.test(expression.callee.name) &&
        expression.templateArguments?.[0] &&
        expression.callArguments?.[0]
    ) {
        return { type: expression.templateArguments[0], operand: expression.callArguments[0] };
    }
    return null;
}
export function stripPtrRefConst(type: TypeSpec): TypeSpec {
    while (type.kind === AstKind.POINTER || type.kind === AstKind.REFERENCE || type.kind === AstKind.CONST) {
        if (type.kind === AstKind.POINTER) type = type.pointee;
        else if (type.kind === AstKind.REFERENCE) type = type.referentType;
        else type = type.valueType;
    }
    return type;
}
/** A functional-style construction spells its type as a plain or qualified name in callee position. */
const CONSTRUCTOR_CALLEE_KINDS: ReadonlySet<AstKind> = new Set([AstKind.IDENTIFIER, AstKind.QUALIFIED_NAME]);
const POINTS_AT_CONST = "the pointer targets a const value";
const DECLARED_CONST = "it is declared const";

/** The address an expression names. A type that says const gives the word up here: the object is of its class to every reader, and read-only. */
export function resolveExpressionAddress(context: FunctionEmissionContext, expression: Expression): ResolvedAddress | null {
    const found = resolveDeclaredAddress(context, expression);
    return found?.type?.kind === AstKind.CONST ? { ...found, type: found.type.valueType, readOnly: found.readOnly ?? DECLARED_CONST } : found;
}

function resolveDeclaredAddress(context: FunctionEmissionContext, expression: Expression): ResolvedAddress | null {
    const held = context.heldLvalues?.get(expression);
    if (held) return held;

    if (expression.kind === AstKind.PAREN) return resolveExpressionAddress(context, expression.expression);
    // __ScopedScratchpad.ptr → the held scratch buffer base (the local's value). `reinterpret_cast<T*>(sp.ptr)`
    if (
        expression.kind === AstKind.MEMBER_ACCESS &&
        expression.member === "ptr" &&
        expression.object.kind === AstKind.IDENTIFIER &&
        context.scratchpadLocals?.has(expression.object.name)
    ) {
        return {
            addr: `(local.get $${expression.object.name})`,
            type: { kind: AstKind.POINTER, pointee: { kind: AstKind.NAME, name: "uint8" } },
            size: 4,
            layout: null,
            byValue: true,
        };
    }
    // roots
    if (expression.kind === AstKind.IDENTIFIER) {
        // a reference/pointer local holds the address of its referent; chain member access through it.
        if (context.refLocals?.has(expression.name)) {
            const held = context.refLocals.get(expression.name)!;
            // a reference to a pointer holds where that pointer is kept; a pointer local holds the address it points at.
            const type = held.kind === AstKind.REFERENCE ? held.referentType : held;
            return {
                addr: `(local.get $${expression.name})`,
                type: type,
                size: context.programAnalysis.sizeOfType(type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS),
                layout: context.programAnalysis.layoutOfType(type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS),
                byValue: held.kind === AstKind.POINTER,
            };
        }
        // an aggregate value-helper / container-method parameter holds the address of its argument; its type may reference template params
        const type = context.params?.get(expression.name);
        if (type && type.isAddr) {
            const templateBindings = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
            // a reference to a pointer holds where that pointer is kept, as a reference local to one does.
            const held = type.type.kind === AstKind.REFERENCE ? type.type.referentType : type.type;
            return {
                addr: `(local.get $${type.local ?? expression.name})`,
                type: held,
                size: context.programAnalysis.sizeOfType(held, templateBindings),
                layout: context.programAnalysis.layoutOfType(held, templateBindings),
                readOnly: type.readOnly,
                byValue: type.type.kind === AstKind.POINTER,
            };
        }
        if (type) return null; // a scalar param has no address; don't let it fall through to the entry-fn names
        // a scalar local hides `input`, `state` or a member of its name, as it does for a read; it has no address to give.
        if (isScalarValueSlot(context, expression.name)) return null;
        if (expression.name === "input")
            return {
                addr: "(local.get $__qinit_in)",
                type: null,
                size: context.in.size,
                layout: context.in,
            };
        if (expression.name === "output")
            return {
                addr: "(local.get $__qinit_out)",
                type: null,
                size: context.out.size,
                layout: context.out,
            };
        if (expression.name === "locals")
            return {
                addr: "(local.get $__qinit_locals)",
                type: null,
                size: context.locals.size,
                layout: context.locals,
            };
        // Resolve a static helper's bare `state` parameter to resident state.
        if (expression.name === "state" && context.hasStateParam && !context.localVars.has("state")) {
            return {
                addr: "(local.get $__qinit_state)",
                type: null,
                size: context.state.size,
                layout: context.state,
            };
        }
        // Resolve `this` and bare members against the active method instance.
        if (context.thisLayout) {
            const thisAddr = context.thisAddr ?? "(local.get $this)";
            if (expression.name === "this")
                return {
                    addr: thisAddr,
                    type: context.thisType ?? null,
                    size: context.thisLayout.size,
                    layout: context.thisLayout,
                };
            const fieldLayout = context.thisLayout.fields.get(expression.name);
            if (fieldLayout)
                return {
                    addr: addressAtOffset(thisAddr, fieldLayout.offset),
                    // The layout keeps the field as declared, so a member typed by a template parameter arrives as that parameter until bindings apply.
                    type: context.programAnalysis.substInBindings(fieldLayout.type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS),
                    size: fieldLayout.size,
                    layout: context.programAnalysis.layoutOfType(fieldLayout.type, context.thisBind),
                    readOnly: context.thisReadOnly,
                };
        }
        return null;
    }
    // arr[i] / ptr[i]: element address from an array member (this+off) or a pointer-valued operand.
    if (expression.kind === AstKind.SUBSCRIPT) {
        const base = resolveExpressionAddress(context, expression.object);
        let baseAddr: string | null = null,
            elemType: TypeSpec | null = null;
        let readOnly = base?.readOnly;
        if (base?.type?.kind === AstKind.ARRAY) {
            baseAddr = base.addr;
            elemType = base.type.element;
        } else if (base?.type?.kind === AstKind.POINTER) {
            baseAddr = addressPointedAt(base);
            elemType = base.type.pointee;
            readOnly = elemType.kind === AstKind.CONST ? POINTS_AT_CONST : undefined;
        }
        // any other object is asked for the `operator[]` its class declares, as the method call it is.
        if (!baseAddr || !elemType) return base ? context.lowering.resolveContainerElem(context, subscriptCall(expression)) : null;
        const elemSize = context.programAnalysis.sizeOfType(elemType, context.thisBind);
        const idx = `(i32.mul (i32.wrap_i64 ${context.lowering.emitValue(context, expression.index)}) (i32.const ${elemSize}))`;
        return {
            addr: `(i32.add ${baseAddr} ${idx})`,
            type: elemType,
            size: elemSize,
            layout: context.programAnalysis.layoutOfType(elemType, context.thisBind),
            readOnly,
        };
    }
    // Keep pointer arithmetic pointer-typed for subsequent dereference or indexing.
    if (expression.kind === AstKind.BINARY_OP && (expression.operator === BinaryOp.ADD || expression.operator === BinaryOp.SUBTRACT)) {
        const base = resolveExpressionAddress(context, expression.left);
        const bt = base?.type;
        if (base && bt?.kind === AstKind.POINTER && !pointeeOf(context, expression.right)) {
            const elemSize = context.programAnalysis.sizeOfType(bt.pointee, context.thisBind) || 8;
            const off = `(i32.mul (i32.wrap_i64 ${context.lowering.emitValue(context, expression.right)}) (i32.const ${elemSize}))`;
            const addr = `(${expression.operator === BinaryOp.ADD ? "i32.add" : "i32.sub"} ${addressPointedAt(base)} ${off})`;
            return { addr, type: bt, size: base.size, layout: null, byValue: true };
        }
    }
    // inside a compiled container method: `this` (the object) and `*this` both address the instance.
    if (expression.kind === AstKind.THIS && context.thisLayout) {
        return {
            addr: context.thisAddr ?? "(local.get $this)",
            type: context.thisType ?? null,
            size: context.thisLayout.size,
            layout: context.thisLayout,
            readOnly: context.thisReadOnly,
        };
    }
    // Reinterpret pointer and reference casts at the same address.
    {
        const ci = castInfo(expression);
        if (ci) {
            const inner = resolveExpressionAddress(context, ci.operand);
            if (!inner) return null;
            const address = inner.addr;
            const templateBindings = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
            // A cast to T* produces a pointer value at the same wasm32 address; keep the wrapper so `+ n`, subscripting and unary `*` scale by sizeof(T).
            if (ci.type.kind === AstKind.POINTER) {
                return { addr: addressPointedAt(inner), type: ci.type, size: 4, layout: null, byValue: true };
            }
            const type = stripPtrRefConst(ci.type);
            return {
                addr: address,
                type: type,
                size: context.programAnalysis.sizeOfType(type, templateBindings),
                layout: context.programAnalysis.layoutOfType(type, templateBindings),
                readOnly: constQualifiedTarget(ci.type) ? "cast to a const reference" : undefined,
            };
        }
    }
    // Address-of preserves an lvalue's existing address.
    if (expression.kind === AstKind.UNARY_OP && expression.operator === UnaryOp.ADDRESS_OF) {
        const named = resolveExpressionAddress(context, expression.argument);
        // a pointer variable is kept nowhere, so it has no address to give.
        if (named?.byValue) return null;
        // the address of a pointer kept in memory is a pointer to that pointer; the address of any other object is told from the object by its type.
        return named?.type?.kind === AstKind.POINTER ? { addr: named.addr, type: { kind: AstKind.POINTER, pointee: named.type }, size: 4, layout: null, byValue: true } : named;
    }
    if (expression.kind === AstKind.UNARY_OP && expression.operator === UnaryOp.DEREFERENCE) {
        if (expression.argument.kind === AstKind.THIS) return resolveExpressionAddress(context, expression.argument);
        // `*&x` is `x`, also for a pointer variable, whose address cannot be taken.
        let taken: Expression = expression.argument;
        while (taken.kind === AstKind.PAREN) taken = taken.expression;
        if (taken.kind === AstKind.UNARY_OP && taken.operator === UnaryOp.ADDRESS_OF) return resolveExpressionAddress(context, taken.argument);
        // *cast<T*>(&X): the deref of a pointer cast is the cast operand's address, retyped to the pointee.
        const ci = castInfo(expression.argument);
        if (ci && ci.type.kind === AstKind.POINTER) {
            const inner = resolveExpressionAddress(context, ci.operand);
            if (inner) {
                const templateBindings = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
                const type = stripPtrRefConst(ci.type);
                return {
                    addr: addressPointedAt(inner),
                    type: type,
                    size: context.programAnalysis.sizeOfType(type, templateBindings),
                    layout: context.programAnalysis.layoutOfType(type, templateBindings),
                    readOnly: constQualifiedTarget(ci.type) ? POINTS_AT_CONST : undefined,
                };
            }
        }
        // *ptr: the object is at the address the pointer points at.
        const pn = resolveExpressionAddress(context, expression.argument);
        const pt = pn?.type ? context.programAnalysis.derefType(pn.type) : null;
        // `*p++` has no address of its own, and its value is the address the step read or made.
        const pointee = pt?.kind === AstKind.POINTER ? pt.pointee : pointeeOf(context, expression.argument);
        if (pointee) {
            const byteSize = context.programAnalysis.sizeOfType(pointee, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS) || 8;
            return {
                addr: pn ? addressPointedAt(pn) : `(i32.wrap_i64 ${context.lowering.emitValue(context, expression.argument)})`,
                type: pointee,
                size: byteSize,
                layout: context.programAnalysis.layoutOfType(pointee, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS),
                readOnly: pointee.kind === AstKind.CONST ? POINTS_AT_CONST : undefined,
            };
        }
        return null;
    }
    if (isStateAccessor(expression)) {
        // Prefer a method's ContractState reference parameter over resident state.
        const layout = context.state.size > 0 ? context.state : context.programAnalysis.contractStateLayout;
        const stateParam = context.params?.get("state");
        const addr = stateParam?.isAddr ? `(local.get $${stateParam.local ?? "state"})` : "(local.get $__qinit_state)";
        // the header decides: get() hands back a const reference, mut() a mutable one
        const member = expression.callee.member;
        const accessor = context.programAnalysis.templateMethods.get("ContractState")?.get(`${member}/0`);
        if (!accessor) throw new Error(`ContractState::${member} is not declared in the qpi header`);
        const readOnly = constQualifiedTarget(accessor.returnType) ? `state.${member}() returns a const reference — use state.mut()` : undefined;
        return { addr, type: null, size: layout.size, layout, readOnly };
    }
    // Keep container element getters addressable for chained member access.
    if (expression.kind === AstKind.CALL) {
        const ce = context.lowering.resolveContainerElem(context, expression);
        if (ce) return ce;
        // Inline reference-returning struct methods as addressable calls.
        return context.lowering.resolveReferenceCall(context, expression) ?? context.lowering.tryInlineStructMethod(context, expression);
    }
    if (expression.kind === AstKind.TEMPLATE_CALL) return context.lowering.resolveReferenceCall(context, expression);
    // member access: resolve the object, then index its field
    if (expression.kind === AstKind.MEMBER_ACCESS) {
        let parent = resolveExpressionAddress(context, expression.object);
        if (!parent && expression.object.kind === AstKind.CALL && expression.object.callee.kind === AstKind.MEMBER_ACCESS) {
            const method = context.lowering.inlineMethodInfo(context, expression.object);
            if (method && context.programAnalysis.isAggregateType(context.programAnalysis.derefType(method.fn.returnType))) {
                const type = context.programAnalysis.derefType(method.fn.returnType);
                const addr = context.lowering.emitAddress(context, expression.object);
                if (addr)
                    parent = {
                        addr,
                        type,
                        size: Math.max(1, context.programAnalysis.sizeOfType(type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS)),
                        layout: context.programAnalysis.layoutOfType(type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS),
                        readOnly: constQualifiedTarget(method.fn.returnType) ? `${method.fn.name}() returns a const reference` : undefined,
                    };
            }
        }
        if (!parent && expression.object.kind === AstKind.CALL && expression.object.callee.kind === AstKind.IDENTIFIER) {
            const helper = context.lowering.lookupHelper(context, expression.object);
            if (helper?.retAgg && helper.retType) {
                const addr = context.lowering.emitAggHelperCall(context, expression.object, helper);
                parent = {
                    addr,
                    type: helper.retType,
                    size: helper.retAgg,
                    layout: context.programAnalysis.layoutOfType(helper.retType, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS),
                };
            }
        }
        // Materialize id-producing QPI calls before resolving their members.
        if (
            !parent &&
            expression.object.kind === AstKind.CALL &&
            expression.object.callee.kind === AstKind.MEMBER_ACCESS &&
            expression.object.callee.object.kind === AstKind.IDENTIFIER &&
            expression.object.callee.object.name === "qpi"
        ) {
            const addr = context.lowering.emitAddress(context, expression.object);
            if (addr) parent = { addr, type: { kind: AstKind.NAME, name: "id" }, size: 32, layout: null };
        }
        // [class.temporary]/2: a member read off a class prvalue happens against a materialised
        // temporary. The test is the callee naming an aggregate type, not a list of known producers.
        if (!parent && expression.object.kind === AstKind.CALL && CONSTRUCTOR_CALLEE_KINDS.has(expression.object.callee.kind)) {
            const bind = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
            const calleeName = (expression.object.callee as { name: string }).name;
            const constructed = context.programAnalysis.resolveType({ kind: AstKind.NAME, name: calleeName }, bind);
            if (constructed && context.programAnalysis.isAggregateType(constructed)) {
                const addr = context.lowering.emitAddress(context, expression.object);
                if (addr) {
                    parent = {
                        addr,
                        type: constructed,
                        size: Math.max(1, context.programAnalysis.sizeOfType(constructed, bind)),
                        layout: context.programAnalysis.layoutOfType(constructed, bind),
                    };
                }
            }
        }
        if (!parent) return null;
        if (expression.arrow && parent.type?.kind === AstKind.POINTER) {
            const pointee = parent.type.pointee;
            parent = {
                addr: addressPointedAt(parent),
                type: pointee,
                size: context.programAnalysis.sizeOfType(pointee, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS),
                layout: context.programAnalysis.layoutOfType(pointee, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS),
                readOnly: pointee.kind === AstKind.CONST ? POINTS_AT_CONST : undefined,
            };
        }
        // id/m256i limb views (`.u64`/`.u32`/`.u16`/`.u8`) → a fixed-width array at the value's base.
        if (isIdLike(context.programAnalysis, parent.type) && ID_VIEWS[expression.member]) {
            return { addr: parent.addr, type: null, size: 32, layout: ID_VIEWS[expression.member], readOnly: parent.readOnly };
        }
        // uint128 `.low` / `.high` → the low / high 64-bit half (low at offset 0).
        if (isUint128(context.programAnalysis, parent.type) && (expression.member === "low" || expression.member === "high")) {
            return {
                addr: addressAtOffset(parent.addr, expression.member === "low" ? 0 : 8),
                type: { kind: AstKind.NAME, name: "uint64" },
                size: 8,
                layout: null,
                readOnly: parent.readOnly,
            };
        }
        if (!parent.layout) return null;
        const fieldLayout = parent.layout.fields.get(expression.member);
        if (!fieldLayout) return null;
        // Resolve member types through the parent instance's bindings and typedefs.
        let ptype: TypeSpec | null = parent.type;
        for (let index = 0; index < 8 && ptype?.kind === AstKind.NAME; index++) ptype = context.programAnalysis.typedefs.get(ptype.name) ?? null;
        let ftype = ptype?.kind === AstKind.TEMPLATE_INSTANCE ? context.programAnalysis.concreteMemberType(fieldLayout.type, ptype) : fieldLayout.type;
        ftype = resolveInParentStruct(context, ftype, parent);
        return {
            addr: addressAtOffset(parent.addr, fieldLayout.offset),
            type: ftype,
            size: fieldLayout.size,
            layout: context.programAnalysis.layoutOfType(ftype),
            readOnly: parent.readOnly,
        };
    }
    return null;
}
// Resolve field types against sibling declarations in their owning struct.
/** Runs a lowering step for its answer alone: nothing it emitted or remembered is kept, so asking about an expression never runs it. An address in the answer points at what was dropped. */
export function askOnly<Answer>(context: FunctionEmissionContext, question: () => Answer): Answer {
    const emitted = context.lines.length;
    const declared = context.localVars.size;
    const remembered = context.materializedCalls;
    const asking = context.asking;
    const asked = new WeakMap<object, ResolvedAddress>();

    context.asking = true;

    context.materializedCalls = { get: (call) => asked.get(call) ?? remembered?.get(call), set: (call, address) => asked.set(call, address) };

    try {
        return question();
    } finally {
        context.lines.length = emitted;
        context.materializedCalls = remembered;
        context.asking = asking;
        // the locals it declared go with the lines that set them. Their names are not handed out again, so a line that outlived the ask names a local that does not exist.
        if (context.localVars.size > declared) for (const name of [...context.localVars.keys()].slice(declared)) context.localVars.delete(name);
    }
}
/** What an expression's address is like, without the address: the type, size and constness a caller may ask for and still lower the expression itself. */
export function inspectExpressionAddress(context: FunctionEmissionContext, expression: Expression): Omit<ResolvedAddress, "addr"> | null {
    return askOnly(context, () => resolveExpressionAddress(context, expression));
}
/** Resolves the operand one operation both reads and writes, so it is evaluated once as C++ has it: lowering the same operand again inside `use` gives this address back. */
export function withHeldLvalue<Result>(context: FunctionEmissionContext, operand: Expression, use: (target: ResolvedAddress | null) => Result): Result {
    const outer = context.heldLvalues?.get(operand);
    if (outer) return use(outer);

    let target = resolveExpressionAddress(context, operand);
    if (!target) return use(null);

    // an address that calls something is computed once and kept, or reading through it and then writing through it would call twice.
    if (target.addr.includes("(call")) {
        const held = context.lowering.allocateTemporaryLocalName(context);

        context.lines.push(`    (local.set $${held} ${target.addr})`);
        target = { ...target, addr: `(local.get $${held})` };
    }

    const holding = (context.heldLvalues ??= new Map());
    holding.set(operand, target);

    try {
        return use(target);
    } finally {
        holding.delete(operand);
    }
}
/** `object[index]` as the call `object.operator[](index)`, which is what it is on a class. */
export function subscriptCall(expression: Expression & { kind: AstKind.SUBSCRIPT }): Expression & { kind: AstKind.CALL } {
    return { kind: AstKind.CALL, callee: { kind: AstKind.MEMBER_ACCESS, object: expression.object, member: "operator[]", arrow: false, span: expression.span }, callArguments: [expression.index], span: expression.span };
}
export function resolveInParentStruct(context: FunctionEmissionContext, type: TypeSpec, parent: ResolvedAddress): TypeSpec {
    const declaration =
        parent.type?.kind === AstKind.INLINE_STRUCT
            ? parent.type.struct
            : parent.type?.kind === AstKind.NAME
              ? context.programAnalysis.structByName(parent.type.name, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS)
              : undefined;
    if (!declaration) return type;
    const nestedOf = (typeName: string): TypeSpec | null => {
        const structDeclaration = declaration.members.find((member) => member.kind === AstKind.STRUCT && (member as StructDecl).name === typeName) as
            StructDecl | undefined;
        return structDeclaration ? { kind: AstKind.INLINE_STRUCT, struct: structDeclaration } : null;
    };
    // a struct the index knows under its owner's name keeps that name, so a method called on the field is found as on any other object.
    const named = (struct: StructDecl): TypeSpec => {
        const qualified = parent.type?.kind === AstKind.NAME && struct.name ? `${parent.type.name}::${struct.name}` : null;
        return qualified && context.programAnalysis.structByName(qualified, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS) === struct ? { kind: AstKind.NAME, name: qualified } : { kind: AstKind.INLINE_STRUCT, struct };
    };
    if (type.kind === AstKind.INLINE_STRUCT) return named(type.struct);
    if (type.kind === AstKind.NAME) {
        return nestedOf(type.name) ?? type;
    }
    if (type.kind === AstKind.TEMPLATE_INSTANCE) {
        let changed = false;
        const callArguments = type.callArguments.map((argument) => {
            if (argument.kind === AstKind.NAME) {
                const type = nestedOf(argument.name);
                if (type) {
                    changed = true;
                    return type;
                }
            }
            return argument;
        });
        return changed ? { ...type, callArguments } : type;
    }
    return type;
}
// Scalar lvalue (size <= 8) address+size, for load/store of a scalar field.
export function resolveLvalue(context: FunctionEmissionContext, expression: Expression): ResolvedLvalue | null {
    const resolvedAddress = resolveExpressionAddress(context, expression);
    if (!resolvedAddress) return null;
    return { addr: resolvedAddress.addr, size: resolvedAddress.size, type: resolvedAddress.type, readOnly: resolvedAddress.readOnly };
}
