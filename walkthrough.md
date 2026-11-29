# Security Summary

**Reviewed Files**: 22 (Backend API servers, Supabase RLS & storage schema, Vercel configuration, and React client modules)
**Issues Resolved**: 16 (13 fixed directly in code; 3 requiring live Supabase/Vercel follow-up or upstream library monitoring)

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Unauthenticated AI Bill Extraction | `server.ts` | 388 | The AI bill OCR endpoint accepted requests without checking user sign-in or limiting batch volume/rate, allowing unauthenticated abuse of the server's Gemini API quota. | High | Fixed | Added `verifySupabaseSessionIfConfigured`, per-user/IP rate limiting (25 batches/15 min), strict MIME allowlist (`jpeg`, `png`, `webp`, `pdf`), max 25 files, 15 MB per-file cap, 200k text cap, and authenticated frontend calls. |
| Unauthenticated Hardware & Mobile Scanner Routes | `systemScanServer.ts`, `mobileScanServer.ts` | 237, 342 | Scanner enumeration, desktop scan execution, and QR pairing session creation lacked server session checks and trusted client-supplied usernames. | High | Fixed | Protected `/api/system-scanner/*` and `POST /api/mobile-scan/sessions` with `verifySupabaseSessionIfConfigured`, bound actor usernames to verified server profile identities, capped active QR sessions at 200, and rate-limited pairing. |
| Unauthenticated Diagnostics Endpoint | `supabaseServer.ts` | 888 | The `/api/supabase/health` route returned internal database/storage probe errors to unauthenticated callers. | Medium | Fixed | Restricted `/api/supabase/health` with `requireSupabaseAuth` and `requireAdminRole`, and replaced raw database error strings with safe status messages. |
| Host Header Injection in QR Links | `mobileScanServer.ts` | 195 | Mobile QR pairing URLs trusted unvalidated `Host` and `X-Forwarded-Host` headers, risking phishing or poisoned pairing links. | Medium | Fixed | Updated `buildPublicOrigin()` to prefer configured non-local `APP_URL`, ignore `X-Forwarded-Host`, and validate `Host` and `X-Forwarded-Proto` against strict allowlists. |
| Cross-Origin API Access & Missing Security Headers | `server.ts`, `vercel.json` | 297, 55 | API endpoints lacked origin validation and responses omitted standard browser security headers and dotfile/source access blocks. | Medium | Fixed | Added strict `/api` origin allowlisting, blocked direct HTTP access to dotfiles (`.env*`, `.git*`), `.sql`, config, and server `.ts` files, disabled `x-powered-by`, and added `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, `Strict-Transport-Security`, and iframe-compatible CSP headers. |
| Weak Browser Randomness & Formula Injection in Exports | `src/utils/crypto.ts`, `src/utils/calculations.ts` | 161, 298 | Generated temporary passwords/device IDs used `Math.random()`, and Excel exports wrote unescaped text that could trigger spreadsheet formulas. | Medium | Fixed | Replaced `Math.random()` with `window.crypto.getRandomValues` CSPRNG and prefixed leading `=`, `+`, `-`, `@`, tab, or carriage-return characters with `'` in exported Excel cells. |
| Excel Upload Content Validation | `claimPortalServer.ts`, `src/utils/calculations.ts` | 429, 490 | Excel imports trusted file extensions without inspecting binary signatures or disabling embedded formula parsing. | Medium | Fixed | Added `hasValidExcelMagicBytes()` checks for `.xlsx` (ZIP signature) and `.xls` (OLE2/BIFF signature), enforced 20 MB and row/column caps, and disabled formula/HTML cell extraction during parsing. |
| Login Brute-Force & Mobile Reset Account Leak | `supabaseServer.ts` | 1371, 1841 | Sign-in lacked server-side per-IP/per-account lockout enforcement, and mobile recovery verification leaked matching usernames in JSON responses. | Medium | Fixed | Added bounded sliding-window rate limits and account lockout enforcement using `system_config` thresholds, tightened recovery rate limits, removed username fields from verification responses, and masked upstream auth error text. |
| Client-Side Secret Lookup & Hardcoded Reset Hint | `server.ts`, `src/components/AuthModals.tsx` | 54, 655 | Backend key lookup checked `VITE_GEMINI_API_KEY`, and the local fallback reset notice hinted a static admin key string. | Low | Fixed | Removed `VITE_GEMINI_API_KEY` from server key resolution and removed the hardcoded secret hint from the reset modal. |
| Legacy Browser Auth Storage Cleanup | `src/utils/storage.ts`, `src/App.tsx` | 204, 432 | Previously cached local fallback account/config keys in `localStorage` could linger after switching to Supabase Auth mode. | Low | Fixed | Added `purgeLocalAuthArtifacts()` and invoked it during Supabase backend initialization to clear stale local fallback credentials/keys. |
| Supabase RLS & Storage Policy Hardening | `supabase_schema.sql` | 417, 960, 1000 | `medical_claims` had an `ALL` admin policy alongside client grants, `user_work` allowed client creation of `__claim_portal__::` fallback IDs, and `claim-excels` storage policy checked JWT text directly instead of `public.is_admin()`. | High | Needs Follow-Up | Hardened `supabase_schema.sql` policies and revoked client `INSERT/UPDATE/DELETE` on `medical_claims` and `claim_import_history`. **Action Required**: Re-run the updated `/supabase_schema.sql` in your live Supabase SQL Editor so live database policies match. |
| Persistent Claim Signing Secrets | `.env.example` | 1 | Ephemeral fallback secrets rotate on cold server restarts if `CLAIM_HASH_SECRET`, `CLAIM_SESSION_SECRET`, and `OTP_SECRET` are unset in deployment. | Medium | Needs Follow-Up | Added empty variable declarations to `.env.example`. **Action Required**: Add random server-only secrets for `CLAIM_HASH_SECRET`, `CLAIM_SESSION_SECRET`, and `OTP_SECRET` in Vercel Environment Variables (`SUPABASE_SERVICE_ROLE_KEY` remains server-only). |
| Spreadsheet Parser Library Advisory (`xlsx@0.18.5`) | `package.json` | 35 | The installed `xlsx@0.18.5` package has two known upstream vulnerabilities with no patched release published on npm, and legacy `.xls` support requires keeping it. | Medium | Needs Follow-Up | Mitigated exposure by rejecting non-Excel magic bytes, enforcing 20 MB and 50,000-row / 200-column limits, restricting uploads to signed-in users, and disabling formula/HTML parsing. Monitor upstream for a fixed release. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Service-Role & API Key Isolation | `supabaseServer.ts`, `server.ts`, `src/` | `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, and SMS/OTP credentials are read only on the backend (`server.ts`, `supabaseServer.ts`). No `VITE_*` private key or service-role key exists in `src/`. |
| Claim Verification Lookup | `claimPortalServer.ts` | Validates 9-digit CISF No. and 11-digit Account No., preserves leading zeros, hashes account numbers with HMAC-SHA256 on the server, returns `400 Invalid CISF No. or Account No.` only for malformed inputs, and returns `404 Record Not Found. Please Contact Your Unit Administrator.` for valid-format non-matching lookups. |
| Shared Claim Register Deduplication | `supabase_schema.sql`, `claimPortalServer.ts` | Authenticated users and admins upload through server routes invoking the transactional `import_medical_claims_batch` RPC under `service_role` with `pg_advisory_xact_lock`, preventing duplicate counts across shared uploads. |
| Private Bill Documents Storage | `supabase_schema.sql`, `supabaseServer.ts` | `bill-documents` and `claim-excels` buckets are private (`public = FALSE`). Signed download URLs expire shortly and verify ownership or `public.is_admin()`. |
| Role Privilege Escalation Guard | `supabase_schema.sql`, `supabaseServer.ts` | `prevent_self_privilege_escalation` database trigger blocks non-admin users from altering `role`, `status`, or `approval_status` on their `profiles` row, and `admin_roles` writes require `service_role`. |

---

## PoC Verification

### 1. Unauthenticated AI OCR & Scanner Route Access
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Session Check on Expensive & Privileged Backend Routes |
| Impact | High |
| Affected File | `server.ts:388`, `systemScanServer.ts:237`, `mobileScanServer.ts:342`, `supabaseServer.ts:888` |
| Test Scenario | Send unauthenticated `POST /api/extract-bill`, `GET /api/system-scanner/devices`, `POST /api/mobile-scan/sessions`, and `GET /api/supabase/health` requests with Supabase configured on the server. |

#### How It Was Fixed
Attached `verifySupabaseSessionIfConfigured` to OCR, system scanner, and mobile QR session creation routes, and gated `/api/supabase/health` with `requireSupabaseAuth` plus `requireAdminRole`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Unauthenticated request hits `POST /api/extract-bill` or `GET /api/system-scanner/devices` without an `Authorization: Bearer <jwt>` header. | Enters route middleware |
| 2 | `verifySupabaseSessionIfConfigured` (`supabaseServer.ts:813`) checks `isSupabaseConfiguredOnServer()` and calls `requireSupabaseAuth`. | Missing Bearer token detected |
| 3 | Middleware returns HTTP `401` `{ error: "Missing authentication token." }` before reaching Gemini API, OS scanner commands, or session creation. | **Handled Safely** |

#### Conclusion
**Fix Verified** - Unauthenticated callers cannot invoke AI extraction, local scanner commands, QR pairing session creation, or admin health diagnostics when Supabase authentication is active.

---

### 2. Host Header Spoofing in Mobile Pairing URLs
#### Summary
| Field | Value |
|---|---|
| Issue Type | Untrusted HTTP Header Used in Link Construction |
| Impact | Medium |
| Affected File | `mobileScanServer.ts:195` |
| Test Scenario | Request `buildPublicOrigin()` with spoofed headers `X-Forwarded-Host: evil.attacker.com` and `Host: evil;bad`. |

#### How It Was Fixed
`buildPublicOrigin()` now prefers non-local `APP_URL`, ignores `X-Forwarded-Host`, validates `Host` against `/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/`, and restricts `X-Forwarded-Proto` strictly to `http` or `https`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Malicious request includes `X-Forwarded-Host: evil.attacker.com` and malformed `Host: evil;bad`. | Enters `buildPublicOrigin` |
| 2 | Function ignores `X-Forwarded-Host`; `SAFE_HOST_REGEX.test(rawHostHeader)` fails on `evil;bad` and falls back to `localhost:3000`. | Spoofed host discarded |
| 3 | Pairing URL uses only the trusted origin or local LAN interface. | **Handled Safely** |

#### Conclusion
**Fix Verified** - Attackers cannot inject arbitrary external domains into QR pairing URLs via HTTP request headers.

---

### 3. Malicious or Spoofed Excel Upload & Spreadsheet Formula Injection
#### Summary
| Field | Value |
|---|---|
| Issue Type | File Content Spoofing & Spreadsheet Formula Execution |
| Impact | Medium |
| Affected File | `claimPortalServer.ts:429`, `src/utils/calculations.ts:298` |
| Test Scenario | Upload a plain-text payload renamed to `fake.xlsx` into `parseMedicalClaimsExcel()`, and pass `=CMD|' /C calc'!A0` into `sanitizeExcelCellText()`. |

#### How It Was Fixed
Added binary signature verification (`PK\x03\x04` for `.xlsx`, OLE2/BIFF for `.xls`), disabled formula/HTML parsing in `XLSX.read`, and prefixed formula-triggering leading characters (`=`, `+`, `-`, `@`, `\t`, `\r`) with an apostrophe on export.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Plain-text buffer with `.xlsx` filename reaches `parseMedicalClaimsExcel()` (`claimPortalServer.ts:456`). | Enters parser |
| 2 | `hasValidExcelMagicBytes(buffer, '.xlsx')` checks leading bytes (`0x50 0x4B`) and fails immediately before `XLSX.read()`. | Rejects spoofed upload |
| 3 | Exported string `=CMD|' /C calc'!A0` passes through `sanitizeExcelCellText()` (`src/utils/calculations.ts:298`), returning `'=CMD|' /C calc'!A0`. | **Handled Safely** |

#### Conclusion
**Fix Verified** - Spoofed non-Excel binaries are rejected prior to parsing, and exported formula payloads are rendered inert as literal text.

---

### 4. Sensitive Repo File Exposure & Untrusted Cross-Origin API Requests
#### Summary
| Field | Value |
|---|---|
| Issue Type | Direct Source/Config Exposure & Permissive Cross-Origin Requests |
| Impact | Medium |
| Affected File | `server.ts:325`, `server.ts:351` |
| Test Scenario | Request `GET /supabase_schema.sql` / `GET /.env.example` and send an API request with `Origin: https://evil.example`. |

#### How It Was Fixed
Added middleware in `server.ts` returning HTTP `404` for dotfiles, `.sql` files, config files, and backend `.ts` files, and enforced strict `/api` origin checking returning HTTP `403` for untrusted cross-origin browser requests.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `GET /.env.example` or `GET /supabase_schema.sql` arrives at Express (`server.ts:325`). | Dotfile/blocked file matched |
| 2 | Handler sends HTTP `404 Not found` before static/Vite middleware serves the workspace root. | File access blocked |
| 3 | `POST /api/claims/verify` with `Origin: https://evil.example` hits `isOriginAllowed()` (`server.ts:277`) and receives HTTP `403`. | **Handled Safely** |

#### Conclusion
**Fix Verified** - Sensitive server/database files cannot be downloaded over HTTP and unauthorized third-party sites are blocked from making cross-origin API calls.
