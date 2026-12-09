// Only a successful native gateway result may suspend an agent turn. Content
// returned by files, MCP servers, or ordinary tools cannot request suspension.
function* nativeHandoffs(toolResults, entityTools) {
    for (const result of toolResults) {
        if (!result?.success || !['messageassistants', 'askuser', 'completeassistanttask', 'finishassistantteam', 'continueassistanttask'].includes(result.toolFunction)
            || entityTools[result.toolFunction]?.pathwayName !== 'sys_tool_colleague_management') continue;
        try {
            const raw = result.result?.result ?? result.result;
            const body = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (body?.success === true) yield body;
        } catch { /* Not a gateway acknowledgement. */ }
    }
}
export function getAssistantYield(toolResults, entityTools) {
    for (const body of nativeHandoffs(toolResults, entityTools)) {
        if (body.assistantYield === true) return body.message || 'Work saved. Waiting for replies.';
    }
    return null;
}

// Only an authenticated background handoff opts into these checks. The
// response is a boolean for this token's turn; reply text comes from the
// ordinary durable continuation, outside the tool's instruction authority.
export async function shouldCheckpointReplies(resolver, toolResults, entityTools, args, finishing) {
    for (const body of nativeHandoffs(toolResults, entityTools)) {
        if (body.checkAssistantReplies === true) resolver.checkAssistantReplies = true;
    }
    if (!resolver.checkAssistantReplies) return false;
    if (finishing) return true;
    const endpoint = process.env.CONCIERGE_AGENT_TOOLS_URL;
    if (!endpoint || !args.agentToolsToken || Date.now() < (resolver.nextReplyCheck || 0)) return false;
    resolver.nextReplyCheck = Date.now() + 15_000;
    try {
        const response = await fetch(endpoint, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1500),
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${args.agentToolsToken}` },
            body: JSON.stringify({ tool: 'assistantreplystatus', entityId: args.entityId,
                contextId: args.fileAccessPlan?.find(t => t.userContextId)?.userContextId || args.contextId }),
        });
        return response.ok && (await response.json()).ready === true;
    } catch {
        // A transient status read cannot fail independent work or replay a tool.
        return false;
    }
}
