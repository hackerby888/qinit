import type { FunctionLoweringServices } from "./function-lowering-contract";
import { registerFunctionLoweringServices } from "./function-lowering-registry";
import { aggOperand, emitValue, lowerValueExpression } from "../expressions/value-expression";
import { allocateScratchSlot, allocateScratchSlotNode, argAddr, initialValueAddress, inPlaceArguments, isAggregate, setLocal, storeInitialValue } from "../memory/memory-operations";
import { emitConstruct, resolveContainerElem } from "../memory/construction";
import { constructorTakes, conversionFunction, writesCopyConstructor } from "../calls/overload-ranking";
import { collectFunctionLocals } from "./local-collector";
import { emitStatement } from "../statements/statement-emitter";
import { allocateTemporaryLocalName, bindPrivateCopies, emitArrayInitializer, emitHelperFunction } from "./function-emitter";
import { askOnly, inspectExpressionAddress, resolveExpressionAddress, resolveLvalue, withHeldLvalue } from "../memory/address-resolution";
import { callNamesObject, promoteInfo, scalarTypeInfo, usualConversion } from "../expressions/conversions";
import { emitU128, isU128Expr, lowerUint128Expression, sourceU128Result } from "../expressions/uint128";
import { classOperandType, operatorBinding, operatorResultType } from "../expressions/operator-overload";
import { emitQpiCall, materializeAssetAddress, materializeSelect } from "../calls/qpi";
import { chooseOverload, emitAggHelperCall, emitHelperCall, lookupHelper, resolveReferenceCall, visibleTemplates } from "../calls/library-call";
import { emitProposalProxyAddr, emitProposalProxyCall, emitProxySiblingCall } from "../calls/proxy";
import { callCompiled, deduceMethodArgumentType, emitAssetIter, emitContainerCall, emitTemplateContainerCall } from "../calls/containers";
import { emitAddress } from "../memory/address-emitter";
import { emitInlineStructMethod, inlineMethodInfo, tryInlineStructMethod } from "./inline-struct-methods";
import { emitCallValueIr } from "../calls/value-call";
import { emitInterContract } from "../calls/inter-contract";
import { emitThisCall } from "../calls/this-call";
import { compileLibraryFunctionInstance } from "../calls/library-function-compiler";
import { emitDiscardedExpression, emitIncrementOrDecrement } from "../expressions/discarded-expression";
import { lowerBinaryExpression } from "../expressions/binary-expression";
import { emitAssignment, narrowLocalValue, newValueTmp, rightSideFirst } from "../expressions/assignment";
import { emitCallStatement } from "../calls/statement-call";
import { emitCompound, emitScratchpadReleases } from "../statements/compound-emitter";

export const FUNCTION_LOWERING_SERVICES: FunctionLoweringServices = {
    aggOperand,
    allocateScratchSlot,
    allocateScratchSlotNode,
    allocateTemporaryLocalName,
    askOnly,
    argAddr,
    bindPrivateCopies,
    initialValueAddress,
    storeInitialValue,
    inPlaceArguments,
    callCompiled,
    callNamesObject,
    collectFunctionLocals,
    compileLibraryFunctionInstance,
    deduceMethodArgumentType,
    emitAddress,
    emitAggHelperCall,
    emitArrayInitializer,
    emitAssetIter,
    emitAssignment,
    rightSideFirst,
    emitCallStatement,
    emitCallValueIr,
    emitCompound,
    emitConstruct,
    constructorTakes,
    writesCopyConstructor,
    conversionFunction,
    emitContainerCall,
    emitDiscardedExpression,
    emitHelperCall,
    emitHelperFunction,
    emitIncrementOrDecrement,
    emitInlineStructMethod,
    emitInterContract,
    emitProposalProxyAddr,
    emitProposalProxyCall,
    emitProxySiblingCall,
    emitQpiCall,
    emitScratchpadReleases,
    emitStatement,
    emitTemplateContainerCall,
    emitThisCall,
    emitU128,
    emitValue,
    inlineMethodInfo,
    inspectExpressionAddress,
    isAggregate,
    isU128Expr,
    classOperandType,
    operatorResultType,
    lookupHelper,
    operatorBinding,
    resolveReferenceCall,
    lowerBinaryExpression,
    lowerUint128Expression,
    lowerValueExpression,
    materializeAssetAddress,
    materializeSelect,
    narrowLocalValue,
    newValueTmp,
    chooseOverload,
    visibleTemplates,
    promoteInfo,
    resolveContainerElem,
    resolveExpressionAddress,
    resolveLvalue,
    scalarTypeInfo,
    setLocal,
    sourceU128Result,
    tryInlineStructMethod,
    usualConversion,
    withHeldLvalue,
};

registerFunctionLoweringServices(FUNCTION_LOWERING_SERVICES);
