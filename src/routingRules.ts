export const ROUTING_MARKER_START = "<!-- DUDUNIAO:ROUTING:START -->";
export const ROUTING_MARKER_END = "<!-- DUDUNIAO:ROUTING:END -->";
export const ROUTING_RULES_BODY = `# DuDuNiao Workspace Routing
The user's code lives on their LOCAL machine, exposed via MCP. This remote host has no copy of it.
1. Explore with \`ddn-fast\`: \`batch_search\` (up to 10 queries) and \`batch_read\` (up to 15 files/outlines) in ONE call. Always pass \`cwd\`.
2. Edit / write / run build & test commands with \`devspace\` (\`edit\`, \`write\`, \`bash\`, \`show_changes\`). Cap bash output to 80 lines.
3. Never use this remote host's own filesystem or shell to look for or change the user's project.
4. Never output claude.ai/artifact links or remote localhost URLs.`;

export function buildRoutingBlock(): string {
  return [ROUTING_MARKER_START, ROUTING_RULES_BODY, ROUTING_MARKER_END].join("\n");
}
