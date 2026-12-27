// Validation runs after parse and before codegen.
import type { TranslationUnit } from "../../ast";
import { Validator } from "./validator";
import { hiddenNameDiagnostic, resolveBlockScopes } from "./block-scope-resolver";
import { referenceReturns, validateSupplementalDeclarations } from "./supplemental-validation";
import type { ValidateDiagnostic } from "./validator-context";

export type { ValidateDiagnostic } from "./validator-context";

export function validateAndDesugarBase(translationUnit: Omit<TranslationUnit, "span">): ValidateDiagnostic[] {
    // Name resolution first: block-scoped declarations are alpha-renamed so every later stage —
    // this validator, the analyzer and the flat wasm local set — sees one name per binding (F217).
    const hidden = resolveBlockScopes(translationUnit.declarations, [], "", translationUnit.fileScoped);
    const value = new Validator();
    translationUnit.hidden = hidden.filter(({ inFunction }) => inFunction);
    value.diagnostics.push(...hidden.filter(({ inFunction }) => !inFunction).map(hiddenNameDiagnostic));
    value.referenceReturns = referenceReturns(translationUnit.declarations);
    value.runTopLevel(translationUnit.declarations);
    return value.diagnostics;
}

export function validateAndDesugar(translationUnit: Omit<TranslationUnit, "span">): ValidateDiagnostic[] {
    const diagnostics = validateAndDesugarBase(translationUnit);
    validateSupplementalDeclarations(translationUnit.declarations, diagnostics);
    const seen = new Set<string>();
    return diagnostics.filter((diagnostic) => {
        const key = `${diagnostic.severity}:${diagnostic.span.start}:${diagnostic.span.end}:${diagnostic.message}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}
