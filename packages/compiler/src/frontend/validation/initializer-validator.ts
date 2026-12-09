import { AstKind } from "../../shared/enums";
// Validation runs after parse and before codegen.
import type { Expression, TypeSpec, Span } from "../../ast";
import { unwrapType, evalIntegralConst } from "./validation-helpers";
import type { Validator } from "./validator";

export function checkInitializerCardinality(validator: Validator, type: TypeSpec, initializer: Expression, span: Span): void {
    const callArguments =
        initializer.kind === AstKind.INITIALIZER_LIST ? initializer.expressions : initializer.kind === AstKind.CONSTRUCT ? initializer.callArguments : null;
    if (!callArguments || validator.isDependentType(type)) return;
    const unwrappedType = unwrapType(type);
    if (unwrappedType.kind === AstKind.ARRAY) {
        const size = evalIntegralConst(unwrappedType.size, (name) => validator.constants.get(name) ?? null);
        if (size !== null && size > 0n && BigInt(callArguments.length) > size) {
            validator.error(`too many initializers for array bound ${size}`, span);
        }
        for (const argument of callArguments) validator.checkInitializerCardinality(unwrappedType.element, argument, argument.span);
        return;
    }
    // a temporary is counted against the class it names; a class with a constructor takes that constructor's arguments, not one initializer for each field.
    const counted = initializer.kind === AstKind.CONSTRUCT ? initializer.type : type;
    if (counted.kind === AstKind.NAME && !validator.builtFromAnother.has(counted.name)) {
        const fields = validator.aggregateFieldCount.get(counted.name);
        if (fields !== undefined && callArguments.length > fields) {
            validator.error(`too many initializers for aggregate '${counted.name}' (${fields} fields)`, span);
        }
    }
}
