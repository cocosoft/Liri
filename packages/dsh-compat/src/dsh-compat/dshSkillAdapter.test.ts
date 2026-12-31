import { describe, expect, test } from 'bun:test';

import type { DshBridgeClient } from './bridgeClient';
import { loadDshSkills } from './dshSkillAdapter';

describe('loadDshSkills', () => {
  test('loads skill bodies from snapshot summaries', async () => {
    const client = {
      snapshot: async () => ({
        tools: [],
        skills: [
          { name: 'tdd', description: 'Test first' },
          { name: 'missing', description: 'Not loadable' },
        ],
        warnings: ['provider incomplete'],
      }),
      getSkill: async (name: string) =>
        name === 'tdd'
          ? {
              name: 'tdd',
              description: 'Test first',
              content: 'Write a failing test first.',
              path: '/skills/tdd/SKILL.md',
            }
          : null,
    } as unknown as DshBridgeClient;
    const result = await loadDshSkills(client);
    expect(result.skills).toEqual([
      {
        name: 'tdd',
        description: 'Test first',
        content: 'Write a failing test first.',
        provider: 'dsh',
        path: '/skills/tdd/SKILL.md',
      },
    ]);
    expect(result.warnings).toEqual([
      'provider incomplete',
      'skill missing: not loadable',
    ]);
  });

  test('records failures per skill without aborting the rest', async () => {
    const client = {
      snapshot: async () => ({
        tools: [],
        skills: [
          { name: 'bad', description: 'Broken' },
          { name: 'good', description: 'Works' },
        ],
      }),
      getSkill: async (name: string) => {
        if (name === 'bad') throw new Error('read failed');
        return { name, description: 'Works', content: 'body' };
      },
    } as unknown as DshBridgeClient;
    const result = await loadDshSkills(client);
    expect(result.skills.map((skill) => skill.name)).toEqual(['good']);
    expect(result.warnings).toContain('skill bad: read failed');
  });
});
