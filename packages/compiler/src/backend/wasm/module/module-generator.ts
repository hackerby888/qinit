import "../functions/function-lowering-services";
import type { Declaration, HiddenName, StructDecl } from "../../../ast";
import type { SemanticAnalyzer } from "../../../semantics/semantic-analysis";
import { refuseSharedNames } from "../../../semantics/struct-index";
import { unsupportedError } from "../../../semantics/unsupported";
import { UnsupportedFeature } from "../../../shared/enums";
import { emitModule, type ModuleSpecification } from "../framework";
import { emitFunction, emitHelperFunction } from "../functions/function-emitter";
import type { ContractIdl } from "@qinit/proto/contract-idl";
import { type GeneratedContractMetadata, type LibrarySymbolIndex } from "./library-index";
import { validateCheatCalls } from "./cheat-call-validation";
import { prepareContractModule, type CalleeTranslationUnit } from "./module-analysis";
import { copyProgramDiagnostics, applyGeneratedContractMetadata } from "./module-output";
import { emitRegisteredEntries } from "./registrations";
import { emitMigrationFunction, emitSystemProcedures } from "./system-procedures";
import { buildContractIdl } from "../idl";

export interface ModuleGenerationRequest {
    translationUnit: {
        declarations: Declaration[];
        hidden?: HiddenName[];
    };
    semanticAnalysis: SemanticAnalyzer;
    contractName: string;
    contractSlot: number;
    arenaSize: number;
    libraryIndex?: LibrarySymbolIndex;
    callees?: ContractIdl[];
    calleeStructs?: Map<string, StructDecl>;
    calleeTranslationUnits?: CalleeTranslationUnit[];
    sharedMemoryBase?: number;
    metadataOutput?: GeneratedContractMetadata;
    procedureDeclLines?: Map<string, number>;
}

export function generateWasmModule(request: ModuleGenerationRequest): string {
    // this backend reads a name by its spelling, and no spelling tells this one from the nearer one.
    const hidden = request.translationUnit.hidden?.[0];
    if (hidden) throw unsupportedError(UnsupportedFeature.HIDDEN_FILE_NAME, hidden.span, `::${hidden.name}`);

    const prepared = prepareContractModule({
        translationUnit: request.translationUnit,
        semanticAnalysis: request.semanticAnalysis,
        contractSlot: request.contractSlot,
        libraryIndex: request.libraryIndex,
        callees: request.callees,
        calleeStructs: request.calleeStructs,
        calleeTranslationUnits: request.calleeTranslationUnits,
        procedureDeclLines: request.procedureDeclLines,
    });

    validateCheatCalls(prepared);
    if (prepared.contract) refuseSharedNames(prepared.programAnalysis, prepared.contract);

    const { programAnalysis, contract, stateLayout, layouts, registrations, callables, systemProcedureIndex, contextLayout, lhostAbi } = prepared;
    if (request.metadataOutput) {
        request.metadataOutput.idl = buildContractIdl(prepared, {
            contractName: request.contractName,
            slot: request.contractSlot,
            dependencies: request.metadataOutput.dependencies,
        });
    }

    if (!contract) {
        return emitModule({
            contractSlot: request.contractSlot,
            stateSize: 0,
            arenaSize: request.arenaSize,
            contextLayout,
            entries: [],
            sysprocs: [],
            userFunctionsWat: ";; no contract struct found",
            memBase: request.sharedMemoryBase,
            lhostAbi,
            assetEnumerationRecord: programAnalysis.assetEnumerationRecord,
        });
    }

    const entryEmission = emitRegisteredEntries(contract, registrations, programAnalysis, stateLayout, layouts);
    const userFunctions = [...entryEmission.functionWat];

    const systemProcedureEmission = emitSystemProcedures(programAnalysis, contract, stateLayout, layouts, systemProcedureIndex);
    userFunctions.push(...systemProcedureEmission.functionWat);

    const migrationEmission = emitMigrationFunction(programAnalysis, contract, stateLayout, layouts);

    if (migrationEmission.functionWat) {
        userFunctions.push(migrationEmission.functionWat);
    }

    for (const declaration of callables.privateFunctions) {
        const metadata = programAnalysis.privates.get(declaration.name)!;
        userFunctions.push(
            emitFunction(
                programAnalysis,
                metadata.label,
                declaration,
                stateLayout,
                layouts.resolve(`${declaration.name}_input`),
                layouts.resolve(`${declaration.name}_output`),
                layouts.resolve(`${declaration.name}_locals`),
            ),
        );
    }

    for (const helper of callables.helperFunctions) {
        userFunctions.push(emitHelperFunction(programAnalysis, helper.metadata, helper.declaration, stateLayout));
    }

    userFunctions.push(...programAnalysis.emittedMethodOrder);

    const moduleSpecification: ModuleSpecification = {
        contractSlot: request.contractSlot,
        stateSize: stateLayout.size,
        arenaSize: request.arenaSize,
        contextLayout,
        entries: entryEmission.entries,
        sysprocs: systemProcedureEmission.procedures,
        userFunctionsWat: userFunctions.join("\n"),
        migrate: migrationEmission.specification,
        memBase: request.sharedMemoryBase,
        capabilities: [...programAnalysis.capabilities],
        lhostAbi,
        assetEnumerationRecord: programAnalysis.assetEnumerationRecord,
    };

    applyGeneratedContractMetadata(
        request.metadataOutput,
        stateLayout.size,
        registrations,
        entryEmission.entries,
        systemProcedureEmission.procedures,
        lhostAbi,
    );
    copyProgramDiagnostics(programAnalysis, request.semanticAnalysis);

    return emitModule(moduleSpecification);
}
