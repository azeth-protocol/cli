/** Give a terminal that reports no width one. Automation opens terminals with zero columns, and a progress display on them counts lines without end. */
export function giveTerminalAWidth(streams: readonly { isTTY?: boolean; columns?: number }[] = [process.stdout, process.stderr]): void {
  for (const stream of streams) if (stream.isTTY && !stream.columns) stream.columns = 80;
}
