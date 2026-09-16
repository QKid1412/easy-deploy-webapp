'use client';

/**
 * Interactive demos for the three things people usually want to see working:
 * a database write, a file upload, a Stripe checkout, and an email send.
 *
 * Everything here talks to the API routes. No secret ever reaches this file -
 * it runs in the browser.
 */
import { useState } from 'react';

type Status = { kind: 'idle' } | { kind: 'busy' } | { kind: 'ok'; message: string } | { kind: 'error'; message: string };

const idle: Status = { kind: 'idle' };

function StatusLine({ status }: { status: Status }) {
  if (status.kind === 'idle') return null;
  if (status.kind === 'busy') return <p className="text-xs text-slate-500">Working...</p>;

  return (
    <p className={status.kind === 'ok' ? 'text-xs text-emerald-400' : 'text-xs text-rose-400'}>
      {status.message}
    </p>
  );
}

async function readError(response: Response): Promise<string> {
  const body = await response.json().catch(() => null);
  const hint = body?.hint ? ` ${body.hint}` : '';
  return `${body?.error ?? response.statusText}${hint}`;
}

function Card({ title, description, children }: { title: string; description: string; children: React.ReactNode }) {
  return (
    <div className="space-y-3 rounded-lg border border-slate-800 p-4">
      <div>
        <h3 className="text-sm font-medium text-slate-200">{title}</h3>
        <p className="text-xs text-slate-500">{description}</p>
      </div>
      {children}
    </div>
  );
}

const inputClass =
  'w-full rounded border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-600 focus:border-slate-600 focus:outline-none';

const buttonClass =
  'rounded bg-slate-100 px-3 py-2 text-sm font-medium text-slate-900 transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-50';

export function DemoPanel() {
  return (
    <section className="space-y-4">
      <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-500">Try it</h2>
      <div className="grid gap-4">
        <NoteDemo />
        <UploadDemo />
        <CheckoutDemo />
        <EmailDemo />
      </div>
    </section>
  );
}

function NoteDemo() {
  const [title, setTitle] = useState('');
  const [status, setStatus] = useState<Status>(idle);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setStatus({ kind: 'busy' });

    const response = await fetch('/api/notes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, body: 'Created from the demo page.' }),
    });

    if (response.ok) {
      setTitle('');
      setStatus({ kind: 'ok', message: 'Saved to Neon via Drizzle.' });
    } else {
      setStatus({ kind: 'error', message: await readError(response) });
    }
  }

  return (
    <Card title="Database" description="Insert a row into Postgres with Drizzle.">
      <form onSubmit={submit} className="flex gap-2">
        <input
          className={inputClass}
          placeholder="Note title"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          required
          maxLength={200}
        />
        <button className={buttonClass} disabled={status.kind === 'busy'} type="submit">
          Save
        </button>
      </form>
      <StatusLine status={status} />
    </Card>
  );
}

function UploadDemo() {
  const [status, setStatus] = useState<Status>(idle);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);

    if (!(data.get('file') as File | null)?.size) {
      setStatus({ kind: 'error', message: 'Choose a file first.' });
      return;
    }

    setStatus({ kind: 'busy' });
    const response = await fetch('/api/uploads', { method: 'POST', body: data });

    if (response.ok) {
      const body = await response.json();
      form.reset();
      setStatus({ kind: 'ok', message: `Stored in R2 as ${body.upload.objectKey}` });
    } else {
      setStatus({ kind: 'error', message: await readError(response) });
    }
  }

  return (
    <Card title="Storage" description="Upload to R2; only metadata goes in the database.">
      <form onSubmit={submit} className="flex gap-2">
        <input
          type="file"
          name="file"
          className="w-full text-xs text-slate-400 file:mr-3 file:rounded file:border-0 file:bg-slate-800 file:px-3 file:py-2 file:text-xs file:text-slate-200"
        />
        <button className={buttonClass} disabled={status.kind === 'busy'} type="submit">
          Upload
        </button>
      </form>
      <StatusLine status={status} />
    </Card>
  );
}

function CheckoutDemo() {
  const [status, setStatus] = useState<Status>(idle);

  async function start() {
    setStatus({ kind: 'busy' });

    const response = await fetch('/api/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 1900, productName: 'Demo SaaS Pro' }),
    });

    if (!response.ok) {
      setStatus({ kind: 'error', message: await readError(response) });
      return;
    }

    const body = await response.json();
    if (body.url) {
      window.location.href = body.url as string;
    } else {
      setStatus({ kind: 'error', message: 'Stripe returned no checkout URL.' });
    }
  }

  return (
    <Card title="Payments" description="Create a Stripe Checkout Session ($19.00).">
      <button className={buttonClass} onClick={start} disabled={status.kind === 'busy'} type="button">
        Start checkout
      </button>
      <StatusLine status={status} />
      <p className="text-xs text-slate-600">
        In test mode use card 4242 4242 4242 4242 with any future expiry.
      </p>
    </Card>
  );
}

function EmailDemo() {
  const [email, setEmail] = useState('');
  const [status, setStatus] = useState<Status>(idle);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setStatus({ kind: 'busy' });

    const response = await fetch('/api/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: email, name: email.split('@')[0] }),
    });

    if (response.ok) {
      setEmail('');
      setStatus({ kind: 'ok', message: 'Sent through Resend.' });
    } else {
      setStatus({ kind: 'error', message: await readError(response) });
    }
  }

  return (
    <Card title="Email" description="Send the welcome template with Resend.">
      <form onSubmit={submit} className="flex gap-2">
        <input
          className={inputClass}
          type="email"
          placeholder="you@example.com"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          required
        />
        <button className={buttonClass} disabled={status.kind === 'busy'} type="submit">
          Send
        </button>
      </form>
      <StatusLine status={status} />
    </Card>
  );
}
