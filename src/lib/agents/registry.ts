import { fleetAgent } from "./fleet"
import { financeAgent } from "./finance"
import type { Agent } from "./types"

// Every agent that runs in the weekly report, in display order. To add one
// (Security, Sales, Marketing, IT, Manager…), import it and add it here.
export const AGENTS: Agent[] = [fleetAgent, financeAgent]

/** Name + emoji only — safe for the dashboard API to send to the browser. */
export const AGENT_META = AGENTS.map(({ id, name, emoji }) => ({ id, name, emoji }))
