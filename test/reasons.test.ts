import test from "node:test"
import assert from "node:assert/strict"
import {convertProgram, explainProgram} from "../src/extract"
import {ReasonCode, Rejection} from "../src/reasons"
import {parseFile} from "./helpers"

// [name, whole-file source, expected reason, expected detail, line of the reported node]
const rejections: [string, string, ReasonCode, string | null, number][] = [
    ["braceless then", "const g = (c: boolean) => {\n  if (c) f(1);\n};", "braceless-then", null, 2],
    ["braceless else", "const g = (c: boolean) => { if (c) { f(1); } else f(2); };", "braceless-else", null, 1],
    ["non-boolean cond", "const g = (n: number) => { if (n) { f(1); } };", "non-boolean-if-condition", null, 1],
    ["var", "var x = 1;", "var-decl", null, 1],
    ["var multi-declarator", "var a = 1, b = 2;", "var-decl", null, 1],
    ["multi-declarator destructured", "const a = 1,\n  {b} = o;", "destructuring-decl", null, 2],
    ["multi-declarator uninitialized", "let a = 1,\n  b;", "uninitialized-decl", null, 2],
    ["destructuring decl", "const {a} = o;", "destructuring-decl", null, 1],
    ["uninitialized", "let x: number;", "uninitialized-decl", null, 1],
    ["for-of", "for (const x of xs) { f(x); }", "for-loop", null, 1],
    ["while", "while (c) { f(1); }", "while-loop", null, 1],
    ["function decl", "function h(x: number) { return x; }", "function-decl", null, 1],
    ["class", "class A {}", "class-decl", null, 1],
    ["enum", "enum E { A }", "enum-decl", null, 1],
    ["namespace", "namespace N {}", "namespace-decl", null, 1],
    ["switch", "switch (x) { case 1: f(1); }", "switch-stmt", null, 1],
    ["try", "try { f(1); } catch { f(2); }", "try-stmt", null, 1],
    ["empty statement", "f(1);\n;", "unsupported-statement", "EmptyStatement", 2],
    ["file impure", "let x = 1;\nx = 2;", "impure-assignment", null, 2],
    ["closure impure (expr)", "const g = (xs: number[]) => xs.push(1);", "impure-callee", "push", 1],
    ["closure impure (block)", "const g = () => {\n  throw 1;\n};", "impure-throw", null, 2],
    ["new", "const s = new Set();", "impure-new", null, 1],
    ["destructuring param", "const g = ({a}: {a: number}) => a;", "destructuring-param", null, 1],
    ["rest param", "const g = (...xs: number[]) => xs;", "rest-param", null, 1],
    ["default param", "const g = (a = 1) => a;", "default-param", null, 1],
    ["optional call", "f?.(1);", "optional-chain", null, 1],
    ["optional dotted callee", "a?.b.c(1);", "optional-chain", null, 1],
    ["non-identifier callee root", "h().g(1);", "unsupported-callee", "CallExpression", 1],
    ["bound method", "const g = (s: string) => s.trim();", "bound-method-call", "trim", 1],
    ["spread arg", "f(...xs);", "spread-arg", null, 1],
    ["tuple receiver", "const g = (t: [number, number]) => t.map((x: number) => x);", "array-like-receiver", "map", 1],
    ["unseeded reduce", "const g = (xs: number[]) => xs.reduce((a: number, b: number) => a - b);", "array-method-shape", "reduce", 1],
    ["unary ~", "const g = (x: number) => ~x;", "unsupported-unary-op", "~", 1],
    ["unary + on string", "const g = (s: string) => +s;", "unary-plus-non-number", null, 1],
    ["union +", "const g = (x: string | number) => x + 1;", "union-operand", null, 1],
    ["object ===", "const g = (a: {x: number}, b: {x: number}) => a === b;", "equality-type", null, 1],
    ["boolean === (boolean is the union true | false)", "const g = (a: boolean, b: boolean) => a === b;", "union-operand", null, 1],
    ["modulo", "const g = (a: number, b: number) => a % b;", "unsupported-binary-op", "%", 1],
    ["property read", "const g = (o: {a: number}) => o.a;", "unsupported-expression", "PropertyAccessExpression", 1],
];

for (const [name, src, reason, detail, line] of rejections) {
    test(`rejection reason: ${name}`, () => {
        const result = explainProgram(parseFile(src));
        assert.equal(result.term, null);
        const found = result.rejections.find((r) => r.reason === reason);
        assert.ok(found, `expected a ${reason} rejection, got ${result.rejections.map((r) => r.reason)}`);
        assert.equal(found.detail, detail);
        assert.equal(found.node.getStartLineNumber(), line);
    });
}

test("rejection slot resets between files", () => {
    explainProgram(parseFile("var a = 1;"));
    assert.deepEqual(explainProgram(parseFile("const g = (x: number) => x - 1;")),
        {term: "(define (lam1 (num_sub $0 1)) pass)", rejections: []});
});

test("explainProgram agrees with convertProgram on accepted files", () => {
    const src = "const f = (a: number, b: number) => a - b;\nf(1, 2);";
    assert.equal(explainProgram(parseFile(src)).term, convertProgram(parseFile(src)));
});

test("ternary: every branch's reason is listed", () => {
    const r = explainProgram(parseFile("const g = (c: boolean, a: number) => c ? ~a : a % 2;"));
    assert.deepEqual(r.rejections.map((x) => [x.reason, x.detail]), [["unsupported-unary-op", "~"], ["unsupported-binary-op", "%"]]);
});

const reasonsOf = (src: string): [string, string | null][] =>
    explainProgram(parseFile(src)).rejections.map((x: Rejection) => [x.reason, x.detail]);

// [name, whole-file source, every expected [reason, detail], in source order]
const allReasons: [string, string, [string, string | null][]][] = [
    ["operator and operand both reported", "const g = (x: number) => x % ((y: any) => y.trim());",
        [["unsupported-binary-op", "%"], ["bound-method-call", "trim"]]],
    ["statements after an unsupported statement are checked", "var a = 1;\nfor (;;) {}\nconst b = (x: number) => ~x;",
        [["var-decl", null], ["for-loop", null], ["unsupported-unary-op", "~"]]],
    ["unsupported statement body is not descended into", "for (;;) { const b = (x: number) => ~x; }",
        [["for-loop", null]]],
    ["every bad param is reported", "const g = (a = 1, ...r: number[]) => a;",
        [["default-param", null], ["rest-param", null]]],
    ["var then bound method", "const g = (o: {f(): number}) => {\n  var x = o;\n  return x.f();\n};",
        [["var-decl", null], ["bound-method-call", "f"]]],
    ["destructured param then bound method", "const g = ({s}: {s: string}) => s.trim();",
        [["destructuring-param", null], ["bound-method-call", "trim"]]],
    ["nested gates do not double-count", "const g = (xs: number[]) => xs.push(1);",
        [["impure-callee", "push"], ["bound-method-call", "push"]]],
    ["source order, not record order", "const g = (n: number) => ~n;\nlet x = 1;\nx = 2;",
        [["unsupported-unary-op", "~"], ["impure-assignment", null], ["unsupported-binary-op", "="]]],
    ["braceless then is checked, and so is the else after it", "const g = (c: boolean, a: number) => {\n  if (c) f(~a);\n  else { return a % 2; }\n};",
        [["braceless-then", null], ["unsupported-unary-op", "~"], ["unsupported-binary-op", "%"]]],
    ["braceless else is checked", "const g = (c: boolean, a: number) => {\n  if (c) { return 1; } else return ~a;\n};",
        [["braceless-else", null], ["unsupported-unary-op", "~"]]],
    ["a fine braceless branch adds no reason", "const g = (c: boolean) => {\n  if (c) f(1);\n};",
        [["braceless-then", null]]],
    ["default value is checked", "const g = (a: number, b = a % 2) => b;",
        [["default-param", null], ["unsupported-binary-op", "%"]]],
    ["spread and other args", "f(...xs, ~y);",
        [["spread-arg", null], ["unsupported-unary-op", "~"]]],
    ["array shape mismatch still checks its arguments", "const g = (xs: number[]) => xs.map((x: number) => ~x, 0);",
        [["array-method-shape", "map"], ["unsupported-unary-op", "~"]]],
];

for (const [name, src, expected] of allReasons) {
    test(`all reasons: ${name}`, () => {
        assert.deepEqual(reasonsOf(src), expected);
    });
}

// TS_CODEC_ALLOW_IMPURE=1 disables the purity gate (copied from test/extract.test.ts).
function withImpureAllowed(fn: () => void): void {
    const previous = process.env.TS_CODEC_ALLOW_IMPURE;
    process.env.TS_CODEC_ALLOW_IMPURE = "1";
    try {
        fn();
    } finally {
        if (previous === undefined) delete process.env.TS_CODEC_ALLOW_IMPURE;
        else process.env.TS_CODEC_ALLOW_IMPURE = previous;
    }
}

test("gate on and off agree on conversion reasons", () => {
    const src = "let x = 1;\nx = 2;";
    assert.deepEqual(reasonsOf(src).map(([r]) => r), ["impure-assignment", "unsupported-binary-op"]);
    withImpureAllowed(() => {
        assert.deepEqual(reasonsOf(src).map(([r]) => r), ["unsupported-binary-op"]);
    });
});

test("mixed failures still return null from convert", () => {
    assert.equal(convertProgram(parseFile("var a = 1;\nconst b = 2;")), null);
});

// Statement chains are converted in a loop, so the length of a block is not limited by the stack.
test("a long rejected file is rejected, not a stack overflow", () => {
    const src = Array.from({length: 3000}, (_, i) => `var a${i} = ${i};`).join("\n");
    const r = explainProgram(parseFile(src));
    assert.equal(r.term, null);
    assert.equal(r.rejections.length, 3000);
});

test("a long accepted file converts, not a stack overflow", () => {
    const src = Array.from({length: 6000}, (_, i) => `f(${i});`).join("\n");
    const term = convertProgram(parseFile(src));
    assert.ok(term?.startsWith("(seq (app f 0) (seq (app f 1) "));
    assert.ok(term?.endsWith("(seq (app f 5999) pass" + ")".repeat(6000)));
});
