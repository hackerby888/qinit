import { AstKind, UnsupportedFeature, WatNodeType, type WatValueType } from "../../../shared/enums";
import { AUTHORITATIVE_NAMESPACES, SCALAR_SIZE, C_SCALAR_NAMES } from "../abi/tables";
import { contextLeaves, isAutoType, memberCallReturnType, resolveAliasType, valueTypeName } from "../expressions/conversions";
import { adviseUnsupported, reportUnsupported } from "../../../semantics/unsupported";
import { collectInnerNames } from "../../../semantics/declaration-index";
import { castInfo } from "../memory/address-resolution";
import { FunctionEmissionContext, EMPTY_TEMPLATE_BINDINGS } from "../types";
import type { Expression, TypeSpec, Statement, StructDecl, VariableDecl } from "../../../ast";
import { isProxyAliasLocal } from "../qpi-names";
export function collectFunctionLocals(statement: Statement, context: FunctionEmissionContext): void {
    switch (statement.kind) {
        case AstKind.COMPOUND:
            for (const bodyItem of statement.body) collectFunctionLocals(bodyItem, context);
            break;
        case AstKind.IF:
            collectFunctionLocals(statement.then, context);
            if (statement.else_) collectFunctionLocals(statement.else_, context);
            break;
        case AstKind.FOR:
            if (statement.initializer) collectFunctionLocals(statement.initializer, context);
            collectFunctionLocals(statement.body, context);
            break;
        case AstKind.WHILE:
            collectFunctionLocals(statement.body, context);
            break;
        case AstKind.DO_WHILE:
            collectFunctionLocals(statement.body, context);
            break;
        case AstKind.SWITCH:
            collectFunctionLocals(statement.body, context);
            break;
        case AstKind.DECLARATION: {
            collectInnerNames(context.programAnalysis, [statement.declaration]);
            // Register function-local structs so their size and fields resolve.
            if (statement.declaration.kind === AstKind.STRUCT) {
                const structDeclaration = statement.declaration as StructDecl;
                // type names are kept program-wide, so a second struct of this name would silently take the first one's layout.
                const known = structDeclaration.name ? context.programAnalysis.structByName(structDeclaration.name, context.thisBind ?? EMPTY_TEMPLATE_BINDINGS) : null;
                if (known && !sameMembers(known, structDeclaration)) {
                    context.programAnalysis.error(`struct '${structDeclaration.name}' is declared in a function body, and the name already means another struct; give this one another name`, statement.span.line);
                }
                if (structDeclaration.name && !context.programAnalysis.globalStructs.has(structDeclaration.name))
                    context.programAnalysis.globalStructs.set(structDeclaration.name, structDeclaration);
                break;
            }
            // Register function-local aliases before classifying later locals.
            if (statement.declaration.kind === AstKind.TYPEDEF_DECL) {
                const td = statement.declaration as {
                    name: string;
                    type: TypeSpec;
                };
                const known = context.programAnalysis.typedefs.get(td.name);
                if (known && context.programAnalysis.typeKeyOf(known) !== context.programAnalysis.typeKeyOf(td.type)) {
                    context.programAnalysis.error(`typedef '${td.name}' is declared in a function body, and the name already means another type; give this one another name`, statement.span.line);
                }
                if (!known) context.programAnalysis.typedefs.set(td.name, td.type);
                break;
            }
            if (statement.declaration.kind === AstKind.VARIABLE) {
                const variableDeclaration = statement.declaration as VariableDecl;
                // Store references, pointers, scratchpads, and iterators as i32 addresses.
                const holdsAddr = variableDeclaration.type.kind === AstKind.NAME && /(ScopedScratchpad|Iterator)$/.test(variableDeclaration.type.name);
                const templateBindings = context.thisBind ?? EMPTY_TEMPLATE_BINDINGS;
                // `auto` locals take their shape from the initializer; casts supply full type (e.g., auto* queue = reinterpret_cast<sint64_4*>(...)).
                let dType = variableDeclaration.type;
                if (isAutoType(dType) && variableDeclaration.initializer) {
                    const ci = castInfo(variableDeclaration.initializer);
                    if (ci) {
                        dType = ci.type;
                    } else if (variableDeclaration.initializer.kind === AstKind.IDENTIFIER) {
                        dType =
                            context.localVars.get(variableDeclaration.initializer.name)?.type ??
                            context.params?.get(variableDeclaration.initializer.name)?.type ??
                            dType;
                    } else if (variableDeclaration.initializer.kind === AstKind.CALL && variableDeclaration.initializer.callee.kind === AstKind.IDENTIFIER) {
                        dType = context.programAnalysis.helpers.get(variableDeclaration.initializer.callee.name)?.retType ?? dType;
                    } else if (
                        variableDeclaration.initializer.kind === AstKind.SUBSCRIPT &&
                        variableDeclaration.initializer.object.kind === AstKind.IDENTIFIER
                    ) {
                        const ot = context.localVars.get(variableDeclaration.initializer.object.name)?.type;
                        const operator = ot ? resolveAliasType(context.programAnalysis, ot) : null;
                        if (operator?.kind === AstKind.POINTER) {
                            dType = operator.pointee;
                        }
                    }
                    if (dType.kind === AstKind.NAME && dType.name === "auto") {
                        dType = initializerType(context, variableDeclaration.initializer) ?? dType;
                        // left as `auto` the local is a plain 64-bit slot that never wraps at its C++ width.
                        if (isAutoType(dType)) {
                            reportUnsupported(context.programAnalysis, UnsupportedFeature.AUTO_DEDUCTION, statement.span.line, variableDeclaration.name);
                        }
                    }
                }
                // Reported here, on the declaration's own line, ahead of the sizer's refusal of the same name.
                if (
                    dType.kind === AstKind.NAME &&
                    !isAutoType(dType) &&
                    SCALAR_SIZE[dType.name] === undefined &&
                    !C_SCALAR_NAMES.has(dType.name) &&
                    !dType.name.includes("::") &&
                    !templateBindings.types.has(dType.name) &&
                    !context.programAnalysis.typedefs.has(dType.name) &&
                    !context.programAnalysis.enumNames.has(dType.name) &&
                    !context.programAnalysis.structByName(dType.name, templateBindings)
                ) {
                    context.programAnalysis.error(`unknown type '${dType.name}' in declaration of '${variableDeclaration.name}'`, statement.span.line);
                }
                // A body from core keeps core's spelling: the author cannot change it, and its line is the header's, not theirs.
                const inCoreSource = AUTHORITATIVE_NAMESPACES.has(context.sourceNamespace?.split("::")[0] ?? "");
                if (dType.kind === AstKind.NAME && C_SCALAR_NAMES.has(dType.name) && !inCoreSource) {
                    adviseUnsupported(context.programAnalysis, UnsupportedFeature.NATIVE_C_SCALAR, statement.span.line, dType.name);
                }
                // Store aggregate locals in allocated slots referenced by i32 locals.
                const concrete = dType.kind === AstKind.NAME && templateBindings.types.has(dType.name) ? templateBindings.types.get(dType.name)! : dType;
                const isAgg =
                    !holdsAddr && dType.kind !== AstKind.REFERENCE && dType.kind !== AstKind.POINTER && context.programAnalysis.isAggregateType(concrete);
                const isRef = dType.kind === AstKind.REFERENCE || dType.kind === AstKind.POINTER || holdsAddr || isAgg;
                // Skip proxy aliases already bound as function parameters.
                if (context.proxyClass && isRef && isProxyAliasLocal(variableDeclaration.name)) break;
                const wasmType: WatValueType = isRef ? WatNodeType.I32 : WatNodeType.I64;
                if (!context.localVars.has(variableDeclaration.name)) {
                    context.localVars.set(variableDeclaration.name, {
                        wasmType,
                        type: resolveAliasType(context.programAnalysis, concrete),
                    });
                }
            }
            break;
        }
    }
}

// two declarations that spell the same members lay out the same, so they may share the name; where they sit in the source does not count.
function sameMembers(left: StructDecl, right: StructDecl): boolean {
    const shape = (declaration: StructDecl) => JSON.stringify(declaration.members, (key, value) => (key === "span" ? undefined : value));

    return left === right || shape(left) === shape(right);
}

// `auto` decays: an lvalue initializer gives its declared type without const or reference, an rvalue its un-promoted C++ type.
function initializerType(context: FunctionEmissionContext, initializer: Expression): TypeSpec | null {
    let addressed = context.lowering.inspectExpressionAddress(context, initializer)?.type;

    while (addressed?.kind === AstKind.CONST || addressed?.kind === AstKind.REFERENCE) {
        addressed = addressed.kind === AstKind.CONST ? addressed.valueType : addressed.referentType;
    }

    if (addressed) {
        return addressed;
    }

    const scalarName = valueTypeName(initializer, contextLeaves(context));

    return scalarName ? ({ kind: AstKind.NAME, name: scalarName } as TypeSpec) : memberCallReturnType(context, initializer);
}
