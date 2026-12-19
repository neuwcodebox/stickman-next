// Serialize concurrent role changes made by this single bot process for one member.
const pending = new Map<string, Promise<unknown>>();

export async function withMemberLock<T>(guild: string, user: string, action: () => Promise<T>) {
  const key = `${guild}:${user}`;
  const previous = pending.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(action);
  pending.set(key, next);
  try {
    return await next;
  } finally {
    if (pending.get(key) === next) pending.delete(key);
  }
}
