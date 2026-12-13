import { AstKind, BinaryOp, WatNodeType } from "../../../shared/enums";
import { FunctionEmissionContext } from "../types";
import type { Expression } from "../../../ast";
import * as watIr from "../wat-ir";
import { pointeeOf } from "../memory/reference-arguments";
import { classOperandName, isM256Operand, tryLowerOverloadedOperator } from "./operator-overload";
import { evalIntegralConst } from "../../../frontend/validation/validation-helpers";

// Byte-wise intrinsics stand in for m256.h's operators when an operand is known m256i or neither type infers; a class we did resolve must declare the operator.
function usesByteEquality(context: FunctionEmissionContext, left: Expression, right: Expression): boolean {
    if (isM256Operand(context, left) || isM256Operand(context, right)) {
        return true;
    }

    return classOperandName(context, left) === null && classOperandName(context, right) === null;
}

const COMPARISON_OPERATORS: ReadonlySet<string> = new Set([
    BinaryOp.EQUAL,
    BinaryOp.NOT_EQUAL,
    BinaryOp.LESS_THAN,
    BinaryOp.GREATER_THAN,
    BinaryOp.LESS_THAN_OR_EQUAL,
    BinaryOp.GREATER_THAN_OR_EQUAL,
]);

// a pointer moves by whole objects, and two pointers are that many objects apart: an address is counted in bytes.
function lowerPointerArithmetic(context: FunctionEmissionContext, expression: Expression & { kind: AstKind.BINARY_OP }): watIr.WatNode | null {
    const left = pointeeOf(context, expression.left);
    const right = pointeeOf(context, expression.right);
    const pointee = left ?? right;

    if (!pointee) {
        return null;
    }

    const size = watIr.i64Constant(context.programAnalysis.sizeOfType(pointee, context.thisBind));
    const leftValue = context.lowering.lowerValueExpression(context, expression.left);
    const rightValue = context.lowering.lowerValueExpression(context, expression.right);

    if (left && right) {
        return watIr.operation("i64.div_s", watIr.operation("i64.sub", leftValue, rightValue), size);
    }

    const operator = expression.operator === BinaryOp.ADD ? "i64.add" : "i64.sub";
    return left ? watIr.operation(operator, leftValue, watIr.operation("i64.mul", rightValue, size)) : watIr.operation(operator, watIr.operation("i64.mul", leftValue, size), rightValue);
}

export function lowerBinaryExpression(
    context: FunctionEmissionContext,
    expression: Expression & {
        kind: AstKind.BINARY_OP;
    },
): watIr.WatNode {
    // Whatever the class declared wins, for every operator, the same way C++ resolves it.
    const overloaded = tryLowerOverloadedOperator(context, `operator${expression.operator}`, expression.left, expression.right);
    if (overloaded) return overloaded;
    if (expression.operator === BinaryOp.ADD || expression.operator === BinaryOp.SUBTRACT) {
        const moved = lowerPointerArithmetic(context, expression);
        if (moved) return moved;
    }
    // m256i's own operator== is written in x86 intrinsics, so byte equality substitutes: the intrinsic body compares all 32 bytes, so they agree.
    if (expression.operator === BinaryOp.EQUAL || expression.operator === BinaryOp.NOT_EQUAL) {
        const substitutes = usesByteEquality(context, expression.left, expression.right);
        const la = substitutes ? context.lowering.aggOperand(context, expression.left) : null;
        const ra = substitutes ? context.lowering.aggOperand(context, expression.right) : null;
        if (la && ra) {
            const eq = watIr.functionCall(
                "$memeq",
                watIr.rawWatNode(la.addr, WatNodeType.I32, "lvalue address channel"),
                watIr.rawWatNode(ra.addr, WatNodeType.I32, "lvalue address channel"),
                watIr.i32Constant(Math.min(la.size, ra.size)),
            );
            return expression.operator === BinaryOp.EQUAL
                ? watIr.operation("i64.extend_i32_u", eq)
                : watIr.operation("i64.extend_i32_u", watIr.operation("i32.eqz", eq));
        }
    }
    // id/m256i ordering is a 256-bit lexicographic compare of 4 u64 limbs.
    if (
        expression.operator === BinaryOp.LESS_THAN ||
        expression.operator === BinaryOp.GREATER_THAN ||
        expression.operator === BinaryOp.LESS_THAN_OR_EQUAL ||
        expression.operator === BinaryOp.GREATER_THAN_OR_EQUAL
    ) {
        const substitutes = usesByteEquality(context, expression.left, expression.right);
        const la = substitutes ? context.lowering.aggOperand(context, expression.left) : null;
        const ra = substitutes ? context.lowering.aggOperand(context, expression.right) : null;
        if (la && ra && la.size === 32 && ra.size === 32) {
            const leftAddressAndSize = (
                left: {
                    addr: string;
                },
                right: {
                    addr: string;
                },
            ) =>
                watIr.functionCall(
                    "$m256_lt",
                    watIr.rawWatNode(left.addr, WatNodeType.I32, "lvalue address channel"),
                    watIr.rawWatNode(right.addr, WatNodeType.I32, "lvalue address channel"),
                );
            if (expression.operator === BinaryOp.LESS_THAN) return watIr.operation("i64.extend_i32_u", leftAddressAndSize(la, ra));
            if (expression.operator === BinaryOp.GREATER_THAN) return watIr.operation("i64.extend_i32_u", leftAddressAndSize(ra, la));
            if (expression.operator === BinaryOp.LESS_THAN_OR_EQUAL) {
                return watIr.operation("i64.extend_i32_u", watIr.operation("i32.eqz", leftAddressAndSize(ra, la)));
            }
            return watIr.operation("i64.extend_i32_u", watIr.operation("i32.eqz", leftAddressAndSize(la, ra)));
        }
    }
    // A class operand that reached here has no candidate: report the C++ error rather than fail as an unreadable aggregate deeper in the generic path.
    if (COMPARISON_OPERATORS.has(expression.operator)) {
        const operandClass = classOperandName(context, expression.left) ?? classOperandName(context, expression.right);

        if (operandClass) {
            context.programAnalysis.error(`no viable operator${expression.operator} for '${operandClass}'`, expression.span);
            return watIr.i64Constant(0);
        }
    }

    // Preserve C++ short-circuit evaluation for logical operators.
    if (expression.operator === BinaryOp.LOGICAL_AND || expression.operator === BinaryOp.LOGICAL_OR) {
        const lb = watIr.operation("i64.ne", watIr.i64Constant(0), context.lowering.lowerValueExpression(context, expression.left));
        const saved = context.lines;
        context.lines = [];
        const rExpr = context.lowering.lowerValueExpression(context, expression.right);
        const rLines = context.lines;
        context.lines = saved;
        const rb = watIr.operation("i64.ne", watIr.i64Constant(0), rExpr);
        if (rLines.length === 0) {
            return expression.operator === BinaryOp.LOGICAL_OR
                ? watIr.rawWatNode(
                      `(i64.extend_i32_u (if (result i32) ${watIr.serializeWatNode(lb)} (then (i32.const 1)) (else ${watIr.serializeWatNode(rb)})))`,
                      WatNodeType.I64,
                      "inline if-expression",
                  )
                : watIr.rawWatNode(
                      `(i64.extend_i32_u (if (result i32) ${watIr.serializeWatNode(lb)} (then ${watIr.serializeWatNode(rb)}) (else (i32.const 0))))`,
                      WatNodeType.I64,
                      "inline if-expression",
                  );
        }
        const temporaryLocalName = context.lowering.allocateTemporaryLocalName(context);
        const rBranch = [...rLines, `      (local.set $${temporaryLocalName} ${watIr.serializeWatNode(rb)})`].join("\n");
        if (expression.operator === BinaryOp.LOGICAL_OR) {
            context.lines.push(`    (if ${watIr.serializeWatNode(lb)} (then (local.set $${temporaryLocalName} (i32.const 1))) (else\n${rBranch}\n    ))`);
        } else {
            context.lines.push(`    (if ${watIr.serializeWatNode(lb)} (then\n${rBranch}\n    ) (else (local.set $${temporaryLocalName} (i32.const 0))))`);
        }
        return watIr.operation("i64.extend_i32_u", watIr.localGet(temporaryLocalName, WatNodeType.I32));
    }
    const valueNode = context.lowering.lowerValueExpression(context, expression.left);
    const valueNodeCandidate = context.lowering.lowerValueExpression(context, expression.right);
    // Apply usual arithmetic conversions and wrap 32-bit results.
    const cv = context.lowering.usualConversion(context, expression.left, expression.right);
    const unsigned = cv.unsigned;
    const li = context.lowering.promoteInfo(context, expression.left);
    const wrapL = (count: watIr.WatNode, active: boolean) => (active ? watIr.operation("i64.and", count, watIr.i64Constant("0xffffffff")) : count);
    const wrapS = (count: watIr.WatNode, active: boolean) => (active ? watIr.operation("i64.extend32_s", count) : count);
    const wrap32 = unsigned && cv.width === 4;
    const swrap32 = !unsigned && cv.width === 4;
    const shiftCount = (count: watIr.WatNode) => (li.width === 4 ? watIr.operation("i64.and", count, watIr.i64Constant(31)) : count);
    // The count is a constant when the lowering already folded it, or when the expression as written
    // evaluates to one — a negative literal reaches here as a negate node, not a folded constant.
    const constantShiftCount = (): bigint | null => {
        if (valueNodeCandidate.k === watIr.WatNodeKind.CONST) return BigInt(valueNodeCandidate.lit);
        return evalIntegralConst(expression.right);
    };
    // A constant shift count outside [0, width) is undefined in C++, and clang's codegen answers 0 for
    // every spelling of it. A runtime count keeps wasm's masking, which is what clang emits for it too.
    const foldedOutOfRangeShift = (): watIr.WatNode | null => {
        const count = constantShiftCount();
        if (count === null) return null;
        const bits = BigInt(li.width * 8);
        if (count >= 0n && count < bits) return null;
        return watIr.i64Constant(0);
    };
    // Signed-to-unsigned 32-bit converts by sign extension rules, so / and % follow unsigned arithmetic semantics.
    const toU32 = (count: watIr.WatNode, expression: Expression) => {
        if (!wrap32) {
            return count;
        }
        const pi = context.lowering.promoteInfo(context, expression);
        return pi.width === 4 && !pi.unsigned ? watIr.operation("i64.and", count, watIr.i64Constant("0xffffffff")) : count;
    };
    const lc = toU32(valueNode, expression.left);
    const rc = toU32(valueNodeCandidate, expression.right);
    const cmp = (operator: string) => watIr.operation("i64.extend_i32_u", watIr.operation(operator, lc, rc));
    switch (expression.operator) {
        case BinaryOp.ADD:
            return wrapS(wrapL(watIr.operation("i64.add", valueNode, valueNodeCandidate), wrap32), swrap32);
        case BinaryOp.SUBTRACT:
            return wrapS(wrapL(watIr.operation("i64.sub", valueNode, valueNodeCandidate), wrap32), swrap32);
        case BinaryOp.MULTIPLY:
            return wrapS(wrapL(watIr.operation("i64.mul", valueNode, valueNodeCandidate), wrap32), swrap32);
        // wasm's i32.div_s traps when the quotient is not representable (INT32_MIN / -1) and i64.div_s
        // cannot reach that state, so widening first turns a trap into a wrapped value.
        case BinaryOp.DIVIDE:
            if (!unsigned && cv.width === 4) {
                return watIr.operation("i64.extend_i32_s", watIr.operation("i32.div_s", watIr.operation("i32.wrap_i64", lc), watIr.operation("i32.wrap_i64", rc)));
            }
            return watIr.operation(unsigned ? "i64.div_u" : "i64.div_s", lc, rc);
        case BinaryOp.MODULO:
            if (!unsigned && cv.width === 4) {
                return watIr.operation("i64.extend_i32_s", watIr.operation("i32.rem_s", watIr.operation("i32.wrap_i64", lc), watIr.operation("i32.wrap_i64", rc)));
            }
            return watIr.operation(unsigned ? "i64.rem_u" : "i64.rem_s", lc, rc);
        case BinaryOp.SHIFT_LEFT: {
            const foldedLeft = foldedOutOfRangeShift();
            if (foldedLeft) return foldedLeft;
            const sh = watIr.operation("i64.shl", valueNode, shiftCount(valueNodeCandidate));
            return li.width === 4 ? (li.unsigned ? wrapL(sh, true) : wrapS(sh, true)) : sh;
        }
        // Signed right-shift is arithmetic in C++ — zero-filling a negative sint64 silently corrupts it.
        case BinaryOp.SHIFT_RIGHT: {
            const foldedRight = foldedOutOfRangeShift();
            if (foldedRight) return foldedRight;
            return watIr.operation(li.unsigned ? "i64.shr_u" : "i64.shr_s", valueNode, shiftCount(valueNodeCandidate));
        }
        case BinaryOp.BITWISE_AND:
            return watIr.operation("i64.and", valueNode, valueNodeCandidate);
        case BinaryOp.BITWISE_OR:
            return wrapL(watIr.operation("i64.or", valueNode, valueNodeCandidate), wrap32);
        case BinaryOp.BITWISE_XOR:
            return wrapL(watIr.operation("i64.xor", valueNode, valueNodeCandidate), wrap32);
        case BinaryOp.EQUAL:
            return cmp("i64.eq");
        case BinaryOp.NOT_EQUAL:
            return cmp("i64.ne");
        case BinaryOp.LESS_THAN:
            return cmp(unsigned ? "i64.lt_u" : "i64.lt_s");
        case BinaryOp.GREATER_THAN:
            return cmp(unsigned ? "i64.gt_u" : "i64.gt_s");
        case BinaryOp.LESS_THAN_OR_EQUAL:
            return cmp(unsigned ? "i64.le_u" : "i64.le_s");
        case BinaryOp.GREATER_THAN_OR_EQUAL:
            return cmp(unsigned ? "i64.ge_u" : "i64.ge_s");
        default:
            return watIr.i64Constant(0);
    }
}
