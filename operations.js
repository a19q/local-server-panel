/**
 * Per-request operation trace for forced refresh requests.
 *
 * GitHub / GitLab API and git call sites record entries through `recordOperation`.
 * Outside a `withOperationLog` scope the recorder is a no-op, so ordinary page
 * loads and unit tests keep their existing behaviour.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

const storage = new AsyncLocalStorage()
const MAX_OPERATIONS = 200

export function recordOperation(operation) {
  const scope = storage.getStore()
  if (!scope || scope.entries.length >= MAX_OPERATIONS) return
  scope.entries.push({ at: Date.now(), projectId: scope.projectId ?? null, ...operation })
}

export async function withOperationLog(run) {
  const entries = []
  const value = await storage.run({ entries, projectId: null }, run)
  return { value, operations: entries }
}

export function withOperationProject(projectId, run) {
  const scope = storage.getStore()
  if (!scope) return run()
  return storage.run({ ...scope, projectId }, run)
}
