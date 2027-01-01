import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as asar from '@electron/asar';
import {
  fingerprint,
  stateDirectory,
} from '../scripts/deploy.mjs';
import { planLanguageServerBinary } from '../scripts/language-server-binary-patch.mjs';
import type {
  BinaryMode,
  DetectedInstallation,
  DirectoryGuideSection,
  PatchState,
  PlatformKind,
} from './types';

const LEGACY_STATE_DIR = '.antigravity-model-patch';
const HASH_RE = /^[a-f0-9]{64}$/;
const BUNDLE_ID_SUFFIX = '.addmodel';

function exists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function hasSymlinkSegment(target: string): string | null {
  const resolved = path.resolve(target);
  let current = path.parse(resolved).root;
  const remainder = resolved.slice(current.length);
  for (const part of remainder.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (exists(current) && fs.lstatSync(current).isSymbolicLink()) {
      return current;
    }
  }
  return null;
}

export function normalizePlatform(platform: string = process.platform): PlatformKind {
  if (platform === 'win32') return 'win32';
  if (platform === 'darwin') return 'darwin';
  return 'linux';
}

/**
 * Clean a path typed, pasted, or dragged-and-dropped into a terminal.
 * Strips PowerShell `& ` prefix, matching quotes, and expands `~` / env vars.
 */
export function normalizeUserPath(
  raw: string,
  options: { platform?: PlatformKind; env?: NodeJS.ProcessEnv; home?: string } = {},
): string {
  const platform = options.platform ?? normalizePlatform();
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  let value = raw.trim();

  // PowerShell drag-and-drop sometimes prepends `& `
  if (value.startsWith('& ')) {
    value = value.slice(2).trim();
  }
  // Strip matching single or double quotes
  while (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1).trim();
  }
  // Unescape POSIX drag-and-drop backslash-escaped spaces (e.g. `/Applications/Antigravity\ IDE.app`)
  if (platform !== 'win32') {
    value = value.replace(/\\([ ()'"])/g, '$1');
  }
  // Expand leading `~`
  if (value === '~') {
    value = home;
  } else if (value.startsWith('~/') || value.startsWith('~\\')) {
    value = path.join(home, value.slice(2));
  }
  // Expand %VAR% on Windows or $VAR / ${VAR} on POSIX
  if (platform === 'win32') {
    value = value.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (full, name: string) => {
      const hit = Object.entries(env).find(([k]) => k.toLowerCase() === name.toLowerCase());
      return hit?.[1] ?? full;
    });
  } else {
    value = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, a?: string, b?: string) => {
      const key = a || b || '';
      return env[key] ?? full;
    });
  }
  return value.trim();
}

/**
 * Detailed user-facing guide explaining which folder to select and what files
 * exist inside a valid Antigravity standalone desktop installation.
 */
export function getDirectoryGuide(platform: PlatformKind = normalizePlatform()): DirectoryGuideSection {
  if (platform === 'win32') {
    return {
      title: 'Estructura de directorios de Antigravity para Windows',
      defaultPaths: [
        '%LOCALAPPDATA%\\Programs\\antigravity',
        '%LOCALAPPDATA%\\Programs\\antigravity\\resources',
      ],
      expectedFiles: [
        'La carpeta raíz debe incluir: Antigravity.exe y la subcarpeta resources\\',
        'resources\\ debe contener: app.asar (paquete principal con package.json, dist/main.js y dist/preload.js)',
        'resources\\ suele incluir también: app.asar.unpacked\\ (componentes nativos) y bin\\language_server.exe (servidor de lenguaje)',
      ],
      notes: [
        'Puedes escribir la carpeta raíz de instalación, la carpeta resources o incluso la ruta de app.asar (también puedes arrastrar la carpeta a la terminal).',
        'Si la carpeta contiene resources\\app\\out\\ sin app.asar, corresponde a Antigravity IDE (basado en VS Code) y no admite el parche de escritorio independiente.',
      ],
    };
  }
  if (platform === 'darwin') {
    return {
      title: 'Estructura de directorios de Antigravity para macOS',
      defaultPaths: [
        '/Applications/Antigravity.app',
        '~/Applications/Antigravity.app',
        '/Applications/Antigravity.app/Contents/Resources',
      ],
      expectedFiles: [
        'La raíz del paquete .app debe incluir: Contents/Info.plist, Contents/MacOS/ y Contents/Resources/',
        'Contents/Resources/ debe contener: app.asar (paquete principal con package.json, dist/main.js y dist/preload.js)',
        'Contents/Resources/ suele incluir también: app.asar.unpacked/ (componentes nativos)',
      ],
      notes: [
        'Puedes ingresar la ruta de Antigravity.app o de Contents/Resources (también puedes arrastrar la app a la terminal).',
        'Se recomienda el modo "Clonar y volver a firmar localmente" para no modificar /Applications/Antigravity.app ni dañar su firma oficial.',
        'Si contiene Contents/Resources/app/out/ sin app.asar, corresponde a Antigravity IDE y no admite el parche de escritorio independiente.',
      ],
    };
  }
  return {
    title: 'Estructura de directorios de Antigravity para Linux',
    defaultPaths: [
      '~/.local/share/Programs/antigravity',
      '/opt/antigravity',
      '/usr/lib/antigravity',
      '/usr/local/lib/antigravity',
    ],
    expectedFiles: [
      'La carpeta raíz debe incluir: el ejecutable antigravity y la subcarpeta resources/',
      'resources/ debe contener: app.asar (paquete principal con package.json, dist/main.js y dist/preload.js)',
      'resources/ suele incluir también: app.asar.unpacked/ (componentes nativos)',
    ],
    notes: [
      'Puedes ingresar la carpeta raíz, la carpeta resources o la ruta del archivo app.asar.',
      'Si la carpeta requiere permisos de escritura de administrador (como /opt o /usr/lib), ejecuta esta herramienta con los permisos adecuados.',
      'Si contiene resources/app/out/ sin app.asar, corresponde a Antigravity IDE y no admite el parche de escritorio independiente.',
    ],
  };
}

export function getAutoCandidatePaths(
  options: { platform?: PlatformKind; env?: NodeJS.ProcessEnv; home?: string } = {},
): string[] {
  const platform = options.platform ?? normalizePlatform();
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();

  if (platform === 'darwin') {
    return [
      '/Applications/Antigravity.app',
      path.join(home, 'Applications', 'Antigravity.app'),
      path.join(home, 'Applications', 'Antigravity (add-model).app'),
      '/Applications/Antigravity IDE.app',
    ];
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const programFiles = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files';
    return [
      path.join(localAppData, 'Programs', 'antigravity'),
      path.join(localAppData, 'Programs', 'Antigravity'),
      path.join(programFiles, 'Antigravity'),
      path.join(localAppData, 'Programs', 'Antigravity IDE'),
    ];
  }
  return [
    path.join(home, '.local', 'share', 'Programs', 'antigravity'),
    '/opt/antigravity',
    '/usr/lib/antigravity',
    '/usr/local/lib/antigravity',
    '/usr/share/antigravity',
    path.join(home, '.local', 'share', 'antigravity'),
  ];
}

function readBundleId(appRoot: string, platform: PlatformKind): string | undefined {
  const plistPath = path.join(appRoot, 'Contents', 'Info.plist');
  if (!exists(plistPath)) return undefined;
  try {
    const raw = fs.readFileSync(plistPath);
    // XML plist fast path (cross-platform & test-friendly)
    const text = raw.toString('utf8');
    const xmlMatch = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>([^<]+)<\/string>/i.exec(text);
    if (xmlMatch?.[1]) return xmlMatch[1].trim();
    // Binary plist fallback on macOS via plutil
    if (platform === 'darwin') {
      const jsonOut = execFileSync('plutil', ['-convert', 'json', '-o', '-', plistPath], {
        encoding: 'utf8',
        timeout: 5000,
      });
      const parsed = JSON.parse(jsonOut) as { CFBundleIdentifier?: string };
      return parsed.CFBundleIdentifier;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

interface StoredDeployState {
  schema: number;
  version: string;
  backupId: string;
  original: { archive: string; unpacked: string | null; binary: string | null };
  patched: { archive: string; unpacked: string | null; binary: string | null };
  backupPath: string;
}

function tryReadDeployState(
  resources: string,
  options: { stateHome?: string } = {},
): { state: StoredDeployState | null; invalid: boolean } {
  const validSnapshot = (value: unknown): boolean => {
    if (!value || typeof value !== 'object') return false;
    const snap = value as Record<string, unknown>;
    return (
      typeof snap.archive === 'string' &&
      HASH_RE.test(snap.archive) &&
      (snap.unpacked === null || (typeof snap.unpacked === 'string' && HASH_RE.test(snap.unpacked))) &&
      (snap.binary === null || (typeof snap.binary === 'string' && HASH_RE.test(snap.binary)))
    );
  };

  const candidates: { dir: string; schema: number }[] = [
    { dir: stateDirectory(resources, options), schema: 2 },
    { dir: path.join(resources, LEGACY_STATE_DIR), schema: 1 },
  ];

  for (const { dir, schema } of candidates) {
    const stateFile = path.join(dir, 'state.json');
    if (!exists(stateFile)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
      if (
        parsed.schema !== schema ||
        typeof parsed.version !== 'string' ||
        typeof parsed.backupId !== 'string' ||
        !validSnapshot(parsed.original) ||
        !validSnapshot(parsed.patched)
      ) {
        return { state: null, invalid: true };
      }
      return {
        state: {
          schema,
          version: parsed.version,
          backupId: parsed.backupId,
          original: parsed.original as StoredDeployState['original'],
          patched: parsed.patched as StoredDeployState['patched'],
          backupPath: path.join(dir, 'backups', parsed.backupId),
        },
        invalid: false,
      };
    } catch {
      return { state: null, invalid: true };
    }
  }
  return { state: null, invalid: false };
}

function summarizeDirEntries(dir: string): string {
  try {
    const names = fs.readdirSync(dir).sort();
    if (names.length === 0) return '(carpeta vacía)';
    const preview = names.slice(0, 8).join(', ');
    return names.length > 8 ? `${preview} y ${names.length - 8} más` : preview;
  } catch {
    return '(no se pudo leer el contenido del directorio)';
  }
}

/**
 * Inspect an Antigravity installation path safely without modifying any files
 * and without executing any vendor JavaScript.
 */
export function inspectInstallationPath(
  input: string,
  options: {
    platform?: PlatformKind;
    env?: NodeJS.ProcessEnv;
    home?: string;
    stateHome?: string;
    source?: 'auto' | 'manual';
  } = {},
): DetectedInstallation {
  const platform = options.platform ?? normalizePlatform();
  const source = options.source ?? 'manual';
  const cleaned = normalizeUserPath(input, { platform, env: options.env, home: options.home });

  if (!cleaned) {
    return {
      inputPath: input,
      resourcesPath: null,
      rootPath: '',
      kind: 'invalid',
      version: null,
      patchState: null,
      binaryMode: 'n/a',
      backupPath: null,
      source,
      error: 'La ruta no puede estar vacía. Ingresa el directorio de instalación de Antigravity o su carpeta resources.',
    };
  }

  let resolvedInput = path.resolve(cleaned);
  if (!exists(resolvedInput)) {
    return {
      inputPath: cleaned,
      resourcesPath: null,
      rootPath: resolvedInput,
      kind: 'invalid',
      version: null,
      patchState: null,
      binaryMode: 'n/a',
      backupPath: null,
      source,
      error: `La ruta no existe: ${resolvedInput}`,
      hint: 'Verifica que la ruta esté escrita correctamente o arrastra la carpeta de Antigravity directamente a la terminal.',
    };
  }

  // Allow users to paste the path directly to app.asar
  const stat = fs.lstatSync(resolvedInput);
  if (stat.isFile() && path.basename(resolvedInput).toLowerCase() === 'app.asar') {
    resolvedInput = path.dirname(resolvedInput);
  } else if (!stat.isDirectory() && !stat.isSymbolicLink()) {
    return {
      inputPath: cleaned,
      resourcesPath: null,
      rootPath: resolvedInput,
      kind: 'invalid',
      version: null,
      patchState: null,
      binaryMode: 'n/a',
      backupPath: null,
      source,
      error: `La entrada no es una carpeta ni un archivo app.asar: ${resolvedInput}`,
    };
  }

  const candidateResources = [
    resolvedInput,
    path.join(resolvedInput, 'Contents', 'Resources'),
    path.join(resolvedInput, 'resources'),
  ];

  let foundResources: string | null = null;
  let isIde = false;

  for (const candidate of candidateResources) {
    if (exists(path.join(candidate, 'app', 'out'))) {
      foundResources = candidate;
      isIde = true;
      break;
    }
    if (exists(path.join(candidate, 'app.asar'))) {
      foundResources = candidate;
      break;
    }
  }

  if (!foundResources) {
    const entries = summarizeDirEntries(resolvedInput);
    return {
      inputPath: cleaned,
      resourcesPath: null,
      rootPath: resolvedInput,
      kind: 'invalid',
      version: null,
      patchState: null,
      binaryMode: 'n/a',
      backupPath: null,
      source,
      error: `No se encontró app.asar en este directorio (contenido actual: ${entries}).`,
      hint: 'Una instalación de escritorio independiente válida contiene resources/app.asar (en macOS: Contents/Resources/app.asar).',
    };
  }

  // Refuse symlink inside app resources
  const archiveRawPath = path.join(foundResources, 'app.asar');
  if (!isIde && exists(archiveRawPath) && fs.lstatSync(archiveRawPath).isSymbolicLink()) {
    return {
      inputPath: cleaned,
      resourcesPath: foundResources,
      rootPath: path.dirname(foundResources),
      kind: 'invalid',
      version: null,
      patchState: null,
      binaryMode: 'n/a',
      backupPath: null,
      source,
      error: `Por seguridad, se rechaza operar sobre enlaces simbólicos: ${archiveRawPath}`,
    };
  }

  const canonicalResources = fs.realpathSync(foundResources);
  const rootPath = /\.app[\\/]Contents[\\/]Resources$/i.test(canonicalResources)
    ? path.dirname(path.dirname(canonicalResources))
    : path.basename(canonicalResources).toLowerCase() === 'resources'
      ? path.dirname(canonicalResources)
      : canonicalResources;

  if (isIde) {
    return {
      inputPath: cleaned,
      resourcesPath: canonicalResources,
      rootPath,
      kind: 'ide',
      version: null,
      patchState: null,
      binaryMode: 'n/a',
      backupPath: null,
      source,
      error: 'Se detectó Antigravity IDE (basado en VS Code, con resources/app/out). Este parche es solo para la versión de escritorio independiente.',
      hint: 'Para la versión de escritorio, selecciona la carpeta que contiene resources/app.asar. Para el IDE, usa los comandos ide:* del repositorio.',
    };
  }

  const symlinkInArchive = hasSymlinkSegment(path.join(canonicalResources, 'app.asar'));
  if (symlinkInArchive) {
    return {
      inputPath: cleaned,
      resourcesPath: canonicalResources,
      rootPath,
      kind: 'invalid',
      version: null,
      patchState: null,
      binaryMode: 'n/a',
      backupPath: null,
      source,
      error: `La ruta de instalación contiene un enlace simbólico y fue rechazada: ${symlinkInArchive}`,
    };
  }

  // Inspect app.asar metadata without executing vendor JS
  const archivePath = path.join(canonicalResources, 'app.asar');
  let version = 'unknown';
  try {
    asar.uncache(archivePath);
    const entries = asar.listPackage(archivePath, { isPack: false }).map((item) => item.replaceAll('\\', '/').replace(/^\//, ''));
    const pkgRaw = asar.extractFile(archivePath, 'package.json').toString('utf8');
    const pkg = JSON.parse(pkgRaw) as { version?: string; main?: string };
    const main = String(pkg.main || '').replaceAll('\\', '/').replace(/^\.\//, '');
    if (main.startsWith('out/') || entries.includes('out/vs/workbench/workbench.desktop.main.js')) {
      return {
        inputPath: cleaned,
        resourcesPath: canonicalResources,
        rootPath,
        kind: 'ide',
        version: pkg.version || null,
        patchState: null,
        binaryMode: 'n/a',
        backupPath: null,
        source,
        error: 'Se detectó Antigravity IDE (basado en VS Code); este parche solo admite la versión de escritorio independiente.',
      };
    }
    if (main !== 'dist/main.js' || !entries.includes('dist/preload.js')) {
      return {
        inputPath: cleaned,
        resourcesPath: canonicalResources,
        rootPath,
        kind: 'invalid',
        version: pkg.version || null,
        patchState: null,
        binaryMode: 'n/a',
        backupPath: null,
        source,
        error: `La estructura de app.asar no coincide con la versión de escritorio independiente (se esperaba main=dist/main.js y dist/preload.js; se encontró main=${main || 'vacío'}).`,
      };
    }
    version = String(pkg.version || 'unknown');
  } catch (error) {
    return {
      inputPath: cleaned,
      resourcesPath: canonicalResources,
      rootPath,
      kind: 'invalid',
      version: null,
      patchState: null,
      binaryMode: 'n/a',
      backupPath: null,
      source,
      error: `No se pudo leer o validar app.asar: ${(error as Error).message}`,
    };
  }

  // Detect macOS clone created by macos-clone.mjs
  const bundleId = /\.app$/i.test(rootPath) ? readBundleId(rootPath, platform) : undefined;
  const isMacClone = Boolean(bundleId && bundleId.endsWith(BUNDLE_ID_SUFFIX));

  // Check Windows language_server.exe endpoint mode
  const binaryPath = path.join(canonicalResources, 'bin', 'language_server.exe');
  let binaryMode: BinaryMode = 'n/a';
  if (exists(binaryPath) && fs.lstatSync(binaryPath).isFile()) {
    try {
      const plan = planLanguageServerBinary(fs.readFileSync(binaryPath), false);
      binaryMode = plan.mode;
    } catch {
      binaryMode = 'unknown';
    }
  }

  // Determine patch state via saved deployment state & current fingerprint
  let patchState: PatchState = isMacClone ? 'clone-ready' : 'unpatched';
  let backupPath: string | null = null;
  let hint: string | undefined;

  if (!isMacClone) {
    const { state, invalid } = tryReadDeployState(canonicalResources, { stateHome: options.stateHome });
    if (invalid) {
      patchState = 'modified-unknown';
      hint = 'Falló la validación del archivo de estado de respaldo; no es seguro restaurar directamente.';
    } else if (state) {
      try {
        const currentFp = fingerprint(canonicalResources);
        if (JSON.stringify(currentFp) === JSON.stringify(state.patched)) {
          patchState = 'patched';
          backupPath = state.backupPath;
        } else if (state.version !== version) {
          patchState = 'updated-upstream';
          backupPath = state.backupPath;
          hint = `Se detectó una actualización oficial de ${state.version} a ${version}. Reinstala el parche directamente (no restaures el respaldo anterior).`;
        } else {
          patchState = 'modified-unknown';
          backupPath = state.backupPath;
          hint = 'Los archivos de instalación se modificaron externamente después del parche; la restauración se bloqueó por seguridad.';
        }
      } catch {
        patchState = 'modified-unknown';
      }
    } else {
      // Check if an untracked/older patch marker exists inside dist/main.js
      try {
        const mainText = asar.extractFile(archivePath, path.normalize('dist/main.js')).toString('utf8');
        if (mainText.includes('antigravity-model-patch:') || mainText.includes('./modelPatch/')) {
          patchState = 'modified-unknown';
          hint = 'Se detectó un parche anterior sin registro de respaldo en app.asar. Reinstala una versión oficial limpia antes de continuar.';
        }
      } catch {
        // Ignore; preflight will surface detailed errors
      }
    }
  } else {
    hint = 'Esta es una copia clonada independiente de macOS creada por esta herramienta (firma ad-hoc local); la aplicación oficial no se modificó.';
  }

  return {
    inputPath: cleaned,
    resourcesPath: canonicalResources,
    rootPath,
    kind: isMacClone ? 'macos-clone' : 'standalone',
    version,
    patchState,
    binaryMode,
    backupPath,
    bundleId,
    source,
    hint,
  };
}

/**
 * Discover all existing Antigravity installations on the current platform.
 * Deduplicates canonical paths and orders supported standalone/clone targets first.
 */
export function discoverInstallations(
  options: {
    platform?: PlatformKind;
    env?: NodeJS.ProcessEnv;
    home?: string;
    stateHome?: string;
    extraCandidates?: string[];
  } = {},
): DetectedInstallation[] {
  const candidates = [
    ...(options.extraCandidates || []),
    ...getAutoCandidatePaths(options),
  ];
  const seen = new Set<string>();
  const results: DetectedInstallation[] = [];

  for (const candidate of candidates) {
    if (!exists(candidate)) continue;
    const inspected = inspectInstallationPath(candidate, {
      ...options,
      source: 'auto',
    });
    const dedupKey = (inspected.resourcesPath || inspected.rootPath || candidate).toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    if (inspected.kind !== 'invalid') {
      results.push(inspected);
    }
  }

  const order: Record<DetectedInstallation['kind'], number> = {
    standalone: 0,
    'macos-clone': 1,
    ide: 2,
    invalid: 3,
  };
  return results.sort((a, b) => order[a.kind] - order[b.kind]);
}

export function formatPatchStateLabel(state: PatchState | null): string {
  switch (state) {
    case 'unpatched':
      return 'Original oficial (sin parche)';
    case 'patched':
      return 'Parche instalado (respaldo original verificable)';
    case 'updated-upstream':
      return 'Actualización oficial detectada (reinstalar parche)';
    case 'modified-unknown':
      return 'Modificado externamente o con parche sin respaldo';
    case 'clone-ready':
      return 'Copia clonada de macOS (parcheada y firmada)';
    default:
      return 'Estado desconocido';
  }
}

export function formatBinaryModeLabel(mode: BinaryMode): string {
  switch (mode) {
    case 'fixed':
      return 'Parcheado al puerto local 50999 (fixed)';
    case 'dynamic':
      return 'Endpoint remoto original (dynamic, parche opcional)';
    case 'unknown':
      return 'Estructura binaria no reconocida (unknown)';
    case 'n/a':
      return 'No aplica (no es Windows o falta el archivo)';
  }
}
