import { AstKind, ContainerEmissionMode, WatNodeType } from "../../../shared/enums";
import { addrIr } from "../memory/memory-operations";
import { isUint128 } from "../memory/address-resolution";
import { refuseLostDefaults } from "../memory/construction";
import { addressPointedAt, scalarLocalNamedBy } from "../memory/reference-arguments";
import { EMPTY_TEMPLATE_BINDINGS } from "../types";
import type { FunctionEmissionContext } from "../types";
import type { Expression, FunctionDecl, Statement, TypeSpec, VariableDecl } from "../../../ast";
import * as watIr from "../wat-ir";
import { isProxyAliasLocal } from "../qpi-names";

type DeclarationStatement = Extract<Statement, { kind: AstKind.DECLARATION }>;

// Locals need storage decided before their initializer runs: scratchpads and iterators take arena slots, containers bind a base address, scalars narrow.
export function emitDeclarationStatement(context: FunctionEmissionContext, statement: DeclarationStatement): void {
    if (statement.declaration.kind === AstKind.VARIABLE) {
        const variableDeclaration = statement.declaration as VariableDecl;
        // Keep initializer classification consistent with the pre-scanned local type.
        const declared = context.localVars.get(variableDeclaration.name)?.type ?? variableDeclaration.type;
        // Allocate scratchpad storage from the arena and retain its base address.
        if (variableDeclaration.type.kind === AstKind.NAME && /ScopedScratchpad$/.test(variableDeclaration.type.name)) {
            const callArguments =
                variableDeclaration.initializer &&
                (variableDeclaration.initializer.kind === AstKind.CONSTRUCT || variableDeclaration.initializer.kind === AstKind.CALL)
                    ? variableDeclaration.initializer.callArguments
                    : [];
            const size = callArguments[0] ? context.lowering.lowerValueExpression(context, callArguments[0]) : watIr.i64Constant(0);
            const initZero = callArguments[1]
                ? watIr.operation("i64.ne", watIr.i64Constant(0), context.lowering.lowerValueExpression(context, callArguments[1]))
                : watIr.i32Constant(0);
            context.lines.push(`    ${context.lowering.setLocal(context, variableDeclaration.name, watIr.functionCall("$acquireScratchpad", size, initZero))}`);
            (context.scratchpadLocals ??= new Set()).add(variableDeclaration.name);
            (context.scratchpadScope ??= []).push(variableDeclaration.name);
            return;
        }
        // An asset iterator local takes its declared size; a constructor initializer is its begin() call.
        if (variableDeclaration.type.kind === AstKind.NAME && /Asset(Ownership|Possession)Iterator$/.test(variableDeclaration.type.name)) {
            const iteratorSize = context.programAnalysis.sizeOfType(variableDeclaration.type, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS);
            context.lines.push(
                `    ${context.lowering.setLocal(context, variableDeclaration.name, watIr.functionCall("$qpiAllocLocals", watIr.i32Constant(iteratorSize)))}`,
            );
            (context.refLocals ??= new Map()).set(variableDeclaration.name, variableDeclaration.type);
            const constructorArguments =
                variableDeclaration.initializer &&
                (variableDeclaration.initializer.kind === AstKind.CONSTRUCT || variableDeclaration.initializer.kind === AstKind.CALL)
                    ? variableDeclaration.initializer.callArguments
                    : [];
            if (constructorArguments.length) {
                context.lowering.emitAssetIter(
                    context,
                    {
                        kind: AstKind.CALL,
                        span: statement.span,
                        callArguments: constructorArguments,
                        callee: {
                            kind: AstKind.MEMBER_ACCESS,
                            span: statement.span,
                            object: {
                                kind: AstKind.IDENTIFIER,
                                name: variableDeclaration.name,
                                span: statement.span,
                            },
                            member: "begin",
                        },
                    } as Expression & {
                        kind: AstKind.CALL;
                    },
                    ContainerEmissionMode.STATEMENT,
                );
            }
            return;
        }
        // reference/pointer local: bind to the ADDRESS of its lvalue initializer; member access on it resolves through that address.
        if (declared.kind === AstKind.REFERENCE || declared.kind === AstKind.POINTER) {
            // proxy `pv`/`qpi` aliases are already bound as parameters — drop the alias declaration.
            if (context.proxyClass && isProxyAliasLocal(variableDeclaration.name)) return;
            if (variableDeclaration.initializer) {
                // a reference outlives one call, so the copy-in and read-back a call gets cannot stand in for the local's address.
                const unaddressable = scalarLocalNamedBy(context, variableDeclaration.initializer);
                if (unaddressable) {
                    throw new Error(`cannot bind '${variableDeclaration.name}' to a scalar local: '${unaddressable}' has no address; keep it in locals or a struct`);
                }
                const node = context.lowering.resolveExpressionAddress(context, variableDeclaration.initializer);
                if (declared.kind === AstKind.REFERENCE && node?.byValue) throw new Error(`cannot bind '${variableDeclaration.name}' to a pointer that has no address; keep the pointer in a struct`);
                // Materialize address-yielding initializers that are not plain lvalues.
                // a pointer takes the address its initializer points at; a reference takes the address its initializer has.
                const bound = node && declared.kind === AstKind.POINTER ? addressPointedAt(node) : node?.addr;
                const addr = bound ?? context.lowering.emitAddress(context, variableDeclaration.initializer) ?? (declared.kind === AstKind.POINTER ? `(i32.wrap_i64 ${context.lowering.emitValue(context, variableDeclaration.initializer)})` : null);
                if (addr) {
                    if (!context.refLocals) context.refLocals = new Map();
                    // Preserve pointer types for indexing; references bind to their referent type.
                    const named = declared.kind === AstKind.POINTER ? declared : (node?.type ?? declared.referentType);
                    // a reference to const keeps the word on its type, as a const local does.
                    const toConst = declared.kind === AstKind.REFERENCE && declared.referentType.kind === AstKind.CONST && named.kind !== AstKind.CONST;
                    const refType: TypeSpec = toConst ? { kind: AstKind.CONST, valueType: named } : named;
                    // a reference to a pointer stays a reference: its local holds where the pointer is kept, not the address the pointer holds.
                    const toPointer = declared.kind === AstKind.REFERENCE && node?.type?.kind === AstKind.POINTER;
                    context.refLocals.set(variableDeclaration.name, toPointer ? { kind: AstKind.REFERENCE, referentType: refType } : refType);
                    context.lines.push(`    ${context.lowering.setLocal(context, variableDeclaration.name, addrIr(addr))}`);
                } else {
                    context.programAnalysis.warn(`unsupported reference initializer for '${variableDeclaration.name}'`, variableDeclaration.initializer.span ?? statement.span);
                }
            }
            return;
        }
        // Store aggregate locals in slots so member access uses their address.
        {
            const db = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
            const concrete = declared.kind === AstKind.NAME && db.types.has(declared.name) ? db.types.get(declared.name)! : declared;
            if (context.programAnalysis.isAggregateType(concrete)) {
                refuseLostDefaults(context, concrete);
                // matches collectLocals' aggregate predicate: the wasm local is i32 (slot address), so this branch must consume the declaration
                let aggSz = context.programAnalysis.sizeOfType(concrete, db);
                if (concrete.kind === AstKind.ARRAY && aggSz <= 0 && variableDeclaration.initializer?.kind === AstKind.INITIALIZER_LIST) {
                    aggSz = context.programAnalysis.sizeOfType(concrete.element, db) * ((variableDeclaration.initializer as any).expressions ?? []).length;
                }
                const byteSize = Math.max(aggSz, 8);
                context.lines.push(
                    `    ${context.lowering.setLocal(context, variableDeclaration.name, watIr.functionCall("$qpiAllocLocals", watIr.i32Constant(byteSize)))}`,
                );
                (context.refLocals ??= new Map()).set(variableDeclaration.name, concrete);
                // Route uint128 construction through its high/low-aware constructor.
                if (variableDeclaration.initializer && isUint128(context.programAnalysis, concrete)) {
                    context.lines.push(
                        `    ${watIr.serializeWatNode(watIr.functionCall("$copyMem", watIr.localGet(variableDeclaration.name, WatNodeType.I32), context.lowering.lowerUint128Expression(context, variableDeclaration.initializer), watIr.i32Constant(16)))}`,
                    );
                    return;
                }
                const ctorArgs =
                    variableDeclaration.initializer &&
                    ((variableDeclaration.initializer.kind === AstKind.CONSTRUCT && !!context.lowering.inPlaceArguments(context, variableDeclaration.initializer, concrete)) ||
                        (variableDeclaration.initializer.kind === AstKind.CALL &&
                            variableDeclaration.initializer.callee.kind === AstKind.IDENTIFIER &&
                            (variableDeclaration.initializer.callee as any).name ===
                                (variableDeclaration.type.kind === AstKind.NAME ? variableDeclaration.type.name : "")))
                        ? (variableDeclaration.initializer as any).callArguments
                        : null;
                if (ctorArgs && context.lowering.emitConstruct(context, `(local.get $${variableDeclaration.name})`, concrete, ctorArgs)) {
                    return;
                }
                // brace-init: array locals (const int daysInMonth[] = {0, 31, ...}) store element-wise; struct locals go field-wise through emitConstruct.
                if (variableDeclaration.initializer?.kind === AstKind.INITIALIZER_LIST) {
                    if (concrete.kind === AstKind.ARRAY) {
                        context.lines.push(
                            `    ${watIr.serializeWatNode(watIr.functionCall("$setMem", watIr.localGet(variableDeclaration.name, WatNodeType.I32), watIr.i32Constant(byteSize), watIr.i32Constant(0)))}`,
                        );
                        context.lowering.emitArrayInitializer(
                            context,
                            watIr.localGet(variableDeclaration.name, WatNodeType.I32),
                            concrete,
                            variableDeclaration.initializer,
                        );
                        return;
                    }
                    if (
                        context.lowering.emitConstruct(
                            context,
                            `(local.get $${variableDeclaration.name})`,
                            concrete,
                            (variableDeclaration.initializer as any).expressions ?? [],
                        )
                    ) {
                        return;
                    }
                }
                if (variableDeclaration.initializer) {
                    // the initializer reaches the local as it would reach a parameter of its class: as that class, a base, or through a constructor or a conversion function.
                    context.lowering.storeInitialValue(context, watIr.serializeWatNode(watIr.localGet(variableDeclaration.name, WatNodeType.I32)), variableDeclaration.initializer, byteSize, concrete);
                    return;
                }
                context.lines.push(
                    `    ${watIr.serializeWatNode(watIr.functionCall("$setMem", watIr.localGet(variableDeclaration.name, WatNodeType.I32), watIr.i32Constant(byteSize), watIr.i32Constant(0)))}`,
                );
                if (!variableDeclaration.initializer && concrete.kind === AstKind.NAME) {
                    // `T local;` runs T's default constructor; zeroing the slot without it left every field at 0, diverging from clang.
                    const struct = context.programAnalysis.structOf(concrete, db);
                    const constructor = struct?.members.find(
                        (member) =>
                            member.kind === AstKind.FUNCTION &&
                            (member as FunctionDecl).name === concrete.name &&
                            (member as FunctionDecl).body &&
                            ((member as FunctionDecl).params ?? []).length === 0,
                    ) as FunctionDecl | undefined;
                    const layout = context.programAnalysis.layoutOfType(concrete, db);
                    if (constructor && layout) {
                        context.lowering.emitInlineStructMethod(
                            context,
                            {
                                addr: `(local.get $${variableDeclaration.name})`,
                                type: concrete,
                                size: byteSize,
                                layout,
                            },
                            constructor,
                            [],
                        );
                    }
                }
                return;
            }
        }
        if (variableDeclaration.initializer) {
            context.lines.push(
                `    ${context.lowering.setLocal(context, variableDeclaration.name, context.lowering.narrowLocalValue(context, variableDeclaration.name, context.lowering.lowerValueExpression(context, variableDeclaration.initializer)))}`,
            );
        }
    }
}
