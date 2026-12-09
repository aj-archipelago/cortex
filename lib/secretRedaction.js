const credentialName = /^(authorization|password|secret|secrets|token|refresh[_-]?token|access[_-]?token|api[_-]?key|context[_-]?key|previous[_-]?context[_-]?key)$/i;
export function redactToolArguments(value, schema = {}, key = '') {
    if (schema.writeOnly || schema.sensitive || credentialName.test(key)) return '[REDACTED]';
    if (Array.isArray(value)) return value.map(item => redactToolArguments(item, schema.items));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redactToolArguments(item, schema.properties?.[name], name)]));
    return value;
}
