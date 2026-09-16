/**
 * File uploads - the R2 example.
 *
 * The pattern to copy:
 *   1. the file goes to R2
 *   2. only metadata (key, size, content type) goes to Postgres
 *   3. reads go through a short-lived signed URL when the bucket is private
 *
 * A private bucket is the default: nothing is world-readable unless the
 * project explicitly asks for a public bucket.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { desc, eq } from 'drizzle-orm';
import { getDb, uploads } from '@/db';
import { buildObjectKey, createStorage, isStorageConfigured } from '@/lib/storage';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MAX_BYTES = 10 * 1024 * 1024;

const ALLOWED_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'application/json',
]);

export async function GET() {
  if (!isStorageConfigured()) {
    return NextResponse.json({ error: 'Storage is not configured' }, { status: 503 });
  }

  const rows = await getDb().select().from(uploads).orderBy(desc(uploads.createdAt)).limit(50);
  const storage = createStorage();

  // Private objects are exposed through a short-lived signed URL, never a
  // permanent one.
  const withUrls = await Promise.all(
    rows.map(async (row) => ({
      ...row,
      url: row.publicUrl ?? (await storage.getSignedUrl(row.objectKey, { expiresIn: 900 })),
    })),
  );

  return NextResponse.json({ uploads: withUrls });
}

export async function POST(request: NextRequest) {
  if (!isStorageConfigured()) {
    return NextResponse.json(
      { error: 'Storage is not configured', hint: 'Run: vibe-deploy deploy' },
      { status: 503 },
    );
  }

  const formData = await request.formData().catch(() => null);
  const file = formData?.get('file');

  if (!formData || !(file instanceof File)) {
    return NextResponse.json(
      { error: 'Send multipart/form-data with a "file" field' },
      { status: 400 },
    );
  }

  if (file.size === 0) {
    return NextResponse.json({ error: 'File is empty' }, { status: 422 });
  }
  if (file.size > MAX_BYTES) {
    return NextResponse.json(
      { error: `File is larger than ${MAX_BYTES / 1024 / 1024}MB` },
      { status: 413 },
    );
  }

  const contentType = file.type || 'application/octet-stream';
  if (!ALLOWED_TYPES.has(contentType)) {
    return NextResponse.json(
      { error: `Unsupported content type: ${contentType}` },
      { status: 415 },
    );
  }

  const storage = createStorage();
  // buildObjectKey sanitises the filename - a name like "../../etc/passwd"
  // cannot escape the prefix.
  const key = buildObjectKey('uploads', file.name);

  const stored = await storage.upload({
    key,
    body: new Uint8Array(await file.arrayBuffer()),
    contentType,
  });

  const [record] = await getDb()
    .insert(uploads)
    .values({
      objectKey: stored.key,
      filename: file.name.slice(-255),
      contentType,
      sizeBytes: stored.size,
      publicUrl: stored.url,
    })
    .returning();

  return NextResponse.json(
    {
      upload: record,
      url: stored.url ?? (await storage.getSignedUrl(stored.key, { expiresIn: 900 })),
    },
    { status: 201 },
  );
}

export async function DELETE(request: NextRequest) {
  const id = request.nextUrl.searchParams.get('id');
  if (!id) {
    return NextResponse.json({ error: 'Missing "id" query parameter' }, { status: 400 });
  }

  const [record] = await getDb().select().from(uploads).where(eq(uploads.id, id)).limit(1);
  if (!record) {
    return NextResponse.json({ error: 'Upload not found' }, { status: 404 });
  }

  // Remove the object first: a dangling database row is recoverable, an
  // orphaned object that nothing points at is not.
  await createStorage().delete(record.objectKey);
  await getDb().delete(uploads).where(eq(uploads.id, id));

  return NextResponse.json({ deleted: id });
}
