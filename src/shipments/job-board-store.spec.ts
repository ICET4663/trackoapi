import type { PrismaService } from '../prisma/prisma.service';
import { ensureJobRequestTable, resetJobRequestTableForTests } from './job-board-store';

describe('job request table', () => {
  afterEach(() => resetJobRequestTableForTests());

  it('is created with row-level security on, so Supabase\'s public roles cannot read drivers\' requests', async () => {
    const executeRawUnsafe = jest.fn().mockResolvedValue(0);
    await ensureJobRequestTable({ $executeRawUnsafe: executeRawUnsafe } as unknown as PrismaService);

    const statements = executeRawUnsafe.mock.calls.map(([sql]) => String(sql));
    const create = statements.findIndex((sql) => sql.includes('create table if not exists "JobRequest"'));
    const rls = statements.indexOf('alter table "JobRequest" enable row level security');
    expect(create).toBeGreaterThanOrEqual(0);
    expect(rls).toBeGreaterThan(create);
  });
});
