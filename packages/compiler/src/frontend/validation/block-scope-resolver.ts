// C99/C++ block scoping, lowered onto a flat set of function locals by alpha-renaming. One wasm local
// per name per function means nothing resolved names against the block structure; renaming adds it.
import { AstKind, DiagnosticSeverity } from "../../shared/enums";
import type { Declaration, Expression, FunctionDecl, FunctionTemplateDecl, HiddenName, Span, Statement, TypeSpec, VariableDecl } from "../../ast";
import { DeclaredScope } from "./declared-names";
import type { ValidateDiagnostic } from "./validator-context";

/** One block's bindings: the name as written -> the name it was given. */
type Frame = Map<string, string>;

class FunctionScopes {
    private readonly frames: Frame[] = [new Map()];
    private counter = 0;
    // every name this function has bound so far, in any scope, open or closed.
    private readonly declaredBefore = new Set<string>();
    // outer names the function has read while no local of that name was in scope.
    private readonly readAsOuter = new Set<string>();
    constructor(
        private readonly taken: Set<string>,
        readonly outerNames: ReadonlySet<string>,
        // the names outside every body; null for library code, which is spelled as it is written.
        readonly declared: DeclaredScope | null,
        readonly inFunction = false,
    ) {}

    push(): void {
        this.frames.push(new Map());
    }
    pop(): void {
        this.frames.pop();
    }
    /** The name `written` currently resolves to, or null when no block in scope declares it. */
    resolve(written: string): string | null {
        for (let index = this.frames.length - 1; index >= 0; index--) {
            const bound = this.frames[index]!.get(written);
            if (bound !== undefined) return bound;
        }
        return null;
    }
    // a read that reaches past every local means the outer name; a local declared after it must not take that read over.
    noteRead(written: string): void {
        if (this.outerNames.has(written)) this.readAsOuter.add(written);
    }
    // bind `written` in the innermost block and return the name to use. one wasm local per name is all a function has,
    // so a declaration gets a name of its own whenever the plain one already means something else in this function.
    declare(written: string): string {
        // a second declaration in one block is a redeclaration: it takes the name the first was given, so the validator still sees the two collide.
        const boundHere = this.frames[this.frames.length - 1]!.get(written);
        if (boundHere !== undefined) return boundHere;
        const hidesOuterName = this.outerNames.has(written) && (this.frames.length > 1 || this.readAsOuter.has(written));
        let assigned = written;
        if (hidesOuterName || this.declaredBefore.has(written)) {
            do {
                assigned = `${written}__blk${++this.counter}`;
            } while (this.taken.has(assigned));
            this.taken.add(assigned);
        }
        this.declaredBefore.add(written);
        this.frames[this.frames.length - 1]!.set(written, assigned);
        return assigned;
    }
}

/** Every identifier the function mentions, so a generated name cannot collide with one — including a
 * global the body reads, which a bare counter suffix could otherwise shadow in turn. */
function mentionedNames(statement: Statement, into: Set<string>): void {
    walkStatement(statement, {
        onExpression: (expression) => {
            if (expression.kind === AstKind.IDENTIFIER) into.add(expression.name);
            if (expression.kind === AstKind.QUALIFIED_NAME) into.add(expression.name);
        },
        onDeclaration: (declaration) => {
            if ("name" in declaration && typeof declaration.name === "string") into.add(declaration.name);
        },
    });
}

interface Visitor {
    onExpression?: (expression: Expression) => void;
    onDeclaration?: (declaration: Declaration) => void;
}

/** A read-only walk used only to collect names; the renaming walk below is separate and scope-aware. */
function walkStatement(statement: Statement | undefined, visitor: Visitor): void {
    if (!statement) return;
    switch (statement.kind) {
        case AstKind.COMPOUND:
            for (const item of statement.body) walkStatement(item, visitor);
            break;
        case AstKind.IF:
            walkExpressionTree(statement.condition, visitor);
            walkStatement(statement.then, visitor);
            walkStatement(statement.else_, visitor);
            break;
        case AstKind.FOR:
            walkStatement(statement.initializer, visitor);
            if (statement.condition) walkExpressionTree(statement.condition, visitor);
            if (statement.update) walkExpressionTree(statement.update, visitor);
            walkStatement(statement.body, visitor);
            break;
        case AstKind.WHILE:
        case AstKind.DO_WHILE:
            walkExpressionTree(statement.condition, visitor);
            walkStatement(statement.body, visitor);
            break;
        case AstKind.SWITCH:
            walkExpressionTree(statement.condition, visitor);
            walkStatement(statement.body, visitor);
            break;
        case AstKind.CASE:
            walkExpressionTree(statement.value, visitor);
            break;
        case AstKind.EXPRESSION:
            walkExpressionTree(statement.expression, visitor);
            break;
        case AstKind.RETURN:
            if (statement.value) walkExpressionTree(statement.value, visitor);
            break;
        case AstKind.DECLARATION:
            visitor.onDeclaration?.(statement.declaration);
            if (statement.declaration.kind === AstKind.VARIABLE && statement.declaration.initializer) {
                walkExpressionTree(statement.declaration.initializer, visitor);
            }
            break;
        case AstKind.STATIC_ASSERT:
            walkExpressionTree(statement.condition, visitor);
            break;
    }
}

function walkExpressionTree(expression: Expression | undefined, visitor: Visitor): void {
    if (!expression) return;
    visitor.onExpression?.(expression);
    for (const child of subExpressions(expression)) walkExpressionTree(child, visitor);
}

/** The sub-expressions of a node, in evaluation order. A call's callee is excluded when it is a bare
 * or qualified name: that spells a function or a type, never a local, so it must not be renamed. */
function subExpressions(expression: Expression): Expression[] {
    switch (expression.kind) {
        case AstKind.UNARY_OP:
        case AstKind.PREFIX_OP:
        case AstKind.POSTFIX_OP:
            return [expression.argument];
        case AstKind.BINARY_OP:
            return [expression.left, expression.right];
        case AstKind.ASSIGN:
            return [expression.left, expression.right];
        case AstKind.TERNARY:
            return [expression.condition, expression.then, expression.else_];
        case AstKind.MEMBER_ACCESS:
            return [expression.object];
        case AstKind.SUBSCRIPT:
            return [expression.object, expression.index];
        case AstKind.SEQUENCE:
            return expression.expressions;
        case AstKind.CALL:
        case AstKind.TEMPLATE_CALL:
            // `object.method<T>(x)` has an object to rename like `object.method(x)` has.
            return NAME_CALLEE_KINDS.has(expression.callee.kind) ? expression.callArguments : [expression.callee, ...expression.callArguments];
        case AstKind.CONSTRUCT:
            return expression.callArguments;
        case AstKind.INITIALIZER_LIST:
            return expression.expressions;
        case AstKind.C_CAST:
        case AstKind.STATIC_CAST:
        case AstKind.REINTERPRET_CAST:
            return [expression.expression];
        case AstKind.PAREN:
            return [expression.expression];
        case AstKind.SIZEOF_EXPR:
            return [expression.expression];
        default:
            return [];
    }
}

const NAME_CALLEE_KINDS: ReadonlySet<AstKind> = new Set([AstKind.IDENTIFIER, AstKind.QUALIFIED_NAME]);

// a name written after a leading `::` is the file's own: no local and no nearer scope answers for it. Library code is spelled as it is written.
function readFromFile(named: { name: string; fileScoped?: boolean; span?: Span }, scopes: FunctionScopes): boolean {
    if (!named.fileScoped || !scopes.declared) return false;

    const first = named.name.split("::")[0];
    // a local declared after this read must not take it over.
    scopes.noteRead(first);
    named.name = scopes.declared.spellFromFile(named.name, scopes.resolve(first) !== null, scopes.inFunction, named.span);
    return true;
}

/** Rewrite the identifiers in one expression against the bindings currently in scope. */
function renameExpression(expression: Expression | undefined, scopes: FunctionScopes, inType = false): void {
    if (!expression) return;
    if (expression.kind === AstKind.IDENTIFIER) {
        if (readFromFile(expression, scopes)) return;
        const bound = scopes.resolve(expression.name);
        if (bound === null) {
            scopes.noteRead(expression.name);
            if (scopes.declared?.namesParameter(expression.name)) expression.namesParameter = true;
            expression.name = scopes.declared?.spell(expression.name) ?? expression.name;
        }
        // inside a type the name is read as a constant: a local there keeps a name no constant has, so it is refused rather than taken for an outer constant.
        else if (inType && bound === expression.name) expression.name = `${bound}__blk0`;
        else if (bound !== expression.name) expression.name = bound;
        return;
    }
    // the name a call is made by is no local, but one written after `::` is still read from the file's scope.
    if ((expression.kind === AstKind.CALL || expression.kind === AstKind.TEMPLATE_CALL) && expression.callee.kind === AstKind.IDENTIFIER) readFromFile(expression.callee, scopes);
    for (const type of typesOf(expression)) renameType(type, scopes);
    for (const child of subExpressions(expression)) renameExpression(child, scopes, inType);
}

// the types an expression spells out: a cast's target, what `sizeof` measures, what a call or a construction names.
function typesOf(expression: Expression): TypeSpec[] {
    switch (expression.kind) {
        case AstKind.C_CAST:
        case AstKind.STATIC_CAST:
        case AstKind.REINTERPRET_CAST:
        case AstKind.SIZEOF_TYPE:
        case AstKind.CONSTRUCT:
            return [expression.type];
        case AstKind.TEMPLATE_CALL:
            return expression.templateArguments.map((argument) => ({ kind: AstKind.TEMPLATE_INSTANCE, name: "", callArguments: [argument] }));
        default:
            return [];
    }
}

// a type holds expressions too: an array bound, a template's value argument. a bare name is a type where a type stands and a value as a template argument.
function renameType(type: TypeSpec | undefined, scopes: FunctionScopes, asArgument = false): void {
    if (!type) return;
    switch (type.kind) {
        case AstKind.NAME: {
            if (readFromFile(type, scopes)) break;
            const bound = asArgument ? scopes.resolve(type.name) : null;
            if (bound !== null) type.name = bound === type.name ? `${bound}__blk0` : bound;
            else type.name = scopes.declared?.spell(type.name) ?? type.name;
            break;
        }
        case AstKind.ARRAY:
            renameExpression(type.size, scopes, true);
            renameType(type.element, scopes);
            break;
        case AstKind.TEMPLATE_INSTANCE:
            readFromFile(type, scopes);
            for (const argument of type.callArguments) renameType(argument, scopes, true);
            break;
        case AstKind.EXPR_VALUE:
            renameExpression(type.expression, scopes, true);
            break;
        case AstKind.CONST:
            renameType(type.valueType, scopes, asArgument);
            break;
        case AstKind.POINTER:
            renameType(type.pointee, scopes);
            break;
        case AstKind.REFERENCE:
            renameType(type.referentType, scopes);
            break;
        case AstKind.DEPENDENT_MEMBER:
            renameType(type.base, scopes);
            break;
    }
}

// a substatement is a scope of its own whether or not braces say so: `if (c) T x = f(); else U x = g();` declares two variables.
function resolveScoped(statement: Statement | undefined, scopes: FunctionScopes): void {
    scopes.push();
    resolveStatement(statement, scopes);
    scopes.pop();
}

/** Resolve one statement. A block opens a scope; a declaration binds after its declarator and before
 * its initializer, which is where C++ puts the point of declaration ([basic.scope.pdecl]/1). */
function resolveStatement(statement: Statement | undefined, scopes: FunctionScopes): void {
    if (!statement) return;
    switch (statement.kind) {
        case AstKind.COMPOUND: {
            // `uint64 x = 1, y = 3;` parses as a compound marked synthetic. It is one statement, not
            // a block: opening a scope for it would put x and y out of reach of the next line.
            const opensScope = !(statement as { synthetic?: boolean }).synthetic;
            if (opensScope) scopes.push();
            for (const item of statement.body) resolveStatement(item, scopes);
            if (opensScope) scopes.pop();
            break;
        }
        case AstKind.IF:
            renameExpression(statement.condition, scopes);
            resolveScoped(statement.then, scopes);
            resolveScoped(statement.else_, scopes);
            break;
        case AstKind.FOR:
            // The init-statement's declarations belong to the loop, not to the enclosing block.
            scopes.push();
            resolveStatement(statement.initializer, scopes);
            renameExpression(statement.condition, scopes);
            renameExpression(statement.update, scopes);
            resolveStatement(statement.body, scopes);
            scopes.pop();
            break;
        case AstKind.WHILE:
            renameExpression(statement.condition, scopes);
            resolveScoped(statement.body, scopes);
            break;
        case AstKind.DO_WHILE:
            // the condition is outside the body's scope, so it is renamed after the body's names are gone.
            resolveScoped(statement.body, scopes);
            renameExpression(statement.condition, scopes);
            break;
        case AstKind.SWITCH:
            renameExpression(statement.condition, scopes);
            resolveScoped(statement.body, scopes);
            break;
        case AstKind.CASE:
            renameExpression(statement.value, scopes);
            break;
        case AstKind.EXPRESSION:
            renameExpression(statement.expression, scopes);
            break;
        case AstKind.RETURN:
            renameExpression(statement.value, scopes);
            break;
        case AstKind.STATIC_ASSERT:
            renameExpression(statement.condition, scopes);
            break;
        case AstKind.DECLARATION: {
            const declaration = statement.declaration;
            if (declaration.kind !== AstKind.VARIABLE) {
                scopes.declared?.declare([declaration], "");
                resolveIn([declaration], scopes.outerNames, scopes.declared);
                break;
            }
            const variable = declaration as VariableDecl;
            const written = variable.name;
            // the type is read before the name it declares exists.
            renameType(variable.type, scopes);
            variable.name = scopes.declare(written);
            // Keep the name as written: it is how a read of a block local from outside its block is
            // still reported, since after renaming it matches no declared name.
            if (variable.name !== written) variable.blockScopedFrom = written;
            renameExpression(variable.initializer, scopes);
            break;
        }
    }
}

function resolveFunction(fn: FunctionDecl | FunctionTemplateDecl, outerNames: ReadonlySet<string>, names: DeclaredScope | null): void {
    // a template lists its template parameters under `params`; the ones a body can shadow are its function parameters.
    const parameters = fn.kind === AstKind.FUNCTION_TEMPLATE ? (fn.functionParameters ?? []) : fn.params;
    const taken = new Set<string>(parameters.map((parameter) => parameter.name));
    // what the function declares itself is seen in its body alone, so it goes into a scope of its own.
    const declared = names && names.ofFunction(fn.name, fn.span.start);
    if (fn.kind === AstKind.FUNCTION_TEMPLATE) declared?.declareParameters(fn.params);
    const scopes = new FunctionScopes(taken, outerNames, declared, true);
    if (declared) {
        renameType(fn.returnType, new FunctionScopes(taken, outerNames, names, true));
        for (const parameter of parameters) {
            renameType(parameter.type, scopes);
            renameExpression(parameter.defaultValue, scopes);
        }
    }
    if (!fn.body) return;
    mentionedNames(fn.body, taken);
    // parameters occupy the function's outermost scope: a top-level local of the same name redeclares one, which the validator reports.
    for (const parameter of parameters) scopes.declare(parameter.name);
    // The body's own compound statement is that same scope, not a nested one.
    if (fn.body.kind === AstKind.COMPOUND) for (const item of fn.body.body) resolveStatement(item, scopes);
    else resolveStatement(fn.body, scopes);
}

/** Every name declared outside a function body. A block-local declaration that reuses one of these is
 * what the flat local set cannot represent. */
function collectOuterNames(declarations: Declaration[], into: Set<string>): void {
    for (const declaration of declarations) {
        switch (declaration.kind) {
            case AstKind.VARIABLE:
            case AstKind.TYPEDEF_DECL:
                into.add(declaration.name);
                break;
            case AstKind.FUNCTION:
            case AstKind.FUNCTION_TEMPLATE:
                // The name only; a body's own locals are not visible from any other body.
                into.add(declaration.name);
                break;
            case AstKind.ENUM:
                if (declaration.name) into.add(declaration.name);
                for (const member of declaration.members) into.add(member.name);
                break;
            case AstKind.STRUCT:
            case AstKind.CLASS_TEMPLATE:
                if (declaration.name) into.add(declaration.name);
                collectOuterNames(declaration.members, into);
                break;
            case AstKind.NAMESPACE:
            case AstKind.EXTERN_BLOCK:
                collectOuterNames(declaration.body, into);
                break;
        }
    }
}

function resolveIn(declarations: Declaration[], outerNames: ReadonlySet<string>, names: DeclaredScope | null): void {
    for (const declaration of declarations) {
        const inside = names && names.of(declaration);
        const scopes = new FunctionScopes(new Set(), outerNames, inside);
        switch (declaration.kind) {
            case AstKind.FUNCTION:
            case AstKind.FUNCTION_TEMPLATE:
                resolveFunction(declaration, outerNames, names);
                break;
            case AstKind.FRIEND:
                // a friend defined in the class has a body like any other function.
                resolveIn([declaration.declaration], outerNames, names);
                break;
            case AstKind.STRUCT:
            case AstKind.CLASS_TEMPLATE:
                if (names) for (const base of declaration.bases) renameType(base, new FunctionScopes(new Set(), outerNames, names));
                resolveIn(declaration.members, outerNames, inside);
                break;
            case AstKind.NAMESPACE:
            case AstKind.EXTERN_BLOCK:
                resolveIn(declaration.body, outerNames, inside);
                break;
            case AstKind.TYPEDEF_DECL:
                if (names) renameType(declaration.type, scopes);
                break;
            case AstKind.VARIABLE:
                if (!names) break;
                renameType(declaration.type, scopes);
                renameExpression(declaration.initializer, scopes);
                break;
            case AstKind.ENUM:
                if (!names) break;
                for (const member of declaration.members) renameExpression(member.value, scopes);
                break;
            case AstKind.STATIC_ASSERT_DECL:
                if (names) renameExpression(declaration.condition, scopes);
                break;
        }
    }
}

// text meant for a person names a variable as it was written, not as this pass renamed it.
export function withWrittenNames(text: string): string {
    // ponytail: the suffix is cut by pattern; an identifier a contract itself ends in `__blk<n>` would lose it too. carry the written name on the node if that ever matters.
    return text.replace(/__blk\d+\b/g, "");
}

/** A hidden name as an error of the source itself. The clang build takes its IDL from this compiler, so it refuses both compilers. */
export function hiddenNameDiagnostic({ name, span }: HiddenName): ValidateDiagnostic {
    return { severity: DiagnosticSeverity.ERROR, message: `unsupported file-scope name hidden by a nearer one '::${name}' — give one of the two another name`, span };
}

// resolve every function body in the translation unit, members and templates included.
// a unit that holds only bodies, as a library impl file does, also passes the names its header declares.
// a contract's unit passes what its own enums and constants are spelled after (nothing, or the callee's name) and the names it writes after `::`; it gets back those a nearer name hides.
export function resolveBlockScopes(declarations: Declaration[], headerDeclarations: Declaration[] = [], contractPrefix?: string, fileScoped?: ReadonlySet<string>): HiddenName[] {
    const outerNames = new Set<string>();
    collectOuterNames(headerDeclarations, outerNames);
    collectOuterNames(declarations, outerNames);
    const names = contractPrefix === undefined ? null : new DeclaredScope(null, "", false, fileScoped);
    names?.declare(declarations, contractPrefix!);
    resolveIn(declarations, outerNames, names);

    return (names?.unread ?? []).map(({ name, span, inFunction }) => {
        // a refusal with no position would be dropped as one of the header's.
        if (!span) throw new Error(`'::${name}' was parsed without a position`);

        return { name, span, inFunction };
    });
}
