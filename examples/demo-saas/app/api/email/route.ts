/**
 * Transactional email - the Resend example.
 *
 * Note the deliberate limitation: this endpoint only ever sends the welcome
 * template, to one recipient. An endpoint that forwards arbitrary HTML to an
 * arbitrary address is an open relay, and spammers find those quickly.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { isEmailConfigured, sendEmail, welcomeTemplate } from '@/lib/email';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const sendSchema = z.object({
  to: z.string().email(),
  name: z.string().trim().min(1).max(80).default('there'),
});

export async function POST(request: NextRequest) {
  if (!isEmailConfigured()) {
    return NextResponse.json(
      { error: 'Email is not configured', hint: 'Run: vibe-deploy deploy' },
      { status: 503 },
    );
  }

  const payload = await request.json().catch(() => ({}));
  const parsed = sendSchema.safeParse(payload);

  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request', issues: parsed.error.issues.map((issue) => issue.message) },
      { status: 422 },
    );
  }

  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? request.nextUrl.origin;
  const template = welcomeTemplate(parsed.data.name, appUrl);

  try {
    const result = await sendEmail({
      to: parsed.data.to,
      subject: template.subject,
      html: template.html,
    });

    return NextResponse.json({ id: result.id, to: parsed.data.to });
  } catch (error) {
    console.error('Email send failed', error);
    const message = error instanceof Error ? error.message : 'Unknown error';

    return NextResponse.json(
      {
        error: 'Could not send the email',
        hint: /domain/i.test(message)
          ? 'Verify your sending domain in the Resend dashboard.'
          : 'Check RESEND_API_KEY and RESEND_FROM_EMAIL.',
      },
      { status: 502 },
    );
  }
}
