import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  normalizeProviderConfig,
  parseProviderConfig,
  serializeProviderConfig,
  type ProviderConfig,
} from '../src/providerConfig';
import { ProviderConfigStore, PROVIDER_CONFIG_FILE } from '../src/providerConfigStore';
import { ProviderService } from '../src/providerService';
import { readModelConfig, type ModelEntry, type SecretCodec } from '../src/modelStore';
import { getEmbeddedPayloadMeta } from './payload';
import type {
  DataDirectoryOverview,
  LocalBackupInfo,
  PortableBundle,
  PortableBundlePreview,
  ProviderSummaryItem,
  YamlImportPreview,
} from './types';

const MAX_IMPORT_BYTES = 4 * 1024 * 1024;
const PORTABLE_CONFIG_FILES = [
  'providers.yaml',
  'custom_model_identities.json',
  'provider_legacy_aliases.json',
  'native_model_redirects.json',
] as const;

const LOCAL_SECRET_FILES = [
  'provider_credentials.json',
  '.model-credentials-key',
  'custom_models.json',
] as const;

const PORTABLE_ALLOWLIST = new Set<string>([
  ...PORTABLE_CONFIG_FILES,
  'custom_models.json',
]);

const NON_DECRYPTING_CODEC: SecretCodec = {
  encryptString() {
    throw new Error('La TUI independiente no cifra ni escribe secretos en texto plano.');
  },
  decryptString() {
    throw new Error('La TUI independiente no descifra secretos del host.');
  },
};

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sameId(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function timestampSlug(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
}

function writeFileAtomic(filename: string, content: string | Buffer, mode = 0o600): void {
  const dir = path.dirname(filename);
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${filename}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, content, { mode, flag: 'wx' });
    fs.renameSync(temp, filename);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function readBoundedUtf8(filename: string, label: string): string {
  const resolved = path.resolve(filename);
  if (!fs.existsSync(resolved)) {
    throw new Error(`No se encontró ${label}: ${resolved}`);
  }
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${label} debe ser un archivo regular (se rechazan enlaces simbólicos o directorios): ${resolved}`);
  }
  if (stat.size > MAX_IMPORT_BYTES) {
    throw new Error(`${label} supera el límite de 4 MB.`);
  }
  return fs.readFileSync(resolved, 'utf8');
}

function readCredentialRecordIds(directory: string): Set<string> {
  const filename = path.join(directory, 'provider_credentials.json');
  const ids = new Set<string>();
  if (!fs.existsSync(filename)) return ids;
  try {
    const parsed = JSON.parse(fs.readFileSync(filename, 'utf8')) as {
      version?: number;
      providers?: Record<string, unknown>;
    };
    if (parsed?.version === 1 && parsed.providers && typeof parsed.providers === 'object') {
      for (const id of Object.keys(parsed.providers)) {
        ids.add(id.toLowerCase());
      }
    }
  } catch {
    // Metadata inspection ignores corrupt file; diagnostics reports it explicitly.
  }
  return ids;
}

/** Scrub all secrets from legacy models before writing into a shareable bundle. */
function scrubLegacyModelsForPortableExport(models: ModelEntry[]): Record<string, unknown>[] {
  return models.map((model) => {
    const clean: Record<string, unknown> = { ...model };
    clean.apiKey = '';
    clean.encrypted = false;
    delete clean.customHeaders;
    delete clean.extraHeaders;
    delete clean.headers;
    delete clean.encryptedHeaders;
    delete clean.googleAccounts;
    delete clean.encryptedGoogleAccounts;
    return clean;
  });
}

export function defaultDataDirectory(options: { env?: NodeJS.ProcessEnv; home?: string } = {}): string {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  if (env.ANTIGRAVITY_DATA_DIR?.trim()) {
    return path.resolve(env.ANTIGRAVITY_DATA_DIR.trim());
  }
  return path.join(home, '.gemini', 'antigravity');
}

export function listLocalBackups(dataDirectory: string): LocalBackupInfo[] {
  const backupsRoot = path.join(path.resolve(dataDirectory), 'backups');
  if (!fs.existsSync(backupsRoot)) return [];
  const results: LocalBackupInfo[] = [];
  try {
    for (const entry of fs.readdirSync(backupsRoot)) {
      const full = path.join(backupsRoot, entry);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      const files = fs.readdirSync(full).filter((name) => name !== 'backup-manifest.json');
      let createdAt = stat.mtime.toISOString();
      let includesCredentials =
        files.includes('provider_credentials.json') || files.includes('.model-credentials-key');
      const manifestPath = path.join(full, 'backup-manifest.json');
      if (fs.existsSync(manifestPath)) {
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
            createdAt?: string;
            includesCredentials?: boolean;
          };
          if (manifest.createdAt) createdAt = manifest.createdAt;
          if (typeof manifest.includesCredentials === 'boolean') {
            includesCredentials = manifest.includesCredentials;
          }
        } catch {
          // Use filesystem metadata fallback
        }
      }
      if (files.length > 0) {
        results.push({
          name: entry,
          path: full,
          createdAt,
          fileNames: files.sort(),
          includesCredentials,
        });
      }
    }
  } catch {
    return [];
  }
  return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Read-only overview of an Antigravity addon data directory (never reads secret values). */
export function inspectDataDirectory(dataDirectory: string): DataDirectoryOverview {
  const directory = path.resolve(dataDirectory);
  const exists = fs.existsSync(directory);
  const yamlPath = path.join(directory, PROVIDER_CONFIG_FILE);
  const legacyPath = path.join(directory, 'custom_models.json');
  const credPath = path.join(directory, 'provider_credentials.json');
  const identitiesPath = path.join(directory, 'custom_model_identities.json');
  const aliasesPath = path.join(directory, 'provider_legacy_aliases.json');
  const redirectsPath = path.join(directory, 'native_model_redirects.json');
  const sessionsPath = path.join(directory, 'session_models');
  const localKeyPath = path.join(directory, '.model-credentials-key');

  const hasProvidersYaml = exists && fs.existsSync(yamlPath);
  const hasLegacyModels = exists && fs.existsSync(legacyPath);
  const hasCredentials = exists && fs.existsSync(credPath);
  const credentialIds = readCredentialRecordIds(directory);

  const providers: ProviderSummaryItem[] = [];
  let providerCount = 0;
  let modelCount = 0;
  let routingRuleCount = 0;
  let legacyModelCount = 0;
  let diagnostics: { code: string; path: string; message: string }[] = [];
  let error: string | undefined;

  if (hasProvidersYaml) {
    try {
      const parsed = parseProviderConfig(fs.readFileSync(yamlPath, 'utf8'));
      const entries = Object.entries(parsed.config.providers);
      providerCount = entries.length;
      routingRuleCount = parsed.config.routing.rules.length;
      diagnostics = parsed.diagnostics.map((d) => ({
        code: d.code,
        path: d.path,
        message: d.message,
      }));
      for (const [providerId, record] of entries) {
        modelCount += record.models.length;
        providers.push({
          providerId,
          recordId: record.recordId,
          displayName: record.displayName || providerId,
          api: record.api,
          baseURL: record.baseURL,
          enabled: record.enabled !== false,
          modelCount: record.models.length,
          hasSavedCredentialRecord: credentialIds.has(record.recordId.toLowerCase()),
        });
      }
    } catch (err) {
      error = `Error al analizar providers.yaml: ${(err as Error).message}`;
    }
  }

  if (hasLegacyModels) {
    try {
      legacyModelCount = readModelConfig(legacyPath).length;
    } catch {
      if (!error) error = 'No se pudo analizar custom_models.json; revisa la sintaxis JSON.';
    }
  }

  const mode = hasProvidersYaml ? 'providers' : hasLegacyModels ? 'legacy' : 'empty';
  return {
    directory,
    exists,
    mode,
    hasProvidersYaml,
    hasLegacyModels,
    hasCredentials,
    credentialRecordCount: credentialIds.size,
    hasIdentities: exists && fs.existsSync(identitiesPath),
    hasLegacyAliases: exists && fs.existsSync(aliasesPath),
    hasLegacyRedirects: exists && fs.existsSync(redirectsPath),
    hasSessionModels: exists && fs.existsSync(sessionsPath),
    hasLocalKey: exists && fs.existsSync(localKeyPath),
    providerCount,
    modelCount,
    routingRuleCount,
    legacyModelCount,
    providers,
    diagnostics,
    backups: exists ? listLocalBackups(directory) : [],
    error,
  };
}

function createReadWriteService(dataDirectory: string): ProviderService {
  return new ProviderService({
    directory: path.resolve(dataDirectory),
    codec: NON_DECRYPTING_CODEC,
    readLegacy: () => readModelConfig(path.join(dataDirectory, 'custom_models.json')),
    readLegacyRedirects: () => ({ version: 1, redirects: [] }),
  });
}

/**
 * Export `providers.yaml` (all providers or one provider by recordId).
 * Guaranteed to contain NO saved API keys or private headers.
 */
export function exportProvidersYaml(options: {
  dataDirectory: string;
  outputPath: string;
  providerRecordId?: string;
}): { outputPath: string; providerCount: number; modelCount: number; yaml: string } {
  const dataDir = path.resolve(options.dataDirectory);
  const yamlPath = path.join(dataDir, PROVIDER_CONFIG_FILE);
  if (!fs.existsSync(yamlPath)) {
    throw new Error(`El directorio de datos aún no contiene ${PROVIDER_CONFIG_FILE}; no se puede exportar YAML.`);
  }
  const parsed = parseProviderConfig(fs.readFileSync(yamlPath, 'utf8'));
  const config: ProviderConfig = JSON.parse(JSON.stringify(parsed.config));
  if (options.providerRecordId) {
    const match = Object.entries(config.providers).find(([, p]) =>
      sameId(p.recordId, options.providerRecordId!),
    );
    if (!match) {
      throw new Error(`No se encontró el registro de proveedor especificado: ${options.providerRecordId}`);
    }
    config.providers = { [match[0]]: match[1] };
    config.routing = { defaultTarget: 'origin', rules: [] };
  }
  const yaml = serializeProviderConfig(config);
  let resolvedOut = path.resolve(options.outputPath);
  if (fs.existsSync(resolvedOut) && fs.lstatSync(resolvedOut).isDirectory()) {
    resolvedOut = path.join(resolvedOut, `antigravity-providers-${timestampSlug()}.yaml`);
  }
  writeFileAtomic(resolvedOut, yaml, 0o644);
  const providerCount = Object.keys(config.providers).length;
  const modelCount = Object.values(config.providers).reduce((sum, p) => sum + p.models.length, 0);
  return { outputPath: resolvedOut, providerCount, modelCount, yaml };
}

/** Preview importing a `providers.yaml` file without writing anything yet. */
export function previewYamlImport(options: {
  dataDirectory: string;
  sourcePath: string;
  mode: 'merge' | 'replace';
}): { preview: YamlImportPreview; token?: string; service?: ProviderService; incomingConfig?: ProviderConfig } {
  const dataDir = path.resolve(options.dataDirectory);
  let sourcePath = path.resolve(options.sourcePath);
  if (fs.existsSync(sourcePath) && fs.lstatSync(sourcePath).isDirectory()) {
    sourcePath = path.join(sourcePath, PROVIDER_CONFIG_FILE);
  }
  const rawYaml = readBoundedUtf8(sourcePath, 'archivo de configuración YAML');
  const parsedIncoming = parseProviderConfig(rawYaml);
  const normalizedIncoming = normalizeProviderConfig(parsedIncoming.config);

  const yamlPath = path.join(dataDir, PROVIDER_CONFIG_FILE);
  const hasExistingYaml = fs.existsSync(yamlPath);
  const hasLegacyConflict = !hasExistingYaml && fs.existsSync(path.join(dataDir, 'custom_models.json'));

  if (!hasExistingYaml) {
    const providers = Object.values(normalizedIncoming.config.providers);
    const warnings = [
      'El YAML importado no contiene claves de API ni encabezados privados. Después de importar, ingresa las claves en la configuración de Antigravity (o usa apiKeyEnv).',
    ];
    if (hasLegacyConflict) {
      warnings.push(
        'Se detectó un archivo custom_models.json anterior. Al confirmar la importación se respaldará el archivo antiguo y se activará el modo providers.yaml.',
      );
    }
    return {
      incomingConfig: normalizedIncoming.config,
      preview: {
        mode: 'initialize',
        sourcePath,
        willInitializeFromEmpty: true,
        hasLegacyConflict,
        providerCount: providers.length,
        modelCount: providers.reduce((s, p) => s + p.models.length, 0),
        routingRuleCount: normalizedIncoming.config.routing.rules.length,
        addedProviders: Object.entries(normalizedIncoming.config.providers).map(
          ([id, p]) => `${p.displayName || id} (${id})`,
        ),
        updatedProviders: [],
        deletedItems: [],
        diagnostics: normalizedIncoming.diagnostics.map((d) => ({
          code: d.code,
          path: d.path,
          message: d.message,
        })),
        warnings,
        normalizedYaml: serializeProviderConfig(normalizedIncoming.config),
      },
    };
  }

  // Existing providers.yaml: delegate merge/replace preview to ProviderService
  const existingParsed = parseProviderConfig(fs.readFileSync(yamlPath, 'utf8'));
  const existingIds = new Set(
    Object.values(existingParsed.config.providers).map((p) => p.recordId.toLowerCase()),
  );
  const service = createReadWriteService(dataDir);
  const actions = service.actions();
  const result = actions['storage:providers-preview-import']({
    yaml: rawYaml,
    mode: options.mode,
  }) as {
    token: string;
    preview: {
      config: ProviderConfig;
      diagnostics: { code: string; path: string; message: string }[];
      deleted: { recordId: string; name: string }[];
      warnings: { message: string }[];
    };
  };

  const addedProviders: string[] = [];
  const updatedProviders: string[] = [];
  for (const [id, provider] of Object.entries(parsedIncoming.config.providers)) {
    const label = `${provider.displayName || id} (${id})`;
    if (existingIds.has(provider.recordId.toLowerCase())) updatedProviders.push(label);
    else addedProviders.push(label);
  }

  const finalProviders = Object.values(result.preview.config.providers);
  return {
    token: result.token,
    service,
    preview: {
      mode: options.mode,
      sourcePath,
      willInitializeFromEmpty: false,
      hasLegacyConflict: false,
      providerCount: finalProviders.length,
      modelCount: finalProviders.reduce((s, p) => s + p.models.length, 0),
      routingRuleCount: result.preview.config.routing.rules.length,
      addedProviders,
      updatedProviders,
      deletedItems: result.preview.deleted || [],
      diagnostics: result.preview.diagnostics || [],
      warnings: [
        'El YAML importado no contiene claves de API ni encabezados privados; se conservarán las claves existentes cuyos UUID coincidan y los proveedores nuevos requerirán ingresar su clave en Antigravity.',
        ...(result.preview.deleted.length > 0
          ? [`Este reemplazo eliminará ${result.preview.deleted.length} proveedores/modelos existentes (y borrará las claves de los proveedores eliminados).`]
          : []),
      ],
      normalizedYaml: serializeProviderConfig(result.preview.config),
    },
  };
}

/** Commit a previously previewed YAML import after backing up existing configuration. */
export function confirmYamlImport(options: {
  dataDirectory: string;
  previewHandle: ReturnType<typeof previewYamlImport>;
}): { backupPath: string | null; providerCount: number; modelCount: number } {
  const dataDir = path.resolve(options.dataDirectory);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  let backupPath: string | null = null;
  const existingOverview = inspectDataDirectory(dataDir);
  if (existingOverview.hasProvidersYaml || existingOverview.hasLegacyModels) {
    backupPath = createLocalBackup({
      dataDirectory: dataDir,
      backupDirectory: path.join(dataDir, 'backups', `pre-yaml-import-${timestampSlug()}`),
      includeCredentials: false,
    }).backupDirectory;
  }

  const { previewHandle } = options;
  if (previewHandle.preview.willInitializeFromEmpty) {
    const store = new ProviderConfigStore(path.join(dataDir, PROVIDER_CONFIG_FILE));
    try {
      store.initialize(previewHandle.incomingConfig!);
    } finally {
      store.close();
    }
  } else {
    const actions = previewHandle.service!.actions();
    actions['storage:providers-confirm-import']({ token: previewHandle.token! });
  }

  return {
    backupPath,
    providerCount: previewHandle.preview.providerCount,
    modelCount: previewHandle.preview.modelCount,
  };
}

/**
 * Export a portable, zero-secret JSON data bundle containing providers.yaml,
 * native model identities, legacy aliases, and redirects (optionally scrubbed legacy models).
 */
export function exportPortableBundle(options: {
  dataDirectory: string;
  outputPath: string;
  includeRedactedLegacy?: boolean;
}): { outputPath: string; fileNames: string[]; bundle: PortableBundle } {
  const dataDir = path.resolve(options.dataDirectory);
  const files: Record<string, string> = {};
  const hashes: Record<string, string> = {};

  for (const name of PORTABLE_CONFIG_FILES) {
    const full = path.join(dataDir, name);
    if (!fs.existsSync(full)) continue;
    const raw = readBoundedUtf8(full, name);
    if (name === 'providers.yaml') {
      // Parse and re-serialize through strict schema to guarantee zero secrets
      const parsed = parseProviderConfig(raw);
      const serialized = serializeProviderConfig(parsed.config);
      files[name] = serialized;
      hashes[name] = sha256(serialized);
    } else {
      // Validate JSON files before embedding
      JSON.parse(raw);
      files[name] = raw;
      hashes[name] = sha256(raw);
    }
  }

  let includedLegacy = false;
  if (options.includeRedactedLegacy) {
    const legacyPath = path.join(dataDir, 'custom_models.json');
    if (fs.existsSync(legacyPath)) {
      const models = readModelConfig(legacyPath);
      const scrubbed = JSON.stringify({ models: scrubLegacyModelsForPortableExport(models) }, null, 2) + '\n';
      files['custom_models.json'] = scrubbed;
      hashes['custom_models.json'] = sha256(scrubbed);
      includedLegacy = true;
    }
  }

  if (Object.keys(files).length === 0) {
    throw new Error(`No hay archivos de configuración exportables en ${dataDir}.`);
  }

  const bundle: PortableBundle = {
    schemaVersion: 1,
    kind: 'antigravity-data-bundle',
    exportedAt: new Date().toISOString(),
    addonVersion: getEmbeddedPayloadMeta().addonVersion,
    includesRedactedLegacy: includedLegacy,
    files,
    sha256: hashes,
  };

  let resolvedOut = path.resolve(options.outputPath);
  if (fs.existsSync(resolvedOut) && fs.lstatSync(resolvedOut).isDirectory()) {
    resolvedOut = path.join(resolvedOut, `antigravity-data-bundle-${timestampSlug()}.json`);
  }
  writeFileAtomic(resolvedOut, JSON.stringify(bundle, null, 2) + '\n', 0o644);
  return {
    outputPath: resolvedOut,
    fileNames: Object.keys(files).sort(),
    bundle,
  };
}

/** Validate and preview a portable data bundle before importing. */
export function previewPortableBundle(sourcePath: string): {
  preview: PortableBundlePreview;
  bundle: PortableBundle;
} {
  const resolved = path.resolve(sourcePath);
  const raw = readBoundedUtf8(resolved, 'paquete de datos de configuración');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('El paquete de configuración no es un archivo JSON válido.');
  }

  const bundle = parsed as PortableBundle;
  if (
    !bundle ||
    bundle.schemaVersion !== 1 ||
    bundle.kind !== 'antigravity-data-bundle' ||
    !bundle.files ||
    typeof bundle.files !== 'object' ||
    Array.isArray(bundle.files) ||
    !bundle.sha256 ||
    typeof bundle.sha256 !== 'object'
  ) {
    throw new Error('El formato del paquete de configuración no es compatible o su estructura es inválida.');
  }

  const fileNames = Object.keys(bundle.files);
  if (fileNames.length === 0) {
    throw new Error('El paquete de configuración no contiene ningún archivo.');
  }

  let providerCount = 0;
  let modelCount = 0;

  for (const name of fileNames) {
    if (!PORTABLE_ALLOWLIST.has(name)) {
      throw new Error(`El paquete contiene un archivo no permitido (rechazado): ${name}`);
    }
    const content = bundle.files[name];
    if (typeof content !== 'string') {
      throw new Error(`Contenido inválido para el archivo del paquete: ${name}`);
    }
    if (sha256(content) !== bundle.sha256[name]) {
      throw new Error(`Falló la verificación SHA-256 del paquete para: ${name}`);
    }
    if (name === 'providers.yaml') {
      const config = parseProviderConfig(content).config;
      providerCount = Object.keys(config.providers).length;
      modelCount = Object.values(config.providers).reduce((s, p) => s + p.models.length, 0);
    } else {
      JSON.parse(content);
    }
  }

  const warnings = [
    'Antes de importar el paquete se respaldará automáticamente el directorio de datos actual en backups/.',
    'El paquete no contiene claves de API ni encabezados privados; se conservarán las claves locales cuyos UUID coincidan y en un equipo nuevo deberás volver a ingresarlas.',
  ];
  if (bundle.files['custom_models.json']) {
    warnings.push('El paquete incluye un archivo custom_models.json anterior sin datos sensibles (se eliminaron las claves).');
  }

  return {
    bundle,
    preview: {
      sourcePath: resolved,
      exportedAt: bundle.exportedAt || 'fecha desconocida',
      addonVersion: bundle.addonVersion || 'versión desconocida',
      fileNames: fileNames.sort(),
      providerCount,
      modelCount,
      hasIdentities: Boolean(bundle.files['custom_model_identities.json']),
      hasAliases: Boolean(bundle.files['provider_legacy_aliases.json']),
      hasLegacyRedirects: Boolean(bundle.files['native_model_redirects.json']),
      hasRedactedLegacy: Boolean(bundle.files['custom_models.json']),
      warnings,
    },
  };
}

/** Import a previously validated portable data bundle atomically after automatic backup. */
export function importPortableBundle(options: {
  dataDirectory: string;
  sourcePath: string;
}): { backupPath: string | null; restoredFiles: string[] } {
  const dataDir = path.resolve(options.dataDirectory);
  const { bundle } = previewPortableBundle(options.sourcePath);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  let backupPath: string | null = null;
  const existing = inspectDataDirectory(dataDir);
  if (
    existing.hasProvidersYaml ||
    existing.hasIdentities ||
    existing.hasLegacyAliases ||
    existing.hasLegacyModels
  ) {
    backupPath = createLocalBackup({
      dataDirectory: dataDir,
      backupDirectory: path.join(dataDir, 'backups', `pre-bundle-import-${timestampSlug()}`),
      includeCredentials: false,
    }).backupDirectory;
  }

  const restoredFiles: string[] = [];
  for (const [name, content] of Object.entries(bundle.files)) {
    const target = path.join(dataDir, name);
    writeFileAtomic(target, content, 0o600);
    restoredFiles.push(name);
  }
  return { backupPath, restoredFiles: restoredFiles.sort() };
}

/**
 * Create a local directory backup of `<dataDirectory>`.
 * By default only copies non-secret config files; when `includeCredentials` is
 * explicitly true, copies encrypted local credential/session files verbatim
 * without ever decrypting them.
 */
export function createLocalBackup(options: {
  dataDirectory: string;
  backupDirectory?: string;
  includeCredentials?: boolean;
}): { backupDirectory: string; copiedFiles: string[]; includesCredentials: boolean } {
  const dataDir = path.resolve(options.dataDirectory);
  if (!fs.existsSync(dataDir)) {
    throw new Error(`El directorio de datos no existe: ${dataDir}`);
  }
  const targetDir = path.resolve(
    options.backupDirectory || path.join(dataDir, 'backups', `manual-${timestampSlug()}`),
  );
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });

  const candidates: string[] = [...PORTABLE_CONFIG_FILES];
  if (options.includeCredentials) {
    candidates.push(...LOCAL_SECRET_FILES);
  }

  const copiedFiles: string[] = [];
  for (const name of candidates) {
    const src = path.join(dataDir, name);
    if (!fs.existsSync(src)) continue;
    const stat = fs.lstatSync(src);
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    fs.copyFileSync(src, path.join(targetDir, name));
    copiedFiles.push(name);
  }

  if (options.includeCredentials) {
    const sessionsSrc = path.join(dataDir, 'session_models');
    if (fs.existsSync(sessionsSrc) && fs.lstatSync(sessionsSrc).isDirectory()) {
      fs.cpSync(sessionsSrc, path.join(targetDir, 'session_models'), {
        recursive: true,
        verbatimSymlinks: true,
      });
      copiedFiles.push('session_models/');
    }
  }

  if (copiedFiles.length === 0) {
    fs.rmSync(targetDir, { recursive: true, force: true });
    throw new Error(`No se encontraron archivos de configuración para respaldar en ${dataDir}.`);
  }

  const includesCredentials = Boolean(
    options.includeCredentials &&
      copiedFiles.some((name) =>
        ['provider_credentials.json', '.model-credentials-key', 'custom_models.json'].includes(name),
      ),
  );

  writeFileAtomic(
    path.join(targetDir, 'backup-manifest.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        createdAt: new Date().toISOString(),
        sourceDirectory: dataDir,
        includesCredentials,
        warning: includesCredentials
          ? 'Este respaldo contiene archivos de credenciales cifradas localmente. Mantenlo en privado y no lo compartas.'
          : 'Solo respaldo de configuración sin secretos.',
        files: copiedFiles,
      },
      null,
      2,
    ) + '\n',
    0o600,
  );

  return { backupDirectory: targetDir, copiedFiles, includesCredentials };
}

/** Restore a previously created local backup folder back into `<dataDirectory>`. */
export function restoreLocalBackup(options: {
  dataDirectory: string;
  backupDirectory: string;
}): { safetyBackupPath: string | null; restoredFiles: string[] } {
  const dataDir = path.resolve(options.dataDirectory);
  const backupDir = path.resolve(options.backupDirectory);
  if (!fs.existsSync(backupDir) || !fs.lstatSync(backupDir).isDirectory()) {
    throw new Error(`El directorio de respaldo no existe o no es válido: ${backupDir}`);
  }

  const allowedFiles = new Set<string>([...PORTABLE_CONFIG_FILES, ...LOCAL_SECRET_FILES]);
  const toRestore: string[] = [];
  for (const name of fs.readdirSync(backupDir)) {
    const full = path.join(backupDir, name);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) continue;
    if (stat.isFile() && allowedFiles.has(name)) {
      if (name === 'providers.yaml') {
        // Validate YAML before restoring
        parseProviderConfig(fs.readFileSync(full, 'utf8'));
      }
      toRestore.push(name);
    } else if (stat.isDirectory() && name === 'session_models') {
      toRestore.push('session_models');
    }
  }

  if (toRestore.length === 0) {
    throw new Error(`No se encontraron archivos de configuración de Antigravity para restaurar en: ${backupDir}`);
  }

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  let safetyBackupPath: string | null = null;
  const overview = inspectDataDirectory(dataDir);
  if (overview.hasProvidersYaml || overview.hasLegacyModels || overview.hasCredentials) {
    safetyBackupPath = createLocalBackup({
      dataDirectory: dataDir,
      backupDirectory: path.join(dataDir, 'backups', `pre-restore-${timestampSlug()}`),
      includeCredentials: overview.hasCredentials || overview.hasLocalKey,
    }).backupDirectory;
  }

  for (const item of toRestore) {
    const src = path.join(backupDir, item);
    const dst = path.join(dataDir, item);
    if (item === 'session_models') {
      fs.rmSync(dst, { recursive: true, force: true });
      fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
    } else {
      const bytes = fs.readFileSync(src);
      writeFileAtomic(dst, bytes, 0o600);
    }
  }

  return { safetyBackupPath, restoredFiles: toRestore.sort() };
}

export function defaultExportPath(kind: 'yaml' | 'bundle', cwd = process.cwd()): string {
  const slug = timestampSlug();
  return path.join(
    cwd,
    kind === 'yaml'
      ? `antigravity-providers-${slug}.yaml`
      : `antigravity-data-bundle-${slug}.json`,
  );
}
