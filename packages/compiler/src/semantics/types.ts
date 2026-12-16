import { type Binding, WatNodeType, type WatValueType } from "../shared/enums";
import type { TypeSpec, Expression, Declaration, StructDecl, TemplateParam, FunctionTemplateDecl } from "../ast";

export interface ClassTemplate {
    params: TemplateParam[];
    members: Declaration[];
    bases?: TypeSpec[];
}

export interface CodeGenerationWarning {
    message: string;
    line: number;
    column: number;
    // Advisory: the construct lowers correctly, so strict mode must not promote it to an error.
    advisory?: boolean;
}

export interface FieldLayout {
    name: string;
    offset: number;
    size: number;
    type: TypeSpec;
}

export interface StructLayout {
    size: number;
    align: number;
    fields: Map<string, FieldLayout>;
    zeroOffsetEmptyStructs?: Set<StructDecl | string>;
    /** Where each direct base's subobject starts, so its constructor can run on it. */
    baseSubobjects?: Array<{ type: TypeSpec; offset: number }>;
    /** Members whose default value is not zero, here or inside a member or a base. Nothing applies one, so making such an object is refused. */
    lostDefaults?: string[];
}

export interface TemplateBindings {
    types: Map<string, TypeSpec>;
    values: Map<string, bigint>;
    /** The declared type of each bound non-type parameter (`uint32 N`), which its folded value alone no longer says. */
    valueTypes?: Map<string, TypeSpec>;
    structs: Map<string, StructDecl>; // nested structs visible in the current layout scope (e.g. HashMap::Element)
    /** Set inside a struct body whose own scope chain was resolved: the contract's flat nested table must not answer here. */
    scopeIsKnown?: boolean;
    /** What that scope chain can see. Consulted for name resolution only — `structs` alone decides what is inlined. */
    scopeStructs?: Map<string, StructDecl>;
}

export interface ResolvedSourceMethod {
    definition: FunctionTemplateDecl;
    ownerBindings: TemplateBindings;
    requiresMethodTemplateInference: boolean;
    /** Set when several bodies take the call's argument count, so the name and the count do not say which body this is. */
    overloaded?: boolean;
}

// how a caller holding the arguments picks one of the bodies that take their count.
export type MethodChooser = (candidates: ResolvedSourceMethod[]) => ResolvedSourceMethod;

export const EMPTY_TEMPLATE_BINDINGS: TemplateBindings = {
    types: new Map(),
    values: new Map(),
    structs: new Map(),
};

export interface NamespaceLookupContext {
    sourceNamespace?: string;
    usingNamespaces: string[];
}

// Callee contract IDL for inter-contract calls — name → contract index + per-entry input type / IO sizes.
export interface ResolvedCalleeIdl {
    name: string;
    index: number;
    functions: Record<
        string,
        {
            inputType: number;
            inSize: number;
            outSize: number;
        }
    >;
    procedures: Record<
        string,
        {
            inputType: number;
            inSize: number;
            outSize: number;
        }
    >;
}

export interface CompiledHelperMetadata {
    label: string; // WAT function name ($h_<name>)
    params: {
        name: string;
        wasmType: WatValueType;
        isAddr: boolean;
        type: TypeSpec;
        declared?: TypeSpec; // the type as written, which says whether a reference binds the argument and whether it can write
        byValAgg?: boolean;
        readOnlyRef?: boolean; // a `const T&` scalar kept as an address: the argument is named when it can be, copied otherwise
        readOnly?: string; // why the parameter's object is const, when it is declared so
        defaultValue?: Expression; // the declared default, so overload viability and call emission both see it
    }[];
    retIsValue: boolean; // returns a scalar i64 (vs void)
    retWasmType?: WatValueType; // imported scalar ABI; ordinary helpers use i64
    retAgg?: number; // returns an aggregate (id/struct) by value — its size; ABI prepends a $ret dest-address param
    retRef?: Binding; // returns a reference: the call hands back the i32 address of the object, which is const or not
    retType?: TypeSpec; // declared return type — drives conversions and aggregate-temporary member lookup
    sourceNamespace?: string; // lexical namespace/owner used to resolve unqualified sibling helpers
    usingNamespaces?: string[]; // using-directives visible at the helper definition
}

export interface PrivateFunctionMetadata {
    label: string; // WAT function name ($priv_<name>)
    localsSize: number; // sizeof(<name>_locals)
}

export interface CompiledMethod {
    label: string; // WAT function name ($T<n>_<Class>_<method>)
    functionParameters: {
        name: string;
        wasmType: WatValueType;
        isAddr: boolean;
        type: TypeSpec;
        concreteType?: TypeSpec;
        defaultValue?: Expression;
        readOnlyRef?: boolean;
    }[];
    retKind: WatNodeType;
    retAgg?: number; // aggregate (id/struct) return size — ABI prepends a $ret dest-address param
    retType?: TypeSpec; // concrete return/referent type
    retReadOnly?: boolean; // returns `const T&` or `const T*`
    retPointer?: boolean; // returns a pointer: the address handed back is what it points at
    isConst?: boolean;
    isStatic?: boolean;
}
