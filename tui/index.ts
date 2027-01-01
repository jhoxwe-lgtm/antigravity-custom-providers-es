#!/usr/bin/env bun
import path from 'node:path';
import { getEmbeddedPayloadMeta } from './payload';
import {
  discoverInstallations,
  formatBinaryModeLabel,
  formatPatchStateLabel,
  getDirectoryGuide,
  inspectInstallationPath,
  normalizePlatform,
} from './paths';
import {
  runDiagnostics,
  runInstall,
  runInternalPackAsar,
  runPreflightCheck,
  runUninstall,
} from './installer';
import {
  confirmYamlImport,
  defaultDataDirectory,
  exportPortableBundle,
  exportProvidersYaml,
  importPortableBundle,
  previewYamlImport,
} from './dataExchange';
import { launchInteractiveTui } from './ui/app';

export interface ParsedTuiArgs {
  mode:
    | 'tui'
    | 'internal-pack-asar'
    | 'help'
    | 'version'
    | 'detect'
    | 'check'
    | 'install'
    | 'uninstall'
    | 'doctor'
    | 'export-yaml'
    | 'import-yaml'
    | 'export-bundle'
    | 'import-bundle';
  resources?: string;
  dataDir?: string;
  stateHome?: string;
  patchLanguageServer?: boolean;
  macClone?: boolean;
  macCloneTarget?: string;
  json?: boolean;
  filePath?: string;
  providerRecordId?: string;
  importMode?: 'merge' | 'replace';
  includeRedactedLegacy?: boolean;
  packArgs?: [string, string, string];
}

export function parseTuiArgs(argv: string[]): ParsedTuiArgs {
  if (argv[0] === '--internal-pack-asar') {
    if (argv.length !== 4) {
      throw new Error('USAGE: --internal-pack-asar requires <source> <candidate> <planJson>.');
    }
    return {
      mode: 'internal-pack-asar',
      packArgs: [argv[1], argv[2], argv[3]],
    };
  }

  const parsed: ParsedTuiArgs = { mode: 'tui' };
  const setMode = (next: ParsedTuiArgs['mode']) => {
    if (parsed.mode !== 'tui' && parsed.mode !== next) {
      throw new Error(`USO: conflicto de argumentos (no puedes usar --${parsed.mode} y --${next} al mismo tiempo).`);
    }
    parsed.mode = next;
  };
  const takeValue = (flag: string, index: number): string => {
    const val = argv[index + 1];
    if (!val || val.startsWith('--')) throw new Error(`USO: ${flag} requiere un valor.`);
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') setMode('help');
    else if (arg === '--version' || arg === '-v') setMode('version');
    else if (arg === '--detect') setMode('detect');
    else if (arg === '--check') setMode('check');
    else if (arg === '--install') setMode('install');
    else if (arg === '--uninstall' || arg === '--restore') setMode('uninstall');
    else if (arg === '--doctor') setMode('doctor');
    else if (arg === '--export-yaml') {
      setMode('export-yaml');
      parsed.filePath = takeValue(arg, i++);
    } else if (arg === '--import-yaml') {
      setMode('import-yaml');
      parsed.filePath = takeValue(arg, i++);
    } else if (arg === '--export-bundle') {
      setMode('export-bundle');
      parsed.filePath = takeValue(arg, i++);
    } else if (arg === '--import-bundle') {
      setMode('import-bundle');
      parsed.filePath = takeValue(arg, i++);
    } else if (arg === '--resources') {
      parsed.resources = takeValue(arg, i++);
    } else if (arg === '--data-dir') {
      parsed.dataDir = takeValue(arg, i++);
    } else if (arg === '--state-home') {
      parsed.stateHome = takeValue(arg, i++);
    } else if (arg === '--provider') {
      parsed.providerRecordId = takeValue(arg, i++);
    } else if (arg === '--mode') {
      const m = takeValue(arg, i++);
      if (m !== 'merge' && m !== 'replace') throw new Error('USO: --mode solo admite merge o replace.');
      parsed.importMode = m;
    } else if (arg === '--patch-language-server') {
      parsed.patchLanguageServer = true;
    } else if (arg === '--mac-clone') {
      parsed.macClone = true;
    } else if (arg === '--mac-clone-target') {
      parsed.macCloneTarget = takeValue(arg, i++);
    } else if (arg === '--include-redacted-legacy') {
      parsed.includeRedactedLegacy = true;
    } else if (arg === '--json') {
      parsed.json = true;
    } else {
      throw new Error(`USO: parámetro desconocido: ${arg} (usa --help para ver la ayuda)`);
    }
  }
  return parsed;
}

export function formatHelpText(): string {
  const meta = getEmbeddedPayloadMeta();
  const guide = getDirectoryGuide(normalizePlatform());
  return [
    `Antigravity Custom Providers — Instalador y gestor de datos multiplataforma v${meta.addonVersion}`,
    '',
    'Haz doble clic o ejecútalo en la terminal sin argumentos para abrir la interfaz TUI interactiva.',
    '',
    'Argumentos opcionales de línea de comandos:',
    '  --resources PATH               Ruta de instalación de Antigravity o de su carpeta resources',
    '  --data-dir DIR                 Directorio de datos (por defecto ~/.gemini/antigravity)',
    '  --detect                       Detecta instalaciones de Antigravity y muestra su estado',
    '  --check                        Ejecuta verificación previa de solo lectura (sin modificar archivos)',
    '  --install                      Instala de forma transaccional (admite --patch-language-server o --mac-clone)',
    '  --uninstall / --restore        Desinstala el parche y restaura la versión original (conserva tus datos)',
    '  --doctor [--json]              Ejecuta diagnóstico de solo lectura del entorno y la configuración',
    '  --export-yaml FILE             Exporta providers.yaml sin claves (admite --provider UUID)',
    '  --import-yaml FILE             Importa providers.yaml (admite --mode merge|replace)',
    '  --export-bundle FILE           Exporta paquete portable .json sin claves (incluye identidades)',
    '  --import-bundle FILE           Valida y restaura un paquete .json (respalda antes de escribir)',
    '  --version / -v                 Muestra la versión e información del paquete integrado',
    '  --help / -h                    Muestra esta ayuda',
    '',
    `${guide.title}:`,
    ...guide.expectedFiles.map((f) => `  - ${f}`),
  ].join('\n');
}

function resolveCliTargetResources(explicit?: string, stateHome?: string): string {
  if (explicit) {
    const inspected = inspectInstallationPath(explicit, { stateHome, source: 'manual' });
    if (inspected.kind !== 'standalone' && inspected.kind !== 'macos-clone') {
      throw new Error(inspected.error || `No se pudo reconocer el directorio: ${explicit}`);
    }
    return inspected.resourcesPath!;
  }
  const found = discoverInstallations({ stateHome }).find(
    (item) => item.kind === 'standalone' || item.kind === 'macos-clone',
  );
  if (!found?.resourcesPath) {
    throw new Error('No se detectó automáticamente Antigravity. Usa --resources PATH para indicarlo manualmente.');
  }
  return found.resourcesPath;
}

export async function runMain(argv: string[] = process.argv.slice(2)): Promise<number> {
  const args = parseTuiArgs(argv);

  if (args.mode === 'internal-pack-asar' && args.packArgs) {
    await runInternalPackAsar(args.packArgs[0], args.packArgs[1], args.packArgs[2]);
    return 0;
  }

  if (args.mode === 'help') {
    console.log(formatHelpText());
    return 0;
  }

  if (args.mode === 'version') {
    const meta = getEmbeddedPayloadMeta();
    const out = {
      addonVersion: meta.addonVersion,
      embeddedPayload: meta.embedded,
      fileCount: meta.fileCount ?? null,
      builtAt: meta.builtAt ?? null,
      platform: process.platform,
      arch: process.arch,
    };
    console.log(args.json ? JSON.stringify(out, null, 2) : `antigravity-add-model TUI v${meta.addonVersion} (${meta.embedded ? 'binario independiente' : 'espacio de trabajo'})`);
    return 0;
  }

  const dataDir = args.dataDir ? path.resolve(args.dataDir) : defaultDataDirectory();

  if (args.mode === 'detect') {
    const list = args.resources
      ? [inspectInstallationPath(args.resources, { stateHome: args.stateHome, source: 'manual' })]
      : discoverInstallations({ stateHome: args.stateHome });
    if (args.json) {
      console.log(JSON.stringify(list, null, 2));
    } else if (list.length === 0) {
      console.log('No se detectó automáticamente ningún directorio de Antigravity.');
    } else {
      for (const item of list) {
        console.log(
          `[${item.kind}] ${item.rootPath} (v${item.version || '?'}) | ${formatPatchStateLabel(item.patchState)} | ${formatBinaryModeLabel(item.binaryMode)}`,
        );
        if (item.error) console.log(`  Error: ${item.error}`);
      }
    }
    return list.some((i) => i.kind === 'standalone' || i.kind === 'macos-clone') ? 0 : 1;
  }

  if (args.mode === 'check') {
    const resources = resolveCliTargetResources(args.resources, args.stateHome);
    const summary = await runPreflightCheck({
      resources,
      patchLanguageServer: args.patchLanguageServer,
      stateHome: args.stateHome,
    });
    console.log(
      args.json
        ? JSON.stringify(summary, null, 2)
        : `VERIFICACIÓN APROBADA: Antigravity v${summary.version} en ${summary.resources} (binaryMode=${summary.binaryMode})`,
    );
    return 0;
  }

  if (args.mode === 'install') {
    const resources = resolveCliTargetResources(args.resources, args.stateHome);
    const result = await runInstall(
      {
        resources,
        patchLanguageServer: args.patchLanguageServer,
        macClone: args.macClone,
        macCloneTarget: args.macCloneTarget,
        stateHome: args.stateHome,
      },
      args.json ? undefined : (evt) => console.log(`[${evt.step}/${evt.total}] ${evt.message}`),
    );
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`INSTALADO: v${result.version} (${result.mode}) en ${result.targetApp || result.resources}`);
    return 0;
  }

  if (args.mode === 'uninstall') {
    const resources = resolveCliTargetResources(args.resources, args.stateHome);
    const inspected = inspectInstallationPath(resources, { stateHome: args.stateHome });
    const mode = inspected.kind === 'macos-clone' ? 'macos-clone-remove' : 'restore';
    const result = await runUninstall(
      { resources, mode, stateHome: args.stateHome },
      args.json ? undefined : (evt) => console.log(`[${evt.step}/${evt.total}] ${evt.message}`),
    );
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`DESINSTALADO (${result.mode}): ${result.target}`);
    return 0;
  }

  if (args.mode === 'doctor') {
    const resources = args.resources
      ? inspectInstallationPath(args.resources, { stateHome: args.stateHome }).resourcesPath
      : discoverInstallations({ stateHome: args.stateHome }).find((i) => i.resourcesPath)?.resourcesPath ?? null;
    const report = await runDiagnostics({
      resources,
      dataDirectory: dataDir,
      stateHome: args.stateHome,
    });
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const check of report.checks) {
        console.log(`[${check.status.toUpperCase()}] ${check.name}: ${check.message}`);
      }
    }
    return report.healthy ? 0 : 1;
  }

  if (args.mode === 'export-yaml' && args.filePath) {
    const res = exportProvidersYaml({
      dataDirectory: dataDir,
      outputPath: args.filePath,
      providerRecordId: args.providerRecordId,
    });
    console.log(
      args.json
        ? JSON.stringify({ outputPath: res.outputPath, providerCount: res.providerCount, modelCount: res.modelCount }, null, 2)
        : `YAML EXPORTADO: ${res.outputPath} (${res.providerCount} proveedores, ${res.modelCount} modelos)`,
    );
    return 0;
  }

  if (args.mode === 'import-yaml' && args.filePath) {
    const handle = previewYamlImport({
      dataDirectory: dataDir,
      sourcePath: args.filePath,
      mode: args.importMode ?? 'merge',
    });
    const res = confirmYamlImport({ dataDirectory: dataDir, previewHandle: handle });
    console.log(
      args.json
        ? JSON.stringify(res, null, 2)
        : `YAML IMPORTADO: ${res.providerCount} proveedores, ${res.modelCount} modelos${res.backupPath ? ` (respaldo: ${res.backupPath})` : ''}`,
    );
    return 0;
  }

  if (args.mode === 'export-bundle' && args.filePath) {
    const res = exportPortableBundle({
      dataDirectory: dataDir,
      outputPath: args.filePath,
      includeRedactedLegacy: Boolean(args.includeRedactedLegacy),
    });
    console.log(
      args.json
        ? JSON.stringify({ outputPath: res.outputPath, fileNames: res.fileNames }, null, 2)
        : `PAQUETE EXPORTADO: ${res.outputPath} (${res.fileNames.join(', ')})`,
    );
    return 0;
  }

  if (args.mode === 'import-bundle' && args.filePath) {
    const res = importPortableBundle({
      dataDirectory: dataDir,
      sourcePath: args.filePath,
    });
    console.log(
      args.json
        ? JSON.stringify(res, null, 2)
        : `PAQUETE IMPORTADO: ${res.restoredFiles.join(', ')}${res.backupPath ? ` (respaldo: ${res.backupPath})` : ''}`,
    );
    return 0;
  }

  await launchInteractiveTui({
    initialResources: args.resources,
    initialDataDir: args.dataDir,
    stateHome: args.stateHome,
  });
  return 0;
}

export async function waitForKeyBeforeExit(): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return;
  console.log('\nPresiona cualquier tecla para salir...');
  await new Promise<void>((resolve) => {
    try {
      process.stdin.setRawMode(true);
    } catch {
      resolve();
      return;
    }
    process.stdin.resume();
    process.stdin.once('data', () => {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
      process.stdin.pause();
      resolve();
    });
  });
}

// Execute automatically only when run directly as `bun run tui/index.ts` (never in compiled entry.ts or tests)
const bunGlobal = (globalThis as { Bun?: { main?: string } }).Bun;
const isCompiled = /\$bunfs|[\\/]~BUN[\\/]/i.test(import.meta.url);
const isDirectDevRun =
  !isCompiled &&
  Boolean(bunGlobal?.main) &&
  bunGlobal?.main === (import.meta as { path?: string }).path;

if (isDirectDevRun) {
  runMain()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(async (error) => {
      console.error((error as Error)?.message || String(error));
      process.exitCode = 1;
      if (process.argv.length <= 2 && process.stdin.isTTY) {
        await waitForKeyBeforeExit();
      }
    });
}
