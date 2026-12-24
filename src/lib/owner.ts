/**
 * The account owner: the user whose phone is OWNER_PHONE. Only this user may
 * create and use API keys (MCP / agents) — not other OWNER-role users.
 */
export function isOwnerPhone(phone: string | null | undefined): boolean {
  const digits = (v: string) => v.replace(/\D/g, '');
  const owner = digits(process.env.OWNER_PHONE ?? '');
  return owner !== '' && digits(phone ?? '') === owner;
}
