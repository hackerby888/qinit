import type { FunctionLoweringServices } from "./functions/function-lowering-contract";
import type { ChosenOperator } from "./expressions/operator-overload";
import type { ProgramAnalysis } from "../../semantics/program-analysis";
import type { Expression, TypeSpec } from "../../ast";
import type { StructLayout, TemplateBindings } from "../../semantics/types";
import type { QpiContextKind, WatValueType } from "../../shared/enums";
import type { WatNode } from "./wat-ir";
export * from "../../semantics/types";

export interface FunctionEmissionContext {
    programAnalysis: ProgramAnalysis;
    hasStateParam?: boolean; // this wasm function declares (param $state i32) — entry/private fns
    state: StructLayout;
    in: StructLayout;
    out: StructLayout;
    locals: StructLayout;
    localVars: Map<
        string,
        {
            wasmType: WatValueType;
            type?: TypeSpec;
        }
    >;
    lines: string[];
    tmpCount: number;
    loops: {
        brk: string;
        cont: string;
        scratchDepth: number;
    }[]; // innermost loop's break/continue labels are last
    loopCount: number;
    params?: Map<
        string,
        {
            wasmType: WatValueType;
            isAddr: boolean;
            type: TypeSpec;
            local?: string;
            readOnly?: string;
        }
    >; // value-helper / method parameters (local overrides the wasm slot name when inlining)
    retIsValue?: boolean; // function returns a scalar value (return <expr>)
    retIsAddr?: boolean; // function returns a reference/pointer as a wasm32 address
    retPointer?: boolean; // that address is the one a pointer holds, not where the pointer is kept
    retTypeName?: string; // declared scalar return type name: `return e` narrows to it (C++ conversion)
    retType?: TypeSpec; // concrete aggregate return type (initializer-list construction into retAddr)
    retAddr?: string; // helper returns an aggregate (id/struct) by value: `return e` copies e here
    retAggSize?: number;
    thisLayout?: StructLayout; // when compiling a container method: layout of *this
    thisReadOnly?: string; // why *this is const: the method being compiled is
    thisType?: TypeSpec; // the container template_instance (HashMap<id,uint64,1024>)
    thisBind?: TemplateBindings; // template-param bindings (KeyT→id, L→1024, ...) for the body
    staticConsts?: Map<string, bigint>; // the container's static constexpr members (_nEncodedFlags, ...)
    gotoLabels?: Map<
        string,
        {
            label: string;
            scratchDepth: number;
        }
    >; // C++ label → wasm block + RAII unwind depth
    refLocals?: Map<string, TypeSpec>; // reference/pointer locals: name → referent type (holds an address); a reference to a pointer stays a reference
    scratchpadLocals?: Set<string>; // __ScopedScratchpad locals: an i32 holding the scratch buffer base; `.ptr` reads it
    scratchpadScope?: string[]; // scratchpads live in the current scope chain — released LIFO at compound exit
    thisAddr?: string; // WAT for *this's address (default "(local.get $this)"); set when inlining a struct method
    inlineMethod?: boolean; // emitting a struct method inline into the caller — `return` is suppressed (the value flows via thisAddr)
    inlineReturnLabel?: string; // block used to implement return from an inlined ordinary struct method
    heldLvalues?: Map<Expression, ResolvedAddress>; // the operand of a compound assignment or an increment while it is lowered: resolved once, reused by every read of it
    heldValues?: Map<Expression, WatNode>; // the number on the right of an assignment, read before the target is evaluated
    waitingTarget?: { right: Expression; naming: string[] }; // the lines that evaluate the target of an assignment, until the operator that takes `right` has it as an argument
    materializedCalls?: Pick<WeakMap<object, ResolvedAddress>, "get" | "set">; // side-effecting aggregate calls are evaluated once per AST expression
    chosenOperators?: Map<Expression, ChosenOperator>; // by left operand: the operators chosen while one question is answered
    asking?: boolean; // a question is being answered (askOnly): nothing lowered now is kept
    proxyClass?: string; // emitting a ProposalVoting proxy method (qpi(pv).m()): the proxy class for sibling resolution
    sourceNamespace?: string; // lexical namespace/owner for unqualified free/static helper calls
    usingNamespaces?: string[]; // using-directives visible at the current function definition
    qpiContext?: QpiContextKind; // ambient entry context for QPI binding permission checks
    entryTypes?: Map<string, TypeSpec>; // an entry's declared parameter types by name: `output` may be a scalar typedef, which its layout alone does not say
    lowering: FunctionLoweringServices;
}

export interface ResolvedLvalue {
    addr: string; // WAT producing the i32 byte address
    size: number;
    type?: TypeSpec | null; // pointee type when known — drives signed sub-64-bit load extension
    readOnly?: string;
}

export interface ResolvedAddress {
    addr: string;
    type: TypeSpec | null;
    size: number;
    layout: StructLayout | null;
    readOnly?: string; // why this lvalue is const (a const reference return, a const cast); members and elements inherit it
    byValue?: boolean; // a pointer with no address of its own (a pointer variable, `p + 1`, a cast): `addr` is the address it points at, not where it is kept
}
