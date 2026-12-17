import { AstKind } from "../shared/enums";
import { SCALAR_SIZE, SIGNED_SCALARS } from "../shared/scalar-sizes";
import { ClassTemplate, StructLayout, EMPTY_TEMPLATE_BINDINGS, TemplateBindings } from "./types";
import type { TypeSpec, Declaration, EnumDecl, StructDecl, VariableDecl } from "../ast";
import type { ProgramAnalysis } from "./program-analysis";

export function instantiateTemplate(
    programAnalysis: ProgramAnalysis,
    name: string,
    callArguments: TypeSpec[],
    parent: TemplateBindings,
): {
    templateDeclaration: ClassTemplate;
    b: TemplateBindings;
} | null {
    const templateDeclaration = programAnalysis.templateByName(name);
    if (!templateDeclaration) return null;
    const resolvedArguments = callerScopedArguments(programAnalysis, templateDeclaration, callArguments, parent);
    const specialization = programAnalysis.matchTemplateSpecialization(name, resolvedArguments, parent);
    if (specialization) return specialization;
    const templateBindings = programAnalysis.instantiateTemplateBindings(templateDeclaration, resolvedArguments, parent);
    return {
        templateDeclaration,
        b: programAnalysis.withStaticConsts(templateDeclaration, templateBindings),
    };
}

export function matchTemplateSpecialization(
    programAnalysis: ProgramAnalysis,
    name: string,
    resolvedArguments: TypeSpec[],
    parent: TemplateBindings,
): {
    templateDeclaration: ClassTemplate;
    b: TemplateBindings;
} | null {
    const specializations = programAnalysis.specializations.get(name);
    if (!specializations) return null;
    for (const specialization of specializations) {
        if (specialization.specArgs.length !== resolvedArguments.length) continue;
        const paramByName = new Map(specialization.templateDeclaration.params.map((parameter) => [parameter.name, parameter] as const));
        const templateBindings: TemplateBindings = {
            types: new Map(),
            values: new Map(),
            structs: new Map(parent.structs),
        };
        let match = true;
        for (let specArgIndex = 0; specArgIndex < specialization.specArgs.length; specArgIndex++) {
            const specializationArg = specialization.specArgs[specArgIndex];
            const specializedParameter = specializationArg.kind === AstKind.NAME ? paramByName.get(specializationArg.name) : undefined;
            const instantiationArg = resolvedArguments[specArgIndex];
            if (specializedParameter) {
                if (specializedParameter.kind === AstKind.TYPE) {
                    // pattern variable — bind this specialization parameter to the instantiation argument
                    templateBindings.types.set(specializedParameter.name, instantiationArg);
                    continue;
                }
                templateBindings.values.set(specializedParameter.name, programAnalysis.evalConstFromType(instantiationArg, parent));
                (templateBindings.valueTypes ??= new Map()).set(specializedParameter.name, specializedParameter.type);
                continue;
            }
            if (specializationArg.kind === AstKind.NAME || specializationArg.kind === AstKind.TEMPLATE_INSTANCE) {
                // Compare what each argument resolves to rather than how it is spelled: `uint8` and `unsigned char` name one type, so either spelling matches.
                const specialized = programAnalysis.typeKey(programAnalysis.resolveType(specializationArg, parent));
                if (specialized !== programAnalysis.typeKey(instantiationArg)) {
                    match = false;
                    break;
                }
                continue;
            }
            if (programAnalysis.evalConstFromType(instantiationArg, parent) !== programAnalysis.evalConstFromType(specializationArg, parent)) {
                match = false;
                break;
            }
        }
        if (match)
            return {
                templateDeclaration: specialization.templateDeclaration,
                b: programAnalysis.withStaticConsts(specialization.templateDeclaration, templateBindings),
            };
    }
    return null;
}

export function instantiateTemplateBindings(
    programAnalysis: ProgramAnalysis,
    templateDeclaration: ClassTemplate,
    resolvedArguments: TypeSpec[],
    parent: TemplateBindings,
): TemplateBindings {
    const templateBindings: TemplateBindings = {
        types: new Map(),
        values: new Map(),
        structs: new Map(parent.structs),
    };
    for (let parameterIndex = 0; parameterIndex < templateDeclaration.params.length; parameterIndex++) {
        const templateParam = templateDeclaration.params[parameterIndex];
        const argument =
            resolvedArguments[parameterIndex] ??
            (templateParam.kind === AstKind.TYPE && templateParam.default
                ? programAnalysis.substInBindings(templateParam.default, templateBindings)
                : templateParam.kind === AstKind.NON_TYPE_DEFAULT
                  ? ({ kind: AstKind.EXPR_VALUE, expression: templateParam.default } as TypeSpec)
                  : undefined);
        if (!argument) continue;
        if (templateParam.kind === AstKind.TYPE) templateBindings.types.set(templateParam.name, argument);
        else {
            templateBindings.values.set(templateParam.name, programAnalysis.evalConstFromType(argument, parent));
            (templateBindings.valueTypes ??= new Map()).set(templateParam.name, templateParam.type);
        }
    }
    return templateBindings;
}

export function withStaticConsts(programAnalysis: ProgramAnalysis, templateDeclaration: ClassTemplate, templateBindings: TemplateBindings): TemplateBindings {
    for (const member of templateDeclaration.members) {
        if (member.kind === AstKind.ENUM && member.scopePath) bindEnumerators(programAnalysis, member, member.scopePath, templateBindings);
        if (member.kind !== AstKind.VARIABLE) continue;
        const variableDeclaration = member as VariableDecl;
        if (
            (variableDeclaration.isStatic || variableDeclaration.isConstexpr) &&
            variableDeclaration.initializer &&
            !templateBindings.values.has(variableDeclaration.name)
        ) {
            try {
                templateBindings.values.set(variableDeclaration.name, programAnalysis.evalConstBig(variableDeclaration.initializer, templateBindings));
            } catch {
                /* non-integer constexpr (e.g. a typedef selector flag) — not a dimension */
            }
        }
    }
    return templateBindings;
}

// the enumerators of one instance, whose values can name what it binds.
function bindEnumerators(programAnalysis: ProgramAnalysis, { name, isClass, members }: EnumDecl, path: string, templateBindings: TemplateBindings): void {
    let next = 0n;
    for (const member of members) {
        const value = member.value ? programAnalysis.evalConstBig(member.value, templateBindings) : next;
        for (const scope of [...(name ? [`${path}${name}::`] : []), ...(isClass ? [] : [path])]) templateBindings.values.set(`${scope}${member.name}`, value);
        next = value + 1n;
    }
}

export function layoutOfTemplate(programAnalysis: ProgramAnalysis, name: string, callArguments: TypeSpec[], parent: TemplateBindings): StructLayout {
    const inst = programAnalysis.instantiateTemplate(name, callArguments, parent);
    const resolved = callArguments.map((argument) => programAnalysis.resolveType(argument, parent));
    if (!inst) {
        return programAnalysis.fallbackTemplateLayout(name, resolved, parent);
    }
    const key = `${name}<${resolved.map((resolvedItem) => programAnalysis.typeKey(resolvedItem)).join(",")}>`;
    checkTemplateStaticAsserts(programAnalysis, inst.templateDeclaration, inst.b, key);
    return programAnalysis.layoutOfMembers(inst.templateDeclaration.members, inst.b, key, false, inst.templateDeclaration.bases);
}

// C++ evaluates a template's static_asserts at instantiation, so a qpi.h rule holds wherever the container is declared — Qinit only checked its IDL rebuilds.
function checkTemplateStaticAsserts(programAnalysis: ProgramAnalysis, declaration: ClassTemplate, bindings: TemplateBindings, key: string): void {
    if (programAnalysis.checkedTemplateAsserts.has(key)) {
        return;
    }
    programAnalysis.checkedTemplateAsserts.add(key);

    for (const member of declaration.members) {
        if (member.kind !== AstKind.STATIC_ASSERT_DECL) {
            continue;
        }

        let value: bigint;
        try {
            value = programAnalysis.evalConstBig(member.condition, bindings);
        } catch {
            // Not a constant under these bindings (sizeof and friends). C++ still folds it; we do not guess, so an unevaluable assertion stays silent.
            continue;
        }

        if (value === 0n) {
            const detail = member.message?.kind === AstKind.STRING_LITERAL ? `: ${member.message.value}` : "";
            programAnalysis.error(`static assertion failed for ${key}${detail}`, member.span);
        }
    }
}

/** The bindings a member list's field types resolve under. With an `owner`, visible struct names come from its own
 *  scope chain rather than the caller's; without one, the caller's map is extended instead. */
export function withLocalStructs(
    programAnalysis: ProgramAnalysis,
    members: Declaration[],
    templateBindings: TemplateBindings,
    owner?: StructDecl,
): TemplateBindings {
    return withMemberConstants(programAnalysis, localStructBindings(programAnalysis, members, templateBindings, owner), members);
}

/** a member list's own integer `static constexpr` members bind for the members around them, over anything inherited (class scope
 *  before namespace scope), so `SlowAnySizeArray<uint8, k>` reads the struct's `k`, not QPI's `Ch::k` through `using namespace QPI`. */
function withMemberConstants(programAnalysis: ProgramAnalysis, templateBindings: TemplateBindings, members: Declaration[]): TemplateBindings {
    let values = templateBindings.values;
    for (const member of members) {
        if (member.kind !== AstKind.VARIABLE) continue;
        const variableDeclaration = member as VariableDecl;
        if (!(variableDeclaration.isStatic || variableDeclaration.isConstexpr) || !variableDeclaration.initializer) continue;
        try {
            const value = programAnalysis.evalConstBig(variableDeclaration.initializer, { ...templateBindings, values });
            if (values === templateBindings.values) values = new Map(templateBindings.values);
            values.set(variableDeclaration.name, value);
        } catch {
            /* not an integer constant (a bool selector, an id) — not a dimension */
        }
    }
    return values === templateBindings.values ? templateBindings : { ...templateBindings, values };
}

function localStructBindings(
    programAnalysis: ProgramAnalysis,
    members: Declaration[],
    templateBindings: TemplateBindings,
    owner?: StructDecl,
): TemplateBindings {
    // Only when the owner's nesting was recorded. A struct nested in a class template is registered by
    // the template machinery, so its chain reads as file scope; those keep the inherited map.
    if (owner && programAnalysis.structScopeKnown.has(owner)) {
        // `structs` holds the declaration's own nested types only: inlineNestedStruct turns everything in
        // it anonymous, and operator lookup resolves by name.
        const ownStructs = new Map<string, StructDecl>();
        for (const member of owner.members) {
            if (member.kind === AstKind.STRUCT && (member as StructDecl).name && (member as StructDecl).hasBody !== false) {
                ownStructs.set((member as StructDecl).name, member as StructDecl);
            }
        }
        // such a struct is no template, so the caller's values are not its own: it sees the constants of the structs around it,
        // outermost first, and its own are laid over them. The contract's resolve program-wide and are left to that.
        const enclosing: StructDecl[] = [];
        for (let parent = programAnalysis.structParent.get(owner); parent && enclosing.length < 64; parent = programAnalysis.structParent.get(parent)) {
            if (parent !== programAnalysis.contractStruct) enclosing.unshift(parent);
        }
        let scoped: TemplateBindings = {
            types: templateBindings.types,
            values: new Map(),
            structs: ownStructs,
            scopeIsKnown: true,
            scopeStructs: programAnalysis.structsVisibleIn(owner),
        };
        for (const parent of enclosing) scoped = withMemberConstants(programAnalysis, scoped, parent.members);
        return scoped;
    }

    let structs = templateBindings.structs;
    for (const member of members) {
        if (member.kind === AstKind.STRUCT && (member as StructDecl).name && (member as StructDecl).hasBody !== false) {
            if (structs === templateBindings.structs) structs = new Map(templateBindings.structs);
            structs.set((member as StructDecl).name, member as StructDecl);
        }
    }
    return structs === templateBindings.structs
        ? templateBindings
        : { types: templateBindings.types, values: templateBindings.values, structs, scopeIsKnown: templateBindings.scopeIsKnown };
}

export function inlineNestedStruct(programAnalysis: ProgramAnalysis, type: TypeSpec, templateBindings: TemplateBindings): TypeSpec {
    const bare = type.kind === AstKind.CONST ? type.valueType : type;
    if (bare.kind === AstKind.NAME) {
        const structDeclaration = templateBindings.structs.get(bare.name);
        if (structDeclaration) return { kind: AstKind.INLINE_STRUCT, struct: structDeclaration };
        // Resolve dependent nested types under the active template bindings.
        const qn = programAnalysis.qualifiedNestedType(bare.name, templateBindings);
        if (qn) return qn;
    }
    return type;
}

export function fallbackTemplateLayout(
    programAnalysis: ProgramAnalysis,
    name: string,
    callArguments: TypeSpec[],
    _templateBindings: TemplateBindings,
): StructLayout {
    const rendered = callArguments.map((argument) => programAnalysis.typeKey(argument)).join(", ");
    throw new Error(`template '${name}<${rendered}>' was not captured from core source; refusing an approximate layout`);
}

// c++ binds an argument in the caller's scope; a bare name the callee also nests as a struct would
// resolve to the callee's own struct once its body compiles, so pin it to the caller's declaration now
function callerScopedArguments(
    programAnalysis: ProgramAnalysis,
    templateDeclaration: ClassTemplate,
    callArguments: TypeSpec[],
    templateBindings: TemplateBindings,
): TypeSpec[] {
    const nestedNames = new Set(
        templateDeclaration.members
            .filter((member) => member.kind === AstKind.STRUCT && (member as StructDecl).name)
            .map((member) => (member as StructDecl).name),
    );
    return callArguments.map((argument): TypeSpec => {
        const type = programAnalysis.resolveType(argument, templateBindings);
        if (type.kind !== AstKind.NAME || !nestedNames.has(type.name)) return type;
        const declaration = programAnalysis.structByName(type.name, templateBindings);
        return declaration ? { kind: AstKind.INLINE_STRUCT, struct: declaration } : type;
    });
}

export function bindContainer(
    programAnalysis: ProgramAnalysis,
    name: string,
    callArguments: TypeSpec[],
    templateBindings: TemplateBindings = EMPTY_TEMPLATE_BINDINGS,
): TemplateBindings {
    const templateDeclaration = programAnalysis.templateByName(name);
    const out: TemplateBindings = { types: new Map(), values: new Map(), structs: new Map() };
    if (!templateDeclaration) return out;
    const resolved = callerScopedArguments(programAnalysis, templateDeclaration, callArguments, templateBindings);
    const instanceArguments: TypeSpec[] = [];
    for (let parameterIndex = 0; parameterIndex < templateDeclaration.params.length; parameterIndex++) {
        const parameter = templateDeclaration.params[parameterIndex];
        const parameterArgument =
            resolved[parameterIndex] ??
            (parameter.kind === AstKind.TYPE && parameter.default
                ? programAnalysis.substInBindings(parameter.default, out)
                : parameter.kind === AstKind.NON_TYPE_DEFAULT
                  ? ({ kind: AstKind.EXPR_VALUE, expression: parameter.default } as TypeSpec)
                  : undefined);
        if (!parameterArgument) continue;
        instanceArguments.push(parameterArgument);
        if (parameter.kind === AstKind.TYPE) out.types.set(parameter.name, parameterArgument);
        else {
            out.values.set(parameter.name, programAnalysis.evalConstFromType(parameterArgument, templateBindings));
            (out.valueTypes ??= new Map()).set(parameter.name, parameter.type);
        }
    }
    // Inside its own body a class template's bare name is the instantiation being compiled, so bind it: `const Key&` in Key<T> means `const Key<T>&`.
    if (!out.types.has(name)) out.types.set(name, { kind: AstKind.TEMPLATE_INSTANCE, name, callArguments: instanceArguments });
    for (const member of templateDeclaration.members) {
        if (member.kind === AstKind.STRUCT && (member as StructDecl).name && (member as StructDecl).hasBody !== false)
            out.structs.set((member as StructDecl).name, member as StructDecl);
        else if (member.kind === AstKind.TYPEDEF_DECL && !out.types.has((member as any).name)) out.types.set((member as any).name, (member as any).type);
        else if (member.kind === AstKind.ENUM && member.scopePath) bindEnumerators(programAnalysis, member, member.scopePath, out);
    }
    // Evaluate static constexpr members needed by dependent array sizes.
    for (const templateMember of templateDeclaration.members) {
        if (templateMember.kind !== AstKind.VARIABLE) continue;
        const variableDeclaration = templateMember as VariableDecl;
        if ((variableDeclaration.isStatic || variableDeclaration.isConstexpr) && variableDeclaration.initializer && !out.values.has(variableDeclaration.name)) {
            try {
                out.values.set(variableDeclaration.name, programAnalysis.evalConstBig(variableDeclaration.initializer, out));
            } catch {
                /* a const that can't be evaluated under these bindings is simply omitted */
            }
        }
    }
    return out;
}

export function staticConstsOf(programAnalysis: ProgramAnalysis, name: string, templateBindings: TemplateBindings): Map<string, bigint> {
    const out = new Map<string, bigint>();
    const templateDeclaration = programAnalysis.templateByName(name);
    if (!templateDeclaration) return out;
    for (const member of templateDeclaration.members) {
        if (member.kind === AstKind.VARIABLE) {
            const variableDeclaration = member as VariableDecl;
            if ((variableDeclaration.isStatic || variableDeclaration.isConstexpr) && variableDeclaration.initializer)
                out.set(variableDeclaration.name, programAnalysis.evalConstBig(variableDeclaration.initializer, templateBindings));
        }
    }
    return out;
}

/** The struct a type names, whether it is carried inline or looked up by its name. */
function declaredStruct(programAnalysis: ProgramAnalysis, type: TypeSpec, templateBindings: TemplateBindings): StructDecl | undefined {
    if (type.kind === AstKind.INLINE_STRUCT) return type.struct;

    return type.kind === AstKind.NAME ? programAnalysis.structByName(type.name, templateBindings) : undefined;
}

/** The two types' bound template parameters, pairwise, when both are instances of one class template. */
function boundPairs(programAnalysis: ProgramAnalysis, left: TypeSpec, right: TypeSpec, templateBindings: TemplateBindings): Array<{ types?: [TypeSpec | undefined, TypeSpec | undefined]; values?: [bigint | number | undefined, bigint | number | undefined] }> | null {
    if (left.kind !== AstKind.TEMPLATE_INSTANCE || right.kind !== AstKind.TEMPLATE_INSTANCE) return null;

    const declaration = programAnalysis.templateByName(left.name);

    if (!declaration || declaration !== programAnalysis.templateByName(right.name)) return null;

    const leftBound = programAnalysis.bindContainer(left.name, left.callArguments, templateBindings);
    const rightBound = programAnalysis.bindContainer(right.name, right.callArguments, templateBindings);

    return declaration.params.map((parameter) => (parameter.kind === AstKind.TYPE ? { types: [leftBound.types.get(parameter.name), rightBound.types.get(parameter.name)] } : { values: [leftBound.values.get(parameter.name), rightBound.values.get(parameter.name)] }));
}

/** Whether two types are one type, however each is spelled: through an alias, a namespace, a constant for a number, or a defaulted template argument. */
export function sameType(programAnalysis: ProgramAnalysis, one: TypeSpec, other: TypeSpec, templateBindings: TemplateBindings = EMPTY_TEMPLATE_BINDINGS): boolean {
    const left = programAnalysis.resolveType(programAnalysis.derefType(one), templateBindings);
    const right = programAnalysis.resolveType(programAnalysis.derefType(other), templateBindings);

    if (programAnalysis.typeKey(left) === programAnalysis.typeKey(right)) return true;

    const declared = declaredStruct(programAnalysis, left, templateBindings);

    // ponytail: a bare name finds one of the nested structs that share it (`Order` in four outputs), so two structs of one name count as one; compare declarations once a name carries its scope.
    if (declared) return declared.name === declaredStruct(programAnalysis, right, templateBindings)?.name;

    const pairs = boundPairs(programAnalysis, left, right, templateBindings);

    return !!pairs && pairs.every(({ types, values }) => (types ? !!types[0] && !!types[1] && sameType(programAnalysis, types[0], types[1], templateBindings) : values![0] !== undefined && values![0] === values![1]));
}

/** Whether two types are certainly two: two struct declarations, two class templates, one template bound differently, or scalars of another width or sign. Where that cannot be told they are not called different, so nothing valid is refused. */
export function differentTypes(programAnalysis: ProgramAnalysis, one: TypeSpec, other: TypeSpec, templateBindings: TemplateBindings = EMPTY_TEMPLATE_BINDINGS): boolean {
    const left = programAnalysis.resolveType(programAnalysis.derefType(one), templateBindings);
    const right = programAnalysis.resolveType(programAnalysis.derefType(other), templateBindings);

    if (programAnalysis.typeKey(left) === programAnalysis.typeKey(right)) return false;

    const leftStruct = declaredStruct(programAnalysis, left, templateBindings);
    const rightStruct = declaredStruct(programAnalysis, right, templateBindings);
    const leftTemplate = left.kind === AstKind.TEMPLATE_INSTANCE ? programAnalysis.templateByName(left.name) : undefined;
    const rightTemplate = right.kind === AstKind.TEMPLATE_INSTANCE ? programAnalysis.templateByName(right.name) : undefined;

    if (leftStruct && rightStruct) return leftStruct.name !== rightStruct.name;
    if ((leftStruct && rightTemplate) || (leftTemplate && rightStruct)) return true;
    if (leftTemplate && rightTemplate && leftTemplate !== rightTemplate) return true;

    const pairs = boundPairs(programAnalysis, left, right, templateBindings);

    if (pairs) return pairs.some(({ types, values }) => (types ? !!types[0] && !!types[1] && differentTypes(programAnalysis, types[0], types[1], templateBindings) : values![0] !== undefined && values![1] !== undefined && values![0] !== values![1]));

    const leftScalar = programAnalysis.scalarStorageType(left);
    const rightScalar = programAnalysis.scalarStorageType(right);

    return leftScalar.kind === AstKind.NAME && rightScalar.kind === AstKind.NAME && SCALAR_SIZE[leftScalar.name] !== undefined && SCALAR_SIZE[rightScalar.name] !== undefined && (SCALAR_SIZE[leftScalar.name] !== SCALAR_SIZE[rightScalar.name] || SIGNED_SCALARS.has(leftScalar.name) !== SIGNED_SCALARS.has(rightScalar.name));
}

/** Whether a value of one class binds to a parameter of another with no constructor involved: it is that class, or derives from it. */
export function bindsAsClass(programAnalysis: ProgramAnalysis, from: TypeSpec, to: TypeSpec, templateBindings: TemplateBindings = EMPTY_TEMPLATE_BINDINGS): boolean {
    if (!differentTypes(programAnalysis, from, to, templateBindings)) return true;

    // a base is asked as the type it is in this class: `Holder<uint8>` is no base of a struct that derives from `Holder<uint64>`.
    const resolved = programAnalysis.resolveType(programAnalysis.derefType(from), templateBindings);
    const callArguments = resolved.kind === AstKind.TEMPLATE_INSTANCE ? resolved.callArguments : [];
    const declaration = resolved.kind === AstKind.TEMPLATE_INSTANCE ? programAnalysis.instantiateTemplate(resolved.name, callArguments, EMPTY_TEMPLATE_BINDINGS)?.templateDeclaration : declaredStruct(programAnalysis, resolved, templateBindings);
    const own = resolved.kind === AstKind.TEMPLATE_INSTANCE ? programAnalysis.bindContainer(resolved.name, callArguments, templateBindings) : templateBindings;

    return (declaration?.bases ?? []).some((base) => bindsAsClass(programAnalysis, programAnalysis.resolveType(programAnalysis.substInBindings(base, own), own), to, templateBindings));
}
