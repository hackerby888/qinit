import { AstKind, UnsupportedFeature } from "../../../shared/enums";
import { SCALAR_SIZE } from "../../../shared/scalar-sizes";
import { isSignedScalarType } from "../memory/memory-operations";
import type { Expression, TypeSpec } from "../../../ast";
import type { ProgramAnalysis } from "../../../semantics/program-analysis";
import type { ResolvedSourceMethod, TemplateBindings } from "../../../semantics/types";
import { raiseUnsupported } from "../../../semantics/unsupported";

// Standard conversion sequences, best first, and the user-defined one that ranks below all of them.
export const CONVERSION_RANK = {
    exact: 0,
    promotion: 1,
    conversion: 2,
    userDefined: 3,
    none: 4,
} as const;

function scalarWidth(programAnalysis: ProgramAnalysis, type: TypeSpec): number | null {
    const storage = programAnalysis.scalarStorageType(programAnalysis.derefType(type));

    if (storage.kind !== AstKind.NAME) {
        return null;
    }

    const base = storage.name.includes("::") ? storage.name.slice(storage.name.lastIndexOf("::") + 2) : storage.name;

    return SCALAR_SIZE[storage.name] ?? SCALAR_SIZE[base] ?? null;
}

/** How well an argument type binds to a parameter type, by the ranking C++ uses. Expressed in width and signedness, so it holds for any scalar spelling. */
export function conversionRank(programAnalysis: ProgramAnalysis, from: TypeSpec, to: TypeSpec): number {
    const target = programAnalysis.derefType(to);
    const fromWidth = scalarWidth(programAnalysis, from);
    const toWidth = scalarWidth(programAnalysis, target);

    if (fromWidth === null || toWidth === null) {
        return CONVERSION_RANK.none;
    }

    const fromSigned = isSignedScalarType(from, programAnalysis);
    const toSigned = isSignedScalarType(target, programAnalysis);

    if (fromWidth === toWidth && fromSigned === toSigned) {
        return CONVERSION_RANK.exact;
    }

    // Integral promotion: anything narrower than int arrives as int.
    if (fromWidth < 4 && toWidth === 4 && toSigned) {
        return CONVERSION_RANK.promotion;
    }

    return CONVERSION_RANK.conversion;
}

// what the ranking needs of a candidate: each parameter's type, whether a call may leave it out, and whether the candidate is a template.
export interface OverloadCandidate {
    params: { type: TypeSpec; defaultValue?: Expression }[];
    isTemplate?: boolean;
}

// how one overload takes a call: the conversion rank of each argument, whether every argument binds exactly, and whether every argument's type could be named.
export interface OverloadFit {
    ranks: number[];
    exact: boolean;
    typed: boolean;
}

/** Whether one constructor of a class takes a value of this type as its only argument. Asked only for a value that is not of the class, so a copy constructor never answers. */
export function constructorTakes(programAnalysis: ProgramAnalysis, classType: TypeSpec, from: TypeSpec, templateBindings: TemplateBindings): boolean {
    const resolved = programAnalysis.resolveType(programAnalysis.derefType(classType), templateBindings);

    if (resolved.kind !== AstKind.NAME && resolved.kind !== AstKind.TEMPLATE_INSTANCE) return false;

    let offered: ResolvedSourceMethod[] = [];
    const only = programAnalysis.resolveSourceMethodDefinition(resolved.name, resolved.kind === AstKind.TEMPLATE_INSTANCE ? resolved.callArguments : [], resolved.name, 1, (viable) => (offered = viable)[0]);

    return (offered.length ? offered : only ? [only] : []).some((constructor) => {
        const parameters = constructor.definition.functionParameters ?? [];

        if (!parameters.length || parameters.slice(1).some((parameter) => parameter.defaultValue === undefined)) return false;

        const taken = programAnalysis.substInBindings(programAnalysis.derefType(parameters[0].type), constructor.ownerBindings);

        if (programAnalysis.isAggregateType(from)) return programAnalysis.bindsAsClass(from, taken, templateBindings);

        return !programAnalysis.isAggregateType(taken) && conversionRank(programAnalysis, from, taken) !== CONVERSION_RANK.none;
    });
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

/** How a candidate takes arguments of these types, or null when it cannot take the call. An argument with no type to name is null. */
export function overloadFit(programAnalysis: ProgramAnalysis, candidate: OverloadCandidate, argumentTypes: (TypeSpec | null)[], templateBindings: TemplateBindings): OverloadFit | null {
    // an overload with P parameters of which D carry defaults takes P-D through P arguments, as C++ defines it.
    const firstDefault = candidate.params.findIndex((parameter) => parameter.defaultValue !== undefined);
    const required = firstDefault < 0 ? candidate.params.length : firstDefault;

    if (argumentTypes.length < required || argumentTypes.length > candidate.params.length) {
        return null;
    }

    const fit: OverloadFit = { ranks: [], exact: true, typed: true };

    for (const [index, argumentType] of argumentTypes.entries()) {
        const parameterType = candidate.params[index].type;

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
            if (!toClass) return null;

            if (programAnalysis.sameType(argumentType, parameterType, templateBindings)) rank = CONVERSION_RANK.exact;
            else if (programAnalysis.bindsAsClass(argumentType, parameterType, templateBindings)) rank = CONVERSION_RANK.conversion;
            else if (constructorTakes(programAnalysis, parameterType, argumentType, templateBindings) || conversionFunction(programAnalysis, argumentType, parameterType, templateBindings)) rank = CONVERSION_RANK.userDefined;
            else return null;
        } else if (toClass) {
            // a number reaches a class through a constructor that takes one, which ranks below every standard conversion; a class with none cannot take it.
            if (!constructorTakes(programAnalysis, parameterType, argumentType, templateBindings)) return null;

            rank = CONVERSION_RANK.userDefined;
        } else {
            rank = conversionRank(programAnalysis, argumentType, parameterType);
        }

        if (rank === CONVERSION_RANK.none) fit.typed = false;
        if (rank !== CONVERSION_RANK.exact) fit.exact = false;
        fit.ranks.push(rank);
    }

    return fit;
}

/** The candidate that best takes a call, by the rule C++ uses; `tied` when no one candidate is best, null when none can take it. */
export function rankOverloads<Candidate extends OverloadCandidate>(programAnalysis: ProgramAnalysis, candidates: Candidate[], argumentTypes: (TypeSpec | null)[], templateBindings: TemplateBindings): (OverloadFit & { candidate: Candidate; tied: boolean }) | null {
    const fits = candidates.flatMap((candidate) => {
        const fit = overloadFit(programAnalysis, candidate, argumentTypes, templateBindings);

        return fit ? [{ candidate, ...fit }] : [];
    });

    if (!fits.length) {
        return null;
    }

    // C++ takes the overload that binds no argument worse than another does and at least one better, or as well when the other is a template and it is not; a call with no such overload is ambiguous.
    type Fit = (typeof fits)[number];
    const beats = (left: Fit, right: Fit) => left.ranks.every((rank, index) => rank <= right.ranks[index]) && (left.ranks.some((rank, index) => rank < right.ranks[index]) || (!left.candidate.isTemplate && !!right.candidate.isTemplate));
    const best = fits.find((candidate) => fits.every((other) => other === candidate || beats(candidate, other)));

    return { ...(best ?? fits[0]), tied: !best };
}

/** The body an overloaded method call means, by the rule C++ uses over every argument. A method template's own type parameter takes its argument as it is, or the type the call spelled out. */
export function chooseMethod(programAnalysis: ProgramAnalysis, name: string, candidates: ResolvedSourceMethod[], argumentTypes: Array<TypeSpec | null>, explicitTemplateArgs: TypeSpec[]): ResolvedSourceMethod {
    // template arguments spelled out at the call name a template; a method that is not one cannot take them.
    const offered = candidates.filter((method) => !explicitTemplateArgs.length || method.requiresMethodTemplateInference).map((method) => {
        const own = method.requiresMethodTemplateInference ? method.definition.params.map((parameter) => (parameter.kind === AstKind.TYPE ? parameter.name : null)) : [];

        return {
            method,
            isTemplate: method.requiresMethodTemplateInference,
            params: (method.definition.functionParameters ?? []).map((parameter, index) => {
                const declared = programAnalysis.derefType(parameter.type);
                const ownIndex = declared.kind === AstKind.NAME ? own.indexOf(declared.name) : -1;
                const deduced = ownIndex < 0 ? null : (explicitTemplateArgs[ownIndex] ?? argumentTypes[index]);

                return { type: deduced ?? programAnalysis.substInBindings(declared, method.ownerBindings), defaultValue: parameter.defaultValue };
            }),
        };
    });
    const ranked = rankOverloads(programAnalysis, offered, argumentTypes, candidates[0].ownerBindings);

    if (!ranked) {
        throw new Error(`no overload of '${name}' takes these arguments`);
    }

    if (ranked.tied || !ranked.typed) {
        const at = ranked.candidate.method.definition.span ?? 0;
        // two bodies alike in every parameter part by the object's constness, which is not ranked; so is a call with an argument that has no type to rank by.
        const alike = new Set(offered.map((candidate) => candidate.params.map((parameter) => programAnalysis.typeKey(parameter.type)).join(","))).size < offered.length;

        // any other tie is one C++ has too.
        if (alike || !ranked.typed) raiseUnsupported(programAnalysis, UnsupportedFeature.OVERLOAD_CHOICE, at, name);
        else programAnalysis.error(`ambiguous call to ${name}`, at);
    }

    return ranked.candidate.method;
}
