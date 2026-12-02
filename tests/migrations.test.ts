/**
 * Destructive migration detection.
 *
 * Every rule here exists because getting it wrong means silently losing a
 * user's production data.
 */
import { describe, it, expect } from 'vitest';
import { analyzeSql, analyzeSqlFiles, splitStatements } from '../src/migrations/safety.js';
import { hashMigrations } from '../src/migrations/drizzle.js';

describe('comments and quoted text are never statements', () => {
  it('ignores line and block comments', () => {
    expect(analyzeSql('SELECT 1; -- DROP TABLE users\n/* DROP TABLE orders */').destructive).toEqual([]);
  });

  it('ignores string literals', () => {
    expect(analyzeSql("INSERT INTO t VALUES ('DROP TABLE users')").destructive).toEqual([]);
  });

  it('ignores quoted identifiers', () => {
    expect(analyzeSql('SELECT "drop table" FROM t').destructive).toEqual([]);
  });

  it('still flags the same statement when it is real', () => {
    expect(analyzeSql('DROP TABLE users;').destructive).toHaveLength(1);
  });
});

describe('splitStatements', () => {
  it('splits on semicolons', () => {
    expect(splitStatements('CREATE TABLE a (id int); CREATE TABLE b (id int);')).toHaveLength(2);
  });

  it('treats Drizzle statement breakpoints as separators', () => {
    const sql = 'CREATE TABLE a (id int)\n--> statement-breakpoint\nCREATE TABLE b (id int)';
    expect(splitStatements(sql)).toHaveLength(2);
  });

  it('ignores trailing whitespace and empty statements', () => {
    expect(splitStatements('SELECT 1;;;  \n')).toHaveLength(1);
  });
});

describe('analyzeSql - destructive statements', () => {
  const destructiveCases: Array<[string, string]> = [
    ['DROP TABLE "users";', 'drop-table'],
    ['DROP SCHEMA public CASCADE;', 'drop-schema'],
    ['DROP DATABASE app;', 'drop-database'],
    ['ALTER TABLE "users" DROP COLUMN "email";', 'drop-column'],
    ['TRUNCATE TABLE "sessions";', 'truncate'],
    ['DELETE FROM "users";', 'delete-without-where'],
    ['DROP TYPE "plan";', 'drop-type'],
  ];

  for (const [sql, rule] of destructiveCases) {
    it(`flags ${rule}`, () => {
      const analysis = analyzeSql(sql);

      expect(analysis.safe).toBe(false);
      expect(analysis.destructive).toHaveLength(1);
      expect(analysis.destructive[0].rule).toBe(rule);
    });
  }

  it('does not flag a targeted DELETE', () => {
    expect(analyzeSql("DELETE FROM users WHERE id = 1;").safe).toBe(true);
  });

  it('does not flag DROP inside a comment', () => {
    expect(analyzeSql('-- DROP TABLE users\nCREATE TABLE users (id int);').safe).toBe(true);
  });

  it('does not flag a column whose name contains "drop"', () => {
    const analysis = analyzeSql('ALTER TABLE t ADD COLUMN "drop_reason" text;');
    expect(analysis.safe).toBe(true);
  });
});

describe('analyzeSql - risky statements', () => {
  it('flags a column type change', () => {
    const analysis = analyzeSql('ALTER TABLE "users" ALTER COLUMN "age" TYPE integer;');
    expect(analysis.safe).toBe(true);
    expect(analysis.risky.some((finding) => finding.rule === 'alter-column-type')).toBe(true);
  });

  it('flags SET NOT NULL', () => {
    const analysis = analyzeSql('ALTER TABLE "users" ALTER COLUMN "email" SET NOT NULL;');
    expect(analysis.risky.some((finding) => finding.rule === 'set-not-null')).toBe(true);
  });

  it('flags renames', () => {
    const analysis = analyzeSql('ALTER TABLE "users" RENAME TO "accounts";');
    expect(analysis.risky.some((finding) => finding.rule === 'rename')).toBe(true);
  });

  it('flags a new unique constraint', () => {
    const analysis = analyzeSql('CREATE UNIQUE INDEX "users_email_idx" ON "users" ("email");');
    expect(analysis.risky.some((finding) => finding.rule === 'add-unique')).toBe(true);
  });

  it('flags dropping a constraint', () => {
    const analysis = analyzeSql('ALTER TABLE "orders" DROP CONSTRAINT "orders_user_fk";');
    expect(analysis.risky.some((finding) => finding.rule === 'drop-constraint')).toBe(true);
  });
});

describe('analyzeSql - safe statements', () => {
  it('treats an additive migration as safe with no findings', () => {
    const sql = [
      'CREATE TABLE "notes" ("id" serial PRIMARY KEY, "body" text);',
      '--> statement-breakpoint',
      'ALTER TABLE "notes" ADD COLUMN "created_at" timestamp DEFAULT now();',
      '--> statement-breakpoint',
      'CREATE INDEX "notes_created_idx" ON "notes" ("created_at");',
    ].join('\n');

    const analysis = analyzeSql(sql);

    expect(analysis.safe).toBe(true);
    expect(analysis.findings).toHaveLength(0);
    expect(analysis.statementCount).toBe(3);
  });

  it('handles an empty migration', () => {
    const analysis = analyzeSql('');
    expect(analysis.safe).toBe(true);
    expect(analysis.statementCount).toBe(0);
  });
});

describe('finding output', () => {
  it('quotes the original SQL, including table and column names', () => {
    const analysis = analyzeSql('ALTER TABLE "uploads" DROP COLUMN "public_url";');

    expect(analysis.destructive[0].statement).toContain('uploads');
    expect(analysis.destructive[0].statement).toContain('public_url');
  });

  it('does not split a statement on a semicolon inside a string literal', () => {
    const analysis = analyzeSql("INSERT INTO t (note) VALUES ('a;DROP TABLE users');");

    expect(analysis.statementCount).toBe(1);
    expect(analysis.safe).toBe(true);
  });

  it('does not split a statement on a semicolon inside a comment', () => {
    const analysis = analyzeSql('CREATE TABLE a (id int) /* ok; DROP TABLE b */;');

    expect(analysis.statementCount).toBe(1);
    expect(analysis.safe).toBe(true);
  });

  it('truncates very long statements for display', () => {
    const analysis = analyzeSql(`DROP TABLE "${'x'.repeat(400)}";`);
    expect(analysis.destructive[0].statement.length).toBeLessThanOrEqual(160);
  });
});

describe('analyzeSqlFiles', () => {
  it('aggregates findings across files and records their origin', () => {
    const analysis = analyzeSqlFiles([
      { path: 'drizzle/0000_init.sql', sql: 'CREATE TABLE a (id int);' },
      { path: 'drizzle/0001_drop.sql', sql: 'DROP TABLE a;' },
    ]);

    expect(analysis.safe).toBe(false);
    expect(analysis.destructive[0].file).toBe('drizzle/0001_drop.sql');
    expect(analysis.statementCount).toBe(2);
  });
});

describe('hashMigrations', () => {
  it('is stable for the same content', () => {
    const files = [{ path: 'a.sql', sql: 'CREATE TABLE a (id int);' }];
    expect(hashMigrations([...files])).toBe(hashMigrations([...files]));
  });

  it('is order-independent', () => {
    const a = { path: 'a.sql', sql: 'SELECT 1;' };
    const b = { path: 'b.sql', sql: 'SELECT 2;' };
    expect(hashMigrations([a, b])).toBe(hashMigrations([b, a]));
  });

  it('changes when the SQL changes', () => {
    const before = hashMigrations([{ path: 'a.sql', sql: 'SELECT 1;' }]);
    const after = hashMigrations([{ path: 'a.sql', sql: 'SELECT 2;' }]);
    expect(before).not.toBe(after);
  });
});
