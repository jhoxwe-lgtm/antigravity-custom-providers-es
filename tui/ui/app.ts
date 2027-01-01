import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  displayWidth,
  padRight,
  paint,
  STYLE,
  TERM,
  truncateAnsi,
  truncatePlain,
  wrapText,
} from './ansi';
import { TerminalInputParser, type InputEvent } from './input';
import {
  hitTest,
  ScreenCanvas,
  ScreenFlusher,
  shouldUseAsciiBorders,
  type ButtonSpec,
  type ScreenFrame,
} from './screen';
import {
  discoverInstallations,
  formatBinaryModeLabel,
  formatPatchStateLabel,
  getDirectoryGuide,
  inspectInstallationPath,
  normalizePlatform,
  normalizeUserPath,
} from '../paths';
import {
  checkRunningProcesses,
  runDiagnostics,
  runInstall,
  runPreflightCheck,
  runUninstall,
} from '../installer';
import {
  confirmYamlImport,
  createLocalBackup,
  defaultDataDirectory,
  defaultExportPath,
  exportPortableBundle,
  exportProvidersYaml,
  importPortableBundle,
  inspectDataDirectory,
  previewPortableBundle,
  previewYamlImport,
  restoreLocalBackup,
} from '../dataExchange';
import { getEmbeddedPayloadMeta } from '../payload';
import type {
  DataDirectoryOverview,
  DetectedInstallation,
  DiagnosticReport,
  EmbeddedPayloadArchive,
  InstallResult,
  PlatformKind,
  PortableBundlePreview,
  PreflightSummary,
  ProcessCheckResult,
  UninstallResult,
  YamlImportPreview,
} from '../types';

export type TabId = 'detect' | 'install' | 'uninstall' | 'data' | 'doctor';
type InstallStep = 'options' | 'preflight' | 'running' | 'done';
type DataSubView = 'overview' | 'export-yaml' | 'import-yaml' | 'export-bundle' | 'import-bundle' | 'backup';

interface FocusTarget {
  id: string;
  kind: 'button' | 'input' | 'toggle' | 'item';
  activate: () => void;
  inputKey?: string;
}

export interface TuiAppOptions {
  platform?: PlatformKind;
  initialResources?: string;
  initialDataDir?: string;
  stateHome?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  cwd?: string;
  payloadOverrides?: { archive?: EmbeddedPayloadArchive; distDir?: string; yamlRoot?: string };
  asciiBorders?: boolean;
  onExit?: () => void;
}

const TABS: { id: TabId; hotkey: string; label: string }[] = [
  { id: 'detect', hotkey: '1', label: '1 Detectar' },
  { id: 'install', hotkey: '2', label: '2 Instalar' },
  { id: 'uninstall', hotkey: '3', label: '3 Desinstalar' },
  { id: 'data', hotkey: '4', label: '4 Datos' },
  { id: 'doctor', hotkey: '5', label: '5 Diagnóstico' },
];

export class AntigravityTuiApp {
  readonly platform: PlatformKind;
  private readonly env: NodeJS.ProcessEnv;
  private readonly home: string;
  private readonly cwd: string;
  private readonly stateHome?: string;
  private readonly payloadOverrides?: TuiAppOptions['payloadOverrides'];
  private readonly asciiBorders: boolean;
  private readonly onExitCallback?: () => void;

  // Navigation & focus
  activeTab: TabId = 'detect';
  focusedId: string | null = null;
  private focusOrder: FocusTarget[] = [];
  private lastFrame: ScreenFrame | null = null;
  private scrollOffset = 0;
  private pendingFullClear = false;

  // Toast / status message
  toast: { level: 'info' | 'ok' | 'warn' | 'error'; message: string } | null = null;
  busy = false;
  exited = false;

  // Editable text inputs map
  inputs: Record<string, string> = {};

  // Tab 1: Detection & Manual input
  installations: DetectedInstallation[] = [];
  selectedInstallation: DetectedInstallation | null = null;
  showManualInput = false;
  manualValidationError: string | null = null;
  manualValidationHint: string | null = null;

  // Tab 2: Install Wizard
  installStep: InstallStep = 'options';
  patchLanguageServer = false;
  macInstallMode: 'clone' | 'in-place' = 'clone';
  processCheck: ProcessCheckResult | null = null;
  preflightSummary: PreflightSummary | null = null;
  installLogs: string[] = [];
  installResult: InstallResult | null = null;
  installError: string | null = null;

  // Tab 3: Uninstall
  uninstallConfirmPending = false;
  uninstallLogs: string[] = [];
  uninstallResult: UninstallResult | null = null;
  uninstallError: string | null = null;

  // Tab 4: Data Import / Export
  dataDirectory: string;
  editingDataDir = false;
  dataOverview: DataDirectoryOverview;
  dataSubView: DataSubView = 'overview';
  exportProviderRecordId: string | null = null; // null = all providers
  yamlImportMode: 'merge' | 'replace' = 'merge';
  yamlImportPreviewHandle: ReturnType<typeof previewYamlImport> | null = null;
  yamlImportPreview: YamlImportPreview | null = null;
  includeRedactedLegacy = false;
  bundleImportPreview: PortableBundlePreview | null = null;
  backupIncludeCredentials = false;
  selectedBackupPath: string | null = null;
  dataActionResult: { level: 'ok' | 'error'; lines: string[] } | null = null;

  // Tab 5: Diagnostics
  diagnosticReport: DiagnosticReport | null = null;
  diagnosticLoading = false;

  private renderListeners = new Set<() => void>();

  constructor(options: TuiAppOptions = {}) {
    this.platform = options.platform ?? normalizePlatform();
    this.env = options.env ?? process.env;
    this.home = options.home ?? os.homedir();
    this.cwd = options.cwd ?? process.cwd();
    this.stateHome = options.stateHome;
    this.payloadOverrides = options.payloadOverrides;
    this.asciiBorders = options.asciiBorders ?? shouldUseAsciiBorders(this.platform, this.env);
    this.onExitCallback = options.onExit;

    this.dataDirectory = options.initialDataDir
      ? path.resolve(options.initialDataDir)
      : defaultDataDirectory({ env: this.env, home: this.home });

    this.inputs = {
      manualPath: options.initialResources || '',
      macCloneTarget: path.join(this.home, 'Applications', 'Antigravity (add-model).app'),
      dataDirInput: this.dataDirectory,
      exportYamlPath: defaultExportPath('yaml', this.cwd),
      importYamlPath: '',
      exportBundlePath: defaultExportPath('bundle', this.cwd),
      importBundlePath: '',
      backupDirPath: '',
      restoreBackupPath: '',
    };

    this.dataOverview = inspectDataDirectory(this.dataDirectory);
    this.refreshInstallations(options.initialResources);
  }

  onRenderNeeded(listener: () => void): () => void {
    this.renderListeners.add(listener);
    return () => this.renderListeners.delete(listener);
  }

  private notifyRender(): void {
    for (const listener of this.renderListeners) listener();
  }

  private setToast(level: 'info' | 'ok' | 'warn' | 'error', message: string): void {
    this.toast = { level, message };
    this.notifyRender();
  }

  /** Re-scan default OS locations (and keep manual path if provided). */
  refreshInstallations(explicitPath?: string): void {
    const discovered = discoverInstallations({
      platform: this.platform,
      env: this.env,
      home: this.home,
      stateHome: this.stateHome,
      extraCandidates: explicitPath ? [explicitPath] : undefined,
    });
    this.installations = discovered;

    if (explicitPath) {
      const inspected = inspectInstallationPath(explicitPath, {
        platform: this.platform,
        env: this.env,
        home: this.home,
        stateHome: this.stateHome,
        source: 'manual',
      });
      if (inspected.kind === 'standalone' || inspected.kind === 'macos-clone') {
        this.selectInstallation(inspected);
        this.showManualInput = false;
        this.manualValidationError = null;
        this.manualValidationHint = null;
        return;
      }
      this.manualValidationError = inspected.error || 'No se pudo reconocer esta ruta.';
      this.manualValidationHint = inspected.hint || null;
      this.showManualInput = true;
    }

    const firstUsable = discovered.find((d) => d.kind === 'standalone' || d.kind === 'macos-clone') || null;
    if (firstUsable) {
      this.selectInstallation(firstUsable);
      this.showManualInput = false;
      this.setToast('ok', `Se detectaron automáticamente ${discovered.length} directorios de Antigravity`);
    } else {
      this.selectedInstallation = null;
      this.showManualInput = true;
      this.focusedId = 'input:manualPath';
      this.setToast(
        'warn',
        discovered.some((d) => d.kind === 'ide')
          ? 'Solo se detectó Antigravity IDE; para la versión independiente ingresa la carpeta manualmente'
          : 'No se detectó Antigravity automáticamente; consulta la guía inferior e ingresa la ruta',
      );
    }
  }

  selectInstallation(inst: DetectedInstallation): void {
    this.selectedInstallation = inst;
    this.installStep = 'options';
    this.preflightSummary = null;
    this.installResult = null;
    this.installError = null;
    this.installLogs = [];
    this.uninstallConfirmPending = false;
    this.uninstallResult = null;
    this.uninstallError = null;
    this.uninstallLogs = [];
    this.patchLanguageServer = inst.binaryMode === 'fixed';
    this.macInstallMode = this.platform === 'darwin' ? 'clone' : 'in-place';
  }

  submitManualPath(): void {
    const raw = this.inputs.manualPath || '';
    const inspected = inspectInstallationPath(raw, {
      platform: this.platform,
      env: this.env,
      home: this.home,
      stateHome: this.stateHome,
      source: 'manual',
    });
    if (inspected.kind === 'standalone' || inspected.kind === 'macos-clone') {
      // Merge into installations list
      const key = (inspected.resourcesPath || inspected.rootPath).toLowerCase();
      const idx = this.installations.findIndex(
        (item) => (item.resourcesPath || item.rootPath).toLowerCase() === key,
      );
      if (idx >= 0) this.installations[idx] = inspected;
      else this.installations.unshift(inspected);
      this.selectInstallation(inspected);
      this.manualValidationError = null;
      this.manualValidationHint = null;
      this.showManualInput = false;
      this.focusedId = 'btn:go-install';
      this.setToast('ok', `Directorio válido: Antigravity v${inspected.version || 'desconocida'} (${inspected.resourcesPath})`);
    } else {
      this.manualValidationError = inspected.error || 'Falló la validación del directorio.';
      this.manualValidationHint = inspected.hint || null;
      this.setToast('error', this.manualValidationError);
    }
    this.notifyRender();
  }

  switchTab(tab: TabId): void {
    if (this.busy) {
      this.setToast('warn', 'Hay una operación en curso; espera a que termine...');
      return;
    }
    this.activeTab = tab;
    this.scrollOffset = 0;
    this.focusedId = null;
    this.pendingFullClear = true;
    if (tab === 'install' && this.selectedInstallation && !this.processCheck) {
      void this.triggerProcessCheck();
    }
    if (tab === 'data') {
      this.refreshDataOverview();
    }
    if (tab === 'doctor' && !this.diagnosticReport) {
      void this.triggerDiagnostics();
    }
    this.notifyRender();
  }

  async triggerProcessCheck(): Promise<void> {
    if (!this.selectedInstallation) return;
    this.processCheck = await checkRunningProcesses(this.selectedInstallation.rootPath, {
      platform: this.platform,
      env: this.env,
    });
    this.notifyRender();
  }

  async triggerPreflight(): Promise<void> {
    if (!this.selectedInstallation?.resourcesPath || this.busy) return;
    this.busy = true;
    this.installError = null;
    this.setToast('info', 'Ejecutando verificación previa segura (no se modificará ningún archivo)...');
    try {
      const summary = await runPreflightCheck({
        resources: this.selectedInstallation.resourcesPath,
        patchLanguageServer: this.platform === 'win32' && this.patchLanguageServer,
        stateHome: this.stateHome,
        platform: this.platform,
        env: this.env,
        payloadOverrides: this.payloadOverrides,
      });
      this.preflightSummary = summary;
      this.installStep = 'preflight';
      this.focusedId = 'btn:confirm-install';
      this.setToast('ok', 'Verificación previa aprobada. Haz clic en "Confirmar e instalar" para continuar.');
    } catch (error) {
      this.installError = (error as Error).message;
      this.setToast('error', `Verificación previa fallida: ${this.installError}`);
    } finally {
      this.busy = false;
      this.notifyRender();
    }
  }

  async triggerInstall(): Promise<void> {
    if (!this.selectedInstallation?.resourcesPath || this.busy) return;
    this.busy = true;
    this.installStep = 'running';
    this.installLogs = ['Preparando entorno de instalación...'];
    this.installError = null;
    this.installResult = null;
    this.setToast('info', 'Ejecutando instalación transaccional; no cierres la ventana...');
    this.notifyRender();

    try {
      const useClone = this.platform === 'darwin' && this.macInstallMode === 'clone';
      const cloneTarget = normalizeUserPath(this.inputs.macCloneTarget || '', {
        platform: this.platform,
        env: this.env,
        home: this.home,
      });
      const result = await runInstall(
        {
          resources: this.selectedInstallation.resourcesPath,
          patchLanguageServer: this.platform === 'win32' && this.patchLanguageServer,
          macClone: useClone,
          macCloneTarget: useClone ? cloneTarget : undefined,
          stateHome: this.stateHome,
          platform: this.platform,
          env: this.env,
          payloadOverrides: this.payloadOverrides,
        },
        (evt) => {
          this.installLogs.push(`[${evt.step}/${evt.total}] ${evt.message}`);
          this.notifyRender();
        },
      );
      this.installResult = result;
      this.installStep = 'done';
      // Refresh inspected installation metadata
      const refreshed = inspectInstallationPath(result.targetApp || result.resources, {
        platform: this.platform,
        env: this.env,
        home: this.home,
        stateHome: this.stateHome,
        source: this.selectedInstallation.source,
      });
      if (refreshed.kind !== 'invalid') {
        this.selectedInstallation = refreshed;
      }
      this.setToast('ok', `Instalación exitosa: Antigravity v${result.version} está listo.`);
    } catch (error) {
      this.installError = (error as Error).message;
      this.installLogs.push(`Error: ${this.installError}`);
      this.installStep = 'done';
      this.setToast('error', `Falló la instalación (archivos originales protegidos/revertidos): ${this.installError}`);
    } finally {
      this.busy = false;
      this.notifyRender();
    }
  }

  async triggerUninstall(mode: 'restore' | 'macos-clone-remove' | 'cleanup-obsolete'): Promise<void> {
    if (!this.selectedInstallation?.resourcesPath || this.busy) return;
    this.busy = true;
    this.uninstallConfirmPending = false;
    this.uninstallError = null;
    this.uninstallResult = null;
    this.uninstallLogs = ['Ejecutando desinstalación y restauración...'];
    this.setToast('info', 'Verificando respaldo original y desinstalando...');
    this.notifyRender();

    try {
      const targetResources = this.selectedInstallation.resourcesPath;
      const result = await runUninstall(
        {
          resources: targetResources,
          mode,
          stateHome: this.stateHome,
          platform: this.platform,
          env: this.env,
        },
        (evt) => {
          this.uninstallLogs.push(`[${evt.step}/${evt.total}] ${evt.message}`);
          this.notifyRender();
        },
      );
      this.uninstallResult = result;
      if (mode === 'macos-clone-remove') {
        this.refreshInstallations();
      } else {
        const refreshed = inspectInstallationPath(targetResources, {
          platform: this.platform,
          env: this.env,
          home: this.home,
          stateHome: this.stateHome,
          source: this.selectedInstallation.source,
        });
        if (refreshed.kind !== 'invalid') this.selectedInstallation = refreshed;
      }
      this.setToast('ok', 'Desinstalación y restauración completadas. Tus datos de modelos se conservaron.');
    } catch (error) {
      this.uninstallError = (error as Error).message;
      this.uninstallLogs.push(`Error: ${this.uninstallError}`);
      this.setToast('error', `Falló la desinstalación: ${this.uninstallError}`);
    } finally {
      this.busy = false;
      this.notifyRender();
    }
  }

  refreshDataOverview(): void {
    this.dataOverview = inspectDataDirectory(this.dataDirectory);
    if (!this.selectedBackupPath && this.dataOverview.backups.length > 0) {
      this.selectedBackupPath = this.dataOverview.backups[0].path;
      this.inputs.restoreBackupPath = this.selectedBackupPath;
    }
    this.notifyRender();
  }

  applyDataDirectoryChange(): void {
    const cleaned = normalizeUserPath(this.inputs.dataDirInput || '', {
      platform: this.platform,
      env: this.env,
      home: this.home,
    });
    if (!cleaned) {
      this.setToast('error', 'El directorio de datos no puede estar vacío.');
      return;
    }
    this.dataDirectory = path.resolve(cleaned);
    this.inputs.dataDirInput = this.dataDirectory;
    this.editingDataDir = false;
    this.yamlImportPreview = null;
    this.yamlImportPreviewHandle = null;
    this.bundleImportPreview = null;
    this.dataActionResult = null;
    this.refreshDataOverview();
    this.setToast('ok', `Directorio de datos cambiado a: ${this.dataDirectory}`);
  }

  runExportYaml(): void {
    try {
      const outPath = normalizeUserPath(this.inputs.exportYamlPath || '', {
        platform: this.platform,
        env: this.env,
        home: this.home,
      });
      if (!outPath) throw new Error('Ingresa la ruta del archivo YAML de salida.');
      const res = exportProvidersYaml({
        dataDirectory: this.dataDirectory,
        outputPath: outPath,
        providerRecordId: this.exportProviderRecordId || undefined,
      });
      this.dataActionResult = {
        level: 'ok',
        lines: [
          `Exportación exitosa: ${res.outputPath}`,
          `Se exportaron ${res.providerCount} proveedores y ${res.modelCount} modelos.`,
          'Seguridad: el YAML exportado no contiene claves de API ni encabezados privados; es seguro compartirlo entre equipos.',
        ],
      };
      this.setToast('ok', `YAML exportado a ${res.outputPath}`);
    } catch (error) {
      this.dataActionResult = { level: 'error', lines: [(error as Error).message] };
      this.setToast('error', (error as Error).message);
    }
    this.notifyRender();
  }

  runPreviewYamlImport(): void {
    try {
      const srcPath = normalizeUserPath(this.inputs.importYamlPath || '', {
        platform: this.platform,
        env: this.env,
        home: this.home,
      });
      if (!srcPath) throw new Error('Ingresa la ruta del archivo YAML por importar.');
      const handle = previewYamlImport({
        dataDirectory: this.dataDirectory,
        sourcePath: srcPath,
        mode: this.yamlImportMode,
      });
      this.yamlImportPreviewHandle = handle;
      this.yamlImportPreview = handle.preview;
      this.dataActionResult = null;
      this.focusedId = 'btn:confirm-yaml-import';
      this.setToast('ok', 'Vista previa de importación generada; revisa los cambios y haz clic en "Confirmar escritura".');
    } catch (error) {
      this.yamlImportPreviewHandle = null;
      this.yamlImportPreview = null;
      this.dataActionResult = { level: 'error', lines: [(error as Error).message] };
      this.setToast('error', (error as Error).message);
    }
    this.notifyRender();
  }

  runConfirmYamlImport(): void {
    if (!this.yamlImportPreviewHandle) return;
    try {
      const res = confirmYamlImport({
        dataDirectory: this.dataDirectory,
        previewHandle: this.yamlImportPreviewHandle,
      });
      this.yamlImportPreviewHandle = null;
      this.yamlImportPreview = null;
      this.refreshDataOverview();
      this.dataActionResult = {
        level: 'ok',
        lines: [
          `Importación YAML completada. Total actual: ${res.providerCount} proveedores y ${res.modelCount} modelos.`,
          ...(res.backupPath ? [`Configuración anterior respaldada en: ${res.backupPath}`] : []),
          'Recordatorio: para proveedores nuevos, ingresa la clave de API en la configuración de Antigravity (o usa apiKeyEnv).',
        ],
      };
      this.setToast('ok', 'Configuración YAML importada correctamente.');
    } catch (error) {
      this.dataActionResult = { level: 'error', lines: [(error as Error).message] };
      this.setToast('error', (error as Error).message);
    }
    this.notifyRender();
  }

  runExportBundle(): void {
    try {
      const outPath = normalizeUserPath(this.inputs.exportBundlePath || '', {
        platform: this.platform,
        env: this.env,
        home: this.home,
      });
      if (!outPath) throw new Error('Ingresa la ruta de salida del paquete (.json).');
      const res = exportPortableBundle({
        dataDirectory: this.dataDirectory,
        outputPath: outPath,
        includeRedactedLegacy: this.includeRedactedLegacy,
      });
      this.dataActionResult = {
        level: 'ok',
        lines: [
          `Paquete de configuración exportado: ${res.outputPath}`,
          `Archivos incluidos: ${res.fileNames.join(', ')}`,
          'Seguridad: todos los archivos incluyen verificación SHA-256 y no contienen claves de API, encabezados privados ni tokens OAuth.',
        ],
      };
      this.setToast('ok', `Paquete exportado a ${res.outputPath}`);
    } catch (error) {
      this.dataActionResult = { level: 'error', lines: [(error as Error).message] };
      this.setToast('error', (error as Error).message);
    }
    this.notifyRender();
  }

  runPreviewBundleImport(): void {
    try {
      const srcPath = normalizeUserPath(this.inputs.importBundlePath || '', {
        platform: this.platform,
        env: this.env,
        home: this.home,
      });
      if (!srcPath) throw new Error('Ingresa la ruta del paquete de configuración (.json).');
      const { preview } = previewPortableBundle(srcPath);
      this.bundleImportPreview = preview;
      this.dataActionResult = null;
      this.focusedId = 'btn:confirm-bundle-import';
      this.setToast('ok', 'Verificación SHA-256 del paquete aprobada; confirma para importar.');
    } catch (error) {
      this.bundleImportPreview = null;
      this.dataActionResult = { level: 'error', lines: [(error as Error).message] };
      this.setToast('error', (error as Error).message);
    }
    this.notifyRender();
  }

  runConfirmBundleImport(): void {
    if (!this.bundleImportPreview) return;
    try {
      const res = importPortableBundle({
        dataDirectory: this.dataDirectory,
        sourcePath: this.bundleImportPreview.sourcePath,
      });
      this.bundleImportPreview = null;
      this.refreshDataOverview();
      this.dataActionResult = {
        level: 'ok',
        lines: [
          `Paquete restaurado correctamente. Archivos escritos: ${res.restoredFiles.join(', ')}`,
          ...(res.backupPath ? [`Directorio anterior respaldado en: ${res.backupPath}`] : []),
        ],
      };
      this.setToast('ok', 'Paquete de configuración importado correctamente.');
    } catch (error) {
      this.dataActionResult = { level: 'error', lines: [(error as Error).message] };
      this.setToast('error', (error as Error).message);
    }
    this.notifyRender();
  }

  runCreateLocalBackup(): void {
    try {
      const customTarget = normalizeUserPath(this.inputs.backupDirPath || '', {
        platform: this.platform,
        env: this.env,
        home: this.home,
      });
      const res = createLocalBackup({
        dataDirectory: this.dataDirectory,
        backupDirectory: customTarget || undefined,
        includeCredentials: this.backupIncludeCredentials,
      });
      this.refreshDataOverview();
      this.dataActionResult = {
        level: 'ok',
        lines: [
          `Respaldo local creado: ${res.backupDirectory}`,
          `Archivos respaldados: ${res.copiedFiles.join(', ')}`,
          res.includesCredentials
            ? 'Atención: este respaldo incluye archivos de credenciales cifradas localmente; solo sirve en este equipo/cuenta y no debe compartirse.'
            : 'Contiene únicamente archivos de configuración sin secretos.',
        ],
      };
      this.setToast('ok', 'Respaldo local creado correctamente.');
    } catch (error) {
      this.dataActionResult = { level: 'error', lines: [(error as Error).message] };
      this.setToast('error', (error as Error).message);
    }
    this.notifyRender();
  }

  runRestoreLocalBackup(): void {
    try {
      const targetDir = normalizeUserPath(
        this.inputs.restoreBackupPath || this.selectedBackupPath || '',
        { platform: this.platform, env: this.env, home: this.home },
      );
      if (!targetDir) throw new Error('Selecciona un respaldo o ingresa la ruta de la carpeta de respaldo.');
      const res = restoreLocalBackup({
        dataDirectory: this.dataDirectory,
        backupDirectory: targetDir,
      });
      this.refreshDataOverview();
      this.dataActionResult = {
        level: 'ok',
        lines: [
          `Respaldo restaurado correctamente. Archivos restaurados: ${res.restoredFiles.join(', ')}`,
          ...(res.safetyBackupPath ? [`Se creó una copia de seguridad previa en: ${res.safetyBackupPath}`] : []),
        ],
      };
      this.setToast('ok', 'Directorio de datos restaurado desde el respaldo local.');
    } catch (error) {
      this.dataActionResult = { level: 'error', lines: [(error as Error).message] };
      this.setToast('error', (error as Error).message);
    }
    this.notifyRender();
  }

  async triggerDiagnostics(): Promise<void> {
    if (this.diagnosticLoading) return;
    this.diagnosticLoading = true;
    this.notifyRender();
    try {
      this.diagnosticReport = await runDiagnostics({
        resources: this.selectedInstallation?.resourcesPath || null,
        dataDirectory: this.dataDirectory,
        stateHome: this.stateHome,
        platform: this.platform,
        env: this.env,
        payloadOverrides: this.payloadOverrides,
      });
      this.setToast(
        this.diagnosticReport.healthy ? 'ok' : 'warn',
        this.diagnosticReport.healthy ? 'Diagnóstico completado: todas las comprobaciones principales están bien' : 'El diagnóstico encontró elementos que requieren atención',
      );
    } catch (error) {
      this.setToast('error', `Error al ejecutar diagnóstico: ${(error as Error).message}`);
    } finally {
      this.diagnosticLoading = false;
      this.notifyRender();
    }
  }

  exportDiagnosticReport(): void {
    if (!this.diagnosticReport) return;
    try {
      const filename = path.join(this.cwd, `antigravity-diagnostics-${Date.now()}.json`);
      fs.writeFileSync(filename, JSON.stringify(this.diagnosticReport, null, 2) + '\n', 'utf8');
      this.setToast('ok', `Informe de diagnóstico exportado (sin secretos): ${filename}`);
    } catch (error) {
      this.setToast('error', `Error al exportar informe de diagnóstico: ${(error as Error).message}`);
    }
  }

  requestExit(): void {
    this.exited = true;
    this.onExitCallback?.();
  }

  /** Handle a parsed keyboard, mouse, or paste event. */
  handleInput(event: InputEvent): void {
    if (this.exited) return;

    if (event.type === 'mouse') {
      if (event.action === 'wheel-up') {
        this.scrollOffset = Math.max(0, this.scrollOffset - 2);
        this.notifyRender();
        return;
      }
      if (event.action === 'wheel-down') {
        this.scrollOffset += 2;
        this.notifyRender();
        return;
      }
      if (event.action === 'click' && event.button === 'left' && this.lastFrame) {
        const hit = hitTest(this.lastFrame.hitRegions, event.x, event.y);
        if (hit) {
          this.focusedId = hit.id;
          hit.onClick();
          this.notifyRender();
        }
      }
      return;
    }

    const activeFocus = this.focusOrder.find((item) => item.id === this.focusedId);

    if (event.type === 'paste') {
      if (activeFocus?.kind === 'input' && activeFocus.inputKey) {
        const cleaned = event.text.replace(/[\r\n]+/g, '').trim();
        this.inputs[activeFocus.inputKey] = (this.inputs[activeFocus.inputKey] || '') + cleaned;
        this.notifyRender();
      }
      return;
    }

    // Keyboard event
    if (event.name === 'ctrl-c') {
      this.requestExit();
      return;
    }
    if (event.name === 'ctrl-l') {
      this.pendingFullClear = true;
      this.notifyRender();
      return;
    }

    // Editing inside a focused text input
    if (activeFocus?.kind === 'input' && activeFocus.inputKey) {
      const key = activeFocus.inputKey;
      const current = this.inputs[key] || '';
      if (event.name === 'backspace') {
        const chars = Array.from(current);
        chars.pop();
        this.inputs[key] = chars.join('');
        this.notifyRender();
        return;
      }
      if (event.name === 'ctrl-u') {
        this.inputs[key] = '';
        this.notifyRender();
        return;
      }
      if (event.name === 'char' || event.name === 'space') {
        this.inputs[key] = current + (event.char ?? ' ');
        this.notifyRender();
        return;
      }
      if (event.name === 'enter') {
        activeFocus.activate();
        this.notifyRender();
        return;
      }
      if (event.name === 'escape') {
        this.moveFocus(1);
        this.notifyRender();
        return;
      }
      if (event.name === 'tab' || event.name === 'down') {
        this.moveFocus(1);
        this.notifyRender();
        return;
      }
      if (event.name === 'shift-tab' || event.name === 'up') {
        this.moveFocus(-1);
        this.notifyRender();
        return;
      }
      return;
    }

    // Non-input keyboard navigation
    if (event.name === 'char' && event.char) {
      const ch = event.char.toLowerCase();
      if (ch === 'q') {
        this.requestExit();
        return;
      }
      const tab = TABS.find((t) => t.hotkey === ch);
      if (tab) {
        this.switchTab(tab.id);
        return;
      }
    }

    if (event.name === 'tab' || event.name === 'down' || event.name === 'right') {
      this.moveFocus(1);
      this.notifyRender();
      return;
    }
    if (event.name === 'shift-tab' || event.name === 'up' || event.name === 'left') {
      this.moveFocus(-1);
      this.notifyRender();
      return;
    }
    if (event.name === 'pageup') {
      this.scrollOffset = Math.max(0, this.scrollOffset - 5);
      this.notifyRender();
      return;
    }
    if (event.name === 'pagedown') {
      this.scrollOffset += 5;
      this.notifyRender();
      return;
    }
    if (event.name === 'enter' || event.name === 'space') {
      if (activeFocus) {
        activeFocus.activate();
        this.notifyRender();
      }
      return;
    }
    if (event.name === 'escape') {
      if (this.activeTab === 'data' && this.dataSubView !== 'overview') {
        this.dataSubView = 'overview';
        this.dataActionResult = null;
        this.focusedId = null;
        this.notifyRender();
      } else if (this.activeTab === 'detect' && this.showManualInput && this.installations.length > 0) {
        this.showManualInput = false;
        this.focusedId = null;
        this.notifyRender();
      }
    }
  }

  private moveFocus(delta: number): void {
    if (!this.focusOrder.length) return;
    const idx = this.focusOrder.findIndex((item) => item.id === this.focusedId);
    const next = idx < 0 ? 0 : (idx + delta + this.focusOrder.length) % this.focusOrder.length;
    this.focusedId = this.focusOrder[next].id;
  }

  private registerFocus(target: FocusTarget): void {
    this.focusOrder.push(target);
  }

  /** Render the complete TUI frame for `(width, height)` and return hit regions. */
  render(width: number, height: number): ScreenFrame {
    const fullClear = this.pendingFullClear;
    this.pendingFullClear = false;
    const canvas = new ScreenCanvas(width, height, { asciiBorders: this.asciiBorders });
    this.focusOrder = [];
    const innerWidth = Math.max(10, canvas.width - 4);
    const meta = getEmbeddedPayloadMeta();

    // Row 1: Top Header
    const osLabel =
      this.platform === 'win32' ? 'Windows' : this.platform === 'darwin' ? 'macOS' : 'Linux';
    const badge = `[${osLabel}/${process.arch} | ${meta.embedded ? 'Integrado' : 'Desarrollo'}]`;
    const fullTitle = ` Antigravity Custom Providers | Instalador y datos v${meta.addonVersion}`;
    const badgeW = displayWidth(badge);
    let headerText: string;
    if (canvas.width >= badgeW + 14) {
      const title = truncatePlain(fullTitle, canvas.width - badgeW - 2);
      const gap = Math.max(1, canvas.width - displayWidth(title) - badgeW - 1);
      headerText = title + ' '.repeat(gap) + badge + ' ';
    } else {
      headerText = truncatePlain(fullTitle, canvas.width);
    }
    canvas.setRow(
      1,
      paint(padRight(headerText, canvas.width), STYLE.bold, STYLE.fg.brightWhite, STYLE.bg.darkBlue),
    );

    // Row 2: Clickable 5-Tab Bar
    let tabCol = 2;
    let tabLine = ' ';
    for (const tab of TABS) {
      const isCurrent = this.activeTab === tab.id;
      const text = ` ${tab.label} `;
      const w = displayWidth(text);
      if (tabCol + w - 1 > canvas.width) break;
      const styled = isCurrent
        ? paint(text, STYLE.bold, STYLE.fg.black, STYLE.bg.cyan)
        : paint(text, STYLE.fg.white, STYLE.bg.slate);
      canvas.addHit({
        id: `tab:${tab.id}`,
        x1: tabCol,
        y1: 2,
        x2: tabCol + w - 1,
        y2: 2,
        onClick: () => this.switchTab(tab.id),
      });
      tabLine += styled + ' ';
      tabCol += w + 1;
    }
    canvas.setRow(2, tabLine);

    // Row 3: Active target status strip
    const targetSummary = this.selectedInstallation
      ? `Directorio: ${truncatePlain(this.selectedInstallation.rootPath, Math.max(12, canvas.width - 48))}  (v${this.selectedInstallation.version || '?'}) | ${formatPatchStateLabel(this.selectedInstallation.patchState)}`
      : 'Directorio: sin seleccionar (detecta o ingresa la ruta en [1 Detectar])';
    canvas.setRow(
      3,
      ' ' +
        paint(
          truncatePlain(targetSummary, Math.max(1, canvas.width - 2)),
          this.selectedInstallation ? STYLE.fg.brightGreen : STYLE.fg.brightYellow,
        ),
    );

    // Body area: rows 4 .. height - 2
    const bodyTop = 4;
    const bodyBottom = canvas.height - 2;

    if (this.activeTab === 'detect') {
      this.renderDetectTab(canvas, bodyTop, bodyBottom, innerWidth);
    } else if (this.activeTab === 'install') {
      this.renderInstallTab(canvas, bodyTop, bodyBottom, innerWidth);
    } else if (this.activeTab === 'uninstall') {
      this.renderUninstallTab(canvas, bodyTop, bodyBottom, innerWidth);
    } else if (this.activeTab === 'data') {
      this.renderDataTab(canvas, bodyTop, bodyBottom, innerWidth);
    } else {
      this.renderDoctorTab(canvas, bodyTop, bodyBottom, innerWidth);
    }

    // Ensure valid focus
    if (!this.focusedId || !this.focusOrder.some((f) => f.id === this.focusedId)) {
      this.focusedId = this.focusOrder[0]?.id ?? null;
    }

    // Row height - 1: Toast / status feedback
    const toastRow = canvas.height - 1;
    if (this.toast) {
      const icon =
        this.toast.level === 'ok'
          ? paint('[OK] ', STYLE.bold, STYLE.fg.brightGreen)
          : this.toast.level === 'error'
            ? paint('[X] ', STYLE.bold, STYLE.fg.brightRed)
            : this.toast.level === 'warn'
              ? paint('[!] ', STYLE.bold, STYLE.fg.brightYellow)
              : paint('[i] ', STYLE.bold, STYLE.fg.brightCyan);
      const iconW = displayWidth(icon);
      canvas.setRow(
        toastRow,
        ' ' + icon + truncatePlain(this.toast.message, Math.max(1, canvas.width - iconW - 2)),
      );
    } else {
      canvas.setRow(
        toastRow,
        paint(
          truncatePlain(
            ' Consejo: usa el mouse en botones, pestañas y casillas, o teclado (flechas/Tab/Enter).',
            Math.max(1, canvas.width - 1),
          ),
          STYLE.fg.gray,
        ),
      );
    }

    // Row height: Footer Help + Clickable Exit button (keep strictly <= width - 1 to avoid bottom-right wrap)
    const footerWidth = Math.max(10, canvas.width - 1);
    const exitRaw = '[ Q Salir ]';
    const exitW = displayWidth(exitRaw);
    const helpText = ' Clic para operar | 1-5 Pestaña | Tab/Flechas Foco | Enter OK | Esc Volver';
    if (footerWidth <= exitW + 2) {
      canvas.addHit({
        id: 'btn:footer-exit',
        x1: 1,
        y1: canvas.height,
        x2: Math.min(footerWidth, exitW),
        y2: canvas.height,
        onClick: () => this.requestExit(),
      });
      canvas.setRow(
        canvas.height,
        paint(truncatePlain(exitRaw, footerWidth), STYLE.bold, STYLE.fg.brightWhite, STYLE.bg.red),
      );
    } else {
      const helpShown = truncatePlain(helpText, Math.max(1, footerWidth - exitW - 1));
      const padLen = Math.max(1, footerWidth - displayWidth(helpShown) - exitW);
      const exitCol = displayWidth(helpShown) + padLen + 1;
      canvas.addHit({
        id: 'btn:footer-exit',
        x1: exitCol,
        y1: canvas.height,
        x2: exitCol + exitW - 1,
        y2: canvas.height,
        onClick: () => this.requestExit(),
      });
      canvas.setRow(
        canvas.height,
        paint(helpShown + ' '.repeat(padLen), STYLE.fg.gray, STYLE.bg.deep) +
          paint(exitRaw, STYLE.bold, STYLE.fg.brightWhite, STYLE.bg.red),
      );
    }

    const frame = canvas.build({ fullClear });
    this.lastFrame = frame;
    return frame;
  }

  private renderDetectTab(canvas: ScreenCanvas, top: number, bottom: number, innerWidth: number): void {
    let row = top;

    // Detected installations card
    const listLines: string[] = [];
    const listStartRow = row + 1;
    if (this.installations.length === 0) {
      listLines.push(paint('No se detectó Antigravity de escritorio en las rutas predeterminadas.', STYLE.fg.brightYellow));
      listLines.push(paint('Consulta la "Estructura de directorios" inferior para ingresar o arrastrar la ruta.', STYLE.fg.gray));
    } else {
      for (let i = 0; i < this.installations.length && i < 4; i++) {
        const inst = this.installations[i];
        const lineRow = listStartRow + listLines.length;
        const selected =
          this.selectedInstallation &&
          (inst.resourcesPath || inst.rootPath) ===
            (this.selectedInstallation.resourcesPath || this.selectedInstallation.rootPath);
        const itemId = `inst:${i}`;
        const focused = this.focusedId === itemId;
        const usable = inst.kind === 'standalone' || inst.kind === 'macos-clone';
        const tag =
          inst.kind === 'ide'
            ? paint('[IDE no aplica]', STYLE.fg.brightYellow)
            : inst.kind === 'macos-clone'
              ? paint('[Clon macOS]', STYLE.fg.brightCyan)
              : paint(`[v${inst.version || '?'}]`, STYLE.fg.brightGreen);
        const stateText = usable ? formatPatchStateLabel(inst.patchState) : 'Usa comandos ide:*';
        const marker = selected ? paint('* ', STYLE.bold, STYLE.fg.brightGreen) : '- ';
        const fixedWidth = 1 + displayWidth(marker) + displayWidth(tag) + 1 + 2 + displayWidth(stateText);
        const pathPart = truncatePlain(inst.rootPath, Math.max(12, innerWidth - fixedWidth));
        const text = `${focused ? paint('>', STYLE.bold, STYLE.fg.brightCyan) : ' '}${marker}${tag} ${pathPart}  ${paint(stateText, STYLE.fg.gray)}`;
        listLines.push(text);
        if (usable) {
          const onClick = () => {
            this.selectInstallation(inst);
            this.setToast('ok', `Directorio seleccionado: ${inst.rootPath}`);
          };
          canvas.addHit({ id: itemId, x1: 3, y1: lineRow, x2: canvas.width - 2, y2: lineRow, onClick });
          this.registerFocus({ id: itemId, kind: 'item', activate: onClick });
        }
      }
    }

    row = canvas.drawCard(row, 'Instalaciones de Antigravity detectadas (clic para elegir)', listLines, {
      borderColor: this.selectedInstallation ? STYLE.fg.cyan : STYLE.fg.yellow,
    });

    // Action buttons row
    if (row <= bottom) {
      const buttons: ButtonSpec[] = [
        {
          id: 'btn:rescan',
          label: 'Volver a escanear',
          focused: this.focusedId === 'btn:rescan',
          onClick: () => this.refreshInstallations(),
        },
        {
          id: 'btn:toggle-manual',
          label: this.showManualInput ? 'Ocultar ruta manual' : 'Ingresar ruta manual',
          focused: this.focusedId === 'btn:toggle-manual',
          onClick: () => {
            this.showManualInput = !this.showManualInput;
            if (this.showManualInput) this.focusedId = 'input:manualPath';
          },
        },
        {
          id: 'btn:go-install',
          label: 'Siguiente: Instalar / Actualizar ->',
          variant: 'primary',
          disabled: !this.selectedInstallation,
          focused: this.focusedId === 'btn:go-install',
          onClick: () => this.switchTab('install'),
        },
        {
          id: 'btn:go-uninstall',
          label: 'Ir a Desinstalar / Restaurar',
          disabled: !this.selectedInstallation,
          focused: this.focusedId === 'btn:go-uninstall',
          onClick: () => this.switchTab('uninstall'),
        },
      ];
      for (const b of buttons) {
        if (!b.disabled) this.registerFocus({ id: b.id, kind: 'button', activate: b.onClick });
      }
      canvas.drawButtonRow(row, 2, buttons, ' ');
      row += 2;
    }

    // Manual input & directory structure guide card (always shown if no app detected or user toggled it)
    if (row + 4 <= bottom) {
      const guide = getDirectoryGuide(this.platform);
      const guideLines: string[] = [];
      const cardStart = row + 1;

      if (this.showManualInput || !this.selectedInstallation) {
        const inputRow = cardStart;
        const inputId = 'input:manualPath';
        const inputFocused = this.focusedId === inputId;
        const inputBox = canvas.formatTextInput(
          inputRow,
          3,
          Math.min(innerWidth, 88),
          this.inputs.manualPath || '',
          `Escribe o pega la ruta, ej. ${guide.defaultPaths[0]}`,
          {
            id: inputId,
            focused: inputFocused,
            onClick: () => {
              this.focusedId = inputId;
            },
          },
        );
        this.registerFocus({
          id: inputId,
          kind: 'input',
          inputKey: 'manualPath',
          activate: () => this.submitManualPath(),
        });
        guideLines.push(inputBox);

        const verifyRow = cardStart + 1;
        const verifyId = 'btn:verify-manual';
        const verifyLabel = '[ Validar y seleccionar directorio (Enter) ]';
        const verifyFocused = this.focusedId === verifyId;
        const verifyStyled = verifyFocused
          ? paint(`> Validar y seleccionar directorio (Enter) <`, STYLE.bold, STYLE.fg.black, STYLE.bg.cyan)
          : paint(verifyLabel, STYLE.bold, STYLE.fg.brightCyan);
        canvas.addHit({
          id: verifyId,
          x1: 3,
          y1: verifyRow,
          x2: 3 + displayWidth(verifyLabel),
          y2: verifyRow,
          onClick: () => this.submitManualPath(),
        });
        this.registerFocus({ id: verifyId, kind: 'button', activate: () => this.submitManualPath() });
        guideLines.push(verifyStyled);

        if (this.manualValidationError) {
          for (const wrapped of wrapText(`[X] ${this.manualValidationError}`, innerWidth - 2)) {
            guideLines.push(paint(wrapped, STYLE.fg.brightRed));
          }
          if (this.manualValidationHint) {
            for (const wrapped of wrapText(`Sugerencia: ${this.manualValidationHint}`, innerWidth - 2)) {
              guideLines.push(paint(wrapped, STYLE.fg.brightYellow));
            }
          }
        }
        guideLines.push('');
      }

      for (const wrapped of wrapText(`Rutas habituales: ${guide.defaultPaths.join('  o  ')}`, innerWidth - 2)) {
        guideLines.push(paint(wrapped, STYLE.fg.brightWhite));
      }
      guideLines.push(paint('Archivos esperados en una carpeta válida:', STYLE.bold, STYLE.fg.brightCyan));
      for (const item of guide.expectedFiles) {
        for (const wrapped of wrapText(`- ${item}`, innerWidth - 2)) {
          guideLines.push(wrapped);
        }
      }
      for (const note of guide.notes) {
        for (const wrapped of wrapText(`[i] ${note}`, innerWidth - 2)) {
          guideLines.push(paint(wrapped, STYLE.fg.gray));
        }
      }

      const maxBody = Math.max(3, bottom - row - 2);
      canvas.drawCard(row, `Ruta manual y ${guide.title}`, guideLines.slice(0, maxBody), {
        borderColor: this.manualValidationError ? STYLE.fg.red : STYLE.fg.gray,
      });
    }
  }

  private renderInstallTab(canvas: ScreenCanvas, top: number, bottom: number, innerWidth: number): void {
    let row = top;

    // Wizard step indicator
    const stepLabels: { step: InstallStep; label: string }[] = [
      { step: 'options', label: '1. Objetivo y opciones' },
      { step: 'preflight', label: '2. Verificación previa' },
      { step: 'running', label: '3. Instalando' },
      { step: 'done', label: '4. Listo' },
    ];
    const stepBar =
      ' ' +
      stepLabels
        .map((s) =>
          s.step === this.installStep
            ? paint(` ${s.label} `, STYLE.bold, STYLE.fg.black, STYLE.bg.green)
            : paint(` ${s.label} `, STYLE.fg.gray),
        )
        .join(paint(' -> ', STYLE.fg.gray));
    canvas.setRow(row, stepBar);
    row += 2;

    if (!this.selectedInstallation) {
      row = canvas.drawCard(row, 'No hay un directorio de Antigravity seleccionado', [
        paint('Primero elige o ingresa una instalación independiente válida en [1 Detectar].', STYLE.fg.brightYellow),
      ]);
      const backBtn: ButtonSpec = {
        id: 'btn:back-to-detect',
        label: '<- Volver a seleccionar directorio',
        variant: 'primary',
        focused: this.focusedId === 'btn:back-to-detect',
        onClick: () => this.switchTab('detect'),
      };
      this.registerFocus({ id: backBtn.id, kind: 'button', activate: backBtn.onClick });
      canvas.drawButtonRow(row, 2, [backBtn], ' ');
      return;
    }

    const inst = this.selectedInstallation;

    if (inst.kind === 'macos-clone') {
      row = canvas.drawCard(
        row,
        'La ruta seleccionada es una copia clonada de macOS',
        [
          `Ruta objetivo: ${truncatePlain(inst.rootPath, innerWidth - 16)}`,
          ...wrapText('[i] Para reconstruir o actualizar el clon, vuelve a [1 Detectar], elige la app oficial /Applications/Antigravity.app y ejecuta la instalación clonada.', innerWidth - 2).map((w) => paint(w, STYLE.fg.brightCyan)),
          paint('[i] Para eliminar esta copia clonada, ve a [3 Desinstalar].', STYLE.fg.gray),
        ],
        { borderColor: STYLE.fg.cyan },
      );
      const btns: ButtonSpec[] = [
        {
          id: 'btn:clone-back-detect',
          label: '<- Volver a elegir la app oficial',
          variant: 'primary',
          focused: this.focusedId === 'btn:clone-back-detect',
          onClick: () => this.switchTab('detect'),
        },
        {
          id: 'btn:clone-go-uninstall',
          label: 'Ir a desinstalar este clon',
          focused: this.focusedId === 'btn:clone-go-uninstall',
          onClick: () => this.switchTab('uninstall'),
        },
      ];
      for (const b of btns) this.registerFocus({ id: b.id, kind: 'button', activate: b.onClick });
      canvas.drawButtonRow(row, 2, btns, ' ');
      return;
    }

    if (this.installStep === 'options') {
      const infoLines: string[] = [
        `Ruta: ${truncatePlain(inst.resourcesPath || inst.rootPath, innerWidth - 8)}`,
        `Versión: v${inst.version || 'desconocida'}   Estado: ${formatPatchStateLabel(inst.patchState)}`,
      ];
      if (this.platform === 'win32') {
        infoLines.push(`Endpoint del servidor de lenguaje (Windows): ${formatBinaryModeLabel(inst.binaryMode)}`);
      }
      if (this.processCheck) {
        const activeCount =
          this.processCheck.running.length +
          this.processCheck.otherInstallations.length +
          this.processCheck.unverifiable.length;
        if (activeCount > 0) {
          for (const w of wrapText(
            `[!] Se detectaron ${activeCount} procesos de Antigravity/servidor de lenguaje activos. Cierra Antigravity antes de instalar.`,
            innerWidth - 2,
          )) {
            infoLines.push(paint(w, STYLE.bold, STYLE.fg.brightYellow));
          }
        } else if (this.processCheck.error) {
          infoLines.push(paint(`[!] ${this.processCheck.error}`, STYLE.fg.brightYellow));
        } else {
          infoLines.push(paint('[OK] No se detectaron procesos activos de Antigravity (mantenlo cerrado al instalar).', STYLE.fg.brightGreen));
        }
      } else {
        infoLines.push(paint('[i] Cierra Antigravity por completo antes de instalar (esta herramienta no cierra procesos).', STYLE.fg.gray));
      }
      row = canvas.drawCard(row, 'Paso 1: confirmación de objetivo y entorno', infoLines, { borderColor: STYLE.fg.cyan });

      // Platform-specific options card
      const optStart = row + 1;
      const optLines: string[] = [];
      if (this.platform === 'win32') {
        const cbId = 'toggle:patch-ls';
        const canPatchBinary = inst.binaryMode === 'dynamic' || inst.binaryMode === 'fixed';
        const toggleFn = () => {
          this.patchLanguageServer = !this.patchLanguageServer;
        };
        optLines.push(
          canvas.formatCheckbox(
            optStart,
            3,
            this.patchLanguageServer,
            'Parchear también language_server.exe (corrige modelos faltantes en el selector nativo de Windows)',
            {
              id: cbId,
              focused: this.focusedId === cbId,
              disabled: !canPatchBinary,
              onClick: toggleFn,
            },
          ),
        );
        if (canPatchBinary) {
          this.registerFocus({ id: cbId, kind: 'toggle', activate: toggleFn });
        }
        optLines.push(
          paint(
            '  Nota: esta opción fija el proxy local en el puerto 50999 y cuenta con respaldo SHA-256 y reversión.',
            STYLE.fg.gray,
          ),
        );
      } else if (this.platform === 'darwin') {
        const rCloneId = 'radio:mac-clone';
        const rInPlaceId = 'radio:mac-inplace';
        const pickClone = () => {
          this.macInstallMode = 'clone';
        };
        const pickInPlace = () => {
          this.macInstallMode = 'in-place';
        };
        optLines.push(
          canvas.formatRadio(
            optStart,
            3,
            this.macInstallMode === 'clone',
            'Recomendado: clonar en un .app independiente y firmar localmente (ad-hoc, sin tocar la app oficial)',
            { id: rCloneId, focused: this.focusedId === rCloneId, onClick: pickClone },
          ),
        );
        this.registerFocus({ id: rCloneId, kind: 'toggle', activate: pickClone });

        if (this.macInstallMode === 'clone') {
          const cloneInputId = 'input:macCloneTarget';
          optLines.push(
            '  Ruta del clon: ' +
              canvas.formatTextInput(
                optStart + 1,
                18,
                Math.min(innerWidth - 17, 70),
                this.inputs.macCloneTarget || '',
                '~/Applications/Antigravity (add-model).app',
                {
                  id: cloneInputId,
                  focused: this.focusedId === cloneInputId,
                  onClick: () => {
                    this.focusedId = cloneInputId;
                  },
                },
              ),
          );
          this.registerFocus({
            id: cloneInputId,
            kind: 'input',
            inputKey: 'macCloneTarget',
            activate: () => void this.triggerPreflight(),
          });
        }

        const inPlaceRow = optStart + optLines.length;
        optLines.push(
          canvas.formatRadio(
            inPlaceRow,
            3,
            this.macInstallMode === 'in-place',
            'Avanzado: parchear directamente el .app oficial (invalida su firma y macOS puede advertirlo)',
            { id: rInPlaceId, focused: this.focusedId === rInPlaceId, onClick: pickInPlace },
          ),
        );
        this.registerFocus({ id: rInPlaceId, kind: 'toggle', activate: pickInPlace });
      } else {
        optLines.push('Instalación transaccional estándar en Linux: solo modifica 3 ganchos verificados (app.whenReady / languageServer / preload).');
        optLines.push(paint('Guarda respaldo SHA-256 original, revierte ante errores y puedes restaurar desde [3 Desinstalar].', STYLE.fg.gray));
      }

      if (this.installError) {
        optLines.push('');
        for (const w of wrapText(`[X] Error de la última verificación previa: ${this.installError}`, innerWidth - 2)) {
          optLines.push(paint(w, STYLE.fg.brightRed));
        }
      }

      row = canvas.drawCard(row, 'Opciones de instalación', optLines);

      if (row <= bottom) {
        const buttons: ButtonSpec[] = [
          {
            id: 'btn:check-procs',
            label: 'Volver a comprobar procesos',
            focused: this.focusedId === 'btn:check-procs',
            onClick: () => void this.triggerProcessCheck(),
          },
          {
            id: 'btn:run-preflight',
            label: 'Ejecutar verificación previa ->',
            variant: 'primary',
            focused: this.focusedId === 'btn:run-preflight',
            disabled: this.busy,
            onClick: () => void this.triggerPreflight(),
          },
        ];
        for (const b of buttons) {
          if (!b.disabled) this.registerFocus({ id: b.id, kind: 'button', activate: b.onClick });
        }
        canvas.drawButtonRow(row, 2, buttons, ' ');
      }
      return;
    }

    if (this.installStep === 'preflight' && this.preflightSummary) {
      const pre = this.preflightSummary;
      const lines: string[] = [
        paint('[OK] Verificación previa aprobada (no se ha modificado ningún archivo de Antigravity)', STYLE.bold, STYLE.fg.brightGreen),
        '',
        `- Versión objetivo: Antigravity v${pre.version} (${pre.isReapply ? 'actualización sobre parche existente desde respaldo original' : 'instalación limpia'})`,
        `- Carpeta objetivo: ${truncatePlain(pre.resources, innerWidth - 20)}`,
        `- Paquete de parche: SHA-256 verificado (${pre.payloadFileCount} archivos y runtime YAML)`,
        ...pre.hooksVerified.map((h) => `- Gancho verificado: ${h}`),
      ];
      if (this.platform === 'win32') {
        lines.push(
          `- Windows language_server.exe: ${pre.willPatchBinary ? 'se parcheará al puerto local 50999 (fixed)' : formatBinaryModeLabel(pre.binaryMode)}`,
        );
      }
      if (this.platform === 'darwin') {
        lines.push(
          this.macInstallMode === 'clone'
            ? `- Modo macOS: clonar en ${this.inputs.macCloneTarget} y firmar localmente (ad-hoc)`
            : '- Modo macOS: parche directo ([!] invalidará la firma oficial)',
        );
      }
      row = canvas.drawCard(row, 'Paso 2: resultado de verificación previa', lines, { borderColor: STYLE.fg.green });
      if (row <= bottom) {
        const buttons: ButtonSpec[] = [
          {
            id: 'btn:back-options',
            label: '<- Volver a opciones',
            focused: this.focusedId === 'btn:back-options',
            onClick: () => {
              this.installStep = 'options';
            },
          },
          {
            id: 'btn:confirm-install',
            label: 'Confirmar e instalar',
            variant: 'success',
            focused: this.focusedId === 'btn:confirm-install',
            disabled: this.busy,
            onClick: () => void this.triggerInstall(),
          },
        ];
        for (const b of buttons) {
          if (!b.disabled) this.registerFocus({ id: b.id, kind: 'button', activate: b.onClick });
        }
        canvas.drawButtonRow(row, 2, buttons, ' ');
      }
      return;
    }

    if (this.installStep === 'running') {
      const lines = this.installLogs.map((l) => `  ${truncatePlain(l, innerWidth - 4)}`);
      canvas.drawCard(row, 'Paso 3: instalando, espera un momento...', lines, { borderColor: STYLE.fg.yellow });
      return;
    }

    // Done step
    const doneLines: string[] = [];
    if (this.installResult) {
      const r = this.installResult;
      doneLines.push(paint(`[OK] Instalación completada. Antigravity v${r.version} ya incluye la extensión de proveedores.`, STYLE.bold, STYLE.fg.brightGreen));
      doneLines.push('');
      if (r.mode === 'macos-clone') {
        doneLines.push(`- Ruta de la app clonada: ${r.targetApp}`);
        doneLines.push(`- Bundle ID: ${r.bundleId}`);
        doneLines.push(`- App oficial sin modificar: ${r.sourceApp}`);
        doneLines.push(...wrapText('- Abre la nueva copia clonada (firma ad-hoc local) y ve a Configuración -> Modelos para agregar tus proveedores.', innerWidth - 2));
      } else {
        doneLines.push(`- Carpeta parcheada: ${r.resources}`);
        if (r.backup) doneLines.push(`- Respaldo original: ${r.backup}`);
        if (r.binaryMode === 'fixed') {
          doneLines.push('- Windows language_server.exe apunta ahora al proxy local 50999.');
        }
        doneLines.push(...wrapText('- Siguiente paso: vuelve a abrir Antigravity y ve a Configuración -> Modelos para agregar o importar tus proveedores.', innerWidth - 2));
      }
    } else {
      doneLines.push(paint('[X] Ocurrió un error durante la instalación (los archivos originales quedaron protegidos):', STYLE.bold, STYLE.fg.brightRed));
      doneLines.push('');
      for (const w of wrapText(this.installError || 'Error desconocido', innerWidth - 4)) {
        doneLines.push(paint(w, STYLE.fg.brightRed));
      }
    }
    row = canvas.drawCard(row, 'Paso 4: resultado de instalación', doneLines, {
      borderColor: this.installResult ? STYLE.fg.green : STYLE.fg.red,
    });
    if (row <= bottom) {
      const buttons: ButtonSpec[] = [
        {
          id: 'btn:done-data',
          label: 'Ir a importar/exportar datos',
          variant: 'primary',
          focused: this.focusedId === 'btn:done-data',
          onClick: () => this.switchTab('data'),
        },
        {
          id: 'btn:done-doctor',
          label: 'Ejecutar diagnóstico',
          focused: this.focusedId === 'btn:done-doctor',
          onClick: () => this.switchTab('doctor'),
        },
        {
          id: 'btn:done-reset',
          label: 'Volver a opciones',
          focused: this.focusedId === 'btn:done-reset',
          onClick: () => {
            this.installStep = 'options';
          },
        },
      ];
      for (const b of buttons) this.registerFocus({ id: b.id, kind: 'button', activate: b.onClick });
      canvas.drawButtonRow(row, 2, buttons, ' ');
    }
  }

  private renderUninstallTab(canvas: ScreenCanvas, top: number, bottom: number, innerWidth: number): void {
    let row = top;
    if (!this.selectedInstallation) {
      row = canvas.drawCard(row, 'No hay un directorio de Antigravity seleccionado', [
        paint('Primero elige una instalación de Antigravity en [1 Detectar].', STYLE.fg.brightYellow),
      ]);
      const btn: ButtonSpec = {
        id: 'btn:uninstall-back',
        label: '<- Volver a Detectar',
        variant: 'primary',
        focused: this.focusedId === 'btn:uninstall-back',
        onClick: () => this.switchTab('detect'),
      };
      this.registerFocus({ id: btn.id, kind: 'button', activate: btn.onClick });
      canvas.drawButtonRow(row, 2, [btn], ' ');
      return;
    }

    const inst = this.selectedInstallation;
    const infoLines: string[] = [
      `Directorio: ${truncatePlain(inst.rootPath, innerWidth - 14)}`,
      `Versión: v${inst.version || 'desconocida'}   Estado: ${formatPatchStateLabel(inst.patchState)}`,
      ...(inst.backupPath ? [`Respaldo: ${truncatePlain(inst.backupPath, innerWidth - 12)}`] : []),
      '',
      ...wrapText('[i] Desinstalar y restaurar solo recupera los archivos de Antigravity; no elimina tus configuraciones ni credenciales en ~/.gemini/antigravity.', innerWidth - 2).map((w) => paint(w, STYLE.fg.brightCyan)),
    ];

    if (inst.patchState === 'unpatched') {
      infoLines.push(paint('[OK] Este directorio ya es la versión oficial original; no requiere desinstalación.', STYLE.fg.brightGreen));
    } else if (inst.patchState === 'updated-upstream') {
      infoLines.push(
        ...wrapText(
          '[!] Se detectó una actualización oficial de Antigravity: no restaures un respaldo anterior sobre la versión nueva. Para seguir usando el complemento, ve a [2 Instalar] y reinstala.',
          innerWidth - 2,
        ).map((w) => paint(w, STYLE.fg.brightYellow)),
      );
    } else if (inst.patchState === 'modified-unknown') {
      infoLines.push(
        ...wrapText(
          '[!] No es seguro restaurar: los archivos cambiaron después del parche o falta el respaldo SHA-256 original. Ejecuta el instalador oficial para obtener una versión limpia.',
          innerWidth - 2,
        ).map((w) => paint(w, STYLE.fg.brightRed)),
      );
    }

    row = canvas.drawCard(row, 'Desinstalar parche / Restaurar versión oficial', infoLines, {
      borderColor: inst.patchState === 'patched' || inst.kind === 'macos-clone' ? STYLE.fg.yellow : STYLE.fg.gray,
    });

    if (row <= bottom) {
      const buttons: ButtonSpec[] = [];
      if (inst.kind === 'macos-clone') {
        if (!this.uninstallConfirmPending) {
          buttons.push({
            id: 'btn:arm-uninstall',
            label: 'Eliminar esta copia clonada de macOS',
            variant: 'danger',
            focused: this.focusedId === 'btn:arm-uninstall',
            onClick: () => {
              this.uninstallConfirmPending = true;
              this.focusedId = 'btn:confirm-uninstall';
            },
          });
        } else {
          buttons.push({
            id: 'btn:confirm-uninstall',
            label: 'Confirmar eliminación del clon (la app oficial no se toca)',
            variant: 'danger',
            focused: this.focusedId === 'btn:confirm-uninstall',
            disabled: this.busy,
            onClick: () => void this.triggerUninstall('macos-clone-remove'),
          });
          buttons.push({
            id: 'btn:cancel-uninstall',
            label: 'Cancelar',
            focused: this.focusedId === 'btn:cancel-uninstall',
            onClick: () => {
              this.uninstallConfirmPending = false;
            },
          });
        }
      } else if (inst.patchState === 'patched') {
        if (!this.uninstallConfirmPending) {
          buttons.push({
            id: 'btn:arm-uninstall',
            label: 'Desinstalar parche y restaurar original',
            variant: 'danger',
            focused: this.focusedId === 'btn:arm-uninstall',
            onClick: () => {
              this.uninstallConfirmPending = true;
              this.focusedId = 'btn:confirm-uninstall';
            },
          });
        } else {
          buttons.push({
            id: 'btn:confirm-uninstall',
            label: 'Confirmar restauración (cierra Antigravity antes)',
            variant: 'danger',
            focused: this.focusedId === 'btn:confirm-uninstall',
            disabled: this.busy,
            onClick: () => void this.triggerUninstall('restore'),
          });
          buttons.push({
            id: 'btn:cancel-uninstall',
            label: 'Cancelar',
            focused: this.focusedId === 'btn:cancel-uninstall',
            onClick: () => {
              this.uninstallConfirmPending = false;
            },
          });
        }
      } else if (inst.patchState === 'updated-upstream') {
        buttons.push({
          id: 'btn:reinstall-after-update',
          label: 'Ir a reinstalar parche ->',
          variant: 'primary',
          focused: this.focusedId === 'btn:reinstall-after-update',
          onClick: () => this.switchTab('install'),
        });
        buttons.push({
          id: 'btn:cleanup-obsolete',
          label: 'Solo limpiar respaldos obsoletos',
          focused: this.focusedId === 'btn:cleanup-obsolete',
          disabled: this.busy,
          onClick: () => void this.triggerUninstall('cleanup-obsolete'),
        });
      }
      for (const b of buttons) {
        if (!b.disabled) this.registerFocus({ id: b.id, kind: 'button', activate: b.onClick });
      }
      if (buttons.length > 0) {
        canvas.drawButtonRow(row, 2, buttons, ' ');
        row += 2;
      }
    }

    if ((this.uninstallLogs.length > 0 || this.uninstallResult || this.uninstallError) && row + 3 <= bottom) {
      const resultLines: string[] = [];
      for (const line of this.uninstallLogs) resultLines.push(truncatePlain(line, innerWidth - 2));
      if (this.uninstallResult) {
        resultLines.push(paint(`[OK] Operación completada: ${this.uninstallResult.target}`, STYLE.bold, STYLE.fg.brightGreen));
      }
      if (this.uninstallError) {
        for (const w of wrapText(`[X] ${this.uninstallError}`, innerWidth - 2)) {
          resultLines.push(paint(w, STYLE.fg.brightRed));
        }
      }
      canvas.drawCard(row, 'Registro de desinstalación', resultLines.slice(0, Math.max(2, bottom - row - 2)), {
        borderColor: this.uninstallError ? STYLE.fg.red : STYLE.fg.green,
      });
    }
  }

  private renderDataTab(canvas: ScreenCanvas, top: number, bottom: number, innerWidth: number): void {
    let row = top;
    const ov = this.dataOverview;

    // Data directory summary header card
    const modeLabel =
      ov.mode === 'providers'
        ? paint('Modo YAML (providers.yaml)', STYLE.fg.brightGreen)
        : ov.mode === 'legacy'
          ? paint(`Modo JSON anterior (custom_models.json | ${ov.legacyModelCount} modelos)`, STYLE.fg.brightYellow)
          : paint('Sin inicializar (directorio vacío)', STYLE.fg.gray);

    const headerLines: string[] = [];
    if (this.editingDataDir) {
      const inputId = 'input:dataDirInput';
      headerLines.push(
        'Datos: ' +
          canvas.formatTextInput(
            row + 1,
            10,
            Math.min(innerWidth - 9, 76),
            this.inputs.dataDirInput || '',
            '~/.gemini/antigravity',
            {
              id: inputId,
              focused: this.focusedId === inputId,
              onClick: () => {
                this.focusedId = inputId;
              },
            },
          ),
      );
      this.registerFocus({
        id: inputId,
        kind: 'input',
        inputKey: 'dataDirInput',
        activate: () => this.applyDataDirectoryChange(),
      });
    } else {
      const dirBudget = Math.max(12, innerWidth - 22 - displayWidth(modeLabel));
      headerLines.push(`Datos: ${truncatePlain(ov.directory, dirBudget)}   Modo: ${modeLabel}`);
    }
    headerLines.push(
      `YAML: ${ov.providerCount} prov. / ${ov.modelCount} mod. / ${ov.routingRuleCount} reglas   ` +
        `Identidades: ${ov.hasIdentities ? 'sí' : 'no'}   Credenciales: ${ov.credentialRecordCount}   Respaldos: ${ov.backups.length}`,
    );
    if (ov.error) {
      headerLines.push(paint(`[X] ${truncatePlain(ov.error, innerWidth - 6)}`, STYLE.fg.brightRed));
    }
    row = canvas.drawCard(row, 'Resumen del directorio de datos (las credenciales nunca se exportan)', headerLines, {
      borderColor: STYLE.fg.cyan,
    });

    // Sub-navigation buttons
    const subButtons: ButtonSpec[] = [
      {
        id: 'btn:data-overview',
        label: 'Resumen',
        variant: this.dataSubView === 'overview' ? 'primary' : 'secondary',
        focused: this.focusedId === 'btn:data-overview',
        onClick: () => {
          this.dataSubView = 'overview';
          this.dataActionResult = null;
        },
      },
      {
        id: 'btn:data-export-yaml',
        label: 'Exportar YAML',
        variant: this.dataSubView === 'export-yaml' ? 'primary' : 'secondary',
        focused: this.focusedId === 'btn:data-export-yaml',
        onClick: () => {
          this.dataSubView = 'export-yaml';
          this.inputs.exportYamlPath = defaultExportPath('yaml', this.cwd);
          this.dataActionResult = null;
        },
      },
      {
        id: 'btn:data-import-yaml',
        label: 'Importar YAML',
        variant: this.dataSubView === 'import-yaml' ? 'primary' : 'secondary',
        focused: this.focusedId === 'btn:data-import-yaml',
        onClick: () => {
          this.dataSubView = 'import-yaml';
          this.dataActionResult = null;
        },
      },
      {
        id: 'btn:data-export-bundle',
        label: 'Exportar paq.',
        variant: this.dataSubView === 'export-bundle' ? 'primary' : 'secondary',
        focused: this.focusedId === 'btn:data-export-bundle',
        onClick: () => {
          this.dataSubView = 'export-bundle';
          this.inputs.exportBundlePath = defaultExportPath('bundle', this.cwd);
          this.dataActionResult = null;
        },
      },
      {
        id: 'btn:data-import-bundle',
        label: 'Importar paq.',
        variant: this.dataSubView === 'import-bundle' ? 'primary' : 'secondary',
        focused: this.focusedId === 'btn:data-import-bundle',
        onClick: () => {
          this.dataSubView = 'import-bundle';
          this.dataActionResult = null;
        },
      },
      {
        id: 'btn:data-backup',
        label: 'Respaldo',
        variant: this.dataSubView === 'backup' ? 'primary' : 'secondary',
        focused: this.focusedId === 'btn:data-backup',
        onClick: () => {
          this.dataSubView = 'backup';
          this.dataActionResult = null;
          this.refreshDataOverview();
        },
      },
      {
        id: 'btn:data-change-dir',
        label: this.editingDataDir ? 'Confirmar' : 'Cambiar dir.',
        focused: this.focusedId === 'btn:data-change-dir',
        onClick: () => {
          if (this.editingDataDir) this.applyDataDirectoryChange();
          else {
            this.editingDataDir = true;
            this.focusedId = 'input:dataDirInput';
          }
        },
      },
    ];
    for (const b of subButtons) this.registerFocus({ id: b.id, kind: 'button', activate: b.onClick });
    canvas.drawButtonRow(row, 2, subButtons, ' ');
    row += 2;

    if (row + 3 > bottom) return;

    if (this.dataSubView === 'overview') {
      const lines: string[] = [];
      if (ov.providers.length === 0) {
        lines.push('Aún no hay proveedores YAML configurados en este directorio.');
        lines.push(paint('Haz clic arriba en [ Importar YAML ] o [ Importar paq. ] para cargar una configuración existente.', STYLE.fg.gray));
      } else {
        lines.push(paint('Proveedores configurados:', STYLE.bold, STYLE.fg.brightCyan));
        for (const p of ov.providers.slice(0, Math.max(3, bottom - row - 5))) {
          const status = p.enabled ? paint('Activo', STYLE.fg.brightGreen) : paint('Inactivo', STYLE.fg.gray);
          const cred = p.hasSavedCredentialRecord ? paint('[Con clave]', STYLE.fg.brightCyan) : paint('[Sin clave local]', STYLE.fg.gray);
          lines.push(
            `- ${p.displayName} (${p.providerId}) | ${p.api} | ${p.modelCount} mod. | ${status} ${cred}`,
          );
        }
      }
      lines.push('');
      lines.push(paint('Funciones de datos:', STYLE.bold, STYLE.fg.white));
      lines.push(...wrapText('- Exportar/Importar YAML: comparte proveedores y modelos entre equipos (combina por UUID o reemplaza tras vista previa, sin claves).', innerWidth - 2));
      lines.push(...wrapText('- Paquete portable (.json): incluye providers.yaml + identidades nativas + reglas de enrutamiento (con SHA-256, sin claves).', innerWidth - 2));
      lines.push(...wrapText('- Respaldo local/Restaurar: respalda el directorio completo (opcionalmente incluye credenciales cifradas solo para este equipo/cuenta).', innerWidth - 2));
      canvas.drawCard(row, 'Resumen de datos', lines.slice(0, Math.max(3, bottom - row - 2)));
      return;
    }

    if (this.dataSubView === 'export-yaml') {
      const start = row + 1;
      const lines: string[] = [];
      const allId = 'radio:exp-all';
      const pickAll = () => {
        this.exportProviderRecordId = null;
      };
      lines.push(
        canvas.formatRadio(start, 3, this.exportProviderRecordId === null, 'Exportar todos los proveedores y reglas de enrutamiento', {
          id: allId,
          focused: this.focusedId === allId,
          onClick: pickAll,
        }),
      );
      this.registerFocus({ id: allId, kind: 'toggle', activate: pickAll });

      for (let i = 0; i < Math.min(ov.providers.length, 4); i++) {
        const p = ov.providers[i];
        const pid = `radio:exp-p-${i}`;
        const pick = () => {
          this.exportProviderRecordId = p.recordId;
        };
        lines.push(
          canvas.formatRadio(
            start + lines.length,
            3,
            this.exportProviderRecordId === p.recordId,
            `Solo exportar: ${p.displayName} (${p.providerId} | ${p.modelCount} mod.)`,
            { id: pid, focused: this.focusedId === pid, onClick: pick },
          ),
        );
        this.registerFocus({ id: pid, kind: 'toggle', activate: pick });
      }

      const inputRow = start + lines.length;
      const inId = 'input:exportYamlPath';
      lines.push(
        'Salida: ' +
          canvas.formatTextInput(
            inputRow,
            11,
            Math.min(innerWidth - 10, 74),
            this.inputs.exportYamlPath || '',
            'Ruta del archivo .yaml de salida',
            {
              id: inId,
              focused: this.focusedId === inId,
              onClick: () => {
                this.focusedId = inId;
              },
            },
          ),
      );
      this.registerFocus({
        id: inId,
        kind: 'input',
        inputKey: 'exportYamlPath',
        activate: () => this.runExportYaml(),
      });

      this.appendDataResultLines(lines, innerWidth);
      row = canvas.drawCard(row, 'Exportar configuración YAML (sin claves de API ni encabezados privados)', lines.slice(0, Math.max(3, bottom - row - 4)));
      if (row <= bottom) {
        const btn: ButtonSpec = {
          id: 'btn:do-export-yaml',
          label: 'Ejecutar exportación YAML',
          variant: 'success',
          disabled: !ov.hasProvidersYaml,
          focused: this.focusedId === 'btn:do-export-yaml',
          onClick: () => this.runExportYaml(),
        };
        if (!btn.disabled) this.registerFocus({ id: btn.id, kind: 'button', activate: btn.onClick });
        canvas.drawButtonRow(row, 2, [btn], ' ');
      }
      return;
    }

    if (this.dataSubView === 'import-yaml') {
      const start = row + 1;
      const lines: string[] = [];
      const inId = 'input:importYamlPath';
      lines.push(
        'Origen: ' +
          canvas.formatTextInput(
            start,
            11,
            Math.min(innerWidth - 10, 76),
            this.inputs.importYamlPath || '',
            'Escribe o arrastra la ruta de providers.yaml',
            {
              id: inId,
              focused: this.focusedId === inId,
              onClick: () => {
                this.focusedId = inId;
              },
            },
          ),
      );
      this.registerFocus({
        id: inId,
        kind: 'input',
        inputKey: 'importYamlPath',
        activate: () => this.runPreviewYamlImport(),
      });

      const rMergeId = 'radio:imp-merge';
      const rReplaceId = 'radio:imp-replace';
      const setMerge = () => {
        this.yamlImportMode = 'merge';
        this.yamlImportPreview = null;
        this.yamlImportPreviewHandle = null;
      };
      const setReplace = () => {
        this.yamlImportMode = 'replace';
        this.yamlImportPreview = null;
        this.yamlImportPreviewHandle = null;
      };
      lines.push(
        canvas.formatRadio(
          start + 1,
          3,
          this.yamlImportMode === 'merge',
          'Combinar (Merge): conserva los proveedores no incluidos y une modelos/reglas por UUID',
          { id: rMergeId, focused: this.focusedId === rMergeId, onClick: setMerge },
        ),
      );
      this.registerFocus({ id: rMergeId, kind: 'toggle', activate: setMerge });
      lines.push(
        canvas.formatRadio(
          start + 2,
          3,
          this.yamlImportMode === 'replace',
          'Reemplazar (Replace): sustituye toda la configuración (conserva claves con UUID coincidente)',
          { id: rReplaceId, focused: this.focusedId === rReplaceId, onClick: setReplace },
        ),
      );
      this.registerFocus({ id: rReplaceId, kind: 'toggle', activate: setReplace });

      if (this.yamlImportPreview) {
        const pv = this.yamlImportPreview;
        lines.push('');
        lines.push(
          paint(
            `Vista previa lista (${pv.mode}): ${pv.providerCount} prov., ${pv.modelCount} mod., ${pv.routingRuleCount} reglas`,
            STYLE.bold,
            STYLE.fg.brightGreen,
          ),
        );
        if (pv.addedProviders.length) {
          lines.push(`- Nuevos proveedores: ${truncatePlain(pv.addedProviders.join(', '), innerWidth - 22)}`);
        }
        if (pv.updatedProviders.length) {
          lines.push(`- Proveedores actualizados: ${truncatePlain(pv.updatedProviders.join(', '), innerWidth - 28)}`);
        }
        if (pv.deletedItems.length) {
          lines.push(
            paint(
              `- Se eliminarán ${pv.deletedItems.length}: ${truncatePlain(pv.deletedItems.map((d) => d.name).join(', '), innerWidth - 20)}`,
              STYLE.fg.brightYellow,
            ),
          );
        }
        for (const w of pv.warnings.slice(0, 2)) {
          lines.push(paint(`! ${truncatePlain(w, innerWidth - 4)}`, STYLE.fg.brightYellow));
        }
      }
      this.appendDataResultLines(lines, innerWidth);
      row = canvas.drawCard(row, 'Importar configuración YAML (respaldo automático y escritura atómica)', lines.slice(0, Math.max(4, bottom - row - 4)));
      if (row <= bottom) {
        const buttons: ButtonSpec[] = [
          {
            id: 'btn:preview-yaml-import',
            label: 'Generar vista previa',
            variant: 'primary',
            focused: this.focusedId === 'btn:preview-yaml-import',
            onClick: () => this.runPreviewYamlImport(),
          },
          {
            id: 'btn:confirm-yaml-import',
            label: 'Confirmar escritura',
            variant: 'success',
            disabled: !this.yamlImportPreviewHandle,
            focused: this.focusedId === 'btn:confirm-yaml-import',
            onClick: () => this.runConfirmYamlImport(),
          },
        ];
        for (const b of buttons) {
          if (!b.disabled) this.registerFocus({ id: b.id, kind: 'button', activate: b.onClick });
        }
        canvas.drawButtonRow(row, 2, buttons, ' ');
      }
      return;
    }

    if (this.dataSubView === 'export-bundle') {
      const start = row + 1;
      const lines: string[] = [];
      const inId = 'input:exportBundlePath';
      lines.push(
        'Salida: ' +
          canvas.formatTextInput(
            start,
            11,
            Math.min(innerWidth - 10, 74),
            this.inputs.exportBundlePath || '',
            'Ruta de salida del paquete .json',
            {
              id: inId,
              focused: this.focusedId === inId,
              onClick: () => {
                this.focusedId = inId;
              },
            },
          ),
      );
      this.registerFocus({
        id: inId,
        kind: 'input',
        inputKey: 'exportBundlePath',
        activate: () => this.runExportBundle(),
      });

      const cbId = 'toggle:bundle-legacy';
      const toggleLegacy = () => {
        this.includeRedactedLegacy = !this.includeRedactedLegacy;
      };
      lines.push(
        canvas.formatCheckbox(
          start + 1,
          3,
          this.includeRedactedLegacy,
          'Incluir custom_models.json anterior sin datos sensibles (elimina claves, encabezados y tokens OAuth)',
          {
            id: cbId,
            focused: this.focusedId === cbId,
            disabled: !ov.hasLegacyModels,
            onClick: toggleLegacy,
          },
        ),
      );
      if (ov.hasLegacyModels) this.registerFocus({ id: cbId, kind: 'toggle', activate: toggleLegacy });
      lines.push(
        ...wrapText(
          'Alcance: providers.yaml, custom_model_identities.json, provider_legacy_aliases.json y native_model_redirects.json (verificación SHA-256, sin claves).',
          innerWidth - 2,
        ).map((w) => paint(w, STYLE.fg.gray)),
      );
      this.appendDataResultLines(lines, innerWidth);
      row = canvas.drawCard(row, 'Exportar paquete portable (.json)', lines.slice(0, Math.max(4, bottom - row - 4)));
      if (row <= bottom) {
        const btn: ButtonSpec = {
          id: 'btn:do-export-bundle',
          label: 'Exportar paquete completo',
          variant: 'success',
          focused: this.focusedId === 'btn:do-export-bundle',
          onClick: () => this.runExportBundle(),
        };
        this.registerFocus({ id: btn.id, kind: 'button', activate: btn.onClick });
        canvas.drawButtonRow(row, 2, [btn], ' ');
      }
      return;
    }

    if (this.dataSubView === 'import-bundle') {
      const start = row + 1;
      const lines: string[] = [];
      const inId = 'input:importBundlePath';
      lines.push(
        'Paquete: ' +
          canvas.formatTextInput(
            start,
            12,
            Math.min(innerWidth - 11, 74),
            this.inputs.importBundlePath || '',
            'Escribe o arrastra la ruta de antigravity-data-bundle-*.json',
            {
              id: inId,
              focused: this.focusedId === inId,
              onClick: () => {
                this.focusedId = inId;
              },
            },
          ),
      );
      this.registerFocus({
        id: inId,
        kind: 'input',
        inputKey: 'importBundlePath',
        activate: () => this.runPreviewBundleImport(),
      });

      if (this.bundleImportPreview) {
        const bp = this.bundleImportPreview;
        lines.push('');
        lines.push(
          paint(
            `[OK] Verificación SHA-256 aprobada (exportado: ${bp.exportedAt} | v${bp.addonVersion})`,
            STYLE.bold,
            STYLE.fg.brightGreen,
          ),
        );
        lines.push(`- Archivos incluidos: ${bp.fileNames.join(', ')}`);
        lines.push(`- Modelos YAML: ${bp.providerCount} prov. / ${bp.modelCount} mod.   Identidades nativas: ${bp.hasIdentities ? 'sí' : 'no'}`);
        for (const w of bp.warnings.slice(0, 2)) {
          lines.push(paint(`! ${truncatePlain(w, innerWidth - 4)}`, STYLE.fg.brightYellow));
        }
      }
      this.appendDataResultLines(lines, innerWidth);
      row = canvas.drawCard(row, 'Importar paquete portable (.json)', lines.slice(0, Math.max(4, bottom - row - 4)));
      if (row <= bottom) {
        const buttons: ButtonSpec[] = [
          {
            id: 'btn:preview-bundle',
            label: 'Validar y previsualizar',
            variant: 'primary',
            focused: this.focusedId === 'btn:preview-bundle',
            onClick: () => this.runPreviewBundleImport(),
          },
          {
            id: 'btn:confirm-bundle-import',
            label: 'Confirmar restauración',
            variant: 'success',
            disabled: !this.bundleImportPreview,
            focused: this.focusedId === 'btn:confirm-bundle-import',
            onClick: () => this.runConfirmBundleImport(),
          },
        ];
        for (const b of buttons) {
          if (!b.disabled) this.registerFocus({ id: b.id, kind: 'button', activate: b.onClick });
        }
        canvas.drawButtonRow(row, 2, buttons, ' ');
      }
      return;
    }

    // Local Backup & Restore view
    const start = row + 1;
    const lines: string[] = [];
    const cbCredId = 'toggle:backup-creds';
    const toggleCred = () => {
      this.backupIncludeCredentials = !this.backupIncludeCredentials;
    };
    lines.push(
      canvas.formatCheckbox(
        start,
        3,
        this.backupIncludeCredentials,
        'Respaldar también credenciales cifradas y sesiones (solo misma máquina/cuenta, no compartir)',
        { id: cbCredId, focused: this.focusedId === cbCredId, onClick: toggleCred },
      ),
    );
    this.registerFocus({ id: cbCredId, kind: 'toggle', activate: toggleCred });

    const bInId = 'input:restoreBackupPath';
    lines.push(
      'Restaurar: ' +
        canvas.formatTextInput(
          start + 1,
          14,
          Math.min(innerWidth - 13, 72),
          this.inputs.restoreBackupPath || '',
          'Haz clic en un respaldo o ingresa la ruta de la carpeta',
          {
            id: bInId,
            focused: this.focusedId === bInId,
            onClick: () => {
              this.focusedId = bInId;
            },
          },
        ),
    );
    this.registerFocus({
      id: bInId,
      kind: 'input',
      inputKey: 'restoreBackupPath',
      activate: () => this.runRestoreLocalBackup(),
    });

    if (ov.backups.length > 0) {
      lines.push(paint('Respaldos locales disponibles (clic para seleccionar):', STYLE.bold, STYLE.fg.brightCyan));
      for (let i = 0; i < Math.min(ov.backups.length, 3); i++) {
        const bk = ov.backups[i];
        const bkRow = start + lines.length;
        const bkId = `bk:${i}`;
        const chosen = this.selectedBackupPath === bk.path;
        const onPick = () => {
          this.selectedBackupPath = bk.path;
          this.inputs.restoreBackupPath = bk.path;
        };
        const label = `${chosen ? paint('* ', STYLE.fg.brightGreen) : '- '}${bk.name} (${bk.fileNames.length} elem.${bk.includesCredentials ? ' | con credenciales' : ''})`;
        lines.push((this.focusedId === bkId ? paint('> ', STYLE.fg.brightCyan) : '  ') + truncateAnsi(label, innerWidth - 4));
        canvas.addHit({ id: bkId, x1: 3, y1: bkRow, x2: canvas.width - 2, y2: bkRow, onClick: onPick });
        this.registerFocus({ id: bkId, kind: 'item', activate: onPick });
      }
    } else {
      lines.push(paint('Aún no hay respaldos; haz clic abajo para crear el primero.', STYLE.fg.gray));
    }

    this.appendDataResultLines(lines, innerWidth);
    row = canvas.drawCard(row, 'Respaldo y restauración local', lines.slice(0, Math.max(4, bottom - row - 4)));
    if (row <= bottom) {
      const buttons: ButtonSpec[] = [
        {
          id: 'btn:create-backup',
          label: 'Crear respaldo local',
          variant: 'primary',
          focused: this.focusedId === 'btn:create-backup',
          onClick: () => this.runCreateLocalBackup(),
        },
        {
          id: 'btn:restore-backup',
          label: 'Restaurar seleccionado',
          variant: 'success',
          focused: this.focusedId === 'btn:restore-backup',
          onClick: () => this.runRestoreLocalBackup(),
        },
      ];
      for (const b of buttons) this.registerFocus({ id: b.id, kind: 'button', activate: b.onClick });
      canvas.drawButtonRow(row, 2, buttons, ' ');
    }
  }

  private appendDataResultLines(lines: string[], innerWidth: number): void {
    if (!this.dataActionResult) return;
    lines.push('');
    const color = this.dataActionResult.level === 'ok' ? STYLE.fg.brightGreen : STYLE.fg.brightRed;
    for (const item of this.dataActionResult.lines) {
      for (const w of wrapText(item, innerWidth - 2)) {
        lines.push(paint(w, color));
      }
    }
  }

  private renderDoctorTab(canvas: ScreenCanvas, top: number, bottom: number, innerWidth: number): void {
    let row = top;
    const buttons: ButtonSpec[] = [
      {
        id: 'btn:run-doctor',
        label: this.diagnosticLoading ? 'Diagnosticando...' : 'Volver a diagnosticar',
        variant: 'primary',
        disabled: this.diagnosticLoading,
        focused: this.focusedId === 'btn:run-doctor',
        onClick: () => void this.triggerDiagnostics(),
      },
      {
        id: 'btn:export-doctor',
        label: 'Exportar informe (.json)',
        disabled: !this.diagnosticReport,
        focused: this.focusedId === 'btn:export-doctor',
        onClick: () => this.exportDiagnosticReport(),
      },
    ];
    for (const b of buttons) {
      if (!b.disabled) this.registerFocus({ id: b.id, kind: 'button', activate: b.onClick });
    }
    canvas.drawButtonRow(row, 2, buttons, ' ');
    row += 2;

    const lines: string[] = [];
    if (this.diagnosticLoading) {
      lines.push(paint('Ejecutando diagnóstico de solo lectura, espera un momento...', STYLE.fg.brightCyan));
    } else if (!this.diagnosticReport) {
      lines.push('Haz clic en "Volver a diagnosticar" para iniciar la revisión.');
    } else {
      const rep = this.diagnosticReport;
      lines.push(
        rep.healthy
          ? paint('[OK] Estado general: saludable (sin errores bloqueantes)', STYLE.bold, STYLE.fg.brightGreen)
          : paint('[!] Estado general: hay errores que requieren atención', STYLE.bold, STYLE.fg.brightRed),
      );
      lines.push(paint(truncatePlain(`Fecha: ${rep.generatedAt}   Datos: ${rep.dataDirectory}`, innerWidth), STYLE.fg.gray));
      lines.push('');
      for (const check of rep.checks) {
        const tag =
          check.status === 'ok'
            ? paint('[OK   ]', STYLE.bold, STYLE.fg.brightGreen)
            : check.status === 'warning'
              ? paint('[AVISO]', STYLE.bold, STYLE.fg.brightYellow)
              : check.status === 'error'
                ? paint('[ERROR]', STYLE.bold, STYLE.fg.brightRed)
                : paint('[INFO ]', STYLE.fg.brightCyan);
        const wrapped = wrapText(`${check.name}: ${check.message}`, Math.max(16, innerWidth - 9));
        lines.push(`${tag} ${wrapped[0]}`);
        for (let i = 1; i < wrapped.length; i++) {
          lines.push(`        ${wrapped[i]}`);
        }
      }
    }

    const maxBody = Math.max(4, bottom - row - 2);
    const maxScroll = Math.max(0, lines.length - maxBody);
    this.scrollOffset = Math.min(this.scrollOffset, maxScroll);
    const visible = lines.slice(this.scrollOffset, this.scrollOffset + maxBody);
    canvas.drawCard(
      row,
      `Resultados del diagnóstico${maxScroll > 0 ? ` (desplazamiento ${this.scrollOffset + 1}/${maxScroll + 1})` : ''}`,
      visible,
      {
        borderColor:
          this.diagnosticReport && !this.diagnosticReport.healthy ? STYLE.fg.red : STYLE.fg.cyan,
      },
    );
  }
}

/** Launch the interactive full-screen TUI bound to `process.stdin` / `process.stdout`. */
export async function launchInteractiveTui(options: TuiAppOptions = {}): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      'La terminal actual no es un TTY interactivo. Ejecuta esta herramienta en una terminal interactiva (Windows Terminal / macOS Terminal / bash) o usa --help para ver las opciones de línea de comandos.',
    );
  }

  const stdin = process.stdin;
  const stdout = process.stdout;
  const parser = new TerminalInputParser();
  const flusher = new ScreenFlusher();

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      if (stdin.isTTY) stdin.setRawMode(false);
    } catch {
      // ignore
    }
    stdin.pause();
    stdout.write(
      TERM.pasteOff +
        TERM.mouseOff +
        TERM.cursorShow +
        STYLE.reset +
        TERM.wrapOn +
        TERM.altScreenOff,
    );
  };

  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const app = new AntigravityTuiApp({
    ...options,
    onExit: () => {
      cleanup();
      resolveDone();
    },
  });

  const redraw = () => {
    if (cleanedUp || app.exited) return;
    const cols = stdout.columns || 100;
    const rows = stdout.rows || 30;
    const frame = app.render(cols, rows);
    flusher.flush((chunk) => stdout.write(chunk), frame);
  };

  app.onRenderNeeded(redraw);

  const onData = (chunk: Buffer) => {
    for (const event of parser.feed(chunk)) {
      app.handleInput(event);
      if (app.exited) break;
    }
    redraw();
  };

  const onResize = () => {
    flusher.reset();
    redraw();
  };

  const onSignal = () => {
    cleanup();
    resolveDone();
  };

  try {
    stdout.write(
      TERM.altScreenOn +
        TERM.wrapOff +
        TERM.cursorHide +
        TERM.mouseOn +
        TERM.pasteOn +
        STYLE.reset +
        TERM.clear,
    );
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
    stdout.on('resize', onResize);
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    redraw();
    await donePromise;
  } finally {
    stdin.off('data', onData);
    stdout.off('resize', onResize);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    cleanup();
  }
}
