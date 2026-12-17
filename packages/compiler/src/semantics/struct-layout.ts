import { AstKind } from "../shared/enums";
import { StructLayout, EMPTY_TEMPLATE_BINDINGS, TemplateBindings, FieldLayout } from "./types";
import type { TypeSpec, Declaration, Expression, StructDecl, TypedefDeclNode, VariableDecl } from "../ast";
import type { ProgramAnalysis } from "./program-analysis";
import { followScopedTypedef, qualifyNamesInScope } from "./declaration-index";

function emptyStructIdentity(programAnalysis: ProgramAnalysis, type: TypeSpec, templateBindings: TemplateBindings): StructDecl | string | null {
    let resolved = programAnalysis.substInBindings(type, templateBindings);
    while (resolved.kind === AstKind.CONST) resolved = resolved.valueType;
    if (resolved.kind === AstKind.TEMPLATE_INSTANCE) return `template:${programAnalysis.typeKey(resolved)}`;
    if (resolved.kind !== AstKind.NAME && resolved.kind !== AstKind.INLINE_STRUCT) return null;
    return programAnalysis.structOf(resolved, templateBindings);
}

export function layoutOf(programAnalysis: ProgramAnalysis, struct: StructDecl): StructLayout {
    return programAnalysis.layoutOfStruct(struct, EMPTY_TEMPLATE_BINDINGS);
}

const ALIAS_HOPS = 8;

export function baseContribution(
    programAnalysis: ProgramAnalysis,
    baseType: TypeSpec,
    parentB: TemplateBindings,
): {
    layout: StructLayout;
    consts: Map<string, bigint>;
} | null {
    let resolvedBaseType: TypeSpec = baseType;
    // A typedef-name denotes its target however many aliases deep, so follow the chain to a fixed point
    // rather than one step; an identity alias returns nothing, so a self-referential `using` terminates.
    for (let hop = 0; hop < ALIAS_HOPS && resolvedBaseType.kind === AstKind.NAME; hop++) {
        const bound = parentB.types.get(resolvedBaseType.name);
        if (bound) {
            resolvedBaseType = bound;
            break;
        }
        // A base named through a typedef resolves in that typedef's scope, so `struct D : Beta::B` inherits Beta's type, not a same-named one elsewhere.
        const td = followScopedTypedef(programAnalysis, resolvedBaseType.name);
        if (!td) break;
        resolvedBaseType = td;
    }
    if (resolvedBaseType.kind === AstKind.TEMPLATE_INSTANCE) {
        const templateDeclaration = programAnalysis.templates.get(resolvedBaseType.name);
        if (!templateDeclaration)
            return {
                layout: programAnalysis.layoutOfTemplate(resolvedBaseType.name, resolvedBaseType.callArguments, parentB),
                consts: new Map(),
            };
        const templateBindings: TemplateBindings = {
            types: new Map(),
            values: new Map(),
            structs: new Map(),
        };
        const resolved = resolvedBaseType.callArguments.map((argument) => programAnalysis.resolveType(argument, parentB));
        for (let parameterIndex = 0; parameterIndex < templateDeclaration.params.length; parameterIndex++) {
            const parameter = templateDeclaration.params[parameterIndex];
            const argument = resolved[parameterIndex];
            if (!argument) continue;
            if (parameter.kind === AstKind.TYPE) templateBindings.types.set(parameter.name, argument);
            else templateBindings.values.set(parameter.name, programAnalysis.evalConstFromType(argument, parentB));
        }
        const consts = new Map<string, bigint>();
        for (const member of templateDeclaration.members) {
            if (member.kind !== AstKind.VARIABLE) continue;
            const variableDeclaration = member as VariableDecl;
            if (
                (variableDeclaration.isStatic || variableDeclaration.isConstexpr) &&
                variableDeclaration.initializer &&
                !templateBindings.values.has(variableDeclaration.name)
            ) {
                try {
                    const val = programAnalysis.evalConstBig(variableDeclaration.initializer, templateBindings);
                    templateBindings.values.set(variableDeclaration.name, val);
                    consts.set(variableDeclaration.name, val);
                } catch {
                    /* a non-integer static constexpr (e.g. a bool selector) — not a dimension */
                }
            }
        }
        const layout = programAnalysis.layoutOfMembers(
            templateDeclaration.members,
            templateBindings,
            `${resolvedBaseType.name}<${resolved.map((resolvedItem) => programAnalysis.typeKey(resolvedItem)).join(",")}>`,
            false,
            templateDeclaration.bases,
        );
        return { layout, consts };
    }
    if (resolvedBaseType.kind === AstKind.NAME) {
        const struct = programAnalysis.structByName(resolvedBaseType.name, parentB);
        if (struct) {
            const consts = new Map<string, bigint>();
            for (const member of struct.members) {
                if (member.kind !== AstKind.VARIABLE) continue;
                const variableDeclaration = member as VariableDecl;
                if ((variableDeclaration.isStatic || variableDeclaration.isConstexpr) && variableDeclaration.initializer) {
                    try {
                        consts.set(variableDeclaration.name, programAnalysis.evalConstBig(variableDeclaration.initializer, parentB));
                    } catch {
                        /* not a dimension */
                    }
                }
            }
            const layout = programAnalysis.layoutOfStruct(struct, parentB);
            return { layout, consts };
        }
    }
    return null;
}

export function evalQualifiedConst(programAnalysis: ProgramAnalysis, typeName: string, member: string, templateBindings: TemplateBindings): bigint | null {
    const type = programAnalysis.resolveType({ kind: AstKind.NAME, name: typeName }, templateBindings);
    let members: Declaration[] | null = null;
    let tb: TemplateBindings = templateBindings;
    if (type.kind === AstKind.TEMPLATE_INSTANCE) {
        const inst = programAnalysis.instantiateTemplate(type.name, type.callArguments, templateBindings);
        if (!inst) return null;
        members = inst.templateDeclaration.members;
        tb = inst.b;
    } else if (type.kind === AstKind.INLINE_STRUCT) {
        members = type.struct.members;
    } else if (type.kind === AstKind.NAME) {
        const structDeclaration = programAnalysis.structByName(type.name, templateBindings);
        // an alias of an enum names its enumerators too.
        if (!structDeclaration) return type.name !== typeName && programAnalysis.enumNames.has(type.name) ? programAnalysis.resolveConst(`${type.name}::${member}`, templateBindings) : null;
        members = structDeclaration.members;
    }
    if (!members) return null;
    for (const memberDeclaration of members) {
        if (memberDeclaration.kind === AstKind.ENUM && memberDeclaration.scopePath && !memberDeclaration.isClass && memberDeclaration.members.some(({ name }) => name === member)) return tb.values.get(`${memberDeclaration.scopePath}${member}`) ?? null;
        if (memberDeclaration.kind !== AstKind.VARIABLE) continue;
        const variableDeclaration = memberDeclaration as VariableDecl;
        if (variableDeclaration.name === member && variableDeclaration.initializer) {
            try {
                return programAnalysis.evalConstBig(variableDeclaration.initializer, tb);
            } catch {
                return null;
            }
        }
    }
    return null;
}

export function structCacheKey(programAnalysis: ProgramAnalysis, struct: StructDecl): string {
    let cacheKey = programAnalysis.structKeys.get(struct);
    if (cacheKey === undefined) {
        cacheKey = `${struct.name}#${programAnalysis.structKeyCounter++}`;
        programAnalysis.structKeys.set(struct, cacheKey);
    }
    return cacheKey;
}

export function layoutOfStruct(programAnalysis: ProgramAnalysis, struct: StructDecl, templateBindings: TemplateBindings): StructLayout {
    if (struct.hasBody === false) return { size: 0, align: 1, fields: new Map() };

    // `namespace Beta { struct D : public Base {}; }` means Beta's Base, so bases are resolved from the struct's own scope before anything looks them up.
    const scope = programAnalysis.structScope.get(struct);
    const bases = scope ? struct.bases.map((base) => qualifyNamesInScope(programAnalysis, base, scope)) : struct.bases;
    // Its fields resolve in the scope that declares `struct`, not in whatever scope the layout walk arrived
    // from, so the declaration goes down with them and `layoutOfMembers` builds the bindings from it.
    return programAnalysis.layoutOfMembers(struct.members, templateBindings, programAnalysis.structCacheKey(struct), struct.isUnion, bases, struct);
}

export function bindingSig(programAnalysis: ProgramAnalysis, templateBindings: TemplateBindings): string {
    const scopeSignature = templateBindings.scopeIsKnown ? "|scoped" : "";
    const bindingCount = templateBindings.types.size + templateBindings.values.size + templateBindings.structs.size;
    if (bindingCount === 0) return scopeSignature;
    const typeBindingSignature = [...templateBindings.types].map(([name, type]) => `${name}=${programAnalysis.typeKey(type)}`).join(",");
    const valueBindingSignature = [...templateBindings.values].map(([name, value]) => `${name}=${value}`).join(",");
    const structBindingSignature = [...templateBindings.structs].map(([name, struct]) => `${name}=${programAnalysis.structCacheKey(struct)}`).join(",");
    return `|${typeBindingSignature}|${valueBindingSignature}|${structBindingSignature}${scopeSignature}`;
}

/** A typedef a member list declares itself binds that name for the members around it, unions included. */
function withMemberTypedefs(templateBindings: TemplateBindings, members: Declaration[]): TemplateBindings {
    let types = templateBindings.types;
    for (const member of members) {
        if (member.kind !== AstKind.TYPEDEF_DECL) continue;
        const typedefDeclaration = member as TypedefDeclNode;
        if (types === templateBindings.types) types = new Map(templateBindings.types);
        if (!types.has(typedefDeclaration.name)) types.set(typedefDeclaration.name, typedefDeclaration.type);
    }
    return types === templateBindings.types ? templateBindings : { types, values: templateBindings.values, structs: templateBindings.structs };
}

/** What a name means here, substituted before the field records it: a member typedef or template parameter binds only inside this member list. */
function boundMemberType(type: TypeSpec, templateBindings: TemplateBindings, depth = 0): TypeSpec {
    if (depth > 24) return type;

    if (type.kind === AstKind.NAME) {
        const bound = templateBindings.types.get(type.name);
        const substitutable = bound && !(bound.kind === AstKind.NAME && bound.name === type.name);
        return substitutable ? boundMemberType(bound, templateBindings, depth + 1) : type;
    }

    if (type.kind === AstKind.ARRAY) {
        return { ...type, element: boundMemberType(type.element, templateBindings, depth + 1) };
    }

    if (type.kind === AstKind.CONST) {
        return { ...type, valueType: boundMemberType(type.valueType, templateBindings, depth + 1) };
    }

    if (type.kind === AstKind.TEMPLATE_INSTANCE) {
        return { ...type, callArguments: type.callArguments.map((argument) => boundMemberArgument(argument, templateBindings, depth)) };
    }

    return type;
}

/** A value argument named by a constant this member list binds (its own static constexpr) is recorded as that value, as resolveInScope does. */
function boundMemberArgument(argument: TypeSpec, templateBindings: TemplateBindings, depth: number): TypeSpec {
    if (argument.kind === AstKind.NAME && !templateBindings.types.has(argument.name)) {
        const value = templateBindings.values.get(argument.name);
        if (value !== undefined) {
            return {
                kind: AstKind.EXPR_VALUE,
                expression: { kind: AstKind.INT_LITERAL, value: value.toString(), span: argument.span ?? { start: 0, end: 0, line: 0, column: 0 } },
            } as TypeSpec;
        }
    }
    return boundMemberType(argument, templateBindings, depth + 1);
}

// a default of zero is what every object starts as, so only another value can be lost.
function isZeroDefault(programAnalysis: ProgramAnalysis, initializer: Expression, templateBindings: TemplateBindings): boolean {
    if (initializer.kind === AstKind.INITIALIZER_LIST) return initializer.expressions.every((item) => isZeroDefault(programAnalysis, item, templateBindings));
    if (initializer.kind === AstKind.CONSTRUCT) return initializer.callArguments.every((item) => isZeroDefault(programAnalysis, item, templateBindings));
    try {
        return programAnalysis.evalConstBig(initializer, templateBindings) === 0n;
    } catch {
        return false;
    }
}

// the lost defaults a member brings: its own, or those of the struct it holds, through any depth of array.
function lostDefaultsOfMember(programAnalysis: ProgramAnalysis, member: VariableDecl, type: TypeSpec, templateBindings: TemplateBindings): string[] {
    if (member.initializer && !isZeroDefault(programAnalysis, member.initializer, templateBindings)) return [member.name];
    let held = type;
    while (held.kind === AstKind.ARRAY) held = held.element;
    return (programAnalysis.layoutOfType(held, templateBindings)?.lostDefaults ?? []).map((inner) => `${member.name}.${inner}`);
}

export function layoutOfMembers(
    programAnalysis: ProgramAnalysis,
    members: Declaration[],
    bIn: TemplateBindings,
    cacheKey: string,
    isUnion = false,
    bases: TypeSpec[] = [],
    owner?: StructDecl,
): StructLayout {
    // Cache each concrete binding once to avoid recursive layout blowups.
    const key = cacheKey ? cacheKey + programAnalysis.bindingSig(bIn) : "";
    if (key) {
        const cached = programAnalysis.layoutCache.get(key);
        if (cached) return cached;
        // Cycle breaker: a type reachable from its own field returns an empty back-edge layout.
        if (programAnalysis.inProgress.has(key)) return { size: 0, align: 1, fields: new Map() };
        programAnalysis.inProgress.add(key);
    }
    try {
        const templateBindings = withMemberTypedefs(programAnalysis.withLocalStructs(members, bIn, owner), members);
        const fields = new Map<string, FieldLayout>();
        const lostDefaults: string[] = [];
        let offset = 0;
        let maxAlign = 1;
        if (isUnion) {
            let max = 0;
            for (const member of members) {
                if (member.kind === AstKind.VARIABLE) {
                    const variableDeclaration = member as VariableDecl;
                    if (variableDeclaration.isStatic || variableDeclaration.isConstexpr) continue;
                    const byteSize = programAnalysis.sizeOfType(variableDeclaration.type, templateBindings);
                    const align = programAnalysis.alignOfTypeB(variableDeclaration.type, templateBindings);
                    fields.set(variableDeclaration.name, {
                        name: variableDeclaration.name,
                        offset: 0,
                        size: byteSize,
                        type: programAnalysis.inlineNestedStruct(boundMemberType(variableDeclaration.type, templateBindings), templateBindings),
                    });
                    lostDefaults.push(...lostDefaultsOfMember(programAnalysis, variableDeclaration, fields.get(variableDeclaration.name)!.type, templateBindings));
                    if (byteSize > max) max = byteSize;
                    if (align > maxAlign) maxAlign = align;
                }
            }
            const layout: StructLayout = {
                size: fields.size === 0 ? 1 : programAnalysis.alignUp(max, maxAlign),
                align: maxAlign,
                fields,
            };
            if (lostDefaults.length) layout.lostDefaults = lostDefaults;
            if (key) programAnalysis.layoutCache.set(key, layout);
            return layout;
        }
        // Place base-class fields first and inherit their static constants.
        let memberVals = templateBindings.values;
        const zeroOffsetEmptyStructs = new Set<StructDecl | string>();
        const baseSubobjects: Array<{ type: TypeSpec; offset: number }> = [];
        for (const baseType of bases) {
            const baseContribution = programAnalysis.baseContribution(baseType, templateBindings);
            if (!baseContribution) continue;
            offset = programAnalysis.alignUp(offset, baseContribution.layout.align);
            const baseOffset = offset;
            baseSubobjects.push({ type: baseType, offset: baseOffset });
            for (const baseField of baseContribution.layout.fields.values()) {
                fields.set(baseField.name, {
                    name: baseField.name,
                    offset: offset + baseField.offset,
                    size: baseField.size,
                    type: baseField.type,
                });
            }
            if (baseContribution.layout.fields.size > 0) offset += baseContribution.layout.size;
            else if (baseContribution.layout.size > 0) {
                const baseIdentity = emptyStructIdentity(programAnalysis, baseType, templateBindings);
                if (baseIdentity) zeroOffsetEmptyStructs.add(baseIdentity);
            }
            if (baseOffset === 0 || baseContribution.layout.fields.size === 0) {
                for (const identity of baseContribution.layout.zeroOffsetEmptyStructs ?? []) zeroOffsetEmptyStructs.add(identity);
            }
            if (baseContribution.layout.align > maxAlign) maxAlign = baseContribution.layout.align;
            lostDefaults.push(...(baseContribution.layout.lostDefaults ?? []));
            if (baseContribution.consts.size) {
                if (memberVals === templateBindings.values) memberVals = new Map(templateBindings.values);
                for (const [baseConstName, baseConstValue] of baseContribution.consts)
                    if (!memberVals.has(baseConstName)) memberVals.set(baseConstName, baseConstValue);
            }
        }
        const bMem =
            memberVals === templateBindings.values
                ? templateBindings
                : { types: templateBindings.types, values: memberVals, structs: templateBindings.structs };
        for (const memberDeclaration of members) {
            // Promote anonymous struct and union members at the current offset.
            if (memberDeclaration.kind === AstKind.STRUCT && !(memberDeclaration as StructDecl).name) {
                const sub = programAnalysis.layoutOfStruct(memberDeclaration as StructDecl, bMem);
                offset = programAnalysis.alignUp(offset, sub.align);
                for (const inheritedField of sub.fields.values())
                    fields.set(inheritedField.name, {
                        name: inheritedField.name,
                        offset: offset + inheritedField.offset,
                        size: inheritedField.size,
                        type: inheritedField.type,
                    });
                offset += sub.size;
                if (sub.align > maxAlign) maxAlign = sub.align;
                lostDefaults.push(...(sub.lostDefaults ?? []));
                continue;
            }
            if (memberDeclaration.kind !== AstKind.VARIABLE) continue;
            const variableDeclaration = memberDeclaration as VariableDecl;
            if (variableDeclaration.isStatic || variableDeclaration.isConstexpr) continue;
            const byteSize = programAnalysis.sizeOfType(variableDeclaration.type, bMem);
            const align = Math.min(programAnalysis.alignOfTypeB(variableDeclaration.type, bMem), 8);
            offset = programAnalysis.alignUp(offset, align);
            const memberIdentity = emptyStructIdentity(programAnalysis, variableDeclaration.type, bMem);
            if (offset === 0 && memberIdentity && zeroOffsetEmptyStructs.has(memberIdentity)) offset = programAnalysis.alignUp(1, align);
            fields.set(variableDeclaration.name, {
                name: variableDeclaration.name,
                offset,
                size: byteSize,
                type: programAnalysis.inlineNestedStruct(boundMemberType(variableDeclaration.type, bMem), bMem),
            });
            lostDefaults.push(...lostDefaultsOfMember(programAnalysis, variableDeclaration, fields.get(variableDeclaration.name)!.type, bMem));
            offset += byteSize;
            if (align > maxAlign) maxAlign = align;
        }
        const size = fields.size === 0 ? 1 : programAnalysis.alignUp(offset, maxAlign);
        const layout: StructLayout = { size, align: maxAlign, fields };
        if (lostDefaults.length) layout.lostDefaults = lostDefaults;
        if (zeroOffsetEmptyStructs.size) layout.zeroOffsetEmptyStructs = zeroOffsetEmptyStructs;
        if (baseSubobjects.length) layout.baseSubobjects = baseSubobjects;
        if (key) programAnalysis.layoutCache.set(key, layout);
        return layout;
    } finally {
        if (key) programAnalysis.inProgress.delete(key);
    }
}
