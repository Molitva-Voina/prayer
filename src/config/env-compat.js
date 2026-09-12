const warned = new Set();

function warnDeprecated(oldName, newName) {
  const key = `${oldName}:${newName}`;
  if (warned.has(key)) return;
  warned.add(key);
  process.emitWarning(`${oldName} устарел; используйте ${newName}.`, {
    code: 'CONFIG_DEPRECATED',
  });
}

function resolveAlias(newName, oldName, environment = process.env) {
  const current = environment[newName];
  const legacy = environment[oldName];
  if (current != null && legacy != null && current !== legacy) {
    throw new Error(`Conflicting configuration: ${newName} and deprecated ${oldName}`);
  }
  if (legacy != null) warnDeprecated(oldName, newName);
  return current ?? legacy ?? '';
}

module.exports = { resolveAlias };
