import { vi } from 'vitest';

vi.mock('../../src/feature/index.ts');
vi.mock('@/feature/index.ts');
export const load = async () => import('../src/feature/index.ts');
