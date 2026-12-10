/**
 * Complete example configs in the README and docs must stay valid: readers
 * copy them. A complete example is a ```ts block starting with `export default`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig, validateConsistency } from '../src/config/schema.js';

const root = resolve(__dirname, '..');
const files = ['README.md', ...readdirSync(join(root, 'docs')).filter((name) => name.endsWith('.md')).map((name) => `docs/${name}`)];

function exampleConfigs(): Array<{ where: string; value: unknown }> {
  const out: Array<{ where: string; value: unknown }> = [];
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');
    for (const match of text.matchAll(/```ts\nexport default ([\s\S]*?);\n```/g)) {
      // The examples are plain object literals (comments allowed).
      out.push({ where: `${file}:${text.slice(0, match.index).split('\n').length}`, value: new Function(`return (${match[1]});`)() });
    }
  }
  return out;
}

describe('example configs in the docs', () => {
  const examples = exampleConfigs();

  it('finds at least one', () => {
    expect(examples.length).toBeGreaterThan(0);
  });

  for (const example of examples) {
    it(`${example.where} is a valid config`, () => {
      const parsed = parseConfig(example.value);
      expect(parsed.issues).toEqual([]);
      expect(validateConsistency(parsed.config!)).toEqual([]);
    });
  }
});
