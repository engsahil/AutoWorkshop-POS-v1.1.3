/**
 * v2.1.0 — “Import existing data” on the login / setup screen.
 *
 * Covers both supported formats (Servixa JSON backup, data-archive ZIP),
 * validation of invalid/corrupted/unsupported files, older-but-supported
 * backups, conflict detection with existing data, the safety copy taken
 * before a destructive replace, the full apply + verification cycle,
 * relationship preservation, credential migration (new password, since
 * backups never store hashes) and the guarantee that a rejected import
 * leaves the workspace untouched.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { resetWorkspace, owner } from '../../test/workspace';
import { createCustomer, createPart, createUser, createSupplier } from '../repo';
import { sell, createExpense } from '../transactions';
import { buildBackup, validateBackup } from '../backup';
import { buildDataArchive } from '../dataArchive';
import { readImportPreview, runImport, verifyImport, type ImportPreview } from '../loginImport';
import { login } from '../auth';
import { allDataCounts } from '../queries';
import { dbAll, getSettings } from '../db';
import { APP_VERSION, ARCHIVE_VERSION, BACKUP_VERSION, SCHEMA_VERSION, type Invoice } from '../types';

/** Builds a real backup from the current workspace as a File, like the picker does. */
async function backupFile(name = 'servixa-backup.json'): Promise<{ file: File; adminId: string; username: string }> {
  const built = await buildBackup('Tester');
  const admin = (built.data.users ?? []).find((u) => u.role === 'Administrator' || u.isOwner)
    ?? built.data.users[0];
  return {
    file: new File([JSON.stringify(built, null, 2)], name, { type: 'application/json' }),
    adminId: String(admin?.id ?? ''),
    username: String(admin?.username ?? '')
  };
}

async function seedWorkspace(): Promise<{ username: string }> {
  await createCustomer({ name: 'Kamran Motors', phone: '0300 777 8888' }, owner);
  await createSupplier({ name: 'Pak Auto Parts' }, owner);
  const part = await createPart({ name: 'Spark Plug', sku: 'SPK-1', costPaisa: 15_000, pricePaisa: 45_000, qty: 20 }, owner);
  await createUser({ name: 'Old Admin', username: 'oldadmin', password: 'Servixa#2026', role: 'Administrator' }, owner);
  await sell({
    customerId: (await dbAll<{ id: string }>('customers'))[0].id, vehicleId: null,
    lines: [{ kind: 'part', refId: part.id, name: part.name, qty: 2, ratePaisa: 45_000, taxRate: 0 }],
    payments: [{ method: 'cash', amountPaisa: 90_000 }],
    actor: owner, opId: 'op-import-src'
  });
  await createExpense({ category: 'Fuel', amountPaisa: 50_000, method: 'cash', description: 'Diesel' }, owner);
  return { username: 'oldadmin' };
}

const totalRecords = async () => Object.values(await allDataCounts()).reduce((a, b) => a + b, 0);

beforeEach(async () => {
  await resetWorkspace();
});

describe('supported formats and preview', () => {
  it('previews a Servixa JSON backup with record counts and administrator candidates', async () => {
    const { username } = await seedWorkspace();
    const { file, adminId } = await backupFile();

    await resetWorkspace(); // fresh target device
    const preview = await readImportPreview(file);

    expect(preview.ok).toBe(true);
    expect(preview.format).toBe('backup');
    expect(preview.existing).toBe(0);
    expect(preview.counts.find((c) => c.key === 'customers')?.count).toBe(1);
    expect(preview.counts.find((c) => c.key === 'invoices')?.count).toBe(1);
    expect(preview.counts.find((c) => c.key === 'invoice_items')?.count).toBe(1);
    expect(preview.counts.find((c) => c.key === 'parts')?.count).toBe(1);
    expect(preview.counts.find((c) => c.key === 'expenses')?.count).toBe(1);
    expect(preview.counts.find((c) => c.key === 'settings')?.count).toBe(1);
    expect(preview.counts.find((c) => c.key === 'users')?.count).toBe(1);
    // Only categories actually present are listed.
    expect(preview.counts.every((c) => c.count > 0)).toBe(true);
    expect(preview.adminCandidates.some((a) => a.id === adminId && a.username === username)).toBe(true);
    expect(preview.businessName).toBeTruthy();
  });

  it('previews a data-archive ZIP with per-entity counts', async () => {
    await seedWorkspace();
    const built = await buildDataArchive('Tester');
    const file = new File([built.blob], built.filename, { type: 'application/zip' });

    await resetWorkspace();
    const preview = await readImportPreview(file);

    expect(preview.ok).toBe(true);
    expect(preview.format).toBe('archive');
    expect(preview.counts.find((c) => c.key === 'customers')?.count).toBe(1);
    expect(preview.counts.find((c) => c.key === 'invoices')?.count).toBe(1);
    expect(preview.counts.find((c) => c.key === 'invoice_items')?.count).toBe(1);
    expect(preview.adminCandidates.length).toBeGreaterThan(0);
  });

  it('rejects a file that is not a backup, a corrupted backup and an unsupported extension', async () => {
    await seedWorkspace();
    const { file } = await backupFile();

    await resetWorkspace(); // fresh device — the bad files below must not write anything
    const notBackup = new File(['{"hello":"world"}'], 'notes.json', { type: 'application/json' });
    const bad = await readImportPreview(notBackup);
    expect(bad.ok).toBe(false);
    expect(bad.issues.some((i) => i.level === 'error')).toBe(true);

    // Valid structure, tampered payload → checksum mismatch.
    const parsed = JSON.parse(await file.text()) as { data: { customers: { name: string }[] } };
    parsed.data.customers[0].name = 'Tampered';
    const corrupted = new File([JSON.stringify(parsed)], 'corrupt.json', { type: 'application/json' });
    const bad2 = await readImportPreview(corrupted);
    expect(bad2.ok).toBe(false);
    expect(bad2.issues.some((i) => /checksum|corrupt/i.test(i.message))).toBe(true);

    const wrongType = new File(['plain text'], 'spreadsheet.csv', { type: 'text/csv' });
    const bad3 = await readImportPreview(wrongType);
    expect(bad3.ok).toBe(false);
    expect(bad3.format).toBe('unsupported');

    // Nothing above may touch the workspace.
    expect(await totalRecords()).toBe(0);
  });

  it('accepts an older supported backup and reports its source version', async () => {
    await seedWorkspace();
    const built = await buildBackup('Tester');
    (built as { appVersion: string }).appVersion = '1.1.3';
    const file = new File([JSON.stringify(built)], 'old.json', { type: 'application/json' });

    await resetWorkspace();
    const preview = await readImportPreview(file);
    expect(preview.ok).toBe(true);
    expect(preview.appVersion).toBe('1.1.3');

    const result = await validateBackup(JSON.parse(await file.text()));
    expect(result.ok).toBe(true);
  });

  it('flags a device that already holds records so nothing is silently overwritten', async () => {
    await seedWorkspace();
    const { file } = await backupFile();
    const preview = await readImportPreview(file);
    expect(preview.existing).toBeGreaterThan(0);
  });
});

describe('complete import with verification', () => {
  it('imports everything on a fresh device, verifies it, and signs in with the new password', async () => {
    const { username } = await seedWorkspace();
    const { file, adminId } = await backupFile();

    await resetWorkspace(); // fresh target
    const preview = await readImportPreview(file);
    const safety: { blob: Blob; filename: string }[] = [];
    const result = await runImport(preview, {
      adminUserId: adminId, newPassword: 'NewPass#2026',
      saveSafetyCopy: (blob, filename) => safety.push({ blob, filename })
    });

    expect(result.ok).toBe(true);
    expect(result.checks.every((c) => c.ok)).toBe(true);
    // Fresh device: nothing to protect, so no safety copy was needed.
    expect(result.safetyFile).toBeUndefined();
    expect(safety).toHaveLength(0);

    // Record counts and relationships survived intact.
    const counts = await allDataCounts();
    expect(counts.customers).toBe(1);
    expect(counts.invoices).toBe(1);
    expect(counts.parts).toBe(1);
    expect(counts.payments).toBe(1);
    expect(counts.expenses).toBe(1);
    const invoices = await dbAll<Invoice>('invoices');
    const customerIds = new Set((await dbAll<{ id: string }>('customers')).map((c) => c.id));
    expect(invoices[0].customerId && customerIds.has(invoices[0].customerId)).toBe(true);
    const paymentInvoiceIds = new Set((await dbAll<{ invoiceId: string | null }>('payments')).map((p) => p.invoiceId));
    expect(paymentInvoiceIds.has(invoices[0].id)).toBe(true);

    // Settings and authentication after the migration.
    const settings = await getSettings();
    expect(settings.setupComplete).toBe(true);
    const okLogin = await login(username, 'NewPass#2026');
    expect(okLogin.ok).toBe(true);
    const staleLogin = await login(username, 'Servixa#2026');
    expect(staleLogin.ok).toBe(false);
  });

  it('takes a checksummed safety copy before replacing existing data', async () => {
    await seedWorkspace(); // target device that already has data
    const { file, adminId } = await backupFile();
    const preview = await readImportPreview(file);
    expect(preview.existing).toBeGreaterThan(0);

    const safety: { blob: Blob; filename: string }[] = [];
    const result = await runImport(preview, {
      adminUserId: adminId, newPassword: 'NewPass#2026',
      saveSafetyCopy: (blob, filename) => safety.push({ blob, filename })
    });

    expect(result.ok).toBe(true);
    expect(result.safetyFile).toMatch(/^servixa-safety-.*\.json$/);
    expect(safety).toHaveLength(1);
    expect(safety[0].filename).toBe(result.safetyFile);

    // The safety copy is a valid, verifiable backup of the replaced data.
    const parsed = JSON.parse(await safety[0].blob.text()) as Record<string, unknown>;
    expect(parsed.format).toBe('servixa-backup');
    const check = await validateBackup(parsed);
    expect(check.ok).toBe(true);
    expect((check.file?.manifest.counts?.customers as number) ?? 0).toBeGreaterThan(0);
  });

  it('imports a ZIP archive completely and signs in afterwards', async () => {
    await seedWorkspace();
    const built = await buildDataArchive('Tester');
    const adminId = String(
      (await dbAll<{ id: string; role: string }>('users')).find((u) => u.role === 'Administrator')?.id ?? ''
    );
    const file = new File([built.blob], built.filename, { type: 'application/zip' });

    await resetWorkspace();
    const preview = await readImportPreview(file);
    expect(preview.ok).toBe(true);

    const result = await runImport(preview, { adminUserId: adminId, newPassword: 'Archive#2026' });
    expect(result.ok).toBe(true);
    expect(result.checks.every((c) => c.ok)).toBe(true);

    const counts = await allDataCounts();
    expect(counts.customers).toBe(1);
    expect(counts.invoices).toBe(1);
    expect(counts.expenses).toBe(1);
    expect((await getSettings()).setupComplete).toBe(true);
    expect((await login('oldadmin', 'Archive#2026')).ok).toBe(true);
  });
});

describe('failures leave no partial state', () => {
  it('refuses an unknown administrator without writing anything', async () => {
    const { file } = await backupFile();
    await resetWorkspace();
    const before = await totalRecords();
    const preview = await readImportPreview(file);

    const result = await runImport(preview, { adminUserId: 'usr_does_not_exist', newPassword: 'NewPass#2026' });
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.level === 'error')).toBe(true);
    expect(await totalRecords()).toBe(before);
    expect((await getSettings()).setupComplete).toBe(false);
  });

  it('refuses a backup that failed validation', async () => {
    await seedWorkspace();
    const built = await buildBackup('Tester');
    (built as unknown as { data: { customers: { name: string }[] } }).data.customers[0].name = 'Tampered';
    const file = new File([JSON.stringify(built)], 'corrupt.json', { type: 'application/json' });
    await resetWorkspace();
    const before = await totalRecords();

    const preview = await readImportPreview(file);
    expect(preview.ok).toBe(false);
    const result = await runImport(preview, { adminUserId: 'any', newPassword: 'NewPass#2026' });
    expect(result.ok).toBe(false);
    expect(await totalRecords()).toBe(before);
  });

  it('detects a verification mismatch instead of reporting success', async () => {
    await seedWorkspace();
    const { file, adminId } = await backupFile();
    await resetWorkspace();
    const preview = await readImportPreview(file);

    // Doctored expectations: the verifier must fail rather than lie.
    const doctored: ImportPreview = {
      ...preview,
      counts: preview.counts.map((c) => (c.key === 'customers' ? { ...c, count: 999 } : c))
    };
    const verified = await verifyImport(doctored);
    expect(verified.ok).toBe(false);
    const failed = verified.checks.find((c) => c.key === 'customers');
    expect(failed?.expected).toBe(999);
    expect(failed?.actual).toBe(0);
    expect(failed?.ok).toBe(false);

    // And the honest preview verifies once the data really is there.
    const applied = await runImport(preview, { adminUserId: adminId, newPassword: 'NewPass#2026' });
    expect(applied.ok).toBe(true);
    const after = await verifyImport(preview, { adminUserId: adminId, newPassword: 'NewPass#2026' });
    expect(after.ok).toBe(true);
  });
});

describe('version compatibility', () => {
  it('keeps application and data-format versions independent', () => {
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    // Bumping the app must never silently break older backups.
    expect(BACKUP_VERSION).toBe(1);
    expect(ARCHIVE_VERSION).toBe(2);
    expect(SCHEMA_VERSION).toBe(3);
  });
});
