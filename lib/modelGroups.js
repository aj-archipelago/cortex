const EMPTY_GROUP = Object.freeze({
    members: [],
    metadata: {},
});

const getModelGroup = (group) => {
    if (!group || typeof group !== 'object' || Array.isArray(group)) {
        return EMPTY_GROUP;
    }

    return {
        ...group,
        members: Array.isArray(group.members) ? group.members : [],
        metadata: group.metadata && typeof group.metadata === 'object' ? group.metadata : {},
    };
};

const getModelGroupMembers = (group) => getModelGroup(group).members;

const getModelGroupMemberReasoningEffort = (group, memberName) => {
    const resolved = getModelGroup(group);
    const memberEffort = resolved.memberReasoningEfforts && typeof resolved.memberReasoningEfforts === 'object'
        ? resolved.memberReasoningEfforts[memberName]
        : null;
    if (typeof memberEffort === 'string' && memberEffort.trim()) {
        return memberEffort.trim();
    }
    if (typeof resolved.defaultReasoningEffort === 'string' && resolved.defaultReasoningEffort.trim()) {
        return resolved.defaultReasoningEffort.trim();
    }
    return null;
};

export {
    getModelGroup,
    getModelGroupMembers,
    getModelGroupMemberReasoningEffort,
};
