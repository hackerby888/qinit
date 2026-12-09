import { AstKind, UnsupportedFeature } from "../shared/enums";
import { EMPTY_TEMPLATE_BINDINGS, MethodChooser, ResolvedSourceMethod, TemplateBindings } from "./types";
import type { TypeSpec, FunctionDecl, FunctionTemplateDecl } from "../ast";
import type { ProgramAnalysis } from "./program-analysis";
import { raiseUnsupported } from "./unsupported";

export function methodOwnerNames(programAnalysis: ProgramAnalysis, name: string, seen = new Set<string>()): string[] {
    const bare = name.includes("::") ? name.slice(name.lastIndexOf("::") + 2) : name;
    if (seen.has(bare)) return [];
    seen.add(bare);
    const out = [bare];
    const struct = programAnalysis.structByName(name, EMPTY_TEMPLATE_BINDINGS);
    const directBases = struct?.bases ?? [];
    for (const baseType of directBases) {
        const resolvedBase = programAnalysis.resolveType(baseType, EMPTY_TEMPLATE_BINDINGS);
        const baseName = programAnalysis.baseTemplateName(resolvedBase);
        if (baseName) out.push(...programAnalysis.methodOwnerNames(baseName, seen));
    }
    return out;
}

export function baseTemplateName(type: TypeSpec): string | null {
    if (type.kind === AstKind.NAME) return type.name;
    if (type.kind === AstKind.TEMPLATE_INSTANCE) return type.name;
    return null;
}

export function hasInstanceMethod(programAnalysis: ProgramAnalysis, name: string, methodName: string): boolean {
    return programAnalysis.methodOwnerNames(name).some((owner) => {
        const methods = programAnalysis.templateMethods.get(owner);
        return methods?.has(methodName) || [...(methods?.keys() ?? [])].some((key) => key.startsWith(`${methodName}/`));
    });
}

export function resolveSourceMethodDefinition(
    programAnalysis: ProgramAnalysis,
    ownerTypeName: string,
    ownerTemplateArguments: TypeSpec[],
    methodName: string,
    methodArgumentCount?: number,
    choose?: MethodChooser,
): ResolvedSourceMethod | null {
    const ownerBindings = programAnalysis.bindContainer(ownerTypeName, ownerTemplateArguments);
    const templateInstance = programAnalysis.instantiateTemplate(ownerTypeName, ownerTemplateArguments, EMPTY_TEMPLATE_BINDINGS);
    const inlineMethodCandidates = (templateInstance?.templateDeclaration.members ?? []).filter(
        (member) =>
            (member.kind === AstKind.FUNCTION || member.kind === AstKind.FUNCTION_TEMPLATE) &&
            (member as FunctionDecl | FunctionTemplateDecl).name === methodName &&
            (member as FunctionDecl | FunctionTemplateDecl).body,
    ) as Array<FunctionDecl | FunctionTemplateDecl>;
    const parametersOf = (method: FunctionDecl | FunctionTemplateDecl) => (method.kind === AstKind.FUNCTION_TEMPLATE ? (method.functionParameters ?? []) : method.params);

    const inlineMethod = (member: FunctionDecl | FunctionTemplateDecl): ResolvedSourceMethod => {
        const definition: FunctionTemplateDecl =
            member.kind === AstKind.FUNCTION_TEMPLATE
                ? member
                : {
                      kind: AstKind.FUNCTION_TEMPLATE,
                      name: member.name,
                      params: templateInstance!.templateDeclaration.params,
                      functionParameters: member.params,
                      returnType: member.returnType,
                      body: member.body,
                      isConstexpr: member.isConstexpr,
                      isConst: member.isConst,
                      isStatic: member.isStatic,
                      span: member.span,
                  };

        programAnalysis.namespaceContexts.set(definition, programAnalysis.namespaceContextOf(member));

        return { definition, ownerBindings, requiresMethodTemplateInference: member.kind === AstKind.FUNCTION_TEMPLATE };
    };

    // a body written outside its class template takes the defaults its declaration in the class gives; of several declarations of one count, the one spelling the same parameter types.
    const keptMethod = (definition: FunctionTemplateDecl): ResolvedSourceMethod => {
        const requiresMethodTemplateInference = !programAnalysis.templates.has(ownerTypeName) && definition.params.length > 0;
        const parameters = definition.functionParameters ?? [];
        const spelled = (type: TypeSpec) => programAnalysis.typeKey(programAnalysis.derefType(type));
        const declared = (templateInstance?.templateDeclaration.members ?? []).filter((member): member is FunctionDecl => member.kind === AstKind.FUNCTION && member.name === methodName && member.params.length === parameters.length);
        const methodDeclaration = declared.find((member) => member.params.every((parameter, index) => spelled(parameter.type) === spelled(parameters[index].type))) ?? declared[0];

        if (!methodDeclaration) {
            return { definition, ownerBindings, requiresMethodTemplateInference };
        }

        const definitionWithDefaults: FunctionTemplateDecl = {
            ...definition,
            functionParameters: parameters.map((parameter, index) => ({
                ...parameter,
                defaultValue: parameter.defaultValue ?? methodDeclaration.params[index]?.defaultValue,
            })),
        };

        programAnalysis.namespaceContexts.set(definitionWithDefaults, programAnalysis.namespaceContextOf(definition));

        return { definition: definitionWithDefaults, ownerBindings, requiresMethodTemplateInference };
    };

    let overloaded = false;

    // an overloaded name is settled from every body of that name: the argument count first, then the caller's argument types. A name with one body goes on as it always did.
    if (methodArgumentCount !== undefined) {
        const bodies = methodBodiesOf(programAnalysis, ownerTypeName, ownerBindings, methodName, inlineMethodCandidates, !templateInstance || templateInstance.templateDeclaration === programAnalysis.templateByName(ownerTypeName));

        if (inlineMethodCandidates.length + bodies.length > 1) {
            const viable = [...inlineMethodCandidates.map(inlineMethod), ...bodies.map(keptMethod)].filter((candidate) => {
                const parameters = candidate.definition.functionParameters ?? [];
                const firstDefault = parameters.findIndex((parameter) => parameter.defaultValue !== undefined);

                return methodArgumentCount <= parameters.length && methodArgumentCount >= (firstDefault < 0 ? parameters.length : firstDefault);
            });

            if (viable.length === 1) return viable[0];

            overloaded = viable.length > 1;

            if (overloaded && choose) return { ...choose(viable), overloaded };
        }
    }

    if (templateInstance) {
        let selectedInlineMethod = inlineMethodCandidates[0];

        if (methodArgumentCount !== undefined && inlineMethodCandidates.length > 1) {
            selectedInlineMethod =
                inlineMethodCandidates.find((method) => parametersOf(method).length === methodArgumentCount) ??
                inlineMethodCandidates.find(
                    (method) =>
                        parametersOf(method).length > methodArgumentCount &&
                        parametersOf(method)
                            .slice(methodArgumentCount)
                            .every((parameter) => parameter.defaultValue !== undefined),
                ) ??
                inlineMethodCandidates[0];
        }

        if (selectedInlineMethod) return { ...inlineMethod(selectedInlineMethod), overloaded };
    }

    const specializationKey = programAnalysis.buildMethodSpecializationKey(methodName, methodArgumentCount, ownerTemplateArguments, ownerBindings);
    let definition: FunctionTemplateDecl | undefined;

    const select = (methods: Map<string, FunctionTemplateDecl> | undefined) =>
        (specializationKey ? methods?.get(specializationKey) : undefined) ??
        (methodArgumentCount !== undefined ? methods?.get(`${methodName}/${methodArgumentCount}`) : undefined) ??
        methods?.get(methodName);

    // The class the name resolves to owns the search: structByName applies C++ scoping, so a contract's own class is asked before a qpi type sharing its name.
    const ownerDeclaration = programAnalysis.structByName(ownerTypeName, ownerBindings);
    definition = ownerDeclaration ? select(programAnalysis.methodsByDeclaration.get(ownerDeclaration)) : undefined;

    if (!definition) {
        for (const ownerName of programAnalysis.methodOwnerNames(ownerTypeName)) {
            definition = select(programAnalysis.templateMethods.get(ownerName));

            if (definition) {
                break;
            }
        }
    }

    if (!definition?.body) {
        return null;
    }

    if (programAnalysis.indistinctMethods.has(definition)) raiseUnsupported(programAnalysis, UnsupportedFeature.OVERLOAD_CHOICE, definition.span ?? 0, `${ownerTypeName}::${methodName}`);

    return { ...keptMethod(definition), overloaded };
}

/** The bodies of a method name that are not written inline in the instance's own class template, as C++ name lookup finds them: those of the nearest class that has the name. */
function methodBodiesOf(
    programAnalysis: ProgramAnalysis,
    ownerTypeName: string,
    ownerBindings: TemplateBindings,
    methodName: string,
    inline: Array<FunctionDecl | FunctionTemplateDecl>,
    primary: boolean,
): FunctionTemplateDecl[] {
    // a name the class template has inline hides its bases; only the primary template's own bodies written outside it stand beside the inline ones.
    if (inline.length) return (primary && programAnalysis.methodBodies.get(programAnalysis.methodOwnerNames(ownerTypeName)[0])?.get(methodName)) || [];

    const ownerDeclaration = programAnalysis.structByName(ownerTypeName, ownerBindings);
    const owned = ownerDeclaration ? programAnalysis.methodBodiesByDeclaration.get(ownerDeclaration)?.get(methodName) : undefined;

    if (owned) return owned;

    for (const ownerName of programAnalysis.methodOwnerNames(ownerTypeName)) {
        const kept = programAnalysis.methodBodies.get(ownerName)?.get(methodName);

        if (kept) return kept;
    }

    return [];
}

export function buildMethodSpecializationKey(
    programAnalysis: ProgramAnalysis,
    methodName: string,
    methodArgumentCount: number | undefined,
    ownerTemplateArguments: TypeSpec[],
    ownerBindings: TemplateBindings,
): string | undefined {
    if (methodArgumentCount === undefined || !ownerTemplateArguments[0]) return undefined;
    const firstTemplateArgument = programAnalysis.typeKey(programAnalysis.resolveType(ownerTemplateArguments[0], ownerBindings));
    return `${methodName}/${methodArgumentCount}@${firstTemplateArgument}`;
}
