import {Node} from "ts-morph";
import {ReasonCode} from "./reasons";

export type Outcome = "kept" | "rejected" | "too-small" | "duplicate" | "parse-error" | "crash";

// One reason a file was rejected. "unrecorded" marks an extractor bug: a null term with no reason.
export type RejectionEntry = {
    reason: ReasonCode | "unrecorded";
    detail: string | null;
    line: number | null;
    snippet: string | null;
};

// One row per input file. `rejections` is empty unless the outcome is "rejected"; `line` is set only for "parse-error".
export type ReportEntry = {
    path: string;
    outcome: Outcome;
    rejections: RejectionEntry[];
    line: number | null;
    termSize: number | null;
    duplicateOf: string | null;
    message: string | null;
};

const SNIPPET_MAX = 80;

export function snippetOf(node: Node): string {
    const text = node.getText().replace(/\s+/g, " ").trim();
    return text.length > SNIPPET_MAX ? `${text.slice(0, SNIPPET_MAX)}…` : text;
}

export function toJsonl(entries: ReportEntry[]): string {
    return entries.map((e) => `${JSON.stringify(e)}\n`).join("");
}

const OUTCOMES: Outcome[] = ["kept", "rejected", "too-small", "duplicate", "parse-error", "crash"];

// Specifics like the operator or method name are part of the ranking key, so
// "unsupported-binary-op (%)" and "unsupported-binary-op (!==)" rank separately.
function reasonKey(r: RejectionEntry): string {
    return r.detail === null ? `${r.reason}` : `${r.reason} (${r.detail})`;
}

function location(path: string, line: number | null): string {
    return line === null ? path : `${path}:${line}`;
}

export function formatSummary(entries: ReportEntry[]): string {
    const lines = [`Report: ${entries.length} files`];

    for (const outcome of OUTCOMES) {
        const count = entries.filter((e) => e.outcome === outcome).length;
        lines.push(`  ${outcome.padEnd(12)}${String(count).padStart(6)}`);
    }

    // Counts files, not occurrences: a file counts once under each of its reasons. The example
    // is the first occurrence in the first file that has the reason.
    const byReason = new Map<string, {count: number; example: string}>();
    for (const e of entries) {
        if (e.outcome !== "rejected") continue;
        const seen = new Set<string>();
        for (const r of e.rejections) {
            const key = reasonKey(r);
            if (seen.has(key)) continue;
            seen.add(key);
            const group = byReason.get(key);
            if (group === undefined) byReason.set(key, {count: 1, example: location(e.path, r.line)});
            else group.count++;
        }
    }

    if (byReason.size > 0) {
        const ranked = [...byReason].sort(([ka, a], [kb, b]) => b.count - a.count || ka.localeCompare(kb));
        const width = Math.max(...ranked.map(([key]) => key.length));
        lines.push("Rejection reasons (files affected; a file counts under each of its reasons):");
        for (const [key, {count, example}] of ranked) {
            lines.push(`  ${String(count).padStart(6)}  ${key.padEnd(width)}  ${example}`);
        }
    }

    const bugs = entries.filter((e) => e.outcome === "crash" || e.rejections.some((r) => r.reason === "unrecorded"));
    if (bugs.length > 0) {
        lines.push("Extractor bugs (crash / unrecorded):");
        for (const e of bugs) {
            lines.push(`  ${e.path}: ${e.outcome === "crash" ? e.message : "unrecorded rejection"}`);
        }
    }

    return `${lines.join("\n")}\n`;
}
