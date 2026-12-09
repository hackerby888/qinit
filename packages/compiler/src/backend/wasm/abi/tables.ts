import { SCALAR_SIZE } from "../../../shared/scalar-sizes";
export { SCALAR_SIZE };
// Transfer hooks use real I/O structs, unlike empty lifecycle hooks.
export const SYSPROC_IO: Record<
    string,
    {
        in?: string;
        out?: string;
        typedIO?: boolean;
    }
> = {
    __impl_preReleaseShares: {
        in: "PreManagementRightsTransfer_input",
        out: "PreManagementRightsTransfer_output",
    },
    __impl_preAcquireShares: {
        in: "PreManagementRightsTransfer_input",
        out: "PreManagementRightsTransfer_output",
    },
    __impl_postReleaseShares: { in: "PostManagementRightsTransfer_input" },
    __impl_postAcquireShares: { in: "PostManagementRightsTransfer_input" },
    __impl_postIncomingTransfer: { in: "PostIncomingTransfer_input" },
    // Resolve governance-hook typedef I/O through container or scalar layouts.
    __impl_setShareholderProposal: {
        in: "SET_SHAREHOLDER_PROPOSAL_input",
        out: "SET_SHAREHOLDER_PROPOSAL_output",
        typedIO: true,
    },
    __impl_setShareholderVotes: {
        in: "SET_SHAREHOLDER_VOTES_input",
        out: "SET_SHAREHOLDER_VOTES_output",
        typedIO: true,
    },
};
// Native C spellings, as opposed to the fixed-width QPI ones. They lower correctly at wasm32 widths; this set only drives the advisory about using them.
export const C_SCALAR_NAMES = new Set([
    "char",
    "short",
    "short int",
    "signed short int",
    "int",
    "signed",
    "unsigned",
    "long",
    "long int",
    "signed long",
    "signed long int",
    "unsigned long",
    "unsigned long int",
    "size_t",
    "wchar_t",
]);
// QPI safe-math names whose result type follows their arguments. Bodies come from qpi.h/math_lib.h; this set is used only for type inference.
export const MATH_INTRINSIC_NAMES = new Set(["div", "sdiv", "mod", "min", "max", "abs", "sadd", "ssub", "smul"]);
// Platform free-function namespaces whose bodies must lower without fidelity diagnostics — QPI::div, math_lib::max; context methods come from wrapper bodies.
export const AUTHORITATIVE_NAMESPACES = new Set(["QPI", "math_lib"]);

// id and m256i declare their copies over x86 intrinsics and memcpy, which have no wasm32 lowering; a copy of one is its bytes.
export const INTRINSIC_CLASSES: ReadonlySet<string> = new Set(["m256i", "id"]);
/** True when a qualified symbol lives under an authoritative platform namespace (QPI::div, math_lib::max). */
export function isAuthoritativeSymbol(qualifiedName: string): boolean {
    const sep = qualifiedName.indexOf("::");
    if (sep <= 0) return false;
    return AUTHORITATIVE_NAMESPACES.has(qualifiedName.slice(0, sep));
}
/** Unqualified base of a possibly qualified call name (QPI::div → div). */
export function symbolBaseName(name: string): string {
    const sep = name.lastIndexOf("::");
    return sep >= 0 ? name.slice(sep + 2) : name;
}
