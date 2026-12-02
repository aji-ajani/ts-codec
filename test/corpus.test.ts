import test from "node:test"
import assert from "node:assert/strict"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import {astSize, buildCorpus, parseArgs} from "../src/corpus"
import {formatSummary, RejectionEntry, ReportEntry, toJsonl} from "../src/report"
import {explainProgram} from "../src/extract"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codec-"));
const fixtures: Record<string, string> = {
    "kept.ts": "const f = (a: number, b: number) => a - b;",
    "dup.ts": "const f = (a: number, b: number) => a - b;",
    "small.ts": "// nothing to encode\n", // encodes as `pass`: 1 token, below the default minimum of 3
    "bad.ts": "var x = 1;",
    "broken.ts": "const x = ;",
};
for (const [name, src] of Object.entries(fixtures)) fs.writeFileSync(path.join(dir, name), src);
const at = (name: string) => path.join(dir, name);
const ordered = ["kept.ts", "dup.ts", "small.ts", "bad.ts", "broken.ts"].map(at);

test("buildCorpus classifies every file", () => {
    const {corpus, entries} = buildCorpus(ordered);
    const by = Object.fromEntries(entries.map((e) => [path.basename(e.path), e]));

    assert.equal(corpus.length, 1);
    assert.equal(entries.length, 5);

    assert.equal(by["kept.ts"].outcome, "kept");
    assert.equal(by["kept.ts"].termSize, astSize(corpus[0]));

    assert.equal(by["dup.ts"].outcome, "duplicate");
    assert.equal(by["dup.ts"].duplicateOf, at("kept.ts"));

    assert.equal(by["small.ts"].outcome, "too-small");
    assert.equal(by["small.ts"].termSize, 1);

    assert.equal(by["bad.ts"].outcome, "rejected");
    assert.deepEqual(by["bad.ts"].rejections, [{reason: "var-decl", detail: null, line: 1, snippet: "var x = 1;"}]);

    assert.equal(by["broken.ts"].outcome, "parse-error");
    assert.equal(by["broken.ts"].line, 1);
    assert.notEqual(by["broken.ts"].message, null);
});

test("entries keep every key, null when not applicable", () => {
    const {entries} = buildCorpus([at("kept.ts")]);
    assert.deepEqual(Object.keys(entries[0]).sort(),
        ["duplicateOf", "line", "message", "outcome", "path", "rejections", "termSize"]);
    assert.deepEqual(entries[0].rejections, []);
});

test("a crashing file is reported and the run continues", () => {
    const {corpus, entries} = buildCorpus([at("kept.ts"), at("dup.ts")], 3, (f) => {
        if (f.getBaseName() === "kept.ts") throw new Error("boom");
        return explainProgram(f);
    });
    assert.deepEqual(entries.map((e) => [path.basename(e.path), e.outcome]), [["kept.ts", "crash"], ["dup.ts", "kept"]]);
    assert.equal(entries[0].message, "boom");
    assert.equal(corpus.length, 1);
});

test("a null term with no recorded rejection is reported as unrecorded", () => {
    const {entries} = buildCorpus([at("kept.ts")], 3, () => ({term: null, rejections: []}));
    assert.equal(entries[0].outcome, "rejected");
    assert.deepEqual(entries[0].rejections, [{reason: "unrecorded", detail: null, line: null, snippet: null}]);
});

test("parseArgs: defaults to the sanity corpus, named after it", () => {
    assert.deepEqual(parseArgs([]), {inputs: ["experiments/corpora/sanity_corpus"], name: "sanity_corpus"});
});

test("parseArgs: every positional argument is an input; names join with +", () => {
    assert.deepEqual(
        parseArgs(["experiments/corpora/sanity_corpus", "experiments/corpora/dsr_twins/"]),
        {inputs: ["experiments/corpora/sanity_corpus", "experiments/corpora/dsr_twins/"], name: "sanity_corpus+dsr_twins"},
    );
});

test("parseArgs: a single-file input drops its .ts extension", () => {
    assert.equal(parseArgs(["experiments/corpora/sanity_corpus_single_file.ts"]).name, "sanity_corpus_single_file");
});

test("parseArgs: --name overrides the derived name from any position", () => {
    assert.deepEqual(parseArgs(["--name", "dsr", "a", "b"]), {inputs: ["a", "b"], name: "dsr"});
    assert.equal(parseArgs(["a", "--name", "dsr"]).name, "dsr");
});

test("parseArgs: --name without a value throws", () => {
    assert.throws(() => parseArgs(["a", "--name"]), /--name requires a value/);
});

test("parseArgs: unknown options, including the removed --report, throw", () => {
    assert.throws(() => parseArgs(["a", "--report", "r.jsonl"]), /unknown option --report/);
});

test("parseArgs: a --name that is not a single folder name throws", () => {
    for (const bad of ["a/b", "a\\b", "..", "."]) {
        assert.throws(() => parseArgs(["a", "--name", bad]), /invalid output name/);
    }
});

const rej = (reason: RejectionEntry["reason"], line: number, detail: string | null = null): RejectionEntry =>
    ({reason, detail, line, snippet: null});

const row = (fields: Partial<ReportEntry> & Pick<ReportEntry, "path" | "outcome">): ReportEntry => ({
    rejections: [], line: null, termSize: null, duplicateOf: null, message: null, ...fields,
});

test("toJsonl: one parseable object per line with every key", () => {
    const text = toJsonl([row({path: "a.ts", outcome: "kept", termSize: 5}), row({path: "b.ts", outcome: "crash", message: "boom"})]);
    assert.ok(text.endsWith("\n"));
    const lines = text.trimEnd().split("\n");
    assert.equal(lines.length, 2);
    for (const line of lines) assert.equal(Object.keys(JSON.parse(line)).length, 7);
    assert.equal(JSON.parse(lines[1]).message, "boom");
});

test("formatSummary: counts, ranking, example location", () => {
    const summary = formatSummary([
        row({path: "a.ts", outcome: "rejected", rejections: [rej("unsupported-binary-op", 2, "%"), rej("unsupported-binary-op", 5, "%"), rej("var-decl", 9)]}),
        row({path: "b.ts", outcome: "rejected", rejections: [rej("unsupported-binary-op", 7, "%")]}),
        row({path: "c.ts", outcome: "rejected", rejections: [rej("unsupported-binary-op", 1, "%")]}),
        row({path: "d.ts", outcome: "rejected", rejections: [rej("var-decl", 1)]}),
        row({path: "e.ts", outcome: "kept", termSize: 5}),
        row({path: "f.ts", outcome: "crash", message: "boom"}),
    ]);
    assert.match(summary, /^Report: 6 files$/m);
    assert.match(summary, /^\s+kept\s+1$/m);
    assert.match(summary, /^\s+rejected\s+4$/m);
    assert.match(summary, /^\s+too-small\s+0$/m);
    assert.match(summary, /^\s+crash\s+1$/m);

    const reasonRows = summary.split("\n").filter((l) => /^\s+\d+\s+\S+.*\.ts:\d+$/.test(l));
    assert.match(reasonRows[0], /^\s+3\s+unsupported-binary-op \(%\)\s+a\.ts:2$/);
    assert.match(reasonRows[1], /^\s+2\s+var-decl\s+a\.ts:9$/);
    assert.equal(reasonRows.length, 2);
    assert.match(summary, /^Rejection reasons \(files affected; a file counts under each of its reasons\):$/m);

    assert.match(summary, /^Extractor bugs \(crash \/ unrecorded\):$/m);
    assert.match(summary, /^\s+f\.ts: boom$/m);
});

test("formatSummary: no bugs heading when there are no crashes or unrecorded rejections", () => {
    assert.doesNotMatch(formatSummary([row({path: "e.ts", outcome: "kept", termSize: 5})]), /Extractor bugs/);
});

test("formatSummary: an unrecorded rejection is ranked and listed as a bug", () => {
    const summary = formatSummary([row({path: "u.ts", outcome: "rejected", rejections: [{reason: "unrecorded", detail: null, line: null, snippet: null}]})]);
    assert.match(summary, /^\s+1\s+unrecorded\s+u\.ts$/m);
    assert.match(summary, /^\s+u\.ts: unrecorded rejection$/m);
});
