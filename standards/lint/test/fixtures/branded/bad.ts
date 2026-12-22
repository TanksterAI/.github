import { orderId, type OrderId, userId, type UserId } from './branded.ts';

export const owner: UserId = userId('u1');
export const order: OrderId = orderId('o1');
export const describe = (user: UserId, placed: OrderId): string => `${user}/${placed}`;
export const wrong = describe(order, owner);
export const plain = describe('u1', 'o1');
