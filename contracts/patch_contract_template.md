# Patch Contract Template

> **Patch ID:** PATCH-[TASK_ID]-[SEQUENCE]  
> **Target Task:** [TASK-003]  
> **Responsible Agent:** `Senior Builder`  
> **Timestamp:** [YYYY-MM-DDTHH:MM:SSZ]

---

## 1. Patch Metadata
- **Target File Path:** `[relative/path/to/file.ext]`
- **Action Type:** [CREATE | MODIFY | DELETE]
- **Original Line Count:** [0 if new file]
- **Lines Added / Changed:** [<= 50 lines per surgical patch]
- **Pre-Change Verification:** File verified on disk (exists: YES).

---

## 2. Technical Justification
[Explain why this specific minimal change fulfills the task requirement without touching unrelated code.]

---

## 3. Surgical Code Change
*(Full complete code without any ellipsis placeholders like `// ... rest of code`)*

```typescript
// Complete runnable code
```

---

## 4. TDD Verification Evidence
- **Test File Target:** `[path/to/test.ts]`
- **Red Verification (Failing before change):**
  - Command: `[test command]`
  - Output: `[Test failed as expected with Exit Code 1]`
- **Green Verification (Passing after change):**
  - Command: `[test command]`
  - Output: `[All tests passing with Exit Code 0]`

## Recorded patch contracts

- Durable execution limits and crash ordering: [Execution budget qualification](../lifecycle/EXECUTION_BUDGET_QUALIFICATION.md).
- Provider dispatch admission, absolute deadlines and installed qualification protocol v3: [Live-model qualification](../lifecycle/LIVE_MODEL_QUALIFICATION.md) and the current [verification report](../05_verification_report.md).
- Renewable worker ownership and atomic publication: [Worker lease patch contract](renewable_worker_leases.md).
- Healthy release selection, release-lock loss and qualification state: [Release recovery qualification](../lifecycle/RELEASE_RECOVERY_QUALIFICATION.md).
- Structured production capability admission and operator declaration pins: [Production capability admission](../lifecycle/PRODUCTION_CAPABILITY_ADMISSION.md).
- Executable requirement/case/test traceability with external controller receipts: [Traceability patch contract](executable_requirement_traceability.md).

- Independent whole-authority rollback detection: [External checkpoint](../lifecycle/EXTERNAL_BUDGET_CHECKPOINT.md).
- Explicit operator-managed observation, approved recovery and restoration: [Operations supervision](../lifecycle/OPERATIONS_SUPERVISION.md).
