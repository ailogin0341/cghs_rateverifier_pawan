# Development and production separation

**Do not put production credentials in AI Studio, local development, or Vercel Preview.**

- Production branch: `main` (existing live portal).
- Work branch: `development`. Start AI Studio testing from this branch; never push untested work directly to main.
- Development Supabase: `https://yuqoypfoxinzavchsdgz.supabase.co`, separate project; only schema and default test configuration, never real personnel/claims.
- Production Supabase: existing `usonvpamifgvqjzchnqq` project; do not run development SQL there.
- AI Studio Secrets: set SUPABASE_URL and SUPABASE_ANON_KEY (development publishable key), and SUPABASE_SERVICE_ROLE_KEY (development-only secret, server-side). Remove/update every stale SUPABASE_URL/VITE_SUPABASE_URL/NEXT_PUBLIC_SUPABASE_URL alias and every stale Supabase key alias. Do not copy production hash/session/OTP secrets or real personnel data. Create only test users.
- Vercel environment variables: keep Production credentials unchanged. Configure Preview and Development with the separate development credentials. Never expose service_role or other secret keys with VITE_ or NEXT_PUBLIC_ prefixes.
- In Vercel Settings → Environments → Production → Branch Tracking, turn off Auto-assign Custom Production Domains if supported. Keep production branch main. Manually build/review and promote a **production** deployment using production variables, not a development Preview deployment using development credentials.
- Development branch Git auto-deployment is disabled in vercel.json until its environment is configured. Manual previews must use dev only.
- Review migration SQL on development first. Vercel code deployment alone does not migrate Supabase schema. Apply approved forward-only migrations to production separately only when explicitly releasing; never overwrite production with dev or copy live records to dev.
- This branch has a fail-closed server/browser hostname guard; a wrong project URL must not connect.
