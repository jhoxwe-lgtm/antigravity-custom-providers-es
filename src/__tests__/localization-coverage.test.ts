import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderRunReadme, TARGETS } from '../../scripts/build-tui.mjs';

const ROOT = path.resolve(__dirname, '..', '..');
const CJK_PATTERN = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;

const LOCALIZED_SOURCE_FILES = [
  'src/providerManagerUi.ts',
  'src/customPreload.ts',
  'src/contextUsagePreload.ts',
  'src/standaloneService.ts',
  'src/providerManagement.ts',
  'src/customIpc.ts',
  'src/desktop.ts',
  'tui/index.ts',
  'tui/installer.ts',
  'tui/paths.ts',
  'tui/dataExchange.ts',
  'tui/ui/app.ts',
  'scripts/build-tui.mjs',
] as const;

const LOCALIZED_DIST_FILES = [
  'dist/providerManagerUi.js',
  'dist/customPreload.js',
  'dist/contextUsagePreload.js',
  'dist/standaloneService.js',
  'dist/providerManagement.js',
  'dist/customIpc.js',
  'dist/desktop.js',
] as const;

/**
 * Strict allowlist for intentional non-UI technical exceptions:
 * - `MODELS_HEADING` regex in `customPreload` detects Antigravity's native "Models" page across all locales.
 */
const ALLOWED_CJK_LINES = new Map<string, (line: string) => boolean>([
  [
    'src/customPreload.ts',
    (line) => line.includes('模型') && line.includes('Modelos') && line.includes('モデル'),
  ],
  [
    'dist/customPreload.js',
    (line) => line.includes('MODELS_HEADING') && line.includes('模型') && line.includes('Modelos') && line.includes('モデル'),
  ],
]);

function findUnexpectedCjkLines(relativePath: string): string[] {
  const fullPath = path.join(ROOT, relativePath);
  const content = fs.readFileSync(fullPath, 'utf8');
  const allowLine = ALLOWED_CJK_LINES.get(relativePath);
  const violations: string[] = [];
  content.split(/\r?\n/).forEach((line, index) => {
    if (!CJK_PATTERN.test(line)) return;
    if (allowLine?.(line)) return;
    violations.push(`${relativePath}:${index + 1}: ${line.trim()}`);
  });
  return violations;
}

describe('Spanish localization coverage (no residual CJK UI text)', () => {
  it('has no unexpected CJK characters in localized source files', () => {
    const violations = LOCALIZED_SOURCE_FILES.flatMap((file) => findUnexpectedCjkLines(file));
    expect(violations).toEqual([]);
  });

  it('has no unexpected CJK characters in compiled dist artifacts', () => {
    const missing = LOCALIZED_DIST_FILES.filter((file) => !fs.existsSync(path.join(ROOT, file)));
    expect(missing).toEqual([]);
    const violations = LOCALIZED_DIST_FILES.flatMap((file) => findUnexpectedCjkLines(file));
    expect(violations).toEqual([]);
  });

  it('keeps MODELS_HEADING multilingual detection intact in customPreload', () => {
    const source = fs.readFileSync(path.join(ROOT, 'src/customPreload.ts'), 'utf8');
    expect(source).toContain('MODELS_HEADING');
    expect(source).toContain('Modelos');
    expect(source).toContain('模型');
  });

  it('generates Spanish RUN-README.txt without CJK characters for all release targets', () => {
    for (const key of Object.keys(TARGETS) as Array<keyof typeof TARGETS>) {
      const readme = renderRunReadme(TARGETS[key], '2.0.7');
      expect(readme).not.toMatch(CJK_PATTERN);
      expect(readme).toContain('Plataforma objetivo:');
      expect(readme).toContain('=== Inicio rápido ===');
    }
  });
});
