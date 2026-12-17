/**
 * “Import existing data” from the login / first-time setup screen (v2.1.0).
 *
 * Everything here runs locally in the browser — no network calls, no external
 * services. It reuses the two restore paths the application already ships:
 *
 *   • Servixa JSON backup (`servixa-backup`, BACKUP_VERSION) — Settings →
 *     Backup file → Restore. Validated by `validateBackup` (format, version,
 *     checksum, referential integrity, value sanity) and applied by
 *     `importBackup` as ONE IndexedDB transaction: a failure commits nothing.
 *   • Data archive ZIP (`servixa-data-archive`, ARCHIVE_VERSION) — Settings →
 *     Export all data. Per-file checksums verified by `parseDataArchive`,
 *     planned by `planRestore('clean')` and applied by `applyRestore`, which is
 *     also a single transaction.
 *
 * Credentials: backups deliberately NEVER contain password hashes or salts
 * (see backup.ts), so an old password cannot be verified or migrated. The
 * workflow therefore asks the user to pick the account that becomes the
 * administrator and set a NEW password, hashed with the existing PBKDF2
 * mechanism. Nothing is ever logged or transmitted.
 *
 * Safety: when the device already holds records, a checksummed safety backup
 * is downloaded BEFORE the replace, because a clean restore clears the `meta`
 * store (where in-database safety snapshots live).
 */
import { buildBackup, downloadBlob, importBackup, parseBackupFile, type ValidationResult } from './backup';
import {
  applyRestore, parseDataArchive, planRestore, readCurrentIndex, TABLES,
  type ParsedArchive, type RestorePlan
} from './dataArchive';
import { clearSession, hashPassword } from './auth';
import { allDataCounts } from './queries';
import { dbAll, DEFAULT_SETTINGS, getSettings, type StoreName } from './db';
import type { SecuritySettings, User } from './types';

export type ImportFormat = 'backup' | 'archive' | 'unsupported';

export interface ImportIssue {
  level: 'error' | 'warning';
  message: string;
}

export interface ImportCount {
  /** Canonical key: a store name, `settings`, or `invoice_items`. */
  key: string;
  label: string;
  count: number;
}

export interface AdminCandidate {
  id: string;
  name: string;
  username: string;
  role?: string;
}

/** Display order for the preview — only entries with count > 0 are shown. */
const COUNT_ORDER: { key: string; label: string }[] = [
  { key: 'settings', label: 'Business settings' },
  { key: 'users', label: 'User accounts' },
  { key: 'parts', label: 'Inventory & spare parts' },
  { key: 'services', label: 'Services' },
  { key: 'labor', label: 'Labour rates' },
  { key: 'customers', label: 'Customers' },
  { key: 'vehicles', label: 'Vehicles' },
  { key: 'suppliers', label: 'Suppliers' },
  { key: 'invoices', label: 'Invoices' },
  { key: 'invoice_items', label: 'Invoice items' },
  { key: 'payments', label: 'Payments' },
  { key: 'returns', label: 'Returns & refunds' },
  { key: 'expenses', label: 'Expenses' },
  { key: 'purchases', label: 'Purchases' },
  { key: 'jobcards', label: 'Job cards' },
  { key: 'warranty', label: 'Warranty records' },
  { key: 'stockMoves', label: 'Stock movements' },
  { key: 'cashShifts', label: 'Cash shifts' },
  { key: 'cashMovements', label: 'Cash movements' },
  { key: 'sequences', label: 'Numbering sequences' },
  { key: 'audit', label: 'Audit history' },
  { key: 'notifications', label: 'Notifications' }
];

const LABELS = new Map(COUNT_ORDER.map((c) => [c.key, c.label]));

/**
 * Archive entity ids → canonical preview keys. Child tables (purchase lines,
 * job history, …) are intentionally absent: their parents are counted once and
 * `invoice_items` is expanded separately so nothing is double-counted.
 */
const ENTITY_KEYS: Record<string, string> = {
  cash_shifts: 'cashShifts',
  cash_movements: 'cashMovements',
  stock_moves: 'stockMoves',
  invoice_lines: 'invoice_items'
};

/** Canonical key → IndexedDB store, for post-import verification. */
const KEY_STORES: Record<string, StoreName> = {
  users: 'users', sequences: 'sequences', parts: 'parts', services: 'services', labor: 'labor',
  customers: 'customers', vehicles: 'vehicles', suppliers: 'suppliers', invoices: 'invoices',
  payments: 'payments', returns: 'returns', expenses: 'expenses', purchases: 'purchases',
  jobcards: 'jobcards', warranty: 'warranty', stockMoves: 'stockMoves',
  cashShifts: 'cashShifts', cashMovements: 'cashMovements', audit: 'audit',
  notifications: 'notifications'
};

/** The restore writes its own audit row and notification on top of the source. */
const APPEND_KEYS = new Set(['audit', 'notifications']);

interface BackupHandle { kind: 'backup'; result: ValidationResult }
interface ArchiveHandle { kind: 'archive'; archive: ParsedArchive; plan: RestorePlan }

export interface ImportPreview {
  ok: boolean;
  format: ImportFormat;
  fileName: string;
  businessName?: string;
  appVersion?: string;
  createdAt?: number;
  /** Record categories present in the file (count > 0 only). */
  counts: ImportCount[];
  issues: ImportIssue[];
  adminCandidates: AdminCandidate[];
  /** Records already on this device — 0 on a fresh installation. */
  existing: number;
  /** Password policy the restore will enforce for the new password. */
  security: SecuritySettings;
  /** Total records the file holds. */
  total: number;
  /** Internal — carried to runImport, never rendered. */
  handle?: BackupHandle | ArchiveHandle;
}

export interface VerifyCheck {
  key: string;
  label: string;
  expected: number;
  actual: number;
  ok: boolean;
}

export interface ImportResult {
  ok: boolean;
  issues: ImportIssue[];
  /** File name of the safety copy downloaded before the replace, if any. */
  safetyFile?: string;
  checks: VerifyCheck[];
}

function orderCounts(raw: Record<string, number>): ImportCount[] {
  const canonical: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    const mapped = ENTITY_KEYS[key] ?? key;
    canonical[mapped] = (canonical[mapped] ?? 0) + (typeof value === 'number' && value > 0 ? value : 0);
  }
  const out: ImportCount[] = [];
  for (const { key, label } of COUNT_ORDER) {
    const count = canonical[key] ?? 0;
    if (count > 0) out.push({ key, label, count });
  }
  return out;
}

async function existingRecordCount(): Promise<number> {
  const counts = await allDataCounts();
  return Object.values(counts).reduce((a, b) => a + b, 0);
}

/** Reads and validates a file chosen on the login/setup screen. */
export async function readImportPreview(file: File): Promise<ImportPreview> {
  const existing = await existingRecordCount();
  const current = await getSettings();
  const isZip = /\.zip$/i.test(file.name) || file.type === 'application/zip';
  const isJson = /\.json$/i.test(file.name) || file.type === 'application/json';

  const unsupported: ImportPreview = {
    ok: false, format: 'unsupported', fileName: file.name, counts: [], adminCandidates: [],
    existing, security: current.security ?? DEFAULT_SETTINGS.security, total: 0,
    issues: [{
      level: 'error',
      message: 'Unsupported file. Choose a Servixa backup (.json) or a data archive (.zip) exported from Settings on the other installation.'
    }]
  };

  if (isJson) {
    try {
      const result = await parseBackupFile(file);
      const backup = result.file;
      const raw: Record<string, number> = { ...(backup?.manifest.counts ?? {}) };
      if (backup?.data.settings) raw.settings = 1;
      const invoices = (backup?.data.invoices as { lines?: unknown[] }[] | undefined) ?? [];
      raw.invoice_items = invoices.reduce((a, i) => a + (Array.isArray(i.lines) ? i.lines.length : 0), 0);
      const users = (backup?.data.users ?? []) as Partial<User>[];
      return {
        ok: result.ok && users.length > 0,
        format: 'backup',
        fileName: file.name,
        businessName: backup?.data.settings?.profile?.name,
        appVersion: backup?.appVersion,
        createdAt: backup?.createdAt,
        counts: orderCounts(raw),
        issues: result.issues.map((i) => ({ level: i.level, message: i.message })),
        adminCandidates: users.map((u) => ({
          id: String(u.id), name: String(u.name ?? 'Staff'),
          username: String(u.username ?? ''), role: u.role
        })),
        existing,
        security: backup?.data.settings?.security ?? current.security ?? DEFAULT_SETTINGS.security,
        total: Object.values(raw).reduce((a, b) => a + b, 0),
        handle: { kind: 'backup', result }
      };
    } catch (err) {
      return {
        ...unsupported,
        issues: [{ level: 'error', message: err instanceof Error ? err.message : 'The file could not be read.' }]
      };
    }
  }

  if (isZip) {
    try {
      const archive = await parseDataArchive(file);
      const plan = planRestore(archive, 'clean', await readCurrentIndex());
      const raw: Record<string, number> = { ...archive.manifest.counts };
      if (Object.keys(archive.settings ?? {}).length) raw.settings = 1;
      return {
        ok: plan.errors.length === 0,
        format: 'archive',
        fileName: file.name,
        businessName: archive.manifest.businessName || undefined,
        appVersion: archive.manifest.appVersion,
        createdAt: archive.manifest.createdAt,
        counts: orderCounts(raw),
        issues: [
          ...plan.errors.map((message) => ({ level: 'error' as const, message })),
          ...plan.warnings.map((message) => ({ level: 'warning' as const, message }))
        ],
        adminCandidates: plan.adminCandidates.map((a) => ({ ...a })),
        existing,
        security: (archive.settings as Partial<{ security: SecuritySettings }> | undefined)?.security
          ?? current.security ?? DEFAULT_SETTINGS.security,
        total: plan.totals.add,
        handle: { kind: 'archive', archive, plan }
      };
    } catch (err) {
      return {
        ...unsupported,
        issues: [{ level: 'error', message: err instanceof Error ? err.message : 'The archive could not be read.' }]
      };
    }
  }

  return unsupported;
}

/** Re-reads the workspace after a restore and compares it with the preview. */
export async function verifyImport(
  preview: ImportPreview,
  creds?: { adminUserId: string; newPassword: string }
): Promise<{ ok: boolean; checks: VerifyCheck[] }> {
  const checks: VerifyCheck[] = [];

  for (const entry of preview.counts) {
    if (entry.key === 'settings') {
      const settings = await getSettings();
      const actual = settings.setupComplete ? 1 : 0;
      checks.push({ key: entry.key, label: entry.label, expected: 1, actual, ok: actual === 1 });
      continue;
    }
    if (entry.key === 'invoice_items') {
      const invoices = await dbAll<{ lines?: unknown[] }>('invoices');
      const actual = invoices.reduce((a, i) => a + (Array.isArray(i.lines) ? i.lines.length : 0), 0);
      checks.push({ key: entry.key, label: entry.label, expected: entry.count, actual, ok: actual === entry.count });
      continue;
    }
    const store = KEY_STORES[entry.key];
    if (!store) continue;
    const rows = await dbAll(store);
    const actual = rows.length;
    const ok = APPEND_KEYS.has(entry.key) ? actual >= entry.count : actual === entry.count;
    checks.push({ key: entry.key, label: entry.label, expected: entry.count, actual, ok });
  }

  if (creds) {
    const user = await dbAll<User>('users');
    const admin = user.find((u) => u.id === creds.adminUserId);
    let actual = 0;
    if (admin && admin.active) {
      try {
        const hash = await hashPassword(creds.newPassword, admin.salt, admin.iterations || 150_000);
        actual = hash === admin.passwordHash ? 1 : 0;
      } catch {
        actual = 0;
      }
    }
    checks.push({
      key: 'account', label: 'Administrator sign-in', expected: 1, actual,
      ok: actual === 1
    });
  }

  return { ok: checks.every((c) => c.ok), checks };
}

export interface RunImportOptions {
  adminUserId: string;
  newPassword: string;
  /** Injected in tests; defaults to a browser download. */
  saveSafetyCopy?: (blob: Blob, filename: string) => void;
}

/**
 * Applies the validated file. The restore itself is atomic (one IndexedDB
 * transaction): a failure leaves the workspace exactly as it was. Afterwards
 * record counts, relationships (invoice items), settings and the new
 * credentials are re-read and compared before success is reported.
 */
export async function runImport(preview: ImportPreview, options: RunImportOptions): Promise<ImportResult> {
  const issues: ImportIssue[] = [];
  const checks: VerifyCheck[] = [];
  if (!preview.ok || !preview.handle) {
    return { ok: false, issues: [{ level: 'error', message: 'The selected file did not pass validation.' }], checks };
  }
  if (!options.adminUserId) {
    return { ok: false, issues: [{ level: 'error', message: 'Choose the administrator account to restore.' }], checks };
  }

  // Never keep a session pointing at accounts that are about to be replaced.
  clearSession();

  // Safety copy first — a clean restore clears the meta store, so an
  // in-database snapshot would not survive it. The downloaded JSON backup is
  // the recovery path if verification fails.
  let safetyFile: string | undefined;
  if (preview.existing > 0) {
    try {
      const safety = await buildBackup('Pre-import safety copy');
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      safetyFile = `servixa-safety-${stamp}.json`;
      const save = options.saveSafetyCopy ?? downloadBlob;
      save(new Blob([JSON.stringify(safety, null, 2)], { type: 'application/json' }), safetyFile);
    } catch (err) {
      return {
        ok: false,
        issues: [{
          level: 'error',
          message: `The safety copy could not be created, so nothing was imported (${err instanceof Error ? err.message : 'unknown error'}).`
        }],
        checks
      };
    }
  }

  try {
    if (preview.handle.kind === 'backup') {
      await importBackup(preview.handle.result, {
        adminUserId: options.adminUserId,
        newPassword: options.newPassword,
        actorName: 'Backup import'
      });
    } else {
      await applyRestore(preview.handle.archive, preview.handle.plan, {
        mode: 'clean',
        adminUserId: options.adminUserId,
        newPassword: options.newPassword,
        actorName: 'Backup import'
      });
    }
  } catch (err) {
    return {
      ok: false,
      safetyFile,
      issues: [{ level: 'error', message: err instanceof Error ? err.message : 'The import failed and was rolled back.' }],
      checks
    };
  }

  const verified = await verifyImport(preview, {
    adminUserId: options.adminUserId,
    newPassword: options.newPassword
  });
  if (!verified.ok) {
    const failed = verified.checks.filter((c) => !c.ok);
    return {
      ok: false,
      safetyFile,
      issues: [{
        level: 'error',
        message: `Import written, but verification failed for: ${failed.map((c) => c.label).join(', ')}. `
          + (safetyFile
            ? `Recover with the safety copy “${safetyFile}” from Settings → Restore.`
            : 'No safety copy was needed (the device was empty).')
      }],
      checks: verified.checks
    };
  }

  return { ok: true, issues, safetyFile, checks: verified.checks };
}
