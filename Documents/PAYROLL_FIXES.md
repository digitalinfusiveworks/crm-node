# Payroll fixes — what changed, and the rules now in force

This documents the Tier 1/2/3 payroll fixes: the behaviour that changed, the business rules that were decided,
and what an admin must do once after deploying. Test IDs (TC-PAY-xxx) refer to `tests/integration/payroll*.test.ts`
and `tests/unit/services/*`.

## Business rules (decisions made — change them here if your policy differs)

| Topic | Rule now in force |
|---|---|
| **Pay proration** | Salary is divided by the **working days of the whole period**. Paid days = min(days employed, days credited). A joiner/leaver is paid `credited / working days`; days before joining or after leaving are **not** loss-of-pay. |
| **Working days** | From each employee's **Shift** (workspace default shift if none) + the Holidays calendar — the same source attendance and leave use. The old payroll-only "weekends / working days per week" setting is no longer used. |
| **Paid-day credit** | Day by day, working days only: `min(1, attendance + approved leave + earned-leave auto-deduction)`. Work on a weekly off/holiday is *reported* (`offDayWorked`) but does not offset an absence. Leave is clipped to the period. |
| **Maker–checker** | The preparer can't approve their own run. **Exception:** the workspace owner may self-approve only when no other active Admin exists; this is stamped on the approval trail and audit log (`APPROVE_SELF`). |
| **Who is paid** | Regular runs: active members flagged `isEmployee`, plus leavers within the window. Not-yet-joined people, people covered by a Full & Final run, and admin-excluded people are left out. Off-cycle / Full & Final runs name their people explicitly. |
| **Off-cycle run** | Pays **only** what is entered for it (bonus / overtime / arrears) + pending reimbursements + pending adjustments. It never pays salary again and needs no salary. TDS = the extra annual tax the payment causes, collected in that run. |
| **Full & Final** | Final month pro-rated to the last working date + leave encashment + **full** recovery of active loans + a TDS true-up (no future months). If a LOCKED regular run already paid that month, the fixed salary is not paid again. One F&F per employee. |
| **Reimbursements** | Every approved, unpaid claim up to the end of the period that no other run has taken. Shown as an earning but **not taxable**. Marked PAID at Lock (reference `PAYROLL-<period>-<run>`), restored on Unlock. |
| **Adjustments** | Lock consumes exactly the adjustments the run calculated with. Ones created after Calculate wait for the next run. |
| **TDS** | Uses the tax slabs for the financial year, including the Section 87A rebate and marginal relief. YTD comes from LOCKED/PUBLISHED runs only (+ admin-entered opening balances). |
| **ESI** | The ESI wage ceiling is an *eligibility threshold*: above it the employee pays/costs nothing (applies when a salary is assigned/revised). PF keeps cap semantics. |
| **Balancing component** | A new calculation method `balancing` (must be an earning; one per structure) absorbs what is left of monthly CTC after the other earnings and employer contributions. |
| **Statutory Rules screen** | Remains a *reference/reconcile* tool, not an input to calculation (by original design). PF/ESI/PT amounts are frozen onto the employee's salary when it is assigned/revised. |

## Lifecycle changes

* `Calculate` is claimed atomically (double-clicks can't interleave) and replaces the run's rows in one transaction.
* `Lock` is **one transaction**: adjustments, reimbursements, loan recovery, payslips and the run's state succeed or fail together. If anything the run counted changed since it was calculated, Lock refuses with 409 and applies nothing.
* `Unlock` genuinely reverses Lock (loan balances, adjustments, reimbursements, payslips, bank file and journal). It is refused once payslips are published or salaries are marked paid.
* New: `Reopen` (APPROVED → CALCULATED, reason required), `Delete` (DRAFT/CALCULATED only), `Mark as paid`, exclusions, per-row warning acknowledgement, adjustment cancel.
* Payslip numbers can no longer collide: off-cycle / F&F get a suffix (`PS-2026-05-E1-OC1A2B`).
* The payroll calendar entry (PayrollPeriod) is linked automatically and mirrors the regular run's status.
* Bank file: one per run (explicit `replace`), zero-net people skipped, CSV formula injection neutralised. Reconciling lines rolls up to the run's `paymentStatus`.
* The accounting journal now balances (adds Net Salary Payable and Employer Contributions Payable lines).

## One-time actions after deploying

1. **Tax slabs:** workspaces that seeded slabs before this release have an outdated FY 2026-27 new-regime table with no 87A rebate. On *Payroll → Statutory Rules* press **Refresh unverified slabs** (verified slabs are never touched), then have a CA verify and mark them verified. Pre-flight warns until this is done.
2. **Starting payroll mid-year?** Enter each employee's opening taxable gross and TDS (and previous-employer TDS) on *Payroll → Tax Declarations*. Pre-flight warns on a first run part-way through the FY.
3. **Salary structures:** add a `balancing` earning (e.g. Special Allowance) so pay adds up to CTC. Assigning/revising a salary now warns when it doesn't.
4. **Shifts:** make sure each employee's Shift (or the default shift) has the right work days — payroll now relies on it.
5. PT / LWF seed values are **unverified starting points**; check them for your state before relying on them.

## Known limits (not changed)

* Only the owner and members with the Admin access level can run payroll; there is no separate payroll-manager role.
* Blocking exceptions (no salary, negative net pay) can't be overridden: fix the data, or exclude the employee from the run.
* Accounting rows don't carry department / cost centre.
* Earned-leave encashment uses `allowRollover` leave types as the "encashable" proxy and monthly earnings ÷ 30.
