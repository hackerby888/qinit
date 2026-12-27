import { UnsupportedFeature } from "../shared/enums";
import type { Span } from "../ast";
import type { ProgramAnalysis } from "./program-analysis";

interface FeatureText {
    // The noun phrase naming the gap in a diagnostic.
    noun: string;
    // What to do instead, for features that lower correctly but are non-canonical.
    advice?: string;
}

const FEATURE_TEXT: Record<UnsupportedFeature, FeatureText> = {
    [UnsupportedFeature.NATIVE_C_SCALAR]: {
        noun: "native C type",
        advice: "it lowers at its wasm32 width, but the QPI spellings (uint64, sint32, ...) are fixed-width on every target",
    },
    [UnsupportedFeature.UNBOUND_QPI_METHOD]: {
        noun: "QPI method",
        advice: "core declares it but the wasm host has no binding for it, so the call traps if it is ever reached, as a clang build's unresolved import does",
    },
    [UnsupportedFeature.DESTRUCTOR]: {
        noun: "destructor",
    },
    [UnsupportedFeature.CLASS_TO_SCALAR_CONVERSION]: {
        noun: "conversion from class type to a scalar for",
    },
    [UnsupportedFeature.AUTO_DEDUCTION]: {
        noun: "type deduction for auto local",
    },
    [UnsupportedFeature.OVERLOAD_CHOICE]: {
        noun: "choice between the overloads of",
    },
    [UnsupportedFeature.SHARED_STRUCT_NAME]: {
        noun: "functions in the scope of a second struct named",
    },
    [UnsupportedFeature.HIDDEN_FILE_NAME]: {
        noun: "file-scope name hidden by a nearer one",
    },
};

const CLANG_REMEDY = "the TypeScript compiler does not implement this yet; build this contract with clang";

function describe(feature: UnsupportedFeature, detail: string | undefined): string {
    return detail ? `${FEATURE_TEXT[feature].noun} '${detail}'` : FEATURE_TEXT[feature].noun;
}

/** Refuse the contract outright, with no strict-mode opt-out — for gaps that corrupt memory or the host ABI, where even a lax build must not produce wasm. */
export function raiseUnsupported(programAnalysis: ProgramAnalysis, feature: UnsupportedFeature, at: number | Span, detail?: string): void {
    programAnalysis.error(`unsupported ${describe(feature, detail)} — ${CLANG_REMEDY}`, at);
}

/** The same refusal as an error to throw, for a site where going on with a guess would report what the guess trips over instead. */
export function unsupportedError(feature: UnsupportedFeature, span: Span, detail?: string): Error {
    return Object.assign(new Error(`unsupported ${describe(feature, detail)} — ${CLANG_REMEDY}`), { span });
}

/** Refuse the contract unless strict mode is off — for gaps that cannot be lowered faithfully, so allowing them through yields wrong answers. */
export function reportUnsupported(programAnalysis: ProgramAnalysis, feature: UnsupportedFeature, at: number | Span, detail?: string): void {
    programAnalysis.warn(`unsupported ${describe(feature, detail)} — ${CLANG_REMEDY}`, at);
}

/** Warn but keep building, even under strict mode — for constructs that lower correctly and are merely non-canonical; refusing breaks working contracts. */
export function adviseUnsupported(programAnalysis: ProgramAnalysis, feature: UnsupportedFeature, at: number | Span, detail?: string): void {
    programAnalysis.advise(`non-canonical ${describe(feature, detail)} — ${FEATURE_TEXT[feature].advice}`, at);
}
