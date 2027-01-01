#!/usr/bin/env node
/**
 * Package the cross-platform TUI installer & data manager into standalone
 * binaries for Windows, macOS, and Linux (glibc + musl) using `bun build --compile`.
 *
 * Embeds a SHA-256-verified, gzip-compressed snapshot of `dist/` (all
 * REQUIRED_BUILD_FILES) and the pinned `yaml` CommonJS runtime so the compiled
 * executable works completely offline without Node.js or the source repository.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { planRuntimeDependencies, REQUIRED_BUILD_FILES } from './deploy.mjs';

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAGING_DIR = path.join(PROJECT, 'tui', '.build');
const DEFAULT_OUT_DIR = path.join(PROJECT, 'release');
const BINARY_NAME = 'antigravity-add-model';

export const TARGETS = {
  'windows-x64': {
    dir: 'windows-x64',
    bunTarget: 'bun-windows-x64',
    binaryName: `${BINARY_NAME}.exe`,
    isWindows: true,
    platformLabel: 'Windows x64',
  },
  'linux-x64': {
    dir: 'linux-x64',
    bunTarget: 'bun-linux-x64',
    binaryName: BINARY_NAME,
    isWindows: false,
    platformLabel: 'Linux x64 (glibc)',
  },
  'linux-x64-musl': {
    dir: 'linux-x64-musl',
    bunTarget: 'bun-linux-x64-musl',
    binaryName: BINARY_NAME,
    isWindows: false,
    platformLabel: 'Linux x64 (musl)',
  },
  'linux-arm64': {
    dir: 'linux-arm64',
    bunTarget: 'bun-linux-arm64',
    binaryName: BINARY_NAME,
    isWindows: false,
    platformLabel: 'Linux arm64 (glibc)',
  },
  'linux-arm64-musl': {
    dir: 'linux-arm64-musl',
    bunTarget: 'bun-linux-arm64-musl',
    binaryName: BINARY_NAME,
    isWindows: false,
    platformLabel: 'Linux arm64 (musl)',
  },
  'darwin-x64': {
    dir: 'darwin-x64',
    bunTarget: 'bun-darwin-x64',
    binaryName: BINARY_NAME,
    isWindows: false,
    platformLabel: 'macOS Intel (x64)',
  },
  'darwin-arm64': {
    dir: 'darwin-arm64',
    bunTarget: 'bun-darwin-arm64',
    binaryName: BINARY_NAME,
    isWindows: false,
    platformLabel: 'macOS Apple Silicon (arm64)',
  },
};

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function defaultHostTarget() {
  if (process.platform === 'win32') return 'windows-x64';
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64';
  return process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64';
}

function resolveTargetKey(raw) {
  const cleaned = String(raw || '').trim();
  if (TARGETS[cleaned]) return cleaned;
  const stripped = cleaned.replace(/^bun-/, '');
  if (TARGETS[stripped]) return stripped;
  throw new Error(
    `Objetivo desconocido "${raw}". Objetivos válidos: ${Object.keys(TARGETS).join(', ')} (o con prefijo bun-)`,
  );
}

export function parseBuildArgs(argv) {
  const options = {
    targets: [],
    all: false,
    outDir: DEFAULT_OUT_DIR,
    skipDistBuild: false,
    keepStaging: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--all') options.all = true;
    else if (arg === '--skip-dist-build') options.skipDistBuild = true;
    else if (arg === '--keep-staging') options.keepStaging = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('--target=')) {
      for (const item of arg.slice('--target='.length).split(',').map((s) => s.trim()).filter(Boolean)) {
        options.targets.push(resolveTargetKey(item));
      }
    } else if (arg === '--target' && argv[i + 1]) {
      for (const item of argv[++i].split(',').map((s) => s.trim()).filter(Boolean)) {
        options.targets.push(resolveTargetKey(item));
      }
    } else if (arg.startsWith('--out-dir=')) {
      options.outDir = path.resolve(arg.slice('--out-dir='.length));
    } else if (arg === '--out-dir' && argv[i + 1]) {
      options.outDir = path.resolve(argv[++i]);
    } else {
      throw new Error(`Argumento desconocido: ${arg}`);
    }
  }
  if (options.all) {
    options.targets = Object.keys(TARGETS);
  } else if (options.targets.length === 0) {
    options.targets = [defaultHostTarget()];
  }
  options.targets = [...new Set(options.targets)];
  return options;
}

export function buildPayloadArchive(projectRoot = PROJECT) {
  const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
  const distDir = path.join(projectRoot, 'dist');
  const distEntries = {};
  const yamlEntries = {};
  const hashes = {};

  for (const rel of REQUIRED_BUILD_FILES) {
    const full = path.join(distDir, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`BUILD_MISSING: Falta ${full}. Ejecuta primero "npm run build".`);
    }
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
      throw new Error(`UNSAFE_BUILD: Archivo compilado no válido: ${full}.`);
    }
    const bytes = fs.readFileSync(full);
    distEntries[rel] = bytes.toString('base64');
    hashes[`dist/${rel}`] = sha256(bytes);
  }

  const runtimeDeps = planRuntimeDependencies();
  const yamlPrefix = 'dist/modelPatch/node_modules/yaml/';
  for (const [destPath, bytes] of runtimeDeps.entries()) {
    if (!destPath.startsWith(yamlPrefix)) {
      throw new Error(`Unexpected runtime dependency path: ${destPath}`);
    }
    const rel = destPath.slice(yamlPrefix.length);
    yamlEntries[rel] = bytes.toString('base64');
    hashes[`yaml/${rel}`] = sha256(bytes);
  }

  const jsonBytes = Buffer.from(
    JSON.stringify({ dist: distEntries, yaml: yamlEntries, sha256: hashes }),
    'utf8',
  );
  const compressed = gzipSync(jsonBytes, { level: 9 });
  return {
    schemaVersion: 1,
    addonVersion: String(pkg.version || '2.0.1'),
    builtAt: new Date().toISOString(),
    digest: sha256(jsonBytes),
    fileCount: Object.keys(hashes).length,
    gzipBase64: compressed.toString('base64'),
  };
}

export function renderRunReadme(spec, version) {
  const launchCmd = spec.isWindows
    ? `Haz doble clic en ${spec.binaryName} o ejecútalo en Windows Terminal / PowerShell con .\\${spec.binaryName}`
    : `En la terminal ejecuta: chmod +x ./${spec.binaryName} && ./${spec.binaryName}`;

  const extraNote = spec.dir.startsWith('darwin-')
    ? [
        '- Si macOS muestra un aviso de Gatekeeper en la primera ejecución, corre: xattr -dr com.apple.quarantine ./antigravity-add-model',
        '- Al instalar en macOS, se recomienda el modo "Clonar en un .app independiente y volver a firmar (ad-hoc)" para no modificar /Applications/Antigravity.app.',
      ]
    : spec.isWindows
      ? [
          '- Si en algunas versiones de Windows el selector nativo no muestra los modelos personalizados, marca la opción para parchear language_server.exe en el asistente (usa el puerto local 50999).',
          '- Este binario no cuenta con firma comercial de código; si Windows SmartScreen muestra un editor desconocido, elige "Ejecutar de todas formas".',
        ]
      : [
          '- Si Antigravity está instalado en /opt o /usr/lib, ejecuta la instalación o desinstalación con un usuario que tenga permisos de escritura.',
        ];

  return [
    `Antigravity Custom Providers — Instalador y gestor de datos multiplataforma (v${version})`,
    `Plataforma objetivo: ${spec.platformLabel}`,
    '',
    '=== Inicio rápido ===',
    `- ${launchCmd}`,
    '- En la interfaz TUI interactiva puedes usar el mouse para hacer clic en pestañas, botones, casillas y campos, o el teclado (flechas / Tab / Enter / 1-5 / Q).',
    '- Cierra completamente Antigravity antes de instalar o desinstalar (esta herramienta no finaliza procesos a la fuerza).',
    '',
    '=== Funciones principales ===',
    '1. Detectar directorio: reconoce automáticamente tu instalación de Antigravity o te guía para ingresar/arrastrar la carpeta manualmente.',
    '2. Instalar / Actualizar: verificación previa segura (sin modificar archivos) -> instalación transaccional -> respaldo SHA-256 original (reversión automática ante errores).',
    '3. Desinstalar / Restaurar: restaura la versión oficial original (o elimina la copia clonada de macOS) conservando tus datos y credenciales en ~/.gemini/antigravity.',
    '4. Importar / Exportar datos: exporta e importa providers.yaml (combinar por UUID o reemplazar, siempre sin claves), paquetes portables (.json) y respaldos locales.',
    '5. Diagnóstico: revisión de solo lectura del estado de instalación, configuración y proxy local, con opción de exportar un informe JSON sin datos sensibles.',
    '',
    '=== Notas de la plataforma ===',
    ...extraNote,
    '',
    '=== Modo línea de comandos (opcional) ===',
    `Ejecuta ${spec.isWindows ? `.\\${spec.binaryName}` : `./${spec.binaryName}`} --help para ver todos los parámetros no interactivos.`,
    '',
  ].join('\n');
}

function windowsNumericVersion(version) {
  const parts = String(version)
    .split(/[^0-9]+/)
    .filter(Boolean)
    .slice(0, 4)
    .map((n) => Number(n) || 0);
  while (parts.length < 4) parts.push(0);
  return parts.join('.');
}

function runBun(args, cwd) {
  const bunCmd = process.platform === 'win32' ? 'bun.exe' : 'bun';
  execFileSync(bunCmd, args, {
    cwd,
    stdio: 'inherit',
  });
}

export function buildTuiBinaries(options = {}) {
  const parsed = {
    targets: (options.targets || [defaultHostTarget()]).map(resolveTargetKey),
    outDir: path.resolve(options.outDir || DEFAULT_OUT_DIR),
    skipDistBuild: Boolean(options.skipDistBuild),
    keepStaging: Boolean(options.keepStaging),
  };

  try {
    const version = execFileSync(process.platform === 'win32' ? 'bun.exe' : 'bun', ['--version'], {
      encoding: 'utf8',
    }).trim();
    console.log(`Using Bun v${version}`);
  } catch {
    throw new Error('Se requiere Bun para compilar los binarios independientes de la TUI. Instala Bun desde https://bun.sh');
  }

  if (!parsed.skipDistBuild) {
    console.log('Verificando que la compilación TypeScript del complemento (dist/) esté actualizada...');
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    execFileSync(npmCmd, ['run', 'build'], {
      cwd: PROJECT,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
  }

  console.log('Empaquetando dist/ verificado y runtime yaml...');
  const archive = buildPayloadArchive(PROJECT);
  console.log(
    `Paquete integrado listo: v${archive.addonVersion}, ${archive.fileCount} archivos, ${(archive.gzipBase64.length / 1024).toFixed(1)} KiB comprimidos`,
  );

  fs.rmSync(STAGING_DIR, { recursive: true, force: true });
  fs.mkdirSync(STAGING_DIR, { recursive: true });
  fs.mkdirSync(parsed.outDir, { recursive: true });

  const payloadTs = [
    "import type { EmbeddedPayloadArchive } from '../types';",
    `export const EMBEDDED_PAYLOAD: EmbeddedPayloadArchive = ${JSON.stringify(archive)};`,
    '',
  ].join('\n');
  const entryTs = [
    "import { registerEmbeddedPayload } from '../payload';",
    "import { EMBEDDED_PAYLOAD } from './embedded-payload';",
    "import { runMain, waitForKeyBeforeExit } from '../index';",
    '',
    'registerEmbeddedPayload(EMBEDDED_PAYLOAD);',
    '',
    'runMain()',
    '  .then((code) => {',
    '    process.exitCode = code;',
    '  })',
    '  .catch(async (error) => {',
    '    console.error((error as Error)?.message || String(error));',
    '    process.exitCode = 1;',
    '    if (process.argv.length <= 2 && process.stdin.isTTY) {',
    '      await waitForKeyBeforeExit();',
    '    }',
    '  });',
    '',
  ].join('\n');

  fs.writeFileSync(path.join(STAGING_DIR, 'embedded-payload.ts'), payloadTs, 'utf8');
  const entryPath = path.join(STAGING_DIR, 'entry.ts');
  fs.writeFileSync(entryPath, entryTs, 'utf8');

  const builtFiles = [];
  try {
    for (const targetKey of parsed.targets) {
      const spec = TARGETS[targetKey];
      const targetDir = path.join(parsed.outDir, spec.dir);
      fs.mkdirSync(targetDir, { recursive: true });
      const outFile = path.join(targetDir, spec.binaryName);

      const args = [
        'build',
        '--compile',
        `--target=${spec.bunTarget}`,
        '--no-compile-autoload-dotenv',
        '--no-compile-autoload-bunfig',
        `--outfile=${outFile}`,
      ];
      if (spec.isWindows) {
        args.push(
          '--windows-title=Instalador de Antigravity Custom Providers',
          `--windows-version=${windowsNumericVersion(archive.addonVersion)}`,
          '--windows-description=Instalador TUI y gestor de datos multiplataforma para Antigravity Custom Providers',
        );
      }
      args.push(entryPath);

      console.log(`\nCompilando ${targetKey} -> ${outFile}`);
      runBun(args, PROJECT);

      const readmePath = path.join(targetDir, 'RUN-README.txt');
      fs.writeFileSync(readmePath, renderRunReadme(spec, archive.addonVersion), 'utf8');

      const stat = fs.statSync(outFile);
      builtFiles.push({
        target: targetKey,
        dir: spec.dir,
        filename: spec.binaryName,
        path: outFile,
        readmePath,
        size: stat.size,
      });
      console.log(`Compilado ${spec.dir}/${spec.binaryName} (${(stat.size / (1024 * 1024)).toFixed(2)} MiB)`);
    }

    return builtFiles;
  } finally {
    if (!parsed.keepStaging) {
      fs.rmSync(STAGING_DIR, { recursive: true, force: true });
    }
  }
}

if (
  process.argv[1] &&
  path.basename(fileURLToPath(import.meta.url)) === 'build-tui.mjs' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  try {
    const options = parseBuildArgs(process.argv.slice(2));
    if (options.help) {
      console.log(
        [
          'Uso: node scripts/build-tui.mjs [--all] [--target LISTA] [--out-dir DIR] [--skip-dist-build]',
          `Plataformas objetivo: ${Object.keys(TARGETS).join(', ')} (también acepta el prefijo bun-*)`,
          'Ejemplos:',
          '  npm run build:tui                            # Compilar para el sistema operativo actual',
          '  npm run build:tui:all                        # Compilación cruzada para las 7 plataformas',
          '  node scripts/build-tui.mjs --target=bun-linux-x64',
        ].join('\n'),
      );
    } else {
      buildTuiBinaries(options);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
