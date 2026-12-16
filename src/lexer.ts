/** Lexer for Still. Hand-written, zero dependencies. */

import type { Span } from "./ast.js";

export type TokenType =
  | "ident"
  | "number"
  | "duration"
  | "string"
  | "lbrace"
  | "rbrace"
  | "lbracket"
  | "rbracket"
  | "lparen"
  | "rparen"
  | "comma"
  | "semicolon"
  | "colon"
  | "equals"
  | "plusEq"
  | "minusEq"
  | "arrow"
  | "minus"
  | "plus"
  | "slash"
  | "star"
  | "dot"
  | "lt"
  | "le"
  | "gt"
  | "ge"
  | "eqEq"
  | "bangEq"
  | "bang"
  | "ampAmp"
  | "pipePipe"
  | "eof";

export interface Token {
  type: TokenType;
  /** Raw source text. */
  text: string;
  /** Numeric value for number tokens; milliseconds for duration tokens. */
  value: number;
  span: Span;
}

export class LexError extends Error {
  readonly span: Span;
  constructor(message: string, span: Span) {
    super(`${message} (line ${span.line}, col ${span.col})`);
    this.span = span;
  }
}

const DURATION_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

function isDigitCode(c: number): boolean {
  return c >= 48 && c <= 57;
}
function isIdentStartCode(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95;
}
function isIdentCharCode(c: number): boolean {
  return isIdentStartCode(c) || isDigitCode(c);
}

/**
 * Single-pass, index-based scanner. Earlier revisions advanced with a
 * per-character closure that concatenated strings for every token; this
 * version slices the source once per token and updates line/col by span
 * length (no per-character allocations). Token stream is byte-for-byte
 * identical for every input, including spans and error messages.
 */
export function tokenize(source: string, _filename = "<input>"): Token[] {
  const tokens: Token[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let col = 1;

  const push = (type: TokenType, text: string, value: number, sLine: number, sCol: number, sOff: number): void => {
    tokens.push({ type, text, value, span: { line: sLine, col: sCol, offset: sOff } });
  };

  while (i < len) {
    const c = source.charCodeAt(i);

    // Whitespace (space, tab, CR, LF).
    if (c === 32 || c === 9 || c === 13 || c === 10) {
      if (c === 10) {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
      continue;
    }
    // Comments: // line and /* block */.
    if (c === 47 && source.charCodeAt(i + 1) === 47) {
      const nl = source.indexOf("\n", i + 2);
      const end = nl === -1 ? len : nl;
      col += end - i;
      i = end;
      continue;
    }
    if (c === 47 && source.charCodeAt(i + 1) === 42) {
      const sLine = line;
      const sCol = col;
      const sOff = i;
      i += 2;
      col += 2;
      let closed = false;
      while (i < len) {
        const ch = source.charCodeAt(i);
        if (ch === 42 && source.charCodeAt(i + 1) === 47) {
          i += 2;
          col += 2;
          closed = true;
          break;
        }
        if (ch === 10) {
          line++;
          col = 1;
        } else {
          col++;
        }
        i++;
      }
      if (!closed) throw new LexError("unterminated block comment", { line: sLine, col: sCol, offset: sOff });
      continue;
    }

    const sLine = line;
    const sCol = col;
    const sOff = i;
    const next = source.charCodeAt(i + 1);

    // Compound assignment (`+=`, `-=`) — sugar for `field = field <op> expr`.
    if (c === 43 && next === 61) {
      i += 2;
      col += 2;
      push("plusEq", "+=", 0, sLine, sCol, sOff);
      continue;
    }
    if (c === 45) {
      if (next === 61) {
        i += 2;
        col += 2;
        push("minusEq", "-=", 0, sLine, sCol, sOff);
        continue;
      }
      if (next === 62) {
        // Arrow.
        i += 2;
        col += 2;
        push("arrow", "->", 0, sLine, sCol, sOff);
        continue;
      }
    }
    // Comparisons: <=, <, >=, >, ==, !=.
    if (c === 60) {
      i++;
      col++;
      if (next === 61) {
        i++;
        col++;
        push("le", "<=", 0, sLine, sCol, sOff);
      } else push("lt", "<", 0, sLine, sCol, sOff);
      continue;
    }
    if (c === 62) {
      i++;
      col++;
      if (next === 61) {
        i++;
        col++;
        push("ge", ">=", 0, sLine, sCol, sOff);
      } else push("gt", ">", 0, sLine, sCol, sOff);
      continue;
    }
    if (c === 61 && next === 61) {
      i += 2;
      col += 2;
      push("eqEq", "==", 0, sLine, sCol, sOff);
      continue;
    }
    if (c === 33) {
      if (next === 61) {
        i += 2;
        col += 2;
        push("bangEq", "!=", 0, sLine, sCol, sOff);
        continue;
      }
      i++;
      col++;
      push("bang", "!", 0, sLine, sCol, sOff);
      continue;
    }
    if (c === 38 && next === 38) {
      i += 2;
      col += 2;
      push("ampAmp", "&&", 0, sLine, sCol, sOff);
      continue;
    }
    if (c === 124 && next === 124) {
      i += 2;
      col += 2;
      push("pipePipe", "||", 0, sLine, sCol, sOff);
      continue;
    }

    // Strings (double-quoted, \" and \\ escapes).
    if (c === 34) {
      i++;
      col++;
      let text = "";
      let chunkStart = i;
      let closed = false;
      while (i < len) {
        const ch = source.charCodeAt(i);
        if (ch === 34) {
          text += source.slice(chunkStart, i);
          i++;
          col++;
          closed = true;
          break;
        }
        if (ch === 92 && i + 1 < len) {
          const esc = source.charCodeAt(i + 1);
          if (esc === 34 || esc === 92) {
            text += source.slice(chunkStart, i) + source[i + 1];
            i += 2;
            col += 2;
            chunkStart = i;
            continue;
          }
        }
        if (ch === 10) break;
        i++;
        col++;
      }
      if (!closed) throw new LexError("unterminated string", { line: sLine, col: sCol, offset: sOff });
      push("string", text, 0, sLine, sCol, sOff);
      continue;
    }

    // Numbers and durations. `8ms` lexes as number(8) + ident(ms);
    // `10m` lexes as a single duration token (600000 ms).
    if (isDigitCode(c)) {
      let j = i + 1;
      while (j < len && isDigitCode(source.charCodeAt(j))) j++;
      const digits = source.slice(i, j);
      if (!Number.isFinite(Number(digits))) {
        throw new LexError(`numeric literal too large: ${digits.slice(0, 32)}...`, { line: sLine, col: sCol, offset: sOff });
      }
      const suffix = j < len ? source[j] : "";
      if (suffix in DURATION_MS && !isIdentCharCode(source.charCodeAt(j + 1))) {
        const ms = Number(digits) * DURATION_MS[suffix];
        if (!Number.isFinite(ms)) {
          throw new LexError(`duration literal too large: ${digits}${suffix}`, { line: sLine, col: sCol, offset: sOff });
        }
        col += j + 1 - i;
        i = j + 1;
        push("duration", digits + suffix, ms, sLine, sCol, sOff);
        continue;
      }
      col += j - i;
      i = j;
      push("number", digits, Number(digits), sLine, sCol, sOff);
      continue;
    }

    // Identifiers / keywords.
    if (isIdentStartCode(c)) {
      let j = i + 1;
      while (j < len && isIdentCharCode(source.charCodeAt(j))) j++;
      const text = source.slice(i, j);
      col += j - i;
      i = j;
      push("ident", text, 0, sLine, sCol, sOff);
      continue;
    }

    // Single-character punctuation.
    let punct: TokenType | null = null;
    switch (c) {
      case 123:
        punct = "lbrace";
        break;
      case 125:
        punct = "rbrace";
        break;
      case 91:
        punct = "lbracket";
        break;
      case 93:
        punct = "rbracket";
        break;
      case 40:
        punct = "lparen";
        break;
      case 41:
        punct = "rparen";
        break;
      case 44:
        punct = "comma";
        break;
      case 59:
        punct = "semicolon";
        break;
      case 58:
        punct = "colon";
        break;
      case 61:
        punct = "equals";
        break;
      case 45:
        punct = "minus";
        break;
      case 43:
        punct = "plus";
        break;
      case 47:
        punct = "slash";
        break;
      case 42:
        punct = "star";
        break;
      case 46:
        punct = "dot";
        break;
    }
    if (punct) {
      const text = source[i];
      i++;
      col++;
      push(punct, text, 0, sLine, sCol, sOff);
      continue;
    }

    throw new LexError(`unexpected character '${source[i]}'`, { line: sLine, col: sCol, offset: sOff });
  }

  tokens.push({ type: "eof", text: "", value: 0, span: { line, col, offset: i } });
  return tokens;
}
