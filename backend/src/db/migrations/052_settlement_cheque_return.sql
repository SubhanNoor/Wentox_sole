/* ============================================================================
   052 — A settlement's cheque can be RETURNED as well as BOUNCED

   WHY: per the user (2026-12-12), a direct settlement gets the same Return option received and
   issued cheques have: the creditor handed the debtor's cheque back for a reason that is not a
   bank bounce (wrong date, wrong name, refused). The books move exactly as for a bounce (051) —
   both parties restored, posted on the return date as SETTLEMENT_BOUNCE rows — only the label and
   the reason differ.

   WHAT: settlements.bounce_type — 'BOUNCED' or 'RETURNED', set exactly when bounced_date is. The
   settlements bounced before this were all bounces, so they get 'BOUNCED'. Safe to re-run.
   ============================================================================ */

IF COL_LENGTH('dbo.settlements', 'bounce_type') IS NULL
  ALTER TABLE dbo.settlements ADD bounce_type VARCHAR(10) NULL;
GO

UPDATE dbo.settlements SET bounce_type = 'BOUNCED'
 WHERE bounced_date IS NOT NULL AND bounce_type IS NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_settlements_bounce_type' AND parent_object_id = OBJECT_ID('dbo.settlements'))
  ALTER TABLE dbo.settlements ADD CONSTRAINT CK_settlements_bounce_type CHECK (
        (bounced_date IS NULL AND bounce_type IS NULL)
     OR (bounced_date IS NOT NULL AND bounce_type IN ('BOUNCED', 'RETURNED')));
GO
