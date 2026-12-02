import {Node, SyntaxKind, Statement, VariableStatement, VariableDeclarationKind, SourceFile, IfStatement, ParameterDeclaration, ts} from "ts-morph"
import {Scope, lookup, pushParams} from "./scope"
import {findImpurities} from "./purity"
import {ReasonCode, Rejection} from "./reasons"

// Every rejection recorded since the last explainProgram call. No caller recovers from a child's null,
// so each of these is on its own enough to drop the whole program.
let rejections: Rejection[] = [];

// Records why `node` can't be encoded and returns null. The same reason on the same node is
// recorded once (nested purity gates both see an impurity inside a closure); the same node under
// two different reasons is kept.
function reject(reason: ReasonCode, node: Node, detail: string | null = null): null {
    if (!rejections.some((r) => r.reason === reason && r.node.compilerNode === node.compilerNode)) {
        rejections.push({reason, detail, node});
    }
    return null;
}

export type ProgramResult = {term: string; rejections: []} | {term: null; rejections: Rejection[]};

// convertProgram plus every reason it returned null, in source order (ties keep recording order).
// A null term with no rejections means some null site forgot to call `reject` - an extractor bug,
// reported upstream as "unrecorded".
export function explainProgram(sourceFile: SourceFile): ProgramResult {
    rejections = [];
    const term = convertProgram(sourceFile);
    if (term !== null) return {term, rejections: []};
    const sorted = [...rejections].sort((a, b) => a.node.getStart() - b.node.getStart());
    return {term: null, rejections: sorted};
}

const ARRAY_OPS: Record<string, string> = {
    map: "array_map",
    filter: "array_filter",
    flatMap: "array_flatMap",
    find: "array_find",
    some: "array_some",
    every: "array_every",
    // reduce is handled separately
};

function isArrayLikeReceiver(type: ReturnType<Node["getType"]>): boolean {
    // Ownership test for the array-method branch. Widened beyond plain `.isArray()` so tuple
    // and union-of-array receivers are still claimed (and correctly dropped on a call-shape
    // mismatch) rather than falling through to a second `app` encoding of the same call. The
    // *encoding* path below still requires `.isArray()` exactly as before — this only affects
    // who owns the call, not which receivers get `array_*` operators (see extractor-design-decisions.md).
    if (type.isArray() || type.isTuple()) return true;
    if (type.isUnion()) return type.getUnionTypes().some((t) => t.isArray() || t.isTuple());
    return false;
}

function paramReason(param: ParameterDeclaration): ReasonCode | null {
    // Destructuring, rest, and defaulted params have no plain binder, so there's no way to encode them yet.
    if (!Node.isIdentifier(param.getNameNode())) return "destructuring-param"; // object, array, and renamed patterns
    if (param.isRestParameter()) return "rest-param";
    if (param.getInitializer() !== undefined) return "default-param";
    return null;
}

function statementReason(stmt: Statement): {reason: ReasonCode; detail: string | null} {
    if (Node.isForStatement(stmt) || Node.isForInStatement(stmt) || Node.isForOfStatement(stmt)) return {reason: "for-loop", detail: null};
    if (Node.isWhileStatement(stmt) || Node.isDoStatement(stmt)) return {reason: "while-loop", detail: null};
    if (Node.isFunctionDeclaration(stmt)) return {reason: "function-decl", detail: null};
    if (Node.isClassDeclaration(stmt)) return {reason: "class-decl", detail: null};
    if (Node.isEnumDeclaration(stmt)) return {reason: "enum-decl", detail: null};
    if (Node.isModuleDeclaration(stmt)) return {reason: "namespace-decl", detail: null};
    if (Node.isSwitchStatement(stmt)) return {reason: "switch-stmt", detail: null};
    if (Node.isTryStatement(stmt)) return {reason: "try-stmt", detail: null};
    return {reason: "unsupported-statement", detail: stmt.getKindName()};
}

function reachableStatements(statements: Statement[]): Statement[] {
    const returnIndex = statements.findIndex((s) => Node.isReturnStatement(s));
    return returnIndex === -1 ? statements : statements.slice(0, returnIndex + 1);
}

// TS_CODEC_ALLOW_IMPURE=1 skips the purity gate, so impure code falls through
// to the encoder's ordinary rejections instead. Purity gating is enabled by default.
function purityGateEnabled(): boolean {
    return process.env.TS_CODEC_ALLOW_IMPURE !== "1";
}

// Every impurity in the reachable statements, in source order; empty when the gate is disabled.
function blockImpurities(statements: Statement[]): Rejection[] {
    if (!purityGateEnabled()) return [];
    return reachableStatements(statements).flatMap(statementImpurities);
}

function statementImpurities(stmt: Statement): Rejection[] {
    if (!Node.isIfStatement(stmt)) return findImpurities(stmt);

    const thenStmt = stmt.getThenStatement();
    if (!Node.isBlock(thenStmt)) return findImpurities(stmt); // braceless then — conversion rejects it anyway

    const hits = [...findImpurities(stmt.getExpression()), ...blockImpurities(thenStmt.getStatements())];

    const elseStmt = stmt.getElseStatement();
    if (elseStmt === undefined) return hits;
    if (Node.isIfStatement(elseStmt)) return [...hits, ...statementImpurities(elseStmt)];
    if (Node.isBlock(elseStmt)) return [...hits, ...blockImpurities(elseStmt.getStatements())];
    return [...hits, ...findImpurities(elseStmt)]; // braceless else — conversion rejects it anyway
}

// Records every hit; true if there was any.
function rejectAll(hits: Rejection[]): boolean {
    for (const hit of hits) reject(hit.reason, hit.node, hit.detail);
    return hits.length > 0;
}

// The names a binder introduces: one for an identifier, every identifier in a destructuring pattern.
// Used to keep scope consistent after a rejected binder, so later uses of those names still resolve as bound.
function boundNames(name: Node): string[] {
    if (Node.isIdentifier(name)) return [name.getText()];
    return name.getDescendantsOfKind(SyntaxKind.BindingElement)
        .map((element) => element.getNameNode())
        .filter((n) => Node.isIdentifier(n))
        .map((n) => n.getText());
}

function convertElseBranch(stmt: Statement | undefined, scope: Scope): string | null {
    if (stmt === undefined) return "pass"; // no else clause

    if (Node.isIfStatement(stmt)) return convertIfStatement(stmt, scope); // else if

    if (Node.isBlock(stmt)) return convertBlockStatements(stmt.getStatements(), scope);

    // braceless else (e.g. `else foo();`) not supported; still checked as a one-statement block for further reasons
    reject("braceless-else", stmt);
    convertBlockStatements([stmt], scope);
    return null;
}

function convertIfStatement(stmt: IfStatement, scope: Scope): string | null {
    let failed = false;

    const condNode = stmt.getExpression();
    const condType = condNode.getType();
    if (!condType.isBoolean() && !condType.isBooleanLiteral()) {
        reject("non-boolean-if-condition", condNode); // non-boolean (incl. unions) — don't guess a truthiness coercion
        failed = true;
    }

    const cond = convert(condNode, scope);

    const thenStmt = stmt.getThenStatement();
    let thenChain: string | null;
    if (Node.isBlock(thenStmt)) {
        thenChain = convertBlockStatements(thenStmt.getStatements(), scope);
    } else {
        // braceless then (e.g. `if (c) foo();`) not supported; still checked as a one-statement block for further reasons
        reject("braceless-then", thenStmt);
        convertBlockStatements([thenStmt], scope);
        thenChain = null;
    }

    const elseChain = convertElseBranch(stmt.getElseStatement(), scope);

    if (failed || cond === null || thenChain === null || elseChain === null) return null;
    return `(if ${cond} ${thenChain} ${elseChain})`;
}

// `const a = e1, b = e2; rest` is sugar for `const a = e1; const b = e2; rest`: one `define` value per
// declarator, plus the scope after all of them are bound.
function convertDeclarations(stmt: VariableStatement, scope: Scope): {values: string[]; scope: Scope; failed: boolean} {
    let failed = false;

    if (stmt.getDeclarationKind() === VariableDeclarationKind.Var) {
        reject("var-decl", stmt); // var not supported; its declarators are still checked as if it were let
        failed = true;
    }

    const values: string[] = [];
    for (const declaration of stmt.getDeclarations()) {
        const nameNode = declaration.getNameNode();
        const initializer = declaration.getInitializer();

        if (!Node.isIdentifier(nameNode)) {
            reject("destructuring-decl", nameNode); // destructuring not supported
            failed = true;
            if (initializer !== undefined) convert(initializer, scope);
            scope = pushParams(boundNames(nameNode), scope);
            continue;
        }

        if (initializer === undefined) {
            reject("uninitialized-decl", declaration); // no value to bind
            failed = true;
            scope = pushParams([nameNode.getText()], scope);
            continue;
        }

        const value = convert(initializer, scope);
        if (value === null) failed = true;
        else values.push(value);
        scope = pushParams([nameNode.getText()], scope);
    }

    return {values, scope, failed};
}

// A block is a right-nested chain: `(seq e rest)` / `(define v rest)` around a tail of `pass`,
// `(return e)` or a final `if`. Built in a loop rather than by recursing on the rest of the block,
// so a long block cannot overflow the stack. Every statement is checked even after one fails.
function convertBlockStatements(statements: Statement[], scope: Scope): string | null {
    const openers: string[] = []; // "(seq e" / "(define v", each closed by one ")" after the tail
    let tail: string | null = "pass"; // ran out of statements — no explicit return
    let failed = false;

    for (let index = 0; index < statements.length; index++) {
        const stmt = statements[index];

        if (Node.isReturnStatement(stmt)) {
            // Terminal unconditionally: the only other source of control transfer is `if`, whose
            // branches recurse through this same function — so anything textually after a `return`
            // is provably unreachable, dropped here rather than converted, regardless of what (if
            // anything) follows in `statements`.
            const returnExpr = stmt.getExpression();
            if (returnExpr === undefined) {
                tail = "(return pass)"; // bare `return;`
            } else {
                const value = convert(returnExpr, scope);
                tail = value === null ? null : `(return ${value})`;
            }
            break;
        }

        if (Node.isVariableStatement(stmt)) {
            const declared = convertDeclarations(stmt, scope);
            if (declared.failed) failed = true;
            for (const value of declared.values) openers.push(`(define ${value}`);
            scope = declared.scope;
            continue;
        }

        if (Node.isExpressionStatement(stmt) || Node.isExportAssignment(stmt)) {
            // export default/export = is not terminal like return: module evaluation continues,
            // so statements after it still execute and must still be converted, not dropped.
            const value = convert(stmt.getExpression(), scope);
            if (value === null) failed = true;
            else openers.push(`(seq ${value}`);
            continue;
        }

        if (Node.isIfStatement(stmt)) {
            const ifTerm = convertIfStatement(stmt, scope);

            if (index + 1 === statements.length) {
                tail = ifTerm; // last statement — no seq wrapper, mirrors a terminal return's value
                break;
            }

            if (ifTerm === null) failed = true;
            else openers.push(`(seq ${ifTerm}`);
            continue;
        }

        if (
            Node.isImportDeclaration(stmt) ||
            Node.isImportEqualsDeclaration(stmt) ||
            Node.isExportDeclaration(stmt) ||
            Node.isTypeAliasDeclaration(stmt) ||
            Node.isInterfaceDeclaration(stmt)
        ) {
            // Erased at compile time (or, for imports, no DSL concept of module loading) — no
            // runtime value to encode, so skip silently rather than rejecting the whole file.
            continue;
        }

        // unsupported statement kind (for/while/try/function/class/enum/namespace, ...); throw only
        // reaches here when the purity gate is disabled. Not looked inside, but the statements after it are still checked.
        const {reason, detail} = statementReason(stmt);
        reject(reason, stmt, detail);
        failed = true;
    }

    if (failed || tail === null) return null;
    return [...openers, tail].join(" ") + ")".repeat(openers.length);
}

export function convertProgram(sourceFile: SourceFile): string | null {
    const statements = sourceFile.getStatements();
    const impure = rejectAll(blockImpurities(statements));
    const term = convertBlockStatements(statements, []); // converted even when impure, to find every other reason
    return impure ? null : term;
}

function dottedSymbol(node: Node, scope: Scope): string | null {
    // A property-access callee encodes as one opaque free symbol ("Math.floor", "R.map").
    // Built by walking the chain rather than from getText(), so optional chaining and
    // incidental whitespace/comments can never yield two spellings of the same symbol.
    const segments: string[] = [];
    let current: Node = node;
    let failed = false;

    while (Node.isPropertyAccessExpression(current)) {
        if (current.compilerNode.questionDotToken !== undefined) {
            reject("optional-chain", current); // a?.b.c
            failed = true;
        }
        segments.unshift(current.getName());
        current = current.getExpression();
    }

    if (!Node.isIdentifier(current)) return reject("unsupported-callee", current, current.getKindName()); // this.f(), fs[0].g(), h().g() — no symbol to name

    const root = current.getText();
    if (lookup(root, scope) !== root) return reject("bound-method-call", node, segments[segments.length - 1]); // bound root: "$0.foo" is not a spellable symbol

    if (failed) return null;
    return [root, ...segments].join(".");
}

function convertCallee(callee: Node, scope: Scope): string | null {
    if (Node.isPropertyAccessExpression(callee)) return dottedSymbol(callee, scope);
    return convert(callee, scope); // Identifier, parenthesized expression, inline arrow (IIFE), or a nested call.
}

export function convert(node: Node, scope: Scope): string | null {
    if (Node.isNumericLiteral(node)) {
        return node.getText();
    }

    if (Node.isStringLiteral(node)) {
        return JSON.stringify(node.getLiteralValue());
    }

    if (Node.isIdentifier(node)) {
        return lookup(node.getText(), scope);
    }

    if (Node.isTrueLiteral(node) || Node.isFalseLiteral(node)) {
        return node.getText(); // "true" / "false"
    }

    if (Node.isParenthesizedExpression(node)) {
        // Parens carry no semantic content beyond the grouping the parser has already
        // applied, so they are ignored.
        return convert(node.getExpression(), scope);
    }

    if (Node.isPrefixUnaryExpression(node)) {
        const operatorToken = node.getOperatorToken();
        const operand = convert(node.getOperand(), scope);

        // The operator is checked even when the operand failed, so both reasons are recorded.
        const term = ((): string | null => {
            switch (operatorToken) {
                case SyntaxKind.ExclamationToken:
                    return `(bool_not ${operand})`;
                case SyntaxKind.MinusToken:
                    return `(num_neg ${operand})`;
                case SyntaxKind.PlusToken: {
                    const operandType = node.getOperand().getType();
                    if (operandType.isUnion()) return reject("union-operand", node.getOperand()); // ambiguous - don't guess
                    if (!operandType.isNumber() && !operandType.isNumberLiteral()) return reject("unary-plus-non-number", node.getOperand());
                    return `(num_pos ${operand})`;
                }
                default:
                    return reject("unsupported-unary-op", node, ts.tokenToString(operatorToken) ?? SyntaxKind[operatorToken]); // other prefix unary operators not supported yet
            }
        })();
        return operand === null ? null : term;
    }

    if (Node.isConditionalExpression(node)) {
        const cond = convert(node.getCondition(), scope);
        const whenTrue = convert(node.getWhenTrue(), scope);
        const whenFalse = convert(node.getWhenFalse(), scope);
        if (cond === null || whenTrue === null || whenFalse === null) return null;
        return `(ternary ${cond} ${whenTrue} ${whenFalse})`;
    }

    if (Node.isBinaryExpression(node)) {
        const left = convert(node.getLeft(), scope);
        const right = convert(node.getRight(), scope);

        // The operator is checked even when an operand failed, so both reasons are recorded.
        const term = ((): string | null => {
            switch (node.getOperatorToken().getText()) {
                case "+": {
                    const leftType = node.getLeft().getType();
                    if (leftType.isUnion()) return reject("union-operand", node.getLeft()); // ambiguous num_add/str_concat - don't guess
                    if (leftType.isString() || leftType.isStringLiteral()) return `(str_concat ${left} ${right})`;
                    return `(num_add ${left} ${right})`;
                }
                case "-":
                    return `(num_sub ${left} ${right})`;
                case "*":
                    return `(num_mul ${left} ${right})`;
                case "/":
                    return `(num_div ${left} ${right})`;
                case ">":
                    return `(num_gt ${left} ${right})`;
                case "<":
                    return `(num_lt ${left} ${right})`;
                case ">=":
                    return `(num_gte ${left} ${right})`;
                case "<=":
                    return `(num_lte ${left} ${right})`;
                case "===": {
                    const leftType = node.getLeft().getType();
                    const rightType = node.getRight().getType();
                    if (leftType.isUnion() || rightType.isUnion()) return reject("union-operand", node); // ambiguous - don't guess
                    if ((leftType.isNumber() || leftType.isNumberLiteral()) && (rightType.isNumber() || rightType.isNumberLiteral())) return `(num_eq ${left} ${right})`;
                    if ((leftType.isString() || leftType.isStringLiteral()) && (rightType.isString() || rightType.isStringLiteral())) return `(str_eq ${left} ${right})`;
                    return reject("equality-type", node); // mismatched or otherwise untyped operands
                }
                case "&&":
                    return `(bool_and ${left} ${right})`;
                case "||":
                    return `(bool_or ${left} ${right})`;
                default:
                    return reject("unsupported-binary-op", node, node.getOperatorToken().getText()); // other binary expressions not supported yet
            }
        })();
        return left === null || right === null ? null : term; // propagate parse failures upwards
    }

    if (Node.isArrowFunction(node)) {
        const params = node.getParameters();
        let failed = false;

        for (const param of params) {
            const reason = paramReason(param);
            if (reason !== null) {
                reject(reason, param);
                failed = true;
            }
        }

        // Every bound name goes into scope, including those of rejected params, so the body is checked consistently.
        const innerScope = pushParams(params.flatMap((p) => boundNames(p.getNameNode())), scope);

        // Default values are already rejected via default-param; they are converted only to find further reasons.
        for (const param of params) {
            const initializer = param.getInitializer();
            if (initializer !== undefined) convert(initializer, innerScope);
        }

        const body: Node = node.getBody();

        if (Node.isBlock(body)) {
            const statements = reachableStatements(body.getStatements());
            // impure closures are not DSR-eligible; dead code after `return` (including inside if-branches) is excluded
            if (rejectAll(blockImpurities(statements))) failed = true;
            const inner = convertBlockStatements(statements, innerScope);
            if (failed || inner === null) return null;
            return `(lam${params.length} ${inner})`;
        }

        // impure closures are not DSR-eligible
        if (rejectAll(purityGateEnabled() ? findImpurities(body) : [])) failed = true;
        const inner = convert(body, innerScope);
        if (failed || inner === null) return null; // propagate body parse failure upwards
        return `(lam${params.length} ${inner})`
    }

    if (Node.isCallExpression(node)) {
        let failed = false;

        if (node.compilerNode.questionDotToken !== undefined) {
            reject("optional-chain", node); // f?.(x)
            failed = true;
        }

        const args = node.getArguments();
        for (const arg of args) {
            if (Node.isSpreadElement(arg)) {
                reject("spread-arg", arg); // no DSL term for splatting an array into a parameter list
                failed = true;
            }
        }

        // Spread arguments are not looked inside; every other argument is converted, even after a failure.
        const convertArgs = (): (string | null)[] =>
            args.filter((arg) => !Node.isSpreadElement(arg)).map((arg) => convert(arg, scope));

        const callee = node.getExpression();

        if (Node.isPropertyAccessExpression(callee)) {
            const receiverNode = callee.getExpression();
            const methodName = callee.getName();

            if (isArrayLikeReceiver(receiverNode.getType()) && (Object.hasOwn(ARRAY_OPS, methodName) || methodName === "reduce")) {
                const receiver = convert(receiverNode, scope);
                const encodedArgs = convertArgs();
                const ok = !failed && receiver !== null && encodedArgs.every((arg) => arg !== null);

                if (Object.hasOwn(ARRAY_OPS, methodName) && args.length === 1 && receiverNode.getType().isArray()) {
                    return ok ? `(${ARRAY_OPS[methodName]} ${receiver} ${encodedArgs[0]})` : null;
                }

                if (methodName === "reduce" && args.length === 2 && receiverNode.getType().isArray()) {
                    return ok ? `(array_reduce ${receiver} ${encodedArgs[0]} ${encodedArgs[1]})` : null;
                }

                // This branch owns the call: the receiver is an array and the method is one
                // it handles, so a call-shape mismatch (a thisArg, an unseeded reduce) drops
                // the call rather than falling through to a second encoding as `app`.
                if (!receiverNode.getType().isArray()) return reject("array-like-receiver", node, methodName); // tuple or union-of-array receiver
                return reject("array-method-shape", node, methodName); // thisArg, unseeded reduce, ...
            }
        }

        const fn = convertCallee(callee, scope);
        const encodedArgs = convertArgs();
        if (failed || fn === null || encodedArgs.some((arg) => arg === null)) return null; // propagate argument parse failures upwards

        return `(app ${[fn, ...encodedArgs].join(" ")})`;
    }

    return reject("unsupported-expression", node, node.getKindName());
}