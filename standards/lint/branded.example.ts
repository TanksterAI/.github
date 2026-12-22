// A branded (nominal) type: a string that the compiler will not accept in place of another kind
// of string. Constructors are the one place a cast is allowed, and each says why.
declare const brand: unique symbol;

export type Brand<Value, Name extends string> = Value & { readonly [brand]: Name };

export type UserId = Brand<string, 'UserId'>;
export type OrderId = Brand<string, 'OrderId'>;

// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- a constructor is where a plain string becomes an id
export const userId = (value: string): UserId => value as UserId;

// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- a constructor is where a plain string becomes an id
export const orderId = (value: string): OrderId => value as OrderId;
