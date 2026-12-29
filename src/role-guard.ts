// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

const ALLOWED_NON_WORKER_ROLES = new Set(["", "solo", "lead", "leader"]);

/**
 * Returns true if the current Pi process was launched as a Swarm worker
 * (implementer, reviewer, explorer, etc.). Workers must never load pi-discord.
 */
export function isWorkerSession(env: NodeJS.ProcessEnv = process.env): boolean {
  const rawRole = (env.PI_SWARM_ROLE ?? "").trim().toLowerCase();
  if (!ALLOWED_NON_WORKER_ROLES.has(rawRole)) {
    return true;
  }
  // If an explicit swarm worker launch envelope exists without solo/lead role, treat as worker.
  if (env.PI_SWARM_LAUNCH_ID && env.PI_SWARM_PARENT_SESSION_ID && rawRole === "") {
    return true;
  }
  return false;
}
