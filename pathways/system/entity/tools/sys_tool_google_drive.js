import { googleDriveAgentToolDefinition } from '../../../../lib/googleDriveAgentTools.js';
import { executeAgentTool } from './sys_tool_colleague_management.js';

export default {
    prompt: [],
    model: 'oai-gpt41-mini',
    manageTokenLength: false,
    toolDefinition: googleDriveAgentToolDefinition,
    executePathway: ({ args }) => executeAgentTool(args, [googleDriveAgentToolDefinition]),
};
