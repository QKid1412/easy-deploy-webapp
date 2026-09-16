/**
 * Migration safety analysis.
 *
 * A deploy that silently drops a column is worse than a deploy that fails, so
 * every SQL statement about to run is classified before it is applied.
 * Anything that can destroy data stops the pipeline and asks for an explicit
 * confirmation - there is no config flag that turns this off.
 *
 * The analyser is intentionally conservative. It first blanks out comments and
 * the *contents* of string and identifier literals, so a column named
 * `drop_reason`, or a comment mentioning "DROP TABLE", cannot trigger a false
 * positive. The blanking is length-preserving, which means every offset in the
 * masked text still points at the same character in the original - that is how
 * findings can quote the real statement, table names and all.
 */

export type MigrationSeverity = 'destructive' | 'risky' | 'safe';

export interface MigrationFinding {
  severity: Exclude<MigrationSeverity, 'safe'>;
  /** Short rule name, e.g. 'drop-table'. */
  rule: string;
  /** Human explanation of what the statement will do. */
  message: string;
  /** The offending statement as written, truncated for display. */
  statement: string;
  /** File the statement came from, when known. */
  file?: string;
}

export interface MigrationAnalysis {
  findings: MigrationFinding[];
  destructive: MigrationFinding[];
  risky: MigrationFinding[];
  statementCount: number;
  /** True when nothing in the migration can destroy data. */
  safe: boolean;
}

interface Rule {
  name: string;
  severity: Exclude<MigrationSeverity, 'safe'>;
  pattern: RegExp;
  message: string;
}

const RULES: Rule[] = [
  {
    name: 'drop-table',
    severity: 'destructive',
    pattern: /^\s*DROP\s+(?:FOREIGN\s+)?TABLE\b/i,
    message: 'Drops a table and every row in it.',
  },
  {
    name: 'drop-schema',
    severity: 'destructive',
    pattern: /^\s*DROP\s+SCHEMA\b/i,
    message: 'Drops a schema and everything inside it.',
  },
  {
    name: 'drop-database',
    severity: 'destructive',
    pattern: /^\s*DROP\s+DATABASE\b/i,
    message: 'Drops the entire database.',
  },
  {
    name: 'drop-column',
    severity: 'destructive',
    pattern: /\bALTER\s+TABLE\b[\s\S]*?\bDROP\s+COLUMN\b/i,
    message: 'Drops a column and all of its data.',
  },
  {
    name: 'truncate',
    severity: 'destructive',
    pattern: /^\s*TRUNCATE\b/i,
    message: 'Deletes every row in the table.',
  },
  {
    name: 'delete-without-where',
    severity: 'destructive',
    pattern: /^\s*DELETE\s+FROM\s+(?!.*\bWHERE\b)/i,
    message: 'Deletes every row in the table (no WHERE clause).',
  },
  {
    name: 'drop-type',
    severity: 'destructive',
    pattern: /^\s*DROP\s+TYPE\b/i,
    message: 'Drops a type that existing columns may depend on.',
  },
  {
    name: 'alter-column-type',
    severity: 'risky',
    pattern:
      /\bALTER\s+(?:TABLE|COLUMN)\b[\s\S]*?\bSET\s+DATA\s+TYPE\b|\bALTER\s+COLUMN\b[\s\S]*?\bTYPE\b/i,
    message: 'Changes a column type; values that cannot be cast will fail or be truncated.',
  },
  {
    name: 'set-not-null',
    severity: 'risky',
    pattern: /\bALTER\s+COLUMN\b[\s\S]*?\bSET\s+NOT\s+NULL\b/i,
    message: 'Adds NOT NULL; the migration fails if existing rows contain NULL.',
  },
  {
    name: 'rename',
    severity: 'risky',
    pattern: /\bRENAME\s+(?:TO|COLUMN)\b/i,
    message: 'Renames an object; code still using the old name will break.',
  },
  {
    name: 'drop-constraint',
    severity: 'risky',
    pattern: /\bDROP\s+CONSTRAINT\b/i,
    message: 'Drops a constraint, weakening data integrity guarantees.',
  },
  {
    name: 'add-unique',
    severity: 'risky',
    pattern: /\bADD\s+(?:CONSTRAINT\s+\S+\s+)?UNIQUE\b|\bCREATE\s+UNIQUE\s+INDEX\b/i,
    message: 'Adds a unique constraint; the migration fails if duplicates exist.',
  },
];

/** Drizzle writes this between statements instead of relying on semicolons. */
const BREAKPOINT = '--> statement-breakpoint';

/**
 * Replaces the breakpoint marker with a semicolon, padded so the string keeps
 * its original length and every later offset stays aligned.
 */
function normaliseBreakpoints(sql: string): string {
  return sql.replaceAll(BREAKPOINT, `;${' '.repeat(BREAKPOINT.length - 1)}`);
}

/**
 * Blanks comments and literal contents, preserving length and structure.
 * Quote delimiters are kept so statements remain recognisable.
 */
export function maskSqlLiterals(sql: string): string {
  const out = sql.split('');
  let index = 0;

  const blank = (from: number, to: number) => {
    for (let i = from; i < to && i < out.length; i += 1) {
      // Keep newlines so line structure (and -- comment ends) survive.
      if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' ';
    }
  };

  while (index < sql.length) {
    const char = sql[index];
    const next = sql[index + 1];

    // Line comment: -- to end of line.
    if (char === '-' && next === '-') {
      let end = sql.indexOf('\n', index);
      if (end === -1) end = sql.length;
      blank(index, end);
      index = end;
      continue;
    }

    // Block comment: /* ... */ (Postgres allows nesting).
    if (char === '/' && next === '*') {
      let depth = 1;
      let cursor = index + 2;
      while (cursor < sql.length && depth > 0) {
        if (sql[cursor] === '/' && sql[cursor + 1] === '*') {
          depth += 1;
          cursor += 2;
        } else if (sql[cursor] === '*' && sql[cursor + 1] === '/') {
          depth -= 1;
          cursor += 2;
        } else {
          cursor += 1;
        }
      }
      blank(index, cursor);
      index = cursor;
      continue;
    }

    // Quoted string or identifier. Doubling the quote escapes it.
    if (char === "'" || char === '"') {
      let cursor = index + 1;
      while (cursor < sql.length) {
        if (sql[cursor] === char) {
          if (sql[cursor + 1] === char) {
            cursor += 2;
            continue;
          }
          break;
        }
        cursor += 1;
      }
      blank(index + 1, cursor);
      index = cursor + 1;
      continue;
    }

    index += 1;
  }

  return out.join('');
}

/**
 * Backwards-compatible alias: returns the document with comments and literal
 * contents removed. Used by tests and by anything that only needs the text.
 */
export function stripSqlNoise(sql: string): string {
  return maskSqlLiterals(normaliseBreakpoints(sql));
}

interface SplitStatement {
  /** The statement exactly as the author wrote it. */
  text: string;
  /** The same statement with comments and literal contents blanked. */
  masked: string;
}

/**
 * Splits a SQL document into statements.
 *
 * Boundaries are found in the MASKED text, so a semicolon inside a string
 * literal or a comment cannot split a statement in two - while the returned
 * text comes from the original, so findings can quote real SQL.
 */
function splitWithMask(sql: string): SplitStatement[] {
  const normalised = normaliseBreakpoints(sql);
  const masked = maskSqlLiterals(normalised);

  const statements: SplitStatement[] = [];
  let start = 0;

  const push = (from: number, to: number) => {
    const text = normalised.slice(from, to).trim();
    if (text.length === 0) return;
    statements.push({ text, masked: masked.slice(from, to).trim() });
  };

  for (let index = 0; index < masked.length; index += 1) {
    if (masked[index] === ';') {
      push(start, index);
      start = index + 1;
    }
  }
  push(start, masked.length);

  return statements;
}

/** Splits a SQL file into statements, as written. */
export function splitStatements(sql: string): string[] {
  return splitWithMask(sql).map((statement) => statement.text);
}

/** Analyses one SQL document. */
export function analyzeSql(sql: string, file?: string): MigrationAnalysis {
  const statements = splitWithMask(sql);
  const findings: MigrationFinding[] = [];

  for (const statement of statements) {
    for (const rule of RULES) {
      if (rule.pattern.test(statement.masked)) {
        findings.push({
          severity: rule.severity,
          rule: rule.name,
          message: rule.message,
          // Quote the original text: "DROP TABLE notes" is actionable,
          // "DROP TABLE" is not.
          statement: truncate(statement.text.replace(/\s+/g, ' '), 160),
          file,
        });
      }
    }
  }

  return summarise(findings, statements.length);
}

/** Analyses several SQL files as one migration batch. */
export function analyzeSqlFiles(files: Array<{ path: string; sql: string }>): MigrationAnalysis {
  const findings: MigrationFinding[] = [];
  let statementCount = 0;

  for (const file of files) {
    const analysis = analyzeSql(file.sql, file.path);
    findings.push(...analysis.findings);
    statementCount += analysis.statementCount;
  }

  return summarise(findings, statementCount);
}

function summarise(findings: MigrationFinding[], statementCount: number): MigrationAnalysis {
  const destructive = findings.filter((finding) => finding.severity === 'destructive');
  const risky = findings.filter((finding) => finding.severity === 'risky');

  return {
    findings,
    destructive,
    risky,
    statementCount,
    safe: destructive.length === 0,
  };
}

function truncate(text: string, length: number): string {
  return text.length <= length ? text : `${text.slice(0, length - 1)}…`;
}
