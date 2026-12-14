import { AstKind, Binding, UnsupportedFeature } from "../../../shared/enums";
import { SCALAR_SIZE } from "../../../shared/scalar-sizes";
import { INTRINSIC_CLASSES, symbolBaseName } from "../abi/tables";
import { isSignedScalarType } from "../memory/memory-operations";
import type { Expression, FunctionTemplateDecl, TypeSpec } from "../../../ast";
import type { ProgramAnalysis } from "../../../semantics/program-analysis";
import type { ResolvedSourceMethod, TemplateBindings } from "../../../semantics/types";
import { raiseUnsupported } from "../../../semantics/unsupported";

// Standard conversion sequences, best first, and the user-defined one that ranks below all of them.
export const CONVERSION_RANK = {
    exact: 0,
    promotion: 1,
    // an enum to the int its own integer promotes to: a promotion, and a worse one than to that integer itself.
    promotionPast: 2,
    conversion: 3,
    userDefined: 4,
    none: 5,
} as const;

function scalarWidth(programAnalysis: ProgramAnalysis, type: TypeSpec): number | null {
    const storage = programAnalysis.scalarStorageType(programAnalysis.derefType(type));

    if (storage.kind !== AstKind.NAME) {
        return null;
    }

    const base = storage.name.includes("::") ? storage.name.slice(storage.name.lastIndexOf("::") + 2) : storage.name;

    return SCALAR_SIZE[storage.name] ?? SCALAR_SIZE[base] ?? null;
}

function isNamed(programAnalysis: ProgramAnalysis, type: TypeSpec, name: string): boolean {
    const storage = programAnalysis.scalarStorageType(programAnalysis.derefType(type));

    return storage.kind === AstKind.NAME && storage.name === name;
}

// the name a type resolves to, without its namespace; empty for a type that is no name.
function named(programAnalysis: ProgramAnalysis, type: TypeSpec, templateBindings: TemplateBindings): string {
    const resolved = programAnalysis.resolveType(programAnalysis.derefType(type), templateBindings);

    return resolved.kind === AstKind.NAME ? symbolBaseName(resolved.name) : "";
}

const BOOL: TypeSpec = { kind: AstKind.NAME, name: "bool" };

// ponytail: two enums of one name in two scopes count as one enum, as two structs of one name do; compare declarations once a name carries its scope.
const unscoped = (name: string): string => name.slice(name.lastIndexOf(":") + 1);

/** How well an argument type binds to a parameter type, by the ranking C++ uses, or null when C++ has no implicit conversion between the two. Expressed in width and signedness, so it holds for any scalar spelling; bool and an enum are types of their own. */
export function conversionRank(programAnalysis: ProgramAnalysis, from: TypeSpec, to: TypeSpec): number | null {
    const target = programAnalysis.derefType(to);
    const fromEnum = programAnalysis.enumOf(from);
    const toEnum = programAnalysis.enumOf(target);

    // only the enum itself reaches an enum parameter, and a value of an `enum class` reaches nothing else.
    if (toEnum) return fromEnum && unscoped(fromEnum.name) === unscoped(toEnum.name) ? CONVERSION_RANK.exact : null;
    if (fromEnum?.scoped) return null;

    const fromWidth = scalarWidth(programAnalysis, from);
    const toWidth = scalarWidth(programAnalysis, target);

    if (fromWidth === null || toWidth === null) {
        return CONVERSION_RANK.none;
    }

    // `bit` is a class around a bool: a value becomes one through its constructor, and it becomes anything else through `operator bool`, where the conversion after that tells two such paths apart.
    const fromBit = isNamed(programAnalysis, from, "bit");

    if (isNamed(programAnalysis, target, "bit")) return fromBit ? CONVERSION_RANK.exact : CONVERSION_RANK.userDefined;
    if (fromBit) return CONVERSION_RANK.userDefined + (conversionRank(programAnalysis, BOOL, target) ?? CONVERSION_RANK.conversion) / 8;

    const fromSigned = isSignedScalarType(from, programAnalysis);
    const toSigned = isSignedScalarType(target, programAnalysis);
    const fromBool = isNamed(programAnalysis, from, "bool");

    // bool is its own type: only a bool is one exactly, and anything else becomes one by a conversion.
    if (isNamed(programAnalysis, target, "bool")) return fromBool ? CONVERSION_RANK.exact : CONVERSION_RANK.conversion;

    // an integer of the parameter's width and sign is that integer; an enum is not, it promotes to the integer under it.
    if (fromWidth === toWidth && fromSigned === toSigned && !fromBool) return fromEnum ? CONVERSION_RANK.promotion : CONVERSION_RANK.exact;

    // Integral promotion: anything narrower than int arrives as int.
    if (fromWidth < 4 && toWidth === 4 && toSigned) {
        return fromEnum ? CONVERSION_RANK.promotionPast : CONVERSION_RANK.promotion;
    }

    return CONVERSION_RANK.conversion;
}

// what the ranking needs of a candidate: each parameter's type, whether a call may leave it out, and the template it is made from when it is one.
export interface OverloadCandidate {
    // `declared` is the type as written, where `type` has lost its reference.
    params: { type: TypeSpec; declared?: TypeSpec; defaultValue?: Expression }[];
    template?: FunctionTemplateDecl;
    // a method called on an object: whether it is const. Unset for a static method or a function, which take no object.
    constMethod?: boolean;
}

// how one overload takes a call: the conversion rank of each argument, whether every argument binds exactly, and whether every argument's type could be named.
export interface OverloadFit {
    ranks: number[];
    // per argument, the reference that binds it: 0 one that can write, 1 one to const, null a parameter by value.
    binds: (number | null)[];
    exact: boolean;
    typed: boolean;
}

// what each constructor of a class takes when it is given one argument.
function constructorOperands(programAnalysis: ProgramAnalysis, classType: TypeSpec, templateBindings: TemplateBindings): TypeSpec[] {
    const resolved = programAnalysis.resolveType(programAnalysis.derefType(classType), templateBindings);

    if (resolved.kind !== AstKind.NAME && resolved.kind !== AstKind.TEMPLATE_INSTANCE) return [];

    let offered: ResolvedSourceMethod[] = [];
    const only = programAnalysis.resolveSourceMethodDefinition(resolved.name, resolved.kind === AstKind.TEMPLATE_INSTANCE ? resolved.callArguments : [], resolved.name, 1, (viable) => (offered = viable)[0]);

    return (offered.length ? offered : only ? [only] : []).flatMap((constructor) => {
        const parameters = constructor.definition.functionParameters ?? [];

        if (!parameters.length || parameters.slice(1).some((parameter) => parameter.defaultValue === undefined)) return [];

        return [programAnalysis.substInBindings(programAnalysis.derefType(parameters[0].type), constructor.ownerBindings)];
    });
}

/** Whether one constructor of a class takes a value of this type as its only argument. */
export function constructorTakes(programAnalysis: ProgramAnalysis, classType: TypeSpec, from: TypeSpec, templateBindings: TemplateBindings): boolean {
    return constructorOperands(programAnalysis, classType, templateBindings).some((taken) => {
        if (programAnalysis.isAggregateType(from)) return programAnalysis.bindsAsClass(from, taken, templateBindings);

        return !programAnalysis.isAggregateType(taken) && (conversionRank(programAnalysis, from, taken) ?? CONVERSION_RANK.none) < CONVERSION_RANK.userDefined;
    });
}

/** Whether a class writes a copy constructor that has to run when one of its objects is copied. `id` and `m256i` write theirs and are copied as bytes all the same. */
export function writesCopyConstructor(programAnalysis: ProgramAnalysis, classType: TypeSpec, templateBindings: TemplateBindings): boolean {
    const resolved = programAnalysis.resolveType(programAnalysis.derefType(classType), templateBindings);

    if ((resolved.kind !== AstKind.NAME && resolved.kind !== AstKind.TEMPLATE_INSTANCE) || INTRINSIC_CLASSES.has(symbolBaseName(resolved.name))) return false;

    return constructorOperands(programAnalysis, classType, templateBindings).some((taken) => programAnalysis.isAggregateType(taken) && !programAnalysis.differentTypes(taken, classType, templateBindings));
}

/** The name of the conversion function a class declares for the wanted type (`operator Asset() const`), or null: the other way a class reaches a parameter of another class. */
export function conversionFunction(programAnalysis: ProgramAnalysis, from: TypeSpec, to: TypeSpec, templateBindings: TemplateBindings): string | null {
    const source = programAnalysis.resolveType(programAnalysis.derefType(from), templateBindings);
    const target = programAnalysis.resolveType(programAnalysis.derefType(to), templateBindings);

    if ((source.kind !== AstKind.NAME && source.kind !== AstKind.TEMPLATE_INSTANCE) || target.kind !== AstKind.NAME) return null;

    // the parser names it after the target without its namespace.
    const name = `operator ${target.name.slice(target.name.lastIndexOf(":") + 1)}`;

    return programAnalysis.resolveSourceMethodDefinition(source.name, source.kind === AstKind.TEMPLATE_INSTANCE ? source.callArguments : [], name, 0) ? name : null;
}

/** What a call makes of a function template's own parameters: the types written at the call, then what each parameter takes from the type given for it. The first type found for a parameter stays. */
export function templateBindingsFor(programAnalysis: ProgramAnalysis, definition: FunctionTemplateDecl, given: (index: number) => TypeSpec | null, explicit: TypeSpec[], outer: TemplateBindings): TemplateBindings {
    const types = new Map<string, TypeSpec>();
    const values = new Map<string, bigint>();
    const typeParameters = new Set(definition.params.filter((parameter) => parameter.kind === AstKind.TYPE).map((parameter) => parameter.name));
    const valueParameters = new Set(definition.params.filter((parameter) => parameter.kind !== AstKind.TYPE).map((parameter) => parameter.name));

    definition.params.forEach((parameter, index) => {
        const argument = explicit[index];

        if (!argument) return;
        if (parameter.kind === AstKind.TYPE) types.set(parameter.name, programAnalysis.substInBindings(argument, outer));
        else values.set(parameter.name, programAnalysis.valueOfTypeArg(argument, outer));
    });

    // a parameter written with a class of the template's own names binds them from the class given, to any depth; a class of another name is refused where the argument is checked. The type is asked for only where a name waits for it.
    const bind = (pattern: TypeSpec, taken: () => TypeSpec | null): void => {
        if (pattern.kind === AstKind.TEMPLATE_INSTANCE) {
            const type = taken();

            if (type?.kind === AstKind.TEMPLATE_INSTANCE) pattern.callArguments.forEach((argument, index) => bind(argument, () => type.callArguments[index] ?? null));
        } else if (pattern.kind === AstKind.NAME && typeParameters.has(pattern.name) && !types.has(pattern.name)) {
            const type = taken();

            if (type) types.set(pattern.name, type);
        } else if (pattern.kind === AstKind.NAME && valueParameters.has(pattern.name) && !values.has(pattern.name)) {
            const type = taken();

            if (type) values.set(pattern.name, programAnalysis.valueOfTypeArg(type));
        }
    };

    (definition.functionParameters ?? []).forEach((parameter, index) => bind(programAnalysis.derefType(parameter.type), () => given(index)));

    const valueTypes = new Map(definition.params.flatMap((parameter) => (parameter.kind === AstKind.TYPE ? [] : [[parameter.name, parameter.type] as const])));

    return { types, values, structs: new Map(), valueTypes };
}

/** A template's own bindings laid over those of the class around it: a name of its own hides one from outside. */
export function withOwnBindings(outer: TemplateBindings, own: TemplateBindings): TemplateBindings {
    return { ...outer, types: new Map([...outer.types, ...own.types]), values: new Map([...outer.values, ...own.values]), valueTypes: new Map([...(outer.valueTypes ?? []), ...(own.valueTypes ?? [])]) };
}

/** Whether a call can be this template with its parameters bound so: each has a type, and no parameter written with one the call left to its arguments is given another type. An argument with no type to name proves nothing. `spelled` counts the template arguments written at the call. */
export function templateTakes(programAnalysis: ProgramAnalysis, definition: FunctionTemplateDecl, bind: TemplateBindings, argumentTypes: (TypeSpec | null)[], spelled: number, outer: TemplateBindings): boolean {
    const own = (type: TypeSpec): boolean => (type.kind === AstKind.TEMPLATE_INSTANCE ? type.callArguments.some(own) : type.kind === AstKind.NAME && definition.params.findIndex((parameter) => parameter.name === type.name) >= spelled);

    if (argumentTypes.every((type) => type !== null) && !definition.params.every((parameter) => (parameter.kind === AstKind.TYPE ? bind.types.has(parameter.name) : bind.values.has(parameter.name)))) return false;

    return (definition.functionParameters ?? []).every((parameter, index) => {
        const given = argumentTypes[index];
        const pattern = programAnalysis.derefType(parameter.type);

        return !given || !own(pattern) || !programAnalysis.differentTypes(programAnalysis.substInBindings(pattern, bind), given, outer);
    });
}

// whether a parameter of one template takes the type another template writes there, with its own names bound alike throughout.
function covers(programAnalysis: ProgramAnalysis, pattern: TypeSpec, written: TypeSpec, own: Set<string>, bound: Map<string, string>): boolean {
    if (pattern.kind === AstKind.NAME && own.has(pattern.name)) {
        const key = programAnalysis.typeKey(written);

        if (!bound.has(pattern.name)) bound.set(pattern.name, key);

        return bound.get(pattern.name) === key;
    }

    if (pattern.kind === AstKind.TEMPLATE_INSTANCE) {
        return written.kind === AstKind.TEMPLATE_INSTANCE && written.name === pattern.name && written.callArguments.length === pattern.callArguments.length && pattern.callArguments.every((argument, index) => covers(programAnalysis, argument, written.callArguments[index], own, bound));
    }

    return programAnalysis.typeKey(pattern) === programAnalysis.typeKey(written);
}

// of two templates that take a call alike, C++ takes the more specialized: the one whose parameters the other can be made for, and not the other way round.
function moreSpecialized(programAnalysis: ProgramAnalysis, one: FunctionTemplateDecl, other: FunctionTemplateDecl, count: number): boolean {
    const written = (definition: FunctionTemplateDecl) => (definition.functionParameters ?? []).slice(0, count).map((parameter) => programAnalysis.derefType(parameter.type));
    const madeFor = (general: FunctionTemplateDecl, special: FunctionTemplateDecl) => {
        const own = new Set(general.params.map((parameter) => parameter.name));
        const bound = new Map<string, string>();
        const types = written(special);

        return written(general).every((pattern, index) => covers(programAnalysis, pattern, types[index], own, bound));
    };

    return madeFor(other, one) && !madeFor(one, other);
}

/** Whether two of the overloads take the same parameter types, so that what parts them is not ranked here. */
export function alikeOverloads(programAnalysis: ProgramAnalysis, candidates: OverloadCandidate[], templateBindings: TemplateBindings): boolean {
    return candidates.some((one, index) => candidates.slice(index + 1).some((other) => one.params.length === other.params.length && one.params.every((parameter, at) => programAnalysis.sameType(parameter.type, other.params[at].type, templateBindings))));
}

/** How a candidate takes arguments of these types, or null when it cannot take the call. An argument with no type to name is null. */
export function overloadFit(programAnalysis: ProgramAnalysis, candidate: OverloadCandidate, argumentTypes: (TypeSpec | null)[], templateBindings: TemplateBindings, bindings: Binding[]): OverloadFit | null {
    // an overload with P parameters of which D carry defaults takes P-D through P arguments, as C++ defines it.
    const firstDefault = candidate.params.findIndex((parameter) => parameter.defaultValue !== undefined);
    const required = firstDefault < 0 ? candidate.params.length : firstDefault;

    if (argumentTypes.length < required || argumentTypes.length > candidate.params.length) {
        return null;
    }

    const fit: OverloadFit = { ranks: [], binds: [], exact: true, typed: true };

    for (const [index, argumentType] of argumentTypes.entries()) {
        const parameterType = candidate.params[index].type;
        const written = candidate.params[index].declared ?? parameterType;
        const reference = written.kind !== AstKind.REFERENCE ? null : written.referentType.kind === AstKind.CONST ? 1 : 0;

        // a reference that can write takes an object that can be written, and nothing else.
        if (reference === 0 && bindings[index] !== Binding.OBJECT) return null;

        fit.binds.push(reference);

        if (argumentType === null) {
            // an argument with no type to name tells no overload from another.
            fit.exact = fit.typed = false;
            fit.ranks.push(CONVERSION_RANK.none);
            continue;
        }

        const toClass = programAnalysis.isAggregateType(programAnalysis.derefType(parameterType));
        let rank: number;

        if (programAnalysis.isAggregateType(argumentType)) {
            // a class binds best to a parameter of its own class, then to one of a base, then to a class it converts to by a constructor there or a conversion function here; it reaches nothing else.
            // `__m256i` and the class around it are one 32-byte value here, where no x86 intrinsic is lowered: a function written for the first takes an `m256i` or an `id` as its own.
            if (!toClass) return null;

            if (programAnalysis.sameType(argumentType, parameterType, templateBindings) || (named(programAnalysis, parameterType, templateBindings) === "__m256i" && INTRINSIC_CLASSES.has(named(programAnalysis, argumentType, templateBindings)))) rank = CONVERSION_RANK.exact;
            else if (programAnalysis.bindsAsClass(argumentType, parameterType, templateBindings)) rank = CONVERSION_RANK.conversion;
            else if (constructorTakes(programAnalysis, parameterType, argumentType, templateBindings) || conversionFunction(programAnalysis, argumentType, parameterType, templateBindings)) rank = CONVERSION_RANK.userDefined;
            else return null;
        } else if (toClass) {
            // a number reaches a class through a constructor that takes one, which ranks below every standard conversion; a class with none cannot take it.
            if (!constructorTakes(programAnalysis, parameterType, argumentType, templateBindings)) return null;

            rank = CONVERSION_RANK.userDefined;
        } else {
            const ranked = conversionRank(programAnalysis, argumentType, parameterType);

            if (ranked === null) return null;

            rank = ranked;
        }

        if (rank === CONVERSION_RANK.none) fit.typed = false;
        if (rank !== CONVERSION_RANK.exact) fit.exact = false;
        fit.ranks.push(rank);
    }

    return fit;
}

/** The candidate that best takes a call, by the rule C++ uses; `tied` when no one candidate is best, null when none can take it. */
export function rankOverloads<Candidate extends OverloadCandidate>(programAnalysis: ProgramAnalysis, candidates: Candidate[], argumentTypes: (TypeSpec | null)[], templateBindings: TemplateBindings, bindings: Binding[], constObject?: boolean): (OverloadFit & { candidate: Candidate; tied: boolean }) | null {
    const taking = candidates.flatMap((candidate) => {
        const fit = overloadFit(programAnalysis, candidate, argumentTypes, templateBindings, bindings);

        if (!fit) return [];

        // the object is one more argument: a method binds it by a reference that can write, a const method by one to const.
        fit.ranks.push(CONVERSION_RANK.exact);
        fit.binds.push(candidate.constMethod === undefined ? null : candidate.constMethod ? 1 : 0);

        return [{ candidate, ...fit }];
    });
    // a const object is taken by a const method alone; where no candidate is one, the call is refused by name once a body is chosen.
    const callable = taking.filter(({ candidate }) => !constObject || candidate.constMethod !== false);
    const fits = callable.length ? callable : taking;

    if (!fits.length) {
        return null;
    }

    // C++ takes the overload that binds no argument worse than another does and at least one better, or as well when the other is a template and it is not, or the more specialized of two templates; a call with no such overload is ambiguous.
    type Fit = (typeof fits)[number];
    // of two references that bind an argument equally well, the one that can write is the better.
    const order = (left: Fit, right: Fit, index: number) => {
        const [mine, theirs] = [left.binds[index], right.binds[index]];

        return left.ranks[index] - right.ranks[index] || (mine === null || theirs === null ? 0 : mine - theirs);
    };
    const beats = (left: Fit, right: Fit) => left.ranks.every((_, index) => order(left, right, index) <= 0) && (left.ranks.some((_, index) => order(left, right, index) < 0) || (right.candidate.template !== undefined && (left.candidate.template === undefined || moreSpecialized(programAnalysis, left.candidate.template, right.candidate.template, argumentTypes.length))));
    const best = fits.find((candidate) => fits.every((other) => other === candidate || beats(candidate, other)));
    // an argument with no type to name cannot tell a template from the overloads that take the call beside it.
    const blind = fits.length > 1 && argumentTypes.includes(null) && fits.some(({ candidate }) => candidate.template !== undefined);

    return { ...(best ?? fits[0]), tied: !best || blind };
}

/** The body an overloaded method call means, by the rule C++ uses over every argument. A method template is offered with what the call makes of its own parameters, and left out when the call cannot be it. */
export function chooseMethod(programAnalysis: ProgramAnalysis, name: string, candidates: ResolvedSourceMethod[], argumentTypes: Array<TypeSpec | null>, explicitTemplateArgs: TypeSpec[], bindings: Binding[], constObject?: boolean): ResolvedSourceMethod {
    // template arguments spelled out at the call name a template; a method that is not one cannot take them.
    const offered = candidates.filter((method) => !explicitTemplateArgs.length || method.requiresMethodTemplateInference).flatMap((method) => {
        const definition = method.definition;
        let bind = method.ownerBindings;

        if (method.requiresMethodTemplateInference) {
            const own = templateBindingsFor(programAnalysis, definition, (index) => argumentTypes[index] ?? null, explicitTemplateArgs, method.ownerBindings);

            if (explicitTemplateArgs.length > definition.params.length || !templateTakes(programAnalysis, definition, own, argumentTypes, explicitTemplateArgs.length, method.ownerBindings)) return [];

            bind = withOwnBindings(bind, own);
        }

        return [
            {
                method,
                template: method.requiresMethodTemplateInference ? definition : undefined,
                constMethod: definition.isStatic ? undefined : !!definition.isConst,
                params: (definition.functionParameters ?? []).map((parameter) => ({ type: programAnalysis.substInBindings(programAnalysis.derefType(parameter.type), bind), declared: parameter.type, defaultValue: parameter.defaultValue })),
            },
        ];
    });
    const ranked = rankOverloads(programAnalysis, offered, argumentTypes, candidates[0].ownerBindings, bindings, constObject);

    if (!ranked) {
        throw new Error(`no overload of '${name}' takes these arguments`);
    }

    if (ranked.tied || !ranked.typed) {
        const at = ranked.candidate.method.definition.span ?? 0;
        // two bodies alike in every parameter type part by something that is not ranked here; an argument that has no type to rank by leaves the choice open too. Any other tie is one C++ has too.
        if (alikeOverloads(programAnalysis, offered, candidates[0].ownerBindings) || !ranked.typed) raiseUnsupported(programAnalysis, UnsupportedFeature.OVERLOAD_CHOICE, at, name);
        else programAnalysis.error(`ambiguous call to ${name}`, at);
    }

    return ranked.candidate.method;
}
