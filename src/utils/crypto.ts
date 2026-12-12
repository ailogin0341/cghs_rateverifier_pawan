const PASSWORD_SALT = '::CISF_SALT_2026::';

/**
 * Pure-JS RFC 6234 SHA-256 fallback so hashing works reliably even in
 * non-HTTPS / file:// / restricted iframe environments where crypto.subtle
 * may be undefined.
 */
function sha256Fallback(message: string): string {
  const bytes = new TextEncoder().encode(message);
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);

  const l = bytes.length;
  const bitLen = l * 8;
  const padLen = ((l + 9 + 63) & ~63);
  const padded = new Uint8Array(padLen);
  padded.set(bytes);
  padded[l] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padLen - 4, bitLen >>> 0, false);

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < padLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = H[0], b = H[1], c = H[2], d = H[3];
    let e = H[4], f = H[5], g = H[6], h = H[7];

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }

  return Array.from(H)
    .map((x) => x.toString(16).padStart(8, '0'))
    .join('');
}

export function hashPasswordSync(password: string): string {
  return sha256Fallback(password + PASSWORD_SALT);
}

export async function hashPassword(password: string): Promise<string> {
  const salted = password + PASSWORD_SALT;
  try {
    if (typeof window !== 'undefined' && window.crypto?.subtle?.digest) {
      const data = new TextEncoder().encode(salted);
      const hashBuffer = await window.crypto.subtle.digest('SHA-256', data);
      return Array.from(new Uint8Array(hashBuffer))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
  } catch {
    // Fallback below if subtle.digest fails in restricted context
  }
  return sha256Fallback(salted);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (!hash) return false;
  const computed = await hashPassword(password);
  return computed === hash;
}

export function validatePassword(pwd: string): string[] {
  const errors: string[] = [];
  if (pwd.length < 8) errors.push('at least 8 characters');
  if (!/[A-Z]/.test(pwd)) errors.push('one uppercase letter');
  if (!/[a-z]/.test(pwd)) errors.push('one lowercase letter');
  if (!/[0-9]/.test(pwd)) errors.push('one number');
  if (!/[!@#$%^&*(),.?":{}|<>_\-+=[\]\\/~`;]/.test(pwd)) errors.push('one special character');
  return errors;
}

export function getPasswordStrength(pwd: string): {
  score: number;
  label: string;
  barClass: string;
  textClass: string;
  width: string;
} {
  let score = 0;
  if (pwd.length >= 8) score++;
  if (pwd.length >= 12) score++;
  if (/[A-Z]/.test(pwd) && /[a-z]/.test(pwd)) score++;
  if (/[0-9]/.test(pwd)) score++;
  if (/[!@#$%^&*(),.?":{}|<>_\-+=[\]\\/~`;]/.test(pwd)) score++;

  const levels = [
    { label: 'Very Weak', barClass: 'bg-red-600', textClass: 'text-red-600', width: '20%' },
    { label: 'Weak', barClass: 'bg-orange-500', textClass: 'text-orange-600', width: '40%' },
    { label: 'Fair', barClass: 'bg-amber-500', textClass: 'text-amber-600', width: '60%' },
    { label: 'Good', barClass: 'bg-blue-600', textClass: 'text-blue-600', width: '80%' },
    { label: 'Strong', barClass: 'bg-emerald-600', textClass: 'text-emerald-600', width: '100%' },
  ];

  const level = levels[Math.min(score, 4)];
  return { score, ...level };
}

export type AdminPasswordStrengthLevel = 'Weak' | 'Medium' | 'Strong';

export interface AdminRecoveryPasswordEvaluation {
  checks: {
    minLength: boolean;
    upper: boolean;
    lower: boolean;
    digit: boolean;
    special: boolean;
  };
  mandatoryPassed: boolean;
  strength: AdminPasswordStrengthLevel;
  barClass: string;
  textClass: string;
  widthPct: number;
  hint: string;
}

export function evaluateAdminRecoveryPassword(pwd: string): AdminRecoveryPasswordEvaluation {
  const checks = {
    minLength: pwd.length >= 8,
    upper: /[A-Z]/.test(pwd),
    lower: /[a-z]/.test(pwd),
    digit: /[0-9]/.test(pwd),
    special: /[!@#$%^&*(),.?":{}|<>_\-+=[\]\\/~`;]/.test(pwd),
  };

  const mandatoryPassed =
    checks.minLength && checks.upper && checks.lower && checks.digit && checks.special;

  const hasPredictablePattern =
    /(.)\1{2,}/.test(pwd) ||
    /(?:0123|1234|2345|3456|4567|5678|6789|9876|qwerty|asdf|zxcv|admin|password)/i.test(pwd);

  if (!mandatoryPassed) {
    return {
      checks,
      mandatoryPassed: false,
      strength: 'Weak',
      barClass: 'bg-red-600',
      textClass: 'text-red-700',
      widthPct: pwd.length === 0 ? 0 : 33,
      hint: 'Complete all 5 required rules below before resetting.',
    };
  }

  if (pwd.length >= 12 && !hasPredictablePattern) {
    return {
      checks,
      mandatoryPassed: true,
      strength: 'Strong',
      barClass: 'bg-emerald-600',
      textClass: 'text-emerald-700',
      widthPct: 100,
      hint: 'Strong administrator passphrase with high length and entropy.',
    };
  }

  return {
    checks,
    mandatoryPassed: true,
    strength: 'Medium',
    barClass: 'bg-amber-500',
    textClass: 'text-amber-700',
    widthPct: 68,
    hint:
      pwd.length < 12
        ? 'Minimum rules met. Use 12+ characters for Strong security.'
        : 'Avoid repeated or sequential characters to achieve Strong rating.',
  };
}

function secureRandomInt(maxExclusive: number): number {
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    const arr = new Uint32Array(1);
    const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
    let rand = 0;
    do {
      window.crypto.getRandomValues(arr);
      rand = arr[0];
    } while (rand >= limit);
    return rand % maxExclusive;
  }
  return Math.floor(Math.random() * maxExclusive);
}

export function generateRandomPassword(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghjkmnpqrstuvwxyz';
  const digits = '23456789';
  const special = '!@#$%&*';
  const all = upper + lower + digits + special;

  // Guarantee all required character classes using CSPRNG
  const chars = [
    upper[secureRandomInt(upper.length)],
    lower[secureRandomInt(lower.length)],
    digits[secureRandomInt(digits.length)],
    special[secureRandomInt(special.length)],
  ];

  for (let i = 0; i < 8; i++) {
    chars.push(all[secureRandomInt(all.length)]);
  }
  // Fisher-Yates shuffle using CSPRNG
  for (let i = chars.length - 1; i > 0; i--) {
    const j = secureRandomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

export function getDeviceId(): string {
  try {
    let deviceId = localStorage.getItem('cghs_device_id');
    if (!deviceId) {
      if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
        const bytes = new Uint8Array(6);
        window.crypto.getRandomValues(bytes);
        deviceId =
          'DEV-' +
          Array.from(bytes)
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('')
            .toUpperCase();
      } else {
        deviceId = 'DEV-' + Math.random().toString(36).slice(2, 11).toUpperCase();
      }
      localStorage.setItem('cghs_device_id', deviceId);
    }
    return deviceId;
  } catch {
    return 'DEV-SESSION';
  }
}
