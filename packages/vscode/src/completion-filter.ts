// clangd offers libc, libc++ and SIMD, none usable in a contract. The allowed set comes from the contract compile's headers, so new QPI names need no change.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { QPI_BANNED_KEYWORDS } from "@qinit/compiler/analyzer";

const IDENTIFIER_PATTERN = /[A-Za-z_][A-Za-z0-9_]*/g;
const QUOTED_INCLUDE_PATTERN = /^[ \t]*#[ \t]*include[ \t]+"([^"]+)"/gm;
const ANY_INCLUDE_PATTERN = /^[ \t]*#[ \t]*include[ \t]+[<"][^>"]*[>"]/gm;
const COMMENT_PATTERN = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
const LEADING_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*/;
const QUALIFIER_PATTERN = /([A-Za-z_][A-Za-z0-9_]*)\s*::\s*$/;

// std:: is the core headers' trait spelling; cheatcodes live in a qinit-owned header outside <core>/src the include walk never reaches — both pinned here.
const CHEAT_PREFIX = /^CC_[A-Z0-9_]*$/;

const NON_QPI_NAMESPACES = new Set(["std"]);

// One entry per prefix, replaced when that prefix's text changes: the extension rewrites the file in
// place on every save, and keying on the text alone would retain a set per revision for the session.
const allowedByPrefix = new Map<string, { text: string; allowed: ReadonlySet<string> }>();

function identifiersIn(source: string): string[] {
    return source.match(IDENTIFIER_PATTERN) ?? [];
}

// Quoted includes resolve against the including file then the core include root; angle includes are never followed, which keeps the sysroot out of the set.
function resolveInclude(includingFile: string, spec: string, coreSourceRoot: string): string | undefined {
    for (const candidate of [resolve(dirname(includingFile), spec), resolve(coreSourceRoot, spec)]) {
        if (!candidate.startsWith(coreSourceRoot + sep)) {
            continue;
        }
        if (existsSync(candidate) && statSync(candidate).isFile()) {
            return candidate;
        }
    }
    return undefined;
}

// Everything reachable from the prefix header without leaving the core source tree — simde and other vendored libraries live under lib/, so they fall outside.
function includeClosure(prefixHeaderPath: string, coreSourceRoot: string): string[] {
    const visited = new Set<string>();
    const pending = [resolve(prefixHeaderPath)];
    const files: string[] = [];

    while (pending.length) {
        const file = pending.pop()!;
        if (visited.has(file) || !existsSync(file)) {
            continue;
        }
        visited.add(file);

        let source: string;
        try {
            source = readFileSync(file, "utf8");
        } catch {
            continue;
        }

        if (file.startsWith(coreSourceRoot + sep)) {
            files.push(file);
        }
        for (const [, spec] of source.matchAll(QUOTED_INCLUDE_PATTERN)) {
            const included = resolveInclude(file, spec, coreSourceRoot);
            if (included) {
                pending.push(included);
            }
        }
    }

    return files;
}

/** The prefix's own text, or "" when it cannot be read — `includeClosure` tolerates a missing prefix too. */
function prefixHeaderText(prefixHeaderPath: string): string {
    try {
        return readFileSync(prefixHeaderPath, "utf8");
    } catch {
        return "";
    }
}

/** Identifiers a QPI contract may write, read off the headers its own compile includes. */
export function qpiAllowedIdentifiers(prefixHeaderPath: string, corePath: string): ReadonlySet<string> {
    const coreSourceRoot = resolve(corePath, "src");
    // The walk starts at the prefix, so two prefixes over one core yield different sets: the core alone is
    // not enough to key on. The prefix's text decides whether the entry is still current.
    const cacheKey = `${coreSourceRoot}\u0000${resolve(prefixHeaderPath)}`;
    const text = prefixHeaderText(prefixHeaderPath);
    const cached = allowedByPrefix.get(cacheKey);

    if (cached && cached.text === text) {
        return cached.allowed;
    }

    const allowed = new Set<string>();
    for (const file of includeClosure(prefixHeaderPath, coreSourceRoot)) {
        // Neither comments nor include directives declare anything, and scraping them would allow the names they merely mention.
        const source = readFileSync(file, "utf8").replace(COMMENT_PATTERN, " ").replace(ANY_INCLUDE_PATTERN, "");
        for (const identifier of identifiersIn(source)) {
            // Leading underscores mark QPI's own macro machinery, which a contract may not spell.
            if (!identifier.startsWith("_")) {
                allowed.add(identifier);
            }
        }
    }
    for (const banned of [...QPI_BANNED_KEYWORDS, ...NON_QPI_NAMESPACES]) {
        allowed.delete(banned);
    }

    allowedByPrefix.set(cacheKey, { text, allowed });
    return allowed;
}

/** Symbols the author has already written, which the core headers cannot know about. */
export function documentIdentifiers(source: string): ReadonlySet<string> {
    return new Set(identifiersIn(source));
}

export type CompletionScope =
    /** A plain identifier: everything in the translation unit is on offer. */
    | { kind: "identifier" }
    /** Members reached through a typed expression — already scoped by that type. */
    | { kind: "member" }
    /** Names under a namespace or type, e.g. `QPI::`, `OI::Price::`, `std::`. */
    | { kind: "qualified"; qualifier: string };

// A trigger character only arrives when the member access opened the list; Ctrl-Space mid-word arrives as an ordinary invocation, so the line has to be read.
/** the partial word under the cursor, which decides whether an `_`-led member was asked for. */
export function typedPrefix(linePrefix: string): string {
    return /[A-Za-z0-9_]*$/.exec(linePrefix)?.[0] ?? "";
}

export function completionScope(linePrefix: string): CompletionScope {
    const beforeWord = linePrefix.replace(/[A-Za-z0-9_]*$/, "").trimEnd();
    if (/(\.|->)$/.test(beforeWord)) {
        return { kind: "member" };
    }

    const qualifier = QUALIFIER_PATTERN.exec(beforeWord)?.[1];
    if (qualifier) {
        return { kind: "qualified", qualifier };
    }
    // A bare `::` is the global scope, which offers as much as a plain identifier does.
    return { kind: "identifier" };
}

// clangd labels carry the signature and a leading space, e.g. " get(uint64 index) const".
function completionName(label: string): string | undefined {
    return LEADING_IDENTIFIER_PATTERN.exec(label.trim())?.[0];
}

// Assignment operators and destructors come with every struct and none can be written after a dot in QPI, so a member list drops them and the reserved names.
const NOISE_MEMBER_PATTERN = /^(operator\b|~)/;

/** `_`-led members are hidden unless the developer typed a leading `_`: a log struct's `_type` and the K12 union's `_0`.._3 are members worth completing. */
export function keepMemberLabel(label: string, typedPrefix?: string): boolean {
    if (NOISE_MEMBER_PATTERN.test(label.trim())) {
        return false;
    }
    const name = completionName(label);
    if (!name?.startsWith("_")) {
        return true;
    }
    // a reserved `__` name is never something to write by hand.
    return !name.startsWith("__") && !!typedPrefix?.startsWith("_");
}

const TEXT_ITEM_KIND = 0; // vscode.CompletionItemKind.Text, spelled here to keep this module free of the editor api

// a member list from sema holds no text item, so one marks the list as answered from the file's words and the index, with no ast.
// the reverse does not hold: clangd keeps its best 100 items, and the words can all rank below index symbols.
export function answeredWithoutSema(kinds: readonly (number | undefined)[]): boolean {
    return kinds.length === 0 || kinds.some((kind) => kind === undefined || kind === TEXT_ITEM_KIND);
}

// Whether a `<qualifier>::` list is worth showing: the author's own types qualify through the document, but a blocked namespace stays blocked.
export function keepQualifiedScope(qualifier: string, allowed: ReadonlySet<string>, documentNames: ReadonlySet<string>): boolean {
    if (NON_QPI_NAMESPACES.has(qualifier)) {
        return false;
    }
    return allowed.has(qualifier) || documentNames.has(qualifier);
}

export function keepCompletionLabel(label: string, allowed: ReadonlySet<string>, documentNames: ReadonlySet<string>): boolean {
    const name = completionName(label);
    if (!name) {
        return true;
    }
    if (name.startsWith("_") || NON_QPI_NAMESPACES.has(name)) {
        return false;
    }
    if (CHEAT_PREFIX.test(name)) {
        return true;
    }
    return allowed.has(name) || documentNames.has(name);
}
