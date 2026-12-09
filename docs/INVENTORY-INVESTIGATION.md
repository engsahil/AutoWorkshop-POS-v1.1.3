# Inventory investigation (work in progress)

Baseline: `cb7579a` (PR #5 already merged). This is not a v1.3.0 release and the customer's reported 154 → 152 incident is **not confirmed**. No customer database was examined or changed.

## Sale trace and important distinction

POS builds each cart line from a `Part.id`; `sell` reads that part within one all-store read/write IndexedDB transaction, deducts stock, records the movement and invoice, and writes the operation ID before commit. POS refreshes its catalogue after completion. A duplicate operation ID is checked in that same transaction. Automated tests exercise single-unit, repeated, and concurrent submissions. Invoice payment is a separate operation and does not deduct stock. Job-card parts are deducted when invoiced. There is no separate product-color entity; colors must be represented as distinct parts/SKUs. Legacy import explicitly warns that a separate Colour field is not imported.

A concrete alternate explanation for the exact numbers exists: `components` paired stock stores the sum of left and right pieces. Selecting **one pair**, the POS default for a paired item, deducts one left plus one right, so a total of 154 becomes 152 with a single stock movement of -2. Selecting one left or right piece instead deducts one. This is the existing documented paired-product behavior, not proof that the customer selected a pair or that this explains their report. Confirm using the actual product's `pairMode`, side counts, invoice line `piece` and quantity, and invoice-linked stock movement(s); do not alter balances based on this hypothesis.

## Confirmed separate defects

- A component adjustment dialog sent its old snapshot for both sides even when only one was entered. A sale while the dialog was open could be overwritten on the other side. Unentered sides are now omitted so the write transaction uses current values.
- Closing the completed-sale receipt previously retained the old cart and operation ID. A subsequent checkout could return the old invoice rather than create a new sale. Closing now starts a fresh cart, as the existing New sale action does.
- PR #5 already fixed double restoration when a void follows a return and over-return through repeated return lines.

## Remaining risks / limitations

- Real-browser reload, PWA offline/installation, all-module UI workflows and the reported customer's specific sequence have not been verified. Automated IndexedDB tests use fake-indexeddb, not a browser.
- No completed-invoice line editing flow was found; testing a quantity change on an existing completed invoice is not supported by the current UI/transaction API.
- The pre-existing migration normalizes component stock on a schema upgrade and can rewrite component quantities; it should be reviewed before any release. No migration was introduced or run against customer data in this investigation.
- An absolute physical count deliberately sets the entered side; concurrent changes to that same side require an operational recount. Other inventory paths and historical data still need further review.
- Do not silently reconcile old balances. Retain backups and examine discrepancies separately.
