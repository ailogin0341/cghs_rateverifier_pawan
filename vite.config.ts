import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig, type Plugin} from 'vite';

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n * 255)));
}

function linearToSrgb(c: number): number {
  const clamped = Math.max(0, Math.min(1, c));
  return clamped <= 0.0031308
    ? 12.92 * clamped
    : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
}

function oklchToRgbaString(lRaw: string, cRaw: string, hRaw: string, alphaRaw?: string): string {
  const L = lRaw.endsWith('%') ? parseFloat(lRaw) / 100 : parseFloat(lRaw);
  const C = parseFloat(cRaw);
  const H = (parseFloat(hRaw) * Math.PI) / 180;
  const a = C * Math.cos(H);
  const b = C * Math.sin(H);

  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const r = linearToSrgb(+4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s);
  const g = linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s);
  const bl = linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s);

  const R = clampByte(r);
  const G = clampByte(g);
  const B = clampByte(bl);

  if (alphaRaw !== undefined) {
    const alpha = alphaRaw.endsWith('%') ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw);
    const roundedA = Math.round(Math.max(0, Math.min(1, alpha)) * 1000) / 1000;
    return `rgba(${R}, ${G}, ${B}, ${roundedA})`;
  }
  return `rgb(${R}, ${G}, ${B})`;
}

function findMatchingBrace(css: string, openIdx: number): number {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inComment = false;

  for (let i = openIdx; i < css.length; i++) {
    const ch = css[i];
    const next = css[i + 1];

    if (inComment) {
      if (ch === '*' && next === '/') {
        inComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }

    if (ch === '/' && next === '*') {
      inComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }

    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function unwrapAtRule(css: string, atPrefixRegex: RegExp): string {
  let out = css;
  let guard = 0;
  while (guard++ < 50) {
    const match = atPrefixRegex.exec(out);
    if (!match) break;
    const startIdx = match.index;
    const braceIdx = out.indexOf('{', startIdx);
    const semiIdx = out.indexOf(';', startIdx);

    if (semiIdx !== -1 && (braceIdx === -1 || semiIdx < braceIdx)) {
      // Bare statement e.g. `@layer components;`
      out = out.slice(0, startIdx) + out.slice(semiIdx + 1);
      continue;
    }

    if (braceIdx === -1) break;
    const closeIdx = findMatchingBrace(out, braceIdx);
    if (closeIdx === -1) break;

    const inner = out.slice(braceIdx + 1, closeIdx);
    out = out.slice(0, startIdx) + inner + out.slice(closeIdx + 1);
  }
  return out;
}

function downlevelCssForWindows(css: string): string {
  let result = css;

  // 1. Unwrap @layer statements and blocks so Chrome < 99, Edge < 99, Firefox < 97 apply styles
  result = unwrapAtRule(result, /@layer(?=\s|[{;])/);

  // 2. Unwrap Tailwind's @supports browser-sniffing wrapper around *, ::before, ::after --tw-* defaults
  result = unwrapAtRule(
    result,
    /@supports\s*\(\(\(-webkit-hyphens:\s*none\)\)\s*and\s*\(not\s*\(margin-trim:\s*block\)\)\)/
  );

  // 3. Remove `in oklab` / `in oklch` / `in srgb` interpolation keywords from gradients
  result = result.replace(/\s+in\s+(?:oklab|oklch|lab|lch|srgb(?:-linear)?|hsl|hwb)\b/gi, '');

  // 4. Convert any remaining oklch(...) to rgb(...) / rgba(...)
  result = result.replace(
    /oklch\(\s*([\d.]+%?)\s+([\d.]+)\s+([\d.]+)(?:deg)?(?:\s*\/\s*([\d.]+%?))?\s*\)/gi,
    (_m, l, c, h, a) => oklchToRgbaString(l, c, h, a)
  );

  // 5. Convert 8-digit (#RRGGBBAA) and 4-digit (#RGBA) hex colors to rgba(...) for older Chromium/Edge
  result = result.replace(/#([0-9a-fA-F]{8})\b/g, (_m, hex: string) => {
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const a = Math.round((parseInt(hex.slice(6, 8), 16) / 255) * 1000) / 1000;
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  });
  result = result.replace(/#([0-9a-fA-F]{4})\b/g, (_m, hex: string) => {
    const r = parseInt(hex[0] + hex[0], 16);
    const g = parseInt(hex[1] + hex[1], 16);
    const b = parseInt(hex[2] + hex[2], 16);
    const a = Math.round((parseInt(hex[3] + hex[3], 16) / 255) * 1000) / 1000;
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  });

  // 6. Unwrap :where(...) on space-* and divide-* utilities so Chrome 79-87 keeps spacing & dividers
  result = result.replace(
    /:where\((\.(?:space|divide)-[xy][^\s{]+)\s*>\s*:not\(:last-child\)\)/g,
    '$1 > :not(:last-child)'
  );

  // 7. Add top/right/bottom/left fallback for `inset: 0` on browsers without CSS logical inset
  result = result.replace(
    /inset:\s*0(?:\s+0)*\s*;/g,
    'top: 0; right: 0; bottom: 0; left: 0; inset: 0;'
  );

  // 8. Add -webkit-backdrop-filter prefix alongside backdrop-filter
  result = result.replace(
    /(^|[;{\s])backdrop-filter:\s*([^;{}]+);/g,
    '$1-webkit-backdrop-filter: $2; backdrop-filter: $2;'
  );

  return result;
}

function windowsCssCompatPlugin(): Plugin {
  return {
    name: 'windows-css-compat',
    enforce: 'post',
    transform(code, id) {
      const cleanId = id.split('?')[0];
      if (!cleanId.endsWith('.css')) return null;

      const viteCssPrefix = 'const __vite__css = ';
      const prefixIdx = code.indexOf(viteCssPrefix);
      if (prefixIdx !== -1) {
        const afterPrefix = code.slice(prefixIdx + viteCssPrefix.length);
        const lineEnd = afterPrefix.indexOf('\n');
        const rawLiteral = (lineEnd === -1 ? afterPrefix : afterPrefix.slice(0, lineEnd)).trim();
        try {
          const parsedCss = JSON.parse(rawLiteral) as string;
          const transformedCss = downlevelCssForWindows(parsedCss);
          const updated =
            code.slice(0, prefixIdx + viteCssPrefix.length) +
            JSON.stringify(transformedCss) +
            (lineEnd === -1 ? '' : afterPrefix.slice(lineEnd));
          return { code: updated, map: null };
        } catch {
          return null;
        }
      }

      return {
        code: downlevelCssForWindows(code),
        map: null,
      };
    },
    generateBundle(_options, bundle) {
      for (const fileName of Object.keys(bundle)) {
        const asset = bundle[fileName];
        if (
          asset.type === 'asset' &&
          fileName.endsWith('.css') &&
          typeof asset.source === 'string'
        ) {
          asset.source = downlevelCssForWindows(asset.source);
        }
      }
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      windowsCssCompatPlugin(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    build: {
      target: ['es2019', 'chrome79', 'edge79', 'firefox72', 'safari13.1'],
      cssTarget: 'chrome79',
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
