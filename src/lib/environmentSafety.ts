// The public project references are identifiers, not credentials.
export const PRODUCTION_SUPABASE_HOST = 'usonvpamifgvqjzchnqq.supabase.co';
export const DEVELOPMENT_SUPABASE_HOST = 'yuqoypfoxinzavchsdgz.supabase.co';

export function isAllowedSupabaseUrl(raw: string, production: boolean): boolean {
  try {
    const value = raw.trim().replace(/^(['"])(.*)\1$/, '$2');
    const url = new URL(/^https?:\/\//i.test(value) ? value : 'https://' + value);
    const expected = production ? PRODUCTION_SUPABASE_HOST : DEVELOPMENT_SUPABASE_HOST;
    return url.protocol === 'https:' && url.hostname === expected &&
      !url.username && !url.password && !url.port &&
      (url.pathname === '/' || !url.pathname) && !url.search && !url.hash;
  } catch {
    return false;
  }
}

type RuntimeEnv = Record<string, string | undefined>;

export function assertServerSupabaseEnvironment(env: RuntimeEnv): void {
  // Vercel Preview and AI Studio/local development must never reach production.
  const production = env.VERCEL === '1' && env.VERCEL_ENV === 'production';
  for (const key of ['SUPABASE_URL', 'VITE_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL']) {
    const raw = env[key]?.trim();
    if (raw && !isAllowedSupabaseUrl(raw, production)) {
      throw new Error('Supabase environment mismatch: ' + key + ' must point to the ' +
        (production ? 'production' : 'development') + ' database. No database connection was opened.');
    }
  }
}
