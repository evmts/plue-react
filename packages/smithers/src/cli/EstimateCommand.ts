/**
 * Display local launch estimates and schedule observations from the command line.
 *
 * @since 1.0.0-rc.29
 */

import { project, schedule, type ScheduleObservation } from "@smthrs/agent/EstimateMonitor"
import { type Cli, z } from "incur"
import { readFileSync } from "node:fs"
import * as EstimateFiles from "../EstimateFiles.ts"

const ScheduleObservationSchema = z.array(z.object({
  id: z.string(),
  expectedAt: z.number(),
  graceMs: z.number().refine((v) => v >= 0, { message: "graceMs must be non-negative" }),
  claimedAt: z.number().optional(),
  startedAt: z.number().optional(),
  lastVerifiedAt: z.number().optional(),
  recoveryEvidence: z.string().optional()
}))

/**
 * Register the estimates command for reading a local estimate directory or a schedule
 * observation file.
 *
 * @category commands
 * @since 1.0.0-rc.29
 */
export const appendEstimates = (cli: Cli.Cli, _config: unknown): Cli.Cli =>
  cli.command("estimates", {
    description: "Report estimate progress for local runs",
    mcp: false,
    options: z.object({
      directory: z.string().optional().describe("Explicit estimate store directory"),
      schedule: z.string().optional().describe("Path to schedule observations JSON")
    }),
    run(c) {
      const dir = c.options.directory
      const schedulePath = c.options.schedule

      if (dir === undefined && schedulePath === undefined) {
        throw new Error("At least one of --directory or --schedule must be provided")
      }

      const now = Date.now()
      const result: Record<string, unknown> = {}

      if (dir !== undefined) {
        const entries = EstimateFiles.readAll(dir)
        result.progress = project(entries, now)
      }

      if (schedulePath !== undefined) {
        const raw: unknown = JSON.parse(readFileSync(schedulePath, "utf-8"))
        const observations = ScheduleObservationSchema.parse(raw) as ReadonlyArray<ScheduleObservation>
        result.schedule = schedule(observations, now)
      }

      return result
    }
  })
