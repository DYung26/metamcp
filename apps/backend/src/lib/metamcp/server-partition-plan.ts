export type ServerToolCount = { serverName: string; toolCount: number };

export function planServerPartitions(
  servers: readonly ServerToolCount[],
  capacity: number,
  minimumPartitions: number,
) {
  const counts = new Map<string, number>();
  for (const { serverName, toolCount } of servers) {
    counts.set(serverName, (counts.get(serverName) ?? 0) + toolCount);
  }
  const groups = [...counts].sort(
    ([a, aCount], [b, bCount]) => bCount - aCount || (a < b ? -1 : 1),
  );
  const partitions = Array.from({ length: minimumPartitions }, () => ({
    serverNames: new Set<string>(),
    toolCount: 0,
  }));
  for (const [serverName, toolCount] of groups) {
    let best = -1;
    for (let i = 0; i < partitions.length; i++) {
      const target = partitions[i];
      if (
        (target.serverNames.size === 0 ||
          target.toolCount + toolCount <= capacity) &&
        (best === -1 || target.toolCount < partitions[best].toolCount)
      ) {
        best = i;
      }
    }
    if (best === -1) {
      best = partitions.length;
      partitions.push({ serverNames: new Set(), toolCount: 0 });
    }
    partitions[best].serverNames.add(serverName);
    partitions[best].toolCount += toolCount;
  }
  return partitions;
}
