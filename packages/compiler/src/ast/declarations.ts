import { AccessSpec, AstKind, StorageClass } from "../shared/enums";
import type { Expression } from "./expressions";
import type { Span } from "./source-location";
import type { Statement } from "./statements";
import type { TemplateParam, TypeSpec } from "./types";

// Declarations (top-level and member)
export type Declaration =
    // Struct/class
    | StructDecl
    | ClassTemplateDecl
    | FunctionTemplateDecl
    // Functions
    | FunctionDecl
    // Variables
    | VariableDecl
    // Enums
    | EnumDecl
    // Typedef/using
    | TypedefDeclNode
    // Namespace
    | NamespaceDecl
    // Static assert (top-level)
    | StaticAssertDecl
    | ExternBlockDecl
    // Friend
    | FriendDecl
    // Empty (from macros resolving to nothing)
    | EmptyDecl;

export interface StructDecl {
    kind: AstKind.STRUCT;
    name: string;
    bases: TypeSpec[];
    members: Declaration[];
    hasBody?: boolean;
    isUnion?: boolean;
    specializationArgs?: TypeSpec[]; // `struct Foo<ProposalDataYesNo, numOfVotes>` — partial/explicit specialization args
    span: Span;
}

export interface ClassTemplateDecl {
    kind: AstKind.CLASS_TEMPLATE;
    name: string;
    params: TemplateParam[];
    members: Declaration[];
    bases: TypeSpec[];
    hasBody?: boolean;
    specializationArgs?: TypeSpec[]; // present when this is a (partial) specialization, e.g. `<ProposalDataYesNo, numOfVotes>`
    span: Span;
}

export interface FunctionTemplateDecl {
    kind: AstKind.FUNCTION_TEMPLATE;
    name: string;
    params: TemplateParam[];
    functionParameters?: ParamDecl[]; // the function's own parameters (key, value, ...)
    ownerTemplateArguments?: TypeSpec[]; // written on the class a body outside it names: `<uint8>` of `Holder<uint8>::pick`
    returnType: TypeSpec;
    body?: Statement;
    isConstexpr: boolean;
    isConst?: boolean; // const-qualified member function: `T get() const`
    isStatic?: boolean;
    span: Span;
}

export interface FunctionDecl {
    kind: AstKind.FUNCTION;
    name: string;
    returnType: TypeSpec;
    params: ParamDecl[];
    body?: Statement;
    isConstexpr: boolean;
    isConst?: boolean;
    isStatic: boolean;
    isInline: boolean;
    isExternC: boolean;
    isVirtual: boolean;
    isOverride: boolean;
    isDeleted: boolean;
    isDefault: boolean;
    storageClass?: StorageClass;
    span: Span;
}

export interface ParamDecl {
    name: string;
    type: TypeSpec;
    defaultValue?: Expression;
    span: Span;
}

export interface VariableDecl {
    kind: AstKind.VARIABLE;
    name: string;
    blockScopedFrom?: string; // the name as written, when block-scope resolution renamed this declaration
    scopePath?: string; // a constant whose bare name is not its own: what stands before it, `Kit::`
    type: TypeSpec;
    initializer?: Expression;
    isConstexpr: boolean;
    isStatic: boolean;
    isExtern: boolean;
    isMember: boolean;
    access: AccessSpec;
    span: Span;
}

export interface EnumDecl {
    kind: AstKind.ENUM;
    name?: string;
    underlyingType?: TypeSpec; // enum class Foo : uint8
    isClass: boolean;
    scopePath?: string; // an enum whose bare name is not its own: what stands before it, `Kit::`
    members: EnumeratorDecl[];
    span: Span;
}

export interface EnumeratorDecl {
    name: string;
    value?: Expression;
    span: Span;
}

export interface TypedefDeclNode {
    kind: AstKind.TYPEDEF_DECL;
    name: string;
    type: TypeSpec;
    span: Span;
}

export interface NamespaceDecl {
    kind: AstKind.NAMESPACE;
    name: string;
    body: Declaration[];
    span: Span;
}

export interface StaticAssertDecl {
    kind: AstKind.STATIC_ASSERT_DECL;
    condition: Expression;
    message?: Expression;
    span: Span;
}

export interface ExternBlockDecl {
    kind: AstKind.EXTERN_BLOCK;
    linkage: string; // "C"
    body: Declaration[];
    span: Span;
}

export interface FriendDecl {
    kind: AstKind.FRIEND;
    declaration: FunctionDecl | FunctionTemplateDecl | StructDecl | ClassTemplateDecl;
    span: Span;
}

export interface EmptyDecl {
    kind: AstKind.EMPTY;
    span?: Span;
}

export { AccessSpec, StorageClass };
