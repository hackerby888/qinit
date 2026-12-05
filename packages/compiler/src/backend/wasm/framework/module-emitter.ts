import { PlatformCapability } from "../../../shared/enums";
import { resetLhostCallSigs } from "../wat-ir";
import type { ModuleSpecification } from "./framework-types";
import { computeLayout } from "./framework-types";
import { emitExportList, emitGlobals, emitImports } from "./imports-and-globals";
import { emitAllocators, emitMemOps } from "./memory-runtime";
import { emitForwarders } from "./forwarders";
import { emitIntrinsics } from "./intrinsics";
import { emitMetadata } from "./metadata";
import { emitDispatch, emitInitialize } from "./dispatch";

// linear address 0 is the null pointer of the compiled C++, so the state starts past it and the address of its first field is never null.
const NULL_ADDRESS_BYTES = 8;

// The complete module assembler
export function emitModule(spec: ModuleSpecification): string {
    resetLhostCallSigs();
    const usesPrng = spec.capabilities?.includes(PlatformCapability.CHAIN_PRNG) ?? false;
    const capacity = computeLayout(
        spec.stateSize,
        spec.arenaSize,
        spec.contextLayout.size,
        spec.memBase ?? NULL_ADDRESS_BYTES,
        spec.assetEnumerationRecord,
        spec.memBase === undefined,
    );
    const sysprocMask = spec.sysprocs.reduce((sysproc, sp) => sysproc | (1 << sp.id), 0);
    return [
        "(module",
        "  ;; qinit-compiler generated module",
        emitImports(spec.lhostAbi),
        spec.memBase !== undefined
            ? `  (import "env" "memory" (memory ${capacity.pages}))`
            : `  (memory (export "memory") ${capacity.pages} ${capacity.pages})`,
        emitGlobals(capacity),
        emitExportList(),
        emitMemOps(),
        emitAllocators(),
        emitForwarders(spec.contextLayout, spec.lhostAbi),
        emitIntrinsics(capacity, spec),
        emitMetadata(capacity, spec, sysprocMask),
        spec.userFunctionsWat,
        emitDispatch(spec, usesPrng),
        emitInitialize(),
        ")",
    ].join("\n");
}
