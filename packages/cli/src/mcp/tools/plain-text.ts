/**
 * Lines a command renders for a terminal, made into one tool result text
 * (AGT-2852). Colour codes are removed (a tool result is not a terminal), and
 * the command's message prefix becomes the tool's name so the reader knows
 * which surface answered.
 */

// SGR colour sequences, the only escape sequences chalk writes.
const SGR = /\x1b\[[0-9;]*m/g;

export function plainToolText(lines: readonly string[], prefix?: string, toolPrefix?: string): string {
  return lines
    .map((line) => {
      const plain = line.replace(SGR, '');
      return prefix && toolPrefix && plain.startsWith(prefix) ? toolPrefix + plain.slice(prefix.length) : plain;
    })
    .join('\n');
}
