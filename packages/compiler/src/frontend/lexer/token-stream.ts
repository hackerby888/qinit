import { TokenKind } from "../../shared/enums";
import type { Lexer } from "./lexer";
import type { Token } from "./tokens";

export function tokenize(lexer: Lexer): Token[] {
    lexer.tokens = [];
    while (!lexer.eof()) {
        const tok = lexer.nextToken();
        if (tok) {
            lexer.tokens.push(tok);
        }
    }
    lexer.tokens.push({ kind: TokenKind.EOF, text: "", span: lexer.span() });
    lexer.collapseTypeKeywords();
    lexer.tokens = foldFileScopeQualifiers(lexer.tokens);
    return lexer.tokens;
}

// what `::` continues when it stands after it; after `>` only the parser can tell a closed argument list from a comparison.
const QUALIFIES: ReadonlySet<TokenKind | undefined> = new Set([TokenKind.IDENTIFIER, TokenKind.R_ANGLE, TokenKind.R_SHIFT]);

// a leading `::` names the file's scope: it is folded into the name after it, so `::Tone` parses wherever `Tone` does.
function foldFileScopeQualifiers(tokens: Token[]): Token[] {
    return tokens.filter((token, index) => {
        const name = tokens[index + 1];
        if (token.kind !== TokenKind.D_COLON || name?.kind !== TokenKind.IDENTIFIER || QUALIFIES.has(tokens[index - 1]?.kind)) return true;
        name.fileScoped = true;
        return false;
    });
}

export function getTokens(lexer: Lexer): Token[] {
    return lexer.tokens;
}

export function reset(lexer: Lexer): void {
    lexer.index = 0;
}

export function peek(lexer: Lexer, offset: number = 0): Token {
    const index = lexer.index + offset;
    if (index >= lexer.tokens.length) {
        return lexer.tokens[lexer.tokens.length - 1]; // eof
    }
    return lexer.tokens[index];
}

export function next(lexer: Lexer): Token {
    const tok = lexer.peek();
    lexer.index++;
    return tok;
}

export function eof(lexer: Lexer): boolean {
    return lexer.pos >= lexer.src.length;
}
