import { useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, CheckCircle2, Info, Upload } from 'lucide-react';
import { Button, Checkbox, Field, Modal, PasswordField, Select } from './ui';
import { passwordIssues } from '../lib/auth';
import { fmtDateTime } from '../lib/money';
import {
  readImportPreview, runImport, type ImportPreview, type ImportResult
} from '../lib/loginImport';

type Step = 'select' | 'preview' | 'running' | 'done' | 'failed';

/**
 * Login / setup screen import entry point (v2.1.0).
 *
 * Reads a Servixa JSON backup or a data-archive ZIP with the same validators
 * Settings uses, previews the records found, then replaces the workspace in
 * one transaction after explicit confirmation. Local-only: the file never
 * leaves the browser.
 */
export function ImportFromBackup() {
  const fileRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>('select');
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [selectError, setSelectError] = useState<string | null>(null);
  const [adminId, setAdminId] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [ack, setAck] = useState(false);

  const reset = () => {
    setStep('select'); setPreview(null); setResult(null); setSelectError(null);
    setAdminId(''); setPassword(''); setConfirm(''); setAck(false); setBusy(false);
  };
  const close = () => { if (busy) return; setOpen(false); reset(); };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true); setSelectError(null); setPreview(null);
    try {
      const p = await readImportPreview(file);
      const first = p.adminCandidates.find((a) => a.role === 'Administrator') ?? p.adminCandidates[0];
      setAdminId(first?.id ?? '');
      setPreview(p);
      setStep('preview');
    } catch (err) {
      setSelectError(err instanceof Error ? err.message : 'The file could not be read.');
    } finally {
      setBusy(false);
    }
  };

  const pwIssues = preview ? passwordIssues(password, preview.security) : [];
  const conflict = !!preview && preview.existing > 0;
  const canImport = !!preview?.ok && !!adminId && password.length > 0 && password === confirm
    && pwIssues.length === 0 && (!conflict || ack);

  const doImport = async () => {
    if (!preview) return;
    setStep('running'); setBusy(true);
    try {
      const res = await runImport(preview, { adminUserId: adminId, newPassword: password });
      setResult(res);
      setStep(res.ok ? 'done' : 'failed');
    } catch (err) {
      setResult({
        ok: false, checks: [],
        issues: [{ level: 'error', message: err instanceof Error ? err.message : 'The import failed.' }]
      });
      setStep('failed');
    } finally {
      setBusy(false);
    }
  };

  const finish = () => {
    // Full reload so the app re-reads the restored settings, accounts and session.
    window.location.assign('/login?imported=1');
  };

  const totalRecords = preview ? preview.counts
    .filter((c) => c.key !== 'invoice_items')
    .reduce((a, c) => a + c.count, 0) : 0;

  return (
    <>
      <input
        ref={fileRef}
        type="file"
        accept="application/json,.json,application/zip,.zip"
        hidden
        onChange={(e) => { void onFile(e.target.files?.[0]); e.target.value = ''; }}
      />
      <Button variant="secondary" icon={<Upload size={13} />} onClick={() => setOpen(true)}>
        Import existing data
      </Button>

      <Modal
        open={open}
        onClose={close}
        title="Import existing data"
        sub="Restore a backup from an older installation — everything stays in this browser."
        size="md"
        footer={
          step === 'running' ? null
          : step === 'preview' ? (
            <>
              <Button variant="ghost" onClick={reset} disabled={busy}>Choose another file</Button>
              <Button
                variant={conflict ? 'danger' : 'primary'}
                onClick={() => { void doImport(); }}
                disabled={!canImport}
                loading={busy}
                icon={!busy ? <ArrowRight size={14} /> : undefined}
              >
                {conflict ? `Replace & import ${totalRecords} records` : `Import ${totalRecords} records`}
              </Button>
            </>
          ) : step === 'done' ? (
            <Button variant="primary" onClick={finish} icon={<ArrowRight size={14} />}>Continue to sign-in</Button>
          ) : step === 'failed' ? (
            <>
              <Button variant="ghost" onClick={close}>Close</Button>
              <Button variant="secondary" onClick={reset}>Choose another file</Button>
            </>
          ) : (
            <Button variant="ghost" onClick={close}>Cancel</Button>
          )
        }
      >
        {step === 'select' && (
          <div className="flex-col gap-10">
            <div className="alert alert-info">
              <Info size={14} />
              <span className="small">
                Supported files: a <b>Servixa backup (.json)</b> or a <b>data archive (.zip)</b> exported from
                Settings on the previous installation. Other formats are not read.
              </span>
            </div>
            {selectError && (
              <div className="alert alert-danger"><AlertTriangle size={14} /><span>{selectError}</span></div>
            )}
            <div className="flex gap-8 items-center wrap">
              <Button
                variant="secondary"
                icon={<Upload size={13} />}
                onClick={() => fileRef.current?.click()}
                loading={busy}
              >
                Choose backup file
              </Button>
              <span className="tiny muted">.json backup (max 30 MB) or .zip archive (max 120 MB)</span>
            </div>
            <p className="tiny muted" style={{ lineHeight: 1.6 }}>
              The file is validated for format, version, integrity and record relationships before anything is
              written. Nothing is uploaded — all processing happens on this device.
            </p>
          </div>
        )}

        {step === 'preview' && preview && (
          <div className="flex-col gap-12">
            <div className="restore-preview">
              <div className="grid-3">
                <div>
                  <div className="doc-label">Workshop</div>
                  <div className="doc-strong">{preview.businessName || '—'}</div>
                </div>
                <div>
                  <div className="doc-label">Exported</div>
                  <div className="doc-strong">{preview.createdAt ? fmtDateTime(preview.createdAt) : '—'}</div>
                </div>
                <div>
                  <div className="doc-label">Source version</div>
                  <div className="doc-strong">{preview.appVersion || '—'}</div>
                </div>
              </div>
              <div className="divider" />
              <div className="tiny" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(150px,1fr))', gap: 6 }}>
                <div className="mini-row" style={{ border: 'none', padding: 0 }}>
                  <span className="t">File</span><span className="v mono truncate" title={preview.fileName}>{preview.fileName}</span>
                </div>
                <div className="mini-row" style={{ border: 'none', padding: 0 }}>
                  <span className="t">Format</span>
                  <span className="v">{preview.format === 'backup' ? 'JSON backup' : preview.format === 'archive' ? 'ZIP archive' : 'Unsupported'}</span>
                </div>
              </div>
            </div>

            {preview.counts.length > 0 ? (
              <div className="flex-col gap-6">
                <div className="label">Records found in this file</div>
                <div className="tiny" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(150px,1fr))', gap: 6 }}>
                  {preview.counts.map((c) => (
                    <div key={c.key} className="mini-row" style={{ border: 'none', padding: 0 }}>
                      <span className="t">{c.label}</span><span className="v mono">{c.count}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="alert alert-warning">
                <AlertTriangle size={14} /><span>No business records were found in this file.</span>
              </div>
            )}

            {preview.issues.map((issue, i) => (
              <div key={i} className={`alert ${issue.level === 'error' ? 'alert-danger' : 'alert-warning'}`}>
                {issue.level === 'error' ? <AlertTriangle size={14} /> : <Info size={14} />}
                <span className="small">{issue.message}</span>
              </div>
            ))}

            {conflict && (
              <div className="alert alert-warning">
                <AlertTriangle size={14} />
                <span className="small">
                  This device already holds <b>{preview.existing} records</b>. Importing <b>replaces</b> them with
                  the contents of this file — it does not merge. A safety copy downloads first so the current data
                  can be recovered from Settings → Restore.
                </span>
              </div>
            )}

            {preview.ok && preview.adminCandidates.length > 0 && (
              <>
                <div className="form-grid">
                  <Field label="Administrator account" required hint="This account becomes the administrator.">
                    <Select value={adminId} onChange={(e) => setAdminId(e.target.value)}>
                      {preview.adminCandidates.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.name} · @{u.username}{u.role ? ` (${u.role})` : ''}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field label="New password" required hint="Backups never store passwords — the old one cannot be verified.">
                    <PasswordField
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Create a password"
                      autoComplete="new-password"
                    />
                  </Field>
                </div>
                <Field
                  label="Confirm new password"
                  required
                  error={password && confirm && password !== confirm ? 'Passwords do not match.' : undefined}
                >
                  <PasswordField
                    value={confirm}
                    onChange={(e) => setConfirm(e.target.value)}
                    placeholder="Re-enter the password"
                    autoComplete="new-password"
                  />
                </Field>
                {password.length > 0 && pwIssues.length > 0 && (
                  <div className="alert alert-danger">
                    <AlertTriangle size={14} />
                    <span className="small">Password must meet: {pwIssues.join(' · ')}</span>
                  </div>
                )}
                {conflict && (
                  <Checkbox
                    label="I understand the existing data on this device will be replaced by this file."
                    checked={ack}
                    onChange={setAck}
                  />
                )}
                {!conflict && (
                  <div className="alert alert-info">
                    <Info size={14} />
                    <span className="small">This device has no business data yet — the import fills it directly.</span>
                  </div>
                )}
              </>
            )}

            {preview.ok && preview.adminCandidates.length === 0 && (
              <div className="alert alert-danger">
                <AlertTriangle size={14} />
                <span className="small">This file contains no user accounts, so no sign-in can be created from it.</span>
              </div>
            )}
          </div>
        )}

        {step === 'running' && (
          <div className="loading-row"><span className="spinner" /> Importing and verifying records…</div>
        )}

        {step === 'done' && result && (
          <div className="flex-col gap-10">
            <div className="alert alert-success">
              <CheckCircle2 size={14} />
              <span className="small">
                <b>Import complete and verified.</b> {result.checks.length} checks passed — record counts,
                invoice items, settings and your sign-in were re-read from this device.
              </span>
            </div>
            {result.safetyFile && (
              <div className="alert alert-info">
                <Info size={14} />
                <span className="small">
                  A safety copy of the previous data was downloaded as <b>{result.safetyFile}</b>. Keep it — you can
                  restore it from Settings → Restore if you need the old data back.
                </span>
              </div>
            )}
            <div className="tiny" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(160px,1fr))', gap: 6 }}>
              {result.checks.map((c) => (
                <div key={c.key} className="mini-row" style={{ border: 'none', padding: 0 }}>
                  <span className="t">{c.label}</span>
                  <span className="v mono" style={{ color: c.ok ? 'var(--success)' : 'var(--danger)' }}>
                    {c.actual}{c.expected !== c.actual ? ` / ${c.expected}` : ''}
                  </span>
                </div>
              ))}
            </div>
            <p className="tiny muted">Sign in with the account you selected and the new password you just set.</p>
          </div>
        )}

        {step === 'failed' && result && (
          <div className="flex-col gap-10">
            <div className="alert alert-danger">
              <AlertTriangle size={14} />
              <span className="small">
                <b>The import did not complete.</b>{' '}
                {result.issues.map((i) => i.message).join(' ')}
                {' '}The previous data on this device was not partially modified — the write is a single
                transaction.
              </span>
            </div>
            {result.safetyFile && (
              <div className="alert alert-info">
                <Info size={14} />
                <span className="small">
                  A safety copy was downloaded as <b>{result.safetyFile}</b>. After signing in you can restore it
                  from Settings → Restore.
                </span>
              </div>
            )}
            {result.checks.length > 0 && (
              <div className="tiny" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(160px,1fr))', gap: 6 }}>
                {result.checks.map((c) => (
                  <div key={c.key} className="mini-row" style={{ border: 'none', padding: 0 }}>
                    <span className="t">{c.label}</span>
                    <span className="v mono" style={{ color: c.ok ? 'var(--success)' : 'var(--danger)' }}>
                      {c.actual}{c.expected !== c.actual ? ` / ${c.expected}` : ''}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </Modal>
    </>
  );
}
