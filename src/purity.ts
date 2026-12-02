import {Node} from "ts-morph";
import {Rejection} from "./reasons";

const ASSIGNMENT_OPERATORS = new Set([
    "=", "+=", "-=", "*=", "/=", "%=", "**=", "&=", "|=", "^=", "<<=", ">>=", ">>>=", "&&=", "||=", "??=",
]);

const IMPURE_METHOD_NAMES = new Set([
    "push", "pop", "splice", "shift", "unshift", "sort", "reverse", "forEach",
]);

// Why `n` itself is impure, or null. Looks at `n` only, not its children.
function impurityOf(n: Node): Rejection | null {
    if (Node.isAwaitExpression(n)) return {reason: "impure-await", detail: null, node: n};
    if (Node.isThrowStatement(n)) return {reason: "impure-throw", detail: null, node: n};
    if (Node.isNewExpression(n)) return {reason: "impure-new", detail: null, node: n};

    if (Node.isBinaryExpression(n) && ASSIGNMENT_OPERATORS.has(n.getOperatorToken().getText())) {
        // This also catches PropertyAccessExpressions for free
        return {reason: "impure-assignment", detail: null, node: n};
    }

    if (Node.isCallExpression(n)) {
        const callee = n.getExpression();
        if (Node.isPropertyAccessExpression(callee)) {
            const methodName = callee.getName();
            const receiverText = callee.getExpression().getText();
            const isConsoleCall = receiverText === "console" && (methodName === "log" || methodName === "error");
            if (isConsoleCall || IMPURE_METHOD_NAMES.has(methodName)) {
                return {reason: "impure-callee", detail: isConsoleCall ? `console.${methodName}` : methodName, node: n};
            }
        }
    }

    return null;
}

// Every impure node in the subtree, in depth-first source order, with why each is impure. An
// impure node's children are searched too, so `x = new Date()` yields both the assignment and the `new`.
export function findImpurities(node: Node): Rejection[] {
    const hits: Rejection[] = [];

    function visit(n: Node): void {
        const hit = impurityOf(n);
        if (hit !== null) hits.push(hit);
        n.forEachChild(visit);
    }

    visit(node);
    return hits;
}

// The first impure node in depth-first source order (with why it is impure), or null if the subtree is pure.
export function findImpurity(node: Node): Rejection | null {
    return findImpurities(node)[0] ?? null;
}
