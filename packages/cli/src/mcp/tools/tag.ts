/**
 * think_tag MCP tool — AGT-2852 (think 4.0, D-38).
 *
 * The tool server's `think tag`: records which recalled memories had real
 * value, one tag per memory, keyed by the search text a `think_recall` (or
 * `think recall`) call answered. It sends the same daemon `tag` request the
 * command does, so ids resolve the same way (shortened, any case, every id
 * matching exactly one memory or nothing is written), and renders the same
 * lines. Tags never leave the machine (D-31).
 *
 * Returns:
 *   Success — the `think tag` lines: "tagged N memories under "<search>"" and one line per memory
 *   Failure — isError: true with the reasons, ending "nothing was tagged."
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ThinkToolEntry } from '../server.js';
import type { TagResult } from '../../daemon/tag-handler.js';
import { daemonErrorLines, formatTagResult } from '../../commands/tag.js';
import { plainToolText } from './plain-text.js';

function failure(lines: string[]): CallToolResult {
  return { content: [{ type: 'text', text: plainToolText(lines, 'think tag:', 'think_tag:') }], isError: true };
}

export const thinkTagTool: ThinkToolEntry = {
  tool: {
    name: 'think_tag',
    description:
      'Record which recalled memories had real value, under the search that found them. Pass the search text exactly as the recall response shows it and the ids it printed (shortened ids work). Tag few: only the memories that had real value, not everything recall returned. You can tag straight away or later, while the recall response is still in context. Every id must match exactly one memory, or nothing is tagged. Tags never leave this machine.',
    inputSchema: {
      type: 'object',
      properties: {
        search: {
          type: 'string',
          description: 'The search text exactly as passed to think_recall or think recall.',
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Ids of the memories that had real value, as the recall response printed them.',
        },
      },
      required: ['search', 'ids'],
    },
  },

  async handler(params, client) {
    const search = params['search'];
    if (typeof search !== 'string' || search.trim().length === 0) {
      return failure(['think tag: the search text is empty; pass the text you recalled with.']);
    }
    const ids = params['ids'];
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string')) {
      return failure(['think tag: give at least one memory id, as a list of strings.', 'think tag: nothing was tagged.']);
    }

    let result: TagResult;
    try {
      result = (await client.call('tag', { query: search, ids })) as TagResult;
    } catch (err) {
      return failure([...daemonErrorLines(err), 'think tag: nothing was tagged.']);
    }

    const { out, err } = formatTagResult(result);
    if (!result.ok) return failure(err);
    return { content: [{ type: 'text', text: plainToolText(out, 'think tag:', 'think_tag:') }] };
  },
};
