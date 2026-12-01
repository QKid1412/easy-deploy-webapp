/**
 * The example configs in README.md must stay valid: a reader copies them.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig, validateConsistency } from '../src/config/schema.js';

function readmeConfigs(): Array<{ title: string; value: unknown }> {
  const text = readFileSync(resolve(__dirname, '..', 'README.md'), 'utf8').replace(/\r\n/g, '\n');
  const out: Array<{ title: string; value: unknown }> = [];
  const re = /### (A [^\n]+)\n\n```ts\nexport default ([\s\S]*?);\n```/g;
  for (const match of text.matchAll(re)) {
    // The examples are plain object literals.
    out.push({ title: match[1]!, value: new Function(`return (${match[2]});`)() });
  }
  return out;
}

describe('README example configs', () => {
  const examples = readmeConfigs();

  it('finds both examples', () => {
    expect(examples.map((e) => e.title)).toEqual(['A website plus an API', 'A single Docker app']);
  });

  for (const example of examples) {
    it(`${example.title} is a valid config`, () => {
      const parsed = parseConfig(example.value);
      expect(parsed.issues).toEqual([]);
      expect(validateConsistency(parsed.config!)).toEqual([]);
    });
  }
});
