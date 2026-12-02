/**
 * think_about MCP tool — AGT-2852 (think 4.0, D-38).
 *
 * The tool server's `think about`: returns the memories tagged under searches
 * similar to this one. It sends the same daemon `about` request the command
 * does and renders the same text: no memory ids (D-20), the same form
 * whoever asks (D-15). It reads only tags; to search the memories
 * themselves, use think_recall. It writes nothing.
 *
 * Where the command prints nothing when nothing is tagged under a similar
 * search, the tool says so in one line, because a tool call needs an answer.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ThinkToolEntry } from '../server.js';
import type { AboutResult } from '../../daemon/about-handler.js';
import { daemonErrorLines } from '../../commands/about.js';
import { formatAboutResponse } from '../../lib/about-format.js';
import { quoteSearchText } from '../../lib/recall-format.js';
import { plainToolText } from './plain-text.js';

function failure(lines: string[]): CallToolResult {
  return { content: [{ type: 'text', text: plainToolText(lines, 'think about:', 'think_about:') }], isError: true };
}

export const thinkAboutTool: ThinkToolEntry = {
  tool: {
    name: 'think_about',
    description:
      'Return the memories tagged (with think_tag) under past searches similar to this search text. It reads only tags and does not search the memories themselves: to search, use think_recall. The response carries no memory ids, so what it returns cannot be tagged.',
    inputSchema: {
      type: 'object',
      properties: {
        search: {
          type: 'string',
          description: 'The search text to look tags up with.',
        },
        limit: {
          type: 'number',
          description: 'Most memories to return, 1 to 50 (default: the about.limit setting, else 5).',
        },
        threshold: {
          type: 'number',
          description: 'How close a past search must be, from -1 to 1 (default: the about.threshold setting, else 0.75).',
        },
      },
      required: ['search'],
    },
  },

  async handler(params, client) {
    const search = params['search'];
    if (typeof search !== 'string' || search.trim().length === 0) {
      return failure(['think about: the search text is empty.']);
    }
    const rpcParams: Record<string, unknown> = { query: search };
    // Like the command's flags: passed only when given. The daemon checks the range.
    for (const name of ['limit', 'threshold'] as const) {
      const value = params[name];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return failure([`think about: ${name} must be a number, got '${String(value)}'`]);
      }
      rpcParams[name] = value;
    }

    let result: AboutResult;
    try {
      result = (await client.call('about', rpcParams)) as AboutResult;
    } catch (err) {
      return failure(daemonErrorLines(err));
    }

    const output = formatAboutResponse(result.query, result.memories);
    const text = output.length > 0
      ? output
      : `no memories are tagged under searches like ${quoteSearchText(result.query)}.`;
    return { content: [{ type: 'text', text }] };
  },
};
