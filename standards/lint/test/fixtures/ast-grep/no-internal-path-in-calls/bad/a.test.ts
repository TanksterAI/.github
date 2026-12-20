import { vi } from 'vitest';

vi.mock('../feature/internal/store.ts');
vi.mock('@/feature/internal/store');
export const load = async () => import('../feature/internal/lazy.ts');
