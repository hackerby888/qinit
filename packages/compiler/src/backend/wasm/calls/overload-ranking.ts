import { AstKind } from "../../../shared/enums";
import { SCALAR_SIZE } from "../../../shared/scalar-sizes";
import { isSignedScalarType } from "../memory/memory-operations";
import { symbolBaseName } from "../abi/tables";
import type { Expression, TypeSpec } from "../../../ast";
import type { ProgramAnalysis } from "../../../semantics/program-analysis";
import type { TemplateBindings } from "../../../semantics/types";

// Standard conversion sequences, best first, and the user-defined one that ranks below all of them.
export const CONVERSION_RANK = {
    exact: 0,
    promotion: 1,
    conversion: 2,
    userDefined: 3,
    none: 4,
} as const;

/** The type C++ gives an integer literal: `u` makes it unsigned, `l`/`ll` or a value too wide makes it 64-bit. */
export function integerLiteralType(expression: Expression): TypeSpec | null {
    if (expression.kind !== AstKind.INT_LITERAL) {
        return null;
    }

    const suffix = (expression.suffix ?? "").toLowerCase();
    const unsigned = suffix.includes("u");
    const value = literalValue(expression.value);
    const widerThanInt = value === null || value > (unsigned ? 0xffffffffn : 0x7fffffffn);
    const wide = suffix.includes("l") || widerThanInt;

    return {
        kind: AstKind.NAME,
        name: unsigned ? (wide ? "unsigned long long" : "unsigned int") : wide ? "signed long long" : "signed int",
    };
}

function literalValue(text: string): bigint | null {
    try {
        return BigInt(text.replace(/'/g, ""));
    } catch {
        return null;
    }
}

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

    // Reaching a class from a scalar needs a converting constructor, which ranks below every standard conversion.
    if (programAnalysis.isAggregateType(target)) {
        return CONVERSION_RANK.userDefined;
    }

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

// what the ranking needs of a candidate: each parameter's type, and whether a call may leave it out.
export interface OverloadCandidate {
    params: { type: TypeSpec; defaultValue?: Expression }[];
}

// how one overload takes a call: the conversion rank of each argument, whether every argument binds exactly, and whether every argument's type could be named.
export interface OverloadFit {
    ranks: number[];
    exact: boolean;
    typed: boolean;
}

function derivesFrom(programAnalysis: ProgramAnalysis, derived: TypeSpec, base: TypeSpec): boolean {
    const derivedName = programAnalysis.baseTemplateName(programAnalysis.derefType(derived));
    const baseName = programAnalysis.baseTemplateName(programAnalysis.derefType(base));

    return !!derivedName && !!baseName && programAnalysis.methodOwnerNames(derivedName).includes(symbolBaseName(baseName));
}

/** How a candidate takes arguments of these types, or null when it cannot take the call. An argument with no type to name is null. */
export function overloadFit(programAnalysis: ProgramAnalysis, candidate: OverloadCandidate, argumentTypes: (TypeSpec | null)[], templateBindings: TemplateBindings): OverloadFit | null {
    // an overload with P parameters of which D carry defaults takes P-D through P arguments, as C++ defines it.
    const firstDefault = candidate.params.findIndex((parameter) => parameter.defaultValue !== undefined);
    const required = firstDefault < 0 ? candidate.params.length : firstDefault;

    if (argumentTypes.length < required || argumentTypes.length > candidate.params.length) {
        return null;
    }

    const classKey = (type: TypeSpec) => programAnalysis.typeKey(programAnalysis.resolveType(programAnalysis.derefType(type), templateBindings));
    const fit: OverloadFit = { ranks: [], exact: true, typed: true };

    for (const [index, argumentType] of argumentTypes.entries()) {
        const parameterType = candidate.params[index].type;

        if (argumentType === null) {
            // an argument with no type to name tells no overload from another.
            fit.exact = fit.typed = false;
            fit.ranks.push(CONVERSION_RANK.none);
            continue;
        }

        let rank: number = conversionRank(programAnalysis, argumentType, parameterType);

        if (programAnalysis.isAggregateType(argumentType)) {
            // a class binds best to a parameter of its own class, then to one of a base; another class is reached only if a conversion is declared, which is not looked up here.
            if (!programAnalysis.isAggregateType(parameterType)) {
                return null;
            }

            if (classKey(argumentType) === classKey(parameterType)) rank = CONVERSION_RANK.exact;
            else rank = derivesFrom(programAnalysis, argumentType, parameterType) ? CONVERSION_RANK.conversion : CONVERSION_RANK.userDefined;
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

    // C++ takes the overload that binds no argument worse than another does and at least one better; a call with no such overload is ambiguous.
    const beats = (left: number[], right: number[]) => left.every((rank, index) => rank <= right[index]) && left.some((rank, index) => rank < right[index]);
    const best = fits.find((candidate) => fits.every((other) => other === candidate || beats(candidate.ranks, other.ranks)));

    return { ...(best ?? fits[0]), tied: !best };
}
