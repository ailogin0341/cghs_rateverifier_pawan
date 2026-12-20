import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { isAllowedSupabaseUrl } from './environmentSafety.ts';

let cachedClient: SupabaseClient | null = null;
let cachedConfigKey = '';

export function getBrowserSupabaseClient(url?: string, anonKey?: string): SupabaseClient | null {
  const envUrl = String(url || import.meta.env.VITE_SUPABASE_URL || '').trim();
  const production = import.meta.env.VITE_VERCEL_ENV === 'production' ||
    (typeof window !== 'undefined' && window.location.hostname === 'cghs-rateverifier-pawan.vercel.app');
  if (envUrl && !isAllowedSupabaseUrl(envUrl, production)) {
    cachedClient = null;
    cachedConfigKey = '';
    console.error('Supabase environment mismatch: database connection blocked.');
    return null;
  }
  const candidateAnon = String(anonKey || import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();
  const envAnon = candidateAnon.startsWith('sb_secret_') ? '' : candidateAnon;
  if (!envUrl || !envAnon) {
    return cachedClient;
  }

  const nextKey = `${envUrl}::${envAnon}`;
  if (cachedClient && cachedConfigKey === nextKey) {
    return cachedClient;
  }

  cachedConfigKey = nextKey;
  cachedClient = createClient(envUrl, envAnon, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      storageKey: 'cghs_supabase_auth',
    },
  });
  return cachedClient;
}
