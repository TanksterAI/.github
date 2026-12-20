import { vi } from 'vitest';

vi.mock('../feature/index.ts');
vi.mock('./internal/store.ts');
vi.mock('node:fs');
export const load = async () => import('../feature/index.ts');
