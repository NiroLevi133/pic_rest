'use client';

import { useEffect, useState } from 'react';
import { Bot, Check, Copy, KeyRound, Loader2, Plus, Trash2 } from 'lucide-react';

interface ApiKeyRow {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

const fmt = (d: string | null) => (d ? new Date(d).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' }) : 'אף פעם');

function CopyBox({ text, label }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard blocked — the text is still selectable */ }
  }
  return (
    <div>
      {label && <div className="text-xs text-[var(--text-muted)] mb-1">{label}</div>}
      <div className="flex items-start gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface2)] p-2">
        <code dir="ltr" className="flex-1 min-w-0 text-xs font-mono break-all whitespace-pre-wrap text-left select-all">{text}</code>
        <button type="button" onClick={copy} className="shrink-0 text-[var(--text-muted)] hover:text-[var(--text)]" aria-label="העתק">
          {copied ? <Check className="w-4 h-4 text-[var(--success)]" /> : <Copy className="w-4 h-4" />}
        </button>
      </div>
    </div>
  );
}

/** Personal API keys + how to connect an agent over MCP. */
export default function ApiKeysSection() {
  const [keys, setKeys] = useState<ApiKeyRow[] | null>(null);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [hidden, setHidden] = useState(false);
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const mcpUrl = `${origin}/api/mcp`;

  async function load() {
    const res = await fetch('/api/settings/api-keys').catch(() => null);
    if (res?.status === 403) { setHidden(true); return; } // only the account owner connects agents
    const d = await res?.json().catch(() => null);
    if (d?.success) setKeys(d.data);
    else setError(d?.error ?? 'טעינת המפתחות נכשלה');
  }
  useEffect(() => { load(); }, []);

  async function create() {
    setCreating(true);
    setError('');
    const d = await fetch('/api/settings/api-keys', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
    }).then((r) => r.json()).catch(() => null);
    setCreating(false);
    if (!d?.success) { setError(d?.error ?? 'יצירת המפתח נכשלה'); return; }
    setNewKey(d.data.key);
    setName('');
    load();
  }

  async function revoke(k: ApiKeyRow) {
    if (!confirm(`לבטל את המפתח "${k.name}"? סוכנים שמשתמשים בו יפסיקו לעבוד.`)) return;
    const d = await fetch(`/api/settings/api-keys/${k.id}`, { method: 'DELETE' }).then((r) => r.json()).catch(() => null);
    if (!d?.success) setError(d?.error ?? 'הביטול נכשל');
    load();
  }

  const shownKey = newKey ?? 'pr_…';
  if (hidden) return null;

  return (
    <section className="card space-y-4">
      <div>
        <h2 className="font-semibold flex items-center gap-2"><Bot className="w-5 h-5 text-[var(--accent)]" /> חיבור סוכנים (MCP)</h2>
        <p className="text-xs text-[var(--text-muted)] mt-1">
          מפתח API מאפשר לסוכן AI (Claude Code, Cursor, n8n) לעבוד בשמך: הצעות מחיר, גלריה, גנרוט תמונות ונתוני הדשבורד — עם אותן הרשאות שיש לך באתר. שמור את המפתח כמו סיסמה.
        </p>
      </div>

      {newKey && (
        <div className="rounded-xl border border-[var(--accent)]/40 bg-[var(--accent-dim)] p-3 space-y-2">
          <p className="text-sm font-medium">המפתח החדש — מוצג פעם אחת בלבד. העתק אותו עכשיו:</p>
          <CopyBox text={newKey} />
        </div>
      )}

      <div className="flex gap-2">
        <input className="input flex-1" placeholder="שם למפתח (למשל: Claude במחשב)" value={name} maxLength={80}
          onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !creating && create()} />
        <button type="button" className="btn-primary shrink-0" onClick={create} disabled={creating}>
          {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />} מפתח חדש
        </button>
      </div>
      {error && <p className="text-sm text-[var(--error)]">{error}</p>}

      {keys === null ? (
        <Loader2 className="w-4 h-4 animate-spin text-[var(--text-muted)]" />
      ) : keys.length === 0 ? (
        <p className="text-sm text-[var(--text-muted)]">אין מפתחות פעילים.</p>
      ) : (
        <ul className="divide-y divide-[var(--border)]">
          {keys.map((k) => (
            <li key={k.id} className="flex items-center gap-3 py-2">
              <KeyRound className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium truncate">{k.name}</div>
                <div className="text-xs text-[var(--text-muted)]">
                  <span dir="ltr" className="font-mono">{k.prefix}…</span> · נוצר {fmt(k.createdAt)} · שימוש אחרון {fmt(k.lastUsedAt)}
                </div>
              </div>
              <button type="button" onClick={() => revoke(k)} className="text-[var(--text-muted)] hover:text-[var(--error)]" aria-label={`בטל את ${k.name}`}>
                <Trash2 className="w-4 h-4" />
              </button>
            </li>
          ))}
        </ul>
      )}

      <details className="text-sm">
        <summary className="cursor-pointer font-medium">איך מחברים סוכן</summary>
        <div className="space-y-3 mt-3">
          <CopyBox label="כתובת ה-MCP" text={mcpUrl} />
          <CopyBox label="Claude Code (בטרמינל)" text={`claude mcp add --transport http pic-rest ${mcpUrl} --header "Authorization: Bearer ${shownKey}"`} />
          <CopyBox label="Cursor / קובץ mcp.json" text={JSON.stringify({ mcpServers: { 'pic-rest': { url: mcpUrl, headers: { Authorization: `Bearer ${shownKey}` } } } }, null, 2)} />
        </div>
      </details>
    </section>
  );
}
