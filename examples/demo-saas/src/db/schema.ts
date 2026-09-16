/**
 * Database schema.
 *
 * Two tables, deliberately small:
 *
 *  - `notes`   the "one database table" the app is built around
 *  - `uploads` file METADATA only
 *
 * The second one is the important pattern: bytes live in R2, and Postgres
 * stores just the key, size and content type. Never put file contents in a
 * database column - it makes backups enormous and reads slow.
 */
import { sql } from 'drizzle-orm';
import { bigint, index, pgTable, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';

export const notes = pgTable(
  'notes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    title: varchar('title', { length: 200 }).notNull(),
    body: text('body').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => ({
    createdAtIdx: index('notes_created_at_idx').on(table.createdAt),
  }),
);

export const uploads = pgTable(
  'uploads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Object key in the R2 bucket - the only pointer to the actual bytes. */
    objectKey: text('object_key').notNull().unique(),
    filename: varchar('filename', { length: 255 }).notNull(),
    contentType: varchar('content_type', { length: 127 }).notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    /** Public URL, only set when the bucket is served publicly. */
    publicUrl: text('public_url'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => ({
    createdAtIdx: index('uploads_created_at_idx').on(table.createdAt),
  }),
);

export type Note = typeof notes.$inferSelect;
export type NewNote = typeof notes.$inferInsert;
export type Upload = typeof uploads.$inferSelect;
export type NewUpload = typeof uploads.$inferInsert;
