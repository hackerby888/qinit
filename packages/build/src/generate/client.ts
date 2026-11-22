import { AbiScalarKind, AbiTypeKind, forbiddenPublicType, type AbiStruct, type AbiType, type ContractIdl } from "@qinit/proto/contract-idl";
import { bytesToHex, k12Sync } from "@qinit/core";

const TYPESCRIPT_SCALARS: Record<AbiScalarKind, string> = {
    [AbiScalarKind.BIT]: "number",
    [AbiScalarKind.ID]: "string",
    [AbiScalarKind.M256I]: "string",
    [AbiScalarKind.UINT8]: "number",
    [AbiScalarKind.UINT16]: "number",
    [AbiScalarKind.UINT32]: "number",
    [AbiScalarKind.UINT64]: "bigint",
    [AbiScalarKind.UINT128]: "bigint",
    [AbiScalarKind.SINT8]: "number",
    [AbiScalarKind.SINT16]: "number",
    [AbiScalarKind.SINT32]: "number",
    [AbiScalarKind.SINT64]: "bigint",
    [AbiScalarKind.SINT128]: "bigint",
};

function typescriptType(type: AbiType, input = false): string {
    if (input && type.kind === AbiTypeKind.STRUCT && hasOverlappingFields(type)) {
        return "Uint8Array";
    }

    switch (type.kind) {
        case AbiTypeKind.SCALAR:
            return TYPESCRIPT_SCALARS[type.scalar];
        case AbiTypeKind.STRUCT:
            return `{ ${type.fields.map((field) => `${field.name}: ${typescriptType(field.type, input)}`).join("; ")} }`;
        case AbiTypeKind.ARRAY:
            // a byte array is also accepted as one hex string, e.g. a `qinit sign` signature
            if (input && type.element.kind === AbiTypeKind.SCALAR && (type.element.scalar === AbiScalarKind.UINT8 || type.element.scalar === AbiScalarKind.SINT8)) {
                return "(number[] | string)";
            }
            return `${typescriptType(type.element, input)}[]`;
        case AbiTypeKind.BIT_ARRAY:
            return "number[]";
        default:
            return "Uint8Array";
    }
}

function hasOverlappingFields(type: AbiStruct): boolean {
    for (let index = 0; index < type.fields.length; index++) {
        const field = type.fields[index];
        for (let previousIndex = 0; previousIndex < index; previousIndex++) {
            const previous = type.fields[previousIndex];
            if (field.size > 0 && previous.size > 0 && field.offset < previous.offset + previous.size && previous.offset < field.offset + field.size) {
                return true;
            }
        }
    }
    return false;
}

function interfaceSource(name: string, type: AbiType, input = false): string {
    if (type.kind !== AbiTypeKind.STRUCT) {
        return `export type ${name} = ${typescriptType(type, input)};`;
    }
    if (input && hasOverlappingFields(type)) {
        return `export type ${name} = Uint8Array;`;
    }
    if (!type.fields.length) {
        return `export interface ${name} {}`;
    }
    const fields = type.fields.map((field) => `  ${field.name}: ${typescriptType(field.type, input)};`).join("\n");
    return `export interface ${name} {\n${fields}\n}`;
}

function mappedStruct(type: AbiStruct, expression: string): string {
    return `{ ${type.fields.map((field, index) => `${field.name}: ${mapDecodedValue(field.type, `${expression}[${index}]`)}`).join(", ")} }`;
}

function mapDecodedValue(type: AbiType, expression: string): string {
    if (type.kind === AbiTypeKind.STRUCT) {
        return `((s) => (${mappedStruct(type, "s")}))(${expression} as unknown[])`;
    }
    if (type.kind === AbiTypeKind.ARRAY && needsDecodedMapping(type.element)) {
        return `(${expression} as unknown[]).map((element) => ${mapDecodedValue(type.element, "element")})`;
    }

    return `${expression} as ${typescriptType(type)}`;
}

function needsDecodedMapping(type: AbiType): boolean {
    return type.kind === AbiTypeKind.STRUCT || (type.kind === AbiTypeKind.ARRAY && needsDecodedMapping(type.element));
}

function outputMap(type: AbiType): string {
    if (type.kind !== AbiTypeKind.STRUCT) {
        return `return ${mapDecodedValue(type, "r")};`;
    }
    const fields = type.fields;
    if (!fields.length) {
        return "return {};";
    }
    if (fields.length === 1) {
        const field = fields[0];
        return `return { ${field.name}: ${mapDecodedValue(field.type, "r")} };`;
    }

    return `const a = r as unknown[]; return { ${fields.map((field, index) => `${field.name}: ${mapDecodedValue(field.type, `a[${index}]`)}`).join(", ")} };`;
}

function schemaName(entryName: string, entryKind: "function" | "procedure", direction: "input" | "output"): string {
    return `${entryName}_${entryKind}_${direction}_schema`;
}

function outputMapperName(entryName: string): string {
    return `${entryName}_procedure_output_map`;
}

function hasFields(type: AbiType): boolean {
    return type.kind !== AbiTypeKind.STRUCT || type.fields.length > 0;
}

// the generated constants carry literal byte offsets, so a stale client decodes a changed layout at
// the old ones. over the entry shapes only: slot and contract name do not affect decoding.
export function clientIdlDigest(idl: ContractIdl): string {
    const shapes = (entries: ContractIdl["functions"]) => entries.filter((entry) => !entry.notification).map((entry) => [entry.name, entry.inputType, entry.input, entry.output]);
    const described = JSON.stringify({ name: idl.name, functions: shapes(idl.functions), procedures: shapes(idl.procedures) });

    return bytesToHex(k12Sync(new TextEncoder().encode(described)));
}

export function generateClient(idl: ContractIdl, index: number, options?: { runtimeImport?: string }): string {
    for (const entry of [...idl.functions, ...idl.procedures]) {
        const forbidden = forbiddenPublicType(entry.input) ?? forbiddenPublicType(entry.output);
        if (forbidden) {
            throw new Error(`${forbidden} cannot be used in public contract entry '${entry.name}'`);
        }
    }
    // a notification is dispatched by the node with an oracle reply; a client method would only let a user forge one.
    const procedures = idl.procedures.filter((entry) => !entry.notification);

    const lines: string[] = [];

    const idlDigest = clientIdlDigest(idl);

    lines.push(`// AUTO-GENERATED by \`qinit gen\` — typed client for ${idl.name} (slot ${index}). Do not edit.`);
    lines.push(`// Generated from IDL ${idlDigest}. \`qinit deploy\` compares it with what it deploys and says when this file is out of date.`);
    lines.push(`export const QINIT_IDL_DIGEST = ${JSON.stringify(idlDigest)};`);
    const runtimeSymbols = ["DEFAULT_RPC_BASE", "LiteRpc"];
    if (idl.functions.length) runtimeSymbols.push("callFunction");
    if (procedures.length) runtimeSymbols.push("invokeProcedure");

    if (options?.runtimeImport) {
        lines.push(`import { ${runtimeSymbols.join(", ")} } from "${options.runtimeImport}";`);
    } else {
        lines.push(`import { DEFAULT_RPC_BASE, LiteRpc } from "@qinit/core";`);
        const protoSymbols = runtimeSymbols.slice(2);
        if (protoSymbols.length) {
            lines.push(`import { ${protoSymbols.join(", ")} } from "@qinit/proto";`);
        }
    }

    lines.push("");

    for (const entry of idl.functions) {
        lines.push(`const ${schemaName(entry.name, "function", "input")} = ${JSON.stringify(entry.input)} as any;`);
        lines.push(`const ${schemaName(entry.name, "function", "output")} = ${JSON.stringify(entry.output)} as any;`);
    }
    for (const entry of procedures) {
        lines.push(`const ${schemaName(entry.name, "procedure", "input")} = ${JSON.stringify(entry.input)} as any;`);
        lines.push(`const ${schemaName(entry.name, "procedure", "output")} = ${JSON.stringify(entry.output)} as any;`);
    }

    if (procedures.length) {
        // structural copies of the node's trace and fault records: the bundled runtime exports no types.
        lines.push("");
        lines.push(`export type QinitTraceEntry = {`);
        lines.push(`  seq: number;`);
        lines.push(`  tick: number;`);
        lines.push(`  index: number;`);
        lines.push(`  entry: number;`);
        lines.push(`  ok: boolean;`);
        lines.push(`  trap?: string;`);
        lines.push(`  outHex: string;`);
        lines.push(`  logs: { type: number; size: number; hex: string }[];`);
        lines.push(`};`);
        lines.push(`export type QinitFault = { message: string; phase: string; failedTick: number; slot?: number; entry?: number; txId?: string };`);
        lines.push(`type QinitProcedureResult = {`);
        lines.push(`  ok: boolean;`);
        lines.push(`  code?: number;`);
        lines.push(`  message?: string;`);
        lines.push(`  txId?: string;`);
        lines.push(`  tick?: number;`);
        lines.push(`  confirmed?: boolean;`);
        lines.push(`  included?: boolean;`);
        lines.push(`  moneyFlew?: boolean;`);
        lines.push(`  fault?: QinitFault;`);
        lines.push(`  traceEntry?: QinitTraceEntry;`);
        lines.push(`  failedCallees?: QinitTraceEntry[];`);
        lines.push(`  output?: unknown;`);
        lines.push(`  executed?: boolean;`);
        lines.push(`  duplicateTxIds?: string[];`);
        lines.push(`};`);
        lines.push(`export type QinitProcedureOutcome<Output> = Omit<QinitProcedureResult, "output"> & { output?: Output; trap?: string };`);
    }

    lines.push("");

    for (const entry of idl.functions) {
        lines.push(interfaceSource(`${entry.name}_input`, entry.input, true));
        lines.push(interfaceSource(`${entry.name}_output`, entry.output));
    }
    for (const entry of procedures) {
        lines.push(interfaceSource(`${entry.name}_input`, entry.input, true));
        lines.push(interfaceSource(`${entry.name}_output`, entry.output));
    }

    for (const entry of procedures.filter((procedure) => hasFields(procedure.output))) {
        lines.push("");
        lines.push(`function ${outputMapperName(entry.name)}(r: unknown): ${entry.name}_output {`);
        lines.push(`  ${outputMap(entry.output)}`);
        lines.push(`}`);
    }

    lines.push("");
    lines.push(`export interface ${idl.name}Opts { rpc?: LiteRpc; rpcBaseUrl?: string; index?: number; seed?: string; trace?: boolean }`);
    lines.push("");
    lines.push(`export class ${idl.name} {`);
    lines.push(`  rpc: LiteRpc; rpcBaseUrl: string; index: number; seed?: string;`);
    lines.push(`  /** read each procedure's output and trap back from the node's debug trace (dev nodes only) */`);
    lines.push(`  trace: boolean;`);
    lines.push(`  constructor(o: ${idl.name}Opts = {}) {`);
    lines.push(`    this.rpcBaseUrl = o.rpcBaseUrl ?? DEFAULT_RPC_BASE;`);
    lines.push(`    this.rpc = o.rpc ?? new LiteRpc(this.rpcBaseUrl);`);
    lines.push(`    this.index = o.index ?? ${index};`);
    lines.push(`    this.seed = o.seed;`);
    lines.push(`    this.trace = o.trace ?? false;`);
    lines.push(`  }`);

    for (const entry of idl.functions) {
        const inputRequired = hasFields(entry.input);
        const parameter = inputRequired ? `args: ${entry.name}_input` : "";
        const value = inputRequired ? "args" : "{}";
        const inputSchema = schemaName(entry.name, "function", "input");
        const outputSchema = schemaName(entry.name, "function", "output");
        lines.push("");
        lines.push(`  /** read-only */`);
        lines.push(`  async ${entry.name}(${parameter}): Promise<${entry.name}_output> {`);
        lines.push(`    const r = await callFunction(this.rpc, this.index, ${entry.inputType}, { type: ${inputSchema}, value: ${value} }, ${outputSchema});`);
        lines.push(`    ${outputMap(entry.output)}`);
        lines.push(`  }`);
    }

    const optsType = "{ seed?: string; amount?: number | bigint; confirm?: boolean }";
    for (const entry of procedures) {
        const inputRequired = hasFields(entry.input);
        // An empty-input procedure accepts both `Name(opts)` and `Name({}, opts)`: with only `(opts)`, a uniform `Name({}, { amount })` dropped the payment.
        const parameters = inputRequired
            ? `args: ${entry.name}_input, opts: ${optsType} = {}`
            : `argsOrOpts: ${entry.name}_input | ${optsType} = {}, maybeOpts?: ${optsType}`;
        const value = inputRequired ? "args" : "{}";
        const inputSchema = schemaName(entry.name, "procedure", "input");
        const outputSchema = schemaName(entry.name, "procedure", "output");
        lines.push("");
        lines.push(`  /** transaction — auto-confirms (resolves once processed) unless { confirm: false } */`);
        lines.push(`  async ${entry.name}(${parameters}): Promise<QinitProcedureOutcome<${entry.name}_output>> {`);
        if (!inputRequired) {
            lines.push(`    const opts = maybeOpts ?? (argsOrOpts as ${optsType});`);
        }
        lines.push(`    const seed = opts.seed ?? this.seed ?? (await this.rpc.fundedSeed());`);
        lines.push(
            `    if (!seed) throw new Error("${idl.name}.${entry.name}: no signing seed — pass { seed } or construct ${idl.name} with { seed }; this node hands out no funded development seed");`,
        );
        lines.push(`    const ti = (await this.rpc.tickInfo()) as { tick?: number };`);
        lines.push(
            `    const r = await invokeProcedure({ seed, rpcBaseUrl: this.rpcBaseUrl, contractIndex: this.index, procedureId: ${entry.inputType}, amount: opts.amount ?? 0, input: { type: ${inputSchema}, value: ${value} }, tick: (ti.tick ?? 0) + 8, confirm: opts.confirm !== false, trace: this.trace, outputType: ${outputSchema}, rpc: this.rpc }) as QinitProcedureResult;`,
        );
        lines.push(`    return {`);
        lines.push(`      ok: r.ok,`);
        lines.push(`      code: r.code,`);
        lines.push(`      message: r.message,`);
        lines.push(`      txId: r.txId,`);
        lines.push(`      tick: r.tick,`);
        lines.push(`      confirmed: r.confirmed,`);
        lines.push(`      included: r.included,`);
        lines.push(`      moneyFlew: r.moneyFlew,`);
        lines.push(`      fault: r.fault,`);
        lines.push(`      traceEntry: r.traceEntry,`);
        lines.push(`      failedCallees: r.failedCallees,`);
        lines.push(`      executed: r.executed,`);
        lines.push(`      duplicateTxIds: r.duplicateTxIds,`);
        lines.push(`      trap: r.traceEntry?.trap ?? r.failedCallees?.[0]?.trap,`);
        const mappedOutput = hasFields(entry.output) ? `${outputMapperName(entry.name)}(r.output)` : "{}";
        lines.push(`      output: r.output === undefined ? undefined : ${mappedOutput},`);
        lines.push(`    };`);
        lines.push(`  }`);
    }

    lines.push(`}`);
    return lines.join("\n") + "\n";
}
