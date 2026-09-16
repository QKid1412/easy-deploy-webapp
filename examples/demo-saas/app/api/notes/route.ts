/**
 * Notes CRUD - the database example.
 *
 * Demonstrates Drizzle against Neon: a typed schema, parameterised queries
 * (so user input can never become SQL), and validation at the edge.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb, notes } from '@/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const createNoteSchema = z.object({
  title: z.string().trim().min(1, 'Title is required').max(200),
  body: z.string().trim().max(10_000).default(''),
});

export async function GET() {
  try {
    const rows = await getDb().select().from(notes).orderBy(desc(notes.createdAt)).limit(50);
    return NextResponse.json({ notes: rows });
  } catch (error) {
    return problem('Could not list notes', error);
  }
}

export async function POST(request: NextRequest) {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be JSON' }, { status: 400 });
  }

  const parsed = createNoteSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid note', issues: parsed.error.issues.map((issue) => issue.message) },
      { status: 422 },
    );
  }

  try {
    const [created] = await getDb().insert(notes).values(parsed.data).returning();
    return NextResponse.json({ note: created }, { status: 201 });
  } catch (error) {
    return problem('Could not create the note', error);
  }
}

export async function DELETE(request: NextRequest) {
  const id = request.nextUrl.searchParams.get('id');
  if (!id) {
    return NextResponse.json({ error: 'Missing "id" query parameter' }, { status: 400 });
  }

  try {
    const [deleted] = await getDb().delete(notes).where(eq(notes.id, id)).returning();
    if (!deleted) return NextResponse.json({ error: 'Note not found' }, { status: 404 });
    return NextResponse.json({ deleted: deleted.id });
  } catch (error) {
    return problem('Could not delete the note', error);
  }
}

/**
 * Database errors can embed the connection string, so the client gets a
 * generic message while the detail stays in the server log.
 */
function problem(message: string, error: unknown): NextResponse {
  console.error(message, error);
  const configured = Boolean(process.env.DATABASE_URL);

  return NextResponse.json(
    {
      error: message,
      hint: configured
        ? 'Have the migrations run? Try: vibe-deploy deploy'
        : 'DATABASE_URL is not set. Run: vibe-deploy deploy',
    },
    { status: 500 },
  );
}
