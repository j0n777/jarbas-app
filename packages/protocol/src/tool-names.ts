/** Names that suggest a tool only reads (get_x, list_x, search_x...). A hint, never a guarantee: callers add their own checks. */
export const looksReadOnly = (tool: string): boolean => /^(get|list|search|read|find|fetch|query|describe|show|view|check|status|info)([_.-]|$)/i.test(tool);
