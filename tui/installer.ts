import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  deploy,
  packPreservingUnpacked,
  preflight,
  removeRestoreData,
} from '../scripts/deploy.mjs';
import { cloneMacApp } from '../scripts/macos-clone.mjs';
import {
  classifyUpdateProcesses,
  listWindowsProcesses,
} from '../scripts/update-preflight.mjs';
import { languageServerEndpointCheck } from '../scripts/doctor.mjs';
import { readModelConfig } from '../src/modelStore';
import { validateCustomModel } from '../src/schemaValidator';
import { parseProviderConfig } from '../src/providerConfig';
import { getEmbeddedPayloadMeta, isCompiledBinary, withMaterializedPayload } from './payload';
import { inspectInstallationPath, normalizePlatform } from './paths';
import type {
  BinaryMode,
  DiagnosticCheck,
  DiagnosticReport,
  EmbeddedPayloadArchive,
  InstallProgressEvent,
  InstallResult,
  PlatformKind,
  PreflightSummary,
  ProcessCheckResult,
  UninstallResult,
} from './types';

const execFileAsync = promisify(execFile);
const BUNDLE_ID_SUFFIX = '.addmodel';

/**
 * Worker executed by a child process (`--internal-pack-asar <source> <candidate> <planJson>`)
 * so `@electron/asar` runs with `cwd = source` inside compiled Bun binaries without requiring Node.js.
 */
export async function runInternalPackAsar(
  source: string,
  candidate: string,
  planFile: string,
): Promise<void> {
  const entries = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  await packPreservingUnpacked(source, candidate, entries);
}

/**
 * Create a runtime-appropriate isolated ASAR packer for `deploy.mjs`.
 * - Compiled Bun binary: re-invokes `process.execPath --internal-pack-asar ...`
 * - Bun dev mode (`bun run tui/index.ts`): re-invokes `bun run tui/index.ts --internal-pack-asar ...`
 * - Node (Vitest / Node ESM): returns undefined so `deploy.mjs`'s native Node child packer runs
 */
export function createIsolatedPacker():
  | ((source: string, candidate: string, entries: unknown) => Promise<void>)
  | undefined {
  const isBunRuntime = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
  if (!isBunRuntime && !isCompiledBinary()) {
    return undefined;
  }

  return async (source: string, candidate: string, entries: unknown) => {
    const plan = path.join(path.dirname(source), 'unpacked-plan.json');
    fs.writeFileSync(plan, JSON.stringify(entries));
    const args = isCompiledBinary()
      ? ['--internal-pack-asar', source, candidate, plan]
      : [
          'run',
          path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'index.ts'),
          '--internal-pack-asar',
          source,
          candidate,
          plan,
        ];
    await execFileAsync(process.execPath, args, {
      cwd: source,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });
  };
}

/**
 * Read-only check for running Antigravity or language-server processes.
 * NEVER kills or terminates any process.
 */
export async function checkRunningProcesses(
  installationRoot: string | null,
  options: { platform?: PlatformKind; env?: NodeJS.ProcessEnv } = {},
): Promise<ProcessCheckResult> {
  const platform = options.platform ?? normalizePlatform();
  if (platform === 'win32') {
    if (!installationRoot || !fs.existsSync(installationRoot)) {
      return {
        supported: true,
        running: [],
        otherInstallations: [],
        unverifiable: [],
        warning: 'Aún no se ha seleccionado un directorio de instalación válido; no se pueden verificar procesos por ruta.',
      };
    }
    try {
      const processes = await listWindowsProcesses({ platform: 'win32', env: options.env });
      const classified = classifyUpdateProcesses(installationRoot, processes, { platform: 'win32' });
      const totalBlocking =
        classified.matching.length +
        classified.otherInstallations.length +
        classified.unverifiable.length;
      return {
        supported: true,
        running: classified.matching,
        otherInstallations: classified.otherInstallations,
        unverifiable: classified.unverifiable,
        warning:
          totalBlocking > 0
            ? 'Se detectaron procesos en ejecución de Antigravity o del servidor de lenguaje. Cierra Antigravity por completo (incluido el ícono de la bandeja); esta herramienta no finaliza procesos a la fuerza.'
            : undefined,
      };
    } catch (error) {
      return {
        supported: true,
        running: [],
        otherInstallations: [],
        unverifiable: [],
        error: `No se pudieron detectar automáticamente los procesos de Windows: ${(error as Error).message}. Verifica manualmente que Antigravity esté cerrado por completo.`,
      };
    }
  }

  // POSIX read-only best-effort check (never terminates anything)
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,comm='], {
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    });
    const running: { pid: number; name: string }[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const name = path.basename(match[2].trim());
      if (pid === process.pid) continue;
      if (/^(?:antigravity|language_server(?:_[a-z0-9_]+)?)$/i.test(name)) {
        running.push({ pid, name });
      }
    }
    return {
      supported: true,
      running,
      otherInstallations: [],
      unverifiable: [],
      warning:
        running.length > 0
          ? 'Se detectaron procesos en ejecución de Antigravity o del servidor de lenguaje. Cierra Antigravity por completo; esta herramienta no finaliza procesos a la fuerza.'
          : undefined,
    };
  } catch {
    return {
      supported: false,
      running: [],
      otherInstallations: [],
      unverifiable: [],
      warning: 'Verifica manualmente que Antigravity y el servidor de lenguaje estén completamente cerrados.',
    };
  }
}

export interface InstallerRunOptions {
  resources: string;
  patchLanguageServer?: boolean;
  macClone?: boolean;
  macCloneTarget?: string;
  stateHome?: string;
  platform?: PlatformKind;
  env?: NodeJS.ProcessEnv;
  payloadOverrides?: { archive?: EmbeddedPayloadArchive; distDir?: string; yamlRoot?: string };
}

/** Non-destructive installation preflight check (equivalent to `deploy.mjs --check`). */
export async function runPreflightCheck(options: InstallerRunOptions): Promise<PreflightSummary> {
  return await withMaterializedPayload(async (payload) => {
    const info = preflight({
      resources: options.resources,
      dist: payload.dist,
      yamlRoot: payload.yamlRoot,
      patchLanguageServer: Boolean(options.patchLanguageServer),
      stateHome: options.stateHome,
      platform: options.platform,
      env: options.env,
    });
    const isReapply = Boolean(
      info.state && JSON.stringify(info.state.patched) === JSON.stringify(info.current),
    );
    return {
      resources: info.resources || options.resources,
      version: info.version,
      binaryMode: (info.plan?.mode ?? 'n/a') as BinaryMode,
      willPatchBinary: Boolean(info.plan?.bytes),
      isReapply,
      payloadSource: payload.source,
      payloadFileCount: payload.fileCount,
      hooksVerified: [
        'dist/main.js -> gancho de inicio app.whenReady()',
        'dist/languageServer.js -> argumentos de endpoint local de startLanguageServer',
        'dist/preload.js -> script de inyección segura en la interfaz de configuración',
      ],
    };
  }, options.payloadOverrides);
}

/** Transactional installation (in-place or macOS ad-hoc signed clone). */
export async function runInstall(
  options: InstallerRunOptions,
  onProgress?: (event: InstallProgressEvent) => void,
): Promise<InstallResult> {
  const emit = (step: number, total: number, message: string) => {
    onProgress?.({ step, total, message });
  };

  return await withMaterializedPayload(async (payload) => {
    const pack = createIsolatedPacker();

    if (options.macClone) {
      const total = 4;
      emit(1, total, 'Integridad del paquete integrado verificada; preparando la clonación del paquete .app oficial...');
      const sourceApp = /\.app[\\/]Contents[\\/]Resources$/i.test(options.resources)
        ? path.dirname(path.dirname(options.resources))
        : options.resources;
      emit(2, total, 'Copiando el .app oficial y aplicando el parche (la aplicación original no se modificará)...');
      const cloneResult = await cloneMacApp(
        {
          source: sourceApp,
          target: options.macCloneTarget || undefined,
        },
        {
          patch: (resources: string, userDataDir: string) =>
            deploy(
              {
                resources,
                userDataDir,
                dist: payload.dist,
                yamlRoot: payload.yamlRoot,
                stateHome: options.stateHome,
              },
              pack ? { pack } : {},
            ),
        },
      );
      emit(3, total, 'Se completó la actualización de ElectronAsarIntegrity y la verificación de firma ad-hoc.');
      emit(4, total, `Copia clonada lista: ${cloneResult.target}`);
      return {
        mode: 'macos-clone',
        resources: path.join(cloneResult.target, 'Contents', 'Resources'),
        targetApp: cloneResult.target,
        sourceApp: cloneResult.source,
        bundleId: cloneResult.bundleId,
        version: cloneResult.version || 'unknown',
        binaryMode: 'n/a',
        backup: null,
      };
    }

    const total = 4;
    emit(1, total, `Paquete de parche verificado (${payload.fileCount} archivos, origen: ${payload.source === 'embedded' ? 'integrado en el binario' : 'espacio de trabajo'})`);
    emit(2, total, 'Ejecutando verificación AST, extrayendo app.asar original e incorporando módulos de extensión...');
    const result = await deploy(
      {
        resources: options.resources,
        dist: payload.dist,
        yamlRoot: payload.yamlRoot,
        patchLanguageServer: Boolean(options.patchLanguageServer),
        stateHome: options.stateHome,
        platform: options.platform,
        env: options.env,
      },
      pack ? { pack } : {},
    );
    emit(3, total, 'Integridad del nuevo app.asar verificada, reemplazo atómico completado y respaldo original conservado.');
    emit(4, total, `Instalación completada: Antigravity ${result.version}`);
    return {
      mode: 'in-place',
      resources: result.resources || options.resources,
      version: result.version,
      binaryMode: (result.binaryMode ?? 'n/a') as BinaryMode,
      backup: result.backup ?? null,
    };
  }, options.payloadOverrides);
}

/** Transactional restore or safe macOS clone removal. */
export async function runUninstall(
  options: {
    resources: string;
    mode: 'restore' | 'macos-clone-remove' | 'cleanup-obsolete';
    stateHome?: string;
    platform?: PlatformKind;
    env?: NodeJS.ProcessEnv;
  },
  onProgress?: (event: InstallProgressEvent) => void,
): Promise<UninstallResult> {
  const emit = (step: number, total: number, message: string) => {
    onProgress?.({ step, total, message });
  };

  if (options.mode === 'macos-clone-remove') {
    emit(1, 3, 'Verificando que el destino sea una copia clonada de macOS creada por esta herramienta...');
    const inspected = inspectInstallationPath(options.resources, {
      platform: options.platform,
      env: options.env,
      stateHome: options.stateHome,
    });
    if (
      inspected.kind !== 'macos-clone' ||
      !inspected.bundleId?.endsWith(BUNDLE_ID_SUFFIX) ||
      !inspected.rootPath.endsWith('.app')
    ) {
      throw new Error(
        'REFUSE_REMOVE: El destino no es una copia clonada .addmodel creada por esta herramienta; se canceló la eliminación para proteger la aplicación oficial.',
      );
    }
    emit(2, 3, `Eliminando aplicación clonada: ${inspected.rootPath}`);
    fs.rmSync(inspected.rootPath, { recursive: true, force: true });
    if (inspected.resourcesPath) {
      removeRestoreData(inspected.resourcesPath, { stateHome: options.stateHome });
    }
    emit(3, 3, 'Copia clonada eliminada. La aplicación oficial de Antigravity no fue afectada y la configuración de modelos se conservó.');
    return {
      mode: 'macos-clone-remove',
      target: inspected.rootPath,
      version: inspected.version,
    };
  }

  if (options.mode === 'cleanup-obsolete') {
    emit(1, 2, 'Limpiando registros de respaldo obsoletos (no se modificarán los archivos actuales de la aplicación)...');
    removeRestoreData(options.resources, { stateHome: options.stateHome });
    emit(2, 2, 'Registros de respaldo obsoletos eliminados.');
    return {
      mode: 'cleanup-obsolete',
      target: options.resources,
    };
  }

  emit(1, 3, 'Verificando la huella del parche actual y el respaldo SHA-256 original guardado...');
  const result = await deploy({
    resources: options.resources,
    restore: true,
    stateHome: options.stateHome,
    platform: options.platform,
    env: options.env,
  });
  emit(2, 3, 'Se restauraron atómicamente app.asar, los archivos nativos y el servidor de lenguaje, y se limpió el respaldo de despliegue.');
  emit(3, 3, 'Desinstalación y restauración completadas. El directorio de usuario (~/.gemini/antigravity) se conservó intacto.');
  return {
    mode: 'restore',
    target: result.resources || options.resources,
    version: result.version,
  };
}

/** Comprehensive read-only environment & configuration diagnostic report. */
export async function runDiagnostics(options: {
  resources?: string | null;
  dataDirectory?: string;
  proxyUrl?: string;
  stateHome?: string;
  platform?: PlatformKind;
  env?: NodeJS.ProcessEnv;
  payloadOverrides?: { archive?: EmbeddedPayloadArchive; distDir?: string; yamlRoot?: string };
}): Promise<DiagnosticReport> {
  const checks: DiagnosticCheck[] = [];
  const add = (name: string, status: DiagnosticCheck['status'], message: string) =>
    checks.push({ name, status, message });

  const dataDirectory = path.resolve(
    options.dataDirectory || path.join(os.homedir(), '.gemini', 'antigravity'),
  );
  const meta = getEmbeddedPayloadMeta();
  const platform = options.platform ?? normalizePlatform();

  // 1. Payload integrity
  try {
    await withMaterializedPayload((payload) => {
      add(
        'Integridad del paquete de parche',
        'ok',
        `Paquete ${payload.source === 'embedded' ? 'integrado en el binario' : 'del espacio de trabajo'} íntegro: ${payload.fileCount} archivos principales y runtime YAML (v${payload.version})`,
      );
    }, options.payloadOverrides);
  } catch (error) {
    add('Integridad del paquete de parche', 'error', (error as Error).message);
  }

  // 2. Installation preflight
  if (options.resources) {
    const inspected = inspectInstallationPath(options.resources, {
      platform,
      env: options.env,
      stateHome: options.stateHome,
    });
    if (inspected.kind === 'macos-clone') {
      add('Destino de instalación', 'ok', `Copia clonada de macOS (${inspected.version || 'versión desconocida'}): ${inspected.rootPath}`);
    } else if (inspected.kind === 'ide') {
      add('Destino de instalación', 'warning', inspected.error || 'Se detectó Antigravity IDE; el parche independiente no aplica.');
    } else if (inspected.kind === 'invalid') {
      add('Destino de instalación', 'error', inspected.error || 'Directorio de instalación no válido.');
    } else {
      try {
        const pre = await runPreflightCheck({
          resources: inspected.resourcesPath!,
          stateHome: options.stateHome,
          platform,
          env: options.env,
          payloadOverrides: options.payloadOverrides,
        });
        add(
          'Verificación previa de instalación',
          'ok',
          `Versión de escritorio independiente v${pre.version} verificada (${pre.isReapply ? 'parche ya instalado; se puede actualizar o restaurar' : 'original oficial; lista para instalar'})`,
        );
        const endpointCheck = languageServerEndpointCheck(pre.binaryMode);
        if (endpointCheck) {
          add(
            'Endpoint del catálogo de modelos en Windows',
            endpointCheck.status as DiagnosticCheck['status'],
            pre.binaryMode === 'dynamic'
              ? 'language_server.exe sigue apuntando al endpoint remoto de Cloud Code. Si faltan modelos personalizados en el selector nativo, marca "Parchear language_server.exe" en el asistente (requiere el puerto local 50999).'
              : 'language_server.exe está configurado para el puerto de proxy local 50999.',
          );
        }
      } catch (error) {
        add('Verificación previa de instalación', 'error', (error as Error).message);
      }
    }
  } else {
    add('Destino de instalación', 'info', 'Aún no se ha seleccionado un directorio de Antigravity (puedes detectarlo o ingresarlo en la pestaña "Detectar").');
  }

  // 3. YAML configuration (`providers.yaml`)
  const yamlPath = path.join(dataDirectory, 'providers.yaml');
  if (fs.existsSync(yamlPath)) {
    try {
      const raw = fs.readFileSync(yamlPath, 'utf8');
      const parsed = parseProviderConfig(raw);
      const providerCount = Object.keys(parsed.config.providers).length;
      const modelCount = Object.values(parsed.config.providers).reduce(
        (sum, p) => sum + p.models.length,
        0,
      );
      const warnCount = parsed.diagnostics.length;
      add(
        'Configuración YAML (providers.yaml)',
        warnCount > 0 ? 'warning' : 'ok',
        `${providerCount} proveedores, ${modelCount} modelos, ${parsed.config.routing.rules.length} reglas de enrutamiento${warnCount > 0 ? ` (${warnCount} avisos de diagnóstico)` : ''}`,
      );
    } catch (error) {
      add('Configuración YAML (providers.yaml)', 'error', `Falló la validación de YAML: ${(error as Error).message}`);
    }
  } else {
    add('Configuración YAML (providers.yaml)', 'info', 'Aún no se ha creado providers.yaml');
  }

  // 4. Legacy JSON configuration (`custom_models.json`)
  const legacyPath = path.join(dataDirectory, 'custom_models.json');
  if (fs.existsSync(legacyPath)) {
    try {
      const models = readModelConfig(legacyPath);
      let invalid = 0;
      let fallbackWarn = 0;
      for (const model of models) {
        if (model.fallbackModels !== undefined || model.fallbackModel !== undefined) fallbackWarn++;
        const copy = { ...model };
        delete copy.fallbackModels;
        delete copy.fallbackModel;
        if (!validateCustomModel(copy).valid) invalid++;
      }
      add(
        'Configuración anterior (custom_models.json)',
        invalid > 0 ? 'error' : fallbackWarn > 0 ? 'warning' : 'ok',
        `${models.length} modelos, ${invalid} no válidos${fallbackWarn > 0 ? `, ${fallbackWarn} con campos fallback obsoletos` : ''}`,
      );
    } catch {
      add('Configuración anterior (custom_models.json)', 'error', 'No se pudo analizar custom_models.json; revisa la sintaxis JSON.');
    }
  } else {
    add('Configuración anterior (custom_models.json)', 'info', 'No existe custom_models.json anterior');
  }

  // 5. Encrypted credentials presence (metadata only - NEVER decrypt or print values)
  const credPath = path.join(dataDirectory, 'provider_credentials.json');
  if (fs.existsSync(credPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(credPath, 'utf8')) as {
        version?: number;
        providers?: Record<string, unknown>;
      };
      const count =
        parsed && parsed.version === 1 && parsed.providers && typeof parsed.providers === 'object'
          ? Object.keys(parsed.providers).length
          : 0;
      add('Almacén de credenciales (provider_credentials.json)', 'ok', `Archivo cifrado presente (${count} registros de proveedor cifrados)`);
    } catch {
      add('Almacén de credenciales (provider_credentials.json)', 'error', 'El archivo de credenciales está dañado; vuelve a ingresar las claves en la configuración de Antigravity.');
    }
  } else {
    add('Almacén de credenciales (provider_credentials.json)', 'info', 'Sin archivo local de credenciales cifradas (también puedes usar la variable apiKeyEnv)');
  }

  // 6. Local proxy health probe
  const endpoint = options.proxyUrl || 'http://127.0.0.1:50999';
  try {
    const url = new URL(endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('URL de proxy no válida');
    }
    url.pathname = '/health';
    url.search = '';
    url.hash = '';
    const response = await fetch(url, { signal: AbortSignal.timeout(1500), redirect: 'error' });
    const value = await response.json();
    if (!response.ok || !value || typeof value !== 'object') throw new Error('Respuesta no saludable');
    add('Proxy local de modelos (127.0.0.1:50999)', 'ok', 'El endpoint de salud del proxy respondió correctamente');
  } catch {
    add('Proxy local de modelos (127.0.0.1:50999)', 'info', 'No se detectó un proxy local en ejecución (suele iniciarse automáticamente al abrir Antigravity)');
  }

  return {
    generatedAt: new Date().toISOString(),
    platform,
    arch: process.arch,
    addonVersion: meta.addonVersion,
    dataDirectory,
    resourcesPath: options.resources || null,
    healthy: !checks.some((c) => c.status === 'error'),
    checks,
  };
}
