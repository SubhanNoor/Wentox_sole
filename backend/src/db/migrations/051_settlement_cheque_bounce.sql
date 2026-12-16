/* ============================================================================
   051 — A direct settlement paid by cheque can be marked BOUNCED (and the bounce undone)

   WHY: a direct settlement (015) is a debtor of ours paying one of our creditors directly, often by
   cheque. That cheque never passes through CHEQUES IN HAND, so the Cheques / Cheque Returns bounce
   flow could not reach it, and a bounced one could only be fixed by unposting (which erases the
   history) or a hand-made JV. Per the user (2026-12-11): a bounce restores BOTH sides — the debtor
   owes us again and we owe the creditor again — posted on the bounce date, never erasing the
   original settlement.

   WHAT:
     1. settlements gets bounced_date / bounced_at / bounce_reason / bounced_by. bounced_at is the
        moment the bounce was RECORDED: Undo Bounce refuses once the same cheque has been entered
        again after it (the cheque 10948663 double credit, 046/047 — see settlements.service.js).
     2. Only a POSTED settlement paid by CHEQUE may carry a bounce date.
     3. ledger_entries.source_type opens for SETTLEMENT_BOUNCE — a label of its own, so unposting a
        settlement (deletes 'SETTLEMENT' rows) and undoing a bounce (deletes 'SETTLEMENT_BOUNCE'
        rows) can never delete each other's postings.

   Adds columns and widens one check; no existing row is changed. Safe to re-run.
   ============================================================================ */

IF COL_LENGTH('dbo.settlements', 'bounced_date') IS NULL
  ALTER TABLE dbo.settlements ADD bounced_date DATE NULL;
GO
IF COL_LENGTH('dbo.settlements', 'bounced_at') IS NULL
  ALTER TABLE dbo.settlements ADD bounced_at DATETIME2(0) NULL;
GO
IF COL_LENGTH('dbo.settlements', 'bounce_reason') IS NULL
  ALTER TABLE dbo.settlements ADD bounce_reason NVARCHAR(500) NULL;
GO
IF COL_LENGTH('dbo.settlements', 'bounced_by') IS NULL
  ALTER TABLE dbo.settlements ADD bounced_by INT NULL
    CONSTRAINT FK_settlements_bby FOREIGN KEY REFERENCES dbo.users(user_id);
GO

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_settlements_bounced' AND parent_object_id = OBJECT_ID('dbo.settlements'))
  ALTER TABLE dbo.settlements ADD CONSTRAINT CK_settlements_bounced CHECK (
        (bounced_date IS NULL AND bounced_at IS NULL)
     OR (bounced_date IS NOT NULL AND bounced_at IS NOT NULL
         AND status = 'CONFIRMED' AND payment_mode = 'CHEQUE'));
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_settlements_cheque' AND object_id = OBJECT_ID('dbo.settlements'))
  CREATE INDEX IX_settlements_cheque ON dbo.settlements(from_ba_id, cheque_no);
GO

IF EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_ledger_entries_src'
             AND parent_object_id = OBJECT_ID('dbo.ledger_entries')
             AND definition NOT LIKE '%SETTLEMENT_BOUNCE%')
  ALTER TABLE dbo.ledger_entries DROP CONSTRAINT CK_ledger_entries_src;
GO

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_ledger_entries_src' AND parent_object_id = OBJECT_ID('dbo.ledger_entries'))
  ALTER TABLE dbo.ledger_entries ADD CONSTRAINT CK_ledger_entries_src CHECK (source_type IN
        ('SALE_BILL','SALE_RETURN','RECEIPT','COMMISSION','EXPENSE',
         'PURCHASE','PURCHASE_RETURN','CHEQUE_ALLOCATION','OPENING',
         'WAGE_RUN','SALARY_RUN',
         'TRANSFER',
         'DEPOSIT',
         'SETTLEMENT',
         -- 051: the reversal of a settlement whose cheque bounced (settlements.service.js#bounce).
         'SETTLEMENT_BOUNCE',
         'JOURNAL_VOUCHER',
         'STOCK_VOUCHER'));
GO
