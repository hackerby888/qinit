// The scopes of the user's own declarations. Two scopes may declare an enum or a constant of one name, so each gets a key of its own, and every use is spelled with the key of the one C++ finds.
import { AstKind } from "../../shared/enums";
import type { ClassTemplateDecl, Declaration, EnumDecl, HiddenName, Span, StructDecl, TemplateParam, TypeSpec } from "../../ast";

/** What a name leads to: the key of an enum or a constant, a scope, or a parameter of a template. One with no key is left as written. */
interface Named {
    key?: string;
    scope?: DeclaredScope;
    parameter?: boolean;
    instance?: boolean; // an alias of one instance of a template
}

export function isContractStruct(declaration: Declaration): boolean {
    return declaration.kind === AstKind.STRUCT && (declaration.name === "CONTRACT_STATE_TYPE" || !!declaration.bases?.some((base) => base.kind === AstKind.NAME && base.name === "ContractBase"));
}

function nameOfType(type: TypeSpec): string | null {
    if (type.kind === AstKind.CONST) return nameOfType(type.valueType);

    return type.kind === AstKind.NAME || type.kind === AstKind.TEMPLATE_INSTANCE ? type.name : null;
}

export class DeclaredScope {
    private readonly names = new Map<string, Named>();
    private readonly inner = new Map<Declaration, DeclaredScope>();
    // the bases of a struct, and the namespaces a `using namespace` opens here.
    private readonly opened: DeclaredScope[] = [];
    // null in a callee, where any name of the file may be one the caller's contract declares.
    private contractNames: ReadonlySet<string> | null = new Set();
    // a template with a body for some arguments. The parser drops the arguments before `::`, so from outside no one body is meant.
    private specialized = false;
    // kept by the file's scope: the names written after a leading `::` that no key tells from a nearer one.
    readonly unread: (Omit<HiddenName, "span"> & { span?: Span })[] = [];

    constructor(
        private readonly parent: DeclaredScope | null = null,
        private readonly prefix = "",
        // a struct or a body: what it declares has a path, where a namespace's is registered by the namespace.
        private readonly givesPaths = false,
        // the names the unit writes after a leading `::`, for the file's scope.
        private readonly fileScoped: ReadonlySet<string> = new Set(),
    ) {}

    /** The scope a declaration opens; this one when it opens none. */
    of(declaration: Declaration): DeclaredScope {
        return this.inner.get(declaration) ?? this;
    }

    /** A scope for what a function declares itself. It stands in the class of the function, also for a body written outside that class. */
    ofFunction(name: string, offset: number): DeclaredScope {
        const owner = name.lastIndexOf("::");
        const around = (owner > 0 && this.find(name.slice(0, owner))?.scope) || this;

        return new DeclaredScope(around, `${around.prefix}${name}@${offset}::`, true);
    }

    /** A name as this scope reads it: the key of the enum or the constant it means, or as written when it means anything else. */
    spell(written: string): string {
        return this.find(written)?.key ?? written;
    }

    /** A name written after a leading `::`: the file's own, past any local and any nearer scope. One that no key tells from the nearer one is kept in `unread`. */
    spellFromFile(written: string, local: boolean, inFunction: boolean, span?: Span): string {
        let file: DeclaredScope = this;
        while (file.parent) file = file.parent;

        const first = written.split("::")[0];
        // what the contract declares too is found by its bare name first, so only a key reaches the file's.
        if (!local && !file.contractNames?.has(first) && this.nearest(first) === file.member(first)) return this.spell(written);

        const key = file.find(written)?.key;
        if (key?.startsWith("::")) return key;

        file.unread.push({ name: written, span, inFunction });
        return written;
    }

    namesParameter(name: string): boolean {
        return this.find(name)?.parameter ?? false;
    }

    declareParameters(parameters: TemplateParam[]): void {
        for (const { name } of parameters) this.names.set(name, { parameter: true });
    }

    /** Fills the scope, and those inside it. The contract's own names are spelled bare after an empty `contractPrefix`. */
    declare(declarations: Declaration[], contractPrefix: string): void {
        const contract = declarations.find(isContractStruct);
        if (contractPrefix) this.contractNames = null;
        else if (contract?.kind === AstKind.STRUCT) {
            this.contractNames = new Set(contract.members.flatMap((member) => [...("name" in member && member.name ? [member.name] : []), ...(member.kind === AstKind.ENUM ? member.members.map(({ name }) => name) : [])]));
        }

        for (const declaration of declarations) {
            switch (declaration.kind) {
                case AstKind.NAMESPACE:
                    this.declareNamespace(declaration.name ?? "", declaration, contractPrefix);
                    break;
                case AstKind.EXTERN_BLOCK:
                    this.declare(declaration.body, contractPrefix);
                    break;
                case AstKind.STRUCT:
                case AstKind.CLASS_TEMPLATE:
                    if (declaration.hasBody !== false) this.declareStruct(declaration, declaration === contract ? contractPrefix : `${(this.contractNames && this.pathOf([declaration.name])) ?? this.prefix}${declaration.name}${declaration.specializationArgs ? `@${declaration.span.start}` : ""}::`, contractPrefix);
                    break;
                case AstKind.ENUM:
                    this.declareEnum(declaration);
                    break;
                case AstKind.TYPEDEF_DECL:
                    this.declareAlias(declaration.name, declaration.type);
                    break;
                case AstKind.VARIABLE:
                    if (declaration.initializer && (declaration.isConstexpr || declaration.type.kind === AstKind.CONST)) {
                        declaration.scopePath = this.pathOf([declaration.name]);
                        this.names.set(declaration.name, { key: `${declaration.scopePath ?? this.prefix}${declaration.name}` });
                    } else {
                        this.names.set(declaration.name, {});
                    }
                    break;
                case AstKind.FUNCTION:
                case AstKind.FUNCTION_TEMPLATE:
                    this.names.set(declaration.name, {});
                    break;
            }
        }
    }

    // a using line parses as a typedef of no type: `using namespace Space` and `using Space::Tone`.
    private declareAlias(name: string, type: TypeSpec): void {
        const opened = /^using namespace (.*)$/.exec(name)?.[1];
        const space = opened && this.find(opened)?.scope;
        if (space) this.opened.push(space);
        if (opened) return;

        const target = type.kind === AstKind.VOID && name.includes("::") ? name : nameOfType(type);
        const instance = type.kind === AstKind.TEMPLATE_INSTANCE;
        const named = (target && this.find(target)) || {};
        this.names.set(name.slice(name.lastIndexOf(":") + 1), instance ? { ...named, instance } : named);
    }

    private declareNamespace(name: string, declaration: Declaration & { kind: AstKind.NAMESPACE }, contractPrefix: string): void {
        // a namespace may be opened again, and the second part sees the first.
        const scope = name ? (this.names.get(name)?.scope ?? new DeclaredScope(this, `${this.prefix}${name}::`)) : this;

        if (name) this.names.set(name, { scope });
        this.inner.set(declaration, scope);
        scope.declare(declaration.body, contractPrefix);
    }

    private declareStruct(struct: StructDecl | ClassTemplateDecl, prefix: string, contractPrefix: string): void {
        const scope = new DeclaredScope(this, prefix, true);

        this.inner.set(struct, scope);
        for (const base of struct.bases) {
            const inherited = this.find(nameOfType(base) ?? "")?.scope;
            if (inherited) scope.opened.push(inherited);
        }
        const general = struct.specializationArgs && this.find(struct.name)?.scope;
        if (general) general.specialized = true;
        // a struct of a called contract is named with that contract, as the contract that calls it has to name it.
        else if (struct.name) this.names.set(struct.name, contractPrefix ? { scope, key: prefix.slice(0, -2) } : { scope });
        if (struct.kind === AstKind.CLASS_TEMPLATE) scope.declareParameters(struct.params);
        scope.declare(struct.members, contractPrefix);
    }

    private declareEnum(declaration: EnumDecl): void {
        const { name, isClass, members } = declaration;
        const outside = isClass ? [] : members.map((member) => member.name);
        declaration.scopePath = this.pathOf(name ? [name, ...outside] : outside);
        const path = declaration.scopePath ?? this.prefix;

        for (const member of outside) this.names.set(member, { key: `${path}${member}` });
        if (!name) return;

        const scope = new DeclaredScope(this, `${path}${name}::`);
        for (const member of members) scope.names.set(member.name, { key: `${path}${name}::${member.name}` });
        this.inner.set(declaration, scope);
        this.names.set(name, { key: `${path}${name}`, scope });
    }

    // the path to register a declaration under when its bare name is not its own: it stands in a struct or a body, a contract can declare the name too, or it is written after `::`.
    private pathOf(declared: string[]): string | undefined {
        if (this.givesPaths) return this.prefix || undefined;

        return !this.parent && declared.some((name) => this.fileScoped.has(name) || (this.contractNames?.has(name) ?? true)) ? "::" : undefined;
    }

    private nearest(name: string): Named | undefined {
        let found: Named | undefined;
        for (let scope: DeclaredScope | null = this; scope && !found; scope = scope.parent) found = scope.member(name);

        return found;
    }

    private find(written: string): Named | undefined {
        const [first, ...rest] = written.split("::");
        let found = this.nearest(first);

        while (found && rest.length) {
            const { scope, instance }: Named = found;
            found = scope?.memberFromOutside(rest.shift()!);
            if (found?.parameter) return found;
            // a constant of an instance is read from the instance, which only the alias names.
            if (instance && !found?.scope) return undefined;
        }
        return found;
    }

    private member(name: string): Named | undefined {
        let found = this.names.get(name);
        for (const scope of this.opened) found ??= scope.memberFromOutside(name);

        return found;
    }

    private memberFromOutside(name: string): Named | undefined {
        const found = this.member(name);

        return found && this.specialized ? { parameter: true } : found;
    }
}
