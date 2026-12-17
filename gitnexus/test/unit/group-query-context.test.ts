import { it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GroupService, type GroupToolPort } from '../../src/core/group/service.js';
it('forwards context and goal to every group query member', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'query-context-'));
  try {
    fs.mkdirSync(path.join(tmp, 'groups', 'example'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'groups', 'example', 'group.yaml'),
      'version: 1\nname: example\nrepos:\n  app/a: repo-a\n  app/b: repo-b\n',
    );
    vi.stubEnv('GITNEXUS_HOME', tmp);
    const query = vi.fn().mockResolvedValue({ processes: [] });
    const port = {
      resolveRepo: vi.fn(async (name: string) => ({
        id: name,
        name,
        repoPath: '/repo',
        storagePath: '/index',
      })),
      query,
    } as unknown as GroupToolPort;
    await new GroupService(port).groupQuery({
      name: 'example',
      query: 'auth',
      task_context: 'billing',
      goal: 'validation',
    });
    expect(query).toHaveBeenCalledTimes(2);
    for (const [, params] of query.mock.calls)
      expect(params).toMatchObject({
        query: 'auth',
        task_context: 'billing',
        goal: 'validation',
        limit: 5,
        max_symbols: 10,
        include_content: false,
      });
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
