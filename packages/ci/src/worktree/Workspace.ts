/**
 * Named views in a trusted local Git repository.
 * @since 1.0.0
 */

import * as NodeGitWorkspace from "@smthrs/platform-node/NodeGitWorkspace"

export type { View } from "@smthrs/platform-node/NodeGitWorkspace"

/**
 * Select the trusted Git host explicitly for the legacy synchronous API.
 * @category constructors
 * @since 1.0.0
 */
export const workspace = (cwd: string) => NodeGitWorkspace.workspace({ cwd, trust: "trusted-git-cow" })
