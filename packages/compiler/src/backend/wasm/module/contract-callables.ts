import { AstKind, WatNodeType, type WatValueType } from "../../../shared/enums";
import { declaredConst, returnedBinding, takenAs, writesThroughAParameter } from "../memory/reference-arguments";
import type { ProgramAnalysis } from "../../../semantics/program-analysis";
import type { FunctionDecl, StructDecl } from "../../../ast";
import type { CompiledHelperMetadata } from "../types";
import { isQpiContextParam } from "../qpi-names";

export interface HelperFunctionDescriptor {
    declaration: FunctionDecl;
    metadata: CompiledHelperMetadata;
}

export interface ContractCallableCatalog {
    helperFunctions: HelperFunctionDescriptor[];
    privateFunctions: FunctionDecl[];
}

export function registerContractCallables(
    programAnalysis: ProgramAnalysis,
    contract: StructDecl,
    entryNames: ReadonlySet<string>,
    systemProcedureIds: ReadonlyMap<string, number>,
): ContractCallableCatalog {
    const helperFunctions: HelperFunctionDescriptor[] = [];
    const privateFunctions: FunctionDecl[] = [];

    for (const member of contract.members) {
        if (member.kind !== AstKind.FUNCTION) {
            continue;
        }

        const declaration = member as FunctionDecl;

        if (!isCallableCandidate(declaration, contract, entryNames, systemProcedureIds)) {
            continue;
        }

        if (isQpiContextParam(declaration.params[0])) {
            registerPrivateFunction(programAnalysis, declaration, privateFunctions);
            continue;
        }

        helperFunctions.push({
            declaration,
            metadata: registerHelperFunction(programAnalysis, declaration),
        });
    }

    return {
        helperFunctions,
        privateFunctions,
    };
}

function isCallableCandidate(
    declaration: FunctionDecl,
    contract: StructDecl,
    entryNames: ReadonlySet<string>,
    systemProcedureIds: ReadonlyMap<string, number>,
): boolean {
    if (!declaration.body) {
        return false;
    }

    if (entryNames.has(declaration.name) || systemProcedureIds.has(declaration.name) || declaration.name === "__impl_migrate") {
        return false;
    }

    return !(declaration.name === "__registerUserFunctionsAndProcedures" || declaration.name.includes("operator") || declaration.name === contract.name);
}

function registerPrivateFunction(programAnalysis: ProgramAnalysis, declaration: FunctionDecl, privateFunctions: FunctionDecl[]): void {
    const localsDeclaration = programAnalysis["nested"].get(`${declaration.name}_locals`);

    programAnalysis.privates.set(declaration.name, {
        label: `$priv_${declaration.name}`,
        localsSize: localsDeclaration ? programAnalysis.layoutOf(localsDeclaration).size : 0,
    });

    privateFunctions.push(declaration);
}

function registerHelperFunction(programAnalysis: ProgramAnalysis, declaration: FunctionDecl): CompiledHelperMetadata {
    const keepsConstAddresses = writesThroughAParameter(declaration.params);
    const parameters = declaration.params.map((parameter) => {
        const taken = takenAs(programAnalysis, parameter.type);
        // a reference to a const pointer is taken as one to a pointer: by where the pointer is kept.
        const isConstReference = taken.kind !== AstKind.REFERENCE && parameter.type.kind === AstKind.REFERENCE && parameter.type.referentType?.kind === AstKind.CONST;
        const isPointerOrMutableReference = (parameter.type.kind === AstKind.REFERENCE && !isConstReference) || parameter.type.kind === AstKind.POINTER;
        const isAggregate = programAnalysis.isAggregateType(parameter.type);
        const readOnlyRef = isConstReference && !isAggregate && keepsConstAddresses;
        const isAddress = isPointerOrMutableReference || isAggregate || readOnlyRef;
        const isByValueAggregate = isAddress && parameter.type.kind !== AstKind.REFERENCE && parameter.type.kind !== AstKind.POINTER;
        const wasmType: WatValueType = isAddress ? WatNodeType.I32 : WatNodeType.I64;

        return {
            name: parameter.name,
            wasmType,
            isAddr: isAddress,
            type: taken,
            declared: parameter.type,
            byValAgg: isByValueAggregate,
            readOnlyRef,
            readOnly: declaredConst(parameter.name, parameter.type),
            defaultValue: parameter.defaultValue,
        };
    });

    const returnsVoid = programAnalysis.isVoidType(declaration.returnType);
    const aggregateReturnSize =
        !returnsVoid && programAnalysis.isAggregateType(declaration.returnType)
            ? programAnalysis.sizeOfType(programAnalysis.derefType(declaration.returnType))
            : undefined;

    const overloads = programAnalysis.helperOverloads.get(declaration.name) ?? [];
    const label = overloads.length === 0 ? `$h_${declaration.name}` : `$h_${declaration.name}__ov${overloads.length}`;
    const namespaceContext = programAnalysis.namespaceContextOf(declaration);

    const metadata: CompiledHelperMetadata = {
        label,
        params: parameters,
        retIsValue: !returnsVoid && !aggregateReturnSize,
        retAgg: aggregateReturnSize,
        retRef: returnedBinding(programAnalysis, declaration.returnType, programAnalysis.derefType(declaration.returnType)),
        retType: returnsVoid ? undefined : programAnalysis.derefType(declaration.returnType),
        sourceNamespace: namespaceContext.sourceNamespace,
        usingNamespaces: namespaceContext.usingNamespaces,
    };

    overloads.push(metadata);
    programAnalysis.helperOverloads.set(declaration.name, overloads);

    if (overloads.length === 1) {
        programAnalysis.helpers.set(declaration.name, metadata);
    }

    return metadata;
}
