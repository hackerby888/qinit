// The enum and log sections of the IDL, both built by walking the user's own declarations.
import { AbiScalarKind, type ContractEnum, type ContractLog } from "@qinit/proto/contract-idl";
import { AstKind } from "../../../shared/enums";
import type { Declaration, EnumDecl, StructDecl, VariableDecl } from "../../../ast";
import { LOG_TERMINATOR_FIELD, LOG_TYPE_FIELD } from "../abi/log-payload";
import type { PreparedContractModule } from "../module/module-analysis";
import { scalarKindForName } from "./scalars";
import type { AbiTypeBuilder } from "./abi-type-builder";
import { collectLogFacts } from "./log-facts";
import { logAmbiguities, type LogCandidate } from "./log-ambiguity";

export function contractEnums(prepared: PreparedContractModule): ContractEnum[] {
    const enums: ContractEnum[] = [];

    for (const declaration of userDeclarations(prepared)) {
        if (declaration.kind !== AstKind.ENUM || !declaration.name) {
            continue;
        }

        const enumDeclaration = declaration as EnumDecl;
        const name = enumDeclaration.name;

        if (!name) {
            continue;
        }
        // Registration followed the alias chain and stored the scalar, so the kind is read from there; an enum nested in a struct is keyed under the struct.
        const scope = prepared.programAnalysis.namespaceContextOf(enumDeclaration).sourceNamespace;
        const key = `${enumDeclaration.scopePath ?? (scope ? `${scope}::` : "")}${name}`;
        const stored = prepared.programAnalysis.enumUnderlying.get(key) ?? prepared.programAnalysis.enumUnderlying.get(name);
        const underlyingName = stored?.kind === AstKind.NAME ? stored.name : "sint32";
        const underlying = scalarKindForName(underlyingName) ?? AbiScalarKind.SINT32;
        const members = enumMembers(prepared, key, enumDeclaration);
        if (!members) continue;

        enums.push({
            name,
            underlying,
            members,
        });
    }

    return enums;
}

// null for an enum of a template whose values only an instance gives: it has no one table to print from.
function enumMembers(prepared: PreparedContractModule, key: string, declaration: EnumDecl): Record<string, string> | null {
    const members: Record<string, string> = {};

    for (const member of declaration.members) {
        let value: bigint | null;
        try {
            value = prepared.programAnalysis.resolveConst(`${key}::${member.name}`) ?? prepared.programAnalysis.resolveConst(member.name);
        } catch {
            return null;
        }

        if (value !== null) members[value.toString()] = member.name;
    }

    return members;
}

export function contractLogs(prepared: PreparedContractModule, builder: AbiTypeBuilder): ContractLog[] {
    const logs: ContractLog[] = [];
    const candidates: LogCandidate[] = [];
    const facts = collectLogFacts(prepared);

    for (const declaration of userDeclarations(prepared)) {
        if (declaration.kind !== AstKind.STRUCT || !declaration.name) {
            continue;
        }

        const struct = declaration as StructDecl;
        const terminatorIndex = struct.members.findIndex(
            (member) => member.kind === AstKind.VARIABLE && (member as VariableDecl).name === LOG_TERMINATOR_FIELD,
        );

        if (terminatorIndex < 0) {
            continue;
        }

        const fullLayout = prepared.programAnalysis.layoutOf(struct);
        const terminator = fullLayout.fields.get(LOG_TERMINATOR_FIELD);

        if (!terminator) {
            continue;
        }

        const fields = new Map([...fullLayout.fields].filter(([name]) => name !== LOG_TERMINATOR_FIELD));
        const align = fields.size === 0 ? 1 : Math.max(...[...fields.values()].map((field) => prepared.programAnalysis.alignOfType(field.type)));
        // a set is emitted only when every write or call feeding it was traced; a decoder treats a missing set as "any".
        const recorded = facts.structs.get(struct.name);
        const types = facts.untracedTypeWrite === undefined ? recorded?.types : null;
        const severities = facts.untracedLog === undefined ? recorded?.severities : null;
        const typeField = fields.get(LOG_TYPE_FIELD);

        candidates.push({
            name: struct.name,
            loggedSize: terminator.offset,
            typeField: typeField ? { offset: typeField.offset, size: typeField.size } : null,
            types: types ?? null,
            severities: severities ?? null,
            line: struct.span.line,
        });
        logs.push({
            name: struct.name,
            type: builder.namedStruct(
                struct.name,
                {
                    size: terminator.offset,
                    align,
                    fields,
                },
                true,
                struct,
            ),
            ...(types?.size ? { types: [...types].map(Number).sort((left, right) => left - right) } : {}),
            ...(severities?.size ? { severities: [...severities].sort((left, right) => left - right) } : {}),
        });
    }

    // advisory, not fidelity: core's own contracts ship such pairs and must keep compiling; the build gate hardens it for user contracts
    for (const ambiguity of logAmbiguities(candidates, facts.untracedTypeWrite)) {
        prepared.programAnalysis.advise(ambiguity.message, ambiguity.line);
    }

    return logs;
}

function userDeclarations(prepared: PreparedContractModule): Declaration[] {
    const declarations: Declaration[] = [];
    const seen = new Set<Declaration>();

    const visit = (items: Declaration[]): void => {
        for (const declaration of items) {
            if (seen.has(declaration)) {
                continue;
            }

            seen.add(declaration);
            declarations.push(declaration);

            if (
                declaration.kind === AstKind.STRUCT ||
                declaration.kind === AstKind.NAMESPACE ||
                declaration.kind === AstKind.EXTERN_BLOCK ||
                declaration.kind === AstKind.CLASS_TEMPLATE
            ) {
                const children = (
                    "members" in declaration ? declaration.members : "body" in declaration && Array.isArray(declaration.body) ? declaration.body : []
                ) as Declaration[];
                visit(children);
            }
        }
    };

    visit(prepared.declarations);
    return declarations;
}
