/** A host completion receipt contains identity metadata only, never draft data.
 * A checkpoint identifies its immutable capture point. It does not attest that
 * later background writes were captured or that the guest exited cleanly. */
export interface SandboxStopReceipt {
  readonly sandboxId: string
  readonly operationId: string
  readonly checkpointKind: "pristine" | "sfs" | "snapshot" | "local"
  readonly checkpointId: string
  readonly checkpointImage?: string
  readonly checkpointSize?: number
  readonly computeStopped: true
}
/** Verified compute absence makes no checkpoint or data-preservation claim. */
export interface SandboxComputeAbsentReceipt {
  readonly sandboxId: string
  readonly operationId: string
  readonly outcome: "compute-absent"
  readonly computeStopped: true
  readonly absenceVerified: true
  readonly checkpointAvailable: false
  readonly checkpointKind?: never
  readonly checkpointId?: never
  readonly checkpointImage?: never
  readonly checkpointSize?: never
}
export type SandboxStopOutcome = SandboxStopReceipt | SandboxComputeAbsentReceipt
export const validComputeAbsentReceipt = (value: unknown, sandboxId: string, operationId: string): value is SandboxComputeAbsentReceipt => {
  if (!value || typeof value !== "object") return false
  const receipt = value as Record<string, unknown>
  return receipt.sandboxId === sandboxId && receipt.operationId === operationId && receipt.outcome === "compute-absent" && receipt.computeStopped === true && receipt.absenceVerified === true && receipt.checkpointAvailable === false && !["checkpointKind", "checkpointId", "checkpointImage", "checkpointSize"].some(key => key in receipt)
}
export const validStopReceipt = (value: unknown, sandboxId: string, operationId: string): value is SandboxStopReceipt => {
  if (!value || typeof value !== "object")
    return false
  const receipt = value as Record<string, unknown>
  return receipt.outcome !== "compute-absent" && receipt.checkpointAvailable !== false && receipt.sandboxId === sandboxId && receipt.operationId === operationId && receipt.computeStopped === true &&
    ["pristine", "sfs", "snapshot", "local"].includes(String(receipt.checkpointKind)) &&
    typeof receipt.checkpointId === "string" && receipt.checkpointId.length > 0 && receipt.checkpointId.length <= 512 &&
    (receipt.checkpointKind !== "snapshot" || typeof receipt.checkpointImage === "string" && receipt.checkpointImage.length > 0 && typeof receipt.checkpointSize === "number" && Number.isSafeInteger(receipt.checkpointSize) && receipt.checkpointSize >= 0)
}
export const validStopOutcome = (value: unknown, sandboxId: string, operationId: string): value is SandboxStopOutcome =>
  validStopReceipt(value, sandboxId, operationId) || validComputeAbsentReceipt(value, sandboxId, operationId)
/** One three-minute Stop budget. Nested stage caps never extend the total
 * deadline; reaching any cap preserves the hold and allows retry.
 * Native flush may upload several dirty blobs sequentially before its Hub CAS. */
export const stopBudget = Object.freeze({
  lifecycleMs: 180000,
  nativeMs: 125000,
  nativeMetadataSeconds: 10,
  nativeFlushSeconds: 100,
  snapshotMs: 35000,
  observationMs: 20000,
  requestMs: 185000,
})
